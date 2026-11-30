/**
 * Workers 数据面部署原语。
 *
 * 对应 Go 版 packages/desktop/internal/deploy/workers.go —— 语义必须完全一致。
 *
 * ## 自定义域名（2026-11 起由工具托管）
 *
 * Workers 通道的硬约束：workers.dev 的**生产域名会被阻断**，节点必须走自定义域名；
 * 绑定接口返回 200 只代表「已受理」，可达性还要轮询确认。
 *
 * 因此数据面的发布顺序固定为：
 *   1. 上传脚本（普通 workers.dev 先可用）；
 *   2. 幂等绑定自定义域名（同服务换域名不自动解绑）；
 *   3. 多轮确认 DNS / 后台绑定 / HTTPS 版本端点；
 *   4. 确认通过后才关闭 workers.dev 路由（否则控制面已经写进 DATA_HOST，
 *      而数据面唯一的入口还没就绪）。
 *
 * 失败时**绝不回落到 workers.dev**：调用方会停在 `domain-pending`，
 * 保留已上传的脚本与绑定，重跑同一 KV 只做只读确认，不重复发布。
 */
import { DataHostError, ensureWorkerDomainBinding, pollDataDomainReady, type DomainBinding, type DomainReadiness } from './domain'
import { CloudflareError, type CloudflareClient, type ScriptBinding } from './cf-api'

/** 数据面部署形态（Pages 默认；Workers 必须绑自定义域名） */
export type DataPlaneMode = 'pages' | 'workers'

/** Worker 的 compatibility_date。固定值而不是取当天：产物必须可复现。 */
export const WORKERS_COMPAT_DATE = '2026-10-01'

/** Workers 模式需要的额外权限（自定义域名走 Workers Routes） */
export const WORKERS_PERMISSION_HINT = {
  scripts: 'Token 中添加 Account / Workers Scripts / Edit',
  domains: 'Token 中添加 Account / Workers Routes / Edit（自定义域名）',
  zone: 'Token 中添加 Zone / Zone / Read（用于确认域名归属 Zone）',
} as const

/** 判断是否是 401/403 类权限错误 */
export function isPermissionError(err: unknown): boolean {
  if (err instanceof CloudflareError) return err.status === 401 || err.status === 403
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('403') ||
    msg.includes('401') ||
    msg.includes('authentication error') ||
    msg.includes('permission')
  )
}

/** 生成权限错误提示；非权限错误返回 null */
export function describeWorkersPermissionError(err: unknown, kind: keyof typeof WORKERS_PERMISSION_HINT): string | null {
  if (!isPermissionError(err)) return null
  const detail = err instanceof Error ? err.message : String(err)
  return (
    `Token 缺少「${kind === 'scripts' ? 'Workers 脚本' : kind === 'domains' ? 'Workers 自定义域名' : 'Zone 读取'}」权限（${detail}）。\n` +
    `  → ${WORKERS_PERMISSION_HINT[kind]}\n` +
    '  → Workers 模式必须绑定自定义域名；不想加权限就把数据面部署模式改回 Pages。'
  )
}

/** 计算 Worker 的 workers.dev 生产域名（仅用于日志/预览，不再作为节点域名） */
export function workersDevHost(name: string, subdomain: string): string {
  const sub = (subdomain ?? '').trim()
  if (!sub) return `${name}.workers.dev`
  return `${name}.${sub}.workers.dev`
}

/** 构造脚本绑定（KV + 明文变量），与 Go 版 workersBindings 一一对应 */
export function workersBindings(options: {
  kvNamespaceId: string
  uuid: string
  trojanPassword: string
  wsPath: string
  enableTrojan: boolean
  enableXhttp: boolean
  resolvePreferred?: boolean
}): Array<{ type: string; name: string; namespace_id?: string; text?: string }> {
  const out: Array<{ type: string; name: string; namespace_id?: string; text?: string }> = [
    { type: 'kv_namespace', name: 'KV', namespace_id: options.kvNamespaceId },
    { type: 'plain_text', name: 'UUID', text: options.uuid },
    { type: 'plain_text', name: 'TROJAN_PASSWORD', text: options.trojanPassword },
    { type: 'plain_text', name: 'WS_PATH', text: options.wsPath },
    { type: 'plain_text', name: 'PATH', text: options.wsPath },
    { type: 'plain_text', name: 'ENABLE_TROJAN', text: String(options.enableTrojan) },
    { type: 'plain_text', name: 'ENABLE_XHTTP', text: String(options.enableXhttp) },
  ]
  if (options.resolvePreferred !== undefined) {
    out.push({ type: 'plain_text', name: 'RESOLVE_PREFERRED', text: String(options.resolvePreferred) })
  }
  return out
}

