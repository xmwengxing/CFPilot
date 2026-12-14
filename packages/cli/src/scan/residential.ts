/**
 * `scan residential` —— 家宽出口（链式代理）候选的本地体检。
 *
 * ## 定位
 *
 * 反代优选验的是「443 SNI 透传能不能绕过 CF 网段」；
 * 本命令验的是另一件事：用户自备的 SOCKS5/HTTP 代理端点
 * **握手能不能通、出口 IP 是不是住宅 ASN、速度如何**，通过后回填
 * 面板「链式代理」(`proxyIp`)，让目标站看到家宽出口。
 *
 * 不内置任何候选源 —— 候选必须由用户自己给（文件）。
 * 免费代理列表以机房 IP 为主且不可靠，把它们做成内置源等于误导用户；
 * 住宅代理的采购与来源合规由用户自理，本工具只做校验与回填。
 *
 * ## 测法（三步，任何一步不过即淘汰）
 *
 *   1. 经代理建立到 `api.ipify.org:443` 的 TLS 连接，读回出口 IP；
 *   2. 出口 IP 的 ASN 类型复核：`isp` 才算住宅；`hosting` 等在
 *      严格模式下直接淘汰（`--allow-any` 放宽为只看握手与速度）；
 *   3. 经同一代理下载 1 MiB 测速。
 *
 * 裸 `host:port` 没有协议前缀时先按 SOCKS5 试，失败再按 HTTP 试；
 * 回填时写成实际通的那种协议（`socks5://` / `http://`），避免写回
 * 面板后 Worker 按错误语义拨号。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { connect, type Socket } from 'node:net'
import * as tls from 'node:tls'
import { flagBool, flagNumber, flagString, type ParsedArgs } from '../shared/args'
import { NAME, VERSION } from '../shared/version'
import { SCAN_RESIDENTIAL_HELP } from './help'
import { getPanelConfig, patchPanelConfig } from './callback'

const CONCURRENCY = 4
const DEFAULT_TIMEOUT_MS = 10_000
/** 出口 IP 查询后做 ASN 复核的免费接口（免 key，1000 次/天）。 */
const ASN_LOOKUP_URL = 'https://api.ipapi.is/?q='
const EXIT_IP_HOST = 'api.ipify.org'
const SPEED_HOST = 'speed.cloudflare.com'
const SPEED_BYTES = 1_048_576

export type ResidentialKind = 'socks5' | 'http'

export interface ResidentialEntry {
  /** 原始行（归一化前），仅用于错误定位 */
  raw: string
  host: string
  port: number
  username: string
  password: string
  /** 候选声明的协议；裸 host:port 为 null（探测时依次尝试） */
  declared: ResidentialKind | null
}

export interface ResidentialOutcome {
  entry: string
  kind: ResidentialKind | ''
  ok: boolean
  exitIp: string
  asnType: string
  asnOrg: string
  country: string
  latencyMs: number
  speedMBps: number
  error: string
}

/**
 * 解析一行候选：`socks5://[user:pass@]host:port` / `http://...` /
 * `https://...`（按 http CONNECT 处理，代理本身 TLS 的情形在最小版
 * 不支持，显式报错而不是假装能用）/ 裸 `host:port`。
 */
export function parseResidentialEntry(line: string): ResidentialEntry | null {
  const text = line.trim()
  if (!text || text.startsWith('#')) return null
  let declared: ResidentialKind | null = null
  let rest = text
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text)
  if (scheme) {
    const name = scheme[1]!.toLowerCase()
    if (name === 'socks5' || name === 'socks' || name === 'socks5h') declared = 'socks5'
    else if (name === 'http') declared = 'http'
    else return null
    rest = text.slice(scheme[0].length)
  }
  let username = ''
  let password = ''
  const at = rest.lastIndexOf('@')
  if (at >= 0) {
    const cred = rest.slice(0, at)
    rest = rest.slice(at + 1)
    const idx = cred.indexOf(':')
    username = idx >= 0 ? cred.slice(0, idx) : cred
    password = idx >= 0 ? cred.slice(idx + 1) : ''
  }
  // `[IPv6]:port` 与 `host:port`
  let host = rest
  let port = 0
  if (rest.startsWith('[')) {
    const m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(rest)
    if (!m) return null
    host = m[1]!
    port = Number(m[2])
  } else {
    const idx = rest.lastIndexOf(':')
    if (idx <= 0) return null
    host = rest.slice(0, idx)
    port = Number(rest.slice(idx + 1))
  }
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return { raw: text, host, port, username, password, declared }
}

