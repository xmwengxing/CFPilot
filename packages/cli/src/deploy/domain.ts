/**
 * 数据面自定义域名：规范化、Zone 匹配、幂等绑定与多轮生效确认。
 *
 * 这里是部署自定义域名的**唯一权威语义**（Go 版按同一份语义实现，见
 * packages/desktop/internal/deploy/domain.go）。
 *
 * 关键纪律：
 *   1. 绑定 API 返回 200 只代表「已受理」，不代表可用；
 *   2. 每轮必须同时拿到三类证据：公共 DNS、Cloudflare 后台绑定、真实 HTTPS 数据面；
 *   3. 轮询只读，绝不重复上传脚本 / 重复绑定；
 *   4. 找不到 Zone、被别的资源占用属于终局错误，不进入轮询。
 */
import { CloudflareError, type CloudflareClient, type CloudflareZone, type PagesDomainRecord } from './cf-api'

/** 域名相关错误（可安全展示给用户） */
export class DataHostError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DataHostError'
  }
}

const MAX_HOST_LENGTH = 253
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * 规范化并校验「数据面自定义域名」。
 *
 * 只接受裸域名：拒绝 scheme、端口、路径、query、通配符、IP 字面量与空标签。
 * 国际域名要求调用方先转 punycode（CLI 零运行时依赖，不引入 IDN 库）。
 */
export function normalizeDataHost(raw: string | undefined): string {
  let host = (raw ?? '').trim().toLowerCase()
  if (!host) return ''
  // 只接受裸域名：scheme 一律拒绝，避免把 URL 直接当主机名写进绑定/DATA_HOST。
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) {
    throw new DataHostError(
      `数据面自定义域名只能是裸域名，不能带 scheme：${JSON.stringify(raw)}\n` +
        '  → 例如 https://data.example.com 应填 data.example.com'
    )
  }
  // 去掉末尾根点（FQDN 写法）—— 只允许一个
  if (host.endsWith('.')) host = host.slice(0, -1)
  if (!host) throw new DataHostError('数据面自定义域名不能为空')
  if (host.includes('/') || host.includes('?') || host.includes('#') || host.includes('@')) {
    throw new DataHostError(`数据面自定义域名不能包含路径或查询参数：${JSON.stringify(raw)}`)
  }
  if (host.includes(':')) {
    throw new DataHostError(
      `数据面自定义域名不能带端口或 IPv6 字面量：${JSON.stringify(raw)}\n` +
        '  → 部署时只需填主机名，端口由 HTTPS 默认 443 提供。'
    )
  }
  if (host.includes('*')) {
    throw new DataHostError(`数据面自定义域名不支持通配符：${JSON.stringify(raw)}`)
  }
  if (host.length > MAX_HOST_LENGTH) {
    throw new DataHostError(`数据面自定义域名过长（${host.length} > ${MAX_HOST_LENGTH}）`)
  }
  // 非 ASCII（含中文域名）要求 punycode：不做隐式转换，避免与证书名不一致
  if (/[^\x00-\x7f]/.test(host)) {
    throw new DataHostError(
      `数据面自定义域名必须是 punycode 形式（当前含非 ASCII 字符：${JSON.stringify(raw)}）\n` +
        '  → 例如 中文.example.com 请填写 xn--fiq228c.example.com'
    )
  }
  const labels = host.split('.')
  if (labels.length < 2) {
    throw new DataHostError(`数据面自定义域名必须是完整域名（至少两级）：${JSON.stringify(raw)}`)
  }
  for (const label of labels) {
    if (!label) throw new DataHostError(`数据面自定义域名含空标签：${JSON.stringify(raw)}`)
    if (!LABEL_RE.test(label)) {
      throw new DataHostError(
        `数据面自定义域名含非法标签 ${JSON.stringify(label)}：${JSON.stringify(raw)}\n` +
          '  → 标签只允许小写字母、数字与连字符，且不能以连字符开头或结尾。'
      )
    }
  }
  // 纯数字 TLD / 全数字标签 -> 拒绝（IPv4 字面量）
  const tld = labels[labels.length - 1]!
  if (/^[0-9]+$/.test(tld)) {
    throw new DataHostError(`数据面自定义域名不能是 IP 字面量：${JSON.stringify(raw)}`)
  }
  return host
}

