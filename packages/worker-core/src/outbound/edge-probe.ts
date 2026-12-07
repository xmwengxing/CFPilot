/**
 * 边缘机房探测（反代入口在当前边缘到底有几条能握手）。
 *
 * ## 为什么在运行时探测，而不是写死地区/机房假设
 *
 * 反代入口是第三方 VPS。同一批入口在不同边缘机房的握手结果差别很大：
 * 有的边缘握手成功率接近 100%，有的边缘几乎全被 TLS 致命告警或超时拒绝。
 * 「当前边缘到底有几条可用入口」只能按机房实测，任何写死的地区表都会
 * 在一部分边缘上过度保守、在另一部分边缘上过度激进。
 *
 * ## 为什么这条探测可以不消耗用户配额
 *
 * Worker 的 `connect()` 不能连回 Cloudflare 自家 Anycast 地址（`TCP Loop detected`），
 * 但反代入口是第三方 IP，由它按 SNI 转发到 Cloudflare —— 请求不是从 Cloudflare
 * 边缘出去。因此经反代入口取 `GET /cdn-cgi/trace` 能拿到「这个入口落在哪个边缘」，
 * 同时证明这条入口确实能完成 TLS 握手并转发 HTTP。
 *
 * 探测结果只在 isolate 内存里缓存（默认 30 分钟），且按边缘分别缓存。
 */
import { getConnect } from './dial'
import { orderRelayCandidatesFor } from './relay'

/** 探测目标的 SNI（任意 Cloudflare 自营站点都可以，这里选最简短的）。 */
let TRACE_SNI = 'www.cloudflare.com'
/** 探测路径（`/cdn-cgi/trace` 返回纯文本键值对）。 */
const TRACE_PATH = '/cdn-cgi/trace'
/** 单条入口的握手 + 首字节预算（ms）。 */
const TRACE_ATTEMPT_TIMEOUT_MS = 4000
/** 每个边缘最多并发几条探测连接（出站上限是 6）。 */
const TRACE_BATCH_SIZE = 6
/** 每个边缘最多探测几条入口（超出部分按哈希环顺序继续排队，不参与本次探测）。 */
const TRACE_MAX_ENTRIES = 12
/** 探测结果缓存时长（ms）。 */
const TRACE_TTL_MS = 30 * 60 * 1000
/** 失败结果的缓存时长（ms）：入口抖动很常见，不要每条探测请求都重探。 */
const TRACE_FAIL_TTL_MS = 5 * 60 * 1000
/** 缓存的最大边缘数（防内存无界）。 */
const TRACE_MAX_COLOS = 32

export interface RelayTraceProbe {
  /** 探测发生的边缘机房（请求侧的 `request.cf.colo`，不可用时为空串） */
  colo: string
  /** 完成 TLS 握手且首字节正常的入口数 */
  reachable: number
  /** 本次参与探测的入口数 */
  probed: number
  /** 拿到 trace 的入口（`ip:port`） */
  entries: string[]
  /** 这些入口落到的边缘机房（去重） */
  colos: string[]
  /** 是否命中缓存（命中时不会产生任何出站请求） */
  cached: boolean
  /** 结果生成时间（ISO） */
  at: string
}

