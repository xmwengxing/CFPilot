/**
 * Pages 双项目部署（控制面 + 数据面）
 *
 * ## 背景
 *
 * 真机复现：合并包部署到 Pages，第一次成功、第二次
 * `HTTP 400 / 8000119 Your Pages project has been blocked`。
 * 拆成两个项目后两边都能原地更新。
 *
 * ⚠️ 这不是「Cloudflare 要求拆分」的结论，而是**当前唯一实测可用的安排**。
 * Cloudflare 未说明具体触发原因，因此不能断定是哪段代码、哪条规则导致的。
 * 详见 AGENTS.md §1.13（Cloudflare 网段目标只能靠反代入口打通）。
 *
 * ## 部署形态
 *
 *   ┌─────────────┐      ┌─────────────┐
 *   │ 控制面 Pages │      │ 数据面 Pages │
 *   │ 面板/订阅/探针│      │ VLESS/Trojan │
 *   │ 无 sockets   │      │ 数据面 │
 *   └──────┬──────┘      └──────┬──────┘
 *          └────── 共用同一 KV ──┘
 *
 *   控制面通过 DATA_HOST 环境变量知道数据面域名，
 *   生成订阅时用它作为节点地址（sni/host）。
 *
 * ## 硬性顺序
 *
 * 建项目 → 设变量/绑 KV → 最后才部署。
 * Pages 的绑定与变量只对**之后的**部署生效，先部署再配置等于白配。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  CloudflareClient,
  CloudflareError,
  type CloudflareZone,
  type PagesDeployment,
  type PagesDeploymentConfig,
  type ScriptBinding,
} from './cf-api'
import {
  deleteWorkersDataPlane,
  deployWorkersDataPlane,
  findNodeHostClash,
  preflightWorkersDataPlane,
  type DataPlaneMode,
} from './workers-deploy'
import {
  DataHostError,
  describeDomainReadiness,
  ensurePagesDomainBinding,
  normalizeDataHost,
  pollDataDomainReady,
  resolveDataHostZone,
  type DomainReadiness,
} from './domain'
import { randomPanelPath, randomPassword, randomWorkerName, randomWsPath } from './utils'
import {
  extractBuildVersion,
  loadBuiltinBundle,
  loadKernelBundle,
  loadKernelPin,
  normalizeKernelPin,
} from './kernel-remote'
import { compareSemver } from '../shared/version-util'
import { VERSION } from '../shared/version'

export interface PagesSplitDeployOptions {
  token: string
  accountId: string
  /** KV 命名空间 ID（两个项目共用） */
  kvNamespaceId: string
  /** 控制面 Pages 项目名 */
  controlProject: string
  /** 数据面 Pages 项目名 */
  dataProject: string
  /** 面板访问路径，如 /p-a1b2c3 */
  panelPath: string
  /** 面板密码 */
  panelPassword: string
  /** VLESS UUID */
  uuid: string
  /** Trojan 密码 */
  trojanPassword: string
  /** WS 路径（不含前导斜杠） */
  wsPath: string
  /** 是否启用 Trojan */
  enableTrojan: boolean
  /** 是否启用 XHTTP */
  enableXhttp: boolean
  /**
   * 数据面部署形态。
   *
   * - `pages`（默认）：数据面也是一个 Pages 项目，可选用自定义域名。
   * - `workers`：数据面是一个 Worker，**必须**绑定自定义域名；
   *   workers.dev 生产域名会被平台阻断，不作为节点域名。
   *
   * 不传 = 沿用部署清单里记录的形态（没有清单则 `pages`）。
   */
  dataPlaneMode?: DataPlaneMode
  /**
   * 数据面节点域名（两种形态都支持）。
   *
   * - Workers 模式：**必填**（首次部署）。工具会真实绑定并轮询确认，
   *   绝不会静默回落到 workers.dev。
   * - Pages 模式：可选。留空时沿用项目已有自定义域名，没有就用 `<project>.pages.dev`。
   *
   * 绑定成功后写进控制面 `DATA_HOST`，订阅里的节点 sni/host 用它。
   */
  dataHost?: string
  /**
   * 域名生效确认的轮询预算（可选）。
   *
   * 默认按计划文档的退避表轮询到 180 秒；每轮只做只读检查，
   * 超时会写 `domain-pending` 清单，重跑同一 KV 从确认阶段继续。
   */
  domainWait?: { timeoutMs?: number; scheduleMs?: number[] }
  /** 扫描令牌（可选） */
  scannerToken?: string
  /**
   * 部署模式。
   *   - 'auto'      ：读 KV 清单自动判断（有清单=更新，无清单=首次）
   *   - 'fresh'     ：强制首次部署，忽略清单
   *   - 'update'    ：强制更新部署，沿用 KV 里的 UUID / 路径 / 密码
   */
  mode?: 'auto' | 'fresh' | 'update'
  /**
   * 更新部署时是否沿用已有凭据（UUID / WS 路径 / Trojan 密码 / 面板密码）。
   * 默认 true —— 否则用户每次更新都要在客户端改一遍订阅地址。
   */
  keepCredentials?: boolean
  /**
   * 出站前是否自动 DoH 解析优选 IP（注入 `RESOLVE_PREFERRED`）。
   *
   * 默认 true（内核侧也是 true）。设为 false 可关闭自动解析，
   * 只用手工配置的优选 IP —— 适合不希望产生额外 DoH 请求的场景。
   */
  resolvePreferred?: boolean
  /**
   * 线上版本与本地一致时跳过部署。
   * 默认 true。传 false 可强制重新部署。
   */
  skipSameVersion?: boolean
  /**
   * 明知会覆盖他人 KV 仍然继续。
   *
   * 默认 false。归属校验失败时（该 KV 属于另一个 CFPilot 实例，
   * 或疑似旧版第三方 项目）会中止部署；只有显式传 true 才继续。
   */
  force?: boolean
  /** 本地产物的构建版本（用于版本比对；不传则不做版本跳过） */
  localBuild?: string
  /** 部署完成后的等待与轮询配置 */
  wait?: { timeoutMs: number; intervalMs: number }
  /** 覆盖 API 地址（测试用；生产环境不要传） */
  apiBase?: string
  /**
   * 覆盖内核产物内容（测试用；生产环境不传，从 dist/ 读取）。
   * 键为 control / data，值为对应 JS 源码。
   */
  bundles?: { control?: string; data?: string }
  /**
   * 本次部署所用的**内核版本**（semver）。
   *
   * 不传则由内核解析自动得出（远程内核取 Release 版本号，
   * 内置内核取应用版本）。只在调用方**自己提供**产物时需要显式指定。
   */
  kernelVersion?: string
  /**
   * 指定内核版本（回滚 / 钉版本）。
   *
   * 传了就**不再**按「通道 > Release > 内置」自动选版，直接用这一版：
   * 回滚的要义是退回旧版，自动选版只会把它又升回去。
   * 取值见 `normalizeKernelPin`；不传则保持原有的自动选版。
   */
  kernelPin?: string
  log?: (message: string) => void
}

export interface PagesSplitDeployResult {
  control: { name: string; subdomain: string; deploymentId?: string }
  data: { name: string; subdomain: string; deploymentId?: string }
  /** 实际生效的面板路径（更新模式下可能来自清单） */
  panelPath?: string
  /** 实际生效的 UUID */
  uuid?: string
  /** 实际生效的 WS 路径 */
  wsPath?: string
  /**
   * 实际生效的控制面面板密码。
   *
   * 首次部署时是随机生成的，不返回给调用方就只能自己去 KV 里翻 ——
   * GUI 曾因此部署成功后不显示密码。
   */
  panelPassword?: string
  warnings: string[]
  /** 部署是否完整成功；旧调用方未提供时按兼容语义视为成功。 */
  success?: boolean
  /** 部署阶段：ready = 完整成功；domain-pending = 数据面已发布、域名待生效 */
  phase?: 'ready' | 'domain-pending'
  /** 本次数据面节点域名（已绑定或待生效） */
  dataHost?: string
}

/**
 * KV 里的部署清单键。
 *
 * 记录本项目上次部署用的是哪些 Pages 项目、什么配置。
 * 更新部署时先读它，就能知道「同源项目」是哪两个，
 * 不需要用户记项目名，也不需要去猜。
 *
 * ⚠️ 一个 KV 命名空间 = 一个部署实例。清单是**单键**，
 * 因此同一个 KV 不能承载两个实例（见 assertKvOwnership）。
 */
export const MANIFEST_KEY = 'CFP_DEPLOY_MANIFEST'

export interface DeployManifest {
  /** 清单格式版本 */
  v: 1
  /** 部署该实例所用的 KV 命名空间 ID（自描述，便于排查） */
  kvNamespaceId?: string
  /** 控制面 Pages 项目名 */
  controlProject: string
  /** 数据面 Pages 项目名（可能因 8000119 换过名） */
  dataProject: string
  /** 控制面域名 */
  controlSubdomain: string
  /** 数据面域名 */
  dataSubdomain: string
  /**
   * 绑定在数据面上的**自定义域名**（如 `cfpilot.example.com`）。
   *
   * 为什么必须记：8000119 换名重建后项目名和 `*.pages.dev` 都会变，
   * 但自定义域名是用户资产、不会跟着变 —— 记下来才能在换名后
   * 自动把它迁到新项目（否则用户订阅里的地址全部失效）。
   */
  dataCustomDomain?: string
  /**
   * 部署阶段；旧清单没有这个字段 = `ready`（旧版本没有 pending 概念）。
   *
   * `domain-pending` 表示数据面脚本/项目已经发布、自定义域名已绑定，
   * 但 DNS / 证书 / HTTPS 还没确认通过，控制面**尚未发布**。
   * 重跑时直接进入只读确认，不重复上传脚本。
   */
  phase?: 'ready' | 'domain-pending'
  /** 控制面自定义域名（仅记录，便于状态检查展示；绑定由控制面项目自己维护） */
  controlCustomDomain?: string
  /**
   * 数据面部署形态；旧清单没有这个字段 = `pages`。
   *
   * 记它是为了「更新部署时识别形态是否被改过」——
   * 改了就要在新数据面上线后删掉旧的，否则账号里会同时留着一个
   * Pages 项目和一个 Worker，用户完全不知道哪个在生效。
   */
  dataPlaneMode?: DataPlaneMode
  /** 上次部署的构建版本 */
  build: string
  /**
   * 本次部署所用的内核版本（semver）；旧清单没有这个字段 = 未知。
   *
   * ## 为什么 build 指纹不够用
   *
   * build 指纹形如 `a946dfa-1f2e3d4c`（git 短 hash + 源码哈希），
   * 它是**精确**的，但**没有大小顺序** ——
   * 「线上 build ≠ 本地 build」只能说明「不一样」，
   * 说不清「谁更新」。
   *
   * semver 自带大小顺序，因此清单里要**同时**记两份：
   *   - build        → 判断「是不是同一份产物」
   *   - kernelVersion → 判断「谁更新」
   *
   * ⚠️ 读不到就写空串（语义 = 未知），**绝不写 "unknown"** ——
   * 假值会让「检查状态」显示「线上内核 unknown ≠ 本地 xxx」，用户看不懂。
   */
  kernelVersion?: string
  /** 上次部署时间（ISO） */
  at: string
  /** 创建时生成的凭据（更新时沿用，避免客户端订阅地址失效） */
  credentials: {
    panelPath: string
    panelPassword: string
    uuid: string
    trojanPassword: string
    wsPath: string
  }
}