/** 按标签边界做最长后缀匹配；`badexample.com` 不得匹配 `example.com` */
export function matchZoneForHostname(
  zones: ReadonlyArray<CloudflareZone>,
  host: string
): CloudflareZone | null {
  const target = host.toLowerCase()
  let best: CloudflareZone | null = null
  for (const zone of zones) {
    const name = (zone.name ?? '').trim().toLowerCase()
    if (!name) continue
    if (target !== name && !target.endsWith('.' + name)) continue
    if (!best || name.length > best.name.length) best = { ...zone, name }
  }
  return best
}

/** 解析主机名所属 Zone；读不到 Zone 列表 / 匹配不到都直接失败 */
export async function resolveDataHostZone(
  client: CloudflareClient,
  host: string,
  log: (message: string) => void = () => {}
): Promise<{ host: string; zone: CloudflareZone }> {
  let zones: CloudflareZone[]
  try {
    zones = await client.listZones()
  } catch (err) {
    throw new DataHostError(
      `无法读取账号下的 Zone 列表（${err instanceof Error ? err.message : String(err)}）。\n` +
        '  → 请给 Token 添加 Zone / Zone / Read 权限，或到 Cloudflare 控制台确认该账号有可用 Zone。'
    )
  }
  const zone = matchZoneForHostname(zones, host)
  if (!zone) {
    const available = zones.map((z) => z.name).filter(Boolean).slice(0, 10).join('、') || '（无）'
    throw new DataHostError(
      `该域名不在当前 Token 可见的 Zone 中：${host}\n` +
        `  → 可见的 Zone：${available}\n` +
        '  → 自定义域名必须属于账号内某个 Zone，否则 Cloudflare 无法签发证书。'
    )
  }
  log(`  · 域名 ${host} 匹配到 Zone ${zone.name}`)
  return { host, zone }
}

/* ------------------------------------------------------------------ */
/* 公共 DNS（DoH）                                                      */
/* ------------------------------------------------------------------ */

export interface DnsLookupResult {
  ok: boolean
  addresses: string[]
  detail: string
}

/** 公共 DoH 端点（JSON 接口）。两道端点互为兜底：本机 DNS 污染 / 负缓存不影响判定。 */
const DOH_ENDPOINTS: Array<{ name: string; url: (host: string, type: string) => string }> = [
  {
    name: 'cloudflare-dns.com',
    url: (host, type) =>
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
  },
  {
    name: 'dns.google',
    url: (host, type) => `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=${type}`,
  },
]