/** 回填面板用的规范行：带上实际通的协议与凭据。 */
export function formatBackfillLine(entry: ResidentialEntry, kind: ResidentialKind): string {
  const auth = entry.username
    ? `${encodeURIComponent(entry.username)}${entry.password ? ':' + encodeURIComponent(entry.password) : ''}@`
    : ''
  const host = entry.host.includes(':') && !entry.host.startsWith('[') ? `[${entry.host}]` : entry.host
  return `${kind}://${auth}${host}:${entry.port}`
}

interface AsnInfo {
  type: string
  org: string
  country: string
}

/** ipapi.is 响应 → ASN 画像；字段口径之外的形态一律归 `unknown`。 */
export function parseAsnResponse(payload: unknown): AsnInfo {
  const p = (payload ?? {}) as {
    company?: { type?: unknown; name?: unknown }
    asn?: { org?: unknown }
    location?: { country?: unknown; country_code?: unknown }
  }
  const type = typeof p.company?.type === 'string' ? p.company.type.toLowerCase() : 'unknown'
  return {
    type: type || 'unknown',
    org: typeof p.asn?.org === 'string' ? p.asn.org : typeof p.company?.name === 'string' ? p.company.name : '',
    country:
      typeof p.location?.country_code === 'string'
        ? p.location.country_code
        : typeof p.location?.country === 'string'
          ? p.location.country
          : '',
  }
}

/** 严格模式下只有 `isp` 算住宅；其余（含查不到的 unknown）一律淘汰。 */
export function isResidentialAsn(asn: AsnInfo): boolean {
  return asn.type === 'isp'
}

/* ------------------------- SOCKS5 / HTTP CONNECT 拨号 ------------------------- */

function readExact(socket: Socket, n: number, timeoutMs: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let got = 0
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error('读取代理响应超时'))
    }, timeoutMs)
    const cleanup = (): void => {
      clearTimeout(timer)
      socket.off('data', onData)
      socket.off('error', onErr)
    }
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      got += chunk.length
      if (got >= n) {
        cleanup()
        resolve(Buffer.concat(chunks))
      }
    }
    const onErr = (err: Error): void => {
      cleanup()
      reject(err)
    }
    socket.on('data', onData)
    socket.on('error', onErr)
  })
}

async function socks5Connect(entry: ResidentialEntry, targetHost: string, targetPort: number, timeoutMs: number): Promise<Socket> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(entry.port, entry.host)
    const timer = setTimeout(() => {
      s.destroy(new Error('连接代理超时'))
    }, timeoutMs)
    s.once('connect', () => {
      clearTimeout(timer)
      resolve(s)
    })
    s.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  const methods = entry.username ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00])
  socket.write(methods)
  const greeting = await readExact(socket, 2, timeoutMs)
  if (greeting[0] !== 0x05) throw new Error('不是 SOCKS5 代理')
  if (greeting[1] === 0x02) {
    if (!entry.username) throw new Error('代理要求账号密码，但候选没有提供')
    const user = Buffer.from(entry.username)
    const pass = Buffer.from(entry.password)
    socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
    const auth = await readExact(socket, 2, timeoutMs)
    if (auth[1] !== 0x00) throw new Error('代理账号密码不被接受')
  } else if (greeting[1] !== 0x00) {
    throw new Error('代理不支持无认证或账号密码方式')
  }
  const hostBytes = Buffer.from(targetHost)
  socket.write(
    Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]),
      hostBytes,
      Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
    ])
  )
  const reply = await readExact(socket, 4, timeoutMs)
  if (reply[1] !== 0x00) throw new Error(`SOCKS5 CONNECT 被拒绝（回复码 ${reply[1]}）`)
  // 按 ATYP 读完 BND.ADDR + BND.PORT，排空代理可能多发的尾字节前先对齐
  const atyp = reply[3]!
  const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : reply[4]! + 1
  await readExact(socket, addrLen + 2, timeoutMs).catch(() => Buffer.alloc(0))
  return socket
}