/**
 * 读取部署清单。
 *
 * ## 返回值语义
 *
 *   - `null`：**只有「键确实不存在」**（404）才返回 null
 *   - 读取失败（403 / 500 / 网络异常）→ **抛错**
 *   - 清单存在但 JSON 损坏 → **抛错**（同样是「无法确认归属」）
 *
 * ⚠️ 之前这里 `catch { return null }` 把「读不到」与「不存在」混为一谈：
 * 于是归属判定在「Token 没权限」「网络断了」时会误判成「这个 KV 里没有清单」
 * → verdict 落到 `empty`（**不阻断**）→ 继续建项目、写 KV。
 *
 * 「读不到 = 无法确认 = 不可放行」是硬约束（见 inspectKvOwnership）。
 */
export async function readManifest(
  client: CloudflareClient,
  accountId: string,
  namespaceId: string
): Promise<DeployManifest | null> {
  // getKvValue 只把 404（键不存在）当 null，其余错误一律抛出
  const raw = await client.getKvValue(accountId, namespaceId, MANIFEST_KEY)
  if (raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw new Error(
      `读取 KV 失败（无法确认归属）：部署清单 ${MANIFEST_KEY} 不是合法 JSON` +
        `（${err instanceof Error ? err.message : String(err)}）`
    )
  }
  const manifest = parsed as DeployManifest
  return manifest && manifest.v === 1 ? manifest : null
}

/**
 * 列出账号下所有「由 CFPilot 部署」的 KV 命名空间。
 *
 * 用于「一个账号跑多个 CFPilot 实例」的场景：每个实例一个 KV，
 * 靠清单键识别归属，而不是靠命名空间标题猜测。
 *
 * ⚠️ 单个命名空间的清单读不出来（403 / 网络）时**跳过**它，
 * 不让一个坏命名空间毁掉整个列表 —— 但这也意味着列表可能不完整，
 * 调用方要能接受这一点。
 */
export async function listCfPilotNamespaces(
  client: CloudflareClient,
  accountId: string
): Promise<Array<{ id: string; title: string; manifest: DeployManifest }>> {
  const namespaces = await client.listKvNamespaces(accountId)
  const out: Array<{ id: string; title: string; manifest: DeployManifest }> = []
  for (const ns of namespaces) {
    let manifest: DeployManifest | null = null
    try {
      manifest = await readManifest(client, accountId, ns.id)
    } catch {
      // 读不到 → 这个命名空间的状态未知，跳过（不假装它「不是本项目的实例」）
      continue
    }
    if (manifest) out.push({ id: ns.id, title: ns.title, manifest })
  }
  return out
}

/** 写入部署清单 */
async function writeManifest(
  client: CloudflareClient,
  accountId: string,
  namespaceId: string,
  manifest: DeployManifest
): Promise<void> {
  try {
    await client.setKvValue(accountId, namespaceId, MANIFEST_KEY, JSON.stringify(manifest))
  } catch {
    /* 清单写失败不影响部署本身，只影响下次更新识别 */
  }
}

/**
 * KV 命名空间的归属判定结果。
 *
 * - `empty`　　完全空的命名空间，可用
 * - `owned`　　含清单且属于目标实例 → 可原地更新
 * - `occupied` 含清单但属于**另一个**实例 → 越界，必须拒绝
 * - `foreign`　含其他项目的 `config` 键 → 已被占用，**必须拒绝**
 * - `stale`　含 CFPilot 的 `CONFIG` 键但没有清单 → 残留配置
 *
 * ## ⚠️ `foreign` 为什么从「只提醒」改成「阻断」
 *
 * CFPilot 早已是**纯自研数据面**（vendor 于 完全移除）。
 * 继续往已被其他项目使用的 KV 里部署会带来三个问题：
 *
 *   1. **共享配额**：对方的用量与本实例互相挤占，两边都可能被限流；
 *   2. **语义污染**：旧版原版会按它自己的 schema 读写部分键，
 *      与本实例的大写 `CONFIG` 并存会让排查变得极其困难；
 *   3. **用户预期**：旧提示是「可以共存」，用户会以为安全，
 *      实际两个项目在同一命名空间上互相影响。
 *
 * 因此现在**一律阻断**，要求为 CFPilot 单独建 KV。
 * 这与「纯自研、不与任何第三方共用命名空间」的项目定位一致。
 */
export type KvOwnership = 'empty' | 'owned' | 'occupied' | 'foreign' | 'stale'

export interface KvOwnershipInfo {
  verdict: KvOwnership
  /** 占用者的清单（occupied / owned 时有值） */
  manifest: DeployManifest | null
  /** 判定依据的人话描述 */
  detail: string
  /** 是否会阻断部署 */
  blocking: boolean
}

/**
 * 「无法确认 KV 归属」时的判定结果。
 *
 * ⚠️ **不能落到 `empty`** —— 那等于「归属确认通过」，部署会继续建项目、写 KV。
 *
 * 归到 `occupied` 是因为它本来就是**阻断**语义（AGENTS.md §1.3 的五个分支里，
 * `occupied` 与 `foreign` / `stale` 一样是「必须拒绝」的一类）。
 * 这里**不新增第六个分支**：五个分支必须与两个 GUI 版本完全一致。
 *
 * detail 里带上原始原因（权限 / 网络 / 清单损坏），用户才知道该做什么。
 */
function unableToConfirm(err: unknown): KvOwnershipInfo {
  const reason = err instanceof Error ? err.message : String(err)
  return {
    verdict: 'occupied',
    manifest: null,
    detail: `无法确认 KV 归属（${reason}）—— 请检查 Token 权限与网络后重试`,
    blocking: true,
  }
}

/**
 * 内核会在 KV 里写的键名（用于「这个命名空间是本项目的」判定）。
 *
 * ## 为什么按键名集合判定，而不是只探测两个键
 *
 * 早前只探测小写 `config` 与大写 `CONFIG` 两个键，于是**任何用别的键名的
 * 第三方实现都会被判成「空命名空间」**（可通过）—— 用户账号里已经有别的
 * 面板项目占着的 KV 会在界面里显示为「空命名空间，可用于部署」,
 * 一部署就把对方的配置覆盖掉（对方的键还在，但自己的 CONFIG/凭据写进去了，
 * 两边互相干扰，且用户完全看不出发生了什么）。
 *
 * 现在靠**键名集合**判定：本项目自己的键是固定集合，不在集合里的键
 * 就是别的项目留下的痕迹。
 */
const CFPILOT_KV_KEYS: ReadonlySet<string> = new Set([
  'CONFIG',
  'LOCAL_PREFERRED_IPS',
  'SCANNER_TOKEN',
  'POOL_DOMAIN_LIBRARY',
  'ROUTE_PROFILE',
  'PANEL_PATH',
  'ADMIN_PW_HASH',
  'ADMIN_PW_PLAIN',
  'SUB_TOKEN_SECRET',
  MANIFEST_KEY,
])

/** 带前缀的本项目键（会话 / 一次性令牌） */
const CFPILOT_KV_KEY_PREFIXES: readonly string[] = ['SESSION:', 'ONETIME:']

function isCfPilotKvKey(key: string): boolean {
  return CFPILOT_KV_KEYS.has(key) || CFPILOT_KV_KEY_PREFIXES.some((p) => key.startsWith(p))
}

/**
 * 探测 KV 命名空间的归属。
 *
 * ## 为什么必须探测而不是靠字段值猜
 *
 * KV 里的键是**全局平铺**的，没有实例前缀。判断「这个 KV 属于谁」
 * 唯一可靠依据是**清单键**（由 CFPilot 自己写入）。
 * 标题、UUID、路径等字段值都不具备唯一性，不能作为归属依据。
 *
 * @param controlProject 本次要部署的控制面项目名；用于判断清单是否属于本次目标
 */
export async function inspectKvOwnership(
  client: CloudflareClient,
  accountId: string,
  namespaceId: string,
  controlProject: string
): Promise<KvOwnershipInfo> {
  // ⚠️ **读不到 ≠ 不存在**。
  //
  // 失败（403 / 500 / 网络异常）时**绝不能**落到 `empty` ——
  // 那等于「归属确认通过」，于是会去建项目、写 KV，
  // 产出孤儿 Pages 项目与半成品实例。
  //
  // ⚠️ 五分支语义（AGENTS.md §1.3）保持不变：empty / owned / occupied /
  // foreign / stale —— 两个 GUI 版本与 CLI 完全一致，不新增第六个分支。
  let keys: string[]
  try {
    keys = await client.listKvKeys(accountId, namespaceId)
  } catch (err) {
    return unableToConfirm(err)
  }

  if (keys.length === 0) {
    return { verdict: 'empty', manifest: null, detail: '空命名空间', blocking: false }
  }

  // 有清单键才去读值 —— 少一趟 API 往返，也不会把别人的大键读回来
  if (keys.includes(MANIFEST_KEY)) {
    let manifest: DeployManifest | null
    try {
      manifest = await readManifest(client, accountId, namespaceId)
    } catch (err) {
      return unableToConfirm(err)
    }
    if (!manifest) {
      // 清单键在但读不出合法 JSON：状态未知，不可放行
      return unableToConfirm(new Error(`部署清单 ${MANIFEST_KEY} 内容无效`))
    }
    if (manifest.controlProject === controlProject) {
      return {
        verdict: 'owned',
        manifest,
        detail: `已由 CFPilot 部署（控制面 ${manifest.controlProject} / 数据面 ${manifest.dataProject}）`,
        blocking: false,
      }
    }
    return {
      verdict: 'occupied',
      manifest,
      detail: `已被另一个 CFPilot 实例占用（控制面 ${manifest.controlProject} / 数据面 ${manifest.dataProject}，部署于 ${manifest.at}）`,
      blocking: true,
    }
  }

  // 没有清单：按键名判断是谁的
  if (keys.some(isCfPilotKvKey)) {
    return {
      verdict: 'stale',
      manifest: null,
      detail: '含 CFPilot 的配置键但没有部署清单（残留配置，可能是清单被删或手工写入）',
      blocking: true,
    }
  }

  // 有键，但不是本项目的任何键 —— 被别的项目占着（不能写入）
  const sample = keys.slice(0, 4).join(', ')
  return {
    verdict: 'foreign',
    manifest: null,
    detail: `含其它项目的键（${sample}${keys.length > 4 ? ` 等 ${keys.length} 个` : ''}），该命名空间正被别的项目使用`,
    // ⚠️ 阻断：
    // CFPilot 已是纯自研数据面，不再与其他项目共存于同一 KV。
    // 理由见上方 KvOwnership 的注释（配额共享 / 语义污染 / 用户预期）。
    blocking: true,
  }
}

/**
 * 部署前的归属校验：**越界写入一律中止**。
 *
 * ## 为什么不能只警告
 *
 * CFPilot 的内核读取 KV 里的全局键（`CONFIG` / `PANEL_PATH` / `SESSION:*` …）。
 * 往不属于自己的命名空间里写这些键，等于**直接改坏别人的线上项目**：
 * 别人的订阅会指向错误的 UUID、面板路径与密码会被覆盖、会话可跨实例复用。
 * 这类损失事后极难清理，必须在写入前拦住。
 *
 * @param force 明确知晓后果仍然继续（仅对 `occupied` / `stale` 生效）
 */