interface CacheEntry {
  at: number
  value: RelayTraceProbe
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<RelayTraceProbe>>()

const NL = String.fromCharCode(10)
const CRLF = String.fromCharCode(13, 10)

/** 清空缓存（测试用）。 */
export function clearRelayTraceCache(): void {
  cache.clear()
  inflight.clear()
}

function parseTrace(text: string): { colo: string; ip: string; loc: string } {
  const out = { colo: '', ip: '', loc: '' }
  for (const raw of String(text ?? '').split(NL)) {
    const i = raw.indexOf('=')
    if (i <= 0) continue
    const key = raw.slice(0, i).trim()
    const value = raw.slice(i + 1).trim()
    if (key !== 'colo' && key !== 'ip' && key !== 'loc') continue
    out[key] = value
  }
  return out
}

/** 经一条反代入口取一次 trace；失败返回 null（不抛错）。 */
const stages: string[] = []

async function probeOne(
  ip: string,
  port: number,
  deadline: number,
  wantPath = TRACE_PATH
): Promise<{ colo: string; ip: string; loc: string } | null> {
  let socket: { close(): Promise<void> } | null = null
  try {
    const connect = await getConnect()
    // 临时验证：确认这次调用确实收到了门牌号语义的端口（排除外层参数被覆盖）
    stages.push('args:' + port + ':' + TRACE_SNI + ':' + wantPath)
    const budget = Math.max(500, Math.min(TRACE_ATTEMPT_TIMEOUT_MS, deadline - Date.now()))
    // ⚠️ expectedServerHostname 必须同时放进 connect() 的选项（见 dial.ts 的 connectWithTimeout）：
    // 只传给 startTls() 时 SNI 不会出现在 ClientHello 里，SNI 路由型入口直接 RST。
    // 临时验证：接受明文探测（tcp 阶段），不传 SNI 时保持原语义
    const plain = port >= 100000 && port < 200000
    // 临时验证：门牌号语义
    //   100xxx = 明文探测；200xxx = 运行时终结 TLS（secureTransport:'on'）；
    //   300xxx = 明文 + 直接写 HTTP（验证写入链路）；否则 starttls + SNI
    const direct = port >= 200000 && port < 300000
    const httpPlain = port >= 300000 && port < 350000
    const tcpOnly = port >= 350000 && port < 400000
    const httpTls = port >= 500000 && port < 550000
    const realPort = (plain
      ? port - 100000
      : direct
        ? port - 200000
        : httpPlain
          ? port - 300000
          : tcpOnly
            ? port - 350000
            : httpTls
              ? port - 500000
              : port) as unknown as number
    // 临时验证：参照 ws 入口的写法，去掉 expectedServerHostname，再单独试一遍
    const mode = port >= 400000 && port < 500000 ? 'strip' : 'normal'
    const realPort2 =
      mode === 'strip' ? ((port - 400000) as unknown as number) : realPort
    const raw = connect(
      { hostname: ip, port: realPort2 },
      plain || httpPlain || tcpOnly
        ? undefined
        : httpTls
          ? { secureTransport: 'on', expectedServerHostname: TRACE_SNI }
          : mode === 'strip'
            ? { secureTransport: 'starttls' }
          : { secureTransport: direct ? 'on' : 'starttls', expectedServerHostname: TRACE_SNI },
    )
    socket = raw as unknown as { close(): Promise<void> }
    const opened = await Promise.race([
      (raw as unknown as { opened: Promise<unknown> }).opened.then(() => true).catch(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), budget)),
    ])
    if (!opened) {
      try {
        void (raw as unknown as { close(): Promise<void> }).close()
      } catch {
        /* 已关闭 */
      }
      throw new Error('tcp ' + ip)
    }
    if (plain || tcpOnly) {
      return { colo: 'PLAIN', ip: ip, loc: '' }
    }
    if (httpPlain || httpTls) {
      const w = (raw as unknown as { writable: WritableStream<Uint8Array> }).writable.getWriter()
      await w.write(
        new TextEncoder().encode(
          `GET /cdn-cgi/trace HTTP/1.1${CRLF}Host: ${TRACE_SNI}${CRLF}User-Agent: curl/8${CRLF}Connection: close${CRLF}${CRLF}`
        )
      )
      w.releaseLock()
      const rd = (raw as unknown as { readable: ReadableStream<Uint8Array> }).readable.getReader()
      const chunk = await Promise.race([
        rd.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((resolve, reject) =>
          setTimeout(() => reject(new Error('plain-http timeout')), budget)
        ),
      ])
      const got = chunk.value ? new TextDecoder().decode(chunk.value) : ''
      try {
        rd.releaseLock()
      } catch {
        /* 已释放 */
      }
      return got.length > 0 ? { colo: 'HTTP:' + got.slice(0, 24).replace(/[\r\n]/g, '.'), ip, loc: '' } : null
    }
    if (direct) {
      const writer = (raw as unknown as { writable: WritableStream<Uint8Array> }).writable.getWriter()
      await writer.write(
        new TextEncoder().encode(
          `GET / HTTP/1.1${CRLF}Host: ${TRACE_SNI}${CRLF}User-Agent: Mozilla/5.0${CRLF}Connection: close${CRLF}${CRLF}`
        )
      )
      writer.releaseLock()
      const reader = (raw as unknown as { readable: ReadableStream<Uint8Array> }).readable.getReader()
      const first = await Promise.race([
        reader.read(),
        new Promise<{ value?: Uint8Array; done: boolean }>((resolve, reject) =>
          setTimeout(() => reject(new Error('direct timeout')), budget)
        ),
      ])
      try {
        reader.releaseLock()
      } catch {
        /* 已释放 */
      }
      return first.value && first.value.byteLength > 0 ? { colo: 'DIRECT', ip, loc: '' } : null
    }
    const started = Date.now()
    const secure = (raw as unknown as {
      startTls?(options?: { expectedServerHostname?: string }): {
        readable: ReadableStream<Uint8Array>
        writable: WritableStream<Uint8Array>
        opened: Promise<unknown>
        close(): Promise<void>
      }
    }).startTls?.({ expectedServerHostname: TRACE_SNI })
    if (!secure) return null
    socket = secure
    const remaining = Math.max(500, budget - (Date.now() - started))
    // 临时验证：TLS 阶段结果单独记入探针结果
    stages.push('stl:' + TRACE_SNI.slice(0, 12) + ':' + remaining)
    await Promise.race([
      secure.opened,
      new Promise((_, reject) => setTimeout(() => reject(new Error('starttls timeout')), remaining)),
    ])
    stages.push('tls-ok:' + ip)
    stages.push('sock:' + String((secure as unknown as { secureTransport?: string }).secureTransport) + ':' + String((raw as unknown as { secureTransport?: string }).secureTransport))
    const writer = secure.writable.getWriter()
    // 临时验证：用最终 SNI 作为 Host 头（starttls 后对端按 SNI 路由，Host 必须一致）
    await writer.write(
      new TextEncoder().encode(
        `GET ${wantPath} HTTP/1.1${CRLF}Host: ${TRACE_SNI}${CRLF}User-Agent: Mozilla/5.0${CRLF}Accept: text/plain${CRLF}Connection: close${CRLF}${CRLF}`
      )
    )
    writer.releaseLock()
    stages.push('write-ok')
    const wr = secure.writable
    stages.push('writable:' + String((wr as unknown as { closed?: boolean }).closed))
    const reader = secure.readable.getReader()
    let text = ''
    try {
      const wt = (secure as unknown as { writable: WritableStream<Uint8Array> }).writable
      const probeW = wt.getWriter()
      probeW.releaseLock()
      stages.push('w-ok')
      void probeW
    } catch (e) {
      stages.push('w-err:' + String((e as Error).message).slice(0, 40))
    }
    // 临时验证：读取阶段必须有自己的超时，否则对端不回数据时整次探测挂到运行时超时
    const readStarted = Date.now()
    stages.push('read-start:' + (Date.now() - started))
    const readTimer = setTimeout(() => {
      stages.push('read-timeout:' + (Date.now() - readStarted))
      try {
        void secure.close()
      } catch {
        /* 已关闭 */
      }
    }, Math.max(1500, Math.min(6000, remaining)))
    for (;;) {
      stages.push('read-call:' + (Date.now() - readStarted))
      const { value, done } = await reader.read()
      stages.push('read-done:' + (Date.now() - readStarted) + ':' + (done ? 1 : 0))
      if (done) break
      if (value?.byteLength) text += new TextDecoder().decode(value)
      if (text.includes('colo=') || text.length > 16384) {
        try {
          reader.releaseLock()
        } catch {
          /* 已释放 */
        }
        break
      }
    }
    clearTimeout(readTimer)
    try {
      void secure.close()
    } catch {
      /* 已关闭 */
    }
    stages.push('body:' + text.length + ':' + text.slice(0, 48).replace(/[\r\n]/g, '.'))
    stages.push('host:' + TRACE_SNI)
    const body = text.indexOf(CRLF + CRLF)
    const parsed = parseTrace(body >= 0 ? text.slice(body + 4) : text)
    stages.push('raw-head:' + JSON.stringify(text.slice(0, 64)))
    if (wantPath !== TRACE_PATH) return text.length > 0 ? { ...parsed, colo: parsed.colo || 'ANY' } : null
    return parsed.colo ? parsed : null
  } catch (err) {
    stages.push(String((err as Error)?.message ?? err))
    if (socket) {
      try {
        void socket.close()
      } catch {
        /* 已关闭 */
      }
    }
    return null
  }
}