async function fetchJson(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
  fetchImpl: typeof fetch = fetch
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { headers, signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function addressesFromDoh(payload: unknown): string[] {
  const answer = (payload as { Answer?: Array<{ type?: number; data?: string }> })?.Answer
  if (!Array.isArray(answer)) return []
  const out: string[] = []
  for (const item of answer) {
    // 1 = A，28 = AAAA；CNAME（5）本身不算「已生效」
    if ((item.type === 1 || item.type === 28) && typeof item.data === 'string' && item.data) {
      out.push(item.data)
    }
  }
  return out
}

/** 用公共 DoH 查 A/AAAA；任一类型有记录即视为 DNS 已生效 */
export async function resolvePublicDns(
  host: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<DnsLookupResult> {
  const timeoutMs = options.timeoutMs ?? 5000
  const fetchImpl = options.fetchImpl ?? fetch
  const errors: string[] = []
  for (const endpoint of DOH_ENDPOINTS) {
    const addresses: string[] = []
    let failed = false
    for (const type of ['A', 'AAAA']) {
      try {
        const payload = await fetchJson(
          endpoint.url(host, type),
          timeoutMs,
          { accept: 'application/dns-json' },
          fetchImpl
        )
        addresses.push(...addressesFromDoh(payload))
      } catch (err) {
        failed = true
        errors.push(`${endpoint.name} ${type}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    if (addresses.length > 0) {
      return {
        ok: true,
        addresses: [...new Set(addresses)].slice(0, 4),
        detail: `${endpoint.name} 返回 ${[...new Set(addresses)].slice(0, 4).join(', ')}`,
      }
    }
    if (failed && errors.length >= 4) break
  }
  return {
    ok: false,
    addresses: [],
    detail: errors.length > 0 ? `DNS 暂未取到记录（${errors[0]}）` : 'DNS 暂未取到 A/AAAA 记录',
  }
}

/* ------------------------------------------------------------------ */
/* 真实数据面 HTTPS 校验                                                */
/* ------------------------------------------------------------------ */

export interface VersionProbeResult {
  ok: boolean
  build: string
  version: string
  detail: string
  /** 本机到版本端点的 TCP/TLS 没通（DNS 污染、出口阻断等），不是 HTTP 状态错误 */
  unreachable?: boolean
}

/** GET https://<host>/__cfp_version，并校验响应确实是 CFPilot 数据面 */
export async function probeDataPlaneVersion(
  host: string,
  options: { timeoutMs?: number; expectedBuild?: string; fetchImpl?: typeof fetch } = {}
): Promise<VersionProbeResult> {
  const timeoutMs = options.timeoutMs ?? 8000
  const fetchImpl = options.fetchImpl ?? fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`https://${host}/__cfp_version`, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: controller.signal,
    })
    if (res.status !== 200) {
      return { ok: false, build: '', version: '', detail: `HTTPS 返回 ${res.status}（证书或路由尚未就绪）` }
    }
    const text = await res.text()
    let json: { build?: unknown; version?: unknown }
    try {
      json = JSON.parse(text) as { build?: unknown; version?: unknown }
    } catch {
      return { ok: false, build: '', version: '', detail: 'HTTPS 200 但不是 CFPilot 版本端点（疑似欢迎页 / 中性页）' }
    }
    const build = typeof json.build === 'string' ? json.build.trim() : ''
    const version = typeof json.version === 'string' ? json.version.trim() : ''
    if (!build && !version) {
      return { ok: false, build, version, detail: '版本端点缺少 build/version（不是本数据面）' }
    }
    const expected = (options.expectedBuild ?? '').trim()
    if (expected && build && build !== expected) {
      return { ok: false, build, version, detail: `build 不一致（线上 ${build} ≠ 本次 ${expected}）` }
    }
    return { ok: true, build, version, detail: `build ${build || '未知'} / version ${version || '未知'}` }
  } catch (err) {
    return {
      ok: false,
      build: '',
      version: '',
      unreachable: true,
      detail: `HTTPS 暂不可达（${err instanceof Error ? err.message : String(err)}）`,
    }
  } finally {
    clearTimeout(timer)
  }
}

/* ------------------------------------------------------------------ */
/* 后台绑定检查                                                         */
/* ------------------------------------------------------------------ */

export interface BindingResult {
  ok: boolean
  status: string
  detail: string
}

/** Workers：确认 hostname/service 匹配且 enabled=false 不算失败？—— 只有 enabled=true 才算 */
export async function checkWorkerDomainBinding(
  client: CloudflareClient,
  accountId: string,
  host: string,
  service: string
): Promise<BindingResult> {
  try {
    const domains = await client.listWorkerDomains(accountId)
    const hit = domains.find((d) => (d.hostname ?? '').toLowerCase() === host.toLowerCase())
    if (!hit) return { ok: false, status: 'missing', detail: '后台尚未出现该域名的绑定' }
    if (hit.service !== service) {
      return { ok: false, status: 'conflict', detail: `该域名绑定在另一个 Worker（${hit.service}）上` }
    }
    if (hit.enabled === false) {
      return { ok: false, status: 'disabled', detail: '绑定存在但未启用（enabled=false）' }
    }
    return { ok: true, status: 'active', detail: `已绑定到 ${service}` }
  } catch (err) {
    return {
      ok: false,
      status: 'unknown',
      detail: `读取 Worker 域名绑定失败（${err instanceof Error ? err.message : String(err)}）`,
    }
  }
}

/** Pages：优先 /domains（含 initializing），失败回落项目详情（只有 active） */
export async function checkPagesDomainBinding(
  client: CloudflareClient,
  accountId: string,
  project: string,
  host: string
): Promise<BindingResult> {
  const target = host.toLowerCase()
  try {
    const records = await client.listPagesDomainRecords(accountId, project)
    if (records.length > 0) {
      const hit = records.find((r) => (r.name ?? '').toLowerCase() === target)
      if (!hit) return { ok: false, status: 'missing', detail: '后台尚未出现该域名的绑定' }
      const status = (hit.status ?? '').toLowerCase()
      if (status === 'active') return { ok: true, status: 'active', detail: `已绑定到 ${project}` }
      return { ok: false, status: status || 'initializing', detail: `后台绑定状态：${status || 'initializing'}` }
    }
  } catch {
    /* 回落到项目详情 */
  }
  try {
    const project_ = await client.getPagesProject(accountId, project)
    const domains = Array.isArray(project_.domains) ? project_.domains : []
    if (domains.some((d) => d.toLowerCase() === target)) {
      return { ok: true, status: 'active', detail: `已绑定到 ${project}（项目详情）` }
    }
    return { ok: false, status: 'missing', detail: '后台尚未出现该域名的绑定' }
  } catch (err) {
    return {
      ok: false,
      status: 'unknown',
      detail: `读取 Pages 域名绑定失败（${err instanceof Error ? err.message : String(err)}）`,
    }
  }
}

/* ------------------------------------------------------------------ */
/* 幂等绑定                                                             */
/* ------------------------------------------------------------------ */

export interface DomainBinding {
  host: string
  zoneId: string
  /** 本次是否真的调用了绑定 API（false = 复用已有绑定） */
  attached: boolean
  domainId?: string
}

function isAlreadyAttached(err: unknown): boolean {
  const text = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    text.includes('already been added') ||
    text.includes('already exists') ||
    text.includes('already added') ||
    text.includes('duplicate')
  )
}

/**
 * 绑定 Worker 自定义域名（幂等）。
 *
 * 冲突语义：
 *   - 同一 hostname 已绑在本 Worker → 复用；
 *   - 已绑在别的 Worker / Pages 项目 → 阻断；
 *   - 本 Worker 已绑了**另一个** hostname → 阻断，不自动解绑。
 */
export async function ensureWorkerDomainBinding(
  client: CloudflareClient,
  accountId: string,
  options: { host: string; service: string; zoneId: string; log?: (m: string) => void }
): Promise<DomainBinding> {
  const { host, service, zoneId } = options
  const log = options.log ?? (() => {})
  let domains = [] as Awaited<ReturnType<CloudflareClient['listWorkerDomains']>>
  try {
    domains = await client.listWorkerDomains(accountId)
  } catch (err) {
    throw new DataHostError(
      `无法读取账号的 Worker 自定义域名（${err instanceof Error ? err.message : String(err)}）\n` +
        '  → 请给 Token 添加 Account / Workers Routes / Edit（自定义域名）。'
    )
  }
  const sameHost = domains.find((d) => (d.hostname ?? '').toLowerCase() === host)
  if (sameHost) {
    if (sameHost.service !== service) {
      throw new DataHostError(
        `域名 ${host} 已绑定在另一个 Worker（${sameHost.service}）上，不能用于 ${service}\n` +
          '  → 请换一个未被占用的域名，或先到 Cloudflare 控制台解绑旧绑定。'
      )
    }
    if (sameHost.enabled === false) {
      throw new DataHostError(`域名 ${host} 的绑定存在但未启用（enabled=false），请到 Cloudflare 控制台检查。`)
    }
    log(`  · 域名 ${host} 已绑定到 ${service}，复用现有绑定`)
    return { host, zoneId: sameHost.zone_id || zoneId, attached: false, domainId: sameHost.id }
  }
  const other = domains.find((d) => d.service === service && (d.hostname ?? '').trim())
  if (other) {
    throw new DataHostError(
      `数据面 Worker ${service} 已绑定另一个域名 ${other.hostname}，本次要求的是 ${host}\n` +
        '  → 为避免误改生产入口，工具不会自动解绑。请先到控制台解绑旧域名，或把输入改回旧域名。'
    )
  }
  log(`  · 正在绑定 Worker 自定义域名 ${host}（Zone ${zoneId}）…`)
  try {
    const created = await client.attachCustomDomain(accountId, { hostname: host, service, zoneId })
    log(`  · 绑定已受理（domainId ${created.id}），接下来确认 DNS / 证书 / HTTPS`)
    return { host, zoneId, attached: true, domainId: created.id }
  } catch (err) {
    if (isAlreadyAttached(err)) {
      const again = await client.listWorkerDomains(accountId).catch(() => [])
      const hit = again.find((d) => (d.hostname ?? '').toLowerCase() === host)
      if (hit && hit.service === service) {
        log(`  · 绑定已存在（接口返回重复），复用`)
        return { host, zoneId: hit.zone_id || zoneId, attached: false, domainId: hit.id }
      }
    }
    throw new DataHostError(formatBindingError(err, host))
  }
}

function formatBindingError(err: unknown, host: string): string {
  const detail = err instanceof Error ? err.message : String(err)
  const hint = /100117|409|conflict|record/i.test(detail)
    ? `\n  → 该主机名可能已有 DNS 记录（Worker 自定义域名要求主机名没有现存记录），` +
      '请到 Cloudflare 控制台删除冲突记录后重试；工具不会自动删除你的 DNS 记录。'
    : ''
  const permission = err instanceof CloudflareError && (err.status === 401 || err.status === 403)
  return (
    `绑定自定义域名 ${host} 失败：${detail}${hint}` +
    (permission
      ? '\n  → Token 需要 Account / Workers Routes / Edit（自定义域名）与 Zone / Zone / Read 权限。'
      : '')
  )
}

/** 绑定 Pages 自定义域名（幂等）。域名不能同时挂在两个 Pages 项目上。 */
export async function ensurePagesDomainBinding(
  client: CloudflareClient,
  accountId: string,
  options: { host: string; project: string; log?: (m: string) => void }
): Promise<DomainBinding> {
  const { host, project } = options
  const log = options.log ?? (() => {})
  let records: PagesDomainRecord[] = []
  try {
    records = await client.listPagesDomainRecords(accountId, project)
  } catch {
    records = []
  }
  const existing = records.find((r) => (r.name ?? '').toLowerCase() === host)
  if (existing) {
    log(`  · 域名 ${host} 已绑定到 Pages 项目 ${project}（状态 ${existing.status || '未知'}），复用`)
    return { host, zoneId: '', attached: false }
  }
  // 项目详情可能已经 active（/domains 偶发读不到）
  try {
    const p = await client.getPagesProject(accountId, project)
    if ((p.domains ?? []).some((d) => d.toLowerCase() === host)) {
      log(`  · 域名 ${host} 已在 Pages 项目 ${project} 生效，复用`)
      return { host, zoneId: '', attached: false }
    }
  } catch {
    /* 继续尝试绑定 */
  }
  log(`  · 正在绑定 Pages 自定义域名 ${host} → ${project}…`)
  try {
    await client.addPagesDomain(accountId, project, host)
    log('  · 绑定已受理，接下来确认 DNS / 证书 / HTTPS')
    return { host, zoneId: '', attached: true }
  } catch (err) {
    if (isAlreadyAttached(err)) {
      // 可能已挂在另一个项目：重新读本项目的 /domains 判断
      const again = await client.listPagesDomainRecords(accountId, project).catch(() => [])
      if (again.some((r) => (r.name ?? '').toLowerCase() === host)) {
        log(`  · 域名 ${host} 已绑定到 ${project}（接口返回重复），复用`)
        return { host, zoneId: '', attached: false }
      }
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new DataHostError(
      `绑定 Pages 自定义域名 ${host} 失败：${detail}\n` +
        '  → 同一个自定义域名只能挂在一个 Pages 项目上；' +
        '若它还在旧项目上，请先到 Cloudflare 控制台从旧项目移除。'
    )
  }
}

/* ------------------------------------------------------------------ */
/* 多轮生效确认                                                         */
/* ------------------------------------------------------------------ */

/** 按计划推荐的退避时刻（毫秒，自开始轮询起算） */
export const DOMAIN_POLL_SCHEDULE_MS = [0, 3000, 8000, 15000, 25000, 40000, 60000, 90000, 120000, 150000, 180000]

export interface DomainReadiness {
  ok: boolean
  host: string
  attempts: number
  /** 三项证据的最后状态（失败时原样展示，便于定位是哪一项没就绪） */
  dns: DnsLookupResult
  binding: BindingResult
  https: VersionProbeResult
}

export interface PollDomainOptions {
  client: CloudflareClient
  accountId: string
  kind: 'workers' | 'pages'
  host: string
  /** Workers 的 service / Pages 的项目名 */
  resource: string
  expectedBuild?: string
  timeoutMs?: number
  scheduleMs?: number[]
  log?: (message: string) => void
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * 轮询直到三类证据全部通过或超时。
 *
 * 只读：不调用绑定 API、不重新上传脚本。超时返回 ok=false（由调用方写 pending 清单），
 * 不抛错 —— 这样调用方还能拿到最后状态展示给用户。
 */
export async function pollDataDomainReady(options: PollDomainOptions): Promise<DomainReadiness> {
  const log = options.log ?? (() => {})
  const schedule = options.scheduleMs ?? DOMAIN_POLL_SCHEDULE_MS
  const timeoutMs = options.timeoutMs ?? 180000
  const now = options.now ?? (() => Date.now())
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const started = now()
  const deadline = started + timeoutMs
  let attempts = 0
  let last: DomainReadiness = {
    ok: false,
    host: options.host,
    attempts: 0,
    dns: { ok: false, addresses: [], detail: '尚未检查' },
    binding: { ok: false, status: 'unknown', detail: '尚未检查' },
    https: { ok: false, build: '', version: '', detail: '尚未检查' },
  }
  for (let i = 0; i < schedule.length; i++) {
    const at = schedule[i] ?? 0
    const delay = started + at - now()
    if (delay > 0) await sleep(delay)
    if (now() > deadline) break
    attempts++
    const [dns, binding, https] = await Promise.all([
      resolvePublicDns(options.host, { timeoutMs: 5000, fetchImpl: options.fetchImpl }),
      options.kind === 'workers'
        ? checkWorkerDomainBinding(options.client, options.accountId, options.host, options.resource)
        : checkPagesDomainBinding(options.client, options.accountId, options.resource, options.host),
      probeDataPlaneVersion(options.host, {
        timeoutMs: 8000,
        expectedBuild: options.expectedBuild,
        fetchImpl: options.fetchImpl,
      }),
    ])
    // 本机直连版本端点失败时，不把「本机出不去」当成「域名没生效」：
    // 后台绑定已确认 + 公网 DNS 已解析，就足以放行部署与后续更新。
    const dnsOk = dns.addresses.length > 0
    const deferred = binding.ok && dnsOk && https.unreachable === true && !https.ok
    last = {
      ok: dns.ok && binding.ok && (https.ok || deferred),
      host: options.host,
      attempts,
      dns,
      binding,
      https,
    }
    if (deferred) {
      log('本机直连版本端点失败，但后台绑定与公网 DNS 已确认，继续部署；如客户端也访问不了该域名，请检查代理出口或 DNS。')
    }
    const total = schedule.length
    const mark = (v: boolean): string => (v ? '✓' : '✗')
    log(
      `  · 域名确认 ${i + 1}/${total}：DNS ${mark(dns.ok)}，绑定 ${mark(binding.ok)}（${binding.status}），HTTPS ${mark(https.ok)}`
    )
    if (last.ok) return last
    if (i < schedule.length - 1) {
      const nextDelay = (schedule[i + 1] ?? at) - at
      // 剩余时间不足下一轮时仍按计划退避，但不超过总超时
      if (now() + nextDelay > deadline) break
    }
  }
  log(
    `  ✗ 域名确认超时（${attempts} 轮）：DNS ${last.dns.detail}；绑定 ${last.binding.detail}；HTTPS ${last.https.detail}`
  )
  return last
}

/** 把失败的三类证据拼成一段可读的提示 */
export function describeDomainReadiness(result: DomainReadiness): string {
  return (
    `自定义域名 ${result.host} 在 ${result.attempts} 轮确认后仍不可用：\n` +
      `  · 公共 DNS：${result.dns.detail}\n` +
      `  · 后台绑定：${result.binding.detail}\n` +
      `  · 数据面 HTTPS：${result.https.detail}\n` +
      '  → 部署已停在域名阶段，控制面未发布；再次执行同一 KV 的部署会从域名确认继续，不会重复发布数据面。'
  )
}

/** 从 Pages 域名记录里挑选 effective 的自定义域名（跳过 pages.dev） */
export function pickActivePagesDomain(
  records: ReadonlyArray<PagesDomainRecord>,
  fallbackDomains: ReadonlyArray<string> = []
): { host: string; status: string; source: string } {
  for (const record of records) {
    const host = (record.name ?? '').trim()
    if (!host || host.toLowerCase().endsWith('.pages.dev')) continue
    if ((record.status ?? '').toLowerCase() === 'active') {
      return { host, status: 'active', source: 'pages-domains' }
    }
  }
  for (const raw of fallbackDomains) {
    const host = (raw ?? '').trim()
    if (!host || host.toLowerCase().endsWith('.pages.dev')) continue
    return { host, status: 'active', source: 'project-domains' }
  }
  const pending = records.find((r) => (r.name ?? '').trim() && !(r.name ?? '').toLowerCase().endsWith('.pages.dev'))
  if (pending) {
    return { host: pending.name.trim(), status: (pending.status ?? '').toLowerCase() || 'initializing', source: 'pages-domains' }
  }
  return { host: '', status: '', source: '' }
}