async function httpConnect(entry: ResidentialEntry, targetHost: string, targetPort: number, timeoutMs: number): Promise<Socket> {
  const socket = await new Promise<Socket>((resolve, reject) => {
    const s = connect(entry.port, entry.host)
    const timer = setTimeout(() => {
      s.destroy(new Error('连接代理超时'))
    }, timeoutMs)
    s.once('connect', () => {
      clearTimeout(timer)
      resolve(s)
    })
    s.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  const auth = entry.username
    ? `Proxy-Authorization: Basic ${Buffer.from(`${entry.username}:${entry.password}`).toString('base64')}\r\n`
    : ''
  socket.write(
    `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}Proxy-Connection: close\r\n\r\n`
  )
  // 读到响应头 terminator 为止；隧道字节自此开始。
  const head = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    const timer = setTimeout(() => reject(new Error('等待 CONNECT 响应超时')), timeoutMs)
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk)
      const all = Buffer.concat(chunks)
      const idx = all.indexOf('\r\n\r\n')
      if (idx >= 0) {
        clearTimeout(timer)
        socket.off('data', onData)
        socket.unshift(all.subarray(idx + 4))
        resolve(all.subarray(0, idx))
      }
    }
    socket.on('data', onData)
    socket.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  const statusLine = head.toString('latin1').split('\r\n')[0] ?? ''
  if (!/^HTTP\/1\.[01] 200\b/.test(statusLine)) {
    socket.destroy()
    throw new Error(`HTTP CONNECT 被拒绝（${statusLine.slice(0, 60)}）`)
  }
  return socket
}

async function connectVia(entry: ResidentialEntry, kind: ResidentialKind, host: string, port: number, timeoutMs: number): Promise<Socket> {
  return kind === 'socks5' ? socks5Connect(entry, host, port, timeoutMs) : httpConnect(entry, host, port, timeoutMs)
}

/** 经代理隧道读一个 HTTPS 小响应；返回状态行/头与体（测速时只需字节数）。 */
async function httpsGetVia(
  entry: ResidentialEntry,
  kind: ResidentialKind,
  host: string,
  path: string,
  timeoutMs: number
): Promise<{ statusLine: string; bodyText: string; bodyBytes: number; ms: number }> {
  const started = Date.now()
  const raw = await connectVia(entry, kind, host, 443, timeoutMs)
  const secure = tls.connect({ socket: raw, servername: host, ALPNProtocols: ['http/1.1'] })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('TLS 握手超时')), timeoutMs)
    secure.once('secureConnect', () => {
      clearTimeout(timer)
      resolve()
    })
    secure.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  secure.write(
    `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUser-Agent: ${NAME}-residential-probe\r\nConnection: close\r\nAccept: */*\r\n\r\n`
  )
  const chunks: Buffer[] = []
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('等待响应超时')), timeoutMs)
    secure.on('data', (chunk: Buffer) => chunks.push(chunk))
    secure.once('end', () => {
      clearTimeout(timer)
      resolve()
    })
    secure.once('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
  })
  const all = Buffer.concat(chunks)
  const idx = all.indexOf('\r\n\r\n')
  const head = idx >= 0 ? all.subarray(0, idx).toString('latin1') : ''
  const body = idx >= 0 ? all.subarray(idx + 4) : all
  return {
    statusLine: head.split('\r\n')[0] ?? '',
    bodyText: body.toString('utf8'),
    bodyBytes: body.length,
    ms: Date.now() - started,
  }
}

async function lookupAsn(exitIp: string): Promise<AsnInfo> {
  try {
    const res = await fetch(ASN_LOOKUP_URL + encodeURIComponent(exitIp), {
      signal: AbortSignal.timeout(8000),
      headers: { accept: 'application/json' },
    })
    if (!res.ok) return { type: 'unknown', org: '', country: '' }
    return parseAsnResponse(await res.json())
  } catch {
    return { type: 'unknown', org: '', country: '' }
  }
}