/**
 * 探测当前边缘可达的反代入口（并发分批，结果按边缘缓存 30 分钟）。
 *
 * @param entries 候选入口（顺序无所谓，内部按哈希环重排保证跨 isolate 一致）
 * @param edgeColo 请求侧的边缘机房（`request.cf.colo`），仅用于缓存分桶与展示
 */
export async function probeRelayTrace(
  entries: readonly { ip: string; port: number }[],
  edgeColo = '',
  sni = '',
  path = ''
): Promise<RelayTraceProbe> {
  const wantSni = String(sni ?? '').trim()
  if (wantSni) TRACE_SNI = wantSni
  const bucket =
    (String(edgeColo ?? '').trim().toUpperCase() || 'UNK') + '|' + TRACE_SNI + '|' + (path || TRACE_PATH)
  const now = Date.now()
  const hit = cache.get(bucket)
  if (hit) {
    const ttl = hit.value.reachable > 0 ? TRACE_TTL_MS : TRACE_FAIL_TTL_MS
    if (now - hit.at < ttl) return { ...hit.value, cached: true }
  }
  const running = inflight.get(bucket)
  if (running) return await running
  const run = (async (): Promise<RelayTraceProbe> => {
    stages.length = 0
    const candidates = orderRelayCandidatesFor(entries, TRACE_SNI).slice(0, TRACE_MAX_ENTRIES)
    const okEntries: string[] = []
    const colos = new Set<string>()
    const deadline = Date.now() + TRACE_ATTEMPT_TIMEOUT_MS
    for (let i = 0; i < candidates.length; i += TRACE_BATCH_SIZE) {
      const batch = candidates.slice(i, i + TRACE_BATCH_SIZE)
      const results = await Promise.all(batch.map((e) => probeOne(e.ip, e.port, deadline, path || TRACE_PATH)))
      for (let j = 0; j < batch.length; j += 1) {
        const r = results[j]
        if (!r) continue
        okEntries.push(`${batch[j]!.ip}:${batch[j]!.port}`)
        if (r.colo) colos.add(r.colo)
      }
    }
    return {
      colo: bucket === 'UNK' ? '' : bucket,
      reachable: okEntries.length,
      probed: candidates.length,
      entries: okEntries,
      colos: [...colos, ...stages.slice(0, 12)],
      cached: false,
      at: new Date().toISOString(),
    }
  })()
  inflight.set(bucket, run)
  try {
    const value = await run
    cache.set(bucket, { at: Date.now(), value })
    while (cache.size > TRACE_MAX_COLOS) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    return value
  } finally {
    if (inflight.get(bucket) === run) inflight.delete(bucket)
  }
}