/**
 * 部署前权限预检（只读，不创建任何资源）。
 *
 * 现在额外要求「读 Worker 自定义域名」权限 —— 绑定/复用/冲突判定都靠它。
 * 这一步在建 KV 之前、上传脚本之前完成。
 */
export async function preflightWorkersDataPlane(
  client: CloudflareClient,
  accountId: string,
  log: (message: string) => void,
  warnings: string[]
): Promise<void> {
  log('· 预检 Workers 数据面所需权限…')
  try {
    await client.listScripts(accountId)
  } catch (err) {
    const hint = describeWorkersPermissionError(err, 'scripts')
    if (hint) throw new Error(hint)
    warnings.push(`无法读取 Worker 脚本列表（${err instanceof Error ? err.message : String(err)}）；继续尝试部署`)
  }
  try {
    await client.listWorkerDomains(accountId)
  } catch (err) {
    const hint = describeWorkersPermissionError(err, 'domains')
    if (hint) throw new Error(hint)
    warnings.push(`无法读取 Worker 自定义域名列表（${err instanceof Error ? err.message : String(err)}）；绑定阶段可能失败`)
  }
  try {
    const subdomain = await client.getWorkersSubdomain(accountId)
    if (!subdomain) {
      warnings.push(
        '账号尚未注册 workers.dev 子域；这不影响自定义域名，' +
          '但首次上传需要平台分配脚本地址，若上传失败请先到控制台启用一次 workers.dev。'
      )
    } else {
      log(`  · workers.dev 子域：${subdomain}（仅用于发布，节点域名用自定义域名）`)
    }
  } catch (err) {
    warnings.push(`读取 workers.dev 子域失败（${err instanceof Error ? err.message : String(err)}）；继续`)
  }
  log('✅ Workers 数据面预检通过')
}

export interface WorkersDataPlaneOptions {
  client: CloudflareClient
  accountId: string
  /** Worker 脚本名（也是 service 名） */
  name: string
  /** 数据面产物 */
  code: string
  bindings: ScriptBinding[]
  /** 必需的节点域名（规范化后） */
  dataHost: string
  /** 控制面项目名（用于防止把控制面域名当节点域名） */
  controlProject?: string
  /** dataHost 所属 Zone（复用已有绑定时可为空） */
  zoneId: string
  /** 复用 pending 状态：只绑定/确认，不重新上传脚本 */
  resume?: boolean
  /** 本次构建指纹（用于校验版本端点） */
  expectedBuild?: string
  /** 域名确认超时（默认 180 秒） */
  domainTimeoutMs?: number
  domainScheduleMs?: number[]
  /** 测试注入 */
  fetchImpl?: typeof fetch
  waitImpl?: (ms: number) => Promise<void>
  now?: () => number
  log: (message: string) => void
  warnings: string[]
}

export interface WorkersDataPlaneResult {
  name: string
  /** 最终节点域名（= dataHost，永远不是 workers.dev） */
  host: string
  /** workers.dev 地址，仅用于日志 */
  devHost: string
  domainId?: string
  /** 本次是否调用了绑定 API */
  attached: boolean
  /** 域名生效确认结果（ok=false 时调用方写 pending 并停止） */
  readiness: DomainReadiness
}

/**
 * 检查节点域名是否「串号」：控制面域名，或账号里别的 Worker 已绑的域名。
 *
 * 返回空串表示没问题；否则返回可直接展示的原因。
 * 同 Worker 已绑**另一个**域名的情况由 ensureWorkerDomainBinding 拦（不自动解绑）。
 */