export async function assertKvOwnership(
  client: CloudflareClient,
  accountId: string,
  namespaceId: string,
  options: {
    controlProject: string
    mode: 'auto' | 'fresh' | 'update'
    force?: boolean
    log?: (m: string) => void
  }
): Promise<KvOwnershipInfo> {
  const log = options.log ?? (() => {})
  const info = await inspectKvOwnership(client, accountId, namespaceId, options.controlProject)

  if (info.verdict === 'owned') {
    log(`· KV 归属校验通过：${info.detail}`)
    return info
  }

  if (info.verdict === 'foreign') {
    // ⚠️ 阻断：CFPilot 是纯自研数据面，不与其他项目共用 KV。
    // 即使加 --force / 勾选「强制」也**不允许**继续 —— 这是硬约束，
    // 因为共存会让两个项目在同一命名空间上互相影响（配额、schema、排查难度），
    // 而用户往往意识不到。要部署就换一个干净的 KV。
    throw new Error(
      `该 KV 命名空间${info.detail}。\n` +
        '  CFPilot 的数据面已完全自研，不再与其他项目共用同一命名空间。\n' +
        '  → 请为 CFPilot 新建一个独立的 KV（GUI：重新部署时会自动建；CLI：--new-kv）。\n' +
        '  → 此判定不可用「强制」绕过。'
    )
  }

  if (info.verdict === 'empty') {
    log(`· KV 归属校验通过：${info.detail}`)
    return info
  }

  const message =
    info.verdict === 'occupied'
      ? `该 KV 命名空间已被另一个 CFPilot 实例占用：${info.detail}。\n` +
        '  一个 KV 命名空间只能承载一个 CFPilot 部署实例（内核的 KV 键全局平铺，无实例前缀）。\n' +
        '  → 请改用其他 KV 命名空间（GUI：全新部署会自动建；CLI：--new-kv）。'
      : `该 KV 命名空间${info.detail}。\n` +
        '  → 继续部署会覆盖其中的既有配置。\n' +
        '  → 如需本次部署独占，请用独立 KV（GUI：全新部署会自动建；CLI：--new-kv）。'

  if (!options.force) {
    throw new Error(message)
  }
  log(`⚠ ${message}\n  ⚠ 已指定强制覆盖，继续执行——原实例的配置将被本次部署改写。`)
  return info
}

/**
 * 旧默认资源值的迁移（部署时一次性）。
 *
 * ## 为什么部署时做，而不是内核读配置时做
 *
 * 配置优先级是 `KV > 环境变量 > 默认值`。老部署的 KV 里**已经显式存了**
 * `dataBudgetMB: 0` / `relayRedialMax: 4`（那是旧版本的默认值），
 * 于是改成新默认值后，老用户读到的仍是旧值 —— 新默认对他们是无效的。
 *
 * 迁移必须放在部署里：部署本来就「读一次 CONFIG、写一次 CONFIG」，
 * 不会多花 KV 写配额；而把它放进内核的读路径，就变成 AGENTS §2.2.F
 * 明令禁止的「读不到/读到旧值就写回」——陈旧读会反复触发写，吃光配额。
 *
 * ## 边界
 *
 * - 只迁移**恰好等于旧默认值**的项：用户改成别的值（如 1024）一律尊重；
 * - 键**不存在**时不动：内核新默认值自然会生效；
 * - 迁移结果会打一行日志，用户知道发生了什么、也能在面板改回去。
 */
export const LEGACY_RESOURCE_DEFAULTS: ReadonlyArray<{
  field: 'dataBudgetMB' | 'relayRedialMax'
  legacy: number
  next: number
}> = [
  { field: 'dataBudgetMB', legacy: 0, next: 512 },
  { field: 'relayRedialMax', legacy: 4, next: 2 },
]

export interface LegacyResourceMigration {
  config: Record<string, unknown>
  applied: Array<{ field: string; from: number; to: number }>
}

/** 按 `LEGACY_RESOURCE_DEFAULTS` 把旧默认值升级为新默认值（纯函数，便于单测） */
export function migrateLegacyResourceDefaults(
  existing: Record<string, unknown>
): LegacyResourceMigration {
  const config: Record<string, unknown> = { ...existing }
  const applied: Array<{ field: string; from: number; to: number }> = []
  for (const rule of LEGACY_RESOURCE_DEFAULTS) {
    const raw = config[rule.field]
    // 缺省 → 走内核新默认值，不需要写进 KV（写进去反而把默认值钉死）
    if (raw === undefined || raw === null) continue
    const value = Number(raw)
    // 用户改过的值（含 0 以外的任何数）一律不改
    if (!Number.isFinite(value) || value !== rule.legacy) continue
    config[rule.field] = rule.next
    applied.push({ field: rule.field, from: rule.legacy, to: rule.next })
  }
  return { config, applied }
}

/**
 * 把本次部署的凭据写入 KV 的 **大写 `CONFIG` 键**。
 *
 * ## 为什么写 `CONFIG` 而不是小写 `config`
 *
 * 数据面产物 `dist/dataplane.js` 由 `src/entry-data.ts` 构建，
 * 它通过 CFPilot 自己的 `loadConfig()` 读取 **大写 `CONFIG` 键**（UserConfig schema），
 * 并在首次加载时把合并结果回写到同一个键。
 * 控制面读的是同一个键 —— 两端共享同一份配置，
 * 订阅里的 UUID / WS 路径因此必然与数据面实际接受的一致。
 *
 * 旧版的小写 `config` 键（旧版 schema）**只被 旧版原版读取**，
 * CFPilot 的数据面不读它。往那个键里写不仅无效，
 * 还会**整体覆盖**共存项目的配置（旧实现是 `Object.assign` 整体覆盖），
 * 因此这里**绝不写**小写 `config` 键。
 *
 * 保留用户已在面板里改过的设置（优选池、代理池、订阅域名等），
 * 只覆盖本次部署的凭据类字段。
 */
async function writeEffectiveConfig(
  client: CloudflareClient,
  accountId: string,
  namespaceId: string,
  effective: {
    uuid: string
    trojanPassword: string
    wsPath: string
  },
  options: { enableTrojan: boolean; enableXhttp: boolean },
  warnings: string[],
  log: (m: string) => void
): Promise<void> {
  // 读旧值，保留用户手动配置的字段（优选池 / 代理池 / 订阅域名等）
  //
  // ⚠️ **读失败时不能盲目覆盖**：旧值读不到（403 / 网络）就当成「空」，
  // 写回去会把用户在面板里配的优选池、代理池、订阅域名全部抹掉。
  //
  // 读不到就**跳过写入**（凭据由部署时注入的环境变量兜底，
  // 内核的优先级是 KV(CONFIG) > 环境变量 > 默认值），
  // 并给出明确告警 —— 宁可少写一个键，也不能毁掉用户的配置。
  let existing: Record<string, unknown> = {}
  let raw: string | null
  try {
    raw = await client.getKvValue(accountId, namespaceId, 'CONFIG')
  } catch (err) {
    warnings.push(
      `读取既有 KV 配置失败：${err instanceof Error ? err.message : String(err)}\n` +
        '  已跳过写入 CONFIG（避免覆盖你在面板里改过的优选池 / 代理池 / 订阅域名）。\n' +
        '  内核会回退到环境变量（UUID / WS 路径 / Trojan 密码来自部署时注入的 env）。\n' +
        '  → 请检查 Token 的 KV 读取权限与网络连通性后重试。'
    )
    return
  }
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      }
    } catch {
      // 旧值不是合法 JSON：按空处理（下面的写入会把坏数据换成好数据）
      warnings.push('既有 KV 配置不是合法 JSON，已按空配置重写')
    }
  }

  // 旧默认资源值升级（见 migrateLegacyResourceDefaults 注释）：
  // 部署时一次完成，不占额外 KV 写配额，也不在内核读路径上制造写回。
  const migrated = migrateLegacyResourceDefaults(existing)
  if (migrated.applied.length > 0) {
    const detail = migrated.applied.map((m) => `${m.field} ${m.from}→${m.to}`).join('、')
    log(`· 已升级旧默认资源值：${detail}（如需关闭或调整，可在面板改回）`)
  }

  const merged: Record<string, unknown> = {
    ...migrated.config,
    uuid: effective.uuid,
    trojanPassword: effective.trojanPassword,
    wsPath: effective.wsPath,
    enableTrojan: options.enableTrojan,
    enableXhttp: options.enableXhttp,
  }

  try {
    await client.setKvValue(accountId, namespaceId, 'CONFIG', JSON.stringify(merged))
    log(`✅ 部署凭据已写入 KV（uuid / WS 路径 / Trojan 密码已生效）`)
  } catch (err) {
    warnings.push(
      `KV 凭据写入失败：${err instanceof Error ? err.message : String(err)}` +
        '\n  内核会回退到环境变量（UUID / WS 路径 / Trojan 密码来自部署时注入的 env），' +
        '但订阅与面板的配置保存会失效（面板保存依赖 KV）。' +
        '\n  → 通常是网络瞬时故障，重新执行一次同一条部署命令即可（凭据会沿用，不会变）。' +
        '\n  → 若反复失败，请检查网络能否直连 api.cloudflare.com（代理 / VPN 可能中断长连接）。'
    )
  }
}

/**
 * 部署实际要用的内核。
 *
 * ## 优先级
 *
 *   1. `options.bundles` —— 调用方**显式指定**的产物，优先级最高，不覆盖
 *   2. **远程**内核 —— Release 上有比当前应用更新的内核时用远程的
 *   3. **内置**内核 —— 远程查不到 / 下载失败时回退
 *
 * ## 为什么远程优先
 *
 * 内核产物原先内置在 npm 包里，**部署用的代码被应用版本绑死**：
 * 用户没升级 npm 包，就只能部署旧内核。
 * 改成从 Release 拉取后，应用版本与内核版本解耦。
 *
 * @param options 部署选项
 * @param log 日志回调
 * @param warnings 告警收集（产物缺失时往里塞）
 */
