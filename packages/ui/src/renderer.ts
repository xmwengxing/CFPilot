/**
 * 渲染层逻辑
 *
 * 注意：这里拿不到 Node 能力，也拿不到令牌明文。
 * 所有敏感操作通过 window.cfpilot 转主进程。
 */
import {
  escapeHtml,
  formatTaskTime,
  scanParamsSummary,
  taskRowHtml,
  taskStatusText,
} from './task-rows'
import { MeshTopology, resolveTopoPhase, type TopoNode, type TopoPulse } from './mesh-topology'
import { edgeInstanceLabel, isProductionHostname, isUsableNodeHostSource, pickEdgeInstance } from './edge-detect'
import { createMeshInviteDefaults } from './mesh-invite-defaults'
import { meshInviteFormValues, meshProfileFormValues } from './mesh-form'
import { buildRelayDeployScript, parseRelayInitOutput, randomRelayToken } from './meshRelayDeploy'

(function () {
  'use strict'

  function $(id: string) { return document.getElementById(id) as HTMLInputElement }

  /** 取下拉框元素 */
  function $sel(id: string): HTMLSelectElement {
    return document.getElementById(id) as unknown as HTMLSelectElement
  }

  /** 取文本节点元素 */
  function $text(id: string): HTMLElement {
    return document.getElementById(id) as unknown as HTMLElement
  }

  /**
   * 切到「说明」页时自动跑一次更新检查。
   *
   * 为什么：之前只有手点「检查更新」按钮才会检查，
   * 用户不点就永远不知道有新版 —— 那个按钮实际上等于没有。
   * 切到说明页本来就是用户想看「有没有新东西」的时刻，
   * 这时自动查一次最自然。
   *
   * 声明在这里是因为 runUpdateCheck 定义在后面（函数声明会提升，
   * 但为了可读性用可空引用）。
   */
  let autoCheckOnAbout: (() => void) | null = null

  /**
   * 切到「日志」页时自动加载一次日志。
   *
   * 为什么只在「还没加载过」时拉：用户可能正在读日志内容，
   * 每次切页都重拉会把滚动位置顶回底部、把刚看到的内容冲掉。
   * 想看最新内容点「刷新」即可。
   *
   * 与 autoCheckOnAbout 同样用「模块级可空引用」，
   * 因为 loadLogs 定义在后面。
   */
  let autoLoadLogs: (() => void) | null = null

  /** 切到「数据源」页时首次自动加载（切回来不重拉，避免冲掉用户勾选）。 */
  let autoLoadSources: (() => void) | null = null
  /** 切到「组网」页时重算拓扑尺寸（隐藏页画布宽高为 0）。 */
  let onMeshPageShow: (() => void) | null = null
  /** 离开组网页时停掉拓扑动画（不可见画布还在跑 rAF 是纯浪费） */
  let onMeshPageHide: (() => void) | null = null

  /**
   * 当前构建是否带组网模块（普通版 / +mesh）。
   *
   * ⚠️ 必须在发出**任何** `/api/mesh/*` 请求之前确定：
   * 普通版根本不注册这些路由（见 internal/server/mesh_variant_stub.go），
   * 无条件轮询会让日志每 2 秒刷一条 404，界面看着也像 +mesh 版。
   */
  const meshVariantReady: Promise<boolean> = (async () => {
    try {
      return await (window.cfpilot.meshEnabled?.() ?? Promise.resolve(false))
    } catch {
      return false
    }
  })()

  /** 当前所在的一级页签及各页滚动位置（切页回来保持原位置，避免进度条被滚出视口） */
  let currentPageName = 'cred'
  const pageScrollTop: Record<string, number> = {}

  function switchPage(name: string): void {
    const pagesEl = document.getElementById('pages')
    if (pagesEl && currentPageName) {
      pageScrollTop[currentPageName] = pagesEl.scrollTop
    }
    currentPageName = name
    document.querySelectorAll('#nav button').forEach((b) => {
      b.classList.toggle('active', (b as HTMLElement).dataset.page === name)
    })
    document.querySelectorAll('.page').forEach((p) => {
      p.classList.toggle('active', p.id === 'page-' + name)
    })
    if (pagesEl) {
      pagesEl.scrollTop = pageScrollTop[name] ?? 0
    }
    // 切页时把焦点从输入框移开，避免背景页仍可 Tab 到
    ;(document.activeElement as HTMLElement | null)?.blur()
    // 说明页：自动查一次更新
    if (name === 'about' && autoCheckOnAbout) {
      autoCheckOnAbout()
    }
    // 日志页：第一次切进来时自动加载一次（已加载过就不重复拉）
    if (name === 'logs' && autoLoadLogs) {
      autoLoadLogs()
    }
    // 数据源页：第一次切进来时拉一次配置 / 池 / 采集记录
    if (name === 'sources' && autoLoadSources) {
      autoLoadSources()
    }
    // 优选页：切回来时同步进度条状态（并向后端校对后台扫描状态）
    if (name === 'scan') {
      syncScanProgressUI()
      syncRelayProgressUI()
      void restoreScanProgressFromServer()
    }
    // 部署页：切进来后重算横向滚动。
    //
    // 为什么必须重算：页面**隐藏时**容器宽度是 0，测不出超出量，
    // 于是滚动没被启用 —— 用户切到这一页看到的仍然是一截被截断的文本。
    if (name === 'deploy') {
      refreshMarquees()
    }
    // 组网页：切回时重算拓扑画布尺寸；离开时停动画
    if (name === 'mesh' && onMeshPageShow) {
      onMeshPageShow()
    } else if (name !== 'mesh' && onMeshPageHide) {
      onMeshPageHide()
    }
  }

  /** 重新计算运行状态三行的横向滚动（页面可见时才有意义）。 */
  function refreshMarquees(): void {
    const pairs: Array<[string, string]> = [
      ['rtEnvWrap', 'rtEnv'],
      ['rtDeployWrap', 'rtDeploy'],
      ['rtKernelWrap', 'rtKernel'],
    ]
    for (const [wrapId, innerId] of pairs) {
      const wrap = document.getElementById(wrapId)
      const inner = document.getElementById(innerId)
      if (wrap && inner) setupMarquee(wrap, inner)
    }
  }

  function log(message: string, level: 'info' | 'ok' | 'warn' | 'err' = 'info'): void {
    const box = $('logBox')
    const line = document.createElement('div')
    line.className = 'log-line ' + level
    const t = new Date()
    const stamp = String(t.getHours()).padStart(2, '0') + ':' +
      String(t.getMinutes()).padStart(2, '0') + ':' +
      String(t.getSeconds()).padStart(2, '0')
    line.innerHTML = '<span class="t">' + stamp + '</span>' + escapeHtml(message)
    box.appendChild(line)
    box.scrollTop = box.scrollHeight

    // 折叠状态下收到重要消息时自动展开，避免错过
    if (level === 'err' || level === 'warn') {
      const panel = $('logPanel')
      if (panel.classList.contains('collapsed')) {
        panel.classList.remove('collapsed')
        $('logHead').title = '点击折叠日志'
      }
    }
  }

  /**
   * 按「本平台有哪些能力」隐藏不该出现的模块。
   *
   * 目前只有一处：安卓上没有「定时优选任务」
   * （系统的后台冻结让定时跑不准，这部分交给容器形态做）。
   *
   * ⚠️ 用服务端注入的标志（window.__cfpilotCaps），
   *    不是等接口回来再判断 —— 那样页签会先闪一下才消失。
   */
  function applyCapabilities(): void {
    const caps = window.__cfpilotCaps
    if (!caps || caps.scheduledTasks !== false) return

    // 优选页签里的「定时优选任务」
    const tab = document.querySelector('[data-scan-tab="task"]')
    if (tab) (tab as HTMLElement).hidden = true
    // 「保存为定时任务」入口
    const save = document.getElementById('btnSaveTask')
    if (save) (save as HTMLElement).hidden = true
    // 整个任务面板（含本地优选 IP 池）
    const panel = document.getElementById('scanPanelTask')
    if (panel) (panel as HTMLElement).hidden = true
  }

  function escapeHtml(s: string): string {
    const map: Record<string, string> = {
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }
    return s.replace(/[&<>"']/g, (c) => map[c]!)
  }

  /**
   * 全局兜底：把「没人接住的错误」显示出来。
   *
   * ## 为什么必须有
   *
   * 按钮的处理函数大多是 `async` 的，抛错时产生的是
   * **未处理的 Promise 拒绝** —— 浏览器只往控制台写一行，
   * 界面上一点动静都没有。
   *
   * 用户看到的症状就是「点了没反应，日志里什么都没有」：
   * 既不知道成没成功，也查不到原因，只能来问是不是坏了。
   *
   * 这里把这类错误也接到界面的日志面板上，
   * 至少能看见「到底报了什么」。
   *
   * ⚠️ 这里只**记录**，不吞掉 —— 不调用 preventDefault，
   *    开发者控制台里仍然能看到原始错误。
   */
  function installGlobalErrorHandlers(): void {
    window.addEventListener('unhandledrejection', (ev: PromiseRejectionEvent) => {
      const reason = ev.reason
      const msg = reason && reason.message ? reason.message : String(reason)
      log('操作失败：' + msg, 'err')
    })
    window.addEventListener('error', (ev: ErrorEvent) => {
      const msg = ev.message || (ev.error && ev.error.message) || '脚本错误'
      log('脚本错误：' + msg, 'err')
    })
  }


  /**
   * 部署状态的形状（对应 Electron 的 DeployStatus / Go 版的 /api/deploy/check）。
   *
   * 抽成具名类型是因为 `applyDeployStatus` 被两处调用
   * （onDeployStatus 事件 + 「检查状态」按钮），需要共享同一份定义。
   */
  interface DeployStatusLike {
    hasDeploy?: boolean
    state: 'none' | 'outdated' | 'latest' | 'blocked'
    reason?: 'no-token' | 'no-account' | 'no-kv'
    build?: string
    localBuild?: string
    /**
     * 线上已部署的内核版本（semver）。
     *
     * 与 `build`（build 指纹 `<hash>-<hash>`，只能判断「一样不一样」）
     * 不同，**这个能判断新旧** —— 部署代码可以独立于应用版本更新，
     * 所以必须有一个可比较的版本号。
     */
    kernelVersion?: string
    /** 应用内嵌的内核版本（semver） */
    localKernelVersion?: string
    /** 远程最新的内核版本（semver）；查不到时为空串 */
    remoteKernelVersion?: string
    /** 远程内核比线上新 → 可更新部署 */
    kernelUpdatable?: boolean
    /** 查远程失败的原因（不阻断其它状态） */
    kernelRemoteError?: string
    /**
     * 线上 build 就是官方内核通道的最新 build（2026-11-14）。
     * 此时无论与本程序内置是否一致都**不需要更新** ——
     * 线上可能比内置还新（用户刚在别的工具里更新过内核），
     * 点「更新」反而是降级。
     */
    kernelChannelLatest?: boolean
    controlProject?: string
    dataProject?: string
    controlSubdomain?: string
    dataSubdomain?: string
    customDomain?: string
    /**
     * 线上数据面的部署形态：pages / workers。
     *
     * 旧清单没有这个字段 → 后端按 pages 返回。
     * 界面靠它把「Pages / Workers」单选框回填成线上实际形态 ——
     * 不回填的话，一个 Workers 实例被顺手更新一次就会被悄悄改成 Pages。
     */
    dataPlaneMode?: 'pages' | 'workers'
    dataHost?: string
    /** 节点域名解析结果（以平台真实绑定为准，含未生效状态） */
    nodeHost?: string
    nodeHostSource?: string
    nodeHostWarning?: string
    nodeHostState?: 'active' | 'initializing' | 'unbound' | 'unknown'
    /** 控制面当前生效的域名（自定义域名优先，未绑定才回落 pages.dev） */
    controlHost?: string
    controlHostSource?: string
    controlHostWarning?: string
    controlCustomDomain?: string
    panelCustomUrl?: string
    /** 部署阶段：ready / domain-pending（域名等待确认） */
    phase?: 'ready' | 'domain-pending'
    deployedAt?: string
    at?: string
  }

  /**
   * 渲染「部署状态」卡片的函数引用（模块级）。
   *
   * `checkDeployed()` 的返回值**不会自动渲染**，需要调用方把结果喂进来。
   * `await` 了返回值却丢弃结果 —— 用户点完按钮界面上什么都不变。
   *
   * 修法：把渲染逻辑提取成具名函数，两个入口都调它。
   * 但函数体很长（上百行）且在 bindDeploy 内部，
   * 直接用 const/function 都会碰上作用域或暂时性死区问题。
   *
   * 因此：在模块级声明可空引用，在 bindDeploy 里给它赋值。
   * 赋值发生在 IIFE 初始化期间，早于任何用户点击，所以运行时一定非空。
   */
  let applyDeployStatus: ((s: DeployStatusLike) => void) | null = null

  /**
   * 最近一次优选的结果（可复制格式：`IP:Port#COLO`）。
   *
   * 回填面板时用。放在模块级是因为 `renderScanResult`（模块级函数）
   * 要写它，而「回填」按钮（bindScan 内）要读它。
   */
  let lastScanLines: string[] = []

  /** 当前账号 ID（检测后填充） */
  let currentAccountId = ''
  /** 账户上下文版本号：切换 / 新建 / 删除账户时递增，用于丢弃在途的旧账号探测结果 */
  let accountContextGen = 0
  /** 防止移动端双击「添加并保存」并发创建多份空账户 */
  let savingToken = false
  /** 当前账号的可读标识（名称 + ID），并入 KV 提示显示 */
  let detectedAccountLabel = ''
  /** KV 选择的引导语（自动选中 / 多实例待选 / 无实例） */
  let kvGuidance = ''
  /** KV 候选列表 */
  let kvOptions: Array<{
    id: string
    title: string
    ownership: 'instance' | 'foreign' | 'cfpilot' | 'empty'
    controlProject?: string
    dataProject?: string
    at?: string
    build?: string
  }> = []

  async function refreshCredState(): Promise<void> {
    const state = await window.cfpilot.credentialsState()
    const badge = document.getElementById('tokenBadge')!
    if (state.hasToken) {
      badge.textContent = '已保存'
      badge.className = 'badge ok'
    } else {
      badge.textContent = '未保存'
      badge.className = 'badge info'
    }
    // 令牌与密码不回显：只在输入框留 placeholder
    $('cfToken').value = ''
    $('panelPassword').value = ''
    if (state.accountId) currentAccountId = state.accountId

    // ⚠️ 这里**不再**顺手拉 KV 列表。
    //
    // 早前在「刷新凭据状态」里也拉一次，而启动流程紧接着还会跑
    // detectAccountAndGuide()（它自己要 loadKvOptions）。
    // 结果是同一个 KV 列表被打两遍：每拉一次都要按命名空间逐个读部署清单，
    // 6 个命名空间就是十几个 Cloudflare API 请求 ——
    // 在跨境链路上等于把「检测要多久」直接翻倍，还多一倍失败概率
    // （实测第二次撞上 tls: unrecognized name 就直接把整次检测判成失败）。
    //
    // 现在 KV 列表只由 detectAccountAndGuide / loadKvOptions 的单一入口拉取。

    // 自动选中当前账户保存的 KV
    //
    // 多账户场景下，每个账户通常对应一个 KV（一个 KV = 一个实例）。
    // 切来切去时如果不同步 KV 下拉框，用户很容易在 A 账户下
    // 看到 B 账户的 KV 列表并选错，导致部署到别的实例上。
    //
    // 这里只在「下拉框里确实有这个选项」时才选中，
    // 避免把不存在的 id 写进去（那会让 select.value 变成空串）。
    const wantKv = (state.kvNamespaceId ?? '').trim()
    if (wantKv) {
      const sel = $sel('kvSelect')
      const exists = Array.from(sel.options).some((o) => o.value === wantKv)
      if (exists && sel.value !== wantKv) {
        sel.value = wantKv
        updateKvHint()
      }
    }
  }

  /** 把 KV 选项渲染进下拉框 */
  function renderKvOptions(selectedId?: string): void {
    const select = $sel('kvSelect')
    select.innerHTML = ''
    if (kvOptions.length === 0) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = currentAccountId ? '（该账号下还没有 KV）' : '— 请先检测账号 —'
      select.appendChild(opt)
      return
    }
    for (const item of kvOptions) {
      const opt = document.createElement('option')
      opt.value = item.id
      if (item.ownership === 'instance') {
        opt.textContent = `● ${item.title} — 实例 ${item.controlProject}/${item.dataProject}（${item.at ?? ''}）`
      } else if (item.ownership === 'foreign') {
        // 被其他项目占用的命名空间：直接禁用，不给选中的机会。
        // 服务端 assertKvOwnership 也会硬拒绝，这里是第一道防线。
        opt.textContent = `✕ ${item.title} — 已被其他项目占用（不可用）`
        opt.disabled = true
      } else if (item.ownership === 'cfpilot') {
        opt.textContent = `○ ${item.title} — 含 CFPilot 残留配置`
      } else {
        opt.textContent = `○ ${item.title} — 空命名空间`
      }
      select.appendChild(opt)
    }
    if (selectedId) select.value = selectedId
    updateKvHint()
  }

  /** 根据当前选中的 KV 更新提示与部署页显示 */
  function updateKvHint(): void {
    const select = $sel('kvSelect')
    const id = select.value
    const item = kvOptions.find((o) => o.id === id)
    const hint = $text('kvHint')
    // ⚠️ 这里**不放目标账号信息**：账号在「当前使用」下拉里已经可见，
    // 再往这行注释里塞一遍只会让它变长、把真正的排障线索挤没。
    if (!item) {
      hint.textContent = currentAccountId
        ? kvGuidance || '请选择一个命名空间（全新部署时会自动创建 KV）。'
        : '选择账户后会自动检测账号与实例；检测到已部署实例会自动选中对应的 KV。'
      return
    }
    if (item.ownership === 'instance') {
      hint.textContent =
        `控制面 ${item.controlProject} / 数据面 ${item.dataProject}，部署于 ${item.at}。` + (kvGuidance ? ' ' + kvGuidance : '')
    } else if (item.ownership === 'foreign') {
      hint.textContent =
        '此命名空间已被其他项目占用，不能用于 CFPilot。' +
        'CFPilot 的数据面已完全自研，两者不再共用同一 KV' +
        '（会共享配额、混淆配置、让排查变难）。请到「部署」页新建一个实例。'
    } else if (item.ownership === 'cfpilot') {
      hint.textContent =
        '此命名空间含 CFPilot 的 CONFIG 键但没有部署清单（残留配置）。' +
        '部署会覆盖它，除非你确实知道自己在做什么。'
    } else {
      hint.textContent = '空命名空间，可用于部署新实例。'
    }
    // 换了 KV 之后，之前那次检测结果就不适用了 —— 清掉，回到本地留档显示。
    deployChecked = null
    autoDeployLabel = '开始部署'
    autoDeployPrimary = true
    autoDeployHint = '请先点击「检查部署状态」按钮判断部署操作选择。'
    syncDeployButton()
    // KV 列表变化后，部署页的「部署实例」信息也要跟着更新
    // （控制面 / 数据面项目名就来自这份列表）。
    void loadLocalDeployInfo()
  }

  /** 拉取 KV 列表 */
  async function loadKvOptions(expectedGen?: number): Promise<void> {
    if (!currentAccountId) {
      log('请先点「检测账号」', 'warn')
      return
    }
    const targetAccountId = currentAccountId
    log('读取 KV 列表…')
    const result = await window.cfpilot.listKvOptions(targetAccountId)
    if (expectedGen !== undefined && expectedGen !== accountContextGen) return
    kvOptions = result.options
    const state = await window.cfpilot.credentialsState()
    if (expectedGen !== undefined && expectedGen !== accountContextGen) return
    renderKvOptions(state.kvNamespaceId || undefined)
    log(`共 ${kvOptions.length} 个命名空间`, 'ok')
  }


  /** 「当前使用」下拉框里代表「新建账户」的哨兵值（不会与真实 profile id 冲突） */
  const NEW_PROFILE_VALUE = '__new__'

  /** 当前所有账户配置（渲染层缓存，不含 Token 明文） */
  let profiles: CFPilotProfileView[] = []

  /**
   * 重新拉取账户列表并渲染下拉框。
  /**
   * 重新拉取账户列表并渲染下拉框。
   *
   * - **`__new__`「＋ 新建账户」**：始终放在最下面。
   *   选中它 = 进入「新建」模式，Token 输入框后面显示「添加并保存」。
   * - **已有账户**：选中 = 切换过去，按钮显示「修改并保存」。
   *
   * 这样「新建 / 切换 / 修改」三个动作都收敛到「当前使用」这一个控件上，
   * 不再需要额外的「新建账户」按钮 —— 早前那个按钮用 `prompt()` 取名字，
   * 在 Electron 里没有反应，而且即使能弹也容易被误解成「已经建好了」。
   */
  async function refreshProfiles(selectId?: string): Promise<void> {
    profiles = await window.cfpilot.listProfiles()
    const sel = $sel('profileSelect')
    const previous = sel.value
    sel.innerHTML = ''

    for (const p of profiles) {
      const opt = document.createElement('option')
      opt.value = p.id
      const marks: string[] = []
      if (!p.hasToken) marks.push('未填 Token')
      if (p.accountName) marks.push(p.accountName)
      else if (p.accountId) marks.push(p.accountId.slice(0, 8))
      const suffix = marks.length > 0 ? ` — ${marks.join(' · ')}` : ''
      opt.textContent = (p.active ? '● ' : '○ ') + p.name + suffix
      sel.appendChild(opt)
    }

    // 新建项永远在最后
    const newOpt = document.createElement('option')
    newOpt.value = NEW_PROFILE_VALUE
    newOpt.textContent = '＋ 新建账户'
    sel.appendChild(newOpt)

    // 对齐：优先显式指定（新建账户成功后要切到新账户），
    // 其次保持用户刚选的那一项，其次激活项。
    //
    // ⚠️ 早前无条件「previous === __new__ 就保持 __new__」，于是
    // 「新建账户 → 填 Token → 添加并保存」之后下拉仍停在「＋ 新建账户」，
    // 用户看不到刚建好的账户，还会以为没保存成功。
    const active = profiles.find((p) => p.active)
    if (selectId && profiles.some((p) => p.id === selectId)) sel.value = selectId
    else if (previous === NEW_PROFILE_VALUE) sel.value = NEW_PROFILE_VALUE
    else if (active) sel.value = active.id
    else sel.value = NEW_PROFILE_VALUE

    $text('profileBadge').textContent = `${profiles.length} 个`
    updateProfileMode()
  }

  /** 下拉框是否停在「新建」项 */
  function isNewMode(): boolean {
    return $sel('profileSelect').value === NEW_PROFILE_VALUE
  }

  /**
   * 根据「当前使用」的选择同步界面状态。
   *
   * - 新建模式：按钮「添加并保存」、提示怎么填、清空输入框
   * - 已有账户：按钮「修改并保存」、显示是否已配 Token
   */
  function updateProfileMode(): void {
    const btn = document.getElementById('btnSaveToken') as HTMLButtonElement | null
    const hint = $text('profileHint')
    const tokenBadge = $text('tokenBadge')
    if (!btn) return

    if (isNewMode()) {
      btn.textContent = '添加并保存'
      btn.classList.add('btn-primary')
      btn.classList.remove('btn-ghost')
      tokenBadge.textContent = '待填写'
      tokenBadge.className = 'badge info'
      if (hint) {
        hint.textContent =
          '正在新建账户：粘贴一个 Cloudflare API Token 后点「添加并保存」。' +
          '不同账号用不同的 Token，各自独立保存。'
      }
      return
    }

    const target = profiles.find((p) => p.id === $sel('profileSelect').value)
    btn.textContent = '修改并保存'
    btn.classList.remove('btn-primary')
    btn.classList.add('btn-ghost')
    if (target) {
      tokenBadge.textContent = target.hasToken ? '已保存' : '未保存'
      tokenBadge.className = target.hasToken ? 'badge ok' : 'badge warn'
    }
    if (hint) {
      hint.textContent =
        '当前使用该账户。修改 Token 请右侧粘贴后「修改并保存」；'
    }
  }

  /**
   * 切换账户后清空上一账户的所有上下文，避免误操作。
   *
   * ## ⚠️ 必须连「部署页」一起清（2026-10-28 修的真实串号）
   *
   * 之前只清了凭据页的框（Token / 面板密码），**部署页的 5 个输入框没清**：
   *
   *   controlProject / dataProject / panelPath / wsPath / deployPanelPassword
   *
   * 而后端 `handleDeployRun` 会把它们**无条件写进部署**
   * （`deploy_routes.go`：`opt.ControlProject = req.ControlProject` …），
   * 且这些值**优先于清单**（非空就不随机生成）。
   *
   * 触发路径：账户 A 下在部署页填过项目名 / 面板路径 / WS 路径 / 面板密码
   * → 切到账户 B → **不回头看部署页**直接点「开始部署」
   * → A 的面板密码变成 B 实例的面板密码，A 的 WS 路径写进 B 的 KV CONFIG。
   *
   * Cloudflare 的 KV 是账号作用域，**挡不住这种串号** ——
   * 因为写进去的是**当前账户自己的 KV**，内容却是上一个账户的凭据。
   */
  function resetAccountContext(): void {
    accountContextGen++
    currentAccountId = ''
    detectedAccountLabel = ''
    kvGuidance = ''
    kvOptions = []
    renderKvOptions()
    updateKvHint()
    $('cfToken').value = ''
    $('panelPassword').value = ''
    clearCredAlert()

    // 部署页的 5 个框：跨账户残留会造成凭据泄漏，必须一起清
    clearDeployFormFields()
  }

  /**
   * 清空部署页的输入框。
   *
   * 单独抽出来是因为除了「切换账户」，「新建账户模式」也要清同一批框。
   *
   * ⚠️ 这里**必须包含「数据面域名」（dataHost）**：
   * 它决定控制面 DATA_HOST（订阅里节点的 sni/host）。
   * 漏清的后果（2026-11-02 真机事故）：
   * 账号 A 更新部署 → 表单里留下 A 的数据面域名 → 切到账号 B →
   * 点「检查部署状态」不会覆盖已填内容 → 直接点「更新部署」→
   * **A 的域名被写进 B 的控制面 DATA_HOST** → B 的节点全部 -1。
   *
   * 同理，「数据面部署形态」也是账号相关的：A 选了 Workers，
   * 切到 B 后 B 也被悄悄按 Workers 部署。
   */
  function clearDeployFormFields(): void {
    for (const id of [
      'controlProject',
      'dataProject',
      'panelPath',
      'wsPath',
      'deployPanelPassword',
      // 数据面域名：跨账号残留会写坏 DATA_HOST（见上面的说明）
      'dataHost',
    ]) {
      const el = document.getElementById(id) as HTMLInputElement | null
      if (el) el.value = ''
    }
    // 内核版本：回到「最新」。切账号时保留上一个账号选过的旧版本，
    // 等于悄悄把新账号也钉在一个过期内核上。
    const kernelSel = document.getElementById('deployKernelVersion') as HTMLSelectElement | null
    if (kernelSel) kernelSel.value = ''
    // 数据面部署形态：回到默认（Pages），并允许「检查部署状态」按新账号的清单回填。
    dataPlaneTouched = false
    const planeRadio = document.querySelector(
      'input[name="dataPlane"][value="pages"]'
    ) as HTMLInputElement | null
    if (planeRadio) {
      planeRadio.checked = true
      syncDataPlaneUI()
    }
  }


  /* ------------------------------------------------------------------ */
  /* 部署页：内核版本下拉框（回滚 / 钉版本）                              */
  /* ------------------------------------------------------------------ */

  /** 内核版本列表是否已拉取过（避免每次展开都打接口）。 */
  let kernelOptionsLoaded = false

  /**
   * 填充「内核版本」下拉框。
   *
   * 默认项 value 为空串 = 不指定版本（后端按「通道 → 包 Release → 内置」自动选版）。
   * 可选版本来自后端只读接口；查不到就只留默认项 —— 绝不能因此挡住部署。
   *
   * 浏览器 / 容器外壳没有这个方法（feature-detect），同样只留默认项。
   */
  async function loadKernelOptions(force = false): Promise<void> {
    if (kernelOptionsLoaded && !force) return
    const sel = $sel('deployKernelVersion')
    const listFn = window.cfpilot.listKernelVersions
    if (typeof listFn !== 'function') {
      kernelOptionsLoaded = true
      return
    }
    const previous = sel.value
    let versions: string[] = []
    let current = ''
    try {
      const r = await listFn.call(window.cfpilot)
      versions = Array.isArray(r?.versions) ? r.versions : []
      current = r?.current ?? ''
    } catch {
      // 查询失败（离线 / 镜像都不通）只少一批可选项，不影响部署
      versions = []
    }
    sel.innerHTML = ''
    const latest = document.createElement('option')
    latest.value = ''
    latest.textContent = '最新（自动选版）'
    sel.appendChild(latest)
    for (const v of versions) {
      // 后端返回的标签形如 k202612070814（内核）或 0.73.1（包 Release）
      const opt = document.createElement('option')
      opt.value = v
      opt.textContent = v === current ? `${v}（本程序内置）` : v
      sel.appendChild(opt)
    }
    // 保留用户原来的选择；那一版已经不在列表里也照留（后端仍会照认）
    if (previous) {
      if (!Array.from(sel.options).some((o) => o.value === previous)) {
        const keep = document.createElement('option')
        keep.value = previous
        keep.textContent = previous
        sel.appendChild(keep)
      }
      sel.value = previous
    }
    kernelOptionsLoaded = true
  }
  /** 绑定账户管理相关事件 */
  /**
   * 运行状态卡片
   *
   * 展示**本地可确证**的信息：本地服务、部署实例、内核版本、环境提示。
   *
   * 为什么不做「账号级用量监控」：Pages 不向 Worker 暴露账号级计量；
   * GraphQL 的字段随平台版本漂移且不支持内省，写死字段名迟早失效。
   * 所以平台侧请求量与配额交给控制台，这里给一个直达入口。
   */
  function fmtUptime(seconds: number): string {
    if (!seconds || seconds < 0) return '—'
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    if (d > 0) return d + ' 天 ' + h + ' 小时'
    if (h > 0) return h + ' 小时 ' + m + ' 分'
    return m + ' 分钟'
  }

  /**
   * 让长文本横向滚动，且**不会滚到一半就消失**。
   *
   * 位移量必须按「超出部分」算：内容宽度 − 容器宽度。
   * 早前用 translateX(-100%)（按元素自身宽度位移），
   * 结果整段文本被一次性滑出容器 —— 用户看到的就是「滚一半就没了」。
   *
   * @param wrap 外层（overflow:hidden 的容器）
   * @param inner 内层（承载文本的元素）
   */
  function setupMarquee(wrap: HTMLElement | null, inner: HTMLElement | null): void {
    if (!wrap || !inner) return
    const apply = (): void => {
      const delta = inner.scrollWidth - wrap.clientWidth
      if (delta > 2) {
        wrap.style.setProperty('--mq-delta', delta + 'px')
        wrap.classList.add('scroll')
      } else {
        wrap.style.removeProperty('--mq-delta')
        wrap.classList.remove('scroll')
      }
    }
    apply()
    // 窗口宽度变化后超出量会变，重算一次（用 dataset 标记避免重复绑定）
    if (wrap.dataset.mqBound !== '1') {
      wrap.dataset.mqBound = '1'
      window.addEventListener('resize', apply)
    }
  }

  /**
   * 运行状态：部署实例那一行的展示内容（账号 · KV · 控制面/数据面）。
   *
   * warn=true 时整行红色高亮 —— 用于「凭据页没选账号 / 识别不到账号」：
   * 直接部署必然失败，必须让用户在部署前就看懂原因，而不是部署报错后再翻日志。
   */
  function renderDeployInstance(text: string, highlight: boolean, warn = false): void {
    const el = $text('rtDeploy')
    const wrap = document.getElementById('rtDeployWrap')
    el.textContent = text
    el.classList.toggle('rt-hl', highlight)
    el.classList.toggle('rt-warn', warn)
    if (wrap) {
      wrap.title = text
      setupMarquee(wrap, el)
    }
  }

  /**
   * 运行状态：内核版本那一行。
   *
   * html 参数用于把「可升级」这类片段单独着色（内容全部经过转义）。
   */
  function renderKernelInfo(text: string, highlight: boolean, title: string, html?: string): void {
    const el = $text('rtKernel')
    const wrap = document.getElementById('rtKernelWrap')
    if (html) {
      el.innerHTML = html
    } else {
      el.textContent = text
    }
    el.classList.toggle('rt-hl', highlight)
    if (wrap) {
      wrap.title = title || text
      setupMarquee(wrap, el)
    }
  }

  /**
   * 常态显示：**只用本机信息**，不调用 Token。
   *
   * 内核版本 = 本程序内置的 + 最近一次部署留档的；
   * 部署实例 = 账号 · KV 名称 · 控制面/数据面项目名。
   */
  async function loadLocalDeployInfo(): Promise<void> {
    try {
      const info = await window.cfpilot.getLocalDeployInfo()
      const snap = info?.snapshot
      const localVersion = info?.localKernelVersion || ''
      const localBuild = info?.localBuild || ''

      // 凭据页已加载的 KV 列表（带控制面 / 数据面项目名）
      const selectedKv = $sel('kvSelect')?.value || ''
      const option = kvOptions.find((o) => o.id === (snap?.kvNamespaceId || selectedKv))
      // 本机已知的实例索引（KV 列表读取时由后端缓存到这里）
      const known = (info as { instances?: Record<string, { kvTitle?: string; controlProject?: string; dataProject?: string; kernelVersion?: string; build?: string; at?: string }> })?.instances
      const local = known ? known[snap?.kvNamespaceId || selectedKv] : undefined

      // 部署实例：账号邮箱 · 控制面 / 数据面
      // 三个来源依次兜底：本地快照 → 凭据页已加载的 KV 列表 → 本机实例索引。
      // 老用户没有本地快照（那是本版本才写的），光看它只能显示账号邮箱。
      const account = snap?.accountName || info?.accountName || detectedAccountLabel || ''
      const control = snap?.controlProject || option?.controlProject || local?.controlProject || ''
      const data = snap?.dataProject || option?.dataProject || local?.dataProject || ''
      const instanceParts: string[] = []
      if (account) instanceParts.push(account)
      if (control || data) instanceParts.push((control || '?') + ' / ' + (data || '?'))
      if (instanceParts.length > 0) {
        renderDeployInstance(instanceParts.join(' · '), true)
      } else {
        // 凭据页没选账户 / 识别不到：部署必然失败，用醒目警告让用户先懂原因
        renderDeployInstance(
          '⚠️ 未选择账户 —— 请先到「凭据」页检测账号，否则部署会失败',
          true,
          true
        )
      }

      // 内核版本：本程序内置 + 最近一次部署
      //
      // ⚠️ 已经点过「检查部署状态」时**不要**用本地信息覆盖检测结果 ——
      // 那会把「当前已部署 / 最新发布」冲掉，用户点了按钮却看不到变化。
      if (deployChecked) {
        return
      }
      const localText =
        '本程序内置 ' + (localVersion ? 'v' + localVersion : '未知') + (localBuild ? ' · ' + localBuild : '')
      const lastVersion = snap?.kernelVersion || local?.kernelVersion
      const lastBuild = snap?.build || local?.build
      const lastText = lastVersion
        ? '最近部署 v' + lastVersion + (lastBuild ? ' · ' + lastBuild : '')
        : ''
      renderKernelInfo(
        [localText, lastText].filter(Boolean).join(' ｜ '),
        true,
        '本程序内置 = 当前桌面版自带的内核产物；最近部署 = 本机留档的上一次部署记录'
      )
    } catch {
      renderDeployInstance('⚠️ 读取部署信息失败 —— 请到「凭据」页重新检测账号', true, true)
      renderKernelInfo('读取失败', false, '')
    }
  }

  /**
   * 把真实的数据目录填进界面里标了路径的位置。
   *
   * 设置、凭据、日志三个文件都在数据目录下，所以按文件名拼就行。
   * 拿不到目录时保持界面上的默认文案（宁可粗略也别写个错的路径）。
   */
  function applyDataDir(dir: string): void {
    const base = dir.replace(/[\\/]+$/, '')
    const targets: Array<[string, string]> = [
      ['pathSecrets', base + sep() + 'secrets.json'],
      ['pathLog', base + sep() + 'cfpilot.log'],
    ]
    for (const [id, text] of targets) {
      const el = document.getElementById(id)
      if (el) el.textContent = text
    }
  }

  /** 拼路径分隔符（Windows 是 \，其它是 /）。 */
  function sep(): string {
    return /\\/.test(navigator.userAgent) ? '\\' : '/'
  }

  async function loadRuntimeStatus(): Promise<void> {
    // 本机版本（真实值，不用「运行中」这种没有信息量的说法）
    try {
      const st = await window.cfpilot.serviceStatus()
      $text('rtLocal').textContent =
        '运行中 · 端口 ' + st.port + ' · 已运行 ' + fmtUptime(st.uptimeSeconds) + (st.version ? ' · v' + st.version : '')
      // 左上角 logo 下方也标一下版本 —— 用户第一眼就能确认跑的是哪个版本。
      const badge = document.getElementById('appVersion')
      const meshBuild = st.variant === 'mesh'
      if (badge) {
        // 两个产物的版本号完全相同（同一 tag、同一版本源），只在界面上标出变体，
        // 否则用户拿到 +mesh 安装包和普通 exe 时根本分不清自己开的是哪个。
        badge.textContent = st.version ? 'v' + st.version + (meshBuild ? ' +mesh' : '') : ''
        const parts: string[] = []
        if (st.version) parts.push('本程序版本 ' + st.version + (meshBuild ? '（+mesh 组网版）' : '（普通版）'))
        if (st.uiBuild) {
          parts.push('界面构建 ' + st.uiBuild)
          badge.textContent += ' · ui:' + st.uiBuild
        }
        badge.title = parts.join('\n')
      }
      // 窗口 / 标签页标题：+mesh 版按用户要求显示「CFPilot +mesh」，
      // 普通版跟随横幅（Linux 原生标题栏与浏览器标签读的就是 document.title）。
      document.title = meshBuild ? 'CFPilot +mesh' : 'CFPilot 部署与网络维护'
      // 标识与 favicon 跟着变体走：+mesh 版换成青底板 + 对等节点那一套，
      // 否则用户从任务栏 / 标签页上看不出自己开的是哪个版本。
      document.documentElement.dataset.variant = meshBuild ? 'mesh' : 'normal'
      const favicon = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
      const faviconHref = meshBuild ? favicon?.dataset.mesh : favicon?.dataset.normal
      if (favicon && faviconHref) favicon.href = faviconHref
      // 凭据与日志的真实路径。
      //
      // ⚠️ 不能写死：桌面版在用户目录，安卓版在应用私有目录 ——
      //    写死的路径在别的平台上就是错的，用户按它去找会找不到。
      if (st.dataDir) {
        applyDataDir(st.dataDir)
      }
    } catch {
      $text('rtLocal').textContent = '读取失败'
    }
    try {
      const env = await window.cfpilot.checkEnvironment()
      const findings = env.findings || []
      // 显示**实际问题**，而不是"N 项提示"；过长时用横向滚动展示
      const text = findings.length ? findings.join('；') : '未发现干扰因素'
      $text('rtEnv').textContent = text
      const wrap = document.getElementById('rtEnvWrap')
      if (wrap) {
        wrap.title = text
        setupMarquee(wrap, $text('rtEnv'))
      }
    } catch {
      $text('rtEnv').textContent = '读取失败'
    }
    await loadLocalDeployInfo()
  }

  function bindRuntime(): void {
    // 「刷新」按钮已移除：刷新职责由「检查部署状态」接管。
    const analytics = document.getElementById('btnRtAnalytics')
    if (analytics) {
      analytics.addEventListener('click', () => {
        void window.cfpilot
          .detectAccount()
          .then((acc) => {
            const url = acc && acc.accountId
              ? 'https://dash.cloudflare.com/?account=' + acc.accountId
              : 'https://dash.cloudflare.com/'
            return window.cfpilot.openExternal(url)
          })
          .catch(() => window.cfpilot.openExternal('https://dash.cloudflare.com/'))
      })
    }
    void loadRuntimeStatus()
  }

  function bindProfiles(): void {
    $sel('profileSelect').addEventListener('change', async () => {
      // 选「新建」：不落盘、不切换，只是进入新建模式
      if (isNewMode()) {
        log('已切换到「新建账户」模式，粘贴 Token 后点「添加并保存」')
        resetAccountContext()
        updateProfileMode()
        kvGuidance = '填好 Token 并「添加并保存」后会自动检测账号。'
        updateKvHint()
        return
      }

      const id = $sel('profileSelect').value
      const target = profiles.find((p) => p.id === id)
      if (!target) { updateProfileMode(); return }

      log(`切换账户：${target.name}`)
      const res = await window.cfpilot.switchProfile(id)
      if (!res.ok) {
        log('切换失败', 'err')
        await refreshProfiles()
        return
      }

      resetAccountContext()
      await refreshProfiles()
      await refreshCredState()
      updateProfileMode()

      // 切到已有账户时**自动检测账号**（用户要求 2026-10-26）
      if (target.hasToken) {
        // detectAccountAndGuide 内部会 loadKvOptions，
        // 之后 refreshCredState 已经把该账户的 KV 选中了
        await detectAccountAndGuide()
      } else {
        kvGuidance = '该账户还没填 Token，请粘贴后点「修改并保存」。'
        updateKvHint()
      }
    })

    document.getElementById('btnProfileDelete')!.addEventListener('click', async () => {
      try {
        const id = $sel('profileSelect').value
        if (isNewMode()) {
          log('当前停在「新建账户」，没有可删除的账户', 'warn')
          return
        }
        const target = profiles.find((p) => p.id === id)
        if (!target) { log('请先选择一个账户', 'warn'); return }
        if (
          !confirm(
            `确定删除本地账户配置「${target.name}」？\n\n` +
              '只删除本机保存的凭据，不会影响 Cloudflare 上已部署的项目，' +
              '也不影响订阅地址。'
          )
        ) {
          return
        }
        const res = await window.cfpilot.deleteProfile(target.id)
        if (!res.deleted) { log('删除失败：找不到该配置', 'err'); return }
        log(`已删除本地账户「${target.name}」`, 'ok')
        resetAccountContext()
        await refreshProfiles()
        await refreshCredState()
        updateProfileMode()
        void loadLocalDeployInfo()
        if (hasActiveToken()) {
          await detectAccountAndGuide()
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        log('删除账户失败：' + msg, 'err')
        showCredAlert('danger', '删除账户失败：' + escapeHtml(msg))
      }
    })

    // ---- 面板请求代理 ----
    //
    // 回填与面板登录要访问控制面域名（常是 *.pages.dev），部分网络下直连会被阻断。
    // 这里填一次就与客户端怎么配无关；留空则按环境变量 → 系统代理 → 直连。
    const loadPanelProxy = async (): Promise<void> => {
      const input = document.getElementById('panelProxy') as HTMLInputElement | null
      const hint = document.getElementById('panelProxyHint')
      try {
        const r = await window.cfpilot.getPanelProxy()
        if (!r.ok) {
          if (hint) hint.textContent = r.error ?? '读取失败'
          return
        }
        if (input) input.value = r.proxy ?? ''
        if (hint) {
          hint.textContent = r.proxy
            ? '当前生效：' + (r.effective ?? r.proxy)
            : '留空 = 自动。当前实际走：' + (r.effective ?? '直连')
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        if (hint) hint.textContent = '读取失败：' + msg
      }
    }
    void loadPanelProxy()

    document.getElementById('btnSavePanelProxy')!.addEventListener('click', async () => {
      const input = document.getElementById('panelProxy') as HTMLInputElement | null
      const btn = document.getElementById('btnSavePanelProxy') as HTMLButtonElement | null
      if (!input) return
      if (btn) btn.disabled = true
      try {
        const r = await window.cfpilot.savePanelProxy(input.value)
        if (!r.ok) {
          log('代理保存失败：' + (r.error ?? '未知错误'), 'err')
          return
        }
        input.value = r.proxy ?? ''
        const hint = document.getElementById('panelProxyHint')
        if (hint) {
          hint.textContent = r.proxy
            ? '当前生效：' + (r.effective ?? r.proxy)
            : '留空 = 自动。当前实际走：' + (r.effective ?? '直连')
        }
        log('面板请求代理已保存：' + (r.proxy || '不指定（自动）'), 'ok')
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        log('代理保存失败：' + msg, 'err')
      } finally {
        if (btn) btn.disabled = false
      }
    })

    document.getElementById('btnSavePanelPw')!.addEventListener('click', async () => {
      if (isNewMode()) {
        log('请先添加账户（粘贴 Token 并保存）再修改面板密码', 'warn')
        return
      }
      const pw = $('panelPassword').value.trim()
      if (!pw) { log('请先填写新的面板密码', 'warn'); return }
      const kvId = $sel('kvSelect').value.trim()
      if (!kvId) {
        log('请先在上方选择已部署实例的 KV', 'warn')
        return
      }
      const btn = document.getElementById('btnSavePanelPw') as HTMLButtonElement | null
      if (btn) btn.disabled = true
      try {
        // 面板密码在 Pages 的加密环境变量里，KV 里的哈希由它派生，
        // 因此只能靠一次更新部署写回；最终结果走 onDeployStatus。
        await window.cfpilot.changePanelPassword(pw, kvId)
        $('panelPassword').value = ''
        log('⏳ 已开始更新面板密码：需要重新部署控制面，通常 1–3 分钟。期间面板可能短暂不可用。')
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        log('修改面板密码失败：' + msg, 'err')
      } finally {
        if (btn) btn.disabled = false
      }
    })
  }

  /**
   * 在凭据页显示一条**醒目**提示。
   *
   * ## 为什么必须醒目
   *
   * 用户一个 Cloudflare 账号下可能存在**多个** CFPilot 实例（多个 KV）。
   * 一旦选错 KV，后续「部署 / 优选 / 回填 / 订阅」会全部作用到**别的实例**上，
   * 而且不会有任何报错 —— 只会在很久以后表现为「面板数据不对」「回填没生效」。
   * 所以「没检测到实例」和「检测到多个实例」这两种情况必须一眼看见。
   */
  function showCredAlert(kind: 'ok' | 'warn' | 'danger', html: string): void {
    const box = document.getElementById('credAlert')
    if (!box) return
    const icon = document.createElement('span')
    icon.className = 'ico'
    icon.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-' + (kind === 'ok' ? 'check-circle' : kind === 'warn' ? 'warning' : 'stop') + '"></use></svg>'
    // ⚠️ 类名不能叫 body —— 全局 .body 是应用布局的 flex 列，会把提示文字拆成一行一个
    const body = document.createElement('span')
    body.className = 'msg'
    body.innerHTML = html
    box.className = 'cred-alert ' + kind
    box.replaceChildren(icon, body)
    box.hidden = false
  }

  /** 清掉醒目提示（切换账户 / 重新检测时） */
  function clearCredAlert(): void {
    const box = document.getElementById('credAlert')
    if (!box) return
    box.hidden = true
    box.replaceChildren()
  }

  /**
   * 检测账号，并按「该账号下 CFPilot 实例的个数」自动决定 KV 选择。
   *
   * 规则（用户 2026-10-29 要求）：
   *   - **0 个实例** → 醒目提示「未检查到CFPilot 实例，请到「部署」页全新部署」
   *   - **1 个实例** → 自动选中并保存（唯一实例不用问，少一步操作）
   *   - **≥2 个实例** → 醒目提示「请在下方选择 KV」（绝不替用户猜）
   */
  async function detectAccountAndGuide(targetProfileId?: string): Promise<void> {
    if (!targetProfileId && !hasActiveToken()) return
    const myGen = ++accountContextGen
    const activeBefore = targetProfileId
      ? profiles.find((p) => p.id === targetProfileId)
      : profiles.find((p) => p.active)
    const profileId = targetProfileId || activeBefore?.id || undefined
    clearCredAlert()
    log('检测账号…')
    try {
      const result = await window.cfpilot.detectAccount(profileId)
      if (myGen !== accountContextGen) return

      let accountId = result.accountId || ''
      let accountName = result.accountName || ''
      if (!accountId && Array.isArray(result.accounts) && result.accounts.length > 0) {
        accountId = result.accounts[0].id || ''
        accountName = result.accounts[0].name || ''
        log(
          `该 Token 下检测到 ${result.accounts.length} 个账号，已默认选中第一个：${accountName || accountId}`,
          'warn'
        )
      }

      // 「目标账号」不再单独占一行：可读标识并入 KV 提示。
      detectedAccountLabel = accountName
        ? accountName + '（' + accountId + '）'
        : accountId || ''
      if (!accountId) {
        kvGuidance = '没能读到账号，请检查 Token 权限是否正确。'
        updateKvHint()
        showCredAlert(
          'danger',
          '没能读到账号：请确认 Token 带有 <code>Account / Account Settings / Read</code> 权限。'
        )
        return
      }
      currentAccountId = accountId

      // 把账号名写回目标 profile，下拉框就能显示可读名称
      const targetId = profileId || profiles.find((p) => p.active)?.id
      if (targetId) {
        await window.cfpilot.updateProfile(targetId, {
          accountId,
          accountName,
        })
        if (myGen !== accountContextGen) return
        await refreshProfiles(targetId)
        if (myGen !== accountContextGen) return
      }

      // 读 KV 列表，并判断有没有已部署的 CFPilot 实例
      await loadKvOptions(myGen)
      if (myGen !== accountContextGen) return
      await autoPickKvByInstances()
    } catch (err) {
      if (myGen !== accountContextGen) return
      const msg = err instanceof Error ? err.message : String(err)
      log('检测账号失败：' + msg, 'err')
      kvGuidance = '检测失败：' + msg
      updateKvHint()
      showCredAlert('danger', '检测失败：' + escapeHtml(msg))
    }
  }

  /**
   * 按「实例个数」自动选中 KV 并给出醒目提示。
   *
   * 单独抽出来是因为两条路径都要走它：
   *   1. 点「检测账号」
   *   2. 「当前使用」切到另一个已保存 Token 的账户
   */
  async function autoPickKvByInstances(): Promise<void> {
    const instances = kvOptions.filter((o) => o.ownership === 'instance')

    if (instances.length === 0) {
      kvGuidance = '这个账号下还没有部署过 CFPilot，去「部署」页部署一次即可。'
      updateKvHint()
      showCredAlert('danger', '未检查到CFPilot 实例，请到「部署」页全新部署。')
      log('该账号下没有已部署实例，请到「部署」页全新部署', 'warn')
      return
    }

    if (instances.length === 1) {
      const only = instances[0]
      $sel('kvSelect').value = only.id
      try {
        // 选中即保存：唯一实例没有歧义，不该再让用户点一次「保存」
        await window.cfpilot.saveCredentials({ kvNamespaceId: only.id })
      } catch {
        /* 保存失败不阻断：下拉框当前值仍会用于本次部署 */
      }
      kvGuidance = '已自动选中该账号下唯一的 CFPilot 实例。'
      updateKvHint()
      showCredAlert(
        'ok',
        '已自动选中唯一的 CFPilot 实例 <code>' + escapeHtml(only.title) + '</code>，KV 已保存。'
      )
      log('检测到 1 个实例，已自动选中并保存 KV：' + only.title, 'ok')
      return
    }

    // ≥2 个：绝不替用户选 —— 选错会让所有功能作用到错的实例上
    kvGuidance = '检测到 ' + instances.length + ' 个 CFPilot 实例，请从下方选择本次使用的 KV。'
    updateKvHint()
    showCredAlert(
      'danger',
      '检测到 <b>' + instances.length + '</b> 个 CFPilot 实例，请在下方选择 KV：<br>' +
        instances.map((i) => '<code>' + escapeHtml(i.title) + '</code>').join('、') +
        '<br>选错 KV 会让后续部署 / 优选 / 回填全部作用到别的实例上。'
    )
    log('检测到 ' + instances.length + ' 个实例，请手动选择本次使用的 KV', 'warn')
  }

  /** 当前是否已有可用 Token（激活账户已配置） */
  function hasActiveToken(): boolean {
    const active = profiles.find((p) => p.active)
    return Boolean(active?.hasToken)
  }

  /**
   * 最近一次「检查部署状态」的结果。
   *
   * 有了它，本地快照就不再覆盖检测结果 ——
   * 否则用户点了按钮，内核版本行却还是本地留档，看起来就是「点了没反应」。
   */
  let deployChecked: DeployStatusLike | null = null

  /**
   * 「自动判断」模式下，最近一次「检查部署状态」推导出的按钮文案与提示。
   *
   * ⚠️ 只存**结果**，不直接改 DOM：用户随时会切换本次操作模式，
   * 最终显示什么一律由 syncDeployButton() 按当前模式重新计算。
   */
  let autoDeployLabel = '开始部署'
  let autoDeployPrimary = true
  let autoDeployHint = '请先点击「检查部署状态」按钮判断部署操作选择。'

  /** 是否有长任务在跑（部署 / 扫描）。忙碌期间按钮不能被模式切换重新放开。 */
  let uiBusy = false

  function bindCredentials(): void {
    /**
     * 保存 Token。
     *
     * ## 关键：新建 vs 修改必须走不同路径
     *
     * 于是用户想新建第二个账户时，Token 把**当前账户**覆盖了，
     * 永远建不出第二个。这也是「新建按钮没反应」背后的真实后果。
     */
    document.getElementById('btnSaveToken')!.addEventListener('click', async () => {
      if (savingToken) return
      const saveBtn = document.getElementById('btnSaveToken') as HTMLButtonElement | null
      const profileSel = $sel('profileSelect')
      savingToken = true
      if (saveBtn) saveBtn.disabled = true
      profileSel.disabled = true
      // ⚠️ 这里必须自己接住异常。
      //
      // 这是个 async 处理函数，抛错时是「未处理的 Promise 拒绝」——
      // 浏览器只往控制台写一行，界面上一点动静都没有，
      // 用户看到的症状就是「点了添加并保存，完全没反应」。
      // （适配层其实会抛出可读的错误，比如「未授权：请从托盘菜单重新打开界面」，
      //   但没人接就等于没有。）
      try {
        const token = $('cfToken').value.trim()
        if (!token) {
          log('请先填写 API Token', 'warn')
          $('cfToken').focus()
          return
        }

        if (isNewMode()) {
          // 优先一次原子创建并写入 Token，避免「先建空账户再写 Token」的并发窗口；
          // 兼容旧版外壳忽略第二参数的情况：若返回 hasToken 为假再补一次 updateProfile。
          const created = await window.cfpilot.createProfile('', { cfToken: token })
          if (!created.hasToken) {
            const saved = await window.cfpilot.updateProfile(created.id, { cfToken: token })
            if (!saved.ok) {
              log('新建账户失败：' + (saved.error ?? ''), 'err')
              return
            }
          }
          log(`✅ 已新建账户并保存 Token（${created.name}）`, 'ok')
          resetAccountContext()
          // 显式选中刚创建的账户：后端 Create 已将 ActiveID 指向它，
          // 这里不能再沿用「保持 __new__」的旧规则。
          await refreshProfiles(created.id)
          await refreshCredState()
          // 新建后自动检测，显式指定刚创建的 profileId，避免与其它在途请求串号
          await detectAccountAndGuide(created.id)
          return
        }

        const saved = await window.cfpilot.saveCredentials({ cfToken: token })
        if (saved && saved.saved === false) {
          log('Token 保存失败', 'err')
          return
        }
        log('Token 已更新到当前账户', 'ok')
        resetAccountContext()
        await refreshProfiles()
        await refreshCredState()
        await detectAccountAndGuide()
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        log('保存 Token 失败：' + msg, 'err')
        showCredAlert('danger', '保存 Token 失败：' + escapeHtml(msg))
      } finally {
        savingToken = false
        if (saveBtn) saveBtn.disabled = false
        profileSel.disabled = false
      }
    })

    // 检测账号：**只绑一次**
    //
    // ⚠️ 这里曾经绑了两个监听（一个判断 Token、一个负责建 profile 与探测），
    // 点一次会跑两遍：两次 detectAccount + 两次 loadKvOptions，
    // 多实例场景下两次「自动选中」互相打架。现在合成为一个幂等流程。
    document.getElementById('btnDetect')!.addEventListener('click', async () => {
      const hasToken = hasActiveToken() || Boolean($('cfToken').value.trim())
      if (!hasToken) {
        log('请先填写 API Token 并保存', 'warn')
        showCredAlert('warn', '请先在上方填写 Cloudflare API Token 并点「添加并保存」。')
        return
      }

      // 没有账户配置时先建一份，避免「检测了但没地方存」
      if (profiles.length === 0) {
        log('还没有账户配置，先新建一份…')
        await window.cfpilot.createProfile()
        await refreshProfiles()
      }

      await detectAccountAndGuide()
    })

    document.getElementById('btnKvRefresh')!.addEventListener('click', async () => {
      await loadKvOptions()
    })

    document.getElementById('btnKvManual')!.addEventListener('click', async () => {
      const id = $('kvManual').value.trim()
      if (!id) { log('请先填写 KV 命名空间 ID', 'warn'); return }
      await window.cfpilot.saveCredentials({ kvNamespaceId: id })
      log(`已保存 KV ID：${id}`, 'ok')
      await loadKvOptions()
    })

    // KV 下拉框改变时**自动保存**
    //
    // 用户既然在这个下拉框里选了，意图已经明确 —— 选完立刻落盘。
    // 独立的「保存」按钮已移除（用户 2026-10-29 要求：选中账户与 KV 后自动保存）。
    $('kvSelect').addEventListener('change', async () => {
      updateKvHint()
      const id = $sel('kvSelect').value
      if (!id) return
      try {
        await window.cfpilot.saveCredentials({ kvNamespaceId: id })
      } catch {
        /* 保存失败不打断主流程，下次部署仍会用下拉框当前值 */
      }
    })

    document.querySelectorAll('a[data-url]').forEach((a) => {
      a.addEventListener('click', (e) => {
        e.preventDefault()
        void window.cfpilot.openExternal((a as HTMLElement).dataset.url!)
      })
    })
  }

  function readMode(): 'auto' | 'fresh' | 'update' {
    const el = document.querySelector('input[name="mode"]:checked') as HTMLInputElement | null
    return (el?.value ?? 'auto') as 'auto' | 'fresh' | 'update'
  }

  /** 用户是否手动改过「数据面部署模式」单选框 */
  let dataPlaneTouched = false

  function readDataPlane(): 'pages' | 'workers' {
    const el = document.querySelector('input[name="dataPlane"]:checked') as HTMLInputElement | null
    return el?.value === 'workers' ? 'workers' : 'pages'
  }

  /**
   * 按当前选中的形态切换「自定义域名」输入框的可见性。
   *
   * 模式说明文案已移进各选项的 `title` 悬浮气泡（见 index.html），
   * 这里不再往页面上写第二份 —— 两处文案必然漂移。
   */
  function syncDataPlaneUI(): void {
    const mode = readDataPlane()
    const label = document.getElementById('dataHostLabel')
    if (label) {
      label.textContent = mode === 'workers' ? '节点域名（Workers 模式必填）' : '节点域名（Pages 模式可选）'
    }
    const input = document.getElementById('dataHost') as HTMLInputElement | null
    if (input) {
      input.placeholder = mode === 'workers' ? '必填，如 w1.example.com' : '可留空，如 w1.example.com'
    }
  }

  /**
   * 统一的忙碌态开关。
   *
   * ⚠️ 不要用 `setAttribute('disabled', '')` 来「取消禁用」：
   * HTML 里只要 disabled 属性**存在**就是禁用状态，
   * 设成空字符串仍然禁用，表现为按钮永久变灰、必须重启程序。
   * 必须用 removeAttribute 或直接操作 .disabled 属性。
   */
  function setBusy(busy: boolean): void {
    uiBusy = busy
    for (const id of [
      'btnDeploy',
      'btnCheck',
      'btnScan',
      'btnDetect',
      'btnKvRefresh',
      'btnKvManual',
      'btnAutoDetect',
      'btnSaveTask',
    ]) {
      const el = document.getElementById(id) as HTMLButtonElement | null
      if (el) el.disabled = busy
    }
    // 忙碌态结束不能无条件放开「开始部署」：自动判断且未检查状态时它必须保持置灰。
    if (!busy) syncDeployButton()
  }

  /**
   * 「停止优选」按钮只在扫描期间出现。
   *
   * 从点击开始到收到 scan-result 都算扫描中 —— 后端在拉清单阶段也能被取消，
   * 否则勾了几份慢清单时，用户在「取回清单」这一步没有出口。
   */
  function setScanRunningUI(running: boolean): void {
    const stop = document.getElementById('btnStopScan') as HTMLButtonElement | null
    if (!stop) return
    stop.hidden = !running
    if (running) stop.disabled = false
  }

  /**
   * 统一计算「开始部署」按钮的文案 / 可用性 / 提示。
   *
   * 输入只有两个：当前操作模式（readMode）与是否已检查部署状态（deployChecked）。
   * 「检查部署状态」的结果只影响 auto 模式的文案，不会把按钮状态固定下来 ——
   * 用户切到任意模式都会重新算一遍，按钮名与实际触发的动作始终一致。
   */
  function syncDeployButton(): void {
    const btn = document.getElementById('btnDeploy') as HTMLButtonElement | null
    const hint = document.getElementById('deployActionHint')
    if (!btn) return
    const mode = readMode()

    if (mode === 'auto') {
      btn.textContent = autoDeployLabel
      btn.classList.toggle('btn-primary', autoDeployPrimary)
      btn.classList.toggle('btn-ghost', !autoDeployPrimary)
      // 没点过「检查部署状态」就不允许部署：避免拿过期结论去跑自动判断。
      // 长任务进行中也不能放开（此时切模式会重算按钮，不能把禁用冲掉）。
      btn.disabled = uiBusy || !deployChecked
      if (hint) {
        hint.textContent = deployChecked
          ? autoDeployHint
          : '请先点击「检查部署状态」按钮判断部署操作选择。'
      }
      return
    }

    btn.classList.add('btn-primary')
    btn.classList.remove('btn-ghost')
    btn.disabled = uiBusy
    if (mode === 'update') {
      btn.textContent = '更新现有部署'
      if (hint) {
        hint.textContent = '复用「凭据」页选中的 KV 与原有参数，更新控制面与数据面（不新建实例）。'
      }
    } else {
      btn.textContent = '全新部署'
      if (hint) hint.textContent = '新建独立 KV 与实例，不影响现有部署。'
    }
  }

  /**
   * 部署在途标志：Go 版部署是**异步受理**（接口返回 {started:true}，真正
   * 的成败走 SSE deploy-status 事件）。受理后部署还在后台跑几分钟，
   * 此期间「开始部署」必须保持置灰 —— 否则用户重复点击就是重复部署
   * （每次都是 2 次 CF 发布事件，还可能触发账号风控）。
   *
   * 解锁时机：SSE deploy-status 带出 ok/error（部署真正结束）时；
   * 兜底：SSE 断线可能丢事件，15 分钟后强制解锁（部署本身最坏几分钟）。
   */
  let deployInFlight = false
  let deployInFlightTimer: ReturnType<typeof setTimeout> | null = null

  function markDeployInFlight(): void {
    deployInFlight = true
    if (deployInFlightTimer) clearTimeout(deployInFlightTimer)
    deployInFlightTimer = setTimeout(() => {
      if (deployInFlight) {
        deployInFlight = false
        setBusy(false)
        log('部署等待超时（后台仍在执行，结果以日志为准）—— 已恢复界面', 'warn')
      }
    }, 15 * 60 * 1000)
  }

  function markDeploySettled(): void {
    deployInFlight = false
    if (deployInFlightTimer) {
      clearTimeout(deployInFlightTimer)
      deployInFlightTimer = null
    }
    setBusy(false)
  }

  function bindDeploy(): void {
    // 数据面形态：切换时更新说明文案与「自定义域名」输入框
    document.querySelectorAll('input[name="dataPlane"]').forEach((el) => {
      el.addEventListener('change', () => {
        dataPlaneTouched = true
        syncDataPlaneUI()
      })
    })
    syncDataPlaneUI()

    // 「本次操作」切换时，按钮文案 / 可用性 / 提示必须立刻重新计算：
    // 不能停留在「检查部署状态」算出的那一次结果，否则按钮名与实际动作不符。
    document.querySelectorAll('input[name="mode"]').forEach((el) => {
      el.addEventListener('change', () => {
        syncDeployButton()
        const value = (el as HTMLInputElement).value
        if (value === 'auto') {
          log('已切换到「自动判断」，请点击「检查部署状态」按钮判断部署操作选择')
        } else if (value === 'update') {
          log('已切换到「更新现有部署」，将复用当前 KV 与原有参数')
        } else {
          log('已切换到「全新部署」，将新建独立 KV 与实例')
        }
      })
    })
    // 初始状态：自动判断且尚未检查 → 置灰并提示先检查状态。
    syncDeployButton()

    /**
     * 渲染「部署状态」卡片的函数引用。
     *
     * `checkDeployed()` 的返回值**不会自动渲染**，需要调用方把结果喂进来。
     * `await` 了返回值却丢弃结果 —— 用户点完按钮界面上什么都不变，
     * 日志里只有一句「检查线上部署状态…」。
     *
     * 修法：把渲染逻辑提取成具名函数，两个入口都调它。
     * 但该函数体很长（上百行），且定义在 bindDeploy 靠后位置，
     * 而 btnCheck 处理器在前面 —— 直接用 `const`/`function` 都会有
     * 作用域/提升问题（TDZ 或块级提升不生效）。
     *
     * 所以用「先声明可空引用、定义处赋值」的方式：
     *   - 声明后立即可被前面的闭包引用（只是当时还是 null）
     *   - 赋值发生在 bindDeploy 执行过程中，早于任何用户点击
     */
    document.getElementById('btnDeploy')!.addEventListener('click', async () => {
      // 用下拉框当前选中的 KV；没有选中则自动新建
      //
      // 全新部署本来就必须有一个 KV（内核的配置键全局平铺在里面）。
      // 属于多此一举 —— 部署这一步已经知道需要 KV 了，直接建就好。
      //
      // 而且那个按钮很容易误触，每点一次就在账号下多一个命名空间，
      // 白白消耗免费额度。所以按钮也一并移除了。
      const select = $sel('kvSelect')
      const mode = readMode()
      // 自动判断必须先有检测结果：按钮默认置灰，这里再兜一层，
      // 防止通过键盘 / 脚本绕过禁用状态直接触发部署。
      if (mode === 'auto' && !deployChecked) {
        log('请先点击「检查部署状态」按钮判断部署操作选择', 'warn')
        return
      }

      // Workers 模式必须填节点域名：workers.dev 生产域名会被 Cloudflare 阻断。
      // ⚠️ 必须在建 KV / setBusy 之前拦下 —— 否则会留下一个没有清单的空实例。
      const plane = readDataPlane()
      const hostValue = $('dataHost').value.trim()
      if (plane === 'workers' && !hostValue) {
        log('Workers 模式必须填写自定义节点域名（workers.dev 生产域名会被 Cloudflare 阻断）', 'err')
        const input = document.getElementById('dataHost') as HTMLInputElement | null
        if (input) {
          input.focus()
          input.style.outline = '2px solid var(--danger, #e5484d)'
          setTimeout(() => { input.style.outline = '' }, 2000)
        }
        return
      }
      let kvId = select.value
      if (mode === 'fresh') {
        // 全新部署 = 再开一套实例：**忽略**「Cloudflare 凭据」页选中的 KV，
        // 由后端新建一个独占的命名空间。
        //
        // 内核的 KV 键是全局平铺的（CONFIG / PANEL_PATH / ADMIN_PW_HASH …），
        // 没有实例前缀。拿已有实例的 KV 跑全新部署，等于把新的 UUID / WS 路径 /
        // 面板密码写进原实例的 CONFIG → 原实例的客户端节点全部失效，且无任何报错。
        kvId = ''
        log('全新部署：将新建独立的 KV 命名空间（不使用「凭据」页选中的 KV）')
      } else if (!kvId) {
        log('还没有 KV 命名空间，正在自动创建…')
        if (!currentAccountId) {
          log('请先点「检测账号」再部署（自动建 KV 需要账号 ID）', 'warn')
          return
        }
        try {
          const created = await window.cfpilot.createKvNamespace(currentAccountId)
          if (!created || !created.id) {
            log('自动创建 KV 失败，请到「Cloudflare 凭据」页手动刷新 KV 列表', 'err')
            return
          }
          kvId = created.id
          log(`已自动创建 KV：${created.title}`, 'ok')
          // 刷新下拉框并选中它，让用户看到用的是哪个
          await loadKvOptions()
          $sel('kvSelect').value = created.id
          // 顺手保存到账户，下次部署直接复用
          await window.cfpilot.saveCredentials({ kvNamespaceId: created.id })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          log('自动创建 KV 失败：' + msg, 'err')
          return
        }
      }
      setBusy(true)
      // 日志里的动作名与按钮文案、实际传给后端的 mode 保持一致。
      log(
        mode === 'fresh'
          ? '── 开始全新部署 ──'
          : mode === 'update'
            ? '── 开始更新现有部署 ──'
            : '── 开始部署（自动判断）──'
      )

      // 部署页的面板密码**直接随部署请求传下去**，不写进账户
      // 。
      //
      // 历史问题：早期这里调 saveCredentials({panelPassword}) 把部署密码
      // 写进了账户的「修改已部署面板密码」字段，导致：
      //   - 在凭据页改了密码，下次部署的密码也跟着变
      //   - 云端环境变量加密，用户完全不知道自己的部署密码被改了
      //
      // 现在：部署密码只存在于本次请求里，留空就是随机 / 沿用清单。
      const deployPw = $('deployPanelPassword').value.trim()
      if (deployPw) {
        log('已使用本次填写的新面板密码')
      }

      // 内核版本：留空 = 自动选版；选了具体版本就不再自动选版（回滚语义）
      const kernelVersion = $sel('deployKernelVersion').value.trim()
      if (kernelVersion) {
        log('使用指定内核版本：' + kernelVersion)
      }

      try {
        const result = await window.cfpilot.runDeploy(
          {
            mode,
            force: $('optForce').checked,
            forceKv: $('optForceKv').checked,
            newCredentials: $('optNewCred').checked,
            controlProject: $('controlProject').value.trim(),
            dataProject: $('dataProject').value.trim(),
            panelPath: $('panelPath').value.trim(),
            wsPath: $('wsPath').value.trim(),
            // 数据面形态：始终发送当前选中值。
            // 后端只有在「与清单不一致」时才当成形态切换（并自动清理旧数据面）。
            dataPlaneMode: plane,
            // 节点域名：两种模式都发送；Pages 可留空，Workers 必填。
            // 后端会真实绑定并多轮确认，不再是「只写 DATA_HOST」。
            dataHost: hostValue,
            // 本次部署要设的面板密码（留空 = 随机 / 沿用清单）
            panelPassword: deployPw,
            // 指定内核版本（留空 = 自动选版）；浏览器 / 容器外壳后端会忽略它
            kernelVersion,
          },
          kvId
        )
        // 全新部署时后端会新建 KV：把下拉框切过去，否则界面还显示旧实例的 KV
        if (result.kvNamespaceId) {
          await loadKvOptions()
          $sel('kvSelect').value = result.kvNamespaceId
          log(`已新建 KV：${result.kvTitle ?? result.kvNamespaceId}`, 'ok')
        }

        /**
         * 异步部署：这个响应只表示「已受理」，不是结果。
         *
         * Go 版把部署放到后台 goroutine 跑，接口立即返回 `{started:true}`，
         * 最终成败走 SSE 的 deploy-status 事件。原先这里无条件读 `result.ok`
         * —— 受理响应里根本没有 ok 字段，于是每次点部署都先闪一句
         * 「❌ 部署失败：」，几秒后才被 SSE 纠正，看起来像「先失败又莫名成功」。
         */
        // 「当前部署状态」卡已并入「运行状态」卡，这里只在日志里给出进度。
        if (result.started) {
          // 异步受理成功：部署还在后台跑，「开始部署」保持置灰，
          // 直到 SSE deploy-status 带出最终结果（见 markDeploySettled）。
          markDeployInFlight()
          log('⏳ 部署进行中…（进度见下方日志；部署期间按钮已锁定，防止重复部署）')
        } else if (result.ok === false || result.error) {
          log('❌ 部署失败：' + (result.error ?? ''), 'err')
        } else {
          // 成功时**不再重复打印**面板地址与密码。
          //
          // 部署向导本身在结束时就会打印一次「控制面 / 数据面 / UUID / WS 路径 /
          // 面板密码」的汇总块，这里再打一遍等于同一份信息出现两次，
          // 反而让人怀疑是不是部署了两次。只补一句结束标记即可。
          log('✅ 部署完成', 'ok')
          // 部署成功后自动刷新状态：版本已同步，按钮应回到「已是最新」
          const select = $sel('kvSelect')
          await window.cfpilot.checkDeployed(select.value || undefined)
        }
      } catch (err) {
        log('部署异常：' + (err instanceof Error ? err.message : String(err)), 'err')
      } finally {
        // 异步受理成功时**不要**在这里解锁 —— 部署还在后台跑，
        // 等 SSE deploy-status 到达（markDeploySettled）再放开按钮。
        if (!deployInFlight) setBusy(false)
      }
    })

    document.getElementById('btnCheck')!.addEventListener('click', async () => {
      log('检查线上部署状态…')
      const select = $sel('kvSelect')
      const btn = document.getElementById('btnCheck') as HTMLButtonElement | null
      if (btn) btn.disabled = true
      try {
        // ⚠️ 必须把返回值渲染出来
        //
        // 日志里只有一句「检查线上部署状态…」然后就没了。
        const status = (await window.cfpilot.checkDeployed(
          select.value || undefined
        )) as DeployStatusLike
        if (applyDeployStatus) {
          applyDeployStatus(status)
          log('部署状态已刷新', 'ok')
        } else {
          // 理论上不会发生（赋值在本函数执行早期完成）
          log('内部错误：状态渲染器未初始化', 'err')
        }
        // 「检查部署状态」同时接管刷新职责：本地服务、环境提示一起更新。
        //
        // ⚠️ 顺序很重要：先渲染检测结果，再刷本地信息；
        // 本地信息**不会**覆盖内核版本行（deployChecked 已记录本次结果）。
        void loadRuntimeStatus()
      } catch (err) {
        log('检查失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      } finally {
        if (btn) btn.disabled = false
      }
    })


    /**
     * 显示部署清单里保存的面板凭据（**弹窗**）。
     *
     * Cloudflare 平台上的环境变量是**加密的**（页面只显示 `****`），
     * 所以部署完成后如果没记下面板密码，用户就再也拿不回来，面板进不去。
     *
     * 这里的值从**本机部署清单**（KV 里的 CFP_DEPLOY_MANIFEST）读取，
     * 不依赖云端变量的可见性。
     *
     * 用弹窗而不是常驻面板：密码 / UUID 属于敏感信息，
     * 常驻在页面上容易被截图或旁观泄露，点开才加载、关闭即消失。
     */
    document.getElementById('btnShowCreds')?.addEventListener('click', async () => {
      const modal = document.getElementById('credModal')
      if (!modal) return

      const select = $sel('kvSelect')
      try {
        const r = await window.cfpilot.getDeployCredentials(select.value || undefined)
        if (!r || !r.ok) {
          log('读取面板凭据失败：' + ((r && r.error) || '未知错误'), 'err')
          return
        }
        const set = (id: string, v: string): void => {
          const el = document.getElementById(id)
          if (el) el.textContent = v || '—'
        }
        const prodUrl = (r.panelUrl ?? '').trim()
        const customUrl = (r.panelCustomUrl ?? '').trim()
        // 两种入口都展示：缺哪一种就在那一行写明，而不是只留一个「—」。
        set('credPanelUrl', prodUrl || '未记录生产链接')
        set('credPanelCustomUrl', customUrl || '未绑定自定义域名')
        set('credPanelPw', r.panelPassword ?? '')
        set('credUuid', r.uuid ?? '')
        set('credWsPath', r.wsPath ?? '')
        const urlHint = document.getElementById('credUrlHint')
        if (urlHint) {
          urlHint.textContent =
            !prodUrl && !customUrl
              ? '未读取到可用的面板地址，请先在「部署」页完成一次部署。'
              : !customUrl
                ? '控制面项目未绑定自定义域名；可在 Cloudflare 控制台给控制面项目绑定后再查看。'
                : !prodUrl
                  ? '未记录 Cloudflare 生产链接，请使用自定义域名访问面板。'
                  : '两个地址都能打开面板；自定义域名需在 Cloudflare 控制台绑定后才会显示。'
        }
        modal.hidden = false

        // 自动复制到剪贴板
        //
        // 用户点「查看面板凭据」几乎总是为了拿去登录面板，
        // 再点一次「复制全部」属于多余步骤。
        const text = [
          '面板地址（生产链接）：' + (prodUrl || '未记录'),
          '面板地址（自定义域名）：' + (customUrl || '未绑定'),
          '面板密码：' + (r.panelPassword ?? ''),
          'UUID：' + (r.uuid ?? ''),
          'WS 路径：' + (r.wsPath ?? ''),
        ].join('\n')
        try {
          await navigator.clipboard.writeText(text)
          log('已读取面板凭据并复制到剪贴板', 'ok')
        } catch {
          log('已读取面板凭据（剪贴板不可用，请手动复制）', 'ok')
        }
      } catch (err) {
        log('读取面板凭据失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })

    // 关闭弹窗：按钮、点遮罩、按 Esc 都可关
    const closeCredModal = (): void => {
      const modal = document.getElementById('credModal')
      if (modal) modal.hidden = true
    }
    document.getElementById('btnCredClose')?.addEventListener('click', closeCredModal)
    document.getElementById('credModal')?.addEventListener('click', (event) => {
      // 点遮罩空白处关闭（点在内容里不关）
      if (event.target === event.currentTarget) closeCredModal()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeCredModal()
    })

    // 复制全部凭据到剪贴板
    document.getElementById('btnCopyCreds')?.addEventListener('click', async () => {
      const g = (id: string): string => document.getElementById(id)?.textContent ?? ''
      const text = [
        '面板地址（生产链接）：' + g('credPanelUrl'),
        '面板地址（自定义域名）：' + g('credPanelCustomUrl'),
        '面板密码：' + g('credPanelPw'),
        'UUID：' + g('credUuid'),
        'WS 路径：' + g('credWsPath'),
      ].join('\n')
      try {
        await navigator.clipboard.writeText(text)
        log('已复制面板凭据到剪贴板', 'ok')
      } catch {
        // 剪贴板可能被拒绝（非 https / 权限），退化为选中文本
        log('复制失败，请手动选中文本复制', 'warn')
      }
    })
  }


  /** 优选页的国家目录项（后端 `/api/scan/countries` 返回） */
  interface ScanCountry {
    code: string
    name: string
    /** 大洲分组（ASIA / AMERICAS / EUROPE / OCEANIA / AFRICA / OTHER） */
    group: string
    /** 机房三字码 —— 仅用于辅助显示与搜索命中 */
    colos: string[]
  }

  /** 弹窗里的大洲分节（顺序即展示顺序） */
  const COUNTRY_GROUPS: Array<{ key: string; label: string }> = [
    { key: 'ASIA', label: '亚洲' },
    { key: 'AMERICAS', label: '美洲' },
    { key: 'EUROPE', label: '欧洲' },
    { key: 'OCEANIA', label: '大洋洲' },
    { key: 'AFRICA', label: '非洲' },
    { key: 'OTHER', label: '其他' },
  ]

  /** 国家目录（后端唯一数据源；界面不维护第二份国家表） */
  let scanCountries: ScanCountry[] = []
  /** 分组名 → 国家码（ASIA / US，由后端给出） */
  let scanCountryGroups: Record<string, string[]> = {}
  /** 自定义选择的国家码（快捷分组不写这里） */
  let customCountries: string[] = []
  /** 弹窗内待确认的选择 */
  let pendingCountries = new Set<string>()
  /** 弹窗打开前 select 的值，取消时还原 */
  let countrySelectBackup = ''

  /**
   * 读取当前的国家筛选。
   *
   * 返回空数组 = 不筛选（全量）；快捷分组返回**分组关键字**（ASIA / US），
   * 展开成国家码 / 机房码由后端负责 —— 界面不维护第二份表，
   * 也不会出现「按钮选中的机房码后端不认识」这种漂移。
   */
  /**
   * 读取地址族选择。
   *
   * 缺失 / 非法值一律回落 auto —— 后端会按本机 IPv6 环境预检决定
   * 是否让 v6 参与，用户不选也不会撞见「一半候选全超时」。
   */
  function readOptFamily(): 'auto' | 'v4' | 'v6' | 'both' {
    const el = document.getElementById('optFamily') as HTMLSelectElement | null
    const value = el?.value
    return value === 'v4' || value === 'v6' || value === 'both' ? value : 'auto'
  }

  function readOptCountries(): string[] {
    const value = ($sel('optCountryGroup').value || '').trim()
    if (!value) return []
    if (value === 'custom') return [...customCountries]
    return [value]
  }

  /** 把当前选择（含分组）展开成国家码，供弹窗勾选状态使用 */
  function currentSelectionCodes(): string[] {
    const value = ($sel('optCountryGroup').value || '').trim()
    if (!value) return []
    if (value === 'custom') return [...customCountries]
    return [...(scanCountryGroups[value] ?? [])]
  }

  /** 国家/机房是否匹配搜索词 */
  function countryMatches(c: ScanCountry, keyword: string): boolean {
    if (!keyword) return true
    const k = keyword.toLowerCase()
    return (
      c.name.toLowerCase().includes(k) ||
      c.code.toLowerCase().includes(k) ||
      c.colos.some((x) => x.toLowerCase().includes(k))
    )
  }

  function updateCountryCount(): void {
    const el = document.getElementById('countryCount')
    if (el) el.textContent = `已选 ${pendingCountries.size} 个国家`
  }

  /** 按当前搜索词重画国家列表（分节 + 复选框） */
  function renderCountryList(keyword = ''): void {
    const box = document.getElementById('countryList')
    if (!box) return
    box.innerHTML = ''

    if (scanCountries.length === 0) {
      const p = document.createElement('p')
      p.className = 'country-empty'
      p.textContent =
        '国家列表不可用。快捷分组仍然可用；自定义选择需要后端接口正常。'
      box.appendChild(p)
      updateCountryCount()
      return
    }

    let shown = 0
    for (const g of COUNTRY_GROUPS) {
      const items = scanCountries.filter(
        (c) => (c.group || 'OTHER') === g.key && countryMatches(c, keyword)
      )
      if (items.length === 0) continue

      const section = document.createElement('section')
      section.className = 'country-group'
      const title = document.createElement('h4')
      title.textContent = g.label
      section.appendChild(title)

      for (const c of items) {
        const label = document.createElement('label')
        label.className = 'country-item'

        const cb = document.createElement('input')
        cb.type = 'checkbox'
        cb.value = c.code
        cb.checked = pendingCountries.has(c.code)
        cb.addEventListener('change', () => {
          if (cb.checked) pendingCountries.add(c.code)
          else pendingCountries.delete(c.code)
          updateCountryCount()
        })

        const name = document.createElement('span')
        name.textContent = c.name

        const code = document.createElement('span')
        code.className = 'code'
        code.textContent = c.code

        label.appendChild(cb)
        label.appendChild(name)
        label.appendChild(code)

        if (c.colos.length > 0) {
          const colos = document.createElement('span')
          colos.className = 'colos'
          colos.textContent = c.colos.join(' / ')
          label.appendChild(colos)
        }
        section.appendChild(label)
        shown++
      }
      box.appendChild(section)
    }

    if (shown === 0) {
      const p = document.createElement('p')
      p.className = 'country-empty'
      p.textContent = '没有匹配的国家（试试国家名、两位国家码或三位机房码）'
      box.appendChild(p)
    }
    updateCountryCount()
  }

  function openCountryModal(): void {
    const sel = $sel('optCountryGroup')
    // 从下拉里点「自定义」进来时，取消应回到「全部国家」而不是停在空的「自定义」
    countrySelectBackup = sel.value === 'custom' ? (customCountries.length > 0 ? 'custom' : '') : sel.value
    pendingCountries = new Set(currentSelectionCodes())

    const search = $('countrySearch')
    if (search) search.value = ''
    renderCountryList('')

    const mask = document.getElementById('countryModal')
    if (mask) {
      mask.hidden = false
      window.setTimeout(() => search?.focus(), 0)
    }
  }

  function closeCountryModal(): void {
    const mask = document.getElementById('countryModal')
    if (mask) mask.hidden = true
  }

  /** 取消：不改任何状态，下拉还原到打开前的值 */
  function cancelCountryModal(): void {
    const sel = $sel('optCountryGroup')
    sel.value = countrySelectBackup
    closeCountryModal()
  }

  /** 「自定义」选项按需创建：没有它时下拉里不应该出现这个空白项 */
  function ensureCustomOption(label: string): HTMLOptionElement {
    const sel = $sel('optCountryGroup')
    let opt = document.getElementById('optCountryCustomOption') as HTMLOptionElement | null
    if (!opt) {
      opt = document.createElement('option')
      opt.id = 'optCountryCustomOption'
      opt.value = 'custom'
      sel.appendChild(opt)
    }
    opt.textContent = label
    return opt
  }

  /** 移除「自定义」选项（选择被改成全量 / 恰好等于某个分组时） */
  function removeCustomOption(): void {
    document.getElementById('optCountryCustomOption')?.remove()
  }

  /** 选中的国家集合恰好等于某个分组时，返回该分组名 */
  function matchingGroup(codes: string[]): string {
    if (codes.length === 0) return ''
    const set = new Set(codes)
    for (const key of ['ASIA', 'US']) {
      const group = scanCountryGroups[key] ?? []
      if (group.length === set.size && group.every((c) => set.has(c))) return key
    }
    return ''
  }

  /** 应用：写入自定义选择；能归结到分组或全量时就用对应的快捷项 */
  function applyCountrySelection(): void {
    const sel = $sel('optCountryGroup')
    customCountries = [...pendingCountries]

    if (customCountries.length === 0) {
      // 空选择等价于「全部国家」，比留一个空的「自定义」直观
      removeCustomOption()
      sel.value = ''
      log('国家筛选：全部国家')
      closeCountryModal()
      return
    }

    const group = matchingGroup(customCountries)
    if (group) {
      // 手选的结果恰好是整组（比如弹窗里点了「亚洲组」）——
      // 直接落到快捷项上，用户下次打开也不会発现「自定义」里其实是个分组。
      removeCustomOption()
      sel.value = group
      log(`国家筛选：${sel.selectedOptions[0]?.textContent ?? group}`)
      closeCountryModal()
      return
    }

    ensureCustomOption(`自定义（${customCountries.length} 个国家）`)
    sel.value = 'custom'
    log(`国家筛选：已选 ${customCountries.length} 个国家（${customCountries.join(', ')}）`, 'ok')
    closeCountryModal()
  }

  /** 往弹窗的待选集合里加一组国家 */
  function addPendingCountries(codes: string[]): void {
    for (const code of codes) pendingCountries.add(code)
    renderCountryList($('countrySearch').value.trim())
  }

  /**
   * 国家选择器：主页面一个快捷分组下拉 + 一个「自定义配置」按钮。
   *
   * 之前是 6 行多选框，把整行拉得比旁边输入框高出一截；
   * 现在列表收进弹窗（支持搜索 / 按大洲分节 / 全选 / 分组快选）。
   *
   * 后端不可用时（旧外壳 / 接口异常）不阻断优选：快捷分组只传关键字，
   * 自定义列表为空，界面给一条 warn 日志。
   */
  async function initCountryControls(): Promise<void> {
    try {
      scanCountries = (await window.cfpilot.listScanCountries()) || []
    } catch {
      scanCountries = []
    }
    try {
      scanCountryGroups = (await window.cfpilot.listScanCountryGroups()) || {}
    } catch {
      scanCountryGroups = {}
    }

    // 后端缺字段时补齐，避免所有国家堆进一个未命名分节
    scanCountries = scanCountries.map((c) => ({
      code: c.code,
      name: c.name || c.code,
      group: c.group || 'OTHER',
      colos: Array.isArray(c.colos) ? c.colos : [],
    }))
    if (scanCountries.length === 0) {
      log('国家列表不可用：快捷分组仍可用，自定义配置为空', 'warn')
    }

    const sel = $sel('optCountryGroup')
    const mask = document.getElementById('countryModal')

    sel.addEventListener('change', () => {
      if (sel.value === 'custom') {
        openCountryModal()
        return
      }
      // 切换到全量 / 快捷分组后，上一次的自定义项不再入口，避免残留一个
      // 「自定义（8 个国家）」却又不生效的选项。需要时再点「自定义配置」。
      removeCustomOption()
      log(`国家筛选：${sel.selectedOptions[0]?.textContent ?? '全部国家'}`)
    })
    document.getElementById('btnCountryCustom')?.addEventListener('click', openCountryModal)
    document.getElementById('btnCountryModalClose')?.addEventListener('click', cancelCountryModal)
    document.getElementById('btnCountryCancel')?.addEventListener('click', cancelCountryModal)
    document.getElementById('btnCountryApply')?.addEventListener('click', applyCountrySelection)

    document.getElementById('btnCountrySelectAll')?.addEventListener('click', () => {
      pendingCountries = new Set(scanCountries.map((c) => c.code))
      renderCountryList($('countrySearch').value.trim())
    })
    document.getElementById('btnCountrySelectNone')?.addEventListener('click', () => {
      pendingCountries.clear()
      renderCountryList($('countrySearch').value.trim())
    })
    document.getElementById('btnCountrySelectAsia')?.addEventListener('click', () => {
      addPendingCountries(scanCountryGroups.ASIA ?? [])
    })
    document.getElementById('btnCountrySelectUS')?.addEventListener('click', () => {
      addPendingCountries(scanCountryGroups.US ?? ['US'])
    })

    $('countrySearch').addEventListener('input', () => {
      renderCountryList($('countrySearch').value.trim())
    })

    // 点击遮罩关闭（只认遮罩本身，避免点弹窗内容也关掉）
    mask?.addEventListener('click', (e) => {
      if (e.target === mask) cancelCountryModal()
    })
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && mask && !mask.hidden) cancelCountryModal()
    })
  }

  /**
   * 把「检测网络环境」的两段结果渲染进弹窗。
   *
   * 两段分别是：
   *   1. 代理环境 —— 本机常见代理端口是否在监听（会干扰优选）
   *   2. IPv6 环境 —— 预检的地址 / 默认路由 / 活跃段金丝雀三项
   *
   * 弹窗是用户唯一能同时看懂「为什么结果会失真」与
   * 「为什么这次一个 v6 节点都没有」的地方。
   */
  function renderEnvModal(result: {
    clean?: boolean
    findings?: string[]
    ipv6?: IPv6EnvInfo | null
  }): void {
    const appendLine = (host: HTMLElement, text: string, marginTop: string): void => {
      const div = document.createElement('div')
      div.className = 'tip'
      div.style.marginTop = marginTop
      div.textContent = text
      host.appendChild(div)
    }

    const proxyList = document.getElementById('envProxyList')
    if (proxyList) {
      proxyList.innerHTML = ''
      proxyList.style.color = ''
      const findings = result.findings ?? []
      if (findings.length === 0) {
        proxyList.textContent = '（没有返回检测结果）'
      } else {
        for (const line of findings) appendLine(proxyList, '· ' + line, '4px')
        proxyList.style.color =
          result.clean === false ? 'var(--warn, #f59e0b)' : 'var(--ok, #22c55e)'
      }
    }

    const v6List = document.getElementById('envV6List')
    if (v6List) {
      v6List.innerHTML = ''
      v6List.style.color = ''
      const env = result.ipv6
      if (!env) {
        v6List.textContent = '未检测（没有可用的活跃 IPv6 前缀，或已按「仅 IPv4」跳过）'
      } else if (env.status === 'ok') {
        v6List.style.color = 'var(--ok, #22c55e)'
        appendLine(v6List, '✓ ' + (env.message || 'IPv6 环境可用'), '4px')
      } else {
        v6List.style.color = 'var(--warn, #f59e0b)'
        appendLine(v6List, '✗ ' + (env.message || '当前网络环境不具备 IPv6 测速条件'), '4px')
        for (const line of env.advice ?? []) appendLine(v6List, '· ' + line, '2px')
      }
    }

    const mask = document.getElementById('envModal')
    if (mask) mask.hidden = false
  }

  /** 入口优选结果表的当前排序（null = 默认：按下行速度降序；跳过测速时按 TLS 升序）。 */
  let scanSort: { key: ScanSortKey; dir: 1 | -1 } | null = null
  type ScanSortKey = 'ip' | 'source' | 'colo' | 'tls' | 'tcp' | 'speed'

  /** 来源选择的本地记忆键：只在「清单确实更快」时写入，避免每次都替用户做决定。 */
  const SOURCE_PICK_KEY = 'cfpilot.scanSources.v1'

  interface StoredSourcePick {
    sample: boolean
    list: string[]
    listNames: string[]
    custom: boolean
  }

  function loadStoredSourcePick(): StoredSourcePick | null {
    try {
      const raw = window.localStorage.getItem(SOURCE_PICK_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as Partial<StoredSourcePick> | null
      if (!parsed) return null
      return {
        sample: parsed.sample !== false,
        list: Array.isArray(parsed.list) ? parsed.list.filter((v): v is string => typeof v === 'string') : [],
        listNames: Array.isArray(parsed.listNames)
          ? parsed.listNames.filter((v): v is string => typeof v === 'string')
          : [],
        custom: parsed.custom === true,
      }
    } catch {
      return null
    }
  }

  function saveStoredSourcePick(pick: SourcePick): void {
    try {
      const data: StoredSourcePick = {
        sample: pick.sample,
        list: pick.list,
        listNames: sourceListNames,
        custom: pick.custom,
      }
      window.localStorage.setItem(SOURCE_PICK_KEY, JSON.stringify(data))
    } catch {
      /* 隐私模式下写不了：不影响本次优选 */
    }
  }

  /**
   * 来源对比面板。
   *
   * 只并列本次各来源的实测数字，不写评价句。三种形态：
   *   · 本次只用了网段采样 → 给一个「用数据源清单再跑一次」的入口（一次性）
   *   · 本次两种来源都跑了 → 两组均速并排，同机同参数，差别由数字自己说明
   *   · 本次没测速 → 只并列通过数，不比速度
   */
  function renderSourceCompare(payload: { sourceSummaries?: ScanSourceSummary[]; skippedSpeed?: boolean }): void {
    const box = document.getElementById('sourceCompare')
    if (!box) return
    const sums = (payload.sourceSummaries || []).filter((s) => s.count > 0)
    if (sums.length === 0) {
      box.hidden = true
      box.innerHTML = ''
      return
    }
    box.hidden = false
    const speedOn = !payload.skippedSpeed
    const items = sums.map((s) => {
      const avg = speedOn ? s.avgSpeedMBps.toFixed(1) + ' MB/s' : s.passed + ' 个通过'
      const sub = speedOn
        ? '最快 ' + s.maxSpeedMBps.toFixed(1) + ' MB/s · 候选 ' + s.count + ' 个'
        : '候选 ' + s.count + ' 个'
      return (
        '<div class="source-compare-item">' +
        '<div class="label">' + escapeHtml(s.label) + '</div>' +
        '<div class="value">' + avg + '</div>' +
        '<div class="sub">' + escapeHtml(sub) + '</div>' +
        '</div>'
      )
    })

    // 只有网段采样一组、且没试过清单：留一个再跑一次的入口，不弹窗、不打断
    const onlySample = sums.length === 1 && sums[0].label === '网段采样'
    let foot = ''
    if (onlySample) {
      foot =
        '<div class="source-compare-foot">' +
        '<button class="btn btn-ghost" id="btnCompareWithList" type="button" ' +
        'title="用同一套域名、路径、测速参数，追加一份数据源清单再跑一遍，两组结果并排对比。">' +
        '用数据源清单再跑一次</button>' +
        '<span class="tip" style="margin:0">本次 ' + sums[0].passed + ' 个通过，均速 ' +
        (speedOn ? sums[0].avgSpeedMBps.toFixed(1) + ' MB/s' : '未测') + '</span>' +
        '</div>'
    } else if (sums.length > 1) {
      // 两组数字来自同一次优选、同一套测速参数：写明口径，免得被当成两次不同条件下的结果
      foot = '<div class="source-compare-foot"><span class="tip" style="margin:0">同一次优选内测得</span></div>'
    }
    box.innerHTML = items.join('') + foot

    const btn = document.getElementById('btnCompareWithList')
    if (btn) {
      btn.addEventListener('click', () => {
        // 先在弹窗里挑一份清单，选完立刻按当前表单参数再跑一次
        pendingRerunAfterPick = true
        if (openSourcePickerForCompare) openSourcePickerForCompare()
        else log('请点「数据源清单」胶囊选择来源', 'warn')
      })
    }
  }

  function renderScanResult(payload: {
    entries: Array<{
      ip: string
      port: number
      colo: string
      city?: string
      latency: number
      tlsMs: number
      speed: number
      tcpMs?: number
      peakSpeed?: number
      /** 该候选的来源标签（网段采样 / 自定义列表 / 清单名）；旧记录没有 */
      source?: string
    }>
    copyable: string
    sessionId?: string
    skippedSpeed?: boolean
    /** 按来源分组的候选数与实测均速 */
    sourceSummaries?: ScanSourceSummary[]
    /** 解析后的地址族（auto 已解析成 v4 或 both） */
    family?: string
    /** IPv6 环境预检结论；未涉及 v6 时为 null */
    ipv6Env?: IPv6EnvInfo | null
    /** 本轮是否启用了自适应采样（实验性） */
    adaptive?: { enabled: boolean; profileId?: string; profileLabel?: string; exploreRate?: number }
  }): void {
    const out = $('scanOut')
    out.textContent = payload.copyable || '（没有结果）'
    // 预检没过时必须在日志里说一声：后端会静默退回纯 IPv4，
    // 不提示的话用户只会以为「怎么一个 v6 节点都没有」。
    const env = payload.ipv6Env
    if (env && env.status !== 'ok') {
      log('⚠ ' + (env.message || '当前网络环境不具备 IPv6 测速条件'), 'warn')
      for (const line of env.advice ?? []) log('   · ' + line, 'warn')
    }
    const table = document.getElementById('scanTable') as HTMLTableElement
    const tbody = table.querySelector('tbody')!

    // ---- 排序 ----
    //
    // 默认按**下行速度降序**（跳过测速时按 TLS 握手升序）——
    // 用户看结果第一眼要知道「最快的在哪」，原序是扫描阶段的产出顺序，
    // 与速度无关，看起来像乱序。
    const effectiveSort = scanSort ?? { key: (payload.skippedSpeed ? 'tls' : 'speed') as ScanSortKey, dir: (payload.skippedSpeed ? 1 : -1) as 1 | -1 }
    const scanComparators: Record<ScanSortKey, (a: typeof payload.entries[number], b: typeof payload.entries[number]) => number> = {
      ip: (a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }) || a.port - b.port,
      // 按来源排序：同一来源的地址聚在一起，便于整体看某一份清单的表现
      source: (a, b) => (a.source || '').localeCompare(b.source || '') || b.speed - a.speed,
      colo: (a, b) => (a.colo || '').localeCompare(b.colo || '') || b.speed - a.speed,
      tls: (a, b) => a.tlsMs - b.tlsMs,
      tcp: (a, b) => (a.tcpMs ?? a.latency) - (b.tcpMs ?? b.latency),
      speed: (a, b) => b.speed - a.speed || a.tlsMs - b.tlsMs,
    }
    const sorted = [...payload.entries].sort(
      (a, b) => scanComparators[effectiveSort.key](a, b) * effectiveSort.dir
    )

    // 表头点击排序：再点同一列翻转方向，点其它列切换。
    // 「#」与「质量检测」两列不可排序。
    const ths = table.querySelectorAll('thead th')
    const thKeys: Array<ScanSortKey | null> = [null, 'ip', 'colo', 'tls', 'tcp', 'speed', null]
    ths.forEach((th, i) => {
      const key = thKeys[i]
      if (!key) return
      const thEl = th as HTMLElement
      thEl.style.cursor = 'pointer'
      const dirMark = effectiveSort.key === key ? (effectiveSort.dir === -1 ? ' ▼' : ' ▲') : ''
      // 表头文字保留原语义（下行列会标明是否跳过测速）
      const base = (thEl.textContent || '').replace(/ [▲▼]$/, '')
      thEl.textContent = base + dirMark
      thEl.title = '点击按此列排序（再点一次翻转方向）'
      thEl.onclick = () => {
        scanSort = { key, dir: effectiveSort.key === key ? ((effectiveSort.dir * -1) as 1 | -1) : -1 }
        renderScanResult(payload)
      }
    })

    tbody.innerHTML = ''
    sorted.forEach((e, i) => {
      const tr = document.createElement('tr')
      // 跳过测速时速度本就是 0，显示 — 而不是 0，避免误解成「测出来是 0」
      const speed = payload.skippedSpeed ? '—' : String(e.speed)
      // TLS 握手耗时是「导入后会不会 -1」的关键指标，放在最前面
      const tls = e.tlsMs > 0 ? String(e.tlsMs) : '—'
      // 机房列显示「SIN新加坡」——与可复制结果的备注一致
      const colo = e.colo ? e.colo + (e.city || '') : '—'
      // 「TCP(ms)」列显示真正的 TCP 建连耗时；101 握手延迟放进悬浮提示。
      // 旧记录没有 TCP 耗时，退回显示 101 延迟并说明。
      const hasTcp = typeof e.tcpMs === 'number' && e.tcpMs > 0
      const tcpText = hasTcp ? String(e.tcpMs) : String(e.latency)
      // 来源列：这条候选来自网段采样，还是某份第三方清单。
      // 两者并排出现在同一张表里，哪种来源更容易跑出好 IP 由用户自己读出来。
      const sourceLabel = typeof e.source === 'string' && e.source ? e.source : '—'
      const cells = [String(i + 1), e.ip + ':' + e.port, sourceLabel, colo, tls, tcpText, speed]
      for (const c of cells) {
        const td = document.createElement('td')
        td.textContent = c
        tr.appendChild(td)
      }
      const tcpCell = tr.querySelectorAll('td')[5]
      if (tcpCell) {
        tcpCell.title = hasTcp
          ? `TCP 建连 ${e.tcpMs} ms · 101 握手 ${e.latency} ms`
          : `未记录 TCP 建连耗时（旧数据），此处为 101 握手延迟 ${e.latency} ms`
      }
      const reportCell = document.createElement('td')
      const reportButton = document.createElement('button')
      reportButton.type = 'button'
      reportButton.className = 'btn btn-ghost'
      reportButton.textContent = '质量检测'
      reportButton.title = '把这条 IP 能跑的检测都跑一遍（分层复测 + IP 纯净度），结果写回优选历史'
      reportButton.setAttribute('aria-expanded', 'false')
      reportButton.disabled = !payload.sessionId
      reportCell.appendChild(reportButton)
      tr.appendChild(reportCell)
      tbody.appendChild(tr)

      // 报告展开行（默认收起）—— 与「优选历史」同一种模式：
      // 点按钮在表格下方展开独立一行显示完整报告，再点收起。
      // 早前直接画在「质量报告」这一列里，列宽只有按钮那么宽，
      // 报告内容被挤成一条竖线，根本读不了。
      const reportRow = document.createElement('tr')
      reportRow.hidden = true
      const reportDetail = document.createElement('td')
      reportDetail.colSpan = 8
      reportDetail.style.whiteSpace = 'normal'
      reportRow.appendChild(reportDetail)
      tbody.appendChild(reportRow)
      let reportLoaded = false
      reportButton.addEventListener('click', async () => {
        reportRow.hidden = !reportRow.hidden
        reportButton.setAttribute('aria-expanded', String(!reportRow.hidden))
        if (reportRow.hidden || reportLoaded || !payload.sessionId) return
        reportDetail.textContent = '正在检测（分层复测 + IP 纯净度，约 15~40 秒）…'
        reportButton.disabled = true
        try {
          // 质量检测：后端把能跑的检查都跑一遍并写回优选历史，
          // 返回的已是重建后的完整报告（不再是「大半未执行」）。
          const result = await window.cfpilot.runQualityCheck({
            sessionId: payload.sessionId,
            ip: e.ip,
            port: e.port,
          })
          if (!result.ok || !result.report) {
            reportDetail.textContent = result.error || '检测不可用'
            return
          }
          reportLoaded = true
          renderIPQualityReport(reportDetail, result.report)
        } catch (error) {
          reportDetail.textContent = error instanceof Error ? error.message : String(error)
        } finally {
          reportButton.disabled = false
        }
      })
    })
    table.hidden = payload.entries.length === 0
    // 表头也标明速度列是否有效（「来源」插在第 3 列，速度是第 7 列）
    const speedHead = table.querySelectorAll('th')[6]
    if (speedHead) speedHead.textContent = payload.skippedSpeed ? '下行(已跳过)' : '下行(MB/s)'

    // 按来源分组的实测对比（勾了清单才会出现第二组）
    renderSourceCompare(payload)
    // 清单这组确实更快时记住这次选择，下次进页面直接沿用；
    // 没跑出来时什么都不记，下一次仍从网段采样开始。
    if (!payload.skippedSpeed) {
      const sums = payload.sourceSummaries || []
      const sampleGroup = sums.find((s) => s.label === '网段采样')
      const listGroups = sums.filter((s) => s.label !== '网段采样' && s.label !== '自定义列表')
      const bestList = listGroups.reduce<ScanSourceSummary | null>(
        (best, s) => (best === null || s.avgSpeedMBps > best.avgSpeedMBps ? s : best),
        null
      )
      if (bestList && sampleGroup && bestList.avgSpeedMBps > sampleGroup.avgSpeedMBps) {
        saveStoredSourcePick(readSourcePick())
      }
    }

    //
    // 回填改为结果出来后手动触发，所以这里要把可复制格式保存下来，
    // 供按钮点击时使用。
    lastScanLines = (payload.copyable || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)

    const canPush = lastScanLines.length > 0
    for (const id of ['btnPushAppend', 'btnPushReplace']) {
      const btn = document.getElementById(id) as HTMLButtonElement | null
      if (btn) btn.disabled = !canPush
    }
    const pushHint = document.getElementById('pushHint')
    if (pushHint) {
      pushHint.textContent = canPush
        ? '上方是本次结果。要让订阅用上这些 IP，点「增量回填」（保留原有）或「覆盖回填」（清空后写入）。'
        : ''
    }

    // 本轮是否用了自适应采样（实验性）：写清楚，用户才知道这批结果是怎么采出来的。
    const note = document.getElementById('scanAdaptiveNote')
    if (note) {
      const adaptive = payload.adaptive
      if (adaptive && adaptive.enabled) {
        note.hidden = false
        note.textContent =
          '本轮启用了自适应采样（档案：' +
          (adaptive.profileLabel || adaptive.profileId || '未命名') +
          '，探索比例 ' +
          Math.round((adaptive.exploreRate || 0) * 100) +
          '%）。本次观测已写回该档案，下一轮会据此调整网段权重。'
      } else {
        note.hidden = true
        note.textContent = ''
      }
    }
  }

  /**
   * 进度条只属于「一次优选」，不属于页面上的其它按钮。
   *
   * ⚠️ 日志流是全局的：部署、取令牌、反代体检都往同一个 log 事件里写。
   * 早前 updateScanProgress 只判断日志文案里有没有「阶段 / 扫描」，于是点
   * 「增量回填 / 覆盖回填」时，第一步取令牌推回来的
   * 「✅ 已自动获取扫描令牌（有效期 10 分钟）」也会命中「扫描」——
   * 这条日志没有（n/m）计数，兜底 local=0.05、stage=处理中，算出 1%，
   * 把上一次优选刚收尾好的 100% 冲掉。用户看到的就是「回填时冒出 1% 进度条」。
   *
   * 因此只有「点开始优选 → 收到 scan-result」这段时间内，日志才可以驱动进度条；
   * 其余时间日志只进日志框，不碰进度条。
   */
  let scanProgressActive = false
  /** 本次优选已显示过的最大百分比：乱序或无计数的日志不该把进度条拉回去 */
  let scanProgressPct = 0
  /** 入口优选进度条完整状态（切页、切子页签或刷新后据此恢复显示） */
  const scanProgressState = {
    visible: false,
    pct: 0,
    stageText: '',
    text: '',
  }
  /** 反代优选进度条完整状态 */
  const relayProgressState = {
    visible: false,
    running: false,
    pct: 0,
    text: '',
  }

  function syncScanProgressUI(): void {
    const wrap = document.getElementById('scanProgressWrap')
    const bar = document.getElementById('scanProgressBar')
    const stageEl = document.getElementById('scanProgressStage')
    const textEl = document.getElementById('scanProgressText')
    if (!wrap || !bar) return
    if (!scanProgressState.visible) {
      wrap.hidden = true
      return
    }
    wrap.hidden = false
    bar.style.width = scanProgressState.pct + '%'
    if (stageEl) stageEl.textContent = scanProgressState.stageText
    if (textEl) textEl.textContent = scanProgressState.text
  }

  function syncRelayProgressUI(): void {
    const wrap = document.getElementById('relayProgressWrap')
    const bar = document.getElementById('relayBar')
    const textEl = document.getElementById('relayProgressText')
    if (!wrap || !bar) return
    if (!relayProgressState.visible) {
      wrap.hidden = true
      return
    }
    wrap.hidden = false
    bar.style.width = relayProgressState.pct + '%'
    if (textEl) textEl.textContent = relayProgressState.text
  }

  async function restoreScanProgressFromServer(): Promise<void> {
    try {
      const st = await window.cfpilot.scanStatus?.()
      if (st && (st.running || st.hasState)) {
        if (st.running) {
          scanProgressActive = true
          scanProgressPct = Math.max(scanProgressPct, st.pct || 1)
          const stage = st.stage || '处理中'
          scanProgressState.visible = true
          scanProgressState.pct = scanProgressPct
          scanProgressState.stageText = `${stage} · 总进度 ${scanProgressPct}%`
          scanProgressState.text = st.text || stage
          syncScanProgressUI()
          setScanRunningUI(true)
          if (!uiBusy) setBusy(true)
          const outEl = document.getElementById('scanOut')
          if (outEl && (!outEl.textContent || outEl.textContent.includes('暂无结果'))) {
            outEl.textContent = '正在优选…（下方进度条会实时更新）'
          }
        } else if (st.finished && !scanProgressActive && !scanProgressState.visible) {
          scanProgressPct = st.ok ? 100 : 0
          scanProgressState.visible = true
          scanProgressState.pct = scanProgressPct
          scanProgressState.stageText = st.ok ? '优选完成' : '优选未完成'
          scanProgressState.text = st.ok ? '已完成' : '未完成'
          syncScanProgressUI()
        }
      }
    } catch {
      /* 旧版外壳没有 /api/scan/status 时忽略 */
    }
    try {
      const rst = await window.cfpilot.relayStatus?.()
      if (rst && (rst.running || (rst.hasState && !relayProgressState.visible))) {
        relayProgressState.visible = true
        relayProgressState.running = Boolean(rst.running)
        relayProgressState.pct = Math.max(0, Math.min(100, rst.pct || 0))
        relayProgressState.text = rst.text || (rst.running ? '正在体检…' : rst.resultOk ? '已完成' : '未完成')
        syncRelayProgressUI()
      }
    } catch {
      /* 旧版外壳没有 /api/relay/status 时忽略 */
    }
  }

  /**
   * 总进度条：贴着结果框下边框，一条贯穿全程。
   *
   * 百分比按**阶段加权**映射（连通性 0–25%、协议验证 25–55%、测速 55–95%），
   * 否则用户看到的是「第一阶段就 100%」的假进度。
   */
  function updateScanProgress(message: string): void {
    if (!scanProgressActive) return
    const match = /（(\d+)\/(\d+)）/.exec(message)
    // 两轮测速多出「全量粗筛」这一档，插在协议验证与精测之间（45–55%）。
    // 文案含「粗筛」但不带「阶段三 / 测速」，所以必须放在最前面判断。
    const stage = message.includes('粗筛') ? '全量粗筛'
      : message.includes('阶段一') || message.includes('TCP') ? '连通性'
      : message.includes('阶段二') || message.includes('TLS') || message.includes('101') ? '协议验证'
      : message.includes('阶段三') || message.includes('测速') ? '性能测速'
      : '处理中'
    const local = match && Number(match[2]) > 0 ? Math.max(0, Math.min(1, Number(match[1]) / Number(match[2]))) : 0.05
    const base = stage === '连通性' ? 0 : stage === '协议验证' ? 25 : stage === '全量粗筛' ? 45 : stage === '性能测速' ? 55 : 0
    const span = stage === '连通性' ? 25 : stage === '协议验证' ? 20 : stage === '全量粗筛' ? 10 : stage === '性能测速' ? 40 : 5
    const pct = Math.max(1, Math.min(99, Math.round(base + local * span)))
    // 单调不减：日志到达顺序不严格按阶段，且不少日志没有（n/m）计数，
    // 早前一条「阶段三：…」就能把已经跑到 90% 的条子拉回 57%。
    scanProgressPct = Math.max(scanProgressPct, pct)
    scanProgressState.visible = true
    scanProgressState.pct = scanProgressPct
    scanProgressState.stageText = `${stage} · 总进度 ${scanProgressPct}%`
    // 按钮行只放阶段数字进度，进度条不再挤在这里。
    scanProgressState.text = match ? `${stage} ${match[1]}/${match[2]}` : stage
    syncScanProgressUI()
  }

  /** 本轮是否已经显示过「已停止」，避免取消结果与扫描响应各提示一次 */
  let scanCancelShown = false

  /**
   * 取消后的界面收尾：停在「已停止」，不显示成完成或失败。
   *
   * 后端取消时不会保存结果、也不会把半截候选当成功返回，
   * 这里同步说清楚，用户不必去历史里找这一轮。
   */
  function showScanCanceled(): void {
    scanCancelShown = true
    scanProgressActive = false
    scanProgressState.visible = true
    scanProgressState.stageText = '已停止'
    scanProgressState.text = '已停止'
    syncScanProgressUI()
    setScanRunningUI(false)
    const out = document.getElementById('scanOut')
    if (out) out.textContent = '已停止本次优选，结果未保存'
    if (uiBusy) setBusy(false)
  }

  function finishScanProgress(ok: boolean): void {
    // 收尾即关闭门控：之后取令牌 / 回填 / 部署等日志都不再改动进度条。
    scanProgressActive = false
    scanProgressPct = ok ? 100 : 0
    scanProgressState.visible = true
    scanProgressState.pct = ok ? 100 : 0
    scanProgressState.stageText = ok ? '优选完成' : '优选未完成'
    scanProgressState.text = ok ? '已完成' : '未完成'
    syncScanProgressUI()
  }

  /**
   * 实验性功能开关（默认全部关闭）。
   *
   * 只在用户显式保存后才生效；读取失败时保持界面原样，
   * 绝不让实验能力影响默认优选。
   */
  function bindExperimental(): void {
    const saveBtn = document.getElementById('btnExpSave') as HTMLButtonElement | null
    const hint = document.getElementById('expHint')

    const fill = (settings: ExperimentalSettings): void => {
      const adaptive = document.getElementById('optAdaptive') as HTMLInputElement | null
      const isp = document.getElementById('optExpIsp') as HTMLSelectElement | null
      const region = document.getElementById('optExpRegion') as HTMLInputElement | null
      const access = document.getElementById('optExpAccess') as HTMLSelectElement | null
      const explore = document.getElementById('optExpExplore') as HTMLInputElement | null
      if (adaptive) adaptive.checked = settings.adaptiveSampling
      if (isp) isp.value = settings.isp || 'other'
      if (region) region.value = settings.region || ''
      if (access) access.value = settings.access || 'fixed'
      if (explore) explore.value = String(Math.round((settings.exploreRatio || 0.2) * 100))
    }

    /** 渲染「当前档案状态」：档案名、样本量、能不能用。 */
    const renderProfileStatus = (profile?: ExperimentalProfileStatus, profiles?: ExperimentalProfileStatus[]): void => {
      const box = document.getElementById('expStatus')
      if (!box) return
      box.replaceChildren()
      if (!profile || !profile.id) {
        const line = document.createElement('div')
        line.className = 'muted'
        if (profiles && profiles.length > 0) {
          // 档案存在但开关没开 —— 要说清是「没启用」，不是「没有档案」
          line.textContent =
            '自适应采样当前未启用（本机已有 ' + profiles.length + ' 个档案）。打开开关并保存后，下一轮优选开始按档案调整网段权重。'
        } else {
          line.textContent = '尚未建立网络档案：打开「自适应网段权重」并保存后开始优选，这里会显示学习到的样本。'
        }
        box.appendChild(line)
        return
      }
      const title = document.createElement('div')
      title.className = 't-title'
      title.textContent = '当前档案：' + profile.label
      box.appendChild(title)

      const stages = profile.stages || {}
      const parts: string[] = []
      for (const [stage, stat] of Object.entries(stages)) {
        if (!stat || stat.attempts <= 0) continue
        parts.push(stage + ' ' + stat.successes + '/' + stat.attempts)
      }
      const meta = document.createElement('div')
      meta.className = 'muted'
      meta.textContent =
        '样本：' + (parts.length ? parts.join(' · ') : '暂无') +
        ' · 覆盖网段 ' + profile.prefixCount +
        (profile.lastUpdated ? ' · 最近更新 ' + fmtHistoryTime(profile.lastUpdated) : '')
      box.appendChild(meta)

      const notice = document.createElement('div')
      notice.className = profile.enoughSamples ? 't-ok' : 't-warn'
      notice.textContent = profile.notice
      box.appendChild(notice)
    }

    /** 渲染档案列表（管理：删除 / 修正地区）。 */
    const renderProfileList = (profiles: ExperimentalProfileStatus[]): void => {
      const wrap = document.getElementById('expProfiles')
      const list = document.getElementById('expProfileList')
      if (!wrap || !list) return
      wrap.hidden = profiles.length === 0
      list.replaceChildren()
      for (const profile of profiles) {
        const row = document.createElement('div')
        row.className = 'exp-profile'
        const name = document.createElement('span')
        name.className = 'p-name'
        name.textContent = profile.label
        const meta = document.createElement('span')
        meta.className = 'p-meta'
        const stages = profile.stages || {}
        let attempts = 0
        for (const stat of Object.values(stages)) attempts += stat?.attempts || 0
        meta.textContent = '样本 ' + Math.round(attempts) + ' · 网段 ' + profile.prefixCount
        row.appendChild(name)
        row.appendChild(meta)
        if (profile.current) {
          const cur = document.createElement('span')
          cur.className = 'p-cur'
          cur.textContent = '当前'
          row.appendChild(cur)
        }
        const fix = document.createElement('button')
        fix.type = 'button'
        fix.className = 'btn btn-ghost'
        fix.textContent = '修正地区'
        fix.addEventListener('click', () => {
          const next = window.prompt('修改地区（留空表示不区分地区）', profile.region || '')
          if (next === null) return
          void window.cfpilot
            .renameExperimentalProfile({
              id: profile.id,
              isp: profile.isp,
              region: next.trim(),
              access: profile.access,
            })
            .then(() => {
              log('档案已更新', 'ok')
              void refreshProfiles()
            })
            .catch((err) => log('修改档案失败：' + (err instanceof Error ? err.message : String(err)), 'err'))
        })
        row.appendChild(fix)
        const del = document.createElement('button')
        del.type = 'button'
        del.className = 'btn btn-ghost'
        del.textContent = '删除'
        del.addEventListener('click', () => {
          if (!window.confirm('删除档案「' + profile.label + '」及其全部观测样本？')) return
          void window.cfpilot
            .deleteExperimentalProfile(profile.id)
            .then(() => {
              log('档案已删除', 'ok')
              void refreshProfiles()
            })
            .catch((err) => log('删除档案失败：' + (err instanceof Error ? err.message : String(err)), 'err'))
        })
        row.appendChild(del)
        list.appendChild(row)
      }
    }

    /** 重新读取档案状态与列表。 */
    const refreshProfiles = async (): Promise<void> => {
      try {
        const res = await window.cfpilot.getExperimental()
        if (res && res.ok) {
          renderProfileStatus(res.profile, res.profiles)
          renderProfileList(res.profiles || [])
        }
      } catch {
        /* 读不到就不显示状态，不影响其它功能 */
      }
    }

    void window.cfpilot
      .getExperimental()
      .then((res) => {
        if (res && res.ok && res.experimental) fill(res.experimental)
        renderProfileStatus(res?.profile, res?.profiles)
        renderProfileList(res?.profiles || [])
      })
      .catch(() => {
        /* 读不到开关时保持界面默认（关闭）即可 */
      })

    saveBtn?.addEventListener('click', async () => {
      const adaptive = document.getElementById('optAdaptive') as HTMLInputElement | null
      const isp = document.getElementById('optExpIsp') as HTMLSelectElement | null
      const region = document.getElementById('optExpRegion') as HTMLInputElement | null
      const access = document.getElementById('optExpAccess') as HTMLSelectElement | null
      const explore = document.getElementById('optExpExplore') as HTMLInputElement | null
      const ratio = Math.max(5, Math.min(100, Number(explore?.value) || 20)) / 100
      const payload: ExperimentalSettings = {
        adaptiveSampling: Boolean(adaptive?.checked),
        exploreRatio: ratio,
        isp: isp?.value || 'other',
        region: (region?.value || '').trim(),
        access: access?.value || 'fixed',
      }
      if (hint) hint.textContent = '保存中…'
      const res = await window.cfpilot.saveExperimental(payload)
      if (hint) {
        hint.textContent = res && res.ok ? '已保存（下次优选生效）' : res?.error || '保存失败'
      }
      if (res && res.ok && res.experimental) fill(res.experimental)
      void refreshProfiles()
    })
  }

  /**
   * 自适应效果 A/B 对照面板。
   *
   * 跨省样本拿不到，但同网络环境下「开 / 关」各跑一轮就能对照：
   * 阶段通过率与最终可用节点数是唯一能自证收益的指标。
   */
  function bindAdaptiveEffect(): void {
    const box = document.getElementById('adaptiveEffect')
    const hint = document.getElementById('effectHint')
    const refresh = document.getElementById('btnEffectRefresh')

    const pct = (value: number): string => (value * 100).toFixed(1) + '%'

    const load = async (): Promise<void> => {
      if (!box) return
      try {
        const res = await window.cfpilot.getAdaptiveEffect()
        if (!res || !res.ok) {
          box.replaceChildren()
          const line = document.createElement('p')
          line.className = 'history-empty'
          line.textContent = res?.error || '暂时无法读取对照数据'
          box.appendChild(line)
          return
        }
        const enabled = res.enabled
        const disabled = res.disabled
        box.replaceChildren()
        if (!enabled || !disabled || (enabled.runs === 0 && disabled.runs === 0)) {
          const line = document.createElement('p')
          line.className = 'history-empty'
          line.textContent = '还没有可对照的记录：开启与关闭自适应各跑一轮优选后，这里会给出分阶段通过率对比。'
          box.appendChild(line)
        } else {
          const table = document.createElement('table')
          table.className = 'effect-table'
          const rows: string[] = []
          rows.push(
            '<tr><th>指标</th><th>开启自适应</th><th>关闭自适应</th></tr>',
            '<tr><td>轮数</td><td>' + enabled.runs + '</td><td>' + disabled.runs + '</td></tr>',
            '<tr><td>平均候选</td><td>' + enabled.avgCandidates.toFixed(0) + '</td><td>' + disabled.avgCandidates.toFixed(0) + '</td></tr>',
            '<tr><td>阶段一通过率</td><td>' + pct(enabled.tcpRate) + '</td><td>' + pct(disabled.tcpRate) + '</td></tr>',
            '<tr><td>阶段二通过率</td><td>' + pct(enabled.wsRate) + '</td><td>' + pct(disabled.wsRate) + '</td></tr>',
            '<tr><td>平均可用节点</td><td>' + enabled.avgNodes.toFixed(1) + '</td><td>' + disabled.avgNodes.toFixed(1) + '</td></tr>',
            '<tr><td>平均耗时</td><td>' + Math.round(enabled.avgElapsedMs / 1000) + ' 秒</td><td>' + Math.round(disabled.avgElapsedMs / 1000) + ' 秒</td></tr>'
          )
          table.innerHTML = rows.join('')
          box.appendChild(table)
          if (res.profile) {
            const line = document.createElement('p')
            line.className = 'tip'
            line.style.marginTop = '8px'
            line.textContent = '档案：' + res.profile
            box.appendChild(line)
          }
        }
        if (hint) hint.textContent = res.notice || ''
      } catch (err) {
        if (box) {
          box.replaceChildren()
          const line = document.createElement('p')
          line.className = 'history-empty'
          line.textContent = '读取失败：' + (err instanceof Error ? err.message : String(err))
          box.appendChild(line)
        }
      }
    }

    refresh?.addEventListener('click', () => void load())
    void load()
  }

  /**
   * 「用量 / 额度」弹窗。
   *
   * ## 数据从哪来
   *
   * 后端在**检测账号 / 切换账户**时已经在后台采集过一次，
   * 所以打开弹窗只读缓存（不花 API 调用），点「刷新」才真正重新采集。
   *
   * ## 图表怎么画
   *
   * 全部用 SVG 手绘（界面零依赖，不引图表库）：
   *   - 日额度总览 → 横向条形（长度=占用比例，颜色随比例变化）
   *   - 7 天趋势   → 折线 + 上限参考线
   */
  function bindUsage(): void {
    const modal = document.getElementById('usageModal')
    const notice = document.getElementById('usageNotice')
    const loading = document.getElementById('usageLoading')
    const grid = document.getElementById('usageGrid')
    const openBtn = document.getElementById('btnUsage')
    const closeBtn = document.getElementById('btnUsageClose')
    const refreshBtn = document.getElementById('btnUsageRefresh')

    const close = (): void => {
      if (modal) modal.hidden = true
      hideTip()
    }

    // ---- 悬浮气泡（折线图数据点 + 文字说明共用） ----
    const tip = document.createElement('div')
    tip.className = 'usage-tip'
    tip.hidden = true
    document.body.appendChild(tip)

    const showTip = (text: string, event: MouseEvent): void => {
      tip.textContent = text
      tip.hidden = false
      const pad = 12
      const rect = tip.getBoundingClientRect()
      let x = event.clientX + pad
      let y = event.clientY + pad
      if (x + rect.width > window.innerWidth - 8) x = event.clientX - rect.width - pad
      if (y + rect.height > window.innerHeight - 8) y = event.clientY - rect.height - pad
      tip.style.left = Math.max(8, x) + 'px'
      tip.style.top = Math.max(8, y) + 'px'
    }
    const hideTip = (): void => {
      tip.hidden = true
    }

    /**
     * 画折线图。
     *
     * ## 为什么 Y 轴不按上限缩放
     *
     * 按上限缩放会把曲线压成一条直线（用量几千、上限十万 → 全贴在底部，
     * 完全看不出趋势）。所以这里**按数据自身最大值缩放**，
     * 上限只在「用量已经接近上限」（≥30%）时画成参考线，
     * 否则改成图下一行文字说明 —— 既能看趋势，也不丢上限信息。
     */
    const drawLine = (
      svg: SVGSVGElement | null,
      values: number[],
      labels: string[],
      cap: number,
      color: string,
      capNoteId: string,
      unit: string
    ): void => {
      if (!svg) return
      const w = 320
      const h = Number(svg.getAttribute('viewBox')?.split(' ')[3] ?? 140)
      const padL = 34
      const padR = 6
      const padT = 8
      const padB = 18
      const innerW = w - padL - padR
      const innerH = h - padT - padB
      const dataMax = Math.max(...values, 1)
      const showCap = cap > 0 && dataMax >= cap * 0.3
      const max = showCap ? Math.max(cap, dataMax) : dataMax * 1.15
      const x = (index: number): number =>
        padL + (values.length <= 1 ? innerW / 2 : (innerW * index) / (values.length - 1))
      const y = (value: number): number => padT + innerH - (innerH * value) / max
      const parts: string[] = []
      for (let step = 0; step <= 2; step++) {
        const value = (max * step) / 2
        const gy = y(value)
        parts.push(`<line x1="${padL}" y1="${gy}" x2="${w - padR}" y2="${gy}" stroke="var(--border)" stroke-width="1"/>`)
        parts.push(
          `<text x="${padL - 4}" y="${gy + 3}" font-size="8" fill="var(--text-muted)" text-anchor="end">${formatUsageNumber(value)}</text>`
        )
      }
      if (showCap) {
        parts.push(
          `<line x1="${padL}" y1="${y(cap)}" x2="${w - padR}" y2="${y(cap)}" stroke="var(--warn)" stroke-width="1" stroke-dasharray="4 3"/>`
        )
      }
      const points = values.map((value, index) => `${x(index).toFixed(1)},${y(value).toFixed(1)}`)
      parts.push(`<polyline fill="none" stroke="${color}" stroke-width="1.8" points="${points.join(' ')}"/>`)
      values.forEach((value, index) => {
        parts.push(`<circle cx="${x(index).toFixed(1)}" cy="${y(value).toFixed(1)}" r="2.6" fill="${color}"/>`)
      })
      if (labels.length > 0) {
        parts.push(
          `<text x="${padL}" y="${h - 5}" font-size="8" fill="var(--text-muted)">${labels[0] ?? ''}</text>`
        )
        const last = labels[labels.length - 1] ?? ''
        parts.push(
          `<text x="${w - padR}" y="${h - 5}" font-size="8" fill="var(--text-muted)" text-anchor="end">${last}</text>`
        )
      }
      svg.innerHTML = parts.join('')
      // 上限说明：没画参考线时（用量远低于上限）用文字补一句，别让上限凭空消失。
      const note = document.getElementById(capNoteId)
      if (note) {
        note.textContent =
          cap > 0 && !showCap ? `日上限 ${formatUsageNumber(cap)}，远高于当前用量` : ''
      }

      // ---- 悬浮气泡：显示日期与用量 ----
      const hit = (event: MouseEvent): void => {
        const box = svg.getBoundingClientRect()
        const ratio = (event.clientX - box.left) / box.width
        const index = Math.round(ratio * (values.length - 1))
        if (index < 0 || index >= values.length) {
          hideTip()
          return
        }
        const day = labels[index] ?? ''
        const lines = [`${day}　${formatUsageNumber(values[index]!)} ${unit}`]
        if (cap > 0) {
          const percent = cap > 0 ? (values[index]! / cap) * 100 : 0
          lines.push(`占日上限 ${percent.toFixed(1)}%`)
        }
        showTip(lines.join('\n'), event)
      }
      svg.onmousemove = hit
      svg.onmouseleave = hideTip
    }

    const render = (snapshot: UsageSnapshot): void => {
      const limits = snapshot.limits
      const today = snapshot.today
      const pct = (used: number, cap: number): number => (cap > 0 ? (used / cap) * 100 : 0)

      // ---- 1) 日额度总览（横向条形） ----
      const bars = document.getElementById('usageBars')
      if (bars) {
        bars.replaceChildren()
        const rows: Array<{ label: string; used: number; cap: number; unlimited: boolean }> = [
          { label: 'Workers 请求', used: today.workersRequests, cap: limits.workersRequests, unlimited: limits.unlimitedWorkers },
          { label: 'KV 读', used: today.kvReads, cap: limits.kvReads, unlimited: limits.unlimitedKvOps },
          { label: 'KV 写', used: today.kvWrites, cap: limits.kvWrites, unlimited: limits.unlimitedKvOps },
          {
            label: 'KV 存储',
            used: snapshot.storage.bytes,
            cap: limits.kvStorageBytes,
            unlimited: limits.unlimitedKvStorage,
          },
        ]
        for (const row of rows) {
          const ratio = pct(row.used, row.cap)
          const level = ratio >= 80 ? 'danger' : ratio >= 50 ? 'warn' : ''
          const line = document.createElement('div')
          line.className = 'usage-bar-row'
          const name = document.createElement('span')
          name.textContent = row.label
          const track = document.createElement('span')
          track.className = 'usage-bar-track'
          const fill = document.createElement('i')
          fill.className = 'usage-bar-fill ' + level
          fill.style.width = Math.max(1, Math.min(100, ratio)) + '%'
          track.appendChild(fill)
          const num = document.createElement('span')
          num.className = 'usage-num'
          num.textContent = row.unlimited
            ? formatUsageNumber(row.used)
            : `${formatUsageNumber(row.used)} / ${formatUsageNumber(row.cap)}`
          const percent = document.createElement('span')
          percent.className = 'usage-pct ' + level
          percent.textContent = row.unlimited ? '—' : ratio.toFixed(1) + '%'
          line.appendChild(name)
          line.appendChild(track)
          line.appendChild(num)
          line.appendChild(percent)
          bars.appendChild(line)
        }
      }

      // ---- 2) Workers 请求 7 天 ----
      const days = snapshot.days ?? []
      const labels = days.map((d) => d.slice(5))
      drawLine(
        document.getElementById('usageChartWorkers') as SVGSVGElement | null,
        (snapshot.series ?? []).map((p) => p.workersRequests),
        labels,
        limits.unlimitedWorkers ? 0 : limits.workersRequests,
        'var(--accent)',
        'usageCapWorkers',
        '次请求'
      )
      // ---- 3) KV 读 / 写 7 天 ----
      drawLine(
        document.getElementById('usageChartKvRead') as SVGSVGElement | null,
        (snapshot.series ?? []).map((p) => p.kvReads),
        labels,
        limits.unlimitedKvOps ? 0 : limits.kvReads,
        'var(--accent)',
        'usageCapKvRead',
        '次读'
      )
      drawLine(
        document.getElementById('usageChartKvWrite') as SVGSVGElement | null,
        (snapshot.series ?? []).map((p) => p.kvWrites),
        labels,
        limits.unlimitedKvOps ? 0 : limits.kvWrites,
        'var(--ok)',
        'usageCapKvWrite',
        '次写'
      )

      // ---- 4) 其它额度（文字） ----
      const facts = document.getElementById('usageFacts')
      if (facts) {
        facts.replaceChildren()
        const rate = snapshot.ratelimit
        const status = snapshot.statusCounts ?? {}
        const over = status.exceededResources ?? 0
        const shed = status.loadShed ?? 0
        const rows: Array<[string, string, string]> = [
          ['套餐', limits.planName || (limits.plan === 'paid' ? 'Paid' : 'Free'), ''],
          [
            'KV 存储',
            `${formatUsageBytes(snapshot.storage.bytes)} / ${limits.unlimitedKvStorage ? '无限制' : formatUsageBytes(limits.kvStorageBytes)}（${snapshot.storage.keyCount} 个键）`,
            '',
          ],
          [
            'API 调用速率',
            rate.remoteLimit > 0
              ? `官方剩余 ${rate.remoteRemaining}/${rate.remoteLimit}（${rate.remoteWindowSec} 秒窗口）`
              : '未取到官方速率信息',
            '',
          ],
          [
            '本地调用风控',
            rate.localBlocked
              ? `已达上限，已停止调用（每 ${Math.round(rate.localWindowSec / 60)} 分钟最多 ${rate.localLimit} 次）`
              : `剩余 ${rate.localRemaining}/${rate.localLimit}（每 ${Math.round(rate.localWindowSec / 60)} 分钟）`,
            rate.localBlocked ? 'err' : '',
          ],
          [
            '本地 KV 写风控',
            snapshot.dailyWriteLimit
              ? `今日已用 ${snapshot.dailyWriteUsed ?? 0}/${snapshot.dailyWriteLimit} 次（官方上限的十分之一）`
              : '未启用',
            snapshot.dailyWriteLimit && (snapshot.dailyWriteUsed ?? 0) >= snapshot.dailyWriteLimit ? 'err' : '',
          ],
          [
            '资源超限次数',
            `${over} 次${over > 0 ? '（Worker 触到 CPU/内存上限）' : ''}`,
            over > 0 ? 'warn' : '',
          ],
          ['平台卸载次数', `${shed} 次${shed > 0 ? '（负载偏高被卸载）' : ''}`, shed > 0 ? 'warn' : ''],
        ]
        const scripts = snapshot.scripts ?? []
        if (scripts.length > 0) {
          rows.push([
            '消耗排行',
            scripts
              .slice(0, 3)
              .map((s) => `${s.name}${s.cfpilot ? '（本工具）' : ''} ${formatUsageNumber(s.requests)}`)
              .join('，'),
            '',
          ])
        }
        // 实例清单：说清楚哪些是本工具的、哪些形态不计入统计。
        const instances = snapshot.instances ?? []
        const mine = instances.filter((i) => i.cfpilot)
        if (mine.length > 0) {
          rows.push([
            '本工具实例',
            mine.map((i) => `${i.name}（${i.kind === 'pages' ? 'Pages' : 'Worker'}）`).join('，'),
            '',
          ])
        }
        if (snapshot.cfpilotWorkerRequests) {
          rows.push([
            '本工具请求',
            `${formatUsageNumber(snapshot.cfpilotWorkerRequests)} 次（Worker 形态）`,
            '',
          ])
        }
        for (const [key, value, level] of rows) {
          const k = document.createElement('span')
          k.className = 'k'
          k.textContent = key
          const v = document.createElement('span')
          v.className = 'v ' + level
          v.textContent = value
          // 「资源超限」悬浮显示每个 Worker 的次数；「平台卸载」解释概念
          if (key === '资源超限次数') {
            v.classList.add('tipable')
            v.onmousemove = (event: MouseEvent) => {
              const byScript = snapshot.statusByScript ?? {}
              const lines: string[] = []
              for (const [script, statuses] of Object.entries(byScript)) {
                const count = statuses.exceededResources ?? 0
                if (count > 0) lines.push(`${script}：${count} 次`)
              }
              showTip(
                (lines.length
                  ? '各 Worker 的资源超限次数：\n' + lines.join('\n')
                  : '没有 Worker 触到资源上限。') +
                  '\n\n注意：这是**账号下所有 Worker** 的合计，\n不一定是本工具的实例（Pages 形态不计入此表）。',
                event
              )
            }
            v.onmouseleave = hideTip
          }
          if (key === '平台卸载次数') {
            v.classList.add('tipable')
            v.onmousemove = (event: MouseEvent) =>
              showTip(
                '平台卸载（loadShed）：Cloudflare 主动把请求挡在 Worker 外面。\n' +
                  '常见于账号下某个 Worker 瞬时负载过高、或请求量突增。\n' +
                  '被卸载的请求不会进入 Worker（不计入 Worker 的 CPU），\n' +
                  '但客户端会拿到错误响应 —— 表现为「偶发连不上」。',
                event
              )
            v.onmouseleave = hideTip
          }
          facts.appendChild(k)
          facts.appendChild(v)
        }
      }

      // ---- 5) 注意事项 ----
      const tips = document.getElementById('usageTips')
      if (tips) {
        tips.replaceChildren()
        const items: string[] = [
          'KV 写配额最紧张（Free 每天 1000 次写）：部署与回填尽量别在同一天反复操作。',
          'Workers 请求按 UTC 0 点重置，看趋势请以「自然日」为准。',
          '「资源超限」出现说明 Worker 触到了 CPU / 内存上限（Free 单请求 10ms CPU）—— 面板接口要留 CPU 预算。',
          `用量查询是只读的，不消耗产品额度；只会占用 API 调用速率（本地每 ${Math.round((snapshot.ratelimit.localWindowSec || 300) / 60)} 分钟最多 ${snapshot.ratelimit.localLimit || 120} 次，达到即停止刷新）。`,
        ]
        const candidates: Array<[string, number]> = [
          ['Workers 请求', pct(today.workersRequests, limits.workersRequests)],
          ['KV 读', pct(today.kvReads, limits.kvReads)],
          ['KV 写', pct(today.kvWrites, limits.kvWrites)],
        ]
        const worst = candidates.sort((a, b) => b[1] - a[1])[0]
        if (worst && worst[1] >= 50) {
          items.unshift(`当前占用最高的是「${worst[0]}」，已达日上限的 ${worst[1].toFixed(1)}%。`)
        }
        if (snapshot.throttled) {
          items.unshift('本地调用风控已触发，已停止向 Cloudflare 发起请求。')
        }
        for (const text of items) {
          const li = document.createElement('li')
          li.textContent = text
          tips.appendChild(li)
        }
      }

      if (notice) {
        const parts: string[] = []
        if (snapshot.scopeNote) parts.push(snapshot.scopeNote)
        if (snapshot.notice) parts.push(snapshot.notice)
        if (snapshot.generatedAt) {
          parts.push('采集于 ' + snapshot.generatedAt.replace('T', ' ').replace('Z', ' UTC'))
        }
        notice.textContent = parts.join(' · ') || '用量数据已就绪'
      }
    }

    const load = async (refresh: boolean): Promise<void> => {
      if (notice) notice.textContent = refresh ? '正在重新采集…' : '读取中…'
      // 采集期间显示加载态：后台可能正在向 Cloudflare 请求，
      // 别让用户对着旧数据以为"点了没反应"。
      if (loading) loading.hidden = false
      if (grid) grid.hidden = true
      try {
        const res = await window.cfpilot.getUsage(refresh)
        if (!res || !res.ok || !res.usage) {
          if (notice) notice.textContent = res?.error || '暂时无法读取用量数据'
          if (loading) loading.hidden = true
          if (grid) grid.hidden = false
          return
        }
        render(res.usage)
        if (loading) loading.hidden = true
        if (grid) grid.hidden = false
      } catch (err) {
        if (notice) {
          notice.textContent = '读取失败：' + (err instanceof Error ? err.message : String(err))
        }
        if (loading) loading.hidden = true
        if (grid) grid.hidden = false
      }
    }

    openBtn?.addEventListener('click', () => {
      if (modal) modal.hidden = false
      void load(false)
    })
    closeBtn?.addEventListener('click', close)
    refreshBtn?.addEventListener('click', () => void load(true))
    modal?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) close()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modal && !modal.hidden) close()
    })
  }

  /** 把大数字压成易读的短格式（1.2 万 / 3.4 亿）。 */
  function formatUsageNumber(value: number): string {
    const n = Number(value) || 0
    if (Math.abs(n) >= 1e8) return (n / 1e8).toFixed(2) + ' 亿'
    if (Math.abs(n) >= 1e4) return (n / 1e4).toFixed(2) + ' 万'
    return String(Math.round(n))
  }

  /** 把字节数压成易读的短格式。 */
  function formatUsageBytes(value: number): string {
    const n = Number(value) || 0
    if (n >= 1 << 30) return (n / (1 << 30)).toFixed(2) + ' GB'
    if (n >= 1 << 20) return (n / (1 << 20)).toFixed(2) + ' MB'
    if (n >= 1 << 10) return (n / (1 << 10)).toFixed(1) + ' KB'
    return n + ' B'
  }

  /* ------------------------------------------------------------------ */
  /* 定时优选任务                                                        */
  /* ------------------------------------------------------------------ */

  /** 定时任务清单（后端返回的原始结构） */
  let scheduledTasks: ScheduledTask[] = []
  /** 勾选的任务 ID */
  let scheduledChecked = new Set<string>()
  /** 本地优选 IP 池 */
  let scheduledPool: ScheduledPoolEntry[] = []
  /** 勾选的池内 IP（按 IP 去重键） */
  let poolChecked = new Set<string>()
  /** 编辑弹窗的上下文：'create' = 新建，'edit' = 编辑某一条任务 */
  let taskModalMode: 'create' | 'edit' = 'create'
  /** 'edit' 模式下正在编辑的任务 id（编辑只针对单条） */
  let taskEditId: string | null = null
  /** 新建任务时从优选表单抓下来的优选参数快照 */
  let taskDraftScan: ScheduledScanParams | null = null
  /** 编辑弹窗打开时的原始值（用来判断哪些字段被改过） */
  let taskModalOrigin: Record<string, string> = {}

  /** 读当前优选表单的优选参数（与 runScan 的 payload 同源，避免两处读法漂移）。 */
  function currentScanParams(): ScheduledScanParams {
    const probeInput = $('optProbePath').value.trim()
    return {
      family: readOptFamily(),
      countries: readOptCountries(),
      sample: Number($('optSample').value) || 6556,
      top: Number($('optTop').value) || 8,
      speedMode: (($('optSpeedMode') as unknown as HTMLSelectElement | null)?.value ?? 'two'),
      speedDurationMs: (Number($('optSpeedDur').value) || 6) * 1000,
      speedConnections: 8,
      probeTransport:
        (($('optProbeTransport') as unknown as HTMLSelectElement | null)?.value as
          | 'ws'
          | 'xhttp'
          | 'both'
          | undefined) || 'ws',
    }
  }

  /** 渲染任务清单。 */
  function renderScheduledTasks(): void {
    const tbody = $('taskTable').querySelector('tbody')
    if (!tbody) return
    if (!scheduledTasks.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="muted">（暂无任务）</td></tr>'
      $('taskHint').textContent = '（暂无任务 —— 可在「入口优选」页点「保存为定时任务」新建）'
      updateTaskButtons()
      return
    }
    // 内置任务没有勾选框 ⇒ 永远不该出现在删除集合里。
    // 这里兜底清一次：万一旧状态里残留了，删的时候也不会出现
    // 「点了删除却没删成」的割裂。
    for (const t of scheduledTasks) {
      if (t.builtin) scheduledChecked.delete(t.id)
    }
    tbody.innerHTML = scheduledTasks
      .map((t) => taskRowHtml(t, scheduledChecked.has(t.id)))
      .join('')
    $('taskHint').textContent = `共 ${scheduledTasks.length} 条任务（已勾选 ${scheduledChecked.size} 条）`
    updateTaskButtons()
  }

  /** 更新任务清单的批量操作按钮的可用状态。 */
  function updateTaskButtons(): void {
    const n = scheduledChecked.size
    const del = $('btnTaskDelete') as HTMLButtonElement | null
    if (del) del.disabled = n === 0
    const all = $('taskCheckAll') as HTMLInputElement | null
    if (all) {
      // 「全选」只覆盖**非内置**任务 —— 内置任务没有勾选框。
      const selectable = scheduledTasks.filter((t) => !t.builtin)
      const total = selectable.length
      const picked = selectable.filter((t) => scheduledChecked.has(t.id)).length
      all.checked = total > 0 && picked === total
      all.indeterminate = picked > 0 && picked < total
      // 一个可删的任务都没有时，「全选」也没有意义 —— 置灰。
      all.disabled = total === 0
    }
  }

  /** 渲染本地优选 IP 池。 */
  function renderScheduledPool(): void {
    const tbody = $('poolTable').querySelector('tbody')
    if (!tbody) return
    if (!scheduledPool.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted">（本地池为空）</td></tr>'
      $('poolHint').textContent = '（本地池为空 —— 定时任务跑完后结果会自动进这里）'
      updatePoolButtons()
      return
    }
    tbody.innerHTML = scheduledPool
      .map((e) => {
        const checked = poolChecked.has(e.ip.toLowerCase()) ? ' checked' : ''
        return (
          '<tr>' +
          `<td><input type="checkbox" data-pool-ip="${escapeHtml(e.ip)}"${checked} /></td>` +
          `<td class="mono">${escapeHtml(e.ip)}</td>` +
          `<td>${e.port || 443}</td>` +
          `<td class="muted">${escapeHtml(e.taskName || '')}</td>` +
          `<td>${e.speed ? e.speed.toFixed(2) : '—'}</td>` +
          `<td>${e.latency || '—'}</td>` +
          `<td>${escapeHtml(e.colo || '—')}</td>` +
          `<td class="muted">${escapeHtml(formatTaskTime(e.at))}</td>` +
          '</tr>'
        )
      })
      .join('')
    $('poolHint').textContent = `共 ${scheduledPool.length} 条（已勾选 ${poolChecked.size} 条）`
    updatePoolButtons()
  }

  /** 更新 IP 池操作按钮的可用状态。 */
  function updatePoolButtons(): void {
    const n = poolChecked.size
    for (const id of ['btnPoolCopy', 'btnPoolPushReplace', 'btnPoolPushAppend', 'btnPoolRemove']) {
      const btn = $(id) as HTMLButtonElement | null
      if (btn) btn.disabled = n === 0
    }
    const all = $('poolCheckAll') as HTMLInputElement | null
    if (all) {
      const total = scheduledPool.length
      all.checked = total > 0 && n === total
      all.indeterminate = n > 0 && n < total
    }
  }

  /** 显示任务清单上方的提示条。 */
  function showTaskWarn(text: string, isErr: boolean): void {
    const el = $('taskWarn')
    if (!el) return
    el.hidden = !text
    el.textContent = text
    el.className = isErr ? 'warnbox err' : 'warnbox'
  }

  /** 读取任务清单与 IP 池。 */
  async function loadScheduledTasks(): Promise<void> {
    try {
      const res = await window.cfpilot.listScheduledTasks()
      scheduledTasks = res.tasks || []
      // 清掉已不存在的勾选项
      const ids = new Set(scheduledTasks.map((t) => t.id))
      for (const id of Array.from(scheduledChecked)) {
        if (!ids.has(id)) scheduledChecked.delete(id)
      }
      const acct = res.account
      $('taskAccountName').textContent = acct
        ? `${acct.name || acct.accountName || '当前账号'}${acct.accountName && acct.name !== acct.accountName ? '（' + acct.accountName + '）' : ''}`
        : '（没有账号）'
      $('taskAccountHint').textContent = res.hint || ''
      // 启用数上限（后端定的，界面只显示）
      const limitEl = $('taskEnabledLimit')
      const countEl = $('taskEnabledCount')
      if (limitEl) limitEl.textContent = String(res.enabledLimit ?? 3)
      if (countEl) countEl.textContent = String(res.enabledCount ?? 0)
      showTaskWarn('', false)
      renderScheduledTasks()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showTaskWarn('读取任务清单失败：' + msg, true)
    }
    try {
      const res = await window.cfpilot.listScheduledPool()
      scheduledPool = res.entries || []
      const ips = new Set(scheduledPool.map((e) => e.ip.toLowerCase()))
      for (const ip of Array.from(poolChecked)) {
        if (!ips.has(ip)) poolChecked.delete(ip)
      }
      renderScheduledPool()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      $('poolHint').textContent = '读取本地优选 IP 池失败：' + msg
    }
  }

  /**
   * 打开任务编辑弹窗。
   *
   * @param mode 'create' 新建；'edit' 编辑**某一条**任务。
   * @param taskId 'edit' 时要编辑的任务 id。
   *
   * ⚠️ 编辑**只针对单条**任务：多选后统一编辑本身就是错的 ——
   * 各任务的设置可能不同，一个字段填什么值要套到哪些任务上说不清，
   * 很容易把不该改的一并改掉。所以编辑入口是每行末尾的「编辑」按钮。
   */
  function openTaskModal(mode: 'create' | 'edit', taskId?: string): void {
    taskModalMode = mode
    const modal = $('taskModal')
    const title = $('taskModalTitle')
    const hint = $('taskModalHint')
    if (!modal) return
    if (mode === 'create') {
      if (title) title.textContent = '新建定时优选任务'
      ;($('taskName') as HTMLInputElement).value = ''
      ;(document.getElementById('taskDesc') as HTMLTextAreaElement).value = ''
      ;($('taskInterval') as HTMLInputElement).value = '2'
      ;($('taskRunAt') as HTMLInputElement).value = '01:00'
      ;($('taskMinSpeed') as HTMLInputElement).value = '0'
      ;($('taskRaceBackfill') as HTMLInputElement).checked = false
      const nameEl0 = $('taskName') as HTMLInputElement | null
      if (nameEl0) {
        nameEl0.disabled = false
        nameEl0.title = ''
      }
      taskDraftScan = currentScanParams()
      $('taskScanSummary').textContent = scanParamsSummary(taskDraftScan)
      if (hint) {
        hint.textContent =
          '优选参数取自当前「入口优选」页的设置，保存后不可修改。'
      }
    } else {
      const picked = scheduledTasks.filter((t) => t.id === taskId)
      if (!picked.length) return
      taskEditId = taskId ?? null
      if (title) title.textContent = '编辑定时优选任务'
      const first = picked[0]
      ;($('taskName') as HTMLInputElement).value = first.name
      ;(document.getElementById('taskDesc') as HTMLTextAreaElement).value =
        first.description || ''
      ;($('taskInterval') as HTMLInputElement).value = String(first.intervalDays)
      ;($('taskRunAt') as HTMLInputElement).value = first.runAt
      ;($('taskMinSpeed') as HTMLInputElement).value = String(first.minSpeedMBps)
      ;($('taskRaceBackfill') as HTMLInputElement).checked = first.raceBackfill === true
      $('taskScanSummary').textContent = scanParamsSummary(first.scan)
      // 内置任务的名字**不可改** ——
      // 「亚洲组_IPv4」这个名字本身就是它在扫什么的唯一线索。
      const nameEl = $('taskName') as HTMLInputElement | null
      const builtin = first.builtin
      if (nameEl) {
        nameEl.disabled = builtin
        nameEl.title = builtin
          ? '内置任务不能改名 —— 名称里的地址族与地区就是它的用途说明'
          : ''
      }
      if (hint) {
        hint.textContent = builtin
          ? '内置任务不能改名，其余参数可以改。'
          : '优选参数不可编辑。'
      }
    }
    taskModalOrigin = {
      name: ($('taskName') as HTMLInputElement).value,
      description: (document.getElementById('taskDesc') as HTMLTextAreaElement).value,
      intervalDays: ($('taskInterval') as HTMLInputElement).value,
      runAt: ($('taskRunAt') as HTMLInputElement).value,
      minSpeedMBps: ($('taskMinSpeed') as HTMLInputElement).value,
      raceBackfill: ($('taskRaceBackfill') as HTMLInputElement).checked ? '1' : '',
    }
    modal.hidden = false
  }

  /** 关闭任务编辑弹窗。 */
  function closeTaskModal(): void {
    const modal = $('taskModal')
    if (modal) modal.hidden = true
  }

  /** 提交任务编辑弹窗。 */
  async function submitTaskModal(): Promise<void> {
    const name = ($('taskName') as HTMLInputElement).value.trim()
    const description = (
      document.getElementById('taskDesc') as HTMLTextAreaElement
    ).value.trim()
    const intervalDays = Number(($('taskInterval') as HTMLInputElement).value) || 0
    const runAt = ($('taskRunAt') as HTMLInputElement).value.trim()
    const minSpeedMBps = Number(($('taskMinSpeed') as HTMLInputElement).value) || 0
    const raceBackfill = ($('taskRaceBackfill') as HTMLInputElement).checked

    if (!name) {
      showTaskWarn('任务名称不能为空', true)
      return
    }
    if (intervalDays < 2) {
      showTaskWarn('运行周期不能小于 2 天', true)
      return
    }
    if (!/^\d{2}:\d{2}$/.test(runAt)) {
      showTaskWarn('运行时间格式应为 00:00 - 23:59', true)
      return
    }
    if (minSpeedMBps < 0) {
      showTaskWarn('速度过滤不能为负数', true)
      return
    }
    // 速度下限与「跳过测速」互斥 —— 没有速度值可用于筛选。
    const editing = scheduledTasks.find((t) => t.id === taskEditId)
    const speedMode = taskDraftScan?.speedMode ?? editing?.scan.speedMode
    if (minSpeedMBps > 0 && speedMode === 'off') {
      showTaskWarn('设了速度过滤就不能用「跳过测速」—— 没有速度值可用于筛选', true)
      return
    }

    const btn = $('btnTaskConfirm') as HTMLButtonElement | null
    if (btn) btn.disabled = true
    try {
      if (taskModalMode === 'create') {
        const res = await window.cfpilot.createScheduledTask({
          name,
          description,
          intervalDays,
          runAt,
          minSpeedMBps,
          raceBackfill,
          scan: taskDraftScan!,
        })
        if (!res.ok) {
          showTaskWarn(res.error || '创建失败', true)
          return
        }
        closeTaskModal()
        showTaskWarn('', false)
        log('已创建定时优选任务：' + name, 'ok')
      } else {
        // 只提交改动过的字段 —— 空白字段保持原值。
        //
        // 编辑**只针对单条**任务（入口是每行末尾的「编辑」按钮），
        // 所以提交范围就是那一条，不涉及批量套用。
        const now: Record<string, string> = {
          name,
          description,
          intervalDays: String(intervalDays),
          runAt,
          minSpeedMBps: String(minSpeedMBps),
          raceBackfill: raceBackfill ? '1' : '',
        }
        const targetId = taskEditId ?? Array.from(scheduledChecked)[0] ?? ''
        if (!targetId) {
          showTaskWarn('没有可保存的任务', true)
          return
        }
        const patch: Parameters<typeof window.cfpilot.updateScheduledTasks>[0] = {
          ids: [targetId],
        }
        // 内置任务的名称框是禁用的 —— 不提交 name（后端也会拒）。
        const nameDisabled = ($('taskName') as HTMLInputElement | null)?.disabled === true
        if (!nameDisabled && now.name !== taskModalOrigin.name) patch.name = now.name
        if (now.description !== taskModalOrigin.description) patch.description = now.description
        if (now.intervalDays !== taskModalOrigin.intervalDays) {
          patch.intervalDays = Number(now.intervalDays)
        }
        if (now.runAt !== taskModalOrigin.runAt) patch.runAt = now.runAt
        if (now.minSpeedMBps !== taskModalOrigin.minSpeedMBps) {
          patch.minSpeedMBps = Number(now.minSpeedMBps)
        }
        if (now.raceBackfill !== taskModalOrigin.raceBackfill) {
          patch.raceBackfill = raceBackfill
        }
        if (Object.keys(patch).length === 1) {
          showTaskWarn('没有改动任何字段', true)
          return
        }
        const res = await window.cfpilot.updateScheduledTasks(patch)
        if (!res.ok) {
          showTaskWarn(res.error || '保存失败', true)
          return
        }
        closeTaskModal()
        showTaskWarn('', false)
        log('已保存定时优选任务设置', 'ok')
      }
      await loadScheduledTasks()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      showTaskWarn('保存失败：' + msg, true)
    } finally {
      if (btn) btn.disabled = false
    }
  }

  /**
   * 表格容器高度拖曳。
   *
   * ## 为什么要有
   *
   * 表格行数不定：任务多了、来源多了，固定高度要么看不全、
   * 要么给几行也留一大片空白。让用户自己拖最省事。
   *
   * ## 边界
   *
   * - 拖的是**高度**（纵向），手柄在**左下角**（右下角被滚动条占着）；
   * - 高度钳制在 [最小, 最大] 之间 —— 太小看不见表头，太大会把整页撑爆；
   * - 用**指针事件**而不是 mouse 事件：触屏也能拖；
   * - 拖动时给 body 加 `resizing` 类，禁止选中文本、强制十字光标。
   */
  function bindTableResizers(): void {
    const MIN_H = 180
    const MAX_H = 900
    document.querySelectorAll<HTMLElement>('.table-resizer').forEach((handle) => {
      const targetId = handle.getAttribute('data-resize') || ''
      const box = document.getElementById(targetId) as HTMLElement | null
      if (!box) return

      let startY = 0
      let startH = 0

      const onMove = (ev: PointerEvent): void => {
        // 往上拖 = 变高
        const next = startH + (startY - ev.clientY)
        const h = Math.min(MAX_H, Math.max(MIN_H, next))
        // 拖过之后高度由 JS 说了算 ⇒ 解除 CSS 的 max-height 限制，
        // 否则内容比上限高时会多出一截空白。
        box.style.maxHeight = 'none'
        box.style.height = h + 'px'
      }
      const onUp = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        document.body.classList.remove('resizing')
      }
      handle.addEventListener('pointerdown', (ev) => {
        ev.preventDefault()
        startY = ev.clientY
        // 容器可能是「内容高度 < 上限」，此时取实际渲染高度作为起点
        startH = box.getBoundingClientRect().height
        // 记下初始上限，双击恢复时用
        if (!box.dataset.baseMax) {
          box.dataset.baseMax = box.style.maxHeight || getComputedStyle(box).maxHeight
        }
        document.body.classList.add('resizing')
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
      })
      handle.addEventListener('dblclick', () => {
        // 双击手柄 = 恢复默认高度
        box.style.height = ''
        box.style.maxHeight = box.dataset.baseMax || ''
      })
    })
  }

  /** 绑定定时任务相关的交互。 */
  function bindScheduledTasks(): void {
    // 「保存为定时任务」（入口优选页）
    //
    // ⚠️ **不校验**表单里的域名 / WS 路径 ——
    // 定时任务在运行期从该账号的部署清单现取这两个值，
    // 用户在这里填什么都不影响任务（填错反而误导）。
    $('btnSaveTask')!.addEventListener('click', () => {
      openTaskModal('create')
    })

    $('btnTaskRefresh')!.addEventListener('click', () => {
      void loadScheduledTasks()
    })
    $('btnTaskCancel')!.addEventListener('click', () => closeTaskModal())
    $('btnTaskConfirm')!.addEventListener('click', () => {
      void submitTaskModal()
    })
    // 点遮罩关闭
    const modal = $('taskModal')
    if (modal) {
      modal.addEventListener('click', (ev) => {
        if (ev.target === modal) closeTaskModal()
      })
    }

    $('btnTaskDelete')!.addEventListener('click', async () => {
      const ids = Array.from(scheduledChecked)
      if (!ids.length) return
      if (!confirm('删除选中的 ' + ids.length + ' 个任务？')) return
      try {
        const res = await window.cfpilot.deleteScheduledTasks(ids)
        if (!res.ok) {
          showTaskWarn(res.error || '删除失败', true)
          return
        }
        if (res.skipped && res.skipped.length) {
          showTaskWarn('已删除 ' + (res.deleted ?? 0) + ' 个；' + res.skipped.length + ' 个内置任务不可删除', true)
        } else {
          showTaskWarn('', false)
        }
        scheduledChecked.clear()
        await loadScheduledTasks()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showTaskWarn('删除失败：' + msg, true)
      }
    })

    // 任务表勾选
    $('taskTable').addEventListener('change', (ev) => {
      const box = (ev.target as HTMLElement | null)?.closest('input[data-task-id]') as HTMLInputElement | null
      if (box) {
        const id = box.getAttribute('data-task-id') || ''
        if (box.checked) scheduledChecked.add(id)
        else scheduledChecked.delete(id)
        updateTaskButtons()
        return
      }
      const all = (ev.target as HTMLElement | null)?.closest('#taskCheckAll') as HTMLInputElement | null
      if (all) {
        scheduledChecked.clear()
        if (all.checked) {
          // 只选**非内置**任务 —— 内置任务没有勾选框（删不掉），全选也不该带上它。
          for (const t of scheduledTasks) {
            if (!t.builtin) scheduledChecked.add(t.id)
          }
        }
        renderScheduledTasks()
      }
    })

    // 单条任务的「编辑」按钮（末列）
    $('taskTable').addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest(
        'button[data-task-edit]'
      ) as HTMLButtonElement | null
      if (!btn) return
      const id = btn.getAttribute('data-task-edit') || ''
      if (!id) return
      openTaskModal('edit', id)
    })

    // 单条任务的启用 / 停用
    $('taskTable').addEventListener('click', async (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest(
        'button[data-task-toggle]'
      ) as HTMLButtonElement | null
      if (!btn) return
      const id = btn.getAttribute('data-task-toggle') || ''
      const task = scheduledTasks.find((t) => t.id === id)
      if (!task) return
      btn.disabled = true
      try {
        const res = await window.cfpilot.updateScheduledTasks({
          ids: [id],
          enabled: !task.enabled,
        })
        if (!res.ok) {
          showTaskWarn(res.error || '操作失败', true)
          return
        }
        showTaskWarn('', false)
        log(`已${task.enabled ? '停用' : '启用'}定时任务「${task.name}」`, 'ok')
        await loadScheduledTasks()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showTaskWarn('操作失败：' + msg, true)
        await loadScheduledTasks()
      }
    })

    // IP 池勾选
    $('poolTable').addEventListener('change', (ev) => {
      const box = (ev.target as HTMLElement | null)?.closest('input[data-pool-ip]') as HTMLInputElement | null
      if (box) {
        const ip = (box.getAttribute('data-pool-ip') || '').toLowerCase()
        if (box.checked) poolChecked.add(ip)
        else poolChecked.delete(ip)
        updatePoolButtons()
        return
      }
      const all = (ev.target as HTMLElement | null)?.closest('#poolCheckAll') as HTMLInputElement | null
      if (all) {
        poolChecked.clear()
        if (all.checked) {
          for (const e of scheduledPool) poolChecked.add(e.ip.toLowerCase())
        }
        renderScheduledPool()
      }
    })

    // 复制选中 IP
    $('btnPoolCopy')!.addEventListener('click', () => {
      const picked = scheduledPool.filter((e) => poolChecked.has(e.ip.toLowerCase()))
      if (!picked.length) {
        log('没有勾选 IP', 'warn')
        return
      }
      const text = picked
        .map((e) => {
          const host = e.ip.includes(':') ? '[' + e.ip + ']' : e.ip
          return `${host}:${e.port || 443}#${e.remark || ''}`
        })
        .join('\n')
      copy(text)
      log('已复制 ' + picked.length + ' 条 IP', 'ok')
    })

    // 覆盖回填 / 增量回填
    const pushPool = async (mode: 'replace' | 'append'): Promise<void> => {
      const picked = scheduledPool.filter((e) => poolChecked.has(e.ip.toLowerCase()))
      if (!picked.length) {
        log('没有勾选 IP', 'warn')
        return
      }
      const verb = mode === 'append' ? '增量回填' : '覆盖回填'
      if (mode === 'replace' && !confirm('覆盖回填会清空面板优选池里已有的 IP（含你在面板手填的「手动指定 IP」）。继续？')) {
        return
      }
      try {
        const res = await window.cfpilot.pushScheduledPool(picked, mode)
        if (!res.ok) {
          log(verb + '失败：' + (res.error || '未知错误'), 'err')
          return
        }
        log(verb + '完成：' + (res.count ?? picked.length) + ' 条', 'ok')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log(verb + '失败：' + msg, 'err')
      }
    }
    $('btnPoolPushReplace')!.addEventListener('click', () => {
      void pushPool('replace')
    })
    $('btnPoolPushAppend')!.addEventListener('click', () => {
      void pushPool('append')
    })

    // 移除选中
    $('btnPoolRemove')!.addEventListener('click', async () => {
      const ips = Array.from(poolChecked)
      if (!ips.length) return
      try {
        const res = await window.cfpilot.deleteScheduledPool(ips)
        if (!res.ok) {
          log('移除失败：' + (res.error || '未知错误'), 'err')
          return
        }
        log('已移除 ' + (res.deleted ?? 0) + ' 条', 'ok')
        poolChecked.clear()
        await loadScheduledTasks()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log('移除失败：' + msg, 'err')
      }
    })

    // 定时任务状态推送（SSE）
    window.cfpilot.onTaskStatus((payload) => {
      if (!payload) return
      if (payload.status === 'ok' || payload.status === 'relaxed') {
        log(`定时任务「${payload.name}」完成：${payload.count ?? 0} 条入池`, 'ok')
      } else if (payload.status === 'failed') {
        log(`定时任务「${payload.name}」失败：${payload.message || ''}`, 'err')
      }
      void loadScheduledTasks()
    })
  }

  function bindScan(): void {
    document.getElementById('btnScan')!.addEventListener('click', async () => {
      const host = $('optHost').value.trim()
      const path = $('optPath').value.trim()
      if (!host) { log('请填写 Worker 域名（数据面地址）', 'warn'); return }
      if (!path) { log('请填写 WS 路径', 'warn'); return }

      // 测速地址输入框两种用法：
      //   以 / 开头  → 阶段二/三的探针路径（目标项目自己的端点）
      //   否则      → 公开测速地址（强制 url 模式）
      const probeInput = $('optProbePath').value.trim()
      const probePath = probeInput.startsWith('/') ? probeInput : ''
      const speedUrl = probeInput && !probeInput.startsWith('/') ? probeInput : ''

      const pick = readSourcePick()
      if (!pick.sample && pick.list.length === 0 && !pick.custom) {
        log('至少勾选一种候选来源', 'warn')
        return
      }
      if (pick.custom && !candidateText().trim()) {
        log('勾选了「自定义列表」，但地址列表是空的', 'warn')
        return
      }

      setBusy(true)
      setScanRunningUI(true)
      scanCancelShown = false
      // 开启门控：Go 版是异步扫描，之后几分钟的 SSE 日志都算这一次优选。
      scanProgressActive = true
      scanProgressPct = 0
      updateScanProgress('开始优选')
       $('scanOut').textContent = '正在优选，请稍候…'
      try {
        const result = await window.cfpilot.runScan({
          host,
          // 端口固定 443：Pages 的 HTTPS 入口，2053 等端口在部分网络会被阻断
          wsPath: path,
          probePath,
          probeTransport: (($('optProbeTransport') as unknown as HTMLSelectElement | null)?.value as 'ws' | 'xhttp' | 'both' | undefined) || 'ws',
          xhttpPath: ($('optXhttpPath') as unknown as HTMLInputElement | null)?.value.trim() || '/xhttp',
          // 候选来源：三项可同时生效，后端合并去重后统一测。
          //   candidates    —— 自定义列表原文（没勾就不传）
          //   mergedSources —— 选中的数据源清单，后端按 ID 拉取
          //   sampleSources —— 即使给了 candidates 也追加网段采样
          candidates: pick.custom ? candidateText() : '',
          mergedSources: pick.list,
          sampleSources: pick.sample,
          // 测速档位：two=短测粗筛+精确测速，one=仅精确测速，off=关
          skipSpeed: (($('optSpeedMode') as unknown as HTMLSelectElement | null)?.value ?? 'two') === 'off',
          sample: Number($('optSample').value) || 6556,
          top: Number($('optTop').value) || 15,
          twoStageSpeed: (($('optSpeedMode') as unknown as HTMLSelectElement | null)?.value ?? 'two') === 'two',
          countries: readOptCountries(),
          speedMode: speedUrl ? 'url' : 'auto',
          speedUrl,
          // 测速连接数固定 8 条：单条 TCP 受拥塞窗口限制会系统性低估带宽
          // （实测 1 条 0.12、3 条 0.47、8 条 1.15 MB/s），界面不再提供输入框
          speedConnections: 8,
          speedDurationMs: (Number($('optSpeedDur').value) || 6) * 1000,
          // 地址族：默认 auto（后端先做 IPv6 环境预检，通了才让 v6 参与）
          family: readOptFamily(),
          // ⚠️ 必须把「不回填」勾选状态传给后端
          //
          // 界面也没有读取勾选状态的地方 —— 于是用户取消勾选后
          // 点开始优选，界面重渲染时又把默认值（checked）勾了回去，
          // 看起来像「勾选被自动恢复」，实际是整个开关没接线。
          // 优选阶段**不回填**
          //
          // 回填改为结果出来后手动点「增量回填 / 覆盖回填」按钮再执行。
          // 好处：
          //   1. 令牌在回填那一刻才申请，不会因为优选耗时而过期
          //   2. 用户不必理解令牌机制，看到结果再决定要不要回填
          noCallback: true,
        })
        // 用户在这之前点了「停止」：拉清单阶段就被取消时没有 scan-result，
        // 界面在这里收尾；扫描已开始时由 onScanResult 负责，不重复提示。
        if (result.canceled) {
          if (!scanCancelShown) showScanCanceled()
          return
        }
        // 同上：Go 版异步执行，`started` 阶段的响应里没有 ok 字段
        if (result.started) {
          updateScanProgress('扫描任务已启动')
           $('scanOut').textContent = '正在优选…（下方进度条会实时更新）'
        } else if (result.ok === false || result.error) {
          finishScanProgress(false)
           $('scanOut').textContent = '优选失败：' + (result.error ?? '')
        }
      } catch (err) {
        log('优选异常：' + (err instanceof Error ? err.message : String(err)), 'err')
        finishScanProgress(false)
         $('scanOut').textContent = '优选异常'
      } finally {
        setBusy(false)
        setScanRunningUI(false)
      }
    })

    // 停止优选：先确认再取消。取消会中断探针，且本轮结果不保存 ——
    // 确认句把后果写出来，不靠用户猜。
    document.getElementById('btnStopScan')?.addEventListener('click', async () => {
      if (!window.confirm('停止本次优选？已测出的结果不会保存。')) return
      const stop = document.getElementById('btnStopScan') as HTMLButtonElement | null
      if (stop) stop.disabled = true
      $('scanOut').textContent = '正在停止…'
      try {
        const res = await window.cfpilot.cancelScan()
        log('已请求停止优选：' + (res.note || '等待后端处理'), 'warn')
      } catch (err) {
        if (stop) stop.disabled = false
        $('scanOut').textContent = '正在优选，请稍候…'
        log('停止请求失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })

    document.getElementById('btnCopyResult')!.addEventListener('click', () => {
      const text = $('scanOut').textContent ?? ''
      if (!text || text.includes('还没有结果')) {
        log('还没有可复制的结果', 'warn')
        return
      }
      copy(text)
    })

    /**
     * 回填面板：把这批 IP 写进面板的「手动优选 IP」。
     *
     * 拆成**增量 / 覆盖**两个按钮，共用同一段「取令牌 → 提交」流程：
     *   - 增量 append  ：保留池里已有的 IP，只补真正新的
     *   - 覆盖 replace ：清空池后写入（历史行为）
     *
     * 令牌改为**点按钮时才现取**：优选要跑几分钟，提前取的 10 分钟令牌
     * 很容易过期；现取既不会超时，用户也不用理解「令牌」这回事。
     */
    const runPush = async (mode: 'append' | 'replace'): Promise<void> => {
      const btn = document.getElementById(
        mode === 'append' ? 'btnPushAppend' : 'btnPushReplace'
      ) as HTMLButtonElement | null
      const other = document.getElementById(
        mode === 'append' ? 'btnPushReplace' : 'btnPushAppend'
      ) as HTMLButtonElement | null
      const hint = document.getElementById('pushHint')
      const verb = mode === 'append' ? '增量回填' : '覆盖回填'

      if (lastScanLines.length === 0) {
        log('还没有优选结果，先跑一次优选', 'warn')
        return
      }
      if (btn) btn.disabled = true
      if (other) other.disabled = true
      if (hint) hint.textContent = '正在申请临时令牌…'

      try {
        const tokenRes = await window.cfpilot.fetchScannerToken()
        if (!tokenRes || !tokenRes.ok) {
          const msg = (tokenRes && tokenRes.error) || '未知错误'
          if (hint) hint.textContent = '获取令牌失败：' + msg
          log(verb + '失败：' + msg, 'err')
          return
        }

        if (hint) hint.textContent = '正在' + verb + '…'
        const result = await window.cfpilot.pushScanResults(lastScanLines, mode)
        if (!result || !result.ok) {
          const msg = (result && result.error) || '未知错误'
          if (hint) hint.textContent = verb + '失败：' + msg
          log(verb + '失败：' + msg, 'err')
          return
        }

        const total = result.count ?? lastScanLines.length
        const added = typeof result.added === 'number' ? result.added : total
        const detail =
          mode === 'append'
            ? '新增 ' + added + ' 条（面板原有条目已保留）'
            : '共 ' + total + ' 条'
        if (hint) {
          hint.textContent =
            '✅ 已' + verb + '：' + detail + '。打开面板「节点来源 → 手动优选 IP」点「查看」即可看到。'
        }
        log('✅ 已' + verb + '：' + detail, 'ok')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (hint) hint.textContent = verb + '失败：' + msg
        log(verb + '失败：' + msg, 'err')
      } finally {
        if (btn) btn.disabled = false
        if (other) other.disabled = false
      }
    }

    document
      .getElementById('btnPushAppend')!
      .addEventListener('click', () => void runPush('append'))
    document
      .getElementById('btnPushReplace')!
      .addEventListener('click', () => void runPush('replace'))

    /**
     * 自动识别：一次填好域名 + WS 路径。
     *
     * ## 为什么必须有就地可见的反馈（2026-11-23 真机缺陷）
     *
     * 两个接口都要读一次 KV 部署清单，每次都是一趟跨境外呼 ——
     * 实测桌面端首次约 10 秒，手机上更久。早前点击后按钮完全不变、
     * 结果只写进页面底部的运行日志（窄屏上根本不在视线内），
     * 用户看到的就是「点了没反应」。
     *
     * 现在：
     *   1. 点击瞬间按钮变「识别中…」并禁用 —— 立刻有反应；
     *   2. 两次探测**并行**（原来串行 = 两个 RTT 叠加）；
     *   3. 结果与失败原因都写到输入框下面那一行（`autoDetectHint`），
     *      不依赖日志面板是否在视野里；
     *   4. 外壳缺少对应能力时直接说清，而不是抛异常静默。
     */
    document.getElementById('btnAutoDetect')!.addEventListener('click', async () => {
      const btn = document.getElementById('btnAutoDetect') as HTMLButtonElement | null
      const hint = document.getElementById('autoDetectHint')
      const setHint = (text: string, level: 'ok' | 'warn' | 'err' = 'ok'): void => {
        if (!hint) return
        hint.hidden = false
        hint.textContent = text
        hint.style.color = level === 'ok' ? '' : level === 'warn' ? 'var(--warn)' : 'var(--err)'
      }
      const restore = (): void => {
        if (!btn) return
        btn.disabled = false
        btn.textContent = '自动识别'
      }

      if (btn) {
        btn.disabled = true
        btn.textContent = '识别中…'
      }
      setHint('正在读取部署清单…（需要一次 Cloudflare 查询，请稍候）', 'warn')
      log('自动识别域名与 WS 路径…')

      try {
        const api = window.cfpilot
        if (!api || typeof api.detectScanHost !== 'function' || typeof api.detectScanPath !== 'function') {
          setHint('当前外壳版本不支持自动识别，请手动填写域名与 WS 路径。', 'err')
          log('自动识别不可用：当前外壳缺少 detectScanHost / detectScanPath，请升级后再试。', 'err')
          return
        }

        const [hostRes, pathRes] = await Promise.allSettled([
          api.detectScanHost(),
          api.detectScanPath(),
        ])

        const notes: string[] = []
        const problems: string[] = []

        // ---- 域名 ----
        if (hostRes.status === 'rejected') {
          const msg = hostRes.reason instanceof Error ? hostRes.reason.message : String(hostRes.reason)
          problems.push('域名识别失败：' + msg)
          log('识别域名异常：' + msg, 'err')
        } else if (hostRes.value.ok && hostRes.value.host) {
          $('optHost').value = hostRes.value.host
          // 后端带上来的说明（例如「数据面项目没绑自定义域名」）——
          // 没有它，用户绑了控制面域名却看到 pages.dev 会以为识别坏了。
          const warn = String((hostRes.value as { warning?: string }).warning || '').trim()
          // warning 可能带换行（原因 + 建议），hint 只有一行位置，合并成一句
          if (warn) problems.push(warn.split('\n').map((x) => x.trim()).filter(Boolean).join('；'))
          const source = hostRes.value.source ?? ''
          if (source === 'custom' || source.includes('自定义域名')) {
            notes.push('域名 ' + hostRes.value.host)
            log(`已填入自定义域名：${hostRes.value.host}`, 'ok')
          } else {
            notes.push('域名 ' + hostRes.value.host + '（非自定义域名）')
            log(`已填入 ${hostRes.value.host}（来源：${source || '未知'}）`, 'warn')
            log('该实例没有绑定自定义域名。建议绑定后再优选——', 'warn')
            log('workers.dev / pages.dev 生产链接在部分网络环境会被阻断，测出来的结果不可信。', 'warn')
          }
        } else {
          const msg = hostRes.value.error ?? '未知错误'
          problems.push('域名识别失败：' + msg)
          log('识别域名失败：' + msg, 'err')
        }

        // ---- WS / XHTTP 路径 ----
        if (pathRes.status === 'rejected') {
          const msg = pathRes.reason instanceof Error ? pathRes.reason.message : String(pathRes.reason)
          problems.push('WS 路径识别失败：' + msg)
          log('识别 WS 路径异常：' + msg, 'err')
        } else if (pathRes.value.ok && pathRes.value.path) {
          $('optPath').value = pathRes.value.path
          notes.push('WS 路径 ' + pathRes.value.path)
          log(`已填入 WS 路径：${pathRes.value.path}`, 'ok')
          const xhttpPath = (pathRes.value as { xhttpPath?: string }).xhttpPath
          if (xhttpPath) {
            const xEl = $('optXhttpPath') as unknown as HTMLInputElement | null
            if (xEl) xEl.value = xhttpPath
            log(`已填入 XHTTP 路径：${xhttpPath}`, 'ok')
          }
        } else {
          const msg = pathRes.value.error ?? '未知错误'
          problems.push('WS 路径识别失败：' + msg)
          log('识别 WS 路径失败：' + msg, 'err')
        }

        if (problems.length > 0) {
          setHint(problems.join('；'), 'err')
        } else {
          setHint('已填入' + notes.join('，') + '。', 'ok')
        }
      } finally {
        restore()
      }
    })

    /**
     * 「检测网络环境」：弹窗展示两段结果 —— 代理环境 + IPv6 环境。
     *
     * ⚠️ 必须**总是**往弹窗里写点什么：一个字都不写的话，
     * 用户点了按钮看到弹窗空白，看起来就是按钮坏了。
     */
    const openEnvCheck = async (): Promise<void> => {
      const btn = document.getElementById('btnEnvCheck') as HTMLButtonElement | null
      const proxyList = document.getElementById('envProxyList')
      const v6List = document.getElementById('envV6List')
      const mask = document.getElementById('envModal')
      if (proxyList) {
        proxyList.innerHTML = ''
        proxyList.style.color = ''
        proxyList.textContent = '检测中…'
      }
      if (v6List) {
        v6List.innerHTML = ''
        v6List.style.color = ''
        v6List.textContent = '检测中…'
      }
      if (mask) mask.hidden = false
      if (btn) btn.disabled = true
      log('检测网络环境…')

      try {
        // 带上当前填的域名：IPv6 预检要靠它的 AAAA 找活跃前缀做金丝雀
        const result = await window.cfpilot.checkEnvironment($('optHost').value.trim())
        renderEnvModal(result)
        if (result.clean) {
          log('✅ 代理环境正常，优选结果可信', 'ok')
        } else {
          log('⚠ 检测到代理环境异常，优选结果可能失真（建议关闭系统代理 / TUN 后重测）', 'warn')
        }
        const v6 = result.ipv6
        if (v6 && v6.status !== 'ok') {
          log('⚠ ' + (v6.message || '当前网络环境不具备 IPv6 测速条件'), 'warn')
        } else if (v6) {
          log('✅ ' + (v6.message || 'IPv6 环境可用'), 'ok')
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        log('检测失败：' + msg, 'err')
        renderEnvModal({ clean: undefined, findings: ['检测失败：' + msg] })
      } finally {
        if (btn) btn.disabled = false
      }
    }

    document.getElementById('btnEnvCheck')!.addEventListener('click', () => void openEnvCheck())
    document.getElementById('btnEnvRefresh')?.addEventListener('click', () => void openEnvCheck())
    document.getElementById('btnEnvClose')?.addEventListener('click', () => {
      const mask = document.getElementById('envModal')
      if (mask) mask.hidden = true
    })
  }

  /* ------------------------------------------------------------------ */
  /* 优选历史（留底 / 多选复制 / 二次复测）                                */
  /* ------------------------------------------------------------------ */

  /**
   * 全部历史会话（最新在前）。
   *
   * 数据由**后端**在每次优选成功后自动留底（本地优选 / 一键优选都写），
   * 界面只读不写 —— 单一事实来源，避免双写竞态。
   */
  let historySessions: ScanHistorySession[] = []

  /**
   * 当前展开的会话 id 集合（**可同时展开多个**）。
   *
   * 早前是手风琴式（只允许展开一个），理由是「复测要用该次会话保存的域名 /
   * WS 路径，跨会话混一起会打到错误的 SNI」。但用户实际需要「把几次优选里
   * 最好的 IP 挑出来一起复制 / 一起复测」—— 手风琴式让这件事无法操作。
   *
   * 现在改为允许多个同时展开，复测**按会话分组**分别调用后端（每组用该会话
   * 自己的 host / wsPath），既支持跨批次选择，也不会打错 SNI。
   */
  let historyExpandedIds = new Set<string>()

  /** 勾选的 IP（键 = ip:port；**跨会话共享**，可跨批次一起复制 / 复测） */
  let historyChecked = new Set<string>()

  function historyKey(ip: string, port: number): string {
    return ip + ':' + port
  }

  /** 读取历史并重绘（页面加载 / 优选完成 / 删除后都会调） */
  async function loadScanHistory(): Promise<void> {
    const listEl = document.getElementById('historyList')
    if (!listEl) return
    try {
      const res = await window.cfpilot.getScanHistory()
      if (!res || !res.ok) {
        listEl.textContent = '读取历史失败：' + ((res && res.error) || '未知错误')
        return
      }
      historySessions = res.sessions ?? []
      // 展开中的会话可能已被删除 / 裁剪出容量，此时收起（勾选集同步剔除）
      const alive = historySessions.map((s) => s.id)
      let pruned = false
      for (const id of [...historyExpandedIds]) {
        if (!alive.includes(id)) {
          historyExpandedIds.delete(id)
          pruned = true
        }
      }
      if (pruned) {
        const aliveKeys = new Set<string>()
        for (const s of historySessions) for (const e of s.entries) aliveKeys.add(historyKey(e.ip, e.port))
        for (const key of [...historyChecked]) if (!aliveKeys.has(key)) historyChecked.delete(key)
      }
      renderScanHistory()
    } catch (err) {
      listEl.textContent = '读取历史失败：' + (err instanceof Error ? err.message : String(err))
    }
  }

  /** ISO 时间 → 本地可读（MM-DD HH:mm），解析失败原样返回 */
  function fmtHistoryTime(iso: string): string {
    try {
      const d = new Date(iso)
      if (isNaN(d.getTime())) return iso
      const pad = (n: number) => String(n).padStart(2, '0')
      return (
        pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
        ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
      )
    } catch {
      return iso
    }
  }

  const HISTORY_SOURCE_LABEL: Record<string, string> = {
    local: '本地优选',
    quick: '一键优选',
  }

  function renderScanHistory(): void {
    const listEl = document.getElementById('historyList')
    if (!listEl) return
    listEl.innerHTML = ''

    if (historySessions.length === 0) {
      const p = document.createElement('p')
      p.className = 'history-empty'
      p.textContent = '还没有优选历史。跑一次优选（本地优选或一键优选）后会自动留底。'
      listEl.appendChild(p)
      updateHistoryButtons()
      return
    }

    for (const sess of historySessions) {
      const item = document.createElement('div')
      item.className = 'history-item'

      // ---- 会话头（点击展开 / 收起）----
      const head = document.createElement('div')
      head.className = 'history-head'

      const arrow = document.createElement('span')
      arrow.className = 'arrow'
      arrow.textContent = historyExpandedIds.has(sess.id) ? '▾' : '▸'
      head.appendChild(arrow)

      const at = document.createElement('span')
      at.className = 'h-at'
      at.textContent = fmtHistoryTime(sess.at)
      at.title = sess.at
      head.appendChild(at)

      const meta = document.createElement('span')
      meta.className = 'h-meta'
      const src = HISTORY_SOURCE_LABEL[sess.source] || sess.source
      meta.textContent =
        src + ' · ' + sess.host + ' · ' + sess.entries.length + ' 个 IP' +
        (sess.skipSpeed ? ' · 未测速' : '')
      head.appendChild(meta)

      // 删除按钮（阻止冒泡，不触发展开）
      const del = document.createElement('button')
      del.className = 'h-del'
      del.textContent = '删除'
      del.title = '删除这条历史'
      del.addEventListener('click', async (ev) => {
        ev.stopPropagation()
        try {
          await window.cfpilot.deleteScanHistory(sess.id)
          log('已删除历史记录', 'ok')
        } catch (err) {
          log('删除失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        }
        await loadScanHistory()
      })
      head.appendChild(del)

      head.addEventListener('click', () => {
        // 切换展开时**保留**勾选：允许多个批次同时展开、跨批次一起复制 / 复测
        if (historyExpandedIds.has(sess.id)) historyExpandedIds.delete(sess.id)
        else historyExpandedIds.add(sess.id)
        renderScanHistory()
      })
      item.appendChild(head)

      // ---- 展开体：条目表（含勾选与最近复测状态）----
      if (historyExpandedIds.has(sess.id)) {
        const body = document.createElement('div')
        body.className = 'history-body'
        body.appendChild(buildHistoryTable(sess))
        item.appendChild(body)
      }

      listEl.appendChild(item)
    }
    updateHistoryButtons()
  }

  /** 优选历史条目表的当前排序（null = 保留历史原序）。所有会话共用。 */
  let historySort: { key: HistorySortKey; dir: 1 | -1 } | null = null
  type HistorySortKey = 'ip' | 'colo' | 'tls' | 'tcp' | 'speed'

  /** 构建某次会话的条目表：勾选列 + 基本指标 + 最近复测状态列 */
  function buildHistoryTable(sess: ScanHistorySession): HTMLTableElement {
    const table = document.createElement('table')
    const thead = document.createElement('thead')
    const hrow = document.createElement('tr')

    // 表头 checkbox = 本会话全选 / 全不选（只影响本会话，不碰其它批次的勾选）
    const thCheck = document.createElement('th')
    const selAll = document.createElement('input')
    selAll.type = 'checkbox'
    const sessKeys = sess.entries.map((e) => historyKey(e.ip, e.port))
    selAll.checked = sessKeys.length > 0 && sessKeys.every((k) => historyChecked.has(k))
    selAll.indeterminate = !selAll.checked && sessKeys.some((k) => historyChecked.has(k))
    selAll.addEventListener('change', () => {
      if (selAll.checked) {
        for (const k of sessKeys) historyChecked.add(k)
      } else {
        for (const k of sessKeys) historyChecked.delete(k)
      }
      renderScanHistory()
    })
    thCheck.appendChild(selAll)
    hrow.appendChild(thCheck)

    // ---- 可排序列（点击表头排序，再点翻转；跨会话共用同一排序）----
    const historyThKeys: Array<{ label: string; key: HistorySortKey | null }> = [
      { label: '#', key: null },
      { label: '地址', key: 'ip' },
      { label: '机房', key: 'colo' },
      { label: 'TLS(ms)', key: 'tls' },
      { label: 'TCP(ms)', key: 'tcp' },
      { label: '下行(MB/s)', key: 'speed' },
      { label: '最近复测', key: null },
      { label: '质量报告', key: null },
    ]
    for (const { label, key } of historyThKeys) {
      const th = document.createElement('th')
      if (key) {
        const dirMark = historySort && historySort.key === key ? (historySort.dir === -1 ? ' ▼' : ' ▲') : ''
        th.textContent = label + dirMark
        th.style.cursor = 'pointer'
        th.title = '点击按此列排序（再点一次翻转方向）'
        th.addEventListener('click', () => {
          historySort =
            historySort && historySort.key === key
              ? { key, dir: (historySort.dir * -1) as 1 | -1 }
              : { key, dir: key === 'speed' ? -1 : 1 }
          renderScanHistory()
        })
      } else {
        th.textContent = label
      }
      hrow.appendChild(th)
    }
    thead.appendChild(hrow)
    table.appendChild(thead)

    // 排序副本：只影响显示顺序，不改动历史数据本身；
    // 勾选状态按 ip:port 记录，与顺序无关。
    const effectiveHistorySort = historySort ?? { key: 'speed' as HistorySortKey, dir: -1 as 1 | -1 }
    const historyComparators: Record<HistorySortKey, (a: ScanHistorySession['entries'][number], b: ScanHistorySession['entries'][number]) => number> = {
      ip: (a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }) || a.port - b.port,
      colo: (a, b) => (a.colo || '').localeCompare(b.colo || '') || b.speed - a.speed,
      tls: (a, b) => a.tlsMs - b.tlsMs,
      tcp: (a, b) => (a.tcpMs ?? a.latency) - (b.tcpMs ?? b.latency),
      speed: (a, b) => b.speed - a.speed || a.tlsMs - b.tlsMs,
    }
    const sortedEntries = [...sess.entries].sort(
      (a, b) => historyComparators[effectiveHistorySort.key](a, b) * effectiveHistorySort.dir
    )
    const tbody = document.createElement('tbody')
    sortedEntries.forEach((e, i) => {
      const tr = document.createElement('tr')

      const tdCheck = document.createElement('td')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = historyChecked.has(historyKey(e.ip, e.port))
      cb.addEventListener('change', () => {
        if (cb.checked) historyChecked.add(historyKey(e.ip, e.port))
        else historyChecked.delete(historyKey(e.ip, e.port))
        updateHistoryButtons()
      })
      tdCheck.appendChild(cb)
      tr.appendChild(tdCheck)

      // 跳过测速的会话速度本就是 0，显示 — 而不是 0
      const speed = sess.skipSpeed ? '—' : String(e.speed)
      const tls = e.tlsMs > 0 ? String(e.tlsMs) : '—'
      // 机房列显示「SIN新加坡」——与可复制结果的备注一致
      const colo = e.colo ? e.colo + (e.city || '') : '—'
      // 「TCP(ms)」列显示真正的 TCP 建连耗时；101 握手延迟放进悬浮提示。
      const hasTcp = typeof e.tcpMs === 'number' && e.tcpMs > 0
      const tcpText = hasTcp ? String(e.tcpMs) : String(e.latency)
      const cells = [String(i + 1), e.ip + ':' + e.port, colo, tls, tcpText, speed]
      for (const c of cells) {
        const td = document.createElement('td')
        td.textContent = c
        tr.appendChild(td)
      }
      const tcpCell = tr.querySelectorAll('td')[4]
      if (tcpCell) {
        tcpCell.title = hasTcp
          ? `TCP 建连 ${e.tcpMs} ms · 101 握手 ${e.latency} ms`
          : `未记录 TCP 建连耗时（旧数据），此处为 101 握手延迟 ${e.latency} ms`
      }

      // 最近复测状态列：✓ 可用 / ✗ 失败原因（悬停看时间）
      const tdTest = document.createElement('td')
      const lt = e.lastTest
      if (!lt) {
        tdTest.textContent = '—'
        tdTest.style.color = 'var(--text-muted)'
      } else if (lt.ok) {
        tdTest.textContent =
          '✓ 可用 ' + (lt.colo || '') + (lt.tlsMs > 0 ? ' · TLS ' + lt.tlsMs + 'ms' : '')
        tdTest.style.color = 'var(--ok, #34d399)'
        tdTest.title = '复测时间：' + fmtHistoryTime(lt.at)
      } else {
        tdTest.textContent = '✗ ' + (lt.error || '失败')
        tdTest.style.color = 'var(--err, #f87171)'
        tdTest.title = '复测时间：' + fmtHistoryTime(lt.at)
      }
      tr.appendChild(tdTest)

      const tdReport = document.createElement('td')
      const reportButton = document.createElement('button')
      reportButton.type = 'button'
      reportButton.textContent = '质量报告'
      reportButton.className = 'btn'
      reportButton.title = '查看已保存的质量报告（只读）；要补测证据请用报告里的「重新检测此 IP」'
      tdReport.appendChild(reportButton)
      tr.appendChild(tdReport)
      tbody.appendChild(tr)
      const reportRow = document.createElement('tr')
      reportRow.hidden = true
      const reportCell = document.createElement('td')
      reportCell.colSpan = 9
      reportCell.style.whiteSpace = 'normal'
      reportRow.appendChild(reportCell)
      tbody.appendChild(reportRow)
      let loaded = false
      reportButton.addEventListener('click', async () => {
        // 展开/收起都走这里：报告已加载过就直接切显隐，不重复读。
        reportRow.hidden = !reportRow.hidden
        reportButton.setAttribute('aria-expanded', String(!reportRow.hidden))
        if (reportRow.hidden) return
        if (loaded) return
        reportCell.textContent = '正在读取本地报告…'
        reportButton.disabled = true
        try {
          // 只读：读已保存的证据，不触发任何检测。
          // 要补证据用报告里的「重新检测此 IP」。
          const result = await window.cfpilot.getIPQualityReport({ sessionId: sess.id, ip: e.ip, port: e.port })
          if (!result.ok || !result.report) {
            reportCell.textContent = result.error || '报告不可用'
            return
          }
          renderIPQualityReport(reportCell, result.report, { sessionId: sess.id, host: sess.host, wsPath: sess.wsPath, probePath: sess.probePath })
          loaded = true
        } catch (error) { reportCell.textContent = error instanceof Error ? error.message : String(error) }
        finally { reportButton.disabled = false }
      })
    })
    table.appendChild(tbody)
    return table
  }

  /**
   * 质量报告字段说明（悬浮气泡）。
   *
   * 每个字段写清「是什么 / 哪来的 / 影响什么 / 参考值」，
   * 避免用户看到数字却不知道好坏。
   */
  const QUALITY_FIELD_INFO: Record<string, { label: string; unit: string; kind: 'ms' | 'ms-tls' | 'ms-p95' | 'ms-jitter' | 'speed' | 'percent' | 'bool' | 'text'; tip: string }> = {
    'basic.tcpMs': {
      label: 'TCP 耗时',
      unit: 'ms',
      kind: 'ms',
      tip: '【是什么】本机到该候选 IP 完成 TCP 三次握手所需的时间。\n【来源】优选阶段一实测；历史复测时会用更近的一次覆盖。\n【影响】反映链路往返与运营商路由质量；过大时客户端握手容易超时。\n【参考】<80ms 良好，80–200ms 一般，>200ms 偏慢（跨境链路通常更高）。',
    },
    'protocol.tlsMs': {
      label: 'TLS 耗时',
      unit: 'ms',
      kind: 'ms-tls',
      tip: '【是什么】TCP 建连后完成 TLS 握手（证书校验 + 密钥协商）的时间。\n【来源】优选阶段一之二实测。\n【影响】最关键指标：它超时就是客户端里显示 -1 的典型原因。\n【参考】<300ms 良好，300–800ms 一般，>800ms 偏慢。',
    },
    'protocol.wsOk': {
      label: 'WS101',
      unit: '',
      kind: 'bool',
      tip: '【是什么】用你的数据面域名作 SNI/Host 完成 TLS 后发起 WebSocket 升级，是否收到 101。\n【来源】优选阶段二实测。\n【影响】只有 101 才代表这个 IP 能真正服务你的域名。\n【参考】通过即可用；未通过时该 IP 对你的部署不可用。',
    },
    'protocol.pongOk': {
      label: 'PONG',
      unit: '',
      kind: 'bool',
      tip: '【是什么】在 101 之后再发一帧探针数据，确认对端确实是数据面在应答，而不是静态页。\n【来源】优选阶段二（严格模式）或复测时实测；非严格模式/无探针端点时显示「未执行」。\n【影响】可排除「路径上只有静态资源」的假阳性 IP。\n【参考】通过表示握手后的数据面确实在线。',
    },
    'protocol.realTunnelOk': {
      label: '真实隧道',
      unit: '',
      kind: 'bool',
      tip: '【是什么】用真实 VLESS/Trojan 凭据建立隧道并访问一个外部目标。\n【来源】优选阶段二点五或复测时实测；未提供凭据时显示「未执行」。\n【影响】唯一能证明「节点能真正出网」的检查。\n【参考】通过表示整条代理链路可用。',
    },
    'performance.speedMBps': {
      label: '稳态下行',
      unit: 'MB/s',
      kind: 'speed',
      tip: '【是什么】丢弃慢启动后、按时长加权的平均下行吞吐。\n【来源】优选阶段三真实测速（多流并发 + 丢弃预热）。\n【影响】决定实际下载、看视频与加载体验；也是默认排序依据。\n【参考】>1 MB/s 良好，0.5–1 MB/s 一般，<0.5 MB/s 偏慢（跨境链路整体偏低）。',
    },
    'performance.peakMBps': {
      label: '峰值下行',
      unit: 'MB/s',
      kind: 'speed',
      tip: '【是什么】测速窗口内的瞬时最高吞吐。\n【来源】优选阶段三测速的窗口统计。\n【影响】反映突发能力，不代表持续能力；与稳态值差距大说明链路抖动明显。\n【参考】不参与排序，仅作诊断；与稳态值同量级说明链路稳定。',
    },
    'performance.stabilityP95': {
      label: 'TCP P95',
      unit: 'ms',
      kind: 'ms-p95',
      tip: '【是什么】多次观测中 95% 的 TCP 握手都快于该值（长尾延迟）。\n【来源】历史优选与复测保留的 TCP 观测（至少 3 次才计算）。\n【影响】刻画长尾：均值正常但 P95 高，表现为偶发卡顿、偶发 -1。\n【参考】<120ms 良好，120–250ms 一般，>250ms 抖动明显。',
    },
    'performance.jitter': {
      label: '抖动',
      unit: 'ms',
      kind: 'ms-jitter',
      tip: '【是什么】多次 TCP 观测中最大值与最小值之差。\n【来源】同 P95，取自同一批保留样本。\n【影响】数值越大说明链路质量随时间波动越大，节点更容易时好时坏。\n【参考】<30ms 稳定，30–80ms 一般，>80ms 波动明显。',
    },
    egress: {
      label: '出口识别',
      unit: '',
      kind: 'text',
      tip: '【是什么】通过用户自有的 HTTPS 识别服务，观察该传输路径真正对外的出口地址。\n【来源】实验性能力，需用户显式指定识别服务与传输路径。\n【影响】决定目标网站看到的 IP；数据中心出口常被风控。\n【参考】默认未执行；观测结果只代表当时那条路径。',
    },
    'purity.score': {
      label: '纯净度评分（0~100，越低越干净）',
      unit: '',
      kind: 'text',
      tip: '【是什么】该 IP 在公开信誉库里的欺诈分（0~100，越高越可疑）。\n【来源】质量检测时查公开信誉画像。\n【影响】⚠️ 这是**入口 IP** 的分数；目标站看到的是**出口 IP**，两者不是一回事。\n【参考】0~10 干净，25 以上偏脏。',
    },
    'purity.risk': {
      label: '风险等级',
      unit: '',
      kind: 'text',
      tip: '【是什么】信誉库给出的风险档位（低/中/高）。\n【来源】质量检测时查公开信誉画像。\n【影响】入口 IP 自身的风险档位；不决定目标站是否放行出口。',
    },
    'purity.flags': {
      label: '身份标记',
      unit: '',
      kind: 'text',
      tip: '【是什么】该 IP 是否被标记为机房、代理、VPN、Tor、住宅等。\n【来源】质量检测时查公开信誉画像。\n【影响】机房与代理属性常被目标站提高风控门槛；住宅属性对解锁类服务更友好。',
    },
    'purity.blacklists': {
      label: '黑名单',
      unit: '',
      kind: 'text',
      tip: '【是什么】该 IP 命中的公开黑名单（Spamhaus / Firehol 等）。\n【来源】质量检测时查公开信誉画像。\n【影响】命中越多越容易被风控直接拒绝。',
    },
    // ⚠️ 「purity.scenarios」不再作为字段渲染 —— 场景适配在报告底部有独立的
    // 单列展示块（含逐场景理由），挤成一行的那份是重复信息，2026-11-14 去重。
    'purity.attribution': {
      label: '归属信息',
      unit: '',
      kind: 'text',
      tip: '【是什么】该 IP 的国家 / 城市 / ASN / ISP / 组织。\n【来源】质量检测时查公开归属信息。\n【影响】同一网段往往同归属，用于判断「这一批节点是不是来自同一片区域」。',
    },
    compatibility: {
      label: '目标站兼容性',
      unit: '',
      kind: 'text',
      tip: '【是什么】对用户指定的测试站点做低频真实访问，观察是否被挑战或拒绝。\n【来源】实验性能力，需用户显式指定目标站点。\n【影响】反映该路径访问特定网站的可用性，与 IP 快慢无关。\n【参考】默认未执行；结果是某一时点的观测，不代表长期结论。',
    },
    'history.successRate': {
      label: '历史成功率',
      unit: '%',
      kind: 'percent',
      tip: '【是什么】已保留样本（优选 + 复测）中通过的比例。\n【来源】本地历史记录。\n【影响】反映该 IP 在本机当前网络下的稳定程度。\n【参考】>90% 稳定；注意它只统计被保留的样本，不是全部候选的通过率。',
    },
  }

  /**
   * 纯净度评分的颜色（0~100，越高越脏）：
   * 0~10 绿（很干净）、11~50 黄（一般）、>50 红（偏脏）。
   * 阈值与字段说明里的口径一致（0~10 干净，25 以上偏脏）。
   */
  function purityScoreColor(score: number): string {
    if (score <= 10) return 'var(--ok, #34d399)'
    if (score <= 50) return 'var(--warn, #fbbf24)'
    return 'var(--err, #f87171)'
  }

  /** 延迟类指标的阈值（毫秒）：低于 good 绿，低于 warn 黄，其余红。 */
  function latencyColor(value: number, kind: string): string {    const thresholds: Record<string, [number, number]> = {
      ms: [80, 200],
      'ms-tls': [300, 800],
      'ms-p95': [120, 250],
      'ms-jitter': [30, 80],
    }
    const pair = thresholds[kind] || thresholds['ms']!
    if (value <= pair[0]) return 'quality-good'
    if (value <= pair[1]) return 'quality-warn'
    return 'quality-bad'
  }

  /** 速度类指标的阈值：>1 绿，0.5–1 黄，<0.5 红。 */
  function speedColor(value: number): string {
    if (value > 1) return 'quality-good'
    if (value >= 0.5) return 'quality-warn'
    return 'quality-bad'
  }

  /** 报告呈现已记录证据；缺失指标保留状态，不伪造评分。
   * ctx 可选：给了才提供「重新检测 / 识别本机出口」两个显式动作。 */
  function renderIPQualityReport(container: HTMLElement, report: IPQualityReport, ctx?: { sessionId: string; host: string; wsPath: string; probePath: string }): void {
    container.replaceChildren()
    const title = document.createElement('h4')
    title.textContent = `${report.ip}:${report.port} · IP 质量报告`
    container.appendChild(title)
    const description = document.createElement('p')
    description.textContent = `生成于 ${fmtHistoryTime(report.generatedAt)} · 样本 ${report.history.testCount} 次。`
    container.appendChild(description)
    if (ctx) {
      const actions = document.createElement('div')
      actions.style.display = 'flex'
      actions.style.gap = '8px'
      actions.style.margin = '8px 0'
      const reBtn = document.createElement('button')
      reBtn.type = 'button'
      reBtn.className = 'btn btn-ghost'
      reBtn.textContent = '重新检测此 IP'
      reBtn.title = '对该 IP 跑一遍分层复测（TCP/TLS/WS+PING/真实隧道）并刷新 IP 纯净度，结论写回历史'
      reBtn.addEventListener('click', async () => {
        reBtn.disabled = true
        description.textContent = '正在检测（分层复测 + IP 纯净度，约 15~40 秒）…'
        try {
          const res = await window.cfpilot.runQualityCheck({
            sessionId: ctx.sessionId, ip: report.ip, port: report.port,
          })
          if (!res.ok || !res.report) { description.textContent = '重新检测失败：' + (res.error || '未知错误'); return }
          renderIPQualityReport(container, res.report, ctx)
        } catch (error) { description.textContent = '重新检测失败：' + (error instanceof Error ? error.message : String(error)) }
        finally { reBtn.disabled = false }
      })
      const egressBtn = document.createElement('button')
      egressBtn.type = 'button'
      egressBtn.className = 'btn btn-ghost'
      egressBtn.textContent = '识别本机出口'
      egressBtn.title = '通过你自己的 HTTPS 识别服务，观察本机网络（或指定 SOCKS5 路径）的对外出口；不是候选 IP 的出口'
      egressBtn.addEventListener('click', async () => {
        const serviceUrl = window.prompt('出口识别服务 HTTPS 地址（返回 JSON 的 remote_ip / observed_at）', '')
        if (!serviceUrl) return
        egressBtn.disabled = true
        try {
          const res = await window.cfpilot.identifyEgress({ sessionId: ctx.sessionId, ip: report.ip, port: report.port, serviceUrl })
          if (!res.ok) { description.textContent = '出口识别失败：' + (res.error || '未知错误'); return }
          const fresh = await window.cfpilot.getIPQualityReport({ sessionId: ctx.sessionId, ip: report.ip, port: report.port })
          if (fresh.ok && fresh.report) renderIPQualityReport(container, fresh.report, ctx)
        } catch (error) { description.textContent = '出口识别失败：' + (error instanceof Error ? error.message : String(error)) }
        finally { egressBtn.disabled = false }
      })
      const compatBtn = document.createElement('button')
      compatBtn.type = 'button'
      compatBtn.className = 'btn btn-ghost'
      compatBtn.textContent = '检测目标站兼容性'
      compatBtn.title = '穿该候选的隧道访问你指定的目标站（host[:port]/path），观察是否被挑战或拒绝；需要隧道 UUID'
      compatBtn.addEventListener('click', async () => {
        const spec = window.prompt('目标站（格式 host[:port]/path，缺省端口 443）', 'example.com:80/')
        if (!spec) return
        const uuid = window.prompt('隧道 UUID（VLESS 凭据，仅用于本次检测，不保存）', '')
        if (!uuid) return
        const expectedText = window.prompt('可选正文标记（留空则不校验正文）', '') || undefined
        compatBtn.disabled = true
        try {
          const res = await window.cfpilot.probeTunnelCompatibility({
            sessionId: ctx.sessionId, ip: report.ip, port: report.port, host: ctx.host, wsPath: ctx.wsPath,
            uuid, targets: [{ label: spec, spec, expectedText }],
          })
          if (!res.ok) { description.textContent = '兼容性检测失败：' + (res.error || '未知错误'); return }
          const fresh = await window.cfpilot.getIPQualityReport({ sessionId: ctx.sessionId, ip: report.ip, port: report.port })
          if (fresh.ok && fresh.report) renderIPQualityReport(container, fresh.report, ctx)
        } catch (error) { description.textContent = '兼容性检测失败：' + (error instanceof Error ? error.message : String(error)) }
        finally { compatBtn.disabled = false }
      })
      actions.appendChild(reBtn)
      actions.appendChild(egressBtn)
      actions.appendChild(compatBtn)
      container.appendChild(actions)
    }
    const metric = document.createElement('div')
    const rate = Math.max(0, Math.min(1, report.history.successRate))
    metric.textContent = `已保留样本成功率 ${(rate * 100).toFixed(1)}%（非全部候选通过率）`
    const meter = document.createElement('progress')
    meter.max = 1
    meter.value = rate
    meter.style.width = '100%'
    meter.setAttribute('aria-label', '已保留样本成功率')
    metric.appendChild(meter)
    container.appendChild(metric)

    const statusLabels: Record<QualityFieldStatus, string> = { available: '可用', not_run: '未执行', not_implemented: '尚未实现', failed: '失败', stale: '已过期' }
    const groups: Array<{ key: string; label: string }> = [
      { key: 'basic', label: '基础连接' },
      { key: 'protocol', label: '协议验证' },
      { key: 'performance', label: '性能' },
      { key: 'purity', label: 'IP 纯净度' },
      { key: 'egress', label: '出口' },
      { key: 'compatibility', label: '目标站兼容性' },
      { key: 'history', label: '历史' },
    ]
    // 左栏放连接与性能，右栏放纯净度、出口、兼容性与历史，中间竖线分隔。
    const leftKeys = ['basic', 'protocol', 'performance']
    const layout = document.createElement('div')
    layout.className = 'quality-layout'
    const left = document.createElement('div')
    left.className = 'quality-col'
    const right = document.createElement('div')
    right.className = 'quality-col'
    layout.appendChild(left)
    layout.appendChild(right)
    container.appendChild(layout)

    for (const group of groups) {
      const fields = report.fields.filter((item) => item.name.split('.')[0] === group.key)
      if (fields.length === 0) continue
      const host = leftKeys.includes(group.key) ? left : right
      const heading = document.createElement('strong')
      heading.className = 'quality-group-title'
      heading.textContent = group.label
      host.appendChild(heading)
      for (const field of fields) {
        const info = QUALITY_FIELD_INFO[field.name]
        const row = document.createElement('div')
        row.className = 'quality-row'
        const label = document.createElement('span')
        label.className = 'q-label'
        label.textContent = info?.label || field.name
        if (info) label.setAttribute('data-tip', info.tip)
        const value = document.createElement('span')
        const numeric = typeof field.value === 'number' && Number.isFinite(field.value)
        const raw = field.value === undefined || field.value === null ? '—' : typeof field.value === 'boolean' ? (field.value ? '通过' : '未通过') : String(field.value)
        if (info && info.kind === 'percent' && numeric) {
          // 成功率是 0~1 的比例，展示成百分比。
          value.textContent = `${(field.value as number * 100).toFixed(1)} %`
          value.className = 'q-value'
        } else if (info && info.unit && numeric && info.kind !== 'text') {
          value.textContent = `${raw} ${info.unit}`
          value.className = 'q-value ' + (info.kind === 'speed' ? speedColor(field.value as number) : latencyColor(field.value as number, info.kind))
        } else if (field.name === 'purity.score' && numeric) {
          // 纯净度评分按分值颜色高亮：低分绿（干净）、中黄、高分红（脏）
          value.textContent = raw
          value.className = 'q-value'
          value.style.color = purityScoreColor(field.value as number)
          value.style.fontWeight = '600'
        } else {
          value.textContent = raw
          value.className = 'q-value'
        }
        if (field.status === 'failed') value.classList.add('quality-bad')
        else if (field.status !== 'available') value.classList.add('quality-note')
        const note = document.createElement('span')
        note.className = 'q-note'
        note.textContent = statusLabels[field.status] || field.status
        if (field.reason) note.textContent += ' · ' + field.reason
        row.appendChild(label)
        row.appendChild(value)
        row.appendChild(note)
        host.appendChild(row)
      }
    }

    // 场景适配：单列展示每个场景的结论与理由（比挤成一行可读得多）。
    const scenarios = report.purity?.scenarios ?? []
    if (scenarios.length > 0) {
      const box = document.createElement('div')
      box.className = 'quality-scenarios'
      const title = document.createElement('strong')
      title.className = 'quality-group-title'
      title.textContent = '场景适配（按信誉画像推导）'
      box.appendChild(title)
      const note = document.createElement('p')
      note.className = 'tip'
      note.textContent = '⚠️ 这是入口 IP 的信誉推导结论，不是实测解锁结果；目标站看到的是出口 IP。'
      box.appendChild(note)
      for (const sc of scenarios) {
        const row = document.createElement('div')
        row.className = 'quality-row'
        const label = document.createElement('span')
        label.className = 'q-label'
        label.textContent = sc.label
        const verdict = document.createElement('span')
        verdict.className = 'q-value'
        const verdictText =
          sc.verdict === 'good' ? '适合' : sc.verdict === 'caution' ? '谨慎' : sc.verdict === 'bad' ? '不适合' : '未知'
        verdict.textContent = verdictText
        if (sc.verdict === 'good') verdict.style.color = 'var(--ok, #34d399)'
        else if (sc.verdict === 'caution') verdict.style.color = 'var(--warn, #fbbf24)'
        else if (sc.verdict === 'bad') verdict.style.color = 'var(--err, #f87171)'
        else verdict.classList.add('quality-note')
        row.appendChild(label)
        row.appendChild(verdict)
        if (sc.reason) {
          const reason = document.createElement('span')
          reason.className = 'q-note'
          reason.textContent = sc.reason
          row.appendChild(reason)
        }
        box.appendChild(row)
      }
      container.appendChild(box)
    }

    const trend = document.createElement('div')
    trend.setAttribute('aria-label', '历史测试趋势，绿色成功，红色失败')
    trend.style.display = 'flex'
    trend.style.gap = '3px'
    trend.style.marginTop = '12px'
    trend.style.alignItems = 'end'
    for (const point of report.history.trend.slice(-60)) {
      const bar = document.createElement('span')
      bar.style.width = '8px'
      bar.style.height = point.ok ? '24px' : '10px'
      bar.style.backgroundColor = point.ok ? 'var(--ok, #34d399)' : 'var(--err, #f87171)'
      bar.title = `${fmtHistoryTime(point.at)} · ${point.kind === 'scan' ? '优选' : '复测'} · ${point.ok ? '通过' : '失败'}`
      trend.appendChild(bar)
    }
    right.appendChild(trend)

    // 悬浮气泡：说明字段定义、来源、影响与参考值。
    const tip = document.createElement('div')
    tip.className = 'quality-tip'
    tip.style.display = 'none'
    document.body.appendChild(tip)
    const hideTip = (): void => { tip.style.display = 'none' }
    container.addEventListener('mouseover', (event) => {
      const target = (event.target as HTMLElement | null)?.closest('[data-tip]') as HTMLElement | null
      if (!target) return
      tip.textContent = target.getAttribute('data-tip') || ''
      tip.style.display = 'block'
    })
    container.addEventListener('mousemove', (event) => {
      if (tip.style.display === 'none') return
      const pad = 14
      const rect = tip.getBoundingClientRect()
      let left = event.clientX + pad
      let top = event.clientY + pad
      if (left + rect.width > window.innerWidth - 8) left = event.clientX - rect.width - pad
      if (top + rect.height > window.innerHeight - 8) top = event.clientY - rect.height - pad
      tip.style.left = Math.max(8, left) + 'px'
      tip.style.top = Math.max(8, top) + 'px'
    })
    container.addEventListener('mouseout', (event) => {
      const target = (event.target as HTMLElement | null)?.closest('[data-tip]') as HTMLElement | null
      if (target) hideTip()
    })
  }

  /**
   * 被勾选的条目（**跨会话**，按会话倒序取首次出现）。
   *
   * 同一 IP 出现在多次优选里时只保留**最近一次**那条 —— 指标更新，
   * 复制出来的备注也才不会重复。
   */
  function selectedHistoryPairs(): Array<{ sess: ScanHistorySession; entry: ScanHistoryEntry }> {
    const out: Array<{ sess: ScanHistorySession; entry: ScanHistoryEntry }> = []
    const seen = new Set<string>()
    for (const sess of historySessions) {
      for (const entry of sess.entries) {
        const key = historyKey(entry.ip, entry.port)
        if (!historyChecked.has(key) || seen.has(key)) continue
        seen.add(key)
        out.push({ sess, entry })
      }
    }
    return out
  }

  function selectedHistoryEntries(): ScanHistoryEntry[] {
    return selectedHistoryPairs().map((p) => p.entry)
  }

  function updateHistoryButtons(): void {
    const hasSel = selectedHistoryEntries().length > 0
    const copyBtn = document.getElementById('btnHistoryCopy') as HTMLButtonElement | null
    const reBtn = document.getElementById('btnHistoryRetest') as HTMLButtonElement | null
    if (copyBtn) copyBtn.disabled = !hasSel
    if (reBtn) reBtn.disabled = !hasSel
  }

  function bindHistory(): void {
    const refresh = document.getElementById('btnHistoryRefresh') as HTMLButtonElement | null
    refresh?.addEventListener('click', () => void loadScanHistory())

    // 复制选中 IP：每行 IP:Port#机房，可直接粘回面板「手动优选 IP」
    const copyBtn = document.getElementById('btnHistoryCopy') as HTMLButtonElement | null
    copyBtn?.addEventListener('click', () => {
      const sel = selectedHistoryEntries()
      if (sel.length === 0) {
        log('请先在历史里勾选 IP', 'warn')
        return
      }
      // 每行 `IP:Port#备注`，备注与面板回填**完全同格式**：
      //   `[2606:4700::1]:443#IPv6_SJC圣何塞_491_6.12`
      //   `104.16.1.1:443#IPv4_LAX洛杉矶_120_35.5`
      //
      // 三个细节缺一不可：
      //   1. IPv6 必须带方括号 —— 否则 `2606:4700::1:443` 无法解析成 host:port；
      //   2. 必须带族标记（`IPv4_`/`IPv6_`）—— 订阅节点名前缀与面板分族都靠它；
      //   3. 必须带**延迟与速度两个数字** —— 面板的 `parseScannerRemark`
      //      靠「末尾两个连续数字」识别这是优选结果，少一个就会把速度当延迟，
      //      机房 / 延迟 / 速度三列与国家筛选一起失效。
      const lines = sel.map((e) => {
        const host = e.ip.includes(':') ? '[' + e.ip + ']' : e.ip
        const family = e.ip.includes(':') ? 'IPv6' : 'IPv4'
        const tag = (e.colo || 'CF') + (e.city || '')
        const latency = Number.isFinite(e.latency) && e.latency > 0 ? Math.round(e.latency) : 0
        const speed = Number.isFinite(e.speed) && e.speed > 0 ? e.speed : 0
        return host + ':' + e.port + '#' + family + '_' + tag + '_' + latency + '_' + speed
      })
      copy(lines.join('\n'))
      log('已复制 ' + sel.length + ' 个 IP（IP:Port#族_机房_延迟_速度）', 'ok')
    })

    // 复测选中：分层校验（TCP → TLS → WS101，可选测速），结论写回历史
    const reBtn = document.getElementById('btnHistoryRetest') as HTMLButtonElement | null
    const hint = document.getElementById('historyHint')
    reBtn?.addEventListener('click', async () => {
      const pairs = selectedHistoryPairs()
      if (pairs.length === 0) {
        log('请先勾选要复测的 IP', 'warn')
        return
      }

      // 按会话分组：复测必须用**该次会话**保存的域名 / WS 路径。
      // 跨批次勾选时每组各用各的参数，否则会打到错误的 SNI 上。
      const groups = new Map<
        string,
        { sess: ScanHistorySession; targets: Array<{ ip: string; port: number }> }
      >()
      for (const { sess, entry } of pairs) {
        let group = groups.get(sess.id)
        if (!group) {
          group = { sess, targets: [] }
          groups.set(sess.id, group)
        }
        group.targets.push({ ip: entry.ip, port: entry.port })
      }

      const total = pairs.length
      const withSpeed = $('optHistorySpeed').checked
      if (reBtn) reBtn.disabled = true
      let okCount = 0
      let doneCount = 0
      const failures: string[] = []
      try {
        for (const { sess, targets } of groups.values()) {
          if (hint) {
            hint.textContent =
              '正在复测 ' + targets.length + ' 个 IP…（' + sess.host +
              '，剩余 ' + pairs.length + ' 个，每 IP 最多约 ' + (withSpeed ? '10' : '6') + ' 秒）'
          }
          try {
            const res = await window.cfpilot.reTestIps({
              sessionId: sess.id,
              // ⚠️ 必须用历史会话保存的参数，不是当前表单 ——
              // 否则改过表单后复测会打到错误的域名 / 路径上。
              host: sess.host,
              wsPath: sess.wsPath,
              probePath: sess.probePath,
              withSpeed,
              // 复测也做 PING/PONG 内容校验（打探针端点），结论进质量报告
              verifyPayload: true,
              targets,
            })
            if (!res || !res.ok) {
              failures.push((res && res.error) || '未知错误')
              continue
            }
            const results = res.results ?? []
            // 把结论写进本地状态并重绘（后端也已写回历史文件）
            for (const r of results) {
              doneCount += 1
              if (r.ok) okCount += 1
              const e = sess.entries.find((x) => x.ip === r.ip && x.port === r.port)
              if (e) {
                e.lastTest = {
                  at: new Date().toISOString(),
                  tcpMs: r.tcpMs,
                  tlsMs: r.tlsMs,
                  wsOk: r.wsOk,
                  colo: r.colo,
                  speed: r.speed,
                  pongVerified: r.pongVerified ?? null,
                  tunnelOk: r.tunnelOk ?? null,
                  tunnelStage: r.tunnelStage,
                  ok: r.ok,
                  error: r.error,
                }
              }
            }
          } catch (err) {
            failures.push(err instanceof Error ? err.message : String(err))
          }
        }

        if (failures.length > 0) {
          const msg = failures[0] ?? '未知错误'
          if (hint) {
            hint.textContent =
              (doneCount > 0 ? '✅ 已复测 ' + doneCount + '/' + total + ' 个，' : '') +
              '有 ' + failures.length + ' 个批次失败：' + msg
          }
          log('复测部分失败：' + msg, 'err')
        } else {
          if (hint) hint.textContent = '✅ 复测完成：' + okCount + '/' + doneCount + ' 可用。'
          log('复测完成：' + okCount + '/' + doneCount + ' 个 IP 可用', okCount > 0 ? 'ok' : 'warn')
        }
        renderScanHistory()
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (hint) hint.textContent = '复测失败：' + msg
        log('复测失败：' + msg, 'err')
      } finally {
        if (reBtn) reBtn.disabled = false
        updateHistoryButtons()
      }
    })

    // 切到优选页时拉一次（首次进入也加载）
    void loadScanHistory()
  }

  /* ------------------------------------------------------------------ */
  /* 优选页：二级页签 / 候选来源 / 反代优选                                */
  /* ------------------------------------------------------------------ */

  /** 当前选中的优选方向 */
  let scanTab: 'entry' | 'relay' | 'residential' | 'mesh' | 'task' = 'entry'
  /** 已勾选的数据源清单 ID（来源胶囊的第二路来源，可与网段采样同时生效） */
  let sourceListIds: string[] = []
  /** 已勾选的数据源清单名称（只用于胶囊与会话摘要展示） */
  let sourceListNames: string[] = []
  /** 已勾选清单各有多少个地址（勾选后预取得到，未取回时为空） */
  let sourceListCounts: Record<string, number> = {}
  /** 预取请求序号：连续改选时只认最后一次的结果 */
  let sourcePreviewSeq = 0
  /** 自定义列表文本框里的候选数（后端识别结果，用于胶囊计数） */
  let customCandidateCount = 0
  /** 对比面板里点了「用数据源清单再跑一次」：挑完来源后自动重跑 */
  let pendingRerunAfterPick = false
  /** 候选来源弹窗的打开入口（由 bindCandidateSource 注入，供对比面板调用） */
  let openSourcePickerForCompare: (() => void) | null = null
  /** 上一轮优选的来源对比数据（「用清单再跑一次」与两侧对比用） */
  interface ScanCompareState {
    /** 上一轮的来源分组统计 */
    summaries: ScanSourceSummary[]
    /** 上一轮勾了哪些来源 */
    sample: boolean
    list: string[]
    custom: boolean
    /** 上一轮的业务参数快照：再跑一次要沿用同一套参数，否则两组数字不可比 */
    params: Record<string, unknown>
    at: number
  }
  let lastScanCompare: ScanCompareState | null = null
  /** 反代体检「全通可取」的 IP（回填按钮用） */
  let relayPicked: string[] = []
  /** 家宽体检通过的代理端点行（回填链式代理用） */
  let residentialPicked: string[] = []

  /** 最近一次盲中继部署结果（供「填入组网配置」跨页回填） */
  let lastEdgeDeploy: { workerUrl?: string; wssEndpoint?: string; monitorToken?: string } | null = null
  /** 组网页对端列表（本地编辑，导出配置时用） */
  let meshPeers: Array<{ nodeId: string; addr: string; staticPub: string; virtualIp: string; name?: string }> = []
  /** 拓扑动画引擎 */
  let meshTopo: MeshTopology | null = null
  /** 组网页当前是否可见：不可见时轮询照常，但不让拓扑引擎跑 rAF */
  let meshPageActive = false
  /** 拓扑脉冲与上一次计数（用于把真实流量画成“动起来的点”） */
  let topoPulses: TopoPulse[] = []
  let topoLastTx = 0
  let topoLastRx = 0
  /** 当前编辑的命名网络档案：create/edit/idle。idle 时配置卡隐藏。 */
  let meshProfileMode: 'idle' | 'create' | 'edit' = 'idle'
  let meshProfiles: Record<string, Record<string, unknown>> = {}
  let meshActiveProfile = ''

  /** 部署页二级页签：代理实例 / 盲中继云监测台 */
  function bindDeploySubtabs(): void {
    const nav = document.getElementById('deployTabs')
    if (!nav) return
    nav.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest(
        'button[data-deploy-tab]'
      ) as HTMLButtonElement | null
      if (!btn) return
      const next = btn.dataset.deployTab === 'edge' ? 'edge' : 'proxy'
      for (const b of nav.querySelectorAll('button[data-deploy-tab]')) {
        b.classList.toggle('active', (b as HTMLElement).dataset.deployTab === next)
      }
      const proxy = document.getElementById('proxyPanel')
      const edge = document.getElementById('edgePanel')
      if (proxy) proxy.hidden = next !== 'proxy'
      if (edge) edge.hidden = next !== 'edge'
      // 切到 edge 时懒加载 zone 列表（只读，不写 KV）
      if (next === 'edge') void refreshEdgeZones()
    })
  }

  async function refreshEdgeZones(): Promise<void> {
    const sel = document.getElementById('edgeZone') as HTMLSelectElement | null
    if (!sel) return
    try {
      const res = await window.cfpilot.listEdgeZones()
      const zones = (res && res.zones) || []
      sel.innerHTML =
        '<option value="">— 不自动绑定（手动）/ 加载失败 —</option>' +
        zones.map((z) => `<option value="${z.id}">${z.name}</option>`).join('')
    } catch {
      sel.innerHTML = '<option value="">— 域名列表加载失败，可手动绑定 —</option>'
    }
  }

  /** 盲中继 / 云监测台部署表单 */
  function bindEdge(): void {
    const btn = $('btnEdgeDeploy')
    if (!btn) return
    $('btnEdgeRefreshZones')?.addEventListener('click', () => void refreshEdgeZones())

    btn.addEventListener('click', async () => {
      const domain = ($('edgeDomain')?.value || '').trim()
      if (!domain) {
        log('请填写盲中继域名', 'warn')
        return
      }
      btn.setAttribute('disabled', 'true')
      const out = $('edgeResult')
      try {
        const result = await window.cfpilot.deployEdgeRelay({
          domain,
          workerName: ($('edgeWorkerName')?.value || '').trim(),
          dashboardProject: ($('edgeDashboardProject')?.value || '').trim(),
          monitorPassword: ($('edgePassword')?.value || '').trim(),
          monitorToken: ($('edgeMonitorToken')?.value || '').trim(),
          zoneId:
            ((document.getElementById('edgeZone') as HTMLSelectElement | null)?.value || '') ||
            ($('edgeZoneId')?.value || '').trim(),
          autoDns: ($('edgeAutoDns') as HTMLInputElement | null)?.checked !== false,
          withDashboard: ($('edgeWithDashboard') as HTMLInputElement | null)?.checked !== false,
          windowMs: ($('edgeWindowMs')?.value || '').trim(),
          maxBytes: ($('edgeMaxBytes')?.value || '').trim(),
          maxPackets: ($('edgeMaxPackets')?.value || '').trim(),
          maxPeers: ($('edgeMaxPeers')?.value || '').trim(),
        })
        const text = [
          `Worker：${result.workerName || ''}`,
          `监测 API：${result.workerUrl || ''}`,
          `WSS 端点：${result.wssEndpoint || ''}`,
          `D1：${result.d1Name || ''} (${result.d1Uuid || ''})`,
          `监测面板：${result.dashboardUrl || '未部署'}`,
          `上报令牌：${result.monitorToken || ''}`,
          `监测台密码：${result.monitorPassword || ''}`,
        ].join('\n')
        if (out) { out.textContent = text; out.hidden = false }
        // 缓存部署结果，解锁「填入组网配置」按钮（跨页回填）
        lastEdgeDeploy = {
          workerUrl: result.workerUrl,
          wssEndpoint: result.wssEndpoint,
          monitorToken: result.monitorToken,
        }
        try {
          localStorage.setItem('cfpilot-mesh-edge-deploy', JSON.stringify(lastEdgeDeploy))
        } catch { /* 存储不可用不阻断 */ }
        const fillBtn = $('btnFillMeshConfig') as HTMLButtonElement | null
        if (fillBtn) fillBtn.disabled = false
        log('盲中继 / 云监测台部署完成（结果见下方框，请立即保存令牌与密码）', 'ok')
      } catch (err) {
        log('盲中继部署失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      } finally {
        btn.removeAttribute('disabled')
      }
    })

    /* ---------------- 检测部署状态（只读，绝不部署） ---------------- */

    const detectBtn = document.getElementById('btnEdgeDetect') as HTMLButtonElement | null
    const detectRow = document.getElementById('edgeDetectRow')
    const detectSel = document.getElementById('edgeInstancePick') as HTMLSelectElement | null
    const detectHint = document.getElementById('edgeDetectHint')
    let detected: CFPilotEdgeRelayInstance[] = []

    /**
     * 检测结果提示。
     *
     * 用 textContent + pre-line 而不是 innerHTML：实例名 / 域名来自云端数据，
     * 拼 HTML 既多余又给注入留口子。
     */
    const setDetectHint = (text: string, level: 'info' | 'ok' | 'warn' | 'err' = 'info'): void => {
      if (!detectHint) return
      detectHint.textContent = text
      detectHint.style.whiteSpace = 'pre-line'
      detectHint.style.color =
        level === 'ok' ? 'var(--ok)' : level === 'warn' ? 'var(--warn)' : level === 'err' ? 'var(--err)' : ''
    }

    /** 把一个实例回填进本页输入框（密码永不回填：只存哈希，读不出来）。 */
    const applyEdgeInstance = (ins: CFPilotEdgeRelayInstance): void => {
      const setVal = (id: string, v: string): void => {
        const el = document.getElementById(id) as HTMLInputElement | null
        if (el) el.value = v
      }
      setVal('edgeDomain', ins.domain || '')
      setVal('edgeWorkerName', ins.workerName || '')
      setVal('edgeDashboardProject', ins.dashboardProject || '')
      if (ins.monitorToken) setVal('edgeMonitorToken', ins.monitorToken)
      if (ins.limits.windowMs) setVal('edgeWindowMs', ins.limits.windowMs)
      if (ins.limits.maxBytes) setVal('edgeMaxBytes', ins.limits.maxBytes)
      if (ins.limits.maxPackets) setVal('edgeMaxPackets', ins.limits.maxPackets)
      if (ins.limits.maxPeers) setVal('edgeMaxPeers', ins.limits.maxPeers)

      // Zone：下拉里已经有这个 zone 就选中；否则写「手动 Zone ID」，
      // 不然下拉的 value 设不进去，用户看到的还是「不自动绑定」。
      const zoneSel = document.getElementById('edgeZone') as HTMLSelectElement | null
      let zoneApplied = false
      if (zoneSel && ins.zoneId) {
        const has = Array.from(zoneSel.options).some((o) => o.value === ins.zoneId)
        if (has) {
          zoneSel.value = ins.zoneId
          zoneApplied = true
        }
      }
      setVal('edgeZoneId', zoneApplied ? '' : ins.zoneId || '')

      const dashSwitch = document.getElementById('edgeWithDashboard') as HTMLInputElement | null
      if (dashSwitch) dashSwitch.checked = !ins.dashboardReady

      // 与部署成功后的行为对齐：解锁「填入组网配置」并缓存，供组网页一键带入。
      lastEdgeDeploy = {
        workerUrl: ins.workerUrl,
        wssEndpoint: ins.wssEndpoint,
        monitorToken: ins.monitorToken || '',
      }
      try {
        localStorage.setItem('cfpilot-mesh-edge-deploy', JSON.stringify(lastEdgeDeploy))
      } catch {
        /* 存储不可用不阻断 */
      }
      const fillBtn = document.getElementById('btnFillMeshConfig') as HTMLButtonElement | null
      if (fillBtn && ins.wssEndpoint) fillBtn.disabled = false

      const lines: string[] = [
        `已识别：${ins.workerName}${ins.domain ? ' · ' + ins.domain : ' · 未绑定自定义域名'}`,
        `监测台：${ins.dashboardReady ? ins.dashboardUrl : '未部署 / 根路径不可用'} · D1：${ins.d1Name || '未找到'}`,
        `上报令牌：${ins.monitorToken ? '已回填' : '不可读取（见下方提示）'}`,
        `可达性：${ins.reachable ? '可达' : '本机不可达'} · 监测台密码：${
          ins.passwordSet ? '已设置' : '未设置或未知'
        }`,
      ]
      if (ins.zoneName) lines.push(`Zone：${ins.zoneName}`)
      if (ins.warnings.length > 0) {
        lines.push('提示：' + ins.warnings.join('；'))
      }
      lines.push('监测台密码只保存哈希，无法读取；需要重置请在监测台里改密。以上为只读检测，未触发任何部署。')
      setDetectHint(lines.join('\n'), ins.warnings.length > 0 ? 'warn' : 'ok')
    }

    detectBtn?.addEventListener('click', async () => {
      const el = detectBtn as HTMLButtonElement
      if (typeof window.cfpilot.checkEdgeDeployment !== 'function') {
        setDetectHint('当前外壳不支持检测部署状态，请用桌面版打开。', 'warn')
        return
      }
      const domain = ($('edgeDomain')?.value || '').trim()
      const workerName = ($('edgeWorkerName')?.value || '').trim()
      el.disabled = true
      setDetectHint('正在检测账号下已部署的盲中继实例（只读）…')
      try {
        const res = await window.cfpilot.checkEdgeDeployment!()
        if (!res || res.ok === false) throw new Error(res?.error || '检测失败')
        detected = res.instances || []
        if (detected.length === 0) {
          if (detectRow) detectRow.style.display = 'none'
          setDetectHint(
            '没有检测到盲中继实例：该账号下还没有部署，或 Token 缺少 Workers Scripts / Read 权限。',
            'warn'
          )
          log('盲中继检测：该账号下没有实例', 'warn')
          return
        }
        const picked = pickEdgeInstance(detected, { domain, workerName })
        if (detectRow && detectSel) {
          detectSel.innerHTML = detected
            .map((ins, idx) => `<option value="${idx}">${escapeHtml(edgeInstanceLabel(ins))}</option>`)
            .join('')
          const pickedIdx = picked.instance ? detected.indexOf(picked.instance) : 0
          detectSel.value = String(pickedIdx >= 0 ? pickedIdx : 0)
          // 只有一个实例时不显示选择器（少一个无意义的控件）
          detectRow.style.display = detected.length > 1 ? 'flex' : 'none'
          detectSel.onchange = () => {
            const idx = Number(detectSel.value)
            const target = detected[Number.isFinite(idx) ? idx : 0]
            if (target) applyEdgeInstance(target)
          }
        }
        if (picked.instance) applyEdgeInstance(picked.instance)
        if (res.deployInProgress) {
          log('提示：检测时正好有部署在进行，结果可能稍旧', 'warn')
        }
        const accountNotes = (res.warnings || []).join('；')
        if (accountNotes) log('盲中继检测提示：' + accountNotes, 'warn')
        if (picked.ambiguous) {
          log('检测到多个盲中继实例，已按第一个回填；可在下方下拉框切换', 'warn')
        }
        log(`盲中继检测完成：识别到 ${detected.length} 个实例`, 'ok')
      } catch (err) {
        setDetectHint('检测失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        log('盲中继检测失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      } finally {
        el.disabled = false
      }
    })
  }

  /** 组网页：拓扑动画 + 配置管理 + 从部署结果回填。 */
  function bindMesh(): void {
    type MeshTransition = 'starting' | 'stopping'
    let meshRunning = false
    let localTransition: MeshTransition | undefined
    let serviceTransition: MeshTransition | undefined
    let statusRequest = 0
    let appliedStatusRequest = 0
    const meshTransition = (): MeshTransition | undefined => localTransition ?? serviceTransition

    const openMeshAdvanced = (): void => {
      if (meshTransition()) return
      const modal = document.getElementById('meshAdvancedModal')
      if (modal) modal.hidden = false
    }
    const closeMeshAdvanced = (): void => {
      const modal = document.getElementById('meshAdvancedModal')
      if (modal) modal.hidden = true
    }
    const switchMeshSetupTab = (tab: 'create' | 'join'): void => {
      const nav = document.getElementById('meshSetupTabs')
      if (nav) {
        for (const btn of nav.querySelectorAll<HTMLButtonElement>('button[data-setup-tab]')) {
          const active = btn.dataset.setupTab === tab
          btn.classList.toggle('active', active)
          btn.setAttribute('aria-selected', active ? 'true' : 'false')
        }
      }
      for (const pane of document.querySelectorAll<HTMLElement>('[data-setup-pane]')) {
        pane.hidden = pane.dataset.setupPane !== tab
      }
    }

    document.getElementById('btnMeshAdvanced')?.addEventListener('click', openMeshAdvanced)
    document.getElementById('btnMeshAdvancedClose')?.addEventListener('click', closeMeshAdvanced)
    document.getElementById('meshAdvancedModal')?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closeMeshAdvanced()
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeMeshAdvanced()
    })
    document.getElementById('meshSetupTabs')?.addEventListener('click', (event) => {
      const btn = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button[data-setup-tab]')
      if (!btn) return
      switchMeshSetupTab(btn.dataset.setupTab === 'join' ? 'join' : 'create')
    })

    const canvas = document.getElementById('topoCanvas') as HTMLCanvasElement | null
    if (canvas) {
      try {
        meshTopo = new MeshTopology(canvas)
        // 先放一个本地节点占位：up=false（还没启动），引擎会画空态雷达场景。
        const selfId = ($('meshNodeId')?.value || '').trim() || 'local'
        const nodes: TopoNode[] = [{
          id: selfId, label: '本机',
          vip: ($('meshVirtualIp')?.value || '').trim(),
          connType: 'self', up: false,
        }]
        meshTopo.setData(nodes, [], { running: false, autoStart: false })
        // 空态浮层改由 engine 的 phase 驱动（未启动 / 等待对端 / 有对端），
        // 不再在这里硬隐藏 —— 以前提前 display:none 正是「一片空白」的成因之一。
        onMeshPageShow = () => {
          meshPageActive = true
          meshTopo?.refresh()
          meshTopo?.start()
          void refreshRelayIpPick()
        }
        onMeshPageHide = () => {
          meshPageActive = false
          meshTopo?.stop()
        }

        // 空态不再放第二套启动按钮：主操作只保留顶部状态条与右侧流程。
        document.getElementById('topoBadge')?.addEventListener('click', (event) => {
          event.stopPropagation()
          const list = document.getElementById('topoIpList')
          if (list) list.hidden = !list.hidden
        })
        document.addEventListener('click', (event) => {
          const list = document.getElementById('topoIpList')
          const badge = document.getElementById('topoBadge')
          if (!list || !badge || list.hidden) return
          const target = event.target as Node | null
          if (target && !list.contains(target) && !badge.contains(target)) list.hidden = true
        })
      } catch (err) {
        log('拓扑动画初始化失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
      }
    }

    // 自动加载本机身份（NodeId / 隧道公钥由本地密钥派生，用户无需填写）
    void (async () => {
      // 普通版没有 /api/mesh/identity：跳过，避免启动时刷一条 404。
      if (!(await meshVariantReady)) return
      try {
        // 把已保存的对端 ID 带上，服务端检测到 ID 冲突（克隆密钥）会自动重生本机身份
        const peerIds = meshPeers.map(p => p.nodeId).filter(Boolean).join(',')
        const resp = await fetch('/api/mesh/identity' + (peerIds ? '?peerIds=' + encodeURIComponent(peerIds) : ''))
        const data = await resp.json().catch(() => ({}))
        if (resp.ok && data.nodeId) {
          const el = $('meshNodeId')
          if (el) el.value = data.nodeId
          localStorage.setItem('cfpilot-mesh-node-id', data.nodeId)
          if (data.tunnelPub) localStorage.setItem('cfpilot-mesh-tunnel-pub', data.tunnelPub)
          if (data.tunnelPrivate) localStorage.setItem('cfpilot-mesh-tunnel-priv', data.tunnelPrivate) // base64，直接对接 Go []byte
          if (data.identitySeed) localStorage.setItem('cfpilot-mesh-identity-seed', data.identitySeed)
        }
      } catch { /* 身份加载失败不阻断其它配置 */ }
    })()

    // 生成邀请链接：meshd 登记会话；有效期可选 2h / 24h / 永久，界面不缓存链接。
    $('btnMeshMakeInvite')?.addEventListener('click', async () => {
      if (meshTransition()) return
      if (!meshRunning) {
        log('请先启动组网，再生成邀请链接。', 'warn')
        return
      }
      // 邀请必须与**正在运行的网络**一致：不能拿表单里未保存的草稿重新生成密钥，
      // 否则对方拿到的 PSK 与当前节点不同，握手会一直失败。
      const active = meshActiveProfile ? meshProfiles[meshActiveProfile] : undefined
      const activeNetwork = String(active?.networkName || '').trim()
      const activePsk = String(active?.psk || '')
      const activeVip = String(active?.virtualIp || '').trim()
      if (!active || !activeNetwork || !activePsk || !activeVip) {
        log('当前网络参数不完整，请打开高级设置保存后再生成邀请。', 'warn')
        return
      }
      let defaults: ReturnType<typeof createMeshInviteDefaults>
      try {
        defaults = createMeshInviteDefaults({
          networkName: activeNetwork,
          psk: activePsk,
          virtualIp: activeVip,
        })
      } catch (err) {
        log(err instanceof Error ? err.message : String(err), 'warn')
        return
      }
      const setInput = (id: string, value: string): void => {
        const input = $(id)
        if (input) input.value = value
      }
      setInput('meshNetwork', defaults.networkName)
      setInput('meshPsk', defaults.psk)
      setInput('meshVirtualIp', defaults.virtualIp)
      let nodeId = ($('meshNodeId')?.value || '').trim()
      let tunnelPub = localStorage.getItem('cfpilot-mesh-tunnel-pub') || ''
      if (!nodeId || !tunnelPub) {
        try {
          const identityResp = await fetch('/api/mesh/identity')
          const identity = await identityResp.json().catch(() => ({}))
          if (!identityResp.ok || !identity.nodeId || !identity.tunnelPub) {
            throw new Error(identity.error || `HTTP ${identityResp.status}`)
          }
          nodeId = identity.nodeId
          tunnelPub = identity.tunnelPub
          setInput('meshNodeId', nodeId)
          localStorage.setItem('cfpilot-mesh-node-id', nodeId)
          localStorage.setItem('cfpilot-mesh-tunnel-pub', tunnelPub)
          if (identity.tunnelPrivate) localStorage.setItem('cfpilot-mesh-tunnel-priv', identity.tunnelPrivate)
          if (identity.identitySeed) localStorage.setItem('cfpilot-mesh-identity-seed', identity.identitySeed)
        } catch (err) {
          log('读取本机组网身份失败：' + (err instanceof Error ? err.message : String(err)), 'err')
          return
        }
      }
      const ttlValue = Number(($('meshInviteTtl')?.value || '2').trim())
      const hours = Number.isFinite(ttlValue) ? ttlValue : 2
      const ttlSeconds = hours === 0 ? 0 : Math.round(hours * 3600)
      const activeRelayServers = Array.isArray(active.relayServers)
        ? (active.relayServers as Array<Record<string, unknown>>)
          .map((relay) => ({
            nodeId: String(relay.nodeId ?? relay.NodeID ?? '').trim(),
            addr: String(relay.addr ?? relay.Addr ?? '').trim(),
            token: String(relay.token ?? relay.Token ?? '').trim(),
            blind: relay.blind === true || relay.Blind === true,
          }))
          .filter((relay) => relay.nodeId && relay.addr)
        : []
      const payload = {
        network: defaults.networkName,
        psk: defaults.psk,
        // 运行中的 meshd 会用 status.Listen 覆盖这里；保留字段只为兼容旧入口。
        addr: String(active.listen || '').trim() || '0.0.0.0:52018',
        node_id: nodeId,
        tunnel_pub: tunnelPub,
        virtual_ip: defaults.virtualIp,
        suggested: defaults.suggestedIp,
        monitoring_endpoint: String(active.monitoringEndpoint || '').trim(),
        monitoring_token: String(active.monitoringToken || '').trim(),
        monitoring_interval_ms: Math.max(5, Number(active.monitoringIntervalMs || 30000) / 1000) * 1000,
        alias: String(active.monitoringAlias || '').trim(),
        monitor_alias: String(active.monitoringAlias || '').trim(),
        relay_domain: String(active.relayDomain || '').trim(),
        relay_room: String(active.relayRoom || '').trim(),
        relay_connect_ip: String(active.relayConnectIp || '').trim(),
        relay_servers: activeRelayServers,
      }
      const btn = $('btnMeshMakeInvite') as HTMLButtonElement | null
      if (btn) btn.disabled = true
      try {
        const data = await window.cfpilot.meshInviteCreate(payload, ttlSeconds)
        const out = document.getElementById('meshInviteOut') as HTMLTextAreaElement | null
        if (out) out.value = data.uri
        if (data.warning) put('meshInviteWarning', data.warning)
        log(hours === 0 ? '邀请链接已生成，永久有效。' : '邀请链接已生成，' + hours + ' 小时内有效。', 'ok')
        await refreshMeshInvites()
      } catch (err) {
        log('生成邀请链接失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      } finally {
        if (btn) btn.disabled = false
      }
    })


    // 填入组网配置（来自盲中继部署结果）
    $('btnFillMeshConfig')?.addEventListener('click', () => {
      if (meshTransition()) {
        log('请等待当前组网操作完成。', 'warn')
        return
      }
      if (!lastEdgeDeploy) {
        log('请先部署盲中继，再填入组网配置', 'warn')
        return
      }
      const url = (lastEdgeDeploy.wssEndpoint || lastEdgeDeploy.workerUrl || '').trim()
      // wss://<domain>/mesh/<hash>?peer_id=... → 只提取盲中继域名；房间由后端派生。
      try {
        const u = new URL(url.replace(/^wss:/, 'https:'))
        const domain = u.hostname
        if (!domain) throw new Error('缺少盲中继域名')
        switchPage('mesh')
        const active = meshActiveProfile
        if (active && meshProfiles[active]) {
          applyMeshSaved(meshProfiles[active])
          showMeshConfig('edit', active)
        } else {
          clearMeshConfigForm()
          showMeshConfig('create', '')
        }
        const relayDomain = $('meshRelayDomain')
        const room = $('meshRelayRoom')
        if (room && relayDomain?.value !== domain) room.value = ''
        if (relayDomain) relayDomain.value = domain
        const pw = lastEdgeDeploy.monitorToken
        // 云监测台上报：部署结果里就有 Worker 地址与 MONITOR_TOKEN，直接回填
        if (lastEdgeDeploy.workerUrl) {
          const el = $('meshMonitorEndpoint'); if (el && !el.value) el.value = lastEdgeDeploy.workerUrl
        }
        if (pw) { const el = $('meshMonitorToken'); if (el && !el.value) el.value = pw }
        log(`已填入盲中继域名：${domain}；房间由网络名与 PSK 自动确定`, 'ok')
      } catch {
        log('解析 WSS 地址失败，请手动填写', 'warn')
      }
    })

    // 添加对端
    $('btnAddPeer')?.addEventListener('click', () => {
      const nodeId = ($('peerNodeId')?.value || '').trim()
      const addr = ($('peerAddr')?.value || '').trim()
      const pub = ($('peerPub')?.value || '').trim()
      const vip = ($('peerVip')?.value || '').trim()
      if (!nodeId || !addr || pub.length !== 64) {
        log('对端需填写 ID、地址与 64 hex 静态公钥', 'warn')
        return
      }
      // 网段校验：TUN 固定配 /24，且不会给对端加 /32 主机路由 ——
      // 两端虚拟 IP 不在同一个 /24 时，内核不会把包送进隧道（默认经真实网卡出去），
      // 表现为「握手成功但互 ping 不通」。这里只提示，不阻止（同机双节点+手工路由是例外）。
      const selfVip = ($('meshVirtualIp')?.value || '').trim()
      const subnetOf = (s: string): string | null => {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s)
        if (!m) return null
        const heads = [Number(m[1]), Number(m[2]), Number(m[3])]
        if (heads.some((n) => n > 255) || Number(m[4]) > 255) return null
        return heads.join('.')
      }
      const selfSubnet = subnetOf(selfVip)
      const peerSubnet = subnetOf(vip)
      if (selfSubnet && peerSubnet && selfSubnet !== peerSubnet) {
        log(
          `⚠ 对端虚拟 IP 与本节点不在同一 /24 网段（本机 ${selfSubnet}.x，对端 ${peerSubnet}.x）：` +
            '两端默认无法互通，请改成同一网段、只改最后一段',
          'warn'
        )
      }
      // 字段名对齐 Go 的 mesh.PeerConfig（JSON 解码按字段名匹配）
      meshPeers.push({ nodeId, addr, staticPub: pub, virtualIp: vip })
      renderMeshPeers()
      $('peerNodeId')!.value = ''; $('peerAddr')!.value = ''; $('peerPub')!.value = ''; $('peerVip')!.value = ''
      log('已添加对端', 'ok')
    })

    const applyMeshButtons = (): void => {
      const transition = meshTransition()
      const busy = Boolean(transition)
      const setDisabled = (id: string, disabled: boolean): void => {
        const el = document.getElementById(id) as HTMLButtonElement | HTMLSelectElement | null
        if (el) el.disabled = disabled
      }
      const start = $('btnMeshStart') as HTMLButtonElement | null
      if (start) {
        start.textContent = transition === 'starting' ? '正在启动…' : transition === 'stopping' ? '正在停止…' : meshRunning ? '重启组网' : '启动组网'
        start.disabled = busy || (!meshRunning && !meshActiveProfile)
      }
      setDisabled('btnMeshStop', busy || !meshRunning)
      setDisabled('btnMeshAdvanced', busy)
      setDisabled('btnMeshInfo', busy || !meshActiveProfile)
      setDisabled('btnMeshReset', busy)
      setDisabled('btnMeshSave', busy)
      setDisabled('btnMeshProfileCreate', busy || meshRunning)
      setDisabled('btnMeshProfileEdit', busy || !meshActiveProfile)
      setDisabled('btnMeshProfileDelete', busy || !meshActiveProfile || meshRunning)
      setDisabled('meshProfileSelect', busy || meshRunning)
      setDisabled('btnMeshMakeInvite', busy || !meshRunning)
      setDisabled('btnMeshCreateStart', busy || meshRunning)
      setDisabled('btnMeshJoinStart', busy || meshRunning)
      setDisabled('btnMeshCopyInvite', busy)
    }

    const beginMeshAction = (transition: MeshTransition): boolean => {
      if (meshTransition()) return false
      localTransition = transition
      applyMeshButtons()
      return true
    }

    const finishMeshAction = (): void => {
      localTransition = undefined
      appliedStatusRequest = statusRequest
      applyMeshButtons()
      void refreshMeshStatus()
    }

    const requestMeshStop = async (): Promise<boolean> => {
      try {
        const resp = await fetch('/api/mesh/stop', { method: 'POST', credentials: 'same-origin' })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok || data.ok === false) {
          log(data.error || `停止失败：HTTP ${resp.status}`, resp.status === 409 ? 'warn' : 'err')
          return false
        }
        serviceTransition = undefined
        meshRunning = false
        return true
      } catch (err) {
        log('停止失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        return false
      }
    }

    const saveMeshProfileOnService = async (name: string, config: Record<string, unknown>): Promise<void> => {
      if (!(await meshVariantReady)) return
      await window.cfpilot.meshProfileSave(name, config)
    }

    const meshRelayServerOf = (cfg: Record<string, unknown>): Record<string, unknown> => {
      const list = Array.isArray(cfg.relayServers) ? cfg.relayServers : []
      const first = list[0]
      return first && typeof first === 'object' ? first as Record<string, unknown> : {}
    }

    const meshHasRelay = (cfg: Record<string, unknown>): boolean => {
      if (String(cfg.relayDomain ?? cfg.RelayDomain ?? '').trim()) return true
      const server = meshRelayServerOf(cfg)
      return Boolean(String(server.addr ?? server.Addr ?? '').trim())
    }

    const confirmMeshRelayStart = (cfg: Record<string, unknown>): boolean => {
      if (meshHasRelay(cfg)) return true
      return window.confirm(
        '当前没有配置任何中继。\n\n' +
        '没有中继时，只有同一局域网，或双方都有公网可达地址，才能直连；' +
        '跨 NAT / 跨运营商的设备大概率一直握手失败。\n\n' +
        '建议先在「高级设置」填写 CF 盲中继域名，或服务器中继（节点 ID + 地址）。\n\n' +
        '仍要仅直连启动吗？'
      )
    }

    // 表单里只填了一半的中继要直接拦住，不能静默丢弃后当成「仅直连」启动。
    const meshRelayInputError = (): string | null => {
      const id = ($('meshRelayServerId') as HTMLInputElement | null)?.value.trim() || ''
      const addr = ($('meshRelayServerAddr') as HTMLInputElement | null)?.value.trim() || ''
      const token = ($('meshRelayServerToken') as HTMLInputElement | null)?.value.trim() || ''
      const mode = (document.getElementById('meshRelayServerMode') as HTMLSelectElement | null)?.value || 'token'
      if (!id && !addr) return null
      if (!id) return '服务器中继缺少「中继节点 ID」；要使用云服务器中继，节点 ID 和地址必须同时填写。'
      if (!addr) return '服务器中继缺少「中继地址（IP:端口）」；要使用云服务器中继，节点 ID 和地址必须同时填写。'
      if (mode === 'token' && !token) return '当前是令牌中继模式，但「中继准入令牌」为空。请补全令牌，或把模式改成零知识盲中继。'
      return null
    }

    const validateMeshRelayInputs = (): boolean => {
      const error = meshRelayInputError()
      if (!error) return true
      log(error, 'warn')
      window.alert(error)
      return false
    }

    const startMeshWithConfig = async (profileName: string, config: Record<string, unknown>, options: { restart?: boolean; showInfo?: boolean } = {}): Promise<boolean> => {
      if (!profileName) {
        log('请先创建或选择一个网络。', 'warn')
        return false
      }
      if (!confirmMeshRelayStart(config)) {
        log('已取消启动。请先在「高级设置」配置至少一种中继，或再次启动并确认仅直连。', 'warn')
        return false
      }
      if (!beginMeshAction('starting')) return false
      try {
        const cfg = { ...config }
        const peerIds = (cfg.peers as Array<{ nodeId?: string }> || []).map(p => p.nodeId || '').filter(Boolean).join(',')
        const idResp = await fetch('/api/mesh/identity' + (peerIds ? '?peerIds=' + encodeURIComponent(peerIds) : ''))
        if (idResp.ok) {
          const idData = await idResp.json().catch(() => ({}))
          if (idData.nodeId) {
            cfg.nodeId = idData.nodeId
            const el = $('meshNodeId')
            if (el) el.value = idData.nodeId
            localStorage.setItem('cfpilot-mesh-node-id', idData.nodeId)
          }
          if (idData.tunnelPub) localStorage.setItem('cfpilot-mesh-tunnel-pub', idData.tunnelPub)
          if (idData.tunnelPrivate) { cfg.tunnelPrivate = idData.tunnelPrivate; localStorage.setItem('cfpilot-mesh-tunnel-priv', idData.tunnelPrivate) }
          if (idData.identitySeed) { cfg.identitySeed = idData.identitySeed; localStorage.setItem('cfpilot-mesh-identity-seed', idData.identitySeed) }
        }
        const resp = await fetch('/api/mesh/start', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
          body: JSON.stringify(cfg),
        })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok || data.ok === false) {
          if (resp.status === 409) {
            log(data.error || '组网操作正在进行，请稍候。', 'warn')
          } else {
            let msg = data.error || data.message || `HTTP ${resp.status}`
            if (/cannot unmarshal string into Go struct field Config\.nodeId/.test(String(msg))) {
              msg +=
                '\n【诊断】组网服务仍是旧版本，安装包升级没有生效。' +
                '请以管理员身份执行：net stop CFPilotMesh  →  sc delete CFPilotMesh  →  重新运行安装程序。'
            }
            log('启动失败：' + msg, 'err')
          }
          return false
        }
        serviceTransition = undefined
        meshRunning = true
        meshProfiles[profileName] = cfg
        meshActiveProfile = profileName
        meshShowSetup = false
        renderMeshProfileSelect()
        closeMeshAdvanced()
        try {
          await saveMeshProfileOnService(profileName, cfg)
        } catch (err) {
          log('组网已启动，但档案保存失败，重启后可能无法自动恢复。' + (err instanceof Error ? ' ' + err.message : ''), 'warn')
        }
        if (options.restart) {
          log('组网已重启，新参数已生效。', 'ok')
        } else {
          log('组网已启动。其他设备无需填写网络名或密钥：把「邀请设备」里的链接发过去，对方粘贴即可加入。', 'ok')
        }
        if (!meshHasRelay(cfg)) {
          log('注意：当前未配置任何中继，只有同局域网或公网可达的设备能直连。', 'warn')
        }
        await refreshMeshStatus()
        if (!options.restart && options.showInfo) {
          window.setTimeout(() => ($('btnMeshInfo') as HTMLButtonElement | null)?.click(), 0)
        }
        return true
      } catch (err) {
        log('启动失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        return false
      } finally {
        finishMeshAction()
      }
    }

    $('btnMeshCreateStart')?.addEventListener('click', async () => {
      if (meshTransition()) return
      const requested = ($('meshSetupNetwork')?.value || '').trim()
      let defaults: ReturnType<typeof createMeshInviteDefaults>
      try {
        defaults = createMeshInviteDefaults({ networkName: requested, psk: '', virtualIp: '' })
      } catch (err) {
        log(err instanceof Error ? err.message : String(err), 'warn')
        return
      }
      applyMeshFieldValues({
        meshNetwork: defaults.networkName,
        meshPsk: defaults.psk,
        meshVirtualIp: defaults.virtualIp,
      })
      meshPeers = []
      renderMeshPeers()
      if (!validateMeshRelayInputs()) return
      const cfg = collectMeshConfig()
      if (!cfg.networkName || !cfg.psk || !cfg.virtualIp) {
        log('网络参数生成失败，请打开高级设置手动填写。', 'err')
        return
      }
      const name = String(cfg.networkName)
      if (await startMeshWithConfig(name, cfg, { showInfo: true })) {
        const input = $('meshSetupNetwork')
        if (input) input.value = ''
        switchMeshSetupTab('create')
        hideMeshConfig()
      }
    })

    $('btnMeshJoinStart')?.addEventListener('click', async () => {
      if (meshTransition()) return
      const input = document.getElementById('meshInviteInput') as HTMLTextAreaElement | null
      const uri = (input?.value || '').trim()
      if (!uri) {
        log('请粘贴邀请链接。', 'warn')
        return
      }
      try {
        const resp = await fetch('/api/mesh/invite/parse', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin', body: JSON.stringify({ uri }),
        })
        const parsed = await resp.json().catch(() => ({}))
        if (!resp.ok) {
          log('邀请链接解析失败：' + (parsed.error || `HTTP ${resp.status}`), 'err')
          return
        }
        // 加入的是另一张网络：先清掉上一张网络的监听、中继与监测字段，
        // 避免把旧值带进新网络。
        clearMeshConfigForm()
        applyMeshFieldValues(meshInviteFormValues(parsed))
        if (!validateMeshRelayInputs()) return
        meshPeers = parsed.peerNodeId
          ? [{ nodeId: parsed.peerNodeId, addr: parsed.peerAddr || '', staticPub: parsed.peerPub || '', virtualIp: parsed.peerVip || '', name: parsed.peerName || undefined }]
          : []
        renderMeshPeers()
        const cfg = collectMeshConfig()
        const name = String(cfg.networkName || '邀请网络')
        if (await startMeshWithConfig(name, cfg, { showInfo: false }) && input) input.value = ''
      } catch (err) {
        log('加入网络失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })

    $('btnMeshStart')?.addEventListener('click', async () => {
      if (meshTransition()) return
      if (!meshActiveProfile) {
        log('请先在「开始组网」创建网络或使用邀请。', 'warn')
        return
      }
      const saved = meshProfiles[meshActiveProfile]
      if (!saved) {
        log('当前网络配置不存在，请重新选择。', 'warn')
        return
      }
      // 直接使用服务端档案，不再从表单二次拼装：表单映射漏字段会让
      // 「重启组网」把 networkName / PSK 丢掉（曾报 NetworkName 不能为空）。
      const cfg = { ...saved }
      if (!cfg.networkName || !cfg.psk || !cfg.virtualIp) {
        log('当前网络档案缺少网络名称、密钥或本机虚拟 IP，请点「编辑参数」补齐后再启动。', 'warn')
        return
      }
      await startMeshWithConfig(meshActiveProfile, cfg, { showInfo: !meshRunning })
    })

    $('btnMeshSave')?.addEventListener('click', async () => {
      if (meshTransition()) return
      if (!validateMeshRelayInputs()) return
      const cfg = collectMeshConfig()
      if (!cfg.networkName || !cfg.psk || !cfg.virtualIp) {
        log('请填写网络名称、网络密钥和本机虚拟 IP。', 'warn')
        return
      }
      const previous = meshActiveProfile
      // 档案名与网络名合并：改名即重命名档案，不再出现两个名字。
      const name = String(cfg.networkName)
      if (previous && previous !== name && meshRunning) {
        log('请先停止组网，再修改网络名称。', 'warn')
        return
      }
      if (previous && previous !== name && meshProfiles[name]) {
        log('已有同名网络，请换一个名称。', 'warn')
        return
      }
      const btn = $('btnMeshSave') as HTMLButtonElement | null
      if (btn) btn.disabled = true
      try {
        meshProfiles[name] = cfg
        if (previous && previous !== name) delete meshProfiles[previous]
        meshActiveProfile = name
        meshShowSetup = false
        renderMeshProfileSelect()
        await saveMeshProfileOnService(name, cfg)
        await window.cfpilot.meshProfileSelect(name)
        if (previous && previous !== name) {
          try {
            await window.cfpilot.meshProfileDelete(previous)
          } catch (err) {
            log('新网络已保存，但旧档案删除失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
          }
        }
        closeMeshAdvanced()
        if (meshRunning) {
          log('参数已保存，正在重启组网…', 'ok')
          const restarted = await startMeshWithConfig(name, cfg, { restart: true })
          if (!restarted) {
            log('参数已保存，但组网重启失败；请按上面的错误修正后点「启动组网」。', 'warn')
          }
        } else {
          log('高级设置已保存；启动组网后生效。', 'ok')
        }
        await refreshMeshProfiles()
      } catch (err) {
        log('保存失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        // 本地映射可能已经改过名，重新以服务端档案为准，避免界面与服务脱节。
        await refreshMeshProfiles()
      } finally {
        if (btn) btn.disabled = false
      }
    })

    $('btnMeshReset')?.addEventListener('click', async () => {
      if (meshTransition()) return
      if (!window.confirm('停止组网并删除本机保存的所有网络配置？其它设备不受影响。')) return
      if (!beginMeshAction('stopping')) return
      try {
        if (meshRunning && !(await requestMeshStop())) return
        const names = Object.keys(meshProfiles)
        const results = await Promise.allSettled(names.map(name => window.cfpilot.meshProfileDelete(name)))
        const failed = results.filter((result) => result.status === 'rejected').length
        if (failed > 0) {
          // 部分失败时不能假装已清空：以服务端剩余档案为准，让用户能重试。
          await refreshMeshProfiles()
          log(`有 ${failed} 个网络删除失败，请重试。`, 'err')
          return
        }
        meshProfiles = {}
        meshActiveProfile = ''
        clearMeshConfigForm()
        try {
          for (const key of ['cfpilot-mesh-config', 'cfpilot-mesh-profiles', 'cfpilot-mesh-active-profile', 'cfpilot-mesh-invite']) {
            localStorage.removeItem(key)
          }
        } catch { /* 存储不可用不阻断 */ }
        renderMeshProfileSelect()
        closeMeshAdvanced()
        meshTopo?.setData([], [], { running: false, autoStart: meshPageActive })
        await refreshMeshInvites()
        log('已停止组网并清空本机配置。', 'ok')
      } finally {
        finishMeshAction()
      }
    })

    // 停止组网
    $('btnMeshStop')?.addEventListener('click', async () => {
      if (!beginMeshAction('stopping')) return
      try {
        if (await requestMeshStop()) log('组网已停止', 'ok')
      } finally {
        finishMeshAction()
      }
    })

    // ---- 组网入口优选（盲中继专用探测）----
    //
    // 与「入口优选」共用一套探测原语，但目标是盲中继域名 + Worker 房间路径，
    // 判据是「能否 101」+ 握手 RTT。结果只用于组网的 WSS 入口，不进订阅。
    type MeshScanRow = {
      ip: string
      port: number
      ok: boolean
      latencyMs: number
      colo?: string
      status?: number
      attempts: number
      successes: number
      error?: string
    }
    let meshScanRows: MeshScanRow[] = []
    let meshScanBusy = false

    const meshScanKey = (r: MeshScanRow): string => (r.port === 443 ? r.ip : `${r.ip}:${r.port}`)

    const renderMeshScanTable = (): void => {
      const table = document.getElementById('meshScanTable') as HTMLTableElement | null
      const body = document.getElementById('meshScanBody')
      if (!table || !body) return
      body.textContent = ''
      if (meshScanRows.length === 0) {
        table.hidden = true
        return
      }
      table.hidden = false
      meshScanRows.forEach((r, i) => {
        const tr = document.createElement('tr')
        const cells = [
          String(i + 1),
          meshScanKey(r),
          r.colo || '—',
          r.ok ? String(r.latencyMs) : '—',
          `${r.successes}/${r.attempts}`,
          r.ok ? '可用' : r.status ? `HTTP ${r.status}` : r.error || '失败',
        ]
        cells.forEach((text, idx) => {
          const td = document.createElement('td')
          td.textContent = text
          if (idx === 5 && !r.ok) td.style.color = 'var(--muted)'
          tr.append(td)
        })
        body.append(tr)
      })
      const best = meshScanRows.find((r) => r.ok)
      const apply = document.getElementById('btnMeshScanApply') as HTMLButtonElement | null
      if (apply) {
        apply.disabled = !best
        apply.dataset.ip = best ? meshScanKey(best) : ''
      }
    }

    const runMeshScan = async (): Promise<void> => {
      if (meshScanBusy) return
      const domain = ($('meshScanDomain')?.value || '').trim()
      const status = document.getElementById('meshScanStatus')
      if (!domain) {
        log('请先填写盲中继域名', 'warn')
        return
      }
      const network = ($('meshNetwork')?.value || '').trim()
      const psk = ($('meshPsk')?.value || '').trim()
      if (!network || !psk) {
        log('请先生成邀请链接，或填写网络名与网络密钥', 'warn')
        return
      }
      const rawCandidates =
        (document.getElementById('meshScanCandidates') as HTMLTextAreaElement | null)?.value || ''
      const candidates = rawCandidates
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
      const btn = document.getElementById('btnMeshScanRun') as HTMLButtonElement | null
      meshScanBusy = true
      if (btn) {
        btn.disabled = true
        btn.textContent = '探测中…'
      }
      if (status) status.textContent = '正在探测盲中继 WebSocket 连通性，请稍候…'
      try {
        const resp = await fetch('/api/mesh/relay-scan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({
            candidates,
            relayDomain: domain,
            room: '',
            network,
            psk,
            attempts: Number($('meshScanAttempts')?.value || 1),
            maxCandidates: Number($('meshScanMax')?.value || 20),
            timeoutMs: Number($('meshScanTimeout')?.value || 6000),
          }),
        })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok || data.ok === false) {
          const msg = String(data.error || `HTTP ${resp.status}`)
          if (status) status.textContent = '探测失败：' + msg
          log('组网入口探测失败：' + msg, 'err')
          return
        }
        meshScanRows = (data.results || []) as MeshScanRow[]
        renderMeshScanTable()
        const summary = `可用 ${data.usable} / ${data.total}，耗时 ${Math.round(Number(data.elapsedMs) || 0)}ms`
        if (status) status.textContent = summary
        log('组网入口探测完成：' + summary, 'ok')
        try {
          localStorage.setItem(
            'cfpilot-mesh-entry-scan',
            JSON.stringify({ at: Date.now(), domain, rows: meshScanRows })
          )
        } catch {
          /* 存储不可用不阻断 */
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (status) status.textContent = '探测失败：' + msg
        log('组网入口探测失败：' + msg, 'err')
      } finally {
        meshScanBusy = false
        if (btn) {
          btn.disabled = false
          btn.textContent = '开始探测'
        }
      }
    }

    document.getElementById('btnMeshScanRun')?.addEventListener('click', () => {
      void runMeshScan()
    })

    document.getElementById('btnMeshScanFillFromConfig')?.addEventListener('click', () => {
      const d = ($('meshRelayDomain')?.value || '').trim()
      const de = $('meshScanDomain')
      if (de && d) de.value = d
      if (!d) log('组网页还没填盲中继域名', 'warn')
      else log('已从组网配置读取盲中继域名', 'ok')
    })

    // 内置候选源：拉回来只是候选，仍须探测 101 才算可用。
    const loadMeshEntrySources = async (): Promise<void> => {
      const sel = $('meshScanSource') as unknown as HTMLSelectElement | null
      if (!sel) return
      // 普通版没有 /api/mesh/entry-sources：跳过，避免启动时刷一条 404。
      if (!(await meshVariantReady)) return
      try {
        const resp = await fetch('/api/mesh/entry-sources', { credentials: 'same-origin' })
        const data = await resp.json().catch(() => ({}))
        const list = (data.sources || []) as Array<{
          id: string
          name: string
          region?: string
        }>
        for (const src of list) {
          const opt = document.createElement('option')
          opt.value = src.id
          opt.textContent = src.region ? `${src.name}（${src.region}）` : src.name
          sel.append(opt)
        }
      } catch {
        /* 端点不可用时不阻断手动输入 */
      }
    }

    document.getElementById('btnMeshScanFetchSource')?.addEventListener('click', async () => {
      const sel = $('meshScanSource') as unknown as HTMLSelectElement | null
      const sourceId = sel?.value || ''
      if (!sourceId) {
        log('请先选择内置候选源', 'warn')
        return
      }
      const status = document.getElementById('meshScanStatus')
      if (status) status.textContent = '正在拉取候选清单…'
      try {
        const resp = await fetch('/api/mesh/entry-fetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ sourceId }),
        })
        const data = await resp.json().catch(() => ({}))
        if (!resp.ok || data.ok === false) {
          const msg = String(data.error || `HTTP ${resp.status}`)
          if (status) status.textContent = '拉取失败：' + msg
          log('拉取候选清单失败：' + msg, 'err')
          return
        }
        const area = document.getElementById('meshScanCandidates') as HTMLTextAreaElement | null
        if (area) area.value = String(data.text || '')
        if (status) {
          status.textContent = `已拉取 ${data.count} 个候选（第三方清单，须实测 101 才算可用）`
        }
        log(`已拉取 ${data.count} 个候选到候选框`, 'ok')
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (status) status.textContent = '拉取失败：' + msg
        log('拉取候选清单失败：' + msg, 'err')
      }
    })

    document.getElementById('btnMeshScanImport')?.addEventListener('click', () => {
      ;(document.getElementById('meshScanFile') as HTMLInputElement | null)?.click()
    })

    document.getElementById('meshScanFile')?.addEventListener('change', () => {
      const input = document.getElementById('meshScanFile') as HTMLInputElement | null
      const file = input?.files?.[0]
      if (!file) return
      const reader = new FileReader()
      reader.onload = () => {
        const area = document.getElementById('meshScanCandidates') as HTMLTextAreaElement | null
        if (area) area.value = String(reader.result || '')
        log(`已导入文件：${file.name}`, 'ok')
        if (input) input.value = ''
      }
      reader.readAsText(file)
    })

    void loadMeshEntrySources()

    document.getElementById('btnMeshScanApply')?.addEventListener('click', () => {
      const btn = document.getElementById('btnMeshScanApply') as HTMLButtonElement | null
      const ip = btn?.dataset.ip || ''
      if (!ip) return
      const el = $('meshRelayConnectIp')
      if (el) el.value = ip
      const sel = $('meshRelayIpPick') as unknown as HTMLSelectElement | null
      if (sel) sel.value = ip
      log('已填入组网配置的 WSS 入口 IP：' + ip, 'ok')
    })

    // 恢复上次探测结果；没有历史时用当前组网配置预填目标，省一次手动输入
    try {
      const rawScan = localStorage.getItem('cfpilot-mesh-entry-scan')
      if (rawScan) {
        const saved = JSON.parse(rawScan) as { domain?: string; rows?: MeshScanRow[] }
        const de = $('meshScanDomain')
        if (de && saved.domain) de.value = saved.domain
        meshScanRows = Array.isArray(saved.rows) ? saved.rows : []
        renderMeshScanTable()
      } else {
        const de = $('meshScanDomain')
        const d = ($('meshRelayDomain')?.value || '').trim()
        if (de && d) de.value = d
      }
    } catch {
      /* 忽略损坏的本地结果 */
    }

    /**
     * 用现有优选结果填充「WSS 入口 IP」下拉。
     *
     * 不重新造一个 IP 优选：直接复用
     *   - 入口优选：本机扫描历史里最近的 CF 边缘 IP（直连、延迟最低）
     *   - 反代优选：本次会话反代体检的入选项（第三方入口，能绕过域名/IP 被阻断）
     * 两者的 IP 都可以作为 TCP 目标，TLS SNI/Host 仍是盲中继域名。
     */
    async function refreshRelayIpPick(): Promise<void> {
      // $() 的返回类型是 HTMLInputElement，这里实际是 <select>，需要经 unknown 断言
      const sel = $('meshRelayIpPick') as unknown as HTMLSelectElement | null
      const inp = $('meshRelayConnectIp')
      if (!sel) return
      const keep = sel.value
      sel.innerHTML = '<option value="">— 手动输入 / 留空按域名解析 —</option>'
      const add = (ip: string, group: string, note: string): void => {
        if (!ip) return
        const opt = document.createElement('option')
        opt.value = ip
        opt.textContent = group + ' · ' + ip + (note ? '（' + note + '）' : '')
        sel.append(opt)
      }
      // 组网入口探测结果优先：这是唯一对盲中继口径真实的数据（真的打房间路径 + 101 + RTT）
      for (const r of meshScanRows.filter((x) => x.ok).slice(0, 20)) {
        add(meshScanKey(r), '组网入口', [r.colo, `${r.latencyMs}ms`].filter(Boolean).join(' '))
      }
      try {
        const res = await window.cfpilot.getScanHistory()
        const sessions = (res && res.sessions) || []
        const latest = sessions[0]
        if (latest) {
          const seen = new Set<string>()
          for (const e of latest.entries.slice(0, 30)) {
            if (!e.ip || seen.has(e.ip)) continue
            seen.add(e.ip)
            const where = e.colo || e.city || ''
            const ms = Math.round(Number(e.latency) || 0)
            add(e.ip, '通用入口', [where, ms ? ms + 'ms' : '', '非盲中继实测'].filter(Boolean).join(' '))
          }
        }
      } catch {
        /* 历史不可用不阻断选择器 */
      }
      for (const ip of relayPicked.slice(0, 20)) add(ip, '反代优选', '')
      if (keep) sel.value = keep
      sel.onchange = () => {
        if (inp) inp.value = sel.value
      }
    }

    // ---- 组网状态（真实数据，每 2 秒刷新）----
    // 早前界面完全没有轮询：启动后用户只能看着拓扑动画干等，
    // 也分不清「已握手 / 握手中 / 对端根本不可达」。
    type MeshStatus = {
      running?: boolean
      transition?: MeshTransition
      nodeId?: string
      virtualIp?: string
      listen?: string
      uptimeSec?: number
      natType?: string
      reflexive?: string
      handshakeOk?: number
      txFrames?: number
      rxFrames?: number
      txDropped?: number
      rxDropped?: number
      note?: string
      network?: string
      peers?: Array<{
        nodeId: string
        virtualIp?: string
        addr?: string
        state?: string
        via?: string
        rttMs?: number
        lossRate?: number
        online?: boolean
        blocked?: boolean
        name?: string
        punchState?: string
        punchKind?: string
      }>
    }
    let lastMeshStatus: MeshStatus | null = null
    const shortId = (s: string): string => (!s ? '—' : s.length > 8 ? s.slice(0, 8) : s)
    const readableName = (name: string | undefined, fallback: string): string => {
      const raw = (name || '').trim()
      if (!raw) return fallback
      const printable = [...raw].filter((ch) => {
        const code = ch.codePointAt(0) ?? 0
        return code >= 32 && code !== 127 && (code >= 0x20 && code <= 0x7e || code >= 0x80)
      }).join('').trim()
      return printable || fallback
    }
    const put = (id: string, text: string): void => {
      const el = document.getElementById(id)
      if (el) el.textContent = text
    }
    const fmtDur = (sec: number): string => {
      if (!sec || sec < 1) return '—'
      const h = Math.floor(sec / 3600)
      const m = Math.floor((sec % 3600) / 60)
      const s = sec % 60
      return h > 0 ? `${h}h${m}m` : m > 0 ? `${m}m${s}s` : `${s}s`
    }
    const refreshMeshStatus = async (): Promise<void> => {
      const request = ++statusRequest
      let data: MeshStatus
      try {
        const resp = await fetch('/api/mesh/status', { credentials: 'same-origin' })
        if (!resp.ok) return
        data = (await resp.json()) as MeshStatus
      } catch {
        return
      }
      if (request <= appliedStatusRequest) return
      appliedStatusRequest = request
      lastMeshStatus = data
      const running = !!data.running
      serviceTransition = data.transition === 'starting' || data.transition === 'stopping' ? data.transition : undefined
      const transition = meshTransition()
      const transitionLabel = transition === 'starting' ? '正在启动…' : transition === 'stopping' ? '正在停止…' : ''
      // 运行状态 pill：文案 + 配色（运行中绿色，未运行中性）
      const runPill = document.getElementById('meshStatRunning')
      if (runPill) {
        runPill.textContent = transitionLabel || (running ? '运行中' : '未运行')
        runPill.className = 'topo-pill' + (running && !transition ? ' ok' : '')
      }
      meshRunning = running
      updateMeshHomeVisibility()
      applyMeshButtons()
      const onlineCount = (data.peers || []).filter((p) => p.online && !p.blocked).length
      const liveNetwork = (data.network || '').trim() || meshActiveProfile
      put('meshTopNetwork', liveNetwork || '未选择网络')
      put('meshTopVip', running ? (data.virtualIp || '—') : '—')
      put('meshTopPeers', running ? String(onlineCount + 1) : '0')
      put('meshTopoSummary', transitionLabel || (running ? (onlineCount > 0 ? `${onlineCount} 台对端在线` : '等待对端加入') : meshActiveProfile ? '等待启动' : '还没有网络'))
      if (running && Date.now() - lastInviteRefresh > 4000) {
        lastInviteRefresh = Date.now()
        void refreshMeshInvites()
      }
      put('meshStatFrames', `${data.txFrames || 0} / ${data.rxFrames || 0}`)
      put('meshStatDrop', `${data.txDropped || 0} / ${data.rxDropped || 0}`)
      put('meshStatNat', data.natType || '—')
      put('meshStatReflex', data.reflexive || '—')
      const v6El = $('topoIpv6')
      if (v6El) v6El.textContent = (data as MeshStatus & { reflexive6?: string }).reflexive6 || '—'
      put('meshStatNote', data.note || transitionLabel || (running ? '运行中：等待对端或已在线' : ''))

      const peers = data.peers || []
      const phase = resolveTopoPhase(running, peers.length)

      // ---- 先画拓扑：即使 0 个对端也要画（本机 + 空态雷达动画）。
      // 旧实现在「没有对端」时提前 return，连 setData 都跳过了 —— 画布自然一片空白。
      const nodes: TopoNode[] = [{
        id: data.nodeId || 'local',
        label: '本机' + (data.virtualIp ? ` ${data.virtualIp}` : ''),
        vip: data.virtualIp || '',
        connType: 'self',
        up: running,
      }]
      for (const p of peers) {
        nodes.push({
          id: p.nodeId,
          label: readableName(p.name, p.virtualIp || shortId(p.nodeId)),
          vip: p.virtualIp || shortId(p.nodeId),
          connType: (p.via === 'wss' || p.via === 'relay') ? 'relay' : 'p2p',
          up: !!p.online && !p.blocked,
          rttMs: p.online && !p.blocked ? (p.rttMs || null) : null,
          lossPct: p.online && !p.blocked ? Math.round((p.lossRate || 0) * 100) : null,
          punchState: p.punchState,
          punchKind: p.punchKind,
        })
      }
      const nowMs = performance.now()
      const tx = data.txFrames || 0
      const rx = data.rxFrames || 0
      if (running && (tx > topoLastTx || rx > topoLastRx)) {
        for (const p of peers) {
          if (!p.online) continue
          topoPulses.push({ id: `${nowMs}-${p.nodeId}`, to: p.nodeId, kind: 'traffic', bornAt: nowMs })
        }
      }
      topoLastTx = Math.max(topoLastTx, tx)
      topoLastRx = Math.max(topoLastRx, rx)
      topoPulses = topoPulses.filter((x) => nowMs - x.bornAt < 2000).slice(-60)
      meshTopo?.setData(nodes, topoPulses, { running, autoStart: meshPageActive })

      // ---- 空态浮层：未启动 / 等待对端两套文案；有对端时整块淡出 ----
      const emptyEl = document.getElementById('topoEmpty')
      if (emptyEl) {
        emptyEl.classList.toggle('hide', phase === 'active')
        if (phase !== 'active') {
          const title = document.getElementById('topoEmptyTitle')
          const text = document.getElementById('topoEmptyText')
          if (title) title.textContent = transitionLabel || (running ? '等待对端连接…' : '组网未启动')
          if (text) {
            text.textContent = transition ? '' : running
              ? '其他设备无需填写网络名或密钥：在「邀请设备」生成链接，对方粘贴即可。若对方已加入仍连不上，再检查两端中继配置。'
              : '选择已保存的网络或创建网络。'
          }
        }
      }
      const topoBadge = document.getElementById('topoBadge')
      const onlineList = document.getElementById('topoIpList')
      if (topoBadge) {
        const onlinePeers = peers.filter((p) => p.online).length
        const online = running ? onlinePeers + 1 : 0
        topoBadge.textContent = transitionLabel || (phase === 'active' ? `${online} 台在线` : running ? '扫描中…' : '待启动')
        if (onlineList) {
          onlineList.textContent = ''
          if (running) {
            const rows: Array<{ name: string; vip: string }> = [
              { name: '本机', vip: data.virtualIp || '—' },
              ...peers.filter((p) => p.online).map((p) => ({ name: readableName(p.name, shortId(p.nodeId)), vip: p.virtualIp || '—' })),
            ]
            for (const row of rows) {
              const item = document.createElement('div')
              item.className = 'topo-ip-row'
              item.title = `点击复制 ${row.vip}`
              const name = document.createElement('span')
              name.className = 'name'
              name.textContent = row.name
              const ip = document.createElement('span')
              ip.textContent = row.vip
              item.append(name, ip)
              item.addEventListener('click', () => copy(row.vip))
              onlineList.append(item)
            }
          }
        }
      }
      const peerBadge = document.getElementById('meshPeerBadge')
      if (peerBadge) peerBadge.textContent = `${peers.length} 个对端`

      const infoModal = document.getElementById('meshInfoModal')
      if (infoModal && !infoModal.hidden) renderMeshInfo()

      // ---- 节点列表（只放对端；为空时给一行可操作的提示） ----
      const tbody = document.getElementById('meshLivePeers')
      if (!tbody) return
      tbody.textContent = ''
      if (peers.length === 0) {
        const tr = document.createElement('tr')
        const td = document.createElement('td')
        td.colSpan = 7
        td.className = 'topo-peer-empty'
        td.textContent = '还没有对端节点。启动网络后，在「邀请设备」中生成链接发给新设备。'
        tr.append(td)
        tbody.append(tr)
        return
      }
      for (const p of peers) {
        const tr = document.createElement('tr')
        const punchLabel = (): string => {
          if (p.blocked) return '本机已断开'
          if (p.punchState === 'direct') return '直连已建立'
          if (p.punchState === 'probing' || p.punchState === 'retrying') {
            return `打洞中${p.punchKind ? '·' + p.punchKind : ''}`
          }
          if (p.punchState === 'failed') return '打洞失败（中继保持）'
          return p.state || (p.online ? '已连接' : '等待对端')
        }
        const cells = [
          readableName(p.name, shortId(p.nodeId)),
          p.virtualIp || '—',
          p.via || '—',
          punchLabel(),
          p.rttMs ? `${p.rttMs} ms` : '—',
          `${Math.round((p.lossRate || 0) * 100)}%`,
        ]
        cells.forEach((c, index) => {
          const td = document.createElement('td')
          if (index === 1 && p.virtualIp) {
            const link = document.createElement('span')
            link.className = 'copy-ip'
            link.textContent = c
            link.title = '点击复制虚拟 IP'
            link.addEventListener('click', () => copy(p.virtualIp || ''))
            td.append(link)
          } else {
            td.textContent = c
          }
          tr.append(td)
        })
        const actionTd = document.createElement('td')
        const action = document.createElement('button')
        action.className = 'btn btn-ghost'
        action.style.padding = '3px 8px'
        action.style.fontSize = '11.5px'
        action.textContent = p.blocked ? '恢复' : '断开'
        action.title = p.blocked ? '恢复本机与该设备的通信' : '仅在本机断开，可随时恢复'
        action.addEventListener('click', () => {
          if (p.blocked) void restoreMeshPeer(p.nodeId, p.name || '')
          else void disconnectMeshPeer(p.nodeId, p.name || '')
        })
        actionTd.append(action)
        tr.append(actionTd)
        if (p.online && !p.blocked) tr.style.color = '#22c55e'
        tbody.append(tr)
      }
    }
    // 只在 +mesh 版轮询：普通版每 2 秒一条 404 会把日志页刷满。
    void meshVariantReady.then((meshOn) => {
      if (!meshOn) {
        // 普通版：组网页整块隐藏，拓扑动画没必要空转（也不该假装自己"在扫描"）。
        meshTopo?.stop()
        return
      }
      window.setInterval(() => {
        void refreshMeshStatus()
      }, 2000)
      void refreshMeshStatus()
    })

    const applyMeshFieldValues = (values: Record<string, string | boolean>): void => {
      for (const [id, value] of Object.entries(values)) {
        const element = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null
        if (!element) continue
        if (typeof value === 'boolean' && element instanceof HTMLInputElement) element.checked = value
        else if (typeof value === 'string') element.value = value
      }
    }
    const applyMeshSaved = (saved: Record<string, unknown>): void => {
      applyMeshFieldValues(meshProfileFormValues(saved))
      meshPeers = Array.isArray(saved.peers)
        ? (saved.peers as typeof meshPeers).filter((peer) => peer && typeof peer.nodeId === 'string').map((peer) => ({ ...peer }))
        : []
      renderMeshPeers()
    }
    const clearMeshConfigForm = (): void => {
      applyMeshSaved({})
      for (const id of ['meshInviteOut', 'meshRelayIpPick', 'meshRelayDeployOut', 'meshRelayInitOut', 'peerNodeId', 'peerAddr', 'peerPub', 'peerVip']) {
        const element = document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null
        if (element) element.value = ''
      }
      const ttl = document.getElementById('meshInviteTtl') as HTMLSelectElement | null
      if (ttl) ttl.value = '2'
      const setupName = $('meshSetupNetwork')
      if (setupName) setupName.value = ''
    }

    // 旧版把配置留在 localStorage：测试版直接丢弃，不再迁移或读取。
    try {
      for (const key of ['cfpilot-mesh-config', 'cfpilot-mesh-profiles', 'cfpilot-mesh-active-profile', 'cfpilot-mesh-invite']) {
        localStorage.removeItem(key)
      }
      const edge = localStorage.getItem('cfpilot-mesh-edge-deploy')
      if (edge) lastEdgeDeploy = JSON.parse(edge) as typeof lastEdgeDeploy
    } catch { /* 忽略损坏的本地缓存 */ }

    let meshShowSetup = true
    let meshSetupReturn = ''
    let lastInviteRefresh = 0

    const renderMeshProfileSelect = (): void => {
      const select = $sel('meshProfileSelect') as HTMLSelectElement | null
      if (!select) return
      const names = Object.keys(meshProfiles).sort()
      select.innerHTML =
        '<option value="">— 未选择网络 —</option>' +
        names.map((name) => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('')
      select.value = meshActiveProfile && names.includes(meshActiveProfile) ? meshActiveProfile : ''
      if (names.length === 0) meshShowSetup = true
      updateMeshHomeVisibility()
      applyMeshButtons()
    }

    const updateMeshHomeVisibility = (): void => {
      const hasProfiles = Object.keys(meshProfiles).length > 0
      const setup = $('meshSetupCard')
      const current = $('meshCurrentCard')
      const invite = $('meshInviteCard')
      if (setup) setup.hidden = !meshShowSetup || meshRunning
      if (current) current.hidden = meshShowSetup || !hasProfiles
      if (invite) invite.hidden = !meshRunning
      const createBtn = $('btnMeshProfileCreate') as HTMLButtonElement | null
      if (createBtn) createBtn.textContent = meshShowSetup && hasProfiles ? '返回当前网络' : '新建 / 加入'
    }

    const showMeshConfig = (_mode: 'create' | 'edit', _name: string): void => {
      meshProfileMode = _mode
      const modal = $('meshAdvancedModal')
      if (modal) modal.hidden = false
    }

    const hideMeshConfig = (): void => {
      meshProfileMode = 'idle'
      const modal = $('meshAdvancedModal')
      if (modal) modal.hidden = true
    }

    const refreshMeshProfiles = async (): Promise<void> => {
      if (!(await meshVariantReady)) return
      try {
        const state = await window.cfpilot.meshProfiles()
        const next: Record<string, Record<string, unknown>> = {}
        for (const profile of state.profiles || []) {
          if (profile && typeof profile.name === 'string' && profile.config) next[profile.name] = profile.config
        }
        meshProfiles = next
        const selected = typeof state.selected === 'string' ? state.selected : ''
        meshActiveProfile = selected && next[selected] ? selected : (Object.keys(next).sort()[0] || '')
        // 服务自动恢复网络时，refreshMeshStatus 可能先到；只要已有档案就展示
        // 当前网络，不能因为运行中而把 setup 与 current 两块都藏掉。
        meshShowSetup = Object.keys(next).length === 0
        renderMeshProfileSelect()
        if (meshActiveProfile && next[meshActiveProfile]) applyMeshSaved(next[meshActiveProfile])
        updateMeshHomeVisibility()
      } catch { /* 服务未就绪时保持空态 */ }
    }

    const refreshMeshInvites = async (): Promise<void> => {
      const card = $('meshInviteCard')
      if (!meshRunning || !(await meshVariantReady)) {
        if (card) card.hidden = true
        return
      }
      if (card) card.hidden = false
      try {
        const sessions = await window.cfpilot.meshInvites()
        renderMeshInvites(sessions)
      } catch { /* 邀请列表失败不打断拓扑刷新 */ }
    }

    const formatRemain = (ms: number): string => {
      const sec = Math.max(0, Math.floor(ms / 1000))
      const h = Math.floor(sec / 3600)
      const m = Math.floor((sec % 3600) / 60)
      if (h > 0) return `${h} 小时 ${m} 分`
      return `${Math.max(1, m)} 分钟`
    }

    const renderMeshInvites = (sessions: CFPilotMeshInviteSession[]): void => {
      const list = $('meshInviteSessions')
      const badge = $('meshInviteBadge')
      if (!list) return
      list.textContent = ''
      const now = Date.now()
      // expiresAtMs=0 是永久链接：不能当成「已过期」过滤掉。
      const active = sessions.filter(s => !s.revoked && (s.expiresAtMs === 0 || s.expiresAtMs > now))
      const guestCount = active.reduce((sum, s) => sum + (s.guests?.length || 0), 0)
      if (badge) badge.textContent = `${guestCount} 台加入`
      if (active.length === 0) {
        const empty = document.createElement('div')
        empty.className = 'mesh-invite-empty'
        empty.textContent = '还没有邀请会话。生成链接后，加入的设备会显示在这里。'
        list.append(empty)
        return
      }
      for (const session of active) {
        const row = document.createElement('div')
        row.className = 'mesh-invite-row'
        const main = document.createElement('div')
        main.className = 'g-main'
        const title = document.createElement('span')
        title.className = 'g-name'
        title.textContent = session.expiresAtMs === 0
          ? '邀请 · 永久有效'
          : `邀请 · 剩余 ${formatRemain(session.expiresAtMs - now)}`
        const meta = document.createElement('span')
        meta.className = 'g-meta'
        const guests = session.guests || []
        meta.textContent = guests.length > 0 ? `${guests.length} 台设备加入` : '等待设备加入'
        main.append(title, meta)
        const actions = document.createElement('div')
        actions.className = 'g-actions'
        const revoke = document.createElement('button')
        revoke.className = 'btn btn-ghost'
        revoke.textContent = '移除记录'
        revoke.title = '只移除本机记录；已经发出的链接不会因此失效'
        revoke.addEventListener('click', async () => {
          const warning = session.expiresAtMs === 0
            ? '移除这条永久邀请记录？已经拿到链接的设备仍可随时加入；要真正阻止，必须更换网络密钥并重建网络。'
            : '移除这条邀请记录？已经拿到链接的设备仍可在到期前加入；要立即阻止，请更换网络密钥并重建网络。'
          if (!window.confirm(warning)) return
          try {
            await window.cfpilot.meshInviteRevoke(session.id)
            log('邀请记录已移除。', 'ok')
            await refreshMeshInvites()
          } catch (err) {
            log('移除邀请记录失败：' + (err instanceof Error ? err.message : String(err)), 'err')
          }
        })
        actions.append(revoke)
        row.append(main, actions)
        list.append(row)

        for (const guest of guests) {
          const guestRow = document.createElement('div')
          guestRow.className = 'mesh-invite-row'
          const guestMain = document.createElement('div')
          guestMain.className = 'g-main'
          const guestName = document.createElement('span')
          guestName.className = 'g-name'
          guestName.textContent = readableName(guest.name, shortId(guest.nodeId))
          const guestMeta = document.createElement('span')
          guestMeta.className = 'g-meta'
          guestMeta.textContent = `${guest.virtualIp || '—'} · ${guest.blocked ? '已断开' : guest.online ? '在线' : '离线'}`
          guestMain.append(guestName, guestMeta)
          const guestActions = document.createElement('div')
          guestActions.className = 'g-actions'
          if (guest.blocked) {
            const unblock = document.createElement('button')
            unblock.className = 'btn btn-ghost'
            unblock.textContent = '恢复'
            unblock.addEventListener('click', () => void restoreMeshPeer(guest.nodeId, guest.name || ''))
            guestActions.append(unblock)
          } else {
            const disconnect = document.createElement('button')
            disconnect.className = 'btn btn-ghost'
            disconnect.textContent = '断开'
            disconnect.disabled = !guest.online
            disconnect.addEventListener('click', () => void disconnectMeshPeer(guest.nodeId, guest.name || ''))
            guestActions.append(disconnect)
          }
          guestRow.append(guestMain, guestActions)
          list.append(guestRow)
        }
      }
    }

    let meshInfoRevealSecret = false

    const activeMeshConfig = (): Record<string, unknown> => (meshActiveProfile && meshProfiles[meshActiveProfile]) ? meshProfiles[meshActiveProfile] : {}

    const meshInfoRelayText = (cfg: Record<string, unknown>): string => {
      const parts: string[] = []
      const domain = String(cfg.relayDomain ?? cfg.RelayDomain ?? '').trim()
      if (domain) {
        const room = String(cfg.relayRoom ?? cfg.RelayRoom ?? '').trim()
        parts.push('CF 盲中继：' + domain + (room ? '（房间 ' + room + '）' : ''))
      }
      const servers = Array.isArray(cfg.relayServers) ? cfg.relayServers as Array<Record<string, unknown>> : []
      servers.forEach((server, index) => {
        const addr = String(server.addr ?? server.Addr ?? '').trim()
        if (!addr) return
        const blind = server.blind === true || server.Blind === true
        parts.push('服务器中继' + (servers.length > 1 ? String(index + 1) : '') + '：' + addr + '（' + (blind ? '盲中继' : '令牌中继') + '）')
      })
      return parts.length > 0 ? parts.join('；') : '未配置（仅直连）'
    }

    const meshInfoManualText = (cfg: Record<string, unknown>, showSecret: boolean): string => {
      const status = lastMeshStatus
      const running = Boolean(status?.running || meshRunning)
      const network = String(status?.network || cfg.networkName || meshActiveProfile || '').trim() || '—'
      const psk = String(cfg.psk || '').trim()
      const vip = String((running ? status?.virtualIp : '') || cfg.virtualIp || '').trim() || '—'
      const nodeId = String(status?.nodeId || cfg.nodeId || ($('meshNodeId')?.value || '') || '').trim() || '—'
      const listen = String((running ? status?.listen : '') || cfg.listen || '').trim() || '—'
      const tunnelPub = localStorage.getItem('cfpilot-mesh-tunnel-pub') || ''
      const lines = [
        '# CFPilot 当前网络参数（只读）',
        '网络名称: ' + network,
        '网络密钥: ' + (psk ? (showSecret ? psk : '（已隐藏，点「显示密钥」查看）') : '—'),
        '本机虚拟 IP: ' + vip,
        '本机节点 ID: ' + nodeId,
        '本机隧道公钥: ' + (tunnelPub || '—'),
        'UDP 监听: ' + listen,
      ]
      const domain = String(cfg.relayDomain ?? cfg.RelayDomain ?? '').trim()
      if (domain) {
        lines.push('CF 盲中继域名: ' + domain)
        const room = String(cfg.relayRoom || '').trim()
        if (room) lines.push('CF 盲中继房间: ' + room)
        const connectIp = String(cfg.relayConnectIp || '').trim()
        if (connectIp) lines.push('WSS 入口 IP: ' + connectIp)
      }
      const servers = Array.isArray(cfg.relayServers) ? cfg.relayServers as Array<Record<string, unknown>> : []
      servers.forEach((server, index) => {
        const id = String(server.nodeId ?? server.NodeID ?? '').trim()
        const addr = String(server.addr ?? server.Addr ?? '').trim()
        if (!id && !addr) return
        const blind = server.blind === true || server.Blind === true
        const token = String(server.token ?? server.Token ?? '').trim()
        lines.push('服务器中继' + (servers.length > 1 ? String(index + 1) : '') + ': ' + (id || '—') + ' @ ' + (addr || '—') + '（' + (blind ? '零知识盲中继' : '令牌中继') + '）')
        if (!blind) lines.push('中继准入令牌: ' + (token ? (showSecret ? token : '（已隐藏）') : '—（未填写）'))
      })
      if (servers.length === 0 && !domain) lines.push('中继: 未配置（仅直连）')
      lines.push(
        '',
        '# 其他设备无需手抄以上参数：在「邀请设备」生成链接，对方粘贴即可加入。',
        '# 若必须手动填写：网络名称、网络密钥、中继参数照抄；',
        '# 虚拟 IP 改成同一 /24 内未占用的地址；节点 ID 与隧道公钥由对方本机自动生成，不要复制本机的。',
      )
      return lines.join('\n')
    }

    const renderMeshInfo = (): void => {
      const cfg = activeMeshConfig()
      const status = lastMeshStatus
      const running = Boolean(status?.running || meshRunning) && !meshTransition()
      put('meshInfoStatus', running ? '运行中' : '未运行')
      put('meshInfoNetwork', String(status?.network || cfg.networkName || meshActiveProfile || '—'))
      put('meshInfoVip', String((running ? status?.virtualIp : '') || cfg.virtualIp || '—'))
      put('meshInfoNode', String(status?.nodeId || cfg.nodeId || ($('meshNodeId')?.value || '') || '—'))
      put('meshInfoListen', String((running ? status?.listen : '') || cfg.listen || '—'))
      put('meshInfoRelay', meshInfoRelayText(cfg))
      const warn = $('meshInfoRelayWarn')
      if (warn) warn.hidden = meshHasRelay(cfg)
      const invite = $('btnMeshInfoInvite') as HTMLButtonElement | null
      if (invite) invite.disabled = !running
      const manual = document.getElementById('meshInfoManual') as HTMLTextAreaElement | null
      if (manual) manual.value = meshInfoManualText(cfg, meshInfoRevealSecret)
      const reveal = $('btnMeshInfoReveal')
      if (reveal) reveal.textContent = meshInfoRevealSecret ? '隐藏密钥' : '显示密钥'
    }

    const openMeshInfo = async (): Promise<void> => {
      if (!meshActiveProfile && !meshRunning) {
        log('还没有当前网络，请先创建或加入网络。', 'warn')
        return
      }
      meshInfoRevealSecret = false
      renderMeshInfo()
      const modal = $('meshInfoModal')
      if (modal) modal.hidden = false
      // 隧道公钥只在首次身份加载时写入 localStorage；如果还没有，补一次。
      if (!localStorage.getItem('cfpilot-mesh-tunnel-pub')) {
        try {
          const resp = await fetch('/api/mesh/identity')
          const identity = await resp.json().catch(() => ({}))
          if (resp.ok && identity.tunnelPub) localStorage.setItem('cfpilot-mesh-tunnel-pub', identity.tunnelPub)
          if (resp.ok && identity.nodeId) localStorage.setItem('cfpilot-mesh-node-id', identity.nodeId)
        } catch { /* 只读信息缺公钥不影响查看 */ }
        renderMeshInfo()
      }
    }

    const closeMeshInfo = (): void => {
      const modal = $('meshInfoModal')
      if (modal) modal.hidden = true
      meshInfoRevealSecret = false
    }

    $('btnMeshInfo')?.addEventListener('click', () => void openMeshInfo())
    $('btnMeshInfoClose')?.addEventListener('click', closeMeshInfo)
    $('meshInfoModal')?.addEventListener('click', (event) => {
      if (event.target === event.currentTarget) closeMeshInfo()
    })
    $('btnMeshInfoReveal')?.addEventListener('click', () => {
      meshInfoRevealSecret = !meshInfoRevealSecret
      const manual = document.getElementById('meshInfoManual') as HTMLTextAreaElement | null
      if (manual) manual.value = meshInfoManualText(activeMeshConfig(), meshInfoRevealSecret)
      const reveal = $('btnMeshInfoReveal')
      if (reveal) reveal.textContent = meshInfoRevealSecret ? '隐藏密钥' : '显示密钥'
    })
    $('btnMeshInfoCopy')?.addEventListener('click', () => {
      if (!meshInfoRevealSecret && !window.confirm('手动配置包含网络密钥与中继令牌。复制到剪贴板？')) return
      copy(meshInfoManualText(activeMeshConfig(), true))
    })
    $('btnMeshInfoConfigureRelay')?.addEventListener('click', () => {
      closeMeshInfo()
      openMeshAdvanced()
    })
    $('btnMeshInfoInvite')?.addEventListener('click', () => {
      closeMeshInfo()
      if (!meshRunning) {
        log('请先启动组网，再生成邀请链接。', 'warn')
        return
      }
      $('btnMeshMakeInvite')?.click()
      $('meshInviteCard')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    })
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !($('meshInfoModal')?.hidden ?? true)) closeMeshInfo()
    })

    const disconnectMeshPeer = async (nodeId: string, name: string): Promise<void> => {
      if (!window.confirm(`断开与“${readableName(name, shortId(nodeId))}”的连接？仅本机生效，可随时恢复。`)) return
      try {
        await window.cfpilot.meshPeerDisconnect(nodeId)
        log('已在本机断开该设备。', 'ok')
        await Promise.all([refreshMeshStatus(), refreshMeshInvites()])
      } catch (err) {
        log('断开失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    }

    const restoreMeshPeer = async (nodeId: string, name: string): Promise<void> => {
      try {
        await window.cfpilot.meshPeerUnblock(nodeId)
        log(`已恢复与“${readableName(name, shortId(nodeId))}”的连接。`, 'ok')
        await Promise.all([refreshMeshStatus(), refreshMeshInvites()])
      } catch (err) {
        log('恢复失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    }

    $('btnMeshProfileCreate')?.addEventListener('click', () => {
      if (meshTransition()) return
      if (meshRunning) {
        log('请先停止组网，再新建或加入其它网络。', 'warn')
        return
      }
      if (meshShowSetup && Object.keys(meshProfiles).length > 0) {
        meshShowSetup = false
        meshActiveProfile = meshSetupReturn && meshProfiles[meshSetupReturn] ? meshSetupReturn : (Object.keys(meshProfiles).sort()[0] || '')
        renderMeshProfileSelect()
        if (meshActiveProfile) applyMeshSaved(meshProfiles[meshActiveProfile])
        updateMeshHomeVisibility()
        return
      }
      meshSetupReturn = meshActiveProfile
      meshShowSetup = true
      meshActiveProfile = ''
      clearMeshConfigForm()
      switchMeshSetupTab('create')
      renderMeshProfileSelect()
      updateMeshHomeVisibility()
    })

    $('btnMeshProfileEdit')?.addEventListener('click', () => {
      if (meshTransition()) return
      const name = meshActiveProfile || $sel('meshProfileSelect')?.value || ''
      const saved = meshProfiles[name]
      if (!name || !saved) { log('请先选择一个网络。', 'warn'); return }
      applyMeshSaved(saved)
      meshActiveProfile = name
      renderMeshProfileSelect()
      showMeshConfig('edit', name)
    })

    $('btnMeshProfileDelete')?.addEventListener('click', async () => {
      if (meshTransition()) return
      if (meshRunning) { log('请先停止组网，再删除网络。', 'warn'); return }
      const name = meshActiveProfile || $sel('meshProfileSelect')?.value || ''
      if (!name) { log('请先选择一个网络。', 'warn'); return }
      if (!window.confirm(`删除网络“${name}”？本机保存的配置与邀请记录会被移除。`)) return
      try {
        await window.cfpilot.meshProfileDelete(name)
        delete meshProfiles[name]
        meshActiveProfile = ''
        meshShowSetup = Object.keys(meshProfiles).length === 0
        renderMeshProfileSelect()
        const next = Object.keys(meshProfiles).sort()[0]
        if (next) {
          meshActiveProfile = next
          await window.cfpilot.meshProfileSelect(next)
          applyMeshSaved(meshProfiles[next])
          renderMeshProfileSelect()
        } else {
          clearMeshConfigForm()
        }
        log(`已删除网络“${name}”。`, 'ok')
      } catch (err) {
        log('删除失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })

    $('meshProfileSelect')?.addEventListener('change', async () => {
      if (meshTransition()) return
      if (meshRunning) { renderMeshProfileSelect(); return }
      const name = $sel('meshProfileSelect')?.value || ''
      meshActiveProfile = name
      meshShowSetup = false
      if (name && meshProfiles[name]) applyMeshSaved(meshProfiles[name])
      renderMeshProfileSelect()
      if (!name || !(await meshVariantReady)) return
      try { await window.cfpilot.meshProfileSelect(name) } catch { /* 服务未就绪时保留本机选择 */ }
    })

    $('btnMeshCopyInvite')?.addEventListener('click', () => {
      const out = document.getElementById('meshInviteOut') as HTMLTextAreaElement | null
      const value = (out?.value || '').trim()
      if (!value) { log('还没有可复制的邀请链接。', 'warn'); return }
      copy(value)
      log('邀请链接已复制。', 'ok')
    })

    renderMeshProfileSelect()
    void refreshMeshProfiles()

    void refreshRelayIpPick()

    // ---- 服务器中继（UDP）部署闭环 ----
    // 面板生成服务器端安装命令（令牌先在这里生成，服务器 --init 原样复用），
    // 再把服务器 --init 的输出整段粘回来，自动回填 NodeId / 地址 / 令牌。
    // 这样「面板里的三项」与「服务器上的实际配置」不可能对不上。
    $('btnMeshRelayDeployCmd')?.addEventListener('click', () => {
      const mode = ($sel('meshRelayServerMode')?.value || 'token') === 'blind' ? 'blind' : 'token'
      const addr = ($('meshRelayServerAddr')?.value || '').trim()
      try {
        let token = ($('meshRelayServerToken')?.value || '').trim()
        if (mode === 'token' && token.length < 8) {
          token = randomRelayToken()
          const el = $('meshRelayServerToken')
          if (el) el.value = token
        }
        const script = buildRelayDeployScript({ mode, addr, token })
        const out = document.getElementById('meshRelayDeployOut') as HTMLTextAreaElement | null
        if (out) {
          out.value = script
          out.hidden = false
        }
        log('已生成服务器部署命令：粘到服务器 root shell 执行，再把输出里的 NodeId 粘回「粘贴部署输出回填」', 'ok')
      } catch (err) {
        log('生成部署命令失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
      }
    })

    $('btnMeshRelayFillFromInit')?.addEventListener('click', () => {
      const src = (document.getElementById('meshRelayInitOut') as HTMLTextAreaElement | null)?.value || ''
      const parsed = parseRelayInitOutput(src)
      if (!parsed.nodeId && !parsed.addr && parsed.token === undefined) {
        log('没解析到 MOBIHOP_RELAY_NODE_ID=… 行：请把服务器上 --init 的输出整段粘过来', 'warn')
        return
      }
      if (parsed.nodeId) { const el = $('meshRelayServerId'); if (el) el.value = parsed.nodeId }
      if (parsed.addr) { const el = $('meshRelayServerAddr'); if (el) el.value = parsed.addr }
      if (parsed.token !== undefined) { const el = $('meshRelayServerToken'); if (el) el.value = parsed.token }
      log(
        '已回填中继配置：' +
          (parsed.nodeId ? ' 节点 ID ' + parsed.nodeId : '') +
          (parsed.addr ? ' 地址 ' + parsed.addr : '') +
          (parsed.token !== undefined ? ' 令牌' : '') +
          '（保存后重新启动组网生效）',
        'ok'
      )
    })

    $sel('meshRelayServerMode')?.addEventListener('change', () => {
      const blind = ($sel('meshRelayServerMode')?.value || 'token') === 'blind'
      // 盲中继不带令牌：禁用而不是清空，切回令牌模式时用户填过的值还在。
      const el = $('meshRelayServerToken')
      if (el) el.disabled = blind
    })
  }

  function collectMeshConfig(): Record<string, unknown> {
    return {
      nodeId: ($('meshNodeId')?.value || '').trim(),
      tunnelPrivate: localStorage.getItem('cfpilot-mesh-tunnel-priv') || '',
      identitySeed: localStorage.getItem('cfpilot-mesh-identity-seed') || '',
      // ⚠️ 键必须是 networkName（Go 字段 NetworkName，JSON 解码按字段名忽略大小写匹配）。
      // 早前写成 network，解码后 NetworkName 为空 —— 网络名被静默忽略，
      // 不同网络只要 PSK 相同就会互相发现（失去按网络名隔离的意义）。
      networkName: ($('meshNetwork')?.value || '').trim(),
      psk: ($('meshPsk')?.value || '').trim(),
      virtualIp: ($('meshVirtualIp')?.value || '').trim(),
      listen: ($('meshListen')?.value || '').trim(),
      tunName: ($('meshTunName')?.value || '').trim(),
      relayDomain: ($('meshRelayDomain')?.value || '').trim(),
      relayRoom: ($('meshRelayRoom')?.value || '').trim(),
      relayConnectIp: ($('meshRelayConnectIp')?.value || '').trim(),
      enableDegrade: ($('meshEnableDegrade') as HTMLInputElement | null)?.checked !== false,
      disablePunch: ($('meshEnablePunch') as HTMLInputElement | null)?.checked === false,
      // 路由器端口映射：默认关闭（会向网关发请求），只在用户显式打开时启用。
      enablePortMap: ($('meshEnablePortMap') as HTMLInputElement | null)?.checked === true,
      // 云监测台上报：*monitor* 键与输入框 id 对应（本地保存后能按命名约定恢复）；
      // *monitoring* 是交给 Go mesh.Config 的字段名（默认关闭，留空即不上报）。
      monitorEndpoint: ($('meshMonitorEndpoint')?.value || '').trim(),
      monitorToken: ($('meshMonitorToken')?.value || '').trim(),
      monitorInterval: ($('meshMonitorInterval')?.value || '').trim(),
      monitorAlias: ($('meshMonitorAlias')?.value || '').trim(),
      monitoringEndpoint: ($('meshMonitorEndpoint')?.value || '').trim(),
      monitoringToken: ($('meshMonitorToken')?.value || '').trim(),
      monitoringIntervalMs: Math.max(5, Number($('meshMonitorInterval')?.value || 30)) * 1000,
      monitoringAlias: ($('meshMonitorAlias')?.value || '').trim(),
      // 服务器中继（兜底）：三项齐全才启用；Go 字段 RelayServers。
      relayServerId: ($('meshRelayServerId')?.value || '').trim(),
      relayServerAddr: ($('meshRelayServerAddr')?.value || '').trim(),
      relayServerToken: ($('meshRelayServerToken')?.value || '').trim(),
      relayServerMode: ($sel('meshRelayServerMode')?.value || 'token'),
      relayServers: (() => {
        const id = ($('meshRelayServerId')?.value || '').trim()
        const addr = ($('meshRelayServerAddr')?.value || '').trim()
        const token = ($('meshRelayServerToken')?.value || '').trim()
        const blind = ($sel('meshRelayServerMode')?.value || 'token') === 'blind'
        // 盲中继只需 ID + 地址（令牌留空）：Go 侧 RelayServerConfig.Blind 会让注册改带 room_tag。
        if (blind) return id && addr ? [{ nodeId: id, addr, blind: true }] : []
        return id && addr && token ? [{ nodeId: id, addr, token }] : []
      })(),
      peers: meshPeers.map((peer) => ({ ...peer })),
    }
  }

  function renderMeshPeers(): void {
    const el = document.getElementById('peerList')
    if (!el) return
    if (meshPeers.length === 0) { el.textContent = '暂无对端'; return }
    el.innerHTML = meshPeers.map((p, i) =>
      `<div style="padding:var(--space-1) 0;border-bottom:1px solid var(--border)">` +
      `<code>${escapeHtml(p.nodeId)}</code> ${escapeHtml(p.name || '')} ${escapeHtml(p.addr)} ${escapeHtml(p.virtualIp)} ` +
      `<a href="#" data-peer-del="${i}" style="color:var(--err)">删除</a></div>`
    ).join('')
    el.querySelectorAll('[data-peer-del]').forEach((a) => {
      a.addEventListener('click', (ev) => {
        ev.preventDefault()
        const idx = Number((a as HTMLElement).dataset.peerDel)
        meshPeers.splice(idx, 1)
        renderMeshPeers()
      })
    })
  }

  function bindScanSubtabs(): void {
    const nav = document.getElementById('scanTabs')
    if (!nav) return
    nav.addEventListener('click', (ev) => {
      const btn = (ev.target as HTMLElement | null)?.closest(
        'button[data-scan-tab]'
      ) as HTMLButtonElement | null
      if (!btn) return
      const raw = btn.dataset.scanTab
      const next: 'entry' | 'relay' | 'residential' | 'mesh' | 'task' =
        raw === 'relay'
          ? 'relay'
          : raw === 'residential'
            ? 'residential'
          : raw === 'mesh'
            ? 'mesh'
            : raw === 'task'
              ? 'task'
              : 'entry'
      if (next === scanTab) return
      scanTab = next
      for (const b of nav.querySelectorAll('button[data-scan-tab]')) {
        b.classList.toggle('active', (b as HTMLElement).dataset.scanTab === next)
      }
      const entryPanel = document.getElementById('scanPanelEntry')
      const relayPanel = document.getElementById('scanPanelRelay')
      const residentialPanel = document.getElementById('scanPanelResidential')
      const meshPanel = document.getElementById('scanPanelMesh')
      const taskPanel = document.getElementById('scanPanelTask')
      if (entryPanel) entryPanel.hidden = next !== 'entry'
      if (relayPanel) relayPanel.hidden = next !== 'relay'
      if (residentialPanel) residentialPanel.hidden = next !== 'residential'
      if (meshPanel) meshPanel.hidden = next !== 'mesh'
      if (taskPanel) taskPanel.hidden = next !== 'task'

      // 「① 数据面与候选来源」在**定时任务页签**下隐藏：
      // 定时任务自己会从账号的部署清单取数据面域名与 WS 路径，
      // 让用户在这里填一遍只会误导（填了也不生效）。
      const sourceCard = document.getElementById('sourceCard')
      if (sourceCard) sourceCard.hidden = next === 'task' || next === 'mesh' || next === 'residential'

      // 入口方向的两张产物卡（结果 / 自适应对照）在反代页签下**收起**：
      // 它们只跟入口优选有关，留在反代页里既占地方又容易看错。
      // 反代的结果卡本身在 scanPanelRelay 内部，随面板一起切换。
      const entryResult = document.getElementById('entryResultCard')
      const adaptiveCard = document.getElementById('adaptiveCard')
      if (entryResult) entryResult.hidden = next !== 'entry'
      if (adaptiveCard) adaptiveCard.hidden = next !== 'entry'

      // 切回入口优选 / 反代优选子页签时，显式重新同步进度条显示
      if (next === 'entry') syncScanProgressUI()
      if (next === 'relay') syncRelayProgressUI()

      // 定时任务页首次进入时拉一次清单与 IP 池。
      if (next === 'task') void loadScheduledTasks()
    })
  }

  /** 候选来源选择：三个来源可同时勾选，勾中的合并去重后一起测。 */
  interface SourcePick {
    /** 网段采样（按权重在 CF 网段取址） */
    sample: boolean
    /** 已勾选的数据源清单 ID（顺序即用户勾选顺序） */
    list: string[]
    /** 自定义列表（手填 / 导入 / 从链接导入） */
    custom: boolean
  }

  function readSourcePick(): SourcePick {
    const pressed = (id: string): boolean =>
      document.getElementById(id)?.getAttribute('aria-pressed') === 'true'
    return { sample: pressed('chipSample'), list: sourceListIds, custom: pressed('chipCustom') }
  }

  /** 展开 / 收起「自定义列表的地址」输入区（结构不变，只切换显隐）。 */
  function setCustomExpanded(open: boolean): void {
    const box = document.getElementById('customSourceBox')
    const toggle = document.getElementById('customSourceToggle')
    if (box) box.hidden = !open
    if (toggle) toggle.setAttribute('aria-expanded', String(open))
  }

  /** 胶囊上的计数与底部明细：让「勾了什么、会产生多少候选」一眼可见。 */
  function renderSourceChipState(): void {
    const count = document.getElementById('chipSourceListCount')
    if (count) count.textContent = sourceListIds.length > 0 ? '×' + sourceListIds.length : ''
    const customCount = document.getElementById('chipCustomCount')
    if (customCount) customCount.textContent = customCandidateCount > 0 ? String(customCandidateCount) : ''
  }

  /**
   * 候选来源明细行：勾了哪些来源、各自的规模。
   *
   * 只陈述事实（个数与名称），不评价哪种更好 —— 好坏由结果表的实测数字说明。
   */
  async function refreshSourceChipsDetail(): Promise<void> {
    const el = document.getElementById('sourceChipsDetail')
    if (!el) return
    const pick = readSourcePick()
    const parts: string[] = []
    if (pick.sample) {
      const sample = (document.getElementById('optSample') as HTMLInputElement | null)?.value || ''
      parts.push('<span>网段采样 <b>' + escapeHtml(sample) + '</b> 个</span>')
    }
    if (pick.list.length > 0) {
      // 勾选后立刻预取个数：开始优选之前就能看到规模，不用等结果出来才发现清单很大。
      const known = pick.list.filter((id) => typeof sourceListCounts[id] === 'number')
      const total = known.reduce((sum, id) => sum + (sourceListCounts[id] || 0), 0)
      const suffix =
        known.length === pick.list.length
          ? ' · ' + total + ' 个'
          : known.length > 0
            ? ' · 已取回 ' + total + ' 个'
            : '（数量待取回）'
      parts.push('<span>清单 <b>' + escapeHtml(sourceListNames.join('、')) + '</b>' + suffix + '</span>')
    }
    if (pick.custom) {
      parts.push('<span>自定义 <b>' + customCandidateCount + '</b> 个</span>')
    }
    if (parts.length === 0) {
      el.innerHTML = '<span>至少勾选一种来源，否则没有候选可测</span>'
      return
    }
    el.innerHTML = parts.join('')
  }

  /**
   * 预取清单规模：勾选清单后立刻取回并计数。
   *
   * 只取个数，原文不回传界面；真正参与优选的地址仍由后端在开始优选时重新拉取。
   * 来源较多或网络慢时这步可能花几秒，期间明细行显示「数量待取回」。
   */
  async function previewSourceLists(): Promise<void> {
    const ids = sourceListIds.slice()
    const seq = ++sourcePreviewSeq
    if (ids.length === 0) {
      sourceListCounts = {}
      void refreshSourceChipsDetail()
      return
    }
    log('正在取回 ' + ids.length + ' 份清单并计数…', 'info')
    try {
      const res = await window.cfpilot.previewSources(ids)
      if (seq !== sourcePreviewSeq) return
      const rows = Array.isArray(res.sources) ? res.sources : []
      const counts: Record<string, number> = {}
      const names: string[] = []
      for (const row of rows) {
        if (row.name) names.push(row.name)
        if (row.error) {
          log('清单「' + row.name + '」取回失败：' + row.error, 'warn')
        } else {
          counts[row.id] = row.count
          log('清单「' + row.name + '」：' + row.count + ' 个地址', 'info')
        }
      }
      sourceListCounts = counts
      if (names.length === sourceListIds.length) sourceListNames = names
      if (res.ok) {
        log(
          '清单 ' + ids.length + ' 份，共 ' + (res.total ?? 0) + ' 个地址（去重后 ' + (res.unique ?? 0) + ' 个）',
          'ok'
        )
        log('开始优选时会重新拉取清单，以当时的内容为准', 'info')
      } else {
        log('清单没有取到地址：' + (res.error || '来源可能已失效'), 'warn')
      }
      renderSourceChipState()
    } catch (err) {
      if (seq !== sourcePreviewSeq) return
      log('取回清单失败：' + (err instanceof Error ? err.message : String(err)), 'warn')
    }
    void refreshSourceChipsDetail()
  }

  /** 读当前候选文本框的内容 */
  function candidateText(): string {
    const el = document.getElementById('optCandidateText') as HTMLTextAreaElement | null
    return el ? el.value : ''
  }

  /**
   * 更新「已识别 N 个」提示。
   *
   * 提交前先看计数，避免「粘了 1000 行结果只认了 3 个」这种静默失败。
   */
  async function refreshCandidateHint(): Promise<void> {
    const hint = document.getElementById('candidateHint')
    if (!hint) return
    const raw = candidateText().trim()
    if (!raw) {
      hint.textContent = '粘贴或导入后这里会显示识别结果。'
      customCandidateCount = 0
      renderSourceChipState()
      void refreshSourceChipsDetail()
      return
    }
    try {
      // 通用解析器同时接受 IP 与域名；反代链路那个只数 IPv4 的接口不再用于预览
      const res = await window.cfpilot.parseScanCandidates(raw)
      customCandidateCount = res.count
      renderSourceChipState()
      void refreshSourceChipsDetail()
      if (res.over) {
        hint.textContent =
          '已识别 ' + res.count + ' 个候选（IP 或域名），超过上限 ' + (res.limit || 0) + ' 个 —— 请分批'
      } else {
        hint.textContent = '已识别 ' + res.count + ' 个候选（IP 或域名）'
      }
    } catch (err) {
      hint.textContent = '识别失败：' + (err instanceof Error ? err.message : String(err))
    }
  }

  function bindCandidateSource(): void {
    const box = document.getElementById('customSourceBox')
    const toggle = document.getElementById('customSourceToggle') as HTMLButtonElement | null
    const text = document.getElementById('optCandidateText') as HTMLTextAreaElement | null

    const syncBox = (): void => {
      const pick = readSourcePick()
      // 采样预算类参数只在真的追加了网段采样时被消费：后端在
      // 「没给候选」或「要求合并采样」时才调用 sampleCandidates。
      // 置灰比让用户填了却没反应更诚实；用 .disabled 属性，勾回来可恢复。
      ;['optSample', 'optFamily'].forEach((id) => {
        const el = document.getElementById(id) as HTMLInputElement | HTMLSelectElement | null
        if (!el) return
        el.disabled = !pick.sample
        el.closest('.field')?.classList.toggle('is-disabled', !pick.sample)
      })
      const hint = document.getElementById('srcModeParamsHint')
      if (hint) hint.hidden = pick.sample
      const expHint = document.getElementById('expModeHint')
      if (expHint) expHint.hidden = pick.sample
      // 勾了自定义列表但输入框还收着：自动展开，不然用户看不到自己勾了什么
      if (pick.custom && box && box.hidden) setCustomExpanded(true)
      void refreshSourceChipsDetail()
    }
    toggle?.addEventListener('click', () => setCustomExpanded(box?.hidden !== false))
    ;['chipSample', 'chipSourceList', 'chipCustom'].forEach((id) => {
      document.getElementById(id)?.addEventListener('click', (ev) => {
        const chip = ev.currentTarget as HTMLElement
        const next = chip.getAttribute('aria-pressed') !== 'true'
        chip.setAttribute('aria-pressed', String(next))
        // 「数据源清单」胶囊点开时进弹窗挑来源；取消勾选时清空已有选择
        if (id === 'chipSourceList') {
          if (next) openSourceListModal()
          else {
            sourceListIds = []
            sourceListNames = []
            sourceListCounts = {}
            // 作废在途的预取结果，免得取消勾选后又被写回来
            sourcePreviewSeq++
          }
        }
        renderSourceChipState()
        syncBox()
      })
    })
    // 上次这组清单确实跑得更快时恢复当时的勾选；没有记录就保持默认（只有网段采样）
    const stored = loadStoredSourcePick()
    if (stored && stored.list.length > 0) {
      sourceListIds = stored.list
      sourceListNames = stored.listNames
      document.getElementById('chipSourceList')?.setAttribute('aria-pressed', 'true')
      document.getElementById('chipSample')?.setAttribute('aria-pressed', String(stored.sample))
      document.getElementById('chipCustom')?.setAttribute('aria-pressed', String(stored.custom))
      log('沿用上次的候选来源：' + stored.listNames.join('、'), 'ok')
      // 一启动就取回这批清单的数量：用户不必先跑一轮才知道规模。
      void previewSourceLists()
    }
    renderSourceChipState()
    syncBox()

    let timer: ReturnType<typeof setTimeout> | null = null
    text?.addEventListener('input', () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => void refreshCandidateHint(), 350)
    })

    // 本地文件：纯前端读取（FileReader），不经过后端
    const fileInput = document.getElementById('fileImportInput') as HTMLInputElement | null
    document.getElementById('btnImportFile')?.addEventListener('click', () => fileInput?.click())
    fileInput?.addEventListener('change', () => {
      const file = fileInput.files?.[0]
      if (!file) return
      const reader = new FileReader()
      reader.onload = () => {
        if (text) text.value = String(reader.result ?? '')
        void refreshCandidateHint()
        log('已导入文件：' + file.name, 'ok')
      }
      reader.onerror = () => log('读取文件失败', 'err')
      reader.readAsText(file)
      fileInput.value = ''
    })

    // 远程链接：交给**后端**拉取（界面直连会被 CORS 拦掉）
    document.getElementById('btnImportUrl')?.addEventListener('click', () => {
      const url = window.prompt('清单链接（http/https，上限 2MB）')
      if (!url) return
      void (async () => {
        const hint = document.getElementById('candidateHint')
        if (hint) hint.textContent = '正在拉取…'
        try {
          const res = await window.cfpilot.fetchRelayCandidates(url)
          if (!res.ok) {
            if (hint) hint.textContent = '导入失败：' + (res.error || '未知错误')
            return
          }
          if (text) text.value = res.raw || ''
          await refreshCandidateHint()
          log('已从链接导入 ' + (res.count || 0) + ' 个候选（IP 或域名）', 'ok')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (hint) hint.textContent = '导入失败：' + msg
        }
      })()
    })

    // 「加载数据源清单」：从数据源页的链接里多选，合并原文填入候选框。
    // 原来的「加载内置清单」只加载随版本发布、用户改不了的反代清单，
    // 与「候选来源 = 默认」功能重复；现在改成挑数据源，且数据源本身可增删改查。
    const sourceListMask = document.getElementById('sourceListModal')
    const sourceListBody = document.getElementById('sourceListBody')
    const sourceListCount = document.getElementById('sourceListCount')
    const esc = (s: string): string =>
      s.replace(/[&<>"']/g, (c) => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
      })[c] || c)

    const updateSourceListCount = (): void => {
      const picked = sourceListBody
        ? sourceListBody.querySelectorAll<HTMLInputElement>('input[data-src-id]:checked').length
        : 0
      if (sourceListCount) sourceListCount.textContent = '已选 ' + picked + ' 个来源'
    }

    const renderSourceList = (list: Array<{ id: string; name: string }>): void => {
      if (!sourceListBody) return
      if (list.length === 0) {
        sourceListBody.innerHTML = '<p class="country-empty">（还没有数据源，请到「数据源」页添加）</p>'
        updateSourceListCount()
        return
      }
      sourceListBody.innerHTML = list
        .map((s) =>
          '<label data-src-row="' + escapeHtml(s.name) + '" style="display:flex;align-items:center;gap:var(--space-2);padding:var(--space-1) var(--space-1);cursor:pointer">' +
          '<input type="checkbox" data-src-id="' + escapeHtml(s.id) + '" data-src-name="' + escapeHtml(s.name) + '"' +
          (sourceListIds.includes(s.id) ? ' checked' : '') + ' />' +
          '<span>' + escapeHtml(s.name) + '</span></label>'
        )
        .join('')
      sourceListBody.querySelectorAll<HTMLInputElement>('input[data-src-id]').forEach((box) => {
        box.addEventListener('change', updateSourceListCount)
      })
      updateSourceListCount()
    }

    // 弹窗有两种去处：
    //   · 来源胶囊打开的（intoBox=false）→ 选中的来源成为「数据源清单」这路来源，
    //     与网段采样、自定义列表并列合并，不改动输入框内容；
    //   · 「加载数据源清单」按钮打开的（intoBox=true）→ 清单原文填进输入框，
    //     用户可以看到、编辑原文，这是老路径，保留不动。
    let sourceListIntoBox = false

    const closeSourceListModal = (fromCancel = false): void => {
      if (sourceListMask) sourceListMask.hidden = true
      // 胶囊点开后又取消：没有选任何来源时不能停在高亮态，否则勾着却什么都不测
      if (fromCancel && sourceListIds.length === 0) {
        document.getElementById('chipSourceList')?.setAttribute('aria-pressed', 'false')
      }
      renderSourceChipState()
    }

    const openSourceListModal = (intoBox = false): void => {
      sourceListIntoBox = intoBox
      if (sourceListMask) sourceListMask.hidden = false
      const search = document.getElementById('sourceListSearch') as HTMLInputElement | null
      if (search) search.value = ''
      const title = document.getElementById('sourceListModalTitle')
      if (title) title.textContent = intoBox ? '加载数据源清单到输入框' : '选择数据源清单'
      const apply = document.getElementById('btnSourceListApply')
      if (apply) apply.textContent = intoBox ? '加载所选来源' : '加入候选来源'
      if (sourceListBody) sourceListBody.innerHTML = '<p class="country-empty">（正在加载数据源…）</p>'
      void (async () => {
        try {
          const res = await window.cfpilot.sourcesList()
          const list = (res?.config?.sources || []).map((s) => ({ id: s.id, name: s.name || s.id }))
          renderSourceList(list)
        } catch (err) {
          if (sourceListBody) {
            sourceListBody.innerHTML =
              '<p class="country-empty">加载失败：' + escapeHtml(err instanceof Error ? err.message : String(err)) + '</p>'
          }
        }
      })()
    }

    document.getElementById('sourceListSearch')?.addEventListener('input', (ev) => {
      const q = String((ev.target as HTMLInputElement).value || '').trim().toLowerCase()
      sourceListBody?.querySelectorAll<HTMLElement>('[data-src-row]').forEach((row) => {
        row.style.display = (row.getAttribute('data-src-row') || '').toLowerCase().includes(q) ? '' : 'none'
      })
    })
    const setAllSources = (checked: boolean): void => {
      sourceListBody?.querySelectorAll<HTMLInputElement>('input[data-src-id]').forEach((box) => {
        box.checked = checked
      })
      updateSourceListCount()
    }
    document.getElementById('btnSourceListAll')?.addEventListener('click', () => setAllSources(true))
    document.getElementById('btnSourceListNone')?.addEventListener('click', () => setAllSources(false))
    document.getElementById('btnSourceListClose')?.addEventListener('click', () => closeSourceListModal(true))
    document.getElementById('btnSourceListCancel')?.addEventListener('click', () => closeSourceListModal(true))
    sourceListMask?.addEventListener('click', (ev) => {
      if (ev.target === sourceListMask) closeSourceListModal(true)
    })

    document.getElementById('btnSourceListApply')?.addEventListener('click', () => {
      const boxes = sourceListBody
        ? Array.from(sourceListBody.querySelectorAll<HTMLInputElement>('input[data-src-id]:checked'))
        : []
      const ids = boxes.map((box) => box.getAttribute('data-src-id') || '').filter(Boolean)
      const names = boxes.map((box) => box.getAttribute('data-src-name') || box.getAttribute('data-src-id') || '')
      const hint = document.getElementById('candidateHint')
      if (ids.length === 0) {
        if (hint) hint.textContent = '请先勾选至少一个数据源。'
        return
      }

      // 胶囊路径：只记录「用哪几份清单」，候选由后端在优选时拉取并合并，
      // 不进输入框 —— 用户不必为了用清单而先看懂这个输入框。
      if (!sourceListIntoBox) {
        sourceListIds = ids
        sourceListNames = names
        document.getElementById('chipSourceList')?.setAttribute('aria-pressed', 'true')
        renderSourceChipState()
        syncBox()
        closeSourceListModal()
        log('候选来源加入 ' + ids.length + ' 份数据源清单', 'ok')
        void previewSourceLists()
        // 从对比面板点进来的：挑完立刻按当前参数重跑，用户只需点一次
        if (pendingRerunAfterPick) {
          pendingRerunAfterPick = false
          document.getElementById('btnScan')?.click()
        }
        return
      }

      if (hint) hint.textContent = '正在拉取 ' + ids.length + ' 个数据源清单…'
      closeSourceListModal()
      void (async () => {
        try {
          const res = await window.cfpilot.sourcesFetchCandidates(ids)
          if (!res.ok || !res.raw) {
            if (hint) hint.textContent = '加载失败：' + ((res.errors && res.errors[0]) || '没有拿到清单内容')
            return
          }
          if (text) text.value = res.raw
          // 填进输入框的地址算「自定义列表」这路来源，必须勾上才参与优选
          document.getElementById('chipCustom')?.setAttribute('aria-pressed', 'true')
          renderSourceChipState()
          syncBox()
          await refreshCandidateHint()
          log('已从 ' + (res.selected || ids.length) + ' 个数据源加载 ' + res.count + ' 个候选', 'ok')
          if ((res.dropped || 0) > 0) {
            log(
              '清单太长，只加载了前 ' + res.count + ' 行（还有 ' + (res.dropped || 0) + ' 行未加载）—— 请分批加载',
              'warn'
            )
          }
          if (res.truncated) log('一次最多加载 30 个来源，多选项未生效', 'warn')
          if (res.errors && res.errors.length > 0) log('部分来源失败：' + res.errors.join('；'), 'warn')
        } catch (err) {
          if (hint) hint.textContent = '加载失败：' + (err instanceof Error ? err.message : String(err))
        }
      })()
    })

    // 对比面板的「用数据源清单再跑一次」直接打开选择器（不进输入框）
    openSourcePickerForCompare = () => openSourceListModal(false)

    document.getElementById('btnLoadSourceList')?.addEventListener('click', () => openSourceListModal(true))
    document.getElementById('btnSourceListManage')?.addEventListener('click', () => {
      closeSourceListModal()
      switchPage('sources')
    })
  }

  /** 渲染反代体检结果表 */
  function renderRelayResult(payload: CFPilotRelayResult): void {
    const out = document.getElementById('relayOut')
    const pushHint = document.getElementById('relayPushHint')
    const appendBtn = document.getElementById('btnRelayPushAppend') as HTMLButtonElement | null
    const overBtn = document.getElementById('btnRelayPushOverwrite') as HTMLButtonElement | null
    const copyBtn = document.getElementById('btnRelayCopy') as HTMLButtonElement | null

    relayPicked = payload.picked ?? []
    const hasPicked = relayPicked.length > 0
    if (appendBtn) appendBtn.disabled = !hasPicked
    if (overBtn) overBtn.disabled = !hasPicked
    if (copyBtn) copyBtn.disabled = !hasPicked

    if (!payload.ok) {
      if (out) out.textContent = '体检失败：' + (payload.error || '未知错误')
      return
    }
    if (!out) return

    out.textContent = ''
    const all = payload.entries ?? []
    const pickedSet = new Set(relayPicked)
    // 只显示「保留条数」内的结果 —— 回填（增量 / 覆盖）写的就是 picked 这几条，
    // 把一百多条体检明细全摆出来会让用户误以为全部都会被回填。
    const shown = relayPicked.length > 0
      ? relayPicked.map((ip) => all.find((e) => e.ip === ip)).filter((e): e is NonNullable<typeof e> => Boolean(e))
      : []
    const head = document.createElement('p')
    head.className = 'hint'
    head.textContent =
      '体检 ' + all.length + ' 条 · 全通 ' + (payload.alwaysOk ?? 0) +
      ' · 抖动 ' + (payload.flaky ?? 0) +
      ' · 全挂 ' + (payload.neverOk ?? 0) +
      ' → 入选 ' + shown.length + ' 条' +
      (payload.verifyHosts && payload.verifyHosts.length > 0 ? ' · 校验网址 ' + payload.verifyHosts.join(' / ') : '')
    out.appendChild(head)
    const onlyPicked = document.createElement('p')
    onlyPicked.className = 'hint'
    onlyPicked.textContent = hasPicked
      ? '↓ 只列出入选的 ' + shown.length + ' 条（保留条数上限内、按质量排序）—— 增量 / 覆盖回填写入的**只有这几条**。'
      : '没有符合保留条件的结果（需要多轮全通且通过校验网址终检）。'
    out.appendChild(onlyPicked)

    const table = document.createElement('table')
    const thead = document.createElement('thead')
    thead.innerHTML =
      '<tr><th>#</th><th>IP</th><th>成功%</th><th>轮次</th><th>隧道(ms)</th>' +
      '<th>TLS(ms)</th><th>TLSP95</th><th>HTTP(ms)</th><th>校验延迟</th></tr>'
    table.appendChild(thead)
    const tbody = document.createElement('tbody')
    for (const [index, entry] of shown.entries()) {
      const tr = document.createElement('tr')
      const cells = [
        String(index + 1),
        entry.ip,
        String(entry.successPct),
        entry.passed + '/' + entry.rounds,
        String(entry.tunnelMs),
        String(entry.tlsMs),
        String(entry.tlsP95),
        String(entry.httpMs),
      ]
      for (const cell of cells) {
        const td = document.createElement('td')
        td.textContent = cell
        tr.appendChild(td)
      }
      // 校验延迟列：每个校验网址一行（多行文本），一眼对比各候选对不同站点的转发快慢
      const verifyTd = document.createElement('td')
      verifyTd.style.whiteSpace = 'pre-line'
      const details = entry.verifyDetails ?? []
      if (details.length > 0) {
        verifyTd.textContent = details
          .map((d) => d.host + ' ' + (d.ok ? d.ms + 'ms' : '失败(' + d.ms + 'ms)'))
          .join('\n')
      } else {
        verifyTd.textContent = entry.verifyOk === false ? '全部失败' : '—'
      }
      tr.appendChild(verifyTd)
      tbody.appendChild(tr)
    }
    table.appendChild(tbody)
    out.appendChild(table)

    if (pushHint) {
      pushHint.textContent = hasPicked
        ? '可写入 ' + relayPicked.length + ' 条（只含全通且通过校验网址终检的入选项）'
        : '没有符合保留条件的结果，无法写入'
    }
  }

  function bindRelay(): void {
    const uuidInput = document.getElementById('optRelayUuid') as HTMLInputElement | null

    document.getElementById('btnRelayFetchUuid')?.addEventListener('click', () => {
      void (async () => {
        try {
          const res = await window.cfpilot.relayUUID()
          if (!res.ok) {
            log('读取 UUID 失败：' + (res.error || '未知错误'), 'err')
            return
          }
          if (uuidInput && res.uuid) uuidInput.value = res.uuid
          log('已从面板读取 UUID', 'ok')
        } catch (err) {
          log('读取 UUID 失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        }
      })()
    })

    document.getElementById('btnRelayRun')?.addEventListener('click', () => {
      void (async () => {
        const host = $('optHost').value.trim()
        const path = $('optPath').value.trim()
        const uuid = uuidInput ? uuidInput.value.trim() : ''
        if (!host || !path) {
          log('请先填写 Worker 域名与 WS 路径（两个方向共用）', 'warn')
          return
        }
        if (!uuid) {
          log('请填写 UUID，或点「从面板读取」', 'warn')
          return
        }
        // 反代优选走内置 Proxy IP 源，与「候选来源」胶囊无关：
        // 勾了自定义列表又没内容时才算配置错误，否则一律用内置源。
        const raw = candidateText().trim()
        if (readSourcePick().custom && !raw) {
          log('勾选了「自定义列表」但地址为空：请粘贴 / 导入 IP，或取消这个来源改用内置 Proxy IP 源', 'warn')
          return
        }

        relayProgressState.visible = true
        relayProgressState.running = true
        relayProgressState.pct = 0
        relayProgressState.text = '正在启动…'
        syncRelayProgressUI()
        const out = document.getElementById('relayOut')
        if (out) out.textContent = '正在体检，请稍候…'
        try {
          const res = await window.cfpilot.runRelay({
            host,
            wsPath: path,
            uuid,
            rounds: Number($('optRelayRounds').value) || 2,
            top: Number($('optRelayTop').value) || 10,
            timeoutMs: Number($('optRelayTimeout').value) || 12000,
            candidates: readSourcePick().custom ? raw : '',
            // 校验网址：留空 = 用内置清单；填了会先由后端剔除非 CF 网段网址
            verifyHosts: ((document.getElementById('optRelayVerifyHosts') as HTMLTextAreaElement | null)?.value || '')
              .split(/\r?\n|,/)
              .map((v) => v.trim())
              .filter(Boolean),
          })
          if (!res.ok) {
            log('启动失败：' + (res.error || '未知错误'), 'err')
            if (out) out.textContent = '启动失败：' + (res.error || '')
            return
          }
          log('反代体检已启动：' + (res.count || 0) + ' 个候选', 'ok')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          log('启动失败：' + msg, 'err')
          if (out) out.textContent = '启动失败：' + msg
        }
      })()
    })

    document.getElementById('btnRelayCancel')?.addEventListener('click', () => {
      void (async () => {
        try {
          await window.cfpilot.cancelRelay()
          log('已请求取消', 'warn')
        } catch {
          /* 没有进行中的任务 */
        }
      })()
    })

    const pushTo = (mode: 'incremental' | 'overwrite'): void => {
      void (async () => {
        if (relayPicked.length === 0) {
          log('没有可写入的 IP', 'warn')
          return
        }
        const hint = document.getElementById('relayPushHint')
        try {
          const res = await window.cfpilot.pushRelayResults(relayPicked, mode)
          if (!res.ok) {
            if (hint) hint.textContent = '写入失败：' + (res.error || '未知错误')
            return
          }
          if (hint) {
            hint.textContent =
              '✅ 已写入 ' + (res.written ?? relayPicked.length) + ' 条，池内共 ' + (res.total ?? '?') + ' 条'
          }
          log('已写入面板反代入口池（' + (mode === 'incremental' ? '增量' : '覆盖') + '）', 'ok')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (hint) hint.textContent = '写入失败：' + msg
        }
      })()
    }
    document
      .getElementById('btnRelayPushAppend')
      ?.addEventListener('click', () => pushTo('incremental'))
    document
      .getElementById('btnRelayPushOverwrite')
      ?.addEventListener('click', () => pushTo('overwrite'))
    document.getElementById('btnRelayCopy')?.addEventListener('click', () => {
      if (relayPicked.length === 0) return
      copy(relayPicked.join('\n'))
    })

    window.cfpilot.onRelayProgress?.((p) => {
      const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0
      relayProgressState.visible = true
      relayProgressState.running = true
      relayProgressState.pct = pct
      relayProgressState.text = '进度 ' + p.done + '/' + p.total + ' · ' + p.ip + (p.ok ? ' ✓' : ' ✗')
      syncRelayProgressUI()
    })
    window.cfpilot.onRelayResult?.((payload) => {
      renderRelayResult(payload)
      relayProgressState.visible = true
      relayProgressState.running = false
      relayProgressState.pct = payload.ok ? 100 : 0
      relayProgressState.text = payload.ok ? '已完成' : '未完成'
      syncRelayProgressUI()
    })
  }

  /** 渲染家宽体检结果表并设定回填清单（只含通过项，前 20 条）。 */
  function renderResidentialResult(
    entries: Array<{
      entry: string
      kind?: string
      ok: boolean
      exitIp?: string
      asnType?: string
      asnOrg?: string
      country?: string
      latencyMs?: number
      speedMBps?: number
      error?: string
    }>,
    skipped: number
  ): void {
    const out = document.getElementById('residentialOut')
    const pushHint = document.getElementById('residentialPushHint')
    const appendBtn = document.getElementById('btnResidentialPushAppend') as HTMLButtonElement | null
    const overBtn = document.getElementById('btnResidentialPushOverwrite') as HTMLButtonElement | null
    const copyBtn = document.getElementById('btnResidentialCopy') as HTMLButtonElement | null

    const passed = entries
      .filter((e) => e.ok)
      .sort((a, b) => (b.speedMBps ?? 0) - (a.speedMBps ?? 0))
    residentialPicked = passed.slice(0, 20).map((e) => e.entry)
    const hasPicked = residentialPicked.length > 0
    if (appendBtn) appendBtn.disabled = !hasPicked
    if (overBtn) overBtn.disabled = !hasPicked
    if (copyBtn) copyBtn.disabled = !hasPicked
    if (!out) return

    out.textContent = ''
    const head = document.createElement('p')
    head.className = 'hint'
    head.textContent =
      '体检 ' + entries.length + ' 条 · 通过 ' + passed.length +
      (skipped > 0 ? ' · 未识别跳过 ' + skipped + ' 条' : '') +
      ' → 入选 ' + residentialPicked.length + ' 条（按速度取前 20，链式代理上限）'
    out.appendChild(head)

    if (entries.length === 0) {
      const empty = document.createElement('p')
      empty.className = 'hint'
      empty.textContent = '没有可识别的代理端点（每行一条，host:port 或带 socks5:// / http:// 前缀）。'
      out.appendChild(empty)
    } else {
      const table = document.createElement('table')
      const thead = document.createElement('thead')
      thead.innerHTML =
        '<tr><th>#</th><th>端点</th><th>出口 IP</th><th>ASN 类型</th><th>归属</th><th>国家</th><th>延迟(ms)</th><th>MB/s</th><th>结论</th></tr>'
      table.appendChild(thead)
      const tbody = document.createElement('tbody')
      for (const [index, entry] of entries.entries()) {
        const tr = document.createElement('tr')
        const cells = [
          String(index + 1),
          entry.entry,
          entry.exitIp || '—',
          entry.asnType || '—',
          entry.asnOrg || '—',
          entry.country || '—',
          entry.latencyMs ? String(entry.latencyMs) : '—',
          entry.speedMBps ? entry.speedMBps.toFixed(2) : '—',
          entry.ok ? '✓ 家宽' : entry.error || '失败',
        ]
        for (const cell of cells) {
          const td = document.createElement('td')
          td.textContent = cell
          tr.appendChild(td)
        }
        tbody.appendChild(tr)
      }
      table.appendChild(tbody)
      out.appendChild(table)
    }

    if (pushHint) {
      pushHint.textContent = hasPicked
        ? '可写入 ' + residentialPicked.length + ' 条到面板链式代理（增量保留原有，覆盖清空原有）'
        : '没有通过项，无法写入'
    }
  }

  function bindResidential(): void {
    document.getElementById('btnResidentialRun')?.addEventListener('click', () => {
      void (async () => {
        const area = document.getElementById('optResidentialCandidates') as HTMLTextAreaElement | null
        const lines = (area?.value || '')
          .split(/\r?\n|,/)
          .map((v) => v.trim())
          .filter(Boolean)
        if (lines.length === 0) {
          log('请先填写代理端点（每行一条）', 'warn')
          return
        }
        if (lines.length > 50) {
          log('单批上限 50 条，请分批体检（当前 ' + lines.length + ' 条）', 'warn')
          return
        }
        const allowAny = (document.getElementById('optResidentialAllowAny') as HTMLInputElement | null)?.checked === true
        const out = document.getElementById('residentialOut')
        if (out) out.textContent = '正在体检 ' + lines.length + ' 条，请稍候…'
        try {
          const res = await window.cfpilot.residentialProbe(lines, allowAny)
          if (!res.ok) {
            log('家宽体检失败：' + (res.error || '未知错误'), 'err')
            if (out) out.textContent = '家宽体检失败：' + (res.error || '')
            return
          }
          renderResidentialResult(res.entries ?? [], res.skipped ?? 0)
          log('家宽体检完成：入选 ' + residentialPicked.length + ' 条', 'ok')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          log('家宽体检失败：' + msg, 'err')
          if (out) out.textContent = '家宽体检失败：' + msg
        }
      })()
    })

    const pushTo = (mode: 'incremental' | 'overwrite'): void => {
      void (async () => {
        if (residentialPicked.length === 0) {
          log('没有可写入的端点', 'warn')
          return
        }
        const hint = document.getElementById('residentialPushHint')
        try {
          const res = await window.cfpilot.pushResidentialResults(residentialPicked, mode)
          if (!res.ok) {
            if (hint) hint.textContent = '写入失败：' + (res.error || '未知错误')
            return
          }
          if (hint) {
            hint.textContent =
              '✅ 已写入 ' + (res.written ?? residentialPicked.length) + ' 条，链式代理池内共 ' + (res.total ?? '?') + ' 条'
          }
          log('已写入面板链式代理（' + (mode === 'incremental' ? '增量' : '覆盖') + '）', 'ok')
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (hint) hint.textContent = '写入失败：' + msg
        }
      })()
    }
    document
      .getElementById('btnResidentialPushAppend')
      ?.addEventListener('click', () => pushTo('incremental'))
    document
      .getElementById('btnResidentialPushOverwrite')
      ?.addEventListener('click', () => pushTo('overwrite'))
    document.getElementById('btnResidentialCopy')?.addEventListener('click', () => {
      if (residentialPicked.length === 0) return
      copy(residentialPicked.join('\n'))
    })
  }

  /* ------------------------------------------------------------------ */
  /* 日志页                                                              */
  /* ------------------------------------------------------------------ */

  /** 日志是否已经成功加载过一次（切页时据此决定要不要自动拉） */
  let logsLoaded = false

  /** 已知的日志文件路径（「打开日志文件所在文件夹」要用） */
  let logsFilePath = ''

  /**
   * 读取并渲染日志页的内容。
   *
   * @param tail 取文件末尾多少行（默认 500；后端上限 5000）
   */
  async function loadLogs(tail = 500): Promise<void> {
    const view = document.getElementById('logsView')
    const badge = document.getElementById('logsBadge')
    if (!view) return

    if (badge) {
      badge.textContent = '加载中…'
      badge.className = 'badge info'
    }

    try {
      const result = await window.cfpilot.getLogs(tail)

      // 后端失败时返回 { ok:false, error }；
      // 适配层在某些错误形态下会直接抛异常，两条路都要处理。
      if (!result || !result.ok) {
        const msg = (result && result.error) || '未知错误'
        if (badge) { badge.textContent = '读取失败'; badge.className = 'badge err' }
        // 后端的错误文案本身常带「读取日志失败：」前缀，别叠两遍
        view.textContent = msg.indexOf('读取日志失败') >= 0 ? msg : '读取日志失败：' + msg
        log('读取日志失败：' + msg, 'err')
        return
      }

      const lines = result.lines ?? []

      // 日志里有 IP、路径、错误详情 —— 逐行转义后再插入，
      // 绝不能把日志原文当 HTML 塞进页面。
      view.innerHTML = lines.length > 0
        ? lines.map((l) => escapeHtml(l)).join('\n')
        : '（日志文件是空的）'

      // 自动滚到底部：用户最关心的是最新几行
      view.scrollTop = view.scrollHeight

      logsLoaded = true
      logsFilePath = result.path ?? ''

      $text('logsPath').textContent = result.path || '—'
      $text('logsSize').textContent =
        result.sizeText || (typeof result.size === 'number' ? result.size + ' 字节' : '—')
      const total = typeof result.total === 'number' ? result.total : lines.length
      $text('logsTotal').textContent = total + ' 行'

      if (badge) { badge.textContent = '已加载'; badge.className = 'badge ok' }

      // 提示：只显示了尾部 / 有轮转出来的历史文件
      const hints: string[] = []
      if (result.truncated) {
        hints.push('文件共 ' + total + ' 行，只显示最后 ' + lines.length + ' 行')
      }
      const rotated = result.rotated ?? []
      if (rotated.length > 0) {
        hints.push('历史日志（已轮转）：' + rotated.join('、'))
      }
      $text('logsHint').textContent =
        hints.length > 0 ? hints.join('；') : '已是最新内容。'

      // 知道路径了才能打开所在文件夹
      const openBtn = document.getElementById('btnLogsOpenFolder') as HTMLButtonElement | null
      if (openBtn) openBtn.disabled = !logsFilePath
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (badge) { badge.textContent = '读取失败'; badge.className = 'badge err' }
      view.textContent = msg.indexOf('读取日志失败') >= 0 ? msg : '读取日志失败：' + msg
      log('读取日志失败：' + msg, 'err')
    }
  }

  /** 绑定日志页的按钮 */
  function bindLogs(): void {
    document.getElementById('btnLogsRefresh')!.addEventListener('click', async () => {
      await loadLogs()
    })

    /**
     * 打开日志文件所在文件夹。
     *
     * 走通用的「在文件管理器中定位文件」接口 ——
     * 后端打开的是传入文件**所在的目录**，所以传日志文件本身即可。
     */
    document.getElementById('btnLogsOpenFolder')!.addEventListener('click', async () => {
      if (!logsFilePath) {
        log('还不知道日志文件路径，请先点「刷新」', 'warn')
        return
      }
      try {
        await window.cfpilot.revealFile(logsFilePath)
        log('已在文件管理器中打开日志目录', 'ok')
      } catch (err) {
        log('打开日志目录失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })
  }

  let pendingUpdateUrl = ''
  /** 下载完成的新版本文件路径（SSE update-done 带出）；「重启并更新应用」用。 */
  let pendingUpdateFile = ''

  /**
   * 渲染发布说明（GitHub Release 正文，markdown 行格式）。
   *
   * 只支持项目实际使用的三种行：`## 标题`、`- 条目`、普通行；
   * 其余按普通行展示。全部经 escapeHtml 后输出 —— 内容来自远端，
   * 不做任何未转义的 innerHTML 拼接。
   */
  function renderUpdateNotes(version: string | null, notes: string): void {
    const box = document.getElementById('updateNotes')
    if (!box) return
    const body = (notes ?? '').replace(/\r\n/g, '\n').trim()
    if (!body) {
      box.hidden = true
      box.innerHTML = ''
      return
    }
    const parts: string[] = []
    if (version) parts.push(`<b><svg class="icon" aria-hidden="true"><use href="#icon-list"></use></svg> ${escapeHtml(version)} 更新内容</b><br>`)
    for (const raw of body.split('\n')) {
      const line = escapeHtml(raw.trim())
      if (!line) {
        parts.push('<br>')
      } else if (line.startsWith('## ')) {
        parts.push(`<b>${escapeHtml(line.slice(3))}</b><br>`)
      } else if (line.startsWith('- ')) {
        parts.push(`· ${escapeHtml(line.slice(2))}<br>`)
      } else {
        parts.push(`${line}<br>`)
      }
    }
    box.innerHTML = parts.join('')
    box.hidden = false
  }

  /**
   * 执行一次更新检查并渲染结果。
   *
   * 抽成函数是为了让「说明」页打开时能**自动跑一次** ——
   * 之前只有手点按钮才会检查，用户不点就永远不知道有新版。
   */
    /**
     * 自动下载新版本到缓存（检查到新版即触发，无需用户再点一次）。
     * 下载完成由 SSE update-done 收尾（见下方订阅）—— 那时才出现
     * 「重启并更新应用」按钮。
     */
    async function startUpdateDownload(url: string): Promise<void> {
      const wrap = document.getElementById('updateProgressWrap')!
      const bar = document.getElementById('updateBar')!
      const text = document.getElementById('updateProgressText')
      wrap.hidden = false
      bar.style.width = '0%'
      if (text) { text.hidden = false; text.textContent = '正在自动下载新版本…' }
      log('发现新版本，开始自动下载…')
      try {
        await window.cfpilot.downloadUpdate(url)
      } catch (err) {
        log('下载启动失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        if (text) text.textContent = '下载启动失败（已显示在日志）'
      }
    }
  async function runUpdateCheck(quiet = false): Promise<void> {
    const badge = document.getElementById('updateBadge')
    const hint = document.getElementById('updateHint')
    const btn = document.getElementById('btnCheckUpdate') as HTMLButtonElement | null
    if (!badge || !hint) return

    if (!quiet) {
      badge.textContent = '检查中…'
      badge.className = 'badge info'
    }
    if (btn) btn.disabled = true

    try {
      const result = await window.cfpilot.checkUpdate()
      if (result.error) {
        badge.textContent = '检查失败'
        badge.className = 'badge err'
        hint.textContent = '检查失败：' + result.error + '（网络问题，稍后再试）'
        renderUpdateNotes(null, '')
        return
      }
      if (!result.hasUpdate) {
        badge.textContent = '已是最新'
        badge.className = 'badge ok'
        hint.textContent = '当前版本 ' + result.current + '，没有新版本。'
        ;(document.getElementById('btnUpdate') as HTMLButtonElement).disabled = true
        renderUpdateNotes(result.latest, result.notes)
        return
      }
      // 预发布（beta/rc）显著标注，避免用户把测试版误当正式稳定版
      const preTag = result.prerelease ? '【测试版' + (result.prereleaseLabel ? ' ' + result.prereleaseLabel : '') + '】' : ''
      badge.textContent = preTag + ' ' + (result.latest ?? '')
      badge.className = 'badge warn'
      // 发现新版 → **自动开始下载到缓存**（用户不需要再点一次下载按钮）；
      // 下载完成（SSE update-done）后「重启并更新应用」按钮才会亮起。
      hint.textContent = '发现' + (result.prerelease ? '测试版' : '新版本') + ' ' + result.latest +
        '（当前 ' + result.current + '）' +
        (result.prerelease ? '。这是测试版，可能包含未稳定功能，请确认后再更新；' : '，') +
        '正在自动下载…'
      ;(document.getElementById('btnUpdate') as HTMLButtonElement).disabled = true
      ;(document.getElementById('btnUpdate') as HTMLButtonElement).textContent = '重启并更新应用'
      renderUpdateNotes(result.latest, result.notes)
      if (pendingUpdateUrl !== (result.downloadUrl ?? '')) {
        pendingUpdateUrl = result.downloadUrl ?? ''
        if (pendingUpdateUrl) void startUpdateDownload(pendingUpdateUrl)
      }
    } catch (err) {
      badge.textContent = '检查失败'
      badge.className = 'badge err'
      hint.textContent = '检查失败：' + (err instanceof Error ? err.message : String(err))
      renderUpdateNotes(null, '')
    } finally {
      if (btn) btn.disabled = false
    }
  }

  function bindUpdater(): void {
    // 说明页自动检查（切到该页时触发）
    autoCheckOnAbout = () => {
      void runUpdateCheck(true)
    }

    document.getElementById('btnCheckUpdate')!.addEventListener('click', async () => {
      await runUpdateCheck(false)
    })


    document.getElementById('btnUpdate')!.addEventListener('click', async () => {
      if (!pendingUpdateFile) {
        log('新版本还没下载完成，稍候再试', 'warn')
        return
      }
      if (!confirm('将替换主程序并自动重启（下载的新版本已校验），继续？')) return
      const wrap = document.getElementById('updateProgressWrap')!
      const bar = document.getElementById('updateBar')!
      const text = document.getElementById('updateProgressText')
      wrap.hidden = false
      bar.style.width = '100%'
      if (text) { text.hidden = false; text.textContent = '正在替换主程序并重启…' }
      log('正在替换主程序并重启…', 'ok')
      const btn = document.getElementById('btnUpdate') as HTMLButtonElement | null
      if (btn) btn.disabled = true
      try {
        const applied = await window.cfpilot.applyUpdate(pendingUpdateFile)
        if (!applied.ok) {
          log('应用更新失败：' + (applied.error ?? ''), 'err')
          if (btn) btn.disabled = false
          if (text) text.textContent = '更新失败（已显示在日志，当前程序未受影响）'
        }
        // 成功时进程即将退出：界面断开是正常现象，新进程会弹系统通知
      } catch (err) {
        log('应用更新失败：' + (err instanceof Error ? err.message : String(err)), 'err')
        if (btn) btn.disabled = false
        if (text) text.textContent = '更新失败（已显示在日志，当前程序未受影响）'
      }
    })

    // 下载完成（SSE）：亮起「重启并更新应用」按钮
    window.cfpilot.onUpdateDone?.((payload: { ok: boolean; file?: string; error?: string; note?: string; apply?: boolean }) => {
      if (payload.apply) {
        // apply 自己也会发一条 update-done：此时进程即将退出，只更新日志
        log('已替换并重启，界面即将断开是正常现象', 'ok')
        return
      }
      if (!payload.ok) {
        log('下载失败：' + (payload.error ?? ''), 'err')
        const text = document.getElementById('updateProgressText')
        if (text) text.textContent = '下载失败（已显示在日志）'
        document.getElementById('updateProgressWrap')!.hidden = true
        return
      }
      pendingUpdateFile = payload.file ?? ''
      const badge = document.getElementById('updateBadge')
      const hint = document.getElementById('updateHint')
      if (badge) { badge.textContent = '新版本已就绪'; badge.className = 'badge ok' }
      if (hint) hint.textContent = '新版本已下载并校验，点击「重启并更新应用」即可完成更新。'
      const bar = document.getElementById('updateBar')!
      bar.style.width = '100%'
      const text = document.getElementById('updateProgressText')
      if (text) text.textContent = '下载完成并已校验，随时可以更新'
      const btn = document.getElementById('btnUpdate') as HTMLButtonElement | null
      if (btn) { btn.disabled = false; btn.classList.add('btn-primary') }
      log('✓ 新版本已下载并校验，点「重启并更新应用」即可自动替换并重启', 'ok')
    })
  }

  function copy(text: string): void {
    if (!text) { log('没有可复制的内容', 'warn'); return }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => { log('已复制到剪贴板') })
        .catch(() => { fallbackCopy(text) })
    } else {
      fallbackCopy(text)
    }
  }

  function fallbackCopy(text: string): void {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try {
      document.execCommand('copy')
      log('已复制到剪贴板')
    } catch {
      log('复制失败，请手动选择文本', 'warn')
    }
    document.body.removeChild(ta)
  }

  function bindPush(): void {
    window.cfpilot.onLog((entry) => {
      log(entry.message, entry.level as never)
      // 只有「真优选进度日志」才交给进度条：后端 Progress 节流后的文案带
      // 「阶段」或（done/total）计数。⚠️ 不要再按「扫描」二字宽泛匹配 ——
      // 取令牌、回填、体检都会推含「扫描」的日志（如「已自动获取扫描令牌」），
      // 它们没有计数，会把进度条算成兜底的 1%。
      // 是否真正生效还由 updateScanProgress 里的 scanProgressActive 门控决定。
      if (entry.message.includes('阶段') || /（\d+\/\d+）/.test(entry.message)) {
        updateScanProgress(entry.message)
      }
    })

    /**
     * 渲染部署状态，并推导「自动判断」模式下的按钮语义。
     *
     * 交互设计：
     *   - 状态卡只回答「现在什么情况」，不承载操作；
     *   - 「自动判断」的按钮文案随状态变化：
     *       none     → 「开始首次部署」
     *       outdated → 「更新到最新内核」(primary 高亮)
     *       latest   → 「重新部署」(ghost，弱化)
     *   - 用户不需要理解「auto/update/fresh」也能直接用默认的「自动判断」。
     *
     * ⚠️ 这里**不直接改按钮 DOM**：算出的文案存进 autoDeploy*，
     * 由 syncDeployButton() 按当前操作模式统一渲染。
     * 否则切到「更新现有部署 / 全新部署」后，按钮会停留在上次检查状态的文案。
     *
     * ⚠️ 不自动填 optHost：`dataProject` 是**项目名**不是域名，
     * 项目名与子域不保证一致（用户可自定义子域）。
     * 域名走「自动识别域名」按钮读真实 subdomain / 自定义域名。
     */
    // 赋值给前面声明的引用：让「检查部署状态」按钮也能调用同一个渲染逻辑
    applyDeployStatus = (status: DeployStatusLike): void => {
      const tip = document.getElementById('rtTip')

      // 记住这次检测结果：本地快照不再覆盖它（否则点了按钮看不到变化）。
      deployChecked = status
      // 每次检查都从默认语义重新推导，不沿用上一次的按钮文案。
      autoDeployLabel = '开始部署'
      autoDeployPrimary = true
      autoDeployHint = '请先点击「检查部署状态」按钮判断部署操作选择。'

      // ⚠️ 只记录「自动判断」模式下的文案，不直接改按钮 DOM：
      // 用户可能正处在「更新现有部署 / 全新部署」，或稍后切过去，
      // 最终显示什么一律由 syncDeployButton() 按当前模式决定。
      const setBtn = (label: string, primary: boolean): void => {
        autoDeployLabel = label
        autoDeployPrimary = primary
        syncDeployButton()
      }
      const setHint = (text: string): void => {
        autoDeployHint = text
        syncDeployButton()
      }

      /** 运行状态卡片底部的提示（升级建议等）。 */
      const setTip = (text: string, warn = false): void => {
        if (!tip) return
        tip.textContent = text
        tip.style.color = warn ? 'var(--warn)' : ''
        tip.style.fontWeight = warn ? '600' : ''
      }

      if (status.state === 'blocked') {
        // 前置条件不满足：明确告诉用户「缺什么、去哪补」，
        // 绝不能显示成「还没部署」（那会让人以为要重新部署一个新实例）
        const guide: Record<string, { title: string; body: string; action: string }> = {
          'no-token': {
            title: '还没填 API Token',
            body: '检查部署状态需要读取 Cloudflare 上的部署记录，所以需要一个 API Token。',
            action: '去「Cloudflare 凭据」页填写 Token 并保存',
          },
          'no-account': {
            title: '还没检测到账号',
            body: 'Token 已保存，但还没确认它属于哪个账号。',
            action: '去「Cloudflare 凭据」页点「检测账号」',
          },
          'no-kv': {
            title: '还没选择 KV 命名空间',
            body: '部署记录保存在 KV 里，需要先选定是哪一个。',
            action: '去「Cloudflare 凭据」页点「刷新 KV 列表」并选择',
          },
        }
        const g = guide[status.reason ?? 'no-token']!
        setTip(
          '👉 ' + g.title + '：' + g.body + ' ' + g.action,
          true
        )
        renderKernelInfo('无法检测线上状态（需先完成设置）', false, '缺少前置条件时无法读取线上部署状态')
        setBtn('开始部署', true)
        setHint('完成上面的设置后，回来再点一次「检查部署状态」。')
        return
      }

      if (!status.hasDeploy) {
        setTip('当前选中的 KV 里还没有部署记录 —— 点下面的「开始首次部署」即可创建实例。')
        renderKernelInfo('尚未部署', false, '这个 KV 里没有部署记录')
        setBtn('开始首次部署', true)
        setHint('首次部署会生成新的 UUID、WS 路径与面板密码，请存好。')
        return
      }

      // 回填节点域名：**用平台上的真实绑定覆盖**，不是"只在为空时填"。
      //
      // ⚠️ 真机事故（2026-11-02）：填的是**另一个账号**的域名，
      // 用户根本没察觉填错 → 点「更新部署」→ 又写坏一次 DATA_HOST → 节点全 -1。
      //
      // 现在这个值来自后端对**当前账号**的实时查询（Worker 绑定 / workers.dev 兜底），
      // 每次「检查部署状态」都会覆盖一次，用户看到的就是当前账号真实的节点域名。
      const hostInput = document.getElementById('dataHost') as HTMLInputElement | null
      const nodeHost = status.nodeHost ?? ''
      const nodeHostSource = status.nodeHostSource ?? ''
      const nodeHostWarning = status.nodeHostWarning ?? ''
      const hostTip = document.getElementById('dataHostHint')
      if (hostInput && nodeHost && isUsableNodeHostSource(nodeHostSource)) {
        // 只有平台确认已绑定的自定义域名才能回填。pages.dev / workers.dev
        // 是平台生产域名，填进来会被部署当成自定义域名做 Zone 预检，直接报错。
        hostInput.value = nodeHost
        if (hostTip) {
          hostTip.textContent = '来源：' + nodeHostSource + '（每次「检查部署状态」都会按平台实际绑定刷新）'
        }
      } else if (hostInput && nodeHost) {
        // 没有可用的自定义域名时清掉残留的生产域名（旧版本会自动填入 pages.dev）。
        // 用户自己填的自定义域名保持不动，只给提示。
        if (isProductionHostname(hostInput.value)) hostInput.value = ''
        if (hostTip) {
          hostTip.textContent = nodeHostWarning
            ? '⚠ ' + nodeHostWarning.replace(/\n/g, ' ')
            : '节点暂时使用 Pages 生产域名 ' + nodeHost + '；该域名不能填进此框，留空即可。自定义域名需先在 Cloudflare 绑定。'
        }
      } else if (hostInput && nodeHostWarning) {
        if (isProductionHostname(hostInput.value)) hostInput.value = ''
        if (hostTip) {
          hostTip.textContent = '⚠ ' + nodeHostWarning.replace(/\n/g, ' ')
        }
      }

      // 回填数据面形态（只在用户本次没手动改过时）。
      //
      // 不回填的话，一个 Workers 实例被顺手更新一次就会被悄悄改成 Pages ——
      // 而界面上「默认 Pages」看起来毫无异常。
      if (!dataPlaneTouched) {
        const plane = status.dataPlaneMode === 'workers' ? 'workers' : 'pages'
        const radio = document.querySelector(
          `input[name="dataPlane"][value="${plane}"]`
        ) as HTMLInputElement | null
        if (radio) radio.checked = true
        syncDataPlaneUI()
      }

      // 部署实例与内核版本统一渲染到「运行状态」卡片（见 renderDeployInstance / renderKernelInfo）。

      /**
       * 检查过状态后的内核版本行。
       *
       * 两个版本来自**两个不同的地方**，名字必须唯一（早期挤在一行，
       * 出现过两个「线上」，用户没法判断该不该更新）：
       *
       *   当前已部署 ← Cloudflare 上这个实例正在跑的（现读数据面版本端点）
       *   最新发布   ← GitHub Release 上的最新内核（可升级到它）
       */
      const deployedText =
        '当前已部署 ' +
        (status.kernelVersion ? 'v' + status.kernelVersion : '版本未知') +
        (status.build ? ' · ' + status.build : '')
      const latestText = status.remoteKernelVersion
        ? '最新发布 v' + status.remoteKernelVersion
        : status.kernelRemoteError
          ? '最新发布查询失败'
          : ''
      // 三种结论各有专属视觉，绝不让用户在「按钮 vs 提示」之间猜：
      //   可升级     → 黄色「可升级」+ 警示 tip
      //   已是最新   → 绿色「✓ 已是最新」+ 明确结论（也写进日志）
      //   方向未知   → 「更新部署」按钮 + 提示里讲清风险
      const kernelHtml =
        escapeHtml(deployedText) +
        (latestText ? ' ｜ ' + escapeHtml(latestText) : '') +
        (status.kernelChannelLatest
          ? ' <span class="rt-latest">✓ 已是官方最新</span>'
          : status.kernelUpdatable
            ? ' <span class="rt-upg">可升级</span>'
            : '')
      renderKernelInfo(
        [deployedText, latestText].filter(Boolean).join(' ｜ ') +
          (status.kernelChannelLatest ? ' ✓已是官方最新' : status.kernelUpdatable ? ' 可升级' : ''),
        status.kernelUpdatable === true,
        '当前已部署 = Cloudflare 上正在运行的内核；最新发布 = 官方内核通道的最新发布',
        kernelHtml
      )
      // 结论也进日志 —— 界面上的小字会被忽略，日志不会。
      if (status.kernelChannelLatest) {
        log('✓ 内核检查结论：当前部署已是官方最新内核' + (status.remoteKernelVersion ? '（' + status.remoteKernelVersion + '）' : '') + '，无需更新。', 'ok')
      } else if (status.kernelUpdatable) {
        log('⚠ 内核检查结论：官方发布了更新的内核' + (status.remoteKernelVersion ? '（' + status.remoteKernelVersion + '）' : '') + '，点「重新部署」即可升级。', 'warn')
      }

      // 部署实例：项目名（检查时才知道的更准）+ 部署时间
      const instanceText =
        (status.controlProject || '?') + ' / ' + (status.dataProject || '?') +
        (status.at ? '（' + status.at + '）' : '') +
        (status.panelCustomUrl
          ? ' · 面板 ' + status.panelCustomUrl
          : status.controlHost
            ? ' · 面板 https://' + status.controlHost
            : '')
      renderDeployInstance(instanceText, true)

      // 控制面自定义域名：已生效才显示为「面板地址」；
      // initializing / 读取失败只给警告，绝不冒充「未绑定」。
      if (status.controlCustomDomain) {
        log('控制面自定义域名已生效：https://' + status.controlCustomDomain, 'ok')
      }
      if (status.controlHostWarning) {
        log('⚠ ' + status.controlHostWarning.replace(/\n/g, ' '), 'warn')
      }
      if (status.phase === 'domain-pending') {
        log('⚠ 数据面域名还未确认生效：重跑同一 KV 会从确认阶段继续，不会重复上传。', 'warn')
      }

      if (status.state === 'latest') {
        setBtn('重新部署', false)
        if (status.kernelChannelLatest) {
          // 线上 = 官方通道最新，但与本程序内置不同 —— 用户在别的工具里
          // 更新过内核。此时「更新」是降级，按钮是中性 ghost 并讲明原因。
          setTip(
            '✓ 当前部署的内核已是官方最新发布' +
              (status.remoteKernelVersion ? '（' + status.remoteKernelVersion + '）' : '') +
              '。它与本程序内置的版本不同（内置偏旧），但**当前部署不需要动**。',
            false
          )
        } else if (status.kernelUpdatable) {
          setTip(
            '👉 官方发布了更新的内核（可更新到 ' +
              (status.remoteKernelVersion || '最新版') +
              '），点下面的「重新部署」即可升级线上实例 —— 不需要升级本程序。',
            true
          )
        } else {
          setTip('✓ 当前已部署的内核已是最新发布版本，无需更新。')
        }
        setHint(
          status.kernelChannelLatest
            ? '当前部署与官方最新发布一致。本程序内置的内核偏旧不影响已部署的实例。'
            : status.kernelUpdatable
              ? '「已部署」与「本程序内置」一致，但官方内核通道发布了更新的内核 —— 点「重新部署」会升到最新版。'
              : '「已部署」与「本程序内置」是同一份产物，通常不需要再部署。'
        )
        return
      }

      // 三种子情况分开表达，绝不让用户看到 `unknown` 这种占位符
      if (!status.build) {
        // 已部署的内核读不到版本（早期部署的，或数据面探测不到且清单里没记）
        setBtn('更新并记录版本', true)
        setTip('读不到「已部署」内核的版本号（较早版本部署的，或数据面暂时探测不到）—— 更新一次即可写入版本号。', true)
        setHint('更新一次即可写入版本号，之后就能正常比对。会沿用原 UUID 与 WS 路径。')
        return
      }

      if (!status.localBuild) {
        // 本地读不到版本 —— 通常是产物缺失
        setBtn('重新部署', false)
        setTip('读不到「本程序内置」的内核版本 —— 应用内的内核产物可能缺失，请重新安装。', true)
        setHint('请重新安装或联系维护者；直接部署可能上传不完整的产物。')
        return
      }

      // 正常差异：已部署的与本程序内置的内核不同。
      //
      // ⚠️ build 指纹没有方向性（只能比「同/异」），通道比对已排除
      // 「线上比内置还新」的情况（那种会走上面的 latest 分支），
      // 但本程序内置的内核也可能偏旧 —— 提示里要讲清「更新后线上会
      // 变成内置的版本」，用户自己能判断要不要。
      log(
        '⚠ 内核检查结论：线上与本程序内置的内核不同' +
          (status.kernelUpdatable ? '，官方有更新的内核可升级。' : '。更新会把当前部署对齐为本程序内置的版本。'),
        status.kernelUpdatable ? 'warn' : undefined
      )
      setBtn('更新到最新内核', true)
      if (status.kernelUpdatable) {
        setTip(
          '👉 官方发布了更新的内核（可更新到 ' +
            (status.remoteKernelVersion || '最新版') +
            '），点下面的「更新到最新内核」即可升级 —— 不需要升级本程序。',
          true
        )
      } else {
        setTip(
          '「已部署」与「本程序内置」的内核不同，点下面的按钮会把当前部署对齐为本程序内置的版本。' +
            '如果你刚在其它工具里更新过内核（当前部署可能更新），请先核对再操作。'
        )
      }
      setHint(
        '「已部署」与「本程序内置」不是同一份产物，更新会换成后者。沿用原 UUID 与 WS 路径，客户端订阅地址不用改。'
      )
    }

    // 事件入口：部署完成后主进程 / SSE 推送状态时也走同一个渲染函数
    //
    // ⚠️ 这个通道推两种东西，必须先区分：
    //   1. 一次部署的**最终结果** `{ok, error?}` —— 只更新状态行；
    //   2. 部署状态的**快照** `{hasDeploy, state, …}` —— 交给状态卡渲染。
    //
    // 混在一起处理的话，结果事件没有 state 字段，会被当成快照渲染成
    // 「可更新」这类错误结论；反过来快照事件也没有 ok 字段。
    window.cfpilot.onDeployStatus((event) => {
      const s = event as CFPilotDeployStatus & DeployStatusLike
      if (typeof s.ok === 'boolean') {
        let text = s.ok ? '── 部署成功（详细信息见上方汇总）──' : '── 部署失败 ──'
        if (s.purpose === 'panel-password') {
          text = s.ok ? '✅ 面板密码已更新' : '── 修改面板密码失败（原因见上方日志）──'
        }
        log(text, s.ok ? 'ok' : 'err')
        // 部署真正结束：解锁「开始部署」按钮（异步受理期间它一直置灰）
        markDeploySettled()
        // 部署结束后运行状态会过时（版本、项目名都变了），静默刷新一次
        if (s.ok) {
          const select = $sel('kvSelect')
          void window.cfpilot
            .checkDeployed(select.value || undefined)
            .then((st) => {
              if (applyDeployStatus) applyDeployStatus(st as DeployStatusLike)
              void loadRuntimeStatus()
            })
            .catch(() => {
              /* 状态刷新失败不影响部署结果，用户可手动点「检查部署状态」 */
            })
        }
        return
      }
      if (s.state && applyDeployStatus) applyDeployStatus(s)
    })

    window.cfpilot.onScanResult((payload) => {
      // ⚠️ 先收尾、再渲染：失败的 payload 只有 { ok:false, error }，没有 entries，
      // 直接读 payload.entries.length 会抛 TypeError，进度条门控就一直关不掉
      // （之后回填 / 部署的日志又来改进度条）。收尾放在最前面，无论后面怎样都生效。
      const entries = Array.isArray(payload && payload.entries) ? payload.entries : []
      // 用户停止：不渲染结果、不刷新历史，进度条停在「已停止」。
      if (payload && payload.canceled) {
        showScanCanceled()
        return
      }
      setScanRunningUI(false)
      // 优选结束 → 总进度条收尾到 100%。
      //
      // ⚠️ 早前只有**失败**路径会调 `finishScanProgress`，成功时进度条永远停在
      // 最后一条日志映射出的百分比上（常见是「处理中 · 总进度 1%」）——
      // 桌面版跑完优选后进度条一直卡着，就是这里漏了收尾。
      finishScanProgress(entries.length > 0)
      // 刷新/切页后由 /api/scan/status 恢复出来的扫描在结束后也要解锁按钮
      if (uiBusy) setBusy(false)
      renderScanResult(payload)
      // 优选成功后端已自动留底 —— 顺手刷新历史列表，
      // 用户不用手动点「刷新」就能看到刚跑完的这批结果。
      if (entries.length > 0) {
        void loadScanHistory()
      }
    })

    window.cfpilot.onUpdateProgress((p) => {
      const wrap = document.getElementById('updateProgressWrap')
      const bar = document.getElementById('updateBar')
      const text = document.getElementById('updateProgressText')
      if (!wrap || !bar) return
      wrap.hidden = false

      const mb = (n: number): string => (n / 1024 / 1024).toFixed(1)
      const pct = p.total > 0 ? Math.round((p.received / p.total) * 100) : 0
      bar.style.width = (p.total > 0 ? pct : 30) + '%'

      if (text) {
        const parts: string[] = []
        if (p.total > 0) {
          parts.push(`${mb(p.received)} / ${mb(p.total)} MB（${pct}%）`)
        } else {
          // 服务端没给 content-length：只能显示已下载量
          parts.push(`已下载 ${mb(p.received)} MB`)
        }
        if (p.source && p.source !== 'GitHub') parts.push(`镜像 ${p.source}`)
        if (p.attempt > 1) parts.push(`第 ${p.attempt} 次尝试`)
        text.textContent = parts.join(' · ')
      }
    })
  }

  /**
   * 链式代理（自建落地节点）
   *
   * ## 为什么叫「链式」
   *
   * 链路形态是 客户端 → Worker（前置）→ 你的 VPS（落地）→ 目标站。
   * 前半段负责抗封锁与就近接入，后半段决定目标站看到的出口 IP。
   *
   * ## 为什么需要它
   *
   * Cloudflare 的出口是机房 IP。流媒体与部分站点对机房 IP 的风控是
   * 结构性的 —— 不是配置错了，是 IP 类型不对。换一个自己的出口，
   * 比任何「解锁检测」都有效。
   *
   * ## 为什么要有「复制命令」这条路
   *
   * 桌面进程没有终端，ssh 读不到 /dev/tty，**无法提示输入密码**。
   * 所以没配密钥的用户走「复制命令」：把整段脚本用 heredoc 包成一条命令，
   * 粘到终端里执行 —— 那里 ssh 才能正常要密码。
   */
  function bindChain(): void {
    const hostEl = $('chainHost')
    const portEl = $('chainPort')
    const outEl = $('chainOut')
    const deployBtn = document.getElementById('btnChainDeploy') as HTMLButtonElement | null
    const copyBtn = document.getElementById('btnChainCopy') as HTMLButtonElement | null
    if (!hostEl || !portEl || !outEl || !deployBtn || !copyBtn) return

    const showOut = (text: string): void => {
      outEl.hidden = false
      outEl.textContent = text
      outEl.scrollTop = outEl.scrollHeight
    }

    const readPort = (): number => {
      const n = Number.parseInt(portEl.value, 10)
      return Number.isFinite(n) && n > 0 && n <= 65535 ? n : 1080
    }

    /** 把端口写进脚本（与 Go 端 withChainPort 同一套规则） */
    const withPort = (script: string, port: number): string => {
      if (port <= 0 || port === 1080) return script
      return script.replace('\nPORT=1080\n', '\nPORT=' + port + '\n')
    }

    deployBtn.addEventListener('click', async () => {
      const host = hostEl.value.trim()
      if (!host) {
        log('请先填写 VPS 地址（形如 root@203.0.113.10）', 'err')
        hostEl.focus()
        return
      }
      const label = deployBtn.textContent || '一键部署到 VPS'
      deployBtn.disabled = true
      deployBtn.textContent = '部署中…（最多 3 分钟）'
      showOut('正在通过 ssh 在 ' + host + ' 上执行部署脚本…\n首次连接会确认主机指纹，需要 root 权限。\n')
      try {
        const r = await window.cfpilot.chainDeploy({ host, port: readPort() })
        showOut(r.output || '(远端没有输出)')
        if (r.ok) {
          log('链式代理部署完成：把输出里的 socks5:// 粘到面板「出站与高级」→ SOCKS5', 'ok')
        } else {
          if (r.error) showOut((r.output || '') + '\n\n' + r.error)
          log('链式代理部署失败：' + (r.error || '详见部署输出'), 'err')
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        showOut('调用失败：' + msg)
        log('链式代理部署失败：' + msg, 'err')
      } finally {
        deployBtn.disabled = false
        deployBtn.textContent = label
      }
    })

    copyBtn.addEventListener('click', async () => {
      try {
        const info = await window.cfpilot.chainScript()
        const host = hostEl.value.trim() || 'root@你的VPS_IP'
        const script = withPort(info.script, readPort())
        // 用 heredoc 把脚本和 ssh 包成一条命令：粘贴一次即可，不用先 scp 文件
        const block =
          "ssh -t " + host + " 'bash -s' <<'CFPILOT_EOF'\n" + script + '\nCFPILOT_EOF\n'
        await navigator.clipboard.writeText(block)
        showOut(
          '已复制到剪贴板。\n\n在终端（Git Bash / WSL / macOS / Linux）里粘贴执行，' +
            'ssh 会正常提示输入密码：\n\n' + block.slice(0, 600) + '\n…（完整内容已在剪贴板）'
        )
        log('已复制链式代理部署命令，请在终端里粘贴执行', 'ok')
      } catch (err) {
        log('复制失败：' + (err instanceof Error ? err.message : String(err)), 'err')
      }
    })
  }

  /* ==================== 外部 IP 数据源（Phase 5） ====================
   *
   * 数据源配置、采集记录、本地池表格都只读写 ~/.cfpilot 下的本地文件。
   * 唯一会写 KV 的动作是「一键完整优选」，且必须二次确认。
   * 编辑数据源是「先改内存草稿 → 点保存整体落盘」，避免每改一个字段就写盘。
   */

  const SRC_PAGE_SIZE = 20
  let srcConfig: SourcesFileView = { schema: 1, updatedAt: 0, sources: [], runs: [] }
  let srcCandidates: PoolCandidateView[] = []
  let srcSelected = new Set<string>()
  let srcPage = 1
  let srcLoaded = false
  let srcBusy = false
  let srcEditingId = ''
  let srcListOpen = false
  let srcFormOpen = false
  const srcSelectedSources = new Set<string>()

  /** 批量工具条的选中计数与全选框状态。 */
  function updateSourcesSelectedCount(): void {
    const label = document.getElementById('srcSourcesSelected')
    if (label) label.textContent = '已选 ' + srcSelectedSources.size + ' 条'
    const boxes = [...$text('srcSourcesBody').querySelectorAll<HTMLInputElement>('input[data-src-key]')]
    const all = document.getElementById('srcSourcesCheckAll') as HTMLInputElement | null
    if (all) {
      all.checked = boxes.length > 0 && boxes.every((b) => b.checked)
      all.indeterminate = !all.checked && boxes.some((b) => b.checked)
    }
    ;['btnSrcBulkEnable', 'btnSrcBulkDisable', 'btnSrcBulkDelete'].forEach((id) => {
      const btn = document.getElementById(id) as HTMLButtonElement | null
      if (btn) btn.disabled = srcSelectedSources.size === 0
    })
  }

  /** 来源清单默认折叠：几十条内置来源常驻会把下面的采集记录 / 候选池推到很下面 */
  function setSrcListOpen(open: boolean): void {
    srcListOpen = open
    const wrap = document.getElementById('srcSourcesListWrap')
    const btn = document.getElementById('btnSrcListToggle')
    if (wrap) wrap.hidden = !open
    if (btn) {
      btn.textContent = open ? '收起来源清单' : '展开来源清单'
      btn.setAttribute('aria-expanded', String(open))
    }
  }

  function setSrcFormOpen(open: boolean): void {
    srcFormOpen = open
    const wrap = document.getElementById('srcFormWrap')
    const btn = document.getElementById('btnSrcFormToggle')
    if (wrap) wrap.hidden = !open
    if (btn) {
      btn.textContent = open ? '收起编辑表单' : '新增 / 编辑来源'
      btn.setAttribute('aria-expanded', String(open))
    }
    if (open) wrap?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  function srcErr(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
  }

  function srcNote(text: string, isError = false): void {
    $text('srcLastAction').textContent = text
    log(text, isError ? 'err' : undefined)
  }

  /** HTML 转义：数据源 id / URL 是用户填的，不能直接拼进 innerHTML。 */
  function srcEsc(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[c] || c)
  }

  function srcTime(ms: number): string {
    if (!ms) return '从未'
    try { return new Date(ms).toLocaleString() } catch { return '—' }
  }

  function srcBusySet(on: boolean): void {
    srcBusy = on
    const ids = ['btnSrcSync', 'btnSrcConfigSave', 'btnSrcRefresh']
    ids.forEach((id) => {
      const el = document.getElementById(id) as HTMLButtonElement | null
      if (el) el.disabled = on
    })
  }

  /** 拉配置 + 池 + 采集记录 + 定时状态，一次刷齐四个卡片。 */
  async function loadSourcesData(force = false): Promise<void> {
    if (srcLoaded && !force) return
    if (srcBusy) return
    srcBusySet(true)
    try {
      const r = await window.cfpilot.sourcesList()
      if (!r.ok) throw new Error('读取数据源配置失败')
      srcConfig = r.config
      const pool = await window.cfpilot.sourcesPool()
      srcCandidates = pool.candidates || []
      srcLoaded = true
      $text('srcPoolBadge').textContent = String(r.pool.total) + ' 条'
      $text('srcPoolSummary').textContent =
        r.pool.total + ' 条（v4 ' + (r.pool.byFamily.v4 || 0) + ' / v6 ' + (r.pool.byFamily.v6 || 0) +
        '；active ' + (r.pool.byStatus.active || 0) + ' / pending ' + (r.pool.byStatus.pending || 0) +
        ' / failed ' + (r.pool.byStatus.failed || 0) + ' / disabled ' + (r.pool.byStatus.disabled || 0) + '）'
      $text('srcSchedSummary').textContent = r.scheduler.running
        ? '正在同步…'
        : '空闲（上次 ' + srcTime(r.scheduler.lastRun) + '）' + (r.scheduler.lastError ? ' · ' + r.scheduler.lastError : '')
      renderSourceFilter()
      renderSourcesTable()
      renderRuns()
      renderPool()
    } catch (err) {
      srcNote('加载失败：' + srcErr(err), true)
    } finally {
      srcBusySet(false)
    }
  }
  autoLoadSources = () => { void loadSourcesData(false) }

  function isApiSourceType(t: string): boolean {
    return t === 'ripe-stat'
  }

  /** 按来源类型切换表单可用字段与提示，避免清单型/API 型参数混填。 */
  function syncFormTypeHint(): void {
    const type = $sel('srcFormType').value
    const api = isApiSourceType(type)
    $('srcFormUrl').disabled = api
    $('srcFormMirrors').disabled = api
    $('srcFormQuery').disabled = !api
    $('srcFormMaxResults').disabled = !api
    $text('srcFormTypeHint').textContent = api
      ? 'API 型：endpoint 由程序固定，只需填查询串与取样上限。RIPEstat 零 Key，可直接测试。'
      : '清单型：填 HTTPS 主链接（可加镜像），查询串留空。'
  }

  /** 来源下拉从池里实际出现过的 sources 聚合，不写死。 */
  function renderSourceFilter(): void {
    const sel = $sel('srcFilterSource')
    const keep = sel.value
    const all = new Set<string>()
    srcConfig.sources.forEach((s) => all.add(s.id))
    srcCandidates.forEach((c) => c.sources.forEach((s) => all.add(s)))
    sel.replaceChildren(new Option('全部', ''))
    ;[...all].sort().forEach((s) => sel.add(new Option(s, s)))
    sel.value = [...all].includes(keep) ? keep : ''
  }

  function renderSourcesTable(): void {
    const tbody = $text('srcSourcesBody')
    const table = $text('srcSourcesTable') as unknown as HTMLTableElement
    const all = srcConfig.sources
    const domains = all.filter((s) => s.name.startsWith('域名·')).length
    const enabled = all.filter((s) => s.enabled).length
    $text('srcSourcesBadge').textContent = all.length + ' 个'
    $text('srcSourcesSummary').textContent =
      all.length + ' 个来源 · ' + domains + ' 个域名源 / ' + (all.length - domains) + ' 个 IP / API 源 · ' + enabled + ' 个参与同步'
    // 「立即同步」只拉 enabled 源：0 个时按钮看似没反应，必须把原因写在按钮旁
    const syncScope = document.getElementById('srcSyncScope')
    if (syncScope) {
      syncScope.textContent = enabled === 0
        ? '当前 0 个来源参与同步 —— 「立即同步」不会拉取任何清单，请先在下方把来源设为参与同步'
        : '当前 ' + enabled + ' 个来源参与同步'
      syncScope.style.color = enabled === 0 ? 'var(--danger, #e55)' : ''
    }

    const q = (document.getElementById('srcFilterKeyword') as HTMLInputElement | null)?.value.trim().toLowerCase() || ''
    const kind = (document.getElementById('srcFilterKind') as HTMLSelectElement | null)?.value || 'all'
    const rows = all.filter((s) => {
      const isDomain = s.name.startsWith('域名·')
      if (kind === 'enabled' && !s.enabled) return false
      if (kind === 'disabled' && s.enabled) return false
      if (kind === 'domain' && !isDomain) return false
      if (kind === 'ip' && isDomain) return false
      if (kind === 'builtin' && !s.id.startsWith('bestcf-')) return false
      if (kind === 'custom' && s.id.startsWith('bestcf-')) return false
      if (!q) return true
      return (s.id + ' ' + s.name + ' ' + (s.url || s.query || '')).toLowerCase().includes(q)
    })
    // 删掉已不存在的选中项，避免批量操作指向幽灵条目
    for (const id of [...srcSelectedSources]) {
      if (!all.some((s) => s.id === id)) srcSelectedSources.delete(id)
    }
    const filterHint = document.getElementById('srcSourcesFilterHint')
    if (filterHint) {
      filterHint.hidden = rows.length === all.length
      filterHint.textContent = rows.length === all.length ? '' : '显示 ' + rows.length + ' / ' + all.length + ' 条（可改搜索词或类别）'
    }

    if (rows.length === 0) {
      table.hidden = true
      $text('srcSourcesEmpty').hidden = false
      $text('srcSourcesEmpty').textContent = all.length === 0
        ? '还没有数据源，点「新增 / 编辑来源」添加。'
        : '没有匹配的来源，换个搜索词或类别试试。'
      tbody.replaceChildren()
      return
    }
    table.hidden = false
    $text('srcSourcesEmpty').hidden = true
    tbody.innerHTML = rows.map((s) => {
      const state = s.lastError
        ? '<span style="color:var(--danger,#e55)">' + srcEsc(s.lastError) + '</span>'
        : (s.failCount ? '失败 ' + s.failCount + ' 次' : '正常')
      return '<tr>' +
        '<td><input type="checkbox" data-src-key="' + srcEsc(s.id) + '"' +
        (srcSelectedSources.has(s.id) ? ' checked' : '') + ' /></td>' +
        '<td><b>' + srcEsc(s.id) + '</b><br><span class="muted">' + srcEsc(s.name) + '</span></td>' +
        '<td>' + srcEsc(s.type) + '</td>' +
        '<td style="max-width:220px;word-break:break-all">' + srcEsc(s.url || s.query || '—') +
        (s.url ? '' : '<br><span class="muted">上限 ' + (s.maxResults || 200) + '</span>') + '</td>' +
        '<td>' + (s.enabled ? '启用' : '暂停') + '</td>' +
        '<td>' + s.intervalHours + '</td>' +
        '<td>' + srcTime(s.lastSyncAt) + '</td>' +
        '<td>' + state + '</td>' +
        '<td>' +
          '<button class="btn btn-ghost btn-sm" data-src-act="test" data-src-id="' + srcEsc(s.id) + '">测试</button> ' +
          '<button class="btn btn-ghost btn-sm" data-src-act="edit" data-src-id="' + srcEsc(s.id) + '">编辑</button> ' +
          '<button class="btn btn-ghost btn-sm" data-src-act="toggle" data-src-id="' + srcEsc(s.id) + '">' + (s.enabled ? '暂停同步' : '参与同步') + '</button> ' +
          '<button class="btn btn-ghost btn-sm" data-src-act="remove" data-src-id="' + srcEsc(s.id) + '">删除</button>' +
        '</td></tr>'
    }).join('')
    updateSourcesSelectedCount()
  }

  function renderRuns(): void {
    const tbody = $text('srcRunsBody')
    const table = $text('srcRunsTable') as unknown as HTMLTableElement
    const runs = [...srcConfig.runs].reverse().slice(0, 10)
    $text('srcRunsBadge').textContent = srcConfig.runs.length + ' 条'
    if (runs.length === 0) {
      table.hidden = true
      $text('srcRunsEmpty').hidden = false
      tbody.replaceChildren()
      return
    }
    table.hidden = false
    $text('srcRunsEmpty').hidden = true
    tbody.innerHTML = runs.map((r) =>
      '<tr><td>' + srcTime(r.at) + '</td><td>' + srcEsc(r.sourceId) + '</td>' +
      '<td>' + (r.ok ? (r.notModified ? '未变更(304)' : '<span style="color:var(--ok,#2a8)">成功</span>') : '<span style="color:var(--danger,#e55)">' + srcEsc(r.error) + '</span>') + '</td>' +
      '<td>' + r.added + '</td><td>' + r.updated + '</td><td>' + r.rejected + '</td><td>' + r.durationMs + 'ms</td></tr>'
    ).join('')
  }

  function filteredCandidates(): PoolCandidateView[] {
    const q = $('srcFilterText').value.trim().toLowerCase()
    const status = $sel('srcFilterStatus').value
    const family = $sel('srcFilterFamily').value
    const source = $sel('srcFilterSource').value
    const sort = $sel('srcSort').value
    const rows = srcCandidates.filter((c) => {
      if (status && c.status !== status) return false
      if (family && String(c.ipVersion) !== family) return false
      if (source && !c.sources.includes(source)) return false
      if (q && !(c.ip.toLowerCase().includes(q) || c.key.toLowerCase().includes(q) || c.sources.join(',').toLowerCase().includes(q))) return false
      return true
    })
    rows.sort((a, b) => {
      if (sort === 'ip') return a.key.localeCompare(b.key)
      if (sort === 'successCount') return b.successCount - a.successCount || b.lastSeen - a.lastSeen
      if (sort === 'status') return a.status.localeCompare(b.status) || a.key.localeCompare(b.key)
      return b.lastSeen - a.lastSeen
    })
    return rows
  }

  function renderPool(): void {
    const rows = filteredCandidates()
    const pages = Math.max(1, Math.ceil(rows.length / SRC_PAGE_SIZE))
    if (srcPage > pages) srcPage = pages
    const slice = rows.slice((srcPage - 1) * SRC_PAGE_SIZE, srcPage * SRC_PAGE_SIZE)
    const tbody = $text('srcPoolBody')
    const table = $text('srcPoolTable') as unknown as HTMLTableElement
    $text('srcTableBadge').textContent = rows.length + ' / ' + srcCandidates.length + ' 条'
    $text('srcPageInfo').textContent = '第 ' + srcPage + ' / ' + pages + ' 页（每页 ' + SRC_PAGE_SIZE + '）'
    if (rows.length === 0) {
      table.hidden = true
      $text('srcPoolEmpty').hidden = false
      tbody.replaceChildren()
      return
    }
    table.hidden = false
    $text('srcPoolEmpty').hidden = true
    tbody.innerHTML = slice.map((c) => {
      const light = c.lightCheck
        ? (c.lightCheck.tcpOk && c.lightCheck.tlsOk ? '✓ ' + (c.lightCheck.tlsMs || 0) + 'ms' : '✗')
        : '未测'
      const full = c.fullTest && c.fullTest.wsOk
        ? '✓ ' + (c.fullTest.speedMBps || 0).toFixed(1) + ' MB/s ' + (c.fullTest.colo || '')
        : (c.fullTest && c.fullTest.wsOk === false ? '✗' : '—')
      return '<tr>' +
        '<td><input type="checkbox" data-src-key="' + srcEsc(c.key) + '"' + (srcSelected.has(c.key) ? ' checked' : '') + ' /></td>' +
        '<td><code>' + srcEsc(c.key) + '</code></td>' +
        '<td>' + srcEsc(c.status) + '</td>' +
        '<td>' + srcEsc(c.sources.join(', ')) + '</td>' +
        '<td>' + light + '</td><td>' + srcEsc(full) + '</td>' +
        '<td>' + c.successCount + ' / ' + c.failCount + '</td>' +
        '<td>' + srcTime(c.lastSeen) + '</td></tr>'
    }).join('')
  }

  /** 保存整份配置草稿（URL 校验在后端做，失败会把原因带回来）。 */
  async function saveSourceConfig(): Promise<void> {
    if (srcBusy) return
    srcBusySet(true)
    try {
      const r = await window.cfpilot.sourcesSave(srcConfig)
      if (!r.ok) throw new Error(r.error || '保存失败')
      if (r.config) srcConfig = r.config
      srcNote('数据源配置已保存（' + srcConfig.sources.length + ' 个）')
      renderSourceFilter()
      renderSourcesTable()
      renderRuns()
    } catch (err) {
      srcNote('保存失败：' + srcErr(err), true)
    } finally {
      srcBusySet(false)
    }
  }

  function clearSourceForm(): void {
    srcEditingId = ''
    $('srcFormId').value = ''
    $('srcFormId').disabled = false
    $('srcFormName').value = ''
    $('srcFormUrl').value = ''
    $('srcFormMirrors').value = ''
    $('srcFormQuery').value = ''
    $('srcFormMaxResults').value = '200'
    $('srcFormInterval').value = '12'
    $('srcFormEnabled').checked = true
    $sel('srcFormType').value = 'custom-url'
    $text('srcFormTitle').textContent = '新增数据源'
    syncFormTypeHint()
  }

  /** 把表单内容加入/更新内存草稿，不落盘。 */
  function upsertDraft(): void {
    const id = $('srcFormId').value.trim()
    if (!id) { srcNote('请填写数据源 ID', true); return }
    const type = $sel('srcFormType').value as ExternalSourceType
    const api = isApiSourceType(type)
    const url = api ? '' : $('srcFormUrl').value.trim()
    const query = api ? $('srcFormQuery').value.trim() : ''
    const maxResults = Math.max(1, Math.min(2000, Number($('srcFormMaxResults').value) || 200))
    if (!api && (!url || !/^https:\/\//i.test(url))) { srcNote('主链接必须是 https:// 开头', true); return }
    const mirrors = api ? [] : $('srcFormMirrors').value.split(',').map((s) => s.trim()).filter(Boolean)
    for (const m of mirrors) {
      if (!/^https:\/\//i.test(m)) { srcNote('镜像链接也必须是 https:// 开头', true); return }
    }
    if (api && !query) { srcNote('API 型数据源需要填查询串', true); return }
    if (type === 'ripe-stat' && !/^AS\d{1,10}$/i.test(query)) {
      srcNote('RIPEstat 的查询串必须是 ASN，如 AS13335', true); return
    }
    const hours = Math.max(1, Math.min(720, Number($('srcFormInterval').value) || (type === 'github-raw' ? 12 : 24)))
    const draft: SourceConfigView = {
      id, name: $('srcFormName').value.trim() || id, type, url, mirrors,
      enabled: $('srcFormEnabled').checked, intervalHours: hours,
      etag: '', lastModified: '', lastSyncAt: 0, lastError: '', failCount: 0,
      query, maxResults,
    }
    const idx = srcConfig.sources.findIndex((s) => s.id === id)
    if (idx >= 0) {
      // 编辑时保留条件请求头与同步历史，避免下次全量重拉
      draft.etag = srcConfig.sources[idx]!.etag
      draft.lastModified = srcConfig.sources[idx]!.lastModified
      draft.lastSyncAt = srcConfig.sources[idx]!.lastSyncAt
      srcConfig.sources[idx] = draft
    } else {
      srcConfig.sources.push(draft)
    }
    renderSourcesTable()
    renderSourceFilter()
    clearSourceForm()
    // 加入 / 更新后展开清单，让用户立刻看到结果，不必自己再点一次
    setSrcListOpen(true)
    srcNote('已' + (idx >= 0 ? '更新' : '加入') + '「' + id + '」，正在保存…')
    void saveSourceConfig()
  }

  /** 批量参与同步 / 暂停同步 / 删除：勾多个来源一次处理，操作后立即落盘。 */
  async function bulkSourceAction(action: 'enable' | 'disable' | 'delete'): Promise<void> {
    if (srcSelectedSources.size === 0) { srcNote('请先勾选来源', true); return }
    if (srcBusy) return
    const ids = [...srcSelectedSources]
    if (action === 'delete' &&
      !confirm('删除选中的 ' + ids.length + ' 个数据源？\n只会移除配置与来源关联，池内候选请点「刷新」查看关联变化。')) return
    if (action === 'delete') {
      srcConfig.sources = srcConfig.sources.filter((s) => !srcSelectedSources.has(s.id))
    } else {
      for (const s of srcConfig.sources) {
        if (srcSelectedSources.has(s.id)) s.enabled = action === 'enable'
      }
    }
    srcSelectedSources.clear()
    renderSourcesTable()
    renderSourceFilter()
    await saveSourceConfig()
    srcNote('已' + (action === 'delete' ? '删除 ' : action === 'enable' ? '设为参与同步 ' : '暂停同步 ') + ids.length + ' 个来源')
  }

  async function sourceAction(act: string, id: string): Promise<void> {
    const s = srcConfig.sources.find((x) => x.id === id)
    if (!s) return
    if (act === 'edit') {
      setSrcFormOpen(true)
      srcEditingId = id
      $('srcFormId').value = s.id
      $('srcFormId').disabled = true
      $('srcFormName').value = s.name
      $sel('srcFormType').value = s.type
      $('srcFormUrl').value = s.url
      $('srcFormMirrors').value = s.mirrors.join(', ')
      $('srcFormQuery').value = s.query || ''
      $('srcFormMaxResults').value = String(s.maxResults || 200)
      $('srcFormInterval').value = String(s.intervalHours)
      $('srcFormEnabled').checked = s.enabled
      $text('srcFormTitle').textContent = '编辑数据源：' + id
      syncFormTypeHint()
      return
    }
    if (act === 'toggle') {
      s.enabled = !s.enabled
      await saveSourceConfig()
      return
    }
    if (act === 'remove') {
      if (!confirm('删除数据源「' + id + '」？\n只会移除配置与来源关联，仍被其它来源引用的候选会保留。')) return
      srcConfig.sources = srcConfig.sources.filter((x) => x.id !== id)
      await saveSourceConfig()
      srcNote('已删除数据源 ' + id + '；池内候选请点「刷新」查看关联变化')
      return
    }
    if (act === 'test') {
      srcNote('正在测试 ' + id + ' …')
      try {
        const r = await window.cfpilot.sourcesTest(id)
        // API 型源返回 note/upstreamCount，清单型返回 durationMs；两者都带 ok/added/error
        const o = r.outcome as SourceSyncOutcomeView & { note?: string; upstreamCount?: number }
        const detail = o.note || ('解析出 ' + o.added + ' 条' + (o.durationMs ? '（' + o.durationMs + 'ms）' : ''))
        srcNote(o.ok ? id + ' 可用：' + detail : id + ' 不可用：' + (o.error || '未知错误'), !o.ok)
      } catch (err) { srcNote('测试失败：' + srcErr(err), true) }
    }
  }

  /** 批量操作候选；删除需要二次确认。 */
  async function updateSelected(action: 'disable' | 'enable' | 'delete'): Promise<void> {
    if (srcSelected.size === 0) { srcNote('请先勾选候选', true); return }
    if (action === 'delete' && !confirm('确定删除选中的 ' + srcSelected.size + ' 条候选？此操作不可撤销。')) return
    if (srcBusy) return
    srcBusySet(true)
    try {
      const keys = [...srcSelected]
      const r = await window.cfpilot.sourcesPoolUpdate(keys, action)
      if (!r.ok) throw new Error(r.error || '操作失败')
      srcSelected.clear()
      srcNote('已' + (action === 'delete' ? '删除候选' : action === 'disable' ? '禁用候选' : '启用候选') + ' ' + r.changed + ' 条')
      await loadSourcesData(true)
    } catch (err) {
      srcNote('操作失败：' + srcErr(err), true)
    } finally {
      srcBusySet(false)
    }
  }

  /** 导出当前筛选结果（不只是本页），前端生成，不需要后端路由。 */
  function exportPool(format: 'txt' | 'csv'): void {
    const rows = filteredCandidates()
    if (rows.length === 0) { srcNote('当前筛选没有可导出的候选', true); return }
    let text = ''
    if (format === 'txt') {
      text = rows.map((c) => (c.ipVersion === 6 ? '[' + c.ip + ']:' + c.port : c.ip + ':' + c.port) + '#' + c.status).join('\n') + '\n'
    } else {
      const cell = (v: string): string => '"' + v.replace(/"/g, '""') + '"'
      const head = 'ip,port,status,sources,lightCheck,fullTest,successCount,failCount,lastSeen'
      text = [head, ...rows.map((c) => [
        c.ip, String(c.port), c.status, c.sources.join('|'),
        c.lightCheck ? String(c.lightCheck.tcpOk && c.lightCheck.tlsOk) : '',
        c.fullTest && c.fullTest.wsOk ? String(c.fullTest.speedMBps || 0) : '',
        String(c.successCount), String(c.failCount), String(c.lastSeen),
      ].map(cell).join(','))].join('\n') + '\n'
    }
    const blob = new Blob([text], { type: format === 'csv' ? 'text/csv;charset=utf-8' : 'text/plain;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'cfpilot-external-candidates.' + format
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(a.href)
    srcNote('已导出 ' + rows.length + ' 条（' + format.toUpperCase() + '）')
  }

  /** 绑定数据源页的全部交互；DOMContentLoaded 时调用一次。 */
  function bindSourcesPage(): void {
    autoLoadSources = () => { void loadSourcesData(false) }
    const on = (id: string, fn: () => void): void => {
      document.getElementById(id)?.addEventListener('click', fn)
    }
    syncFormTypeHint()
    setSrcListOpen(false)
    setSrcFormOpen(false)
    on('btnSrcListToggle', () => setSrcListOpen(!srcListOpen))
    on('btnSrcFormToggle', () => setSrcFormOpen(!srcFormOpen))
    on('btnSrcBulkEnable', () => { void bulkSourceAction('enable') })
    on('btnSrcBulkDisable', () => { void bulkSourceAction('disable') })
    on('btnSrcBulkDelete', () => { void bulkSourceAction('delete') })
    ;['srcFilterKeyword', 'srcFilterKind'].forEach((id) => {
      const el = document.getElementById(id)
      if (!el) return
      // 换筛选条件时清空勾选，避免批量操作误伤当前看不见的行
      const refresh = (): void => { srcSelectedSources.clear(); renderSourcesTable() }
      el.addEventListener('input', refresh)
      el.addEventListener('change', refresh)
    })
    const srcCheckAll = document.getElementById('srcSourcesCheckAll') as HTMLInputElement | null
    srcCheckAll?.addEventListener('change', () => {
      $text('srcSourcesBody').querySelectorAll<HTMLInputElement>('input[data-src-key]').forEach((box) => {
        const id = box.dataset.srcKey || ''
        box.checked = srcCheckAll.checked
        if (srcCheckAll.checked) srcSelectedSources.add(id)
        else srcSelectedSources.delete(id)
      })
      updateSourcesSelectedCount()
    })
    $sel('srcFormType').addEventListener('change', syncFormTypeHint)
    on('btnSrcRefresh', () => { void loadSourcesData(true) })
    on('btnSrcSync', () => {
      if (srcBusy) return
      void (async () => {
        srcBusySet(true)
        srcNote('正在同步所有参与同步的来源（含 TCP/TLS 轻量校验）…')
        try {
          const r = await window.cfpilot.sourcesSync([])
          if (!r.ok) throw new Error(r.error || '同步失败')
          const os = r.report ? r.report.outcomes : []
          const ok = os.filter((o) => o.ok).length
          srcNote('同步完成：' + ok + '/' + os.length + ' 个源成功，池内 ' + (r.report ? r.report.poolCandidates : 0) + ' 条')
          await loadSourcesData(true)
        } catch (err) {
          srcNote('同步失败：' + srcErr(err), true)
        } finally { srcBusySet(false) }
      })()
    })
    on('btnSrcFormSave', upsertDraft)
    on('btnSrcFormClear', clearSourceForm)
    on('btnSrcConfigSave', () => { void saveSourceConfig() })
    on('btnSrcSelectAll', () => {
      filteredCandidates()
        .slice((srcPage - 1) * SRC_PAGE_SIZE, srcPage * SRC_PAGE_SIZE)
        .forEach((c) => srcSelected.add(c.key))
      renderPool()
    })
    on('btnSrcDisable', () => { void updateSelected('disable') })
    on('btnSrcEnable', () => { void updateSelected('enable') })
    on('btnSrcDelete', () => { void updateSelected('delete') })
    on('btnSrcExportTxt', () => exportPool('txt'))
    on('btnSrcExportCsv', () => exportPool('csv'))
    on('btnSrcPrev', () => { if (srcPage > 1) { srcPage--; renderPool() } })
    on('btnSrcNext', () => { srcPage++; renderPool() })

    ;['srcFilterText', 'srcFilterStatus', 'srcFilterFamily', 'srcFilterSource', 'srcSort'].forEach((id) => {
      const el = document.getElementById(id)
      if (!el) return
      el.addEventListener('input', () => { srcPage = 1; renderPool() })
      el.addEventListener('change', () => { srcPage = 1; renderPool() })
    })
    $text('srcSourcesBody').addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button[data-src-act]') as HTMLElement | null
      if (btn) void sourceAction(btn.dataset.srcAct!, btn.dataset.srcId!)
    })
    $text('srcSourcesBody').addEventListener('change', (e) => {
      const box = e.target as HTMLInputElement
      const id = box.dataset.srcKey
      if (!id) return
      if (box.checked) srcSelectedSources.add(id)
      else srcSelectedSources.delete(id)
      updateSourcesSelectedCount()
    })
    $text('srcPoolBody').addEventListener('change', (e) => {
      const box = e.target as HTMLInputElement
      const key = box.dataset.srcKey
      if (!key) return
      if (box.checked) srcSelected.add(key)
      else srcSelected.delete(key)
    })
    const checkAll = document.getElementById('srcPoolCheckAll') as HTMLInputElement | null
    checkAll?.addEventListener('change', () => {
      filteredCandidates()
        .slice((srcPage - 1) * SRC_PAGE_SIZE, srcPage * SRC_PAGE_SIZE)
        .forEach((c) => { if (checkAll.checked) srcSelected.add(c.key); else srcSelected.delete(c.key) })
      renderPool()
    })
  }

  document.addEventListener('DOMContentLoaded', async () => {
    bindSourcesPage()
    // 内核版本下拉框：**按需**拉取（不联网也能部署，只是只有「最新」一项）。
    const kernelSelEl = document.getElementById('deployKernelVersion') as HTMLSelectElement | null
    if (kernelSelEl) {
      kernelSelEl.addEventListener('mousedown', () => { void loadKernelOptions() })
      kernelSelEl.addEventListener('focus', () => { void loadKernelOptions() })
    }
    document.getElementById('nav')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button[data-page]') as HTMLElement | null
      if (btn) switchPage(btn.dataset.page!)
    })
    document.getElementById('btnClearLog')!.addEventListener('click', (e) => {
      e.stopPropagation()
      $('logBox').innerHTML = ''
    })

    // 日志栏折叠：点标题条切换
    const logPanel = $('logPanel')
    const logHead = $('logHead')
    const appBody = document.getElementById('appBody')!
    const btnLogDock = document.getElementById('btnLogDock') as HTMLButtonElement | null

    /**
     * 日志栏停靠位置：底部（默认）/ 右侧。
     *
     * 两种位置共用同一个 #logPanel，切位置只给 .body 加/去 log-right，
     * 由 CSS 把 .body 的主轴从纵向改成横向。位置记在 localStorage，下次打开保持。
     */
    type LogDock = 'bottom' | 'right'
    const logDockKey = 'cfpilot.logPosition'
    let logDock: LogDock = 'bottom'

    const applyLogDock = (dock: LogDock): void => {
      logDock = dock
      appBody.classList.toggle('log-right', dock === 'right')
      if (btnLogDock) {
        btnLogDock.textContent = dock === 'right' ? '底部' : '右侧'
        btnLogDock.title = dock === 'right' ? '把日志栏移到底部' : '把日志栏移到页面右侧'
      }
    }

    try {
      if (localStorage.getItem(logDockKey) === 'right') applyLogDock('right')
    } catch {
      /* localStorage 不可用就用默认底部 */
    }

    if (btnLogDock) {
      btnLogDock.addEventListener('click', (e) => {
        e.stopPropagation()
        const next: LogDock = logDock === 'right' ? 'bottom' : 'right'
        applyLogDock(next)
        try {
          localStorage.setItem(logDockKey, next)
        } catch {
          /* 存不了就算了 */
        }
      })
    }

    /**
     * 折叠 / 展开日志面板。
     *
     * 折叠后高度是 auto（只剩标题条），展开后高度由 CSS 的 --log-ratio 决定。
     * 两者互不干扰，所以这里只切 class。
     */
    logHead.addEventListener('click', () => {
      const collapsed = logPanel.classList.toggle('collapsed')
      logHead.title = collapsed ? '点击展开日志' : '点击折叠日志'
    })

    /* 日志区拖拽调高 / 调宽                                             */

    /**
     * 拖动日志面板边缘调整尺寸。
     *
     * 第一版用 CSS `resize: vertical`，它把高度写成**内联固定 px**，
     * 因此在 2K / 1080P / 缩放窗口后全部错位：
     *   - 2K 折叠后标题条只露一半
     *   - 1080P 展开后溢出窗口下沿，日志看不见
     *
     * 现在拖拽时算的是 **占视口的比例**：
     *   - 底部停靠：高度比例 0.15 ~ 0.75，存进 --log-ratio
     *   - 右侧停靠：宽度比例 0.15 ~ 0.6，存进 --log-w-ratio
     * 两个方向各存各的比例，切位置不会互相干扰。
     *
     * 好处：
     *   - 换分辨率 / 缩放窗口时比例不变，永远不越界
     *   - 百分比有上下限钳制，内容区始终保留可读空间
     *   - 不存在内联 px，CSS 是唯一真相
     */
    const logRatioKey = 'cfpilot.logRatio'
    const logWidthRatioKey = 'cfpilot.logWidthRatio'
    const RATIO_MIN = 0.15
    const RATIO_MAX = 0.75
    const WIDTH_RATIO_MAX = 0.6

    const clampRatio = (ratio: number, max: number): number =>
      Math.min(max, Math.max(RATIO_MIN, ratio))

    /** 应用高度比例到 CSS 变量（并做边界钳制） */
    const applyLogRatio = (ratio: number): void => {
      logPanel.style.setProperty('--log-ratio', String(clampRatio(ratio, RATIO_MAX)))
    }

    /** 应用宽度比例到 CSS 变量（并做边界钳制） */
    const applyLogWidthRatio = (ratio: number): void => {
      logPanel.style.setProperty('--log-w-ratio', String(clampRatio(ratio, WIDTH_RATIO_MAX)))
    }

    // 恢复上次拖拽的比例
    try {
      const saved = Number(localStorage.getItem(logRatioKey))
      if (Number.isFinite(saved) && saved > 0) {
        applyLogRatio(saved)
      }
      const savedW = Number(localStorage.getItem(logWidthRatioKey))
      if (Number.isFinite(savedW) && savedW > 0) {
        applyLogWidthRatio(savedW)
      }
    } catch {
      /* localStorage 不可用就忽略，用默认值 */
    }

    const resizer = document.getElementById('logResizer')

    if (resizer) {
      let dragging = false
      let startX = 0
      let startY = 0
      let startSize = 0

      const onMove = (e: MouseEvent): void => {
        if (!dragging) return
        if (logDock === 'right') {
          // 向左拖（x 变小）→ 日志栏变宽
          const delta = startX - e.clientX
          const usable = Math.max(240, window.innerWidth - 80)
          applyLogWidthRatio((startSize + delta) / usable)
        } else {
          // 向上拖（y 变小）→ 日志变高
          const delta = startY - e.clientY
          const usable = Math.max(200, window.innerHeight - 110)
          applyLogRatio((startSize + delta) / usable)
        }
      }

      const onUp = (): void => {
        if (!dragging) return
        dragging = false
        logPanel.classList.remove('resizing')
        document.body.classList.remove('resizing-log', 'resizing-log-x')
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
        // 记住这次的比例
        try {
          if (logDock === 'right') {
            const curW = parseFloat(logPanel.style.getPropertyValue('--log-w-ratio'))
            if (Number.isFinite(curW)) localStorage.setItem(logWidthRatioKey, String(curW))
          } else {
            const cur = parseFloat(logPanel.style.getPropertyValue('--log-ratio'))
            if (Number.isFinite(cur)) localStorage.setItem(logRatioKey, String(cur))
          }
        } catch {
          /* 存不了就算了 */
        }
      }

      resizer.addEventListener('mousedown', (e) => {
        // 折叠状态下不允许拖（没内容可拖）
        if (logPanel.classList.contains('collapsed')) return
        e.preventDefault()
        e.stopPropagation()
        dragging = true
        startX = e.clientX
        startY = e.clientY
        // 起点尺寸取当前日志容器的真实宽 / 高
        const box = document.getElementById('logBox')
        if (box) {
          const rect = box.getBoundingClientRect()
          startSize = logDock === 'right' ? rect.width : rect.height
        } else {
          startSize = logDock === 'right' ? 280 : 180
        }
        logPanel.classList.add('resizing')
        document.body.classList.add(logDock === 'right' ? 'resizing-log-x' : 'resizing-log')
        window.addEventListener('mousemove', onMove)
        window.addEventListener('mouseup', onUp)
      })

      // 双击手柄 = 恢复默认尺寸
      resizer.addEventListener('dblclick', (e) => {
        e.preventDefault()
        e.stopPropagation()
        if (logDock === 'right') {
          applyLogWidthRatio(0.28)
          try {
            localStorage.removeItem(logWidthRatioKey)
          } catch {
            /* 忽略 */
          }
        } else {
          applyLogRatio(0.28)
          try {
            localStorage.removeItem(logRatioKey)
          } catch {
            /* 忽略 */
          }
        }
      })
    }

    /**
     * 兜底：极端情况下（窗口被拖得极矮）保证标题条仍可见。
     *
     * 仅底部停靠需要（右侧时标题条纵向撑满，不存在被挤出视口的问题）。
     * 若标题条底部超出视口，就强制折叠（折叠后高度 auto，必然可见）。
     */
    const ensureLogHeadVisible = (): void => {
      if (logDock === 'right') return
      const rect = logHead.getBoundingClientRect()
      if (rect.bottom > window.innerHeight + 1) {
        logPanel.classList.add('collapsed')
        logHead.title = '点击展开日志'
      }
    }
    window.addEventListener('resize', ensureLogHeadVisible)
    ensureLogHeadVisible()

    /**
     * 初始化各步骤**互相隔离**。
     *
     * ## 为什么必须这样写
     *
     *     await refreshProfiles()
     *     await refreshCredState()
     *     renderKvOptions()
     *     void initCountryControls()   ← 前面任何一步抛异常，这行永远不执行
     *
     * 用户在 Go 版里遇到的现象是「机房国家列表一直停在『正在加载国家列表…』」，
     * 但后端接口实测返回的国家目录完全正常 ——
     * 说明**初始化在某一步中断了**，后面的国家选择器初始化根本没被调用。
     *
     * 任何一个可选功能（账户列表、凭据状态、KV 列表、国家列表）出问题，
     * 都不应该拖累其它功能。所以每步各自 try/catch 独立执行。
     */
    const runStep = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
      try {
        await fn()
      } catch (err) {
        // 只记录，不中断后续步骤
        console.error(`[cfpilot] 初始化步骤「${name}」失败：`, err)
        log(`初始化「${name}」失败：${err instanceof Error ? err.message : String(err)}`, 'warn')
      }
    }

    // ⚠️ 每个 bind 都要**独立兜底**。
    //
    // 账户列表与凭据状态是在所有 bind 之后才加载的（见本函数末尾的
    // `runStep('账户列表', refreshProfiles)`）。只要前面任何一个 bind 抛错，
    // 后面的加载就全部不执行 —— 表现是「凭据页的账户列表空了、要重新添加令牌」，
    // 而磁盘上的凭据其实完好。这里逐个 try/catch：一处坏掉不影响其余，
    // 也不影响最终的数据加载。
    const safeBind = (name: string, fn: () => void): void => {
      try {
        fn()
      } catch (err) {
        log(
          '界面初始化「' + name + '」失败：' + (err instanceof Error ? err.message : String(err)),
          'err'
        )
      }
    }

    // ⚠️ 先装全局兜底，再绑各个模块。
    //
    // 顺序很要紧：兜底要在**任何**模块绑定之前就位 ——
    // 否则绑定阶段抛出的错误会漏出去。
    installGlobalErrorHandlers()
    applyCapabilities()

    safeBind('账户', bindProfiles)
    safeBind('运行时状态', bindRuntime)
    safeBind('凭据', bindCredentials)
    safeBind('部署', bindDeploy)
    safeBind('部署页签', bindDeploySubtabs)
    safeBind('盲中继/云监测台', bindEdge)
    safeBind('组网', bindMesh)
    safeBind('链式代理', bindChain)
    safeBind('优选', bindScan)
    safeBind('优选页签', bindScanSubtabs)
    safeBind('定时优选任务', bindScheduledTasks)
    safeBind('表格拖曳', bindTableResizers)
    safeBind('候选来源', bindCandidateSource)
    safeBind('反代优选', bindRelay)
    safeBind('家宽优选', bindResidential)
    safeBind('优选历史', bindHistory)
    safeBind('实验性设置', bindExperimental)
    safeBind('自适应对照', bindAdaptiveEffect)
    safeBind('用量', bindUsage)
    safeBind('日志', bindLogs)
    safeBind('更新', bindUpdater)
    safeBind('回填', bindPush)

    // 切到「日志」页时自动加载一次。
    //
    // 赋值给前面声明的可空引用（与 autoCheckOnAbout 同一套做法）：
    // switchPage 定义在前面，这里赋的值它能直接用。
    autoLoadLogs = () => {
      // 已经加载过就不重复拉 —— 用户可能正在读日志内容，
      // 每次切页都重拉会把滚动位置顶回底部。
      if (logsLoaded) return
      void loadLogs()
    }

    /**
     * 托盘菜单跳转。
     *
     * 托盘点「检查部署更新」会打开 `?t=<令牌>&page=deploy`，
     * 界面读到 `page` 参数就切到对应页签 ——
     * 这样用户点完托盘菜单，落地时已经在正确的页面上，
     * 而不是停在「Cloudflare 凭据」页再自己找。
     */
    const pageParam = new URLSearchParams(location.search).get('page')
    if (pageParam) {
      const valid = ['cred', 'deploy', 'scan', 'sources', 'about', 'logs']
      if (valid.includes(pageParam)) {
        switchPage(pageParam)
        log('已跳转到「' + pageParam + '」页')
      }
    }

    await runStep('账户列表', refreshProfiles)
    await runStep('凭据状态', refreshCredState)
    await runStep('KV 选项', () => {
      renderKvOptions()
    })
    // 国家选择器：不 await，避免拖慢界面；加载失败也不影响优选
    void runStep('国家选择器', initCountryControls)
    // 若后台正在跑优选（如刷新页面、关闭重开窗口或托盘一键优选），启动时自动恢复进度条
    void runStep('优选进度状态', restoreScanProgressFromServer)

    log('CFPilot GUI 已就绪')
    log('凭据只保存在本机，不会上传')

    // 启动时「当前使用」已有选中账户 → 自动检测实例并按个数自动选 KV
    //
    // 用户要求（2026-10-29）：点「检测账号」或者在「当前使用」里选中账户时，
    // 都要自动探测有没有 CFPilot 实例，唯一实例直接选中并保存。
    // 这一条不能 await —— 它要打 Cloudflare API，慢的时候会拖住界面首屏。
    void (async () => {
      try {
        if (hasActiveToken()) await detectAccountAndGuide()
      } catch {
        /* 启动期检测失败不影响其它功能，用户可手点「检测账号」重试 */
      }
    })()

    // 按构建变体显示组网入口：普通版隐藏「组网」页签与 mesh 教程，+mesh 版显示。
    // 复用启动时的那一次 /api/mesh/enabled 探测，普通版不再多发一条请求。
    void meshVariantReady.then((enabled) => {
      const navBtn = document.querySelector('#nav button[data-page="mesh"]') as HTMLElement | null
      if (navBtn) navBtn.hidden = !enabled
      const notice = document.getElementById('meshNotice')
      const content = document.getElementById('meshContent')
      if (notice) notice.hidden = enabled
      if (content) content.hidden = !enabled
      const meshTutorial = document.getElementById('tutorialMesh')
      if (meshTutorial) meshTutorial.hidden = !enabled
      const fillBtn = $('btnFillMeshConfig')
      // 「填入组网配置」仅 +mesh 版有意义（普通版部署盲中继也不组网）
      if (fillBtn && !enabled) fillBtn.hidden = true
      // 「组网入口」页签同理由：普通版没有 /api/mesh/relay-scan
      const meshScanTab = document.querySelector(
        'button[data-scan-tab="mesh"]'
      ) as HTMLElement | null
      if (meshScanTab) meshScanTab.hidden = !enabled
    })
  })
})()