export async function findNodeHostClash(
  client: CloudflareClient,
  accountId: string,
  controlProject: string,
  dataPlaneName: string,
  host: string
): Promise<string> {
  const target = host.trim().toLowerCase()
  if (!target) return ''
  if (controlProject) {
    try {
      const records = await client.listPagesDomainRecords(accountId, controlProject)
      const hit = records.find((d) => (d.name ?? '').trim().toLowerCase() === target)
      if (hit) {
        return `节点域名 ${host} 是**控制面**项目 ${controlProject} 的自定义域名，不能用作数据面节点域名（控制面不转发代理流量）`
      }
    } catch {
      /* 读不到就退回项目详情 */
    }
    try {
      const project = await client.getPagesProject(accountId, controlProject)
      for (const domain of project.domains ?? []) {
        if (domain.trim().toLowerCase() === target) {
          return `节点域名 ${host} 是**控制面**的域名，不能用作数据面节点域名（控制面不转发代理流量，节点会全部连不上）`
        }
      }
    } catch {
      /* 读不到就跳过 */
    }
  }
  try {
    const domains = await client.listWorkerDomains(accountId)
    for (const domain of domains) {
      if (domain.service !== dataPlaneName && (domain.hostname ?? '').trim().toLowerCase() === target) {
        return `节点域名 ${host} 已绑定在账号里的另一个 Worker（${domain.service}）上，不能同时用作数据面节点域名`
      }
    }
  } catch {
    /* 读不到就跳过 */
  }
  return ''
}

/**
 * 部署 Worker 数据面并确认自定义域名生效。
 *
 * 域名绑定冲突 / 权限不足直接抛错（终局错误，不进入轮询）；
 * 域名暂未生效返回 readiness.ok=false，由调用方写 `domain-pending` 清单。
 */
export async function deployWorkersDataPlane(options: WorkersDataPlaneOptions): Promise<WorkersDataPlaneResult> {
  const { client, accountId, name, dataHost, zoneId, log, warnings } = options
  const host = dataHost.trim().toLowerCase()
  if (!host) {
    throw new DataHostError('Workers 模式必须提供数据面自定义域名（不能回落到 workers.dev）')
  }
  const clash = await findNodeHostClash(client, accountId, options.controlProject ?? '', name, host)
  if (clash) throw new DataHostError(clash)
  if (!options.resume) {
    log(`· 上传数据面 Worker ${name}（compatibility_date=${WORKERS_COMPAT_DATE}）…`)
    await client.uploadScript(accountId, name, {
      mainModule: 'worker.js',
      code: options.code,
      compatibilityDate: WORKERS_COMPAT_DATE,
      bindings: options.bindings,
    })
  } else {
    log(`· 数据面 Worker ${name} 已发布，跳过上传（继续确认域名）`)
  }
  const binding: DomainBinding = await ensureWorkerDomainBinding(client, accountId, {
    host,
    service: name,
    zoneId,
    log,
  })
  const readiness = await pollDataDomainReady({
    client,
    accountId,
    kind: 'workers',
    host,
    resource: name,
    expectedBuild: options.expectedBuild,
    timeoutMs: options.domainTimeoutMs,
    scheduleMs: options.domainScheduleMs,
    fetchImpl: options.fetchImpl,
    sleep: options.waitImpl,
    now: options.now,
    log,
  })
  let devHost = ''
  try {
    devHost = workersDevHost(name, await client.getWorkersSubdomain(accountId))
  } catch {
    devHost = workersDevHost(name, '')
  }
  if (!readiness.ok) {
    return { name, host, devHost, domainId: binding.domainId, attached: binding.attached, readiness }
  }
  // 只有自定义域名确认可用后才关闭 workers.dev 生产路由。
  try {
    await client.putScriptSubdomain(accountId, name, false, false)
    log(`  · 已关闭 ${devHost} 生产路由（节点只走 ${host}）`)
  } catch (err) {
    warnings.push(`自定义域名已生效，但关闭 workers.dev 路由失败：${err instanceof Error ? err.message : String(err)}`)
  }
  log(`✅ 数据面自定义域名已生效：https://${host}`)
  return { name, host, devHost, domainId: binding.domainId, attached: binding.attached, readiness }
}

export async function deleteWorkersDataPlane(
  client: CloudflareClient,
  accountId: string,
  name: string,
  log: (message: string) => void = () => {}
): Promise<void> {
  await client.deleteScript(accountId, name)
  log(`✅ 已删除旧 Workers 数据面：${name}`)
}