async function resolveKernel(
  options: PagesSplitDeployOptions,
  log: (message: string) => void,
  warnings: string[]
): Promise<{ control: string; data: string; version: string; build: string; source: string }> {
  const explicitControl = options.bundles?.control ?? ''
  const explicitData = options.bundles?.data ?? ''

  // ---- 1. 调用方显式指定（测试 / 嵌入场景）----
  //
  // ⚠️ 只要指定了**其中一份**产物，就**不联网**：
  // 控制面与数据面必须来自同一套内核（版本不一致会让面板与数据面对不上），
  // 因此缺的那份从**内置**产物里补，而不是从远程拿。
  if (explicitControl || explicitData) {
    try {
      const control = explicitControl || (await loadBuiltinBundle('control.js'))
      const data = explicitData || (await loadBuiltinBundle('dataplane.js'))
      return {
        control,
        data,
        version: options.kernelVersion ?? '',
        build: extractBuildVersion(control),
        source: '调用方指定',
      }
    } catch (err) {
      warnings.push(
        `内核产物加载失败：${err instanceof Error ? err.message : String(err)}`
      )
      return {
        control: explicitControl,
        data: explicitData,
        version: options.kernelVersion ?? '',
        build: extractBuildVersion(explicitControl),
        source: '不可用',
      }
    }
  }

  // ---- 1.5 指定内核版本（回滚 / 钉版本）----
  //
  // ⚠️ 必须排在远程自动选版**之前**：自动选版只会挑「更新」的，
  // 回滚时那样做等于把用户刚退回去的版本又升回来。
  const pin = options.kernelPin?.trim()
  if (pin) {
    const parsed = normalizeKernelPin(pin)
    if (!parsed) {
      warnings.push(`内核版本 ${JSON.stringify(pin)} 无法识别，已按自动选版处理`)
    } else {
      try {
        const bundle = await loadKernelPin(parsed, { timeoutMs: 20000 })
        log(`· 内核来源：${bundle.source}`)
        return {
          control: bundle.control,
          data: bundle.data,
          version: bundle.version,
          build: extractBuildVersion(bundle.control),
          source: bundle.source,
        }
      } catch (err) {
        // 点名版本的产物取不到（离线 / 该版本没有完整资产）→ 明确告警，
        // 但**不回落到自动选版**：那样会静默把用户部署成别的版本。
        warnings.push(
          `指定内核 ${parsed.label} 获取失败：${err instanceof Error ? err.message : String(err)}`
        )
        return {
          control: '',
          data: '',
          version: parsed.label,
          build: '',
          source: '不可用',
        }
      }
    }
  }

  // ---- 2. 远程优先，内置兜底 ----
  try {
    const bundle = await loadKernelBundle(VERSION, { log })
    log(`· 内核来源：${bundle.source}`)
    return {
      control: bundle.control,
      data: bundle.data,
      version: options.kernelVersion ?? bundle.version,
      build: extractBuildVersion(bundle.control),
      source: bundle.source,
    }
  } catch (err) {
    // 内置产物也读不到 —— 部署无法继续，但**不抛错**，
    // 由 deployWithBlockRetry 报「产物为空，跳过部署」。
    warnings.push(
      `内核产物加载失败：${err instanceof Error ? err.message : String(err)}`
    )
    return {
      control: '',
      data: '',
      version: options.kernelVersion ?? '',
      build: '',
      source: '不可用',
    }
  }
}

/**
 * 校验部署参数。
 *
 * 重点是路径类参数：MSYS / Git-Bash 会把以 `/` 开头的命令行参数
 * 转换成 Windows 路径（例如 `--panel-path /p-abc` 变成
 * `C:/Users/.../bash-win32-x64/p-abc`）。这种值一旦写进 Pages 环境变量，
 * 面板路径就永久错乱且难以排查。因此这里显式拒绝。
 */
function validateOptions(options: PagesSplitDeployOptions): string[] {
  const problems: string[] = []

  const checkPath = (label: string, value: string): void => {
    if (!value) return
    // 合法路径：单个前导斜杠 + 小写字母数字连字符，不含空格与冒号
    if (!/^\/[a-z0-9][a-z0-9-]{0,63}$/.test(value)) {
      problems.push(
        `${label} 含非法字符：${JSON.stringify(value)}。` +
          '若在 Git-Bash / MSYS 下传参，/ 开头的参数会被转换成 Windows 路径，' +
          '请改用 --panel-path=p-abc 形式，或设置 MSYS_NO_PATHCONV=1。'
      )
    }
  }

  checkPath('PANEL_PATH', options.panelPath)
  checkPath('WS 路径', options.wsPath)

  // UUID 与密码同样不该含路径分隔符
  if (/:/.test(options.uuid)) {
    problems.push(`UUID 含非法字符：${JSON.stringify(options.uuid)}`)
  }
  if (/:/.test(options.trojanPassword)) {
    problems.push(`Trojan 密码含非法字符：${JSON.stringify(options.trojanPassword)}`)
  }

  // 项目名只允许小写字母数字与连字符（Pages 要求）
  //
  // 留空是合法的：更新模式按清单取名，首次部署在 deployPagesSplit 里
  // 生成随机名（GUI 的项目名输入框就是可留空的）。
  for (const [label, name] of [
    ['控制面项目名', options.controlProject],
    ['数据面项目名', options.dataProject],
  ] as const) {
    if (!name) continue
    if (!/^[a-z0-9][a-z0-9-]{0,57}$/.test(name)) {
      problems.push(`${label} 含非法字符：${JSON.stringify(name)}（只允许小写字母、数字、连字符）`)
    }
  }

  // 域名语法在**任何写操作之前**校验（KV 创建由 command.ts 更早拦住）。
  try {
    const host = normalizeDataHost(options.dataHost)
    if (options.dataPlaneMode === 'workers' && !host) {
      problems.push('Workers 模式必须填写数据面自定义域名（workers.dev 不能作为节点域名）')
    }
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err))
  }

  return problems
}

/** 轮询部署直到终态 */
async function waitForDeployment(
  client: CloudflareClient,
  accountId: string,
  project: string,
  options: { timeoutMs: number; intervalMs: number },
  log: (m: string) => void
): Promise<PagesDeployment | null> {
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    let list: PagesDeployment[]
    try {
      list = await client.getPagesDeployments(accountId, project)
    } catch (err) {
      log(`· 查询 ${project} 部署状态失败：${err instanceof Error ? err.message : String(err)}`)
      return null
    }
    const latest = list[0]
    if (!latest) return null
    const status = latest.latest_stage?.status
    if (status === 'success' || status === 'failure' || status === 'canceled') {
      return latest
    }
    if (Date.now() > deadline) {
      log(`· ${project} 部署轮询超时（最后状态：${status}）`)
      return latest
    }
    await new Promise((r) => setTimeout(r, options.intervalMs))
  }
}

/**
 * 读一个 Pages 项目上绑定的自定义域名（没有则空串）。
 *
 * ⚠️ **必须用 `/domains` 子接口，不能用 `project.domains`**（真机实测）：
 * 刚绑定的域名在 `initializing` 期间不会出现在 `project.domains` 里，
 * 只有 `active` 的才列出。若此时恰好触发换名/换形态，就会漏掉该域名
 * → 新资源没继承它 → 用户订阅地址失效。
 *
 * 换形态（Pages → Workers）时这一步是**唯一**能发现「用户手工在控制台绑的域名」
 * 的途径 —— 清单里的 `dataCustomDomain` 只记部署时见过的那一个。
 */
export async function readPagesCustomDomain(
  client: CloudflareClient,
  accountId: string,
  project: string
): Promise<string> {
  const isCustom = (d: string): boolean => typeof d === 'string' && !d.endsWith('.pages.dev')
  try {
    const all = await client.listPagesDomains(accountId, project)
    const found = all.find(isCustom)
    if (found) return found
  } catch {
    /* /domains 不可用 → 回落 project.domains */
  }
  try {
    const prev = await client.getPagesProject(accountId, project)
    const domains: string[] = Array.isArray(prev.domains) ? prev.domains : []
    return domains.find(isCustom) ?? ''
  } catch {
    return ''
  }
}

/**
 * 列出 Pages 项目上绑定的全部自定义域名（不含 `*.pages.dev`）。
 *
 * `/domains` 子接口包含 `initializing` 状态，`project.domains` 只有 `active` 的，
 * 所以优先用前者，失败才回落。
 */
async function listPagesCustomDomains(
  client: CloudflareClient,
  accountId: string,
  project: string
): Promise<string[]> {
  const isCustom = (d: string): boolean => typeof d === 'string' && !d.endsWith('.pages.dev')
  try {
    const all = await client.listPagesDomains(accountId, project)
    const found = all.filter(isCustom)
    if (found.length > 0) return found
  } catch {
    /* /domains 不可用 → 回落 project.domains */
  }
  try {
    const prev = await client.getPagesProject(accountId, project)
    const domains: string[] = Array.isArray(prev.domains) ? prev.domains : []
    return domains.filter(isCustom)
  } catch {
    return []
  }
}

/**
 * 解绑 Pages 项目上的全部自定义域名。
 *
 * ⚠️ **删除项目前必须做**（真机 8000028）：
 *
 *     To delete your project, you must first delete all custom domains
 *     associated with your project.（HTTP 400，code 8000028）
 *
 * 原来的 8000119 换名流程里就有这一步（`migrateAndCleanup`：先 removePagesDomain
 * 再 addPagesDomain 到新项目、最后才删旧项目）；换形态时漏了它，
 * 于是删除直接被平台拒绝。
 */
export async function detachAllPagesDomains(
  client: CloudflareClient,
  accountId: string,
  project: string,
  log: (message: string) => void,
  warnings: string[]
): Promise<string[]> {
  const domains = await listPagesCustomDomains(client, accountId, project)
  const removed: string[] = []
  for (const domain of domains) {
    try {
      await client.removePagesDomain(accountId, project, domain)
      removed.push(domain)
      log(`· 已从旧 Pages 数据面 ${project} 解绑域名 ${domain}`)
    } catch (err) {
      warnings.push(
        `解绑 ${project} 的域名 ${domain} 失败：${err instanceof Error ? err.message : String(err)}\n` +
          '  → 需要先到 Cloudflare 控制台手动删除该项目的自定义域名，否则项目删不掉。'
      )
    }
  }
  return removed
}

/**
 * 清理旧 Pages 自定义域名留下的 CNAME（只删指向 *.pages.dev 的记录）。
 *
 * Worker 自定义域名要求主机名没有现存 DNS 记录；Pages 解绑后记录可能还在。
 * 只处理**同一实例、同一域名**的迁移，绝不碰用户自己的记录。
 */
async function removeStalePagesDns(
  client: CloudflareClient,
  zone: CloudflareZone,
  host: string,
  oldProject: string,
  log: (m: string) => void,
  warnings: string[]
): Promise<void> {
  try {
    const records = await client.getDnsRecords(zone.id, host)
    const expected = `${oldProject}.pages.dev`.toLowerCase()
    for (const record of records) {
      const content = (record.content ?? '').trim().toLowerCase().replace(/\.$/, '')
      const isPagesRecord =
        record.type === 'CNAME' && (content === expected || content.endsWith('.pages.dev'))
      if (!isPagesRecord) continue
      await client.deleteDnsRecord(zone.id, record.id)
      log(`· 已清理旧 Pages 的 DNS 记录 ${host} → ${record.content}`)
    }
  } catch (err) {
    warnings.push(
      `清理旧 Pages 的 DNS 记录失败（${host}）：${err instanceof Error ? err.message : String(err)}\n` +
        '  → Worker 自定义域名要求主机名没有现存记录；绑定若失败，请到控制台删除该 CNAME 后重试。'
    )
  }
}

/**
 * 执行双项目部署。
 *
 * 设计原则与单 Worker 向导一致：**尽力而为，绝不抛出**。
 * 任何一步失败都记录到 warnings，让用户至少拿到已成功的部分。
 *
 * 例外：参数非法时直接抛出。这类错误（尤其是被 MSYS 污染的路径）
 * 会把错误值写进 Pages 环境变量，事后极难清理，必须在写入前拦住。
 *
 * 另一条例外：**KV 归属校验失败时直接抛出**（见 assertKvOwnership）。
 * 越界写入会改坏别人的线上项目，不能靠 warnings 事后提醒。
 */