async function probeOne(entry: ResidentialEntry, timeoutMs: number, allowAny: boolean): Promise<ResidentialOutcome> {
  const kinds: ResidentialKind[] = entry.declared ? [entry.declared] : ['socks5', 'http']
  let lastError = ''
  for (const kind of kinds) {
    try {
      const exit = await httpsGetVia(entry, kind, EXIT_IP_HOST, '/?format=json', timeoutMs)
      if (!/^HTTP\/1\.[01] 200\b/.test(exit.statusLine)) throw new Error(`出口查询返回 ${exit.statusLine.slice(0, 40)}`)
      const exitIp = (JSON.parse(exit.bodyText) as { ip?: string }).ip ?? ''
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(exitIp) && !exitIp.includes(':')) throw new Error('出口查询没有返回可识别的 IP')
      const asn = await lookupAsn(exitIp)
      const residential = isResidentialAsn(asn)
      if (!allowAny && !residential) {
        return {
          entry: formatBackfillLine(entry, kind),
          kind,
          ok: false,
          exitIp,
          asnType: asn.type,
          asnOrg: asn.org,
          country: asn.country,
          latencyMs: exit.ms,
          speedMBps: 0,
          error: `出口 ASN 类型为 ${asn.type}，不是住宅（isp）`,
        }
      }
      let speedMBps = 0
      try {
        const speed = await httpsGetVia(entry, kind, SPEED_HOST, `/__down?bytes=${SPEED_BYTES}`, timeoutMs)
        speedMBps = speed.ms > 0 ? speed.bodyBytes / speed.ms / 1024 : 0
      } catch {
        speedMBps = 0
      }
      return {
        entry: formatBackfillLine(entry, kind),
        kind,
        ok: true,
        exitIp,
        asnType: asn.type,
        asnOrg: asn.org,
        country: asn.country,
        latencyMs: exit.ms,
        speedMBps: Math.round(speedMBps * 100) / 100,
        error: '',
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
  }
  return {
    entry: entry.raw,
    kind: '',
    ok: false,
    exitIp: '',
    asnType: '',
    asnOrg: '',
    country: '',
    latencyMs: 0,
    speedMBps: 0,
    error: lastError || '握手失败',
  }
}

/* ------------------------- 命令 ------------------------- */

export async function runResidentialCommand(args: ParsedArgs): Promise<void> {
  if (flagBool(args, 'h') || flagBool(args, 'help')) {
    process.stdout.write(SCAN_RESIDENTIAL_HELP)
    return
  }
  const file = flagString(args, 'file')
  const timeoutMs = Math.min(30_000, Math.max(3000, flagNumber(args, 'timeout', DEFAULT_TIMEOUT_MS)))
  const top = Math.max(1, flagNumber(args, 'top', 10))
  const allowAny = flagBool(args, 'allow-any')
  const quiet = flagBool(args, 'quiet')
  const asJson = flagBool(args, 'json')
  const outPath = flagString(args, 'out')
  const pushRaw = flagString(args, 'push').trim().toLowerCase()
  const pushKind = pushRaw === 'append' ? 'incremental' : pushRaw === 'replace' ? 'overwrite' : pushRaw
  const panel = flagString(args, 'panel')
  const panelPassword = flagString(args, 'panel-password')

  if (!file) {
    process.stderr.write('缺少参数：--file 必填（候选代理文件，每行一条）\n')
    process.stderr.write('用法见：cfpilot scan residential --help\n')
    process.exit(1)
  }
  if (pushKind && pushKind !== 'incremental' && pushKind !== 'overwrite') {
    process.stderr.write('✗ --push 只接受 incremental（增量）/ overwrite（覆盖）\n')
    process.exit(1)
  }
  if (pushKind && (!panel || !panelPassword)) {
    process.stderr.write('✗ --push 需要同时提供 --panel（控制面）与 --panel-password\n')
    process.exit(1)
  }

  let entries: ResidentialEntry[] = []
  try {
    const text = readFileSync(file, 'utf8')
    const bad: number[] = []
    text.split(/\r?\n/).forEach((line, i) => {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('#')) return
      const parsed = parseResidentialEntry(trimmed)
      if (parsed) entries.push(parsed)
      else bad.push(i + 1)
    })
    if (bad.length > 0) {
      process.stderr.write(`⚠️ ${bad.length} 行无法识别，已跳过（第 ${bad.slice(0, 3).join('、')} 行）\n`)
    }
  } catch (err) {
    process.stderr.write(`✗ 读取候选失败：${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
    return
  }
  if (entries.length === 0) {
    process.stderr.write('✗ 候选文件里没有可识别的代理端点\n')
    process.exit(1)
    return
  }

  if (!quiet) {
    process.stderr.write(
      `${NAME} v${VERSION} —— 家宽出口体检（链式代理）\n` +
        `候选 ${entries.length} 个 · 严格住宅判定 ${allowAny ? '关闭（--allow-any）' : '开启'} · 单条超时 ${timeoutMs}ms\n`
    )
  }

  const outcomes: ResidentialOutcome[] = new Array(entries.length)
  let next = 0
  let finished = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= entries.length) return
      const outcome = await probeOne(entries[index]!, timeoutMs, allowAny)
      outcomes[index] = outcome
      finished += 1
      if (!quiet) {
        process.stderr.write(`\r  进度 ${finished}/${entries.length}  最近 ${outcome.ok ? '✓ ' + outcome.exitIp : '✗'}`.padEnd(72))
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, () => worker()))
  if (!quiet) process.stderr.write('\n')

  const passed = outcomes
    .filter((o) => o.ok)
    .sort((a, b) => b.speedMBps - a.speedMBps)
  const picked = passed.slice(0, top).map((o) => o.entry)

  if (outPath) {
    writeFileSync(outPath, picked.join('\n') + (picked.length > 0 ? '\n' : ''), 'utf8')
    if (!quiet) process.stderr.write(`已写出 ${picked.length} 条到 ${outPath}\n`)
  }

  // ---- 写入面板「链式代理」 ----
  //
  // 家宽出口的语义是落地代理（SOCKS5/HTTP），写 `proxyIp`；
  // 反代入口池是 443 SNI 透传、只兜 CF 网段目标，两者不能混。
  // `proxyIp` 上限 20 条（config-validate），超出的按速度截断并告警。
  const MAX_PROXY_IP = 20
  if (pushKind) {
    if (picked.length === 0) {
      if (!quiet) process.stderr.write('没有通过的候选，跳过写入面板\n')
    } else {
      const current = await getPanelConfig(panel, panelPassword)
      if (!current.ok) {
        process.stderr.write(`✗ 读取面板配置失败：${current.error}\n`)
        process.exitCode = 1
      } else {
        const existing = String(current.config?.proxyIp ?? '')
          .split(/[\n,;]+/)
          .map((s) => s.trim())
          .filter(Boolean)
        let nextPool = pushKind === 'overwrite' ? picked : [...new Set([...existing, ...picked])]
        if (nextPool.length > MAX_PROXY_IP) {
          if (!quiet) {
            process.stderr.write(
              `⚠️ 链式代理池上限 ${MAX_PROXY_IP} 条，写入 ${nextPool.length} 条将截断到前 ${MAX_PROXY_IP} 条\n`
            )
          }
          nextPool = nextPool.slice(0, MAX_PROXY_IP)
        }
        const written = await patchPanelConfig(panel, panelPassword, { proxyIp: nextPool.join('\n') })
        if (!written.ok) {
          process.stderr.write(`✗ 写入面板失败：${written.error}\n`)
          process.exitCode = 1
        } else if (!quiet) {
          const verb = pushKind === 'overwrite' ? '覆盖写入' : '增量写入'
          process.stderr.write(`已${verb}面板链式代理池：本次 ${picked.length} 条，池内共 ${nextPool.length} 条\n`)
        }
      }
    }
  }

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          tool: 'cfpilot',
          version: VERSION,
          command: 'scan residential',
          params: { source: file, targets: entries.length, allowAny },
          summary: { passed: passed.length, picked: picked.length },
          results: outcomes,
        },
        null,
        2
      )}\n`
    )
    return
  }

  process.stdout.write(`\n候选 ${outcomes.length} 个 · 通过 ${passed.length} · 入选 ${picked.length}\n\n`)
  const head = ['端点', '出口IP', 'ASN类型', '归属', '国家', '延迟ms', 'MB/s', '失败原因']
  const rows = outcomes.slice(0, 30).map((o) => [
    o.entry.length > 42 ? o.entry.slice(0, 42) + '…' : o.entry,
    o.exitIp || '—',
    o.asnType || '—',
    o.asnOrg || '—',
    o.country || '—',
    o.latencyMs ? String(o.latencyMs) : '—',
    o.speedMBps ? o.speedMBps.toFixed(2) : '—',
    o.error,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)))
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i]!)).join('  ')
  process.stdout.write(line(head) + '\n')
  process.stdout.write(widths.map((w) => '─'.repeat(w)).join('  ') + '\n')
  for (const row of rows) process.stdout.write(line(row) + '\n')
  process.stdout.write('\n提示：入选行可填入面板「出站与高级 → 链式代理」（每行一条），出口即对应家宽 IP。\n')
}