export async function deployPagesSplit(
  options: PagesSplitDeployOptions
): Promise<PagesSplitDeployResult> {
  const problems = validateOptions(options)
  if (problems.length > 0) {
    throw new Error(`部署参数不合法：\n  - ${problems.join('\n  - ')}`)
  }

  const log = options.log ?? (() => {})
  const warnings: string[] = []
  const client = new CloudflareClient({ token: options.token, apiBase: options.apiBase })
  const wait = options.wait ?? { timeoutMs: 90000, intervalMs: 3000 }

  const mode = options.mode ?? 'auto'
  const keepCredentials = options.keepCredentials ?? true
  const skipSameVersion = options.skipSameVersion ?? true

  const result: PagesSplitDeployResult = {
    control: { name: options.controlProject, subdomain: '' },
    data: { name: options.dataProject, subdomain: '' },
    warnings,
    success: true,
  }

  const kv = { KV: { namespace_id: options.kvNamespaceId } }

  /* ---------------- 0. 解析本次要部署的内核 ---------------- */

  // ⚠️ 必须在「同版本跳过」判断**之前**完成。
  //
  // 跳过的依据是「线上跑的产物」和「本次要部署的产物」是不是同一份。
  // 而「本次要部署的产物」可能是**远程更新的内核**（版本与应用版本无关），
  // 因此必须先解析出内核、拿到它的构建指纹，才能正确判断该不该跳过。
  //
  // 解析失败不抛错：产物为空时由 deployWithBlockRetry 报「产物为空，跳过部署」。
  const kernel = await resolveKernel(options, log, warnings)

  // 本次要部署的产物的构建指纹。
  //
  // 优先用**实际要部署的产物**里提取的指纹（远程内核有自己的指纹），
  // 提取不到时回退到调用方给的 localBuild。
  const effectiveBuild = kernel.build || (options.localBuild ?? '').trim()
  /* ---------------- 0. 读部署清单，判断首次还是更新 ---------------- */

  // ⚠️ 读不到清单 = **无法确认这个 KV 里有没有既有部署**。
  //
  // 之前 `readManifest` 把错误吞掉返回 null，于是「读失败」被当成
  // 「没有清单」→ 进入**首次部署**分支 → 生成新的 UUID / WS 路径，
  // 把线上实例的凭据改掉（用户的订阅当场失效）。
  //
  // 现在读失败直接中止部署：宁可停下，也不能改坏别人的实例。
  let manifest: DeployManifest | null
  try {
    manifest = await readManifest(client, options.accountId, options.kvNamespaceId)
  } catch (err) {
    throw new Error(
      `读取 KV 部署清单失败，已中止部署：${err instanceof Error ? err.message : String(err)}\n` +
        '  → 无法确认该 KV 里是否已有部署，继续部署可能改坏既有实例的凭据。\n' +
        '  → 请检查 Token 的 KV 读取权限与网络连通性后重试。'
    )
  }

  // 生效的配置：更新部署且要求保留凭据时，用 KV 里的旧值；
  // 首次部署时对缺项生成随机值（调用方可以只传部分参数）。
  let effective = {
    panelPath: options.panelPath,
    panelPassword: options.panelPassword,
    uuid: options.uuid,
    trojanPassword: options.trojanPassword,
    wsPath: options.wsPath,
  }

  // 同源项目名：有清单就按清单来，用户不需要记项目名
  let controlName = options.controlProject
  let dataName = options.dataProject

  /**
   * 部署前的旧数据面项目名（更新模式才有）。
   *
   * 用于 8000119 换名重建后的收尾：迁自定义域名 + 删旧项目。
   * 必须在被 manifest 覆盖**之前**捕获，否则两边相等就判断不出「换过名」。
   */
  let previousDataProject = ''

  if (manifest && mode !== 'fresh') {
    log(`· 检测到已有部署（${manifest.at}），进入更新模式`)
    controlName = manifest.controlProject
    dataName = manifest.dataProject
    previousDataProject = manifest.dataProject
    result.control.name = controlName
    result.data.name = dataName
    result.control.subdomain = manifest.controlSubdomain
    result.data.subdomain = manifest.dataSubdomain

    if (keepCredentials) {
      // 沿用旧凭据：UUID / WS 路径不变，客户端订阅地址无需改动
      log('· 沿用已有 UUID / WS 路径 / 面板凭据（客户端订阅地址不变）')
      effective = {
        panelPath: options.panelPath || manifest.credentials.panelPath,
        panelPassword: options.panelPassword || manifest.credentials.panelPassword,
        uuid: options.uuid || manifest.credentials.uuid,
        trojanPassword: options.trojanPassword || manifest.credentials.trojanPassword,
        wsPath: options.wsPath || manifest.credentials.wsPath,
      }
      log(`  · UUID：${effective.uuid}`)
      log(`  · WS 路径：${effective.wsPath}`)
    }

    // 同版本跳过：避免无谓触发平台审核
    //
    // ⚠️ 比对的是**实际要部署的产物**的指纹（effectiveBuild），
    // 不是「本地内置产物」的指纹 —— 因为线上跑的很可能是远程更新的内核。
    // 用本地指纹比对会把「线上已是最新远程内核」误判成「版本不同」，
    // 从而每次都重新部署（白白触发平台审核）。
    const onlineBuild = manifest.build?.trim() ?? ''
    const onlineVersion = manifest.kernelVersion?.trim() ?? ''
    const sameBuild = !!effectiveBuild && onlineBuild === effectiveBuild

    // 降级保护：本次要部署的内核比线上**旧**时不部署。
    //
    // 什么时候会发生：线上跑的是远程更新的内核（如 0.7.6），
    // 而这次远程不可达（离线 / 限流）→ 回退到内置的旧内核。
    // 此时若照常部署，会把用户的线上内核**降级**到旧版本 ——
    // 一次网络抖动不该导致内核回退。
    const wouldDowngrade =
      !!onlineVersion &&
      !!kernel.version &&
      compareSemver(kernel.version, onlineVersion) < 0

    /**
     * 用户本次是否**要求换数据面形态**。
     *
     * ⚠️ 换形态必须绕过「同版本跳过」：
     * 版本没变但形态变了（Pages ↔ Workers），这本身就是一次实质变更 ——
     * 真机踩过：点「更新部署」选 Workers，日志只打印「线上已是最新版本，跳过部署」，
     * 用户完全不知道模式根本没生效。
     */
    const modeSwitchRequested =
      !!options.dataPlaneMode && options.dataPlaneMode !== (manifest.dataPlaneMode ?? 'pages')

    if (modeSwitchRequested && skipSameVersion && (sameBuild || wouldDowngrade)) {
      log('· 本次要求切换数据面形态，忽略「同版本跳过」')
    }

    // 域名变了、或上次停在 domain-pending，都不算「同版本」：
    // 前者必须把新域名绑上并写进控制面，后者还没发布过控制面。
    let requestedHostForSkip = ''
    try {
      requestedHostForSkip = normalizeDataHost(options.dataHost)
    } catch {
      /* 语法错误由 validateOptions 更早拦住 */
    }
    const manifestHost = (manifest.dataCustomDomain ?? '').trim().toLowerCase()
    const hostChanged = !!requestedHostForSkip && requestedHostForSkip !== manifestHost
    const pendingPhase = manifest.phase === 'domain-pending'

    let domainStillReady = true
    if (!hostChanged && !pendingPhase && manifestHost) {
      const quick = await pollDataDomainReady({
        client,
        accountId: options.accountId,
        kind: manifest.dataPlaneMode === 'workers' ? 'workers' : 'pages',
        host: manifestHost,
        resource: manifest.dataProject,
        expectedBuild: effectiveBuild,
        scheduleMs: [0],
        timeoutMs: 12000,
        log,
      })
      domainStillReady = quick.ok
      if (!quick.ok) {
        log('· 同版本但域名确认未通过，继续执行部署以修复链路')
      }
    }

    if (
      skipSameVersion &&
      !modeSwitchRequested &&
      (sameBuild || wouldDowngrade) &&
      !hostChanged &&
      !pendingPhase &&
      domainStillReady
    ) {
      if (wouldDowngrade && !sameBuild) {
        log(
          `✅ 线上内核 ${onlineVersion} 比本次可用内核 ${kernel.version} 更新，跳过部署（避免降级）`
        )
      } else {
        log(`✅ 线上已是最新版本（${effectiveBuild}），跳过部署`)
      }
      result.panelPath = effective.panelPath
      result.uuid = effective.uuid
      result.wsPath = effective.wsPath
      result.panelPassword = effective.panelPassword
      result.phase = 'ready'
      result.dataHost = manifestHost
      return result
    }
    if (onlineBuild && effectiveBuild && onlineBuild !== effectiveBuild) {
      log(`· 版本变化：${onlineBuild} → ${effectiveBuild}`)
    }
    // 内核的 semver 变化也要说一声 —— 用户能据此判断「线上是不是比我旧」
    if (onlineVersion && kernel.version && onlineVersion !== kernel.version) {
      log(`· 内核版本变化：${onlineVersion} → ${kernel.version}`)
    }
  } else if (manifest && mode === 'fresh') {
    log('· 指定了首次部署模式，忽略已有清单')
  } else {
    log('· 未检测到已有部署，进入首次部署模式')
  }

  // 项目名兜底：更新模式已在上面按清单填好；走到这里仍为空的
  // （首次部署 + 调用方留空，如 GUI 的可选项目名输入框）生成随机名，
  // 策略与 CLI 一致（randomWorkerName：无特征字符，防风控）。
  //
  // 必须在归属校验之前完成 —— assertKvOwnership 用 controlName 与清单比对，
  // 传空串会被误判成「另一个实例占用」。
  if (!controlName) controlName = randomWorkerName()
  if (!dataName) dataName = randomWorkerName()
  result.control.name = controlName
  result.data.name = dataName

  /* ---------------- 0b. 归属校验（写入任何键之前） ---------------- */

  // ⚠️ 必须早于「创建项目 / 写 KV / 部署」全部动作。
  // 越界写入会直接改坏别人的线上项目（订阅指向错误 UUID、面板路径与密码被覆盖、
  // 会话可跨实例复用），事后极难清理。
  //
  // 校验用的是**解析后的** controlName：更新模式下它来自清单，
  // 因此同一个实例的原地更新会被正确识别为 owned 而非误判为越界。
  await assertKvOwnership(client, options.accountId, options.kvNamespaceId, {
    controlProject: controlName,
    mode,
    force: options.force,
    log,
  })

  // 首次部署：缺项的凭据生成随机值
  if (!effective.panelPath) effective.panelPath = randomPanelPath()
  if (!effective.panelPassword) effective.panelPassword = randomPassword()
  if (!effective.uuid) effective.uuid = randomUUID()
  if (!effective.trojanPassword) effective.trojanPassword = randomPassword()
  if (!effective.wsPath) effective.wsPath = randomWsPath()

  result.panelPath = effective.panelPath
  result.uuid = effective.uuid
  result.wsPath = effective.wsPath
  result.panelPassword = effective.panelPassword

  /* ---------------- 0c. 数据面部署形态 ---------------- */

  // 未显式指定时**沿用清单里的形态**（而不是无脑回落到 pages）：
  // 否则「一个 Workers 实例被顺手更新一次」就会被悄悄改成 Pages，
  // 而用户根本没动过这个选项。
  const prevDataMode: DataPlaneMode = manifest?.dataPlaneMode === 'workers' ? 'workers' : 'pages'
  const dataMode: DataPlaneMode = options.dataPlaneMode ?? prevDataMode
  const modeSwitched = !!manifest && dataMode !== prevDataMode
  const oldDataName = manifest?.dataProject ?? ''

  if (modeSwitched) {
    log(
      `⚠ 数据面部署形态变更：${prevDataMode === 'pages' ? 'Pages' : 'Workers'} → ` +
        `${dataMode === 'pages' ? 'Pages' : 'Workers'}`
    )
    log('  → 新数据面确认可用后，才会删除旧的数据面')
  }

  /* ---------------- 0d. 节点域名：规范化 + 复用 + Zone ---------------- */

  // 更新时用户没填 → 优先沿用数据面**真实绑定**的域名，其次沿用清单记录。
  // 这一步必须在同版本跳过之前完成：域名变了就不能当作「同版本」跳过。
  let dataHost = normalizeDataHost(options.dataHost)
  if (!dataHost && dataMode === 'workers') {
    try {
      const domains = await client.listWorkerDomains(options.accountId)
      dataHost = (domains.find((d) => d.service === dataName && (d.hostname ?? '').trim())?.hostname ?? '')
        .trim()
        .toLowerCase()
    } catch {
      /* 下面还有清单兜底 */
    }
    if (!dataHost && manifest?.dataCustomDomain) {
      try {
        dataHost = normalizeDataHost(manifest.dataCustomDomain)
      } catch {
        /* 旧清单域名非法则忽略 */
      }
    }
  }
  if (!dataHost && dataMode === 'pages') {
    // Pages 的自定义域名可能是在控制台手工绑的，清单不一定有记录。
    try {
      if (previousDataProject) {
        dataHost = await readPagesCustomDomain(client, options.accountId, previousDataProject)
      }
    } catch {
      /* 读不到就按无自定义域名处理 */
    }
    if (!dataHost && manifest?.dataCustomDomain) {
      try {
        dataHost = normalizeDataHost(manifest.dataCustomDomain)
      } catch {
        /* 旧清单域名非法则忽略 */
      }
    }
  }
  if (dataMode === 'workers' && !dataHost) {
    throw new DataHostError(
      'Workers 模式必须填写数据面自定义域名。\n' +
        '  → 该实例没有可复用的域名绑定；workers.dev 生产域名会被 Cloudflare 阻断，工具不会静默回落到它。\n' +
        '  → 请在部署参数里填写一个属于账号内 Zone 的域名（例如 w.example.com）。'
    )
  }
  result.dataHost = dataHost
  if (modeSwitched && dataHost) {
    log(`  → 节点域名保持为 ${dataHost}，会在新旧资源之间迁移绑定`)
  }

  // 上次停在域名阶段、版本与形态都没变、域名也没改 → 只做只读确认，不重复发布。
  const sameBuildForResume = !!effectiveBuild && manifest?.build === effectiveBuild
  let resumePending =
    !!manifest &&
    manifest.phase === 'domain-pending' &&
    mode !== 'fresh' &&
    dataMode === prevDataMode &&
    sameBuildForResume &&
    !!dataHost &&
    (manifest.dataCustomDomain ?? '').trim().toLowerCase() === dataHost

  let zone: CloudflareZone | null = null
  if (dataHost) {
    try {
      zone = (await resolveDataHostZone(client, dataHost, log)).zone
    } catch (err) {
      // pending 恢复且绑定已存在时，Zone 读不到不应阻断恢复；后续复用绑定即可。
      if (!resumePending) throw err
      warnings.push(
        `无法重新读取域名所属 Zone：${err instanceof Error ? err.message : String(err)}（继续复用已有绑定）`
      )
    }
  }

  // Workers 模式的权限预检必须在**创建任何资源之前**。
  if (dataMode === 'workers') {
    await preflightWorkersDataPlane(client, options.accountId, log, warnings)
  }

  /* ---------------- 1. 创建 Pages 项目（数据面按部署形态决定） ---------------- */
  //
  // 控制面**永远**在 Pages：面板 + 订阅 + 探针不含出站 TCP，Pages 上最稳。
  // 只有数据面允许换成 Workers（见 docs/workers-dataplane-deploy.md）。
  const ensurePagesProject = async (label: '控制面' | '数据面', name: string): Promise<void> => {
    try {
      const project = await client.createPagesProject(options.accountId, {
        name,
        productionBranch: 'main',
      })
      log(`✅ 已创建${label}项目 ${name}（${project.subdomain}）`)
      if (label === '控制面') result.control.subdomain = project.subdomain
      else result.data.subdomain = project.subdomain
    } catch (err) {
      // 「项目已存在」的错误码不固定（实测返回的是无 code 的 800 型错误），
      // 因此按消息内容判断，覆盖原地更新场景。
      const message = err instanceof Error ? err.message : String(err)
      const alreadyExists = /already exists/i.test(message)
      if (alreadyExists) {
        try {
          const project = await client.getPagesProject(options.accountId, name)
          log(`· ${label}项目 ${name} 已存在，复用它（${project.subdomain}）`)
          if (label === '控制面') result.control.subdomain = project.subdomain
          else result.data.subdomain = project.subdomain
        } catch {
          warnings.push(`无法读取已存在的${label}项目 ${name}`)
        }
      } else {
        warnings.push(
          `创建${label}项目 ${name} 失败：${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
  }

  await ensurePagesProject('控制面', controlName)
  if (dataMode === 'pages') {
    await ensurePagesProject('数据面', dataName)
  } else {
    log('· 数据面部署形态：Workers（不创建 Pages 数据面项目）')
  }

  // pending 恢复的前提是「上次发布的数据面资源还在」。资源被删过就必须完整重发。
  if (resumePending) {
    if (dataMode === 'workers') {
      try {
        const scripts = await client.listScripts(options.accountId)
        if (!scripts.includes(dataName)) {
          log(`· 上次的 Worker ${dataName} 已不存在，改为完整部署`)
          resumePending = false
        }
      } catch {
        /* 读不到脚本列表时按资源仍存在处理，绑定确认会给出真实结果 */
      }
    } else {
      try {
        await client.getPagesProject(options.accountId, dataName)
      } catch {
        log(`· 上次的 Pages 数据面 ${dataName} 已不存在，改为完整部署`)
        resumePending = false
      }
    }
    if (resumePending) log('· 上次停在域名阶段：只做只读确认，不重复发布数据面')
  }

  /* ---------------- 2. 配置环境变量与 KV（必须在部署前） ---------------- */

  // ⚠️ 控制面的配置**不在这里做**：DATA_HOST 要等数据面域名最终确认后才知道。
  // 提前 PATCH 会触发一次隐式部署，之后还要再 PATCH 一次 —— 发布事件翻倍。
  // 现在统一在数据面确认可用后 PATCH 一次，然后再显式部署。

  if (dataMode === 'pages' && result.data.subdomain && !resumePending) {
    await configureProject(client, options.accountId, dataName, '数据面', result, options, log, warnings, effective)
  }

  /* ---------------- 2b. 把本次凭据写入 KV 的 CONFIG 键 ---------------- */

  // 内核的优先级是 **KV(CONFIG) > 环境变量 > 内置默认值**，
  // 因此本次生成的 UUID / WS 路径 / Trojan 密码必须落到 KV 才真正生效，
  // 否则环境变量会被 KV 里的旧值压过（用户会拿着新密码登不进去）。
  //
  // ⚠️ 写的是大写 `CONFIG` 键（UserConfig schema），不是 旧版的小写 `config` 键：
  // CFPilot 的数据面读的是 `CONFIG`；小写 `config` 只被 旧版原版读取，
  // 往那里写不仅无效，还会整体覆盖共存项目的配置。
  if (!resumePending) {
    await writeEffectiveConfig(
      client,
      options.accountId,
      options.kvNamespaceId,
      effective,
      { enableTrojan: options.enableTrojan, enableXhttp: options.enableXhttp },
      warnings,
      log
    )
  }

  /* ---------------- 3. 部署（先数据面，控制面的 DATA_HOST 才有效） ---------------- */
  // 内核产物已在第 0 步解析好（远程优先，内置兜底）。
  //
  // ⚠️ `options.bundles` 优先级最高：调用方显式指定的产物不会被覆盖。
  const dataCode = kernel.data
  const controlCode = kernel.control

  // 停在域名阶段时写可恢复清单：数据面已经发布，重跑只做只读确认。
  const persistManifest = async (
    phase: 'ready' | 'domain-pending',
    dataSubdomain: string,
    controlCustomDomain = ''
  ): Promise<void> => {
    await writeManifest(client, options.accountId, options.kvNamespaceId, {
      v: 1,
      kvNamespaceId: options.kvNamespaceId,
      controlProject: result.control.name || controlName,
      dataProject: result.data.name || dataName,
      controlSubdomain: result.control.subdomain,
      dataSubdomain,
      dataCustomDomain: dataHost || dataCustomDomain || manifest?.dataCustomDomain || '',
      phase,
      controlCustomDomain: controlCustomDomain || manifest?.controlCustomDomain || '',
      dataPlaneMode: dataMode,
      build: effectiveBuild,
      kernelVersion: kernel.version.trim(),
      at: new Date().toISOString(),
      credentials: {
        panelPath: effective.panelPath,
        panelPassword: effective.panelPassword,
        uuid: effective.uuid,
        trojanPassword: effective.trojanPassword,
        wsPath: effective.wsPath,
      },
    })
  }

  // 域名未生效：写 pending、停止控制面发布。绝不回落到 workers.dev / 旧域名。
  const stopAtDomainPending = async (readiness: DomainReadiness): Promise<PagesSplitDeployResult> => {
    warnings.push(describeDomainReadiness(readiness))
    await persistManifest('domain-pending', dataHost)
    result.success = false
    result.phase = 'domain-pending'
    result.dataHost = dataHost
    result.data.subdomain = dataHost
    log('⏸ 已停在域名确认阶段：数据面已发布，控制面未发布；重跑同一 KV 会从确认阶段继续')
    return result
  }

  /* ---------------- 3. 部署（先数据面，控制面的 DATA_HOST 才有效） ---------------- */

  // ⚠️ 已知平台行为：
  //    Pages 对含代理入站 + 出站拨号的项目，**第二次部署必然返回
  //    HTTP 400 / 8000119 blocked**，与项目名、是否二次打包、
  //    是否改动源码均无关（原版文件 + 全新随机项目名同样 1/3）。
  //    而不含代理内容的极简 Worker 可 4/4 连续部署。
  //
  //    因此「原地更新」对数据面不可用。妥协方案：命中 8000119 时
  //    自动换一个新的随机项目名重新部署，保证上游有更新时仍能上线。
  //
  //    换名后的两件收尾：
  //      1. **自定义域名自动迁移** —— 旧项目上绑的域名迁到新项目，
  //         否则用户订阅里的地址全部失效（以前要用户手动迁移）；
  //      2. **删除旧项目** —— 否则每次更新都留一个孤立项目，
  //         账号下越积越多（以前要用户手动清理）。
  //
  // 读取旧项目的自定义域名。
  //
  // ⚠️ **必须用 `/domains` 子接口，不能用 `project.domains`**（真机实测）：
  // 刚绑定的域名在 `initializing` 期间不会出现在 `project.domains` 里，
  // 只有 `active` 的才列出。若此时恰好触发 8000119 换名，就会漏掉该域名
  // → 新项目没继承它 → 用户订阅地址失效。
  let dataCustomDomain = ''
  if (dataMode === 'pages' && previousDataProject) {
    dataCustomDomain = await readPagesCustomDomain(client, options.accountId, previousDataProject)
    if (dataCustomDomain) {
      log(`· 旧数据面项目 ${previousDataProject} 绑定了自定义域名 ${dataCustomDomain}，将自动迁移`)
    }
  }

  if (dataMode === 'workers') {
    /* ---------- 数据面：Workers（绑定并确认自定义域名） ---------- */

    // 绑定随脚本一起提交（Workers 没有 Pages 那种「先配变量再部署」的两段式）
    const workersBindings: ScriptBinding[] = [
      { type: 'kv_namespace', name: 'KV', namespace_id: options.kvNamespaceId },
      { type: 'plain_text', name: 'UUID', text: effective.uuid },
      { type: 'plain_text', name: 'TROJAN_PASSWORD', text: effective.trojanPassword },
      { type: 'plain_text', name: 'WS_PATH', text: effective.wsPath },
      { type: 'plain_text', name: 'PATH', text: effective.wsPath },
      { type: 'plain_text', name: 'ENABLE_TROJAN', text: options.enableTrojan ? 'true' : 'false' },
      { type: 'plain_text', name: 'ENABLE_XHTTP', text: options.enableXhttp ? 'true' : 'false' },
      ...(options.resolvePreferred === undefined
        ? []
        : [
            {
              type: 'plain_text' as const,
              name: 'RESOLVE_PREFERRED',
              text: options.resolvePreferred ? 'true' : 'false',
            },
          ]),
    ]

    if (resumePending) {
      // 上次已经上传并绑过：只做只读确认，绝不重新上传。
      const readiness = await pollDataDomainReady({
        client,
        accountId: options.accountId,
        kind: 'workers',
        host: dataHost,
        resource: dataName,
        expectedBuild: effectiveBuild,
        timeoutMs: options.domainWait?.timeoutMs,
        scheduleMs: options.domainWait?.scheduleMs,
        log,
      })
      if (!readiness.ok) return stopAtDomainPending(readiness)
      result.data.name = dataName
      result.data.subdomain = dataHost
      log(`✅ 数据面自定义域名已生效：https://${dataHost}`)
    } else {
      // Pages → Workers：目标域名若还挂在旧 Pages 项目上，Worker 无法绑定。
      // 只解绑**同一实例**的旧数据面，并清理指向 *.pages.dev 的 CNAME。
      if (modeSwitched && prevDataMode === 'pages' && oldDataName && dataHost) {
        const oldHosts = await listPagesCustomDomains(client, options.accountId, oldDataName)
        if (oldHosts.includes(dataHost)) {
          try {
            await client.removePagesDomain(options.accountId, oldDataName, dataHost)
            log(`· 已从旧 Pages 数据面 ${oldDataName} 解绑域名 ${dataHost}`)
          } catch (err) {
            warnings.push(`从旧 Pages 项目解绑域名失败：${err instanceof Error ? err.message : String(err)}`)
          }
          if (zone) {
            await removeStalePagesDns(client, zone, dataHost, oldDataName, log, warnings)
          }
        }
      }

      const deployed = await deployWorkersDataPlane({
        client,
        accountId: options.accountId,
        name: dataName,
        code: dataCode,
        dataHost,
        zoneId: zone?.id ?? '',
        controlProject: result.control.name,
        bindings: workersBindings,
        expectedBuild: effectiveBuild,
        domainTimeoutMs: options.domainWait?.timeoutMs,
        domainScheduleMs: options.domainWait?.scheduleMs,
        log,
        warnings,
      })
      result.data.name = deployed.name
      result.data.subdomain = deployed.host
      if (!deployed.readiness.ok) return stopAtDomainPending(deployed.readiness)
      log(`✅ 数据面 Worker 已发布并绑定自定义域名：https://${deployed.host}`)
    }

    // 换形态：删掉旧 Pages 数据面。
    //
    // ⚠️ 顺序不能省：**先解绑它绑的自定义域名，再删项目**。
    // 直接删会报 8000028「To delete your project, you must first delete all
    // custom domains associated with your project.」
    if (modeSwitched && prevDataMode === 'pages' && oldDataName) {
      await detachAllPagesDomains(client, options.accountId, oldDataName, log, warnings)
      try {
        await client.deletePagesProject(options.accountId, oldDataName)
        log(`✅ 已删除旧 Pages 数据面项目：${oldDataName}`)
      } catch (err) {
        warnings.push(
          `删除旧 Pages 数据面失败（${oldDataName}）：${err instanceof Error ? err.message : String(err)}\n` +
            '  → 它已经不再接收流量，可到控制台手动删除。'
        )
      }
    }
  } else {
    /* ---------- 数据面：Pages ---------- */

    if (resumePending) {
      // 上次已发布：只确认绑定，不重新部署。
      try {
        await ensurePagesDomainBinding(client, options.accountId, {
          host: dataHost,
          project: dataName,
          log,
        })
      } catch (err) {
        warnings.push(err instanceof Error ? err.message : String(err))
      }
      const readiness = await pollDataDomainReady({
        client,
        accountId: options.accountId,
        kind: 'pages',
        host: dataHost,
        resource: dataName,
        expectedBuild: effectiveBuild,
        timeoutMs: options.domainWait?.timeoutMs,
        scheduleMs: options.domainWait?.scheduleMs,
        log,
      })
      if (!readiness.ok) return stopAtDomainPending(readiness)
      result.data.name = dataName
      result.data.subdomain = dataHost
      log(`✅ 数据面自定义域名已生效：https://${dataHost}`)
    } else {
      const dataAttempt = await deployOnce({
        client,
        accountId: options.accountId,
        preferredName: dataName,
        code: dataCode,
        label: '数据面',
        result,
        options,
        effective,
        wait,
        log,
        warnings,
      })
      if (!dataAttempt) {
        // ⚠️ 数据面部署失败 → **整个部署中止**。
        //
        // 每一次部署请求都是一次「发布事件」，账号级风控画像按它累积。
        // 数据面都没部署成功，继续部署控制面只会再多一次事件；
        // 而且没有可用数据面的控制面本来也没有意义。
        warnings.push('数据面部署失败，已中止本次部署（控制面不再部署）。')
        result.success = false
        return result
      }
      result.data.name = dataAttempt.project ?? dataName
      result.data.subdomain = dataAttempt.subdomain

      if (dataHost) {
        // Workers → Pages：目标域名还绑在旧 Worker 上时先释放（只动同一实例）。
        if (modeSwitched && prevDataMode === 'workers' && oldDataName) {
          try {
            const domains = await client.listWorkerDomains(options.accountId)
            const hit = domains.find(
              (d) =>
                d.service === oldDataName && (d.hostname ?? '').trim().toLowerCase() === dataHost
            )
            if (hit) {
              await client.deleteWorkerDomain(options.accountId, hit.id)
              log(`· 已从旧 Worker ${oldDataName} 释放域名 ${dataHost}`)
            }
          } catch (err) {
            warnings.push(`释放旧 Worker 域名失败：${err instanceof Error ? err.message : String(err)}`)
          }
        }
        try {
          await ensurePagesDomainBinding(client, options.accountId, {
            host: dataHost,
            project: result.data.name,
            log,
          })
        } catch (err) {
          warnings.push(
            `${err instanceof Error ? err.message : String(err)}\n` +
              '  → 数据面已发布但域名未绑定；控制面未发布。修复冲突后重跑同一 KV 会从确认阶段继续。'
          )
          await persistManifest('domain-pending', dataHost)
          result.success = false
          result.phase = 'domain-pending'
          result.data.subdomain = dataHost
          return result
        }
        const readiness = await pollDataDomainReady({
          client,
          accountId: options.accountId,
          kind: 'pages',
          host: dataHost,
          resource: result.data.name,
          expectedBuild: effectiveBuild,
          timeoutMs: options.domainWait?.timeoutMs,
          scheduleMs: options.domainWait?.scheduleMs,
          log,
        })
        if (!readiness.ok) return stopAtDomainPending(readiness)
        result.data.subdomain = dataHost
        log(`✅ 数据面 Pages 已发布并绑定自定义域名：https://${dataHost}`)
      }

      // 新数据面（含域名）确认可用后，才删除旧 Worker。
      if (modeSwitched && prevDataMode === 'workers' && oldDataName) {
        try {
          await deleteWorkersDataPlane(client, options.accountId, oldDataName, log)
        } catch (err) {
          warnings.push(
            `删除旧 Workers 数据面失败（${oldDataName}）：${err instanceof Error ? err.message : String(err)}\n` +
              '  → 它已经不再接收流量，可到控制台手动删除。'
          )
        }
      }
    }
  }
  // 数据面域名最终确认后，控制面只在这里 PATCH 一次配置。
  //
  // PATCH 会触发一次隐式部署，所以值没变就不 PATCH —— 避免更新时多一次发布事件。
  // 首次部署时 DATA_HOST 必须等域名确认后才写（提前写会指到 pages.dev / 旧域名）。
  if (result.data.subdomain && result.control.name) {
    const expected = result.data.subdomain
    let needsConfigure = true
    try {
      const controlProject = await client.getPagesProject(options.accountId, result.control.name)
      const env = controlProject.deployment_configs?.production?.env_vars ?? {}
      const kv = controlProject.deployment_configs?.production?.kv_namespaces ?? {}
      needsConfigure = !(
        env.DATA_HOST?.value === expected &&
        env.PANEL_PATH?.value === effective.panelPath &&
        env.PANEL_PASSWORD?.value === effective.panelPassword &&
        (!options.scannerToken || env.SCANNER_TOKEN?.value === options.scannerToken) &&
        kv.KV?.namespace_id === options.kvNamespaceId &&
        kv.K?.namespace_id === options.kvNamespaceId
      )
      if (!needsConfigure) log('· 控制面配置已是最新，跳过 PATCH')
    } catch {
      needsConfigure = true
    }
    if (needsConfigure) {
      try {
        log(`· 正在写入控制面配置（DATA_HOST=${expected}）…`)
        await configureProject(
          client,
          options.accountId,
          result.control.name,
          '控制面',
          result,
          options,
          log,
          warnings,
          effective
        )
        log(`✅ 控制面配置已写入（DATA_HOST=${expected}）`)
      } catch (err) {
        warnings.push(
          `写入控制面配置失败：${err instanceof Error ? err.message : String(err)}\n` +
            '  → 已中止：DATA_HOST 没写对时发布控制面会让订阅节点全部指向错误地址。'
        )
        result.success = false
        return result
      }
    }
  } else {
    warnings.push('控制面缺少数据面域名：订阅里的节点地址可能为空，已中止控制面发布')
    result.success = false
    return result
  }

  const controlAttempt = await deployOnce({
    client,
    accountId: options.accountId,
    preferredName: controlName,
    code: controlCode,
    label: '控制面',
    result,
    options,
    effective,
    wait,
    log,
    warnings,
  })
  if (controlAttempt) {
    result.control.name = controlAttempt.project ?? controlName
    result.control.subdomain = controlAttempt.subdomain
  } else {
    // 控制面未确认成功：不得写成功清单，也不得向调用方报告成功。
    result.success = false
  }

  /* ---------------- 4. 写回部署清单（下次更新靠它识别同源项目） ---------------- */

  if (result.success !== false && result.control.subdomain && result.data.subdomain) {
    // 记录控制面自定义域名（只读展示用；绑定由控制面项目自己维护）。
    let controlCustomDomain = ''
    try {
      controlCustomDomain = await readPagesCustomDomain(
        client,
        options.accountId,
        result.control.name
      )
    } catch {
      /* 读不到不阻断部署 */
    }
    await persistManifest('ready', result.data.subdomain, controlCustomDomain)
    result.phase = 'ready'
    log('· 已记录部署清单（phase=ready），下次更新会自动识别同源项目')
  }

  return result
}

/** 生成随机后缀（换名重试用） */
function randomSuffix(length: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = randomBytes(length)
  let out = ''
  for (const byte of bytes) out += alphabet[byte % alphabet.length]
  return out
}

/** 部署结果（用于回写实际使用的项目名） */
interface DeployAttemptResult {
  /** 最终成功的项目名；失败时为 null */
  project: string | null
  subdomain: string
  deploymentId?: string
}

/**
 * 合并 Pages 项目的 production 部署配置：保留用户手动添加的环境变量 / KV 绑定，
 * 只覆盖 CFPilot 自己管理的键。
 *
 * Pages 的 PATCH 会以请求体替换 `deployment_configs.production` 中的对应字段，
 * 而部署流程只写入 UUID / WS_PATH 等固定变量。若直接提交，用户为了
 * SOCKS5 / HTTP_PROXY / PROXY_MODE 等手动加到项目上的环境变量会在下一次
 * 重新部署时被静默抹掉 —— 表现为「配了代理，重新部署后又变回直连」。
 */
export function mergePagesDeploymentConfig(
  existing: PagesDeploymentConfig | undefined,
  managed: {
    kv_namespaces: Record<string, { namespace_id: string }>
    env_vars: Record<string, { value: string }>
  }
): PagesDeploymentConfig {
  const merged: PagesDeploymentConfig = {
    env_vars: { ...(existing?.env_vars ?? {}), ...managed.env_vars },
    kv_namespaces: { ...(existing?.kv_namespaces ?? {}), ...managed.kv_namespaces },
  }
  if (existing?.compatibility_date) merged.compatibility_date = existing.compatibility_date
  if (existing?.compatibility_flags) merged.compatibility_flags = existing.compatibility_flags
  return merged
}

/**
 * 配置一个 Pages 项目的 KV 绑定与环境变量。
 *
 * 抽成独立函数的原因：命中 8000119 换名重试时，新项目也要配一遍。
 *
 * KV 绑定两个名字：
 *   - `KV`：CFPilot 内核读的名字（store.ts 用 env.KV）
 *   - `K` ：旧版风格的名字（vendor 源码里 `t.K`）
 * 少绑一个就会有一侧读不到配置。
 */
async function configureProject(
  client: CloudflareClient,
  accountId: string,
  project: string,
  label: string,
  result: PagesSplitDeployResult,
  options: PagesSplitDeployOptions,
  log: (m: string) => void,
  warnings: string[],
  effective: {
    panelPath: string
    panelPassword: string
    uuid: string
    trojanPassword: string
    wsPath: string
  }
): Promise<void> {
  const kvBindings = {
    KV: { namespace_id: options.kvNamespaceId },
    K: { namespace_id: options.kvNamespaceId },
  }

  const envVars: Record<string, { value: string }> =
    label === '控制面'
      ? {
          // 订阅鉴权在**控制面**完成（/sub/<UUID>）：authorizeSubscription 读
          // config.uuid（KV CONFIG > 环境变量）。新部署后 KV 有约 60 秒传播
          // 窗口，控制面边缘 isolate 可能读到尚未生效的 CONFIG —— 此时
          // config.uuid 为空，用户部署完立刻导入订阅会拿到 403「订阅令牌无效」，
          // 等一两分钟又莫名其妙好了。把凭据同时注入控制面环境变量后，
          // 鉴权在传播窗口内也能立即拿到正确 UUID（与数据面的同源值）。
          UUID: { value: effective.uuid },
          TROJAN_PASSWORD: { value: effective.trojanPassword },
          PANEL_PATH: { value: effective.panelPath },
          PANEL_PASSWORD: { value: effective.panelPassword },
          // 拆分部署：控制面用 DATA_HOST 指定节点域名
          DATA_HOST: { value: result.data.subdomain },
          ...(options.scannerToken ? { SCANNER_TOKEN: { value: options.scannerToken } } : {}),
        }
      : {
          UUID: { value: effective.uuid },
          TROJAN_PASSWORD: { value: effective.trojanPassword },
          // WS 路径：内核读 WS_PATH 或 PATH，这里两个都注入
          WS_PATH: { value: effective.wsPath },
          PATH: { value: effective.wsPath },
          ENABLE_TROJAN: { value: options.enableTrojan ? 'true' : 'false' },
          ENABLE_XHTTP: { value: options.enableXhttp ? 'true' : 'false' },
          // 出站前自动 DoH 解析优选 IP（自研数据面用；默认开启）
          ...(options.resolvePreferred === undefined
            ? {}
            : { RESOLVE_PREFERRED: { value: options.resolvePreferred ? 'true' : 'false' } }),
        }

  try {
    let existing: PagesDeploymentConfig | undefined
    try {
      const current = await client.getPagesProject(accountId, project)
      existing = current.deployment_configs?.production
    } catch {
      // 项目刚创建或读取失败时按「无既有配置」处理，不影响本次写入
    }
    const preserved = Object.keys(existing?.env_vars ?? {}).filter((key) => !(key in envVars))
    if (preserved.length > 0) {
      log(`· ${label}保留既有环境变量：${preserved.join('、')}`)
    }
    await client.updatePagesDeploymentConfig(
      accountId,
      project,
      mergePagesDeploymentConfig(existing, { kv_namespaces: kvBindings, env_vars: envVars })
    )
    log(`✅ ${label}已配置 KV 与环境变量`)
  } catch (err) {
    warnings.push(
      `${label}配置失败：${err instanceof Error ? err.message : String(err)}（会导致部署后变量不生效）`
    )
  }
}

/**
 * 部署一个 Pages 项目；**失败就停**。
 *
 * ## ⚠️ 为什么不再重试、不再换名
 *
 * 旧实现是「同名重试 3 次 → 换随机项目名再来 → 换名后再 3 次」，
 * 一次部署最坏能打出 **9 次部署请求 + 6 个新项目**。
 *
 * 而 Cloudflare 的账号级风控画像，正是按**发布事件的累积量**算的。
 * 用户反馈：连续部署导致账号被封 —— 8000119 命中后继续重试，
 * 写的还是同一份被标记的代码，等于把风控画像坐实。
 *
 * 所以这里的原则改成：**一次失败就停**。
 *
 *   - 不换项目名重建 —— 新项目同样是那份代码，风控判定不会因此改变；
 *   - 不同名重试     —— 平台已经明确拒绝了，再写一次只是累积风险；
 *   - 网络抖动也停   —— 让人手动重试，比机器替他多打几次更安全。
 *
 * 真要重试，请用户等一段时间后自己再点（间隔够长，风控画像不会继续累积）。
 */
export async function deployOnce(params: {
  client: CloudflareClient
  accountId: string
  preferredName: string
  code: string
  label: string
  result: PagesSplitDeployResult
  options: PagesSplitDeployOptions
  effective: {
    panelPath: string
    panelPassword: string
    uuid: string
    trojanPassword: string
    wsPath: string
  }
  wait: { timeoutMs: number; intervalMs: number }
  log: (m: string) => void
  warnings: string[]
  /**
   * 被替换掉的旧项目名（更新部署时才有）。
   *
   * 用于两件收尾工作：
   *   1. 把旧项目上的自定义域名迁到新项目（否则用户订阅地址全失效）；
   *   2. 迁移成功后删除旧项目（否则每次更新都留一个孤立项目）。
   */
  oldProject?: string
  /** 需要迁移的自定义域名（旧项目上绑定的） */
  customDomain?: string
}): Promise<DeployAttemptResult | null> {
  const { client, accountId, preferredName, code, label, result, options, effective, wait, log, warnings } = params
  if (!code) {
    warnings.push(`${label}产物为空，跳过部署`)
    return null
  }

  const slot = label === '数据面' ? result.data : result.control

  /**
   * 收尾：迁移自定义域名 + 删除旧项目。
   *
   * 只在**确实换了项目**（新名 ≠ 旧名）时执行。
   *
   * ## 顺序（真机实测得出，不能改）
   *
   * ```
   * 1. 旧项目解绑域名   ← 必须！Pages 的同一域名同时只能挂一个项目
   * 2. 新项目绑定域名
   * 3. 删除旧项目
   * ```
   *
   * 跳过第 1 步会报 `You have already added this custom domain`
   * ；第 3 步必须在第 2 步之后，
   * 否则域名会在一段时间内指向不存在的项目。
   */
  const migrateAndCleanup = async (newName: string): Promise<void> => {
    const oldName = params.oldProject
    if (!oldName || oldName === newName) return

    // 1) 迁移自定义域名：先解绑旧的，再绑新的
    const domain = params.customDomain
    if (domain) {
      // 1a) 旧项目解绑（失败不阻断：可能本来就没绑在这上面）
      try {
        await client.removePagesDomain(accountId, oldName, domain)
        log(`· 已从旧项目 ${oldName} 解绑域名 ${domain}`)
      } catch {
        /* 解绑失败继续尝试绑定，让真正的错误在下一步暴露 */
      }

      // 1b) 新项目绑定
      try {
        await client.addPagesDomain(accountId, newName, domain)
        log(`✅ ${label}自定义域名已迁移到新项目：${domain}`)
      } catch (err) {
        warnings.push(
          `自定义域名迁移失败（${domain} → ${newName}）：${err instanceof Error ? err.message : String(err)}\n` +
            `  → 请手动到 Cloudflare 控制台把该域名改绑到 ${newName}，否则订阅地址会失效。`
        )
        // 迁移失败就别删旧项目 —— 旧项目还挂着用户唯一的访问入口
        return
      }
    }

    // 2) 删除旧项目（域名已迁走或本来就没有）
    try {
      await client.deletePagesProject(accountId, oldName)
      log(`✅ 已删除被替换的旧${label}项目：${oldName}`)
    } catch (err) {
      warnings.push(`删除旧${label}项目失败（${oldName}）：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const name = preferredName
  {
    {
      try {
        const deployment = await client.deployPagesWorker(accountId, name, { code })
        slot.name = name
        slot.deploymentId = deployment.id
        log(`✅ ${label}已触发部署：${name}（${deployment.id}）`)

        const final = await waitForDeployment(client, accountId, name, wait, log)
        if (final?.latest_stage?.status === 'success') {
          log(`✅ ${label}部署完成：${name}`)
          // 成功后同步 subdomain
          try {
            const project = await client.getPagesProject(accountId, name)
            slot.subdomain = project.subdomain
          } catch {
            /* subdomain 取不到不影响主流程 */
          }
          // 换名成功：迁域名、删旧项目
          await migrateAndCleanup(name)
          return { project: name, subdomain: slot.subdomain, deploymentId: deployment.id }
        }
        warnings.push(`${label}部署未确认成功（项目 ${name}，状态：${final?.latest_stage?.status ?? '未知'}）`)
        // failure/canceled/超时一律视为失败：调用方不得继续部署下一面或写入成功清单。
        return null
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const blocked = /8000119|has been blocked/i.test(message)
        warnings.push(
          `${label}部署失败：${message}` +
            (blocked ? '（平台已拒绝这次部署）' : '') +
            '\n' +
            `  → 已停止，不再重试，也不再换项目名重建。\n` +
            `  → 连续重试会累积账号的风控画像，可能导致账号被封。\n` +
            `  → 请到 Cloudflare 控制台查看该项目状态；若是风控拦截，等一段时间后手动再试。`
        )
        return null
      }
    }
  }
  return null
}
