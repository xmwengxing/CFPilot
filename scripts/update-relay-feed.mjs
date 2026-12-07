#!/usr/bin/env node
/**
 * 定时维护 `data/relay-ips.txt`：从多源公开反代候选池采集 IP，
 * 对每个候选执行真 TLS/HTTP 校验：
 *   1. SNI=cloudflare.com → GET /cdn-cgi/trace 返回 HTTP 200；
 *   2. SNI=api.x.com      → GET /1.1/guest/activate.json 抵达 X 后端（非 403 WAF、非 TLS Alert）；
 *   3. SNI=x.com          → GET / 抵达 X（非 403 WAF、非 TLS Alert）；
 *   4. SNI=www.youtube.com → POST /youtubei/v1/next 探测 InnerTube 后端
 *      （仅标记「YouTube 锚点」，不要求每条入口都支持；见下）。
 *
 * 新候选按总握手耗时排序；老条目按原顺序保留。按 /16 网段去重分散，输出前 N 条写入 `data/relay-ips.txt`。
 * 若本轮可用条数少于最小值，则保留原清单（fail-closed，避免空清单覆盖线上）。
 *
 * ## 为什么老条目要优先保留、为什么清单不能每天整体换血
 *
 * 单次探测会抖：4~4.5s 超时、X 侧瞬时 403 / "just a moment" 都能让一条**仍然健康**
 * 的入口判死。而入口一旦从清单里消失，内核的哈希环就会把这个域名重映射到别的入口
 * —— 出口 IP 跟着变，Google / X 会因此把会话判成可疑（见 relay.ts 的稳定性说明）。
 * YouTube 网页的评论请求是 `POST https://www.youtube.com/youtubei/v1/next`，
 * 出口 IP 一漂移就会恒定 403「automated queries」。
 *
 * ## 为什么 YouTube 只做锚点、不做全员硬门槛
 *
 * 公开反代大多只配置了 CF / X 两个 SNI，能转发 `www.youtube.com` 的是极少数；
 * 把 YouTube 当成每条都必须通过的门槛，会把清单从 28 条压到个位数，连带其它站点
 * 也没得用。因此 CF+X 仍决定清单成员；YouTube 结果只用来保证**至少有一条**
 * 评论区可用入口，并在满员时替换同 /16 的非 YouTube 条目。
 *
 * 因此：老条目失败时重试 2 次（新候选只探一次，省运行时长）；**通过 CF+X 的老条目
 * 不再按耗时与新候选混排**，只有失败/缺席的槽位才补新候选；清单 IP 未变化时不重写文件。
 * 这样哈希环的成员集合保持稳定，域名选中的出口不会因为一次排名刷新而改变。
 * 若本轮连一条 YouTube 锚点都没有，保留原清单，避免把仅有的评论区入口换没。
 *
 * 用法：
 *   node scripts/update-relay-feed.mjs [--max 28] [--limit 120] [--out data/relay-ips.txt]
 *                                     [--retained-retries 2] [--skip-youtube]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import * as tls from 'node:tls'
import { pathToFileURL } from 'node:url'

const NL = String.fromCharCode(10)
const CRLF = String.fromCharCode(13, 10)
const DCRLF = CRLF + CRLF

const CF_CIDRS = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22',
  '141.101.64.0/18', '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20',
  '197.234.240.0/22', '198.41.128.0/17', '162.158.0.0/15', '104.16.0.0/13',
  '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22', '104.31.0.0/15',
  '1.0.0.0/24', '1.1.1.0/24',
]

function ipToInt(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return -1
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0
}

const CF_NETS = CF_CIDRS.map((cidr) => {
  const [base, bits] = cidr.split('/')
  const mask = (0xffffffff << (32 - Number(bits))) >>> 0
  return [(ipToInt(base) & mask) >>> 0, mask]
})

function isCloudflareIp(ip) {
  const v = ipToInt(ip)
  if (v < 0) return true
  return CF_NETS.some(([net, mask]) => ((v & mask) >>> 0) === net)
}

const PUBLIC_FEED_URLS = [
  'https://cdn.jsdelivr.net/gh/KafeMars/best-ips-domains@main/BestProxyIPs_US',
  'https://cdn.jsdelivr.net/gh/ymyuuu/IPDB@main/BestProxy/proxy.txt',
  'https://cdn.jsdelivr.net/gh/skfoa/tg-proxy-fetcher@main/data/proxyip.txt',
  'https://cdn.jsdelivr.net/gh/luuaiyan/CloudflareProxyIP@main/CF-ProxyIP.csv',
]

function parseIps(text) {
  const out = []
  for (const raw of String(text ?? '').split(NL)) {
    const line = raw.split('#')[0].trim()
    if (!line) continue
    let ip = ''
    let port = 443
    if (line.includes(',')) {
      const cells = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''))
      const ipCell = cells.find((c) => /^\d+\.\d+\.\d+\.\d+$/.test(c))
      if (!ipCell) continue
      ip = ipCell
      if (cells[1] && /^\d+$/.test(cells[1])) port = Number(cells[1])
    } else if (line.includes(':')) {
      const [h, p] = line.split(':')
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(h) || !/^\d+$/.test(p)) continue
      ip = h
      port = Number(p)
    } else {
      if (!/^\d+\.\d+\.\d+\.\d+$/.test(line)) continue
      ip = line
    }
    if (port !== 443) continue
    if (isCloudflareIp(ip)) continue
    out.push(ip)
  }
  return out
}

function httpRequest(host, path, method = 'GET', body = '', headers = []) {
  const lines = [
    `${method} ${path} HTTP/1.1`,
    `Host: ${host}`,
    'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    'Accept: */*',
    // 不协商压缩，后文只读响应头部和前几百字节做判定
    'Accept-Encoding: identity',
    ...headers,
    'Connection: close',
  ]
  if (body) lines.push(`Content-Length: ${Buffer.byteLength(body)}`)
  lines.push('', body)
  return lines.join(CRLF)
}

export function probeHttp(ip, sni, path, options = {}) {
  const { method = 'GET', body = '', headers = [], timeoutMs = 4500 } = options
  return new Promise((resolve) => {
    const started = Date.now()
    let settled = false
    let tlsMs = 0
    const chunks = []
    const sock = tls.connect({
      host: ip,
      port: 443,
      servername: sni,
      ALPNProtocols: ['http/1.1'],
      rejectUnauthorized: true,
    })
    const finish = (res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { sock.destroy() } catch {}
      resolve(res)
    }
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs)
    sock.on('secureConnect', () => {
      tlsMs = Date.now() - started
      sock.write(httpRequest(sni, path, method, body, headers))
    })
    sock.on('data', (chunk) => {
      chunks.push(chunk)
      const txt = Buffer.concat(chunks).toString('utf8')
      if (txt.includes(DCRLF)) {
        const he = txt.indexOf(DCRLF)
        const firstLine = txt.slice(0, txt.indexOf(CRLF))
        const code = Number(firstLine.split(' ')[1] || 0)
        const responseBody = txt.slice(he + 4, he + 700)
        finish({ ok: code > 0, code, tlsMs, body: responseBody })
      }
    })
    sock.on('end', () => {
      const txt = Buffer.concat(chunks).toString('utf8')
      if (!txt) return finish({ ok: false, error: 'eof' })
      const code = Number(txt.split(CRLF)[0].split(' ')[1] || 0)
      finish({ ok: code > 0, code, tlsMs, body: txt.slice(0, 700) })
    })
    sock.on('error', (err) => finish({ ok: false, error: err.message }))
  })
}

function probeSni(ip, sni, path, timeoutMs = 4500) {
  return probeHttp(ip, sni, path, { timeoutMs })
}

function isXBlocked(res) {
  if (!res.ok) return true
  if (res.code === 403) return true
  const b = (res.body || '').toLowerCase()
  if (b.includes('just a moment') || b.includes('attention required') || b.trim() === 'ipv6') return true
  return false
}

// 不内置 API key：探针只判断出口能否抵达 InnerTube 后端。
// 干净出口对无 key 请求通常返回 400/401 JSON（或 403 API key 错误），仍可判定为已抵达；
// 被 Google 判成自动查询的出口会返回 403「automated queries」，必须剔除。
const YOUTUBE_CLIENT_VERSION = '2.20241111.07.00'
const YOUTUBE_VIDEO_ID = 'dQw4w9WgXcQ'
const YOUTUBE_REQUEST_BODY = JSON.stringify({
  context: {
    client: {
      clientName: 'WEB',
      clientVersion: YOUTUBE_CLIENT_VERSION,
      hl: 'en',
      gl: 'US',
    },
  },
  videoId: YOUTUBE_VIDEO_ID,
  contentCheckOk: true,
  racyCheckOk: true,
})

function probeYouTube(ip, timeoutMs = 6500) {
  return probeHttp(
    ip,
    'www.youtube.com',
    '/youtubei/v1/next?prettyPrint=false',
    {
      method: 'POST',
      body: YOUTUBE_REQUEST_BODY,
      timeoutMs,
      headers: [
        'Content-Type: application/json',
        'Origin: https://www.youtube.com',
        'Referer: https://www.youtube.com/',
        'Cookie: CONSENT=YES+1; SOCS=CAI',
        'x-youtube-client-name: 1',
        `x-youtube-client-version: ${YOUTUBE_CLIENT_VERSION}`,
      ],
    }
  )
}

function isYouTubeBlocked(res) {
  if (!res.ok) return true
  const b = (res.body || '').toLowerCase()
  return (
    b.includes('automated queries') ||
    b.includes("we're sorry") ||
    b.includes('unusual traffic') ||
    b.includes('sorry...')
  )
}

export function isYouTubePass(res) {
  if (isYouTubeBlocked(res)) return false
  const b = (res.body || '').toLowerCase()
  // 200：InnerTube 正常 JSON；400/401 或 key 相关的 403：已抵达 Google 后端，只是探针请求不完整。
  if (res.code === 200) return b.includes('responsecontext') || b.includes('playabilitystatus')
  if (res.code === 400 || res.code === 401) return b.includes('{')
  if (res.code === 403) return b.includes('keyinvalid') || b.includes('api key')
  return false
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function selectFinalEntries(passed, retainedOrder, maxKeep) {
  const passedByIp = new Map(passed.map((x) => [x.ip, x]))
  const finalList = []
  const outS16 = new Map()
  const pushFinal = (item) => {
    if (!item || finalList.length >= maxKeep) return
    const s16 = item.ip.split('.').slice(0, 2).join('.')
    const c = outS16.get(s16) ?? 0
    if (c >= 2) return
    outS16.set(s16, c + 1)
    finalList.push(item)
  }

  // 关键：先按当前清单的原顺序放入仍通过体检的老条目。
  // 不再让更快的新候选把老条目挤掉——成员集合稳定，哈希环选中的出口才不会漂。
  for (const ip of retainedOrder) pushFinal(passedByIp.get(ip))

  // 只有老条目失败留下的空槽才用新候选补齐；仍有空槽才补到 maxKeep。
  const fresh = passed
    .filter((x) => !x.keep)
    .sort((a, b) => a.rankMs - b.rankMs || a.scoreMs - b.scoreMs)
  for (const item of fresh) pushFinal(item)

  return ensureYouTubeAnchor(finalList, passed, maxKeep)
}

/**
 * 保证清单里至少有一条能转发 `www.youtube.com` 的入口。
 *
 * 大多数公开反代只按 CF / X 的 SNI 配置，能转发 YouTube 的是极少数；
 * 因此**不能**要求每一条都通过 YouTube 探针，否则清单会只剩个位数。
 * 这里只做「锚点补齐」：如果最终清单没有 YouTube 入口，就从本轮通过的候选里
 * 补一条；满员时优先替换同 /16 的非 YouTube 条目，避免破坏网段分散。
 */
function ensureYouTubeAnchor(finalList, passed, maxKeep) {
  if (finalList.some((x) => x.youtube)) return finalList
  const anchors = passed
    .filter((x) => x.youtube)
    .sort((a, b) => a.rankMs - b.rankMs || a.scoreMs - b.scoreMs)
  const anchor = anchors.find((x) => !finalList.some((y) => y.ip === x.ip))
  if (!anchor) return finalList
  if (finalList.length < maxKeep) {
    finalList.push(anchor)
    return finalList
  }
  const s16 = anchor.ip.split('.').slice(0, 2).join('.')
  const sameSubnet = finalList.findIndex(
    (x) => !x.youtube && x.ip.split('.').slice(0, 2).join('.') === s16
  )
  const idx = sameSubnet >= 0 ? sameSubnet : finalList.findIndex((x) => !x.youtube)
  if (idx >= 0) finalList[idx] = anchor
  return finalList
}

// --verbose：打印重试细节，排查「某条入口为什么被剔除」时用
const VERBOSE = process.argv.includes('--verbose')
// --debug：额外打印每条候选的 CF / X / YouTube 判定，便于排查筛选结果
const DEBUG = process.argv.includes('--debug')

/**
 * 带重试的单次探测。
 *
 * @param run     执行一次探测
 * @param verdict 判定这次探测是否通过
 * @param attempts 最多尝试几次（老条目 3 次，新候选 1 次）
 */
async function probeWithRetry(run, verdict, attempts, label = '') {
  let last
  for (let i = 0; i < attempts; i++) {
    last = await run()
    if (verdict(last)) return last
    // 只给失败留一点间隔，避免同一 IP 连发三次握手
    if (i < attempts - 1) {
      if (VERBOSE) {
        process.stderr.write(
          `[relay-feed] 重试 ${label}（第 ${i + 2}/${attempts} 次，${last.error || `HTTP ${last.code}`}）${NL}`
        )
      }
      await sleep(400)
    }
  }
  return last
}

function flagNum(name, fallback) {
  const i = process.argv.indexOf(name)
  if (i >= 0 && process.argv[i + 1]) {
    const n = Number(process.argv[i + 1])
    if (Number.isFinite(n) && n > 0) return n
  }
  return fallback
}

function flagStr(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

async function main() {
  const outPath = flagStr('--out', 'data/relay-ips.txt')
  const maxKeep = flagNum('--max', 28)
  const candLimit = flagNum('--limit', 160)
  const concurrency = flagNum('--concurrency', 16)
  // 老条目失败时的重试次数（0 = 与新增候选一视同仁，只探一次）
  const rawRetries = Number(flagStr('--retained-retries', '2'))
  const retainedRetries = Number.isFinite(rawRetries) ? Math.max(0, Math.min(5, rawRetries)) : 2
  // 默认开启 YouTube 评论区校验；排障时可显式跳过，避免探针本身阻塞清单更新。
  const checkYouTube = !process.argv.includes('--skip-youtube')

  const seen = new Set()
  const candidates = []
  const addIp = (ip) => {
    if (seen.has(ip) || isCloudflareIp(ip)) return
    seen.add(ip)
    candidates.push(ip)
  }

  // 1. 保留现有清单优先复测（健康的老入口放前面，保持出口稳定）
  const retained = new Set()
  // 保留清单的**原顺序**：全部通过时按原样输出，不做耗时重排。
  const retainedOrder = []
  try {
    for (const ip of parseIps(readFileSync(outPath, 'utf8'))) {
      if (seen.has(ip) || isCloudflareIp(ip)) continue
      retained.add(ip)
      retainedOrder.push(ip)
      addIp(ip)
    }
  } catch {}

  // 2. 拉取公开源并按 /16 网段打散采样，避免 160 个候选全落在同一个机房
  const slash16Count = new Map()
  for (const url of PUBLIC_FEED_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) })
      if (!res.ok) continue
      const ips = parseIps(await res.text())
      for (const ip of ips) {
        if (candidates.length >= candLimit) break
        const s16 = ip.split('.').slice(0, 2).join('.')
        const n = slash16Count.get(s16) ?? 0
        if (n >= 2) continue
        slash16Count.set(s16, n + 1)
        addIp(ip)
      }
    } catch (err) {
      process.stderr.write(`[relay-feed] 跳过不可达源 ${url}: ${err instanceof Error ? err.message : String(err)}${NL}`)
    }
  }

  const checkLabel = checkYouTube ? 'CF + X 双通 + YouTube 锚点' : 'CF + X 双通（已跳过 YouTube）'
  process.stderr.write(`[relay-feed] 共收集 ${candidates.length} 个候选，开始 ${checkLabel} 校验…${NL}`)

  const passed = []
  const queue = [...candidates]
  async function worker() {
    while (queue.length > 0) {
      const ip = queue.shift()
      const keep = retained.has(ip)
      const attempts = keep ? retainedRetries + 1 : 1
      const cf = await probeWithRetry(
        () => probeSni(ip, 'cloudflare.com', '/cdn-cgi/trace', 4000),
        (res) => res.ok && res.code === 200,
        attempts,
        `${ip} → cloudflare.com`
      )
      if (!cf.ok || cf.code !== 200) continue
      const [apiX, xHome] = await Promise.all([
        probeWithRetry(
          () => probeSni(ip, 'api.x.com', '/1.1/guest/activate.json', 4500),
          (res) => !isXBlocked(res),
          attempts,
          `${ip} → api.x.com`
        ),
        probeWithRetry(
          () => probeSni(ip, 'x.com', '/', 4500),
          (res) => !isXBlocked(res),
          attempts,
          `${ip} → x.com`
        ),
      ])
      if (isXBlocked(apiX) || isXBlocked(xHome)) {
        if (DEBUG) {
          process.stderr.write(
            `[relay-feed][debug] ${ip} cf=${cf.code} apiX=${apiX.code ?? apiX.error} x=${xHome.code ?? xHome.error}${NL}`
          )
        }
        continue
      }
      const yt = checkYouTube
        ? await probeWithRetry(
            () => probeYouTube(ip, 6500),
            isYouTubePass,
            attempts,
            `${ip} → www.youtube.com/youtubei/v1/next`
          )
        : null
      const youtubeOk = checkYouTube && isYouTubePass(yt)
      if (DEBUG) {
        const preview = youtubeOk
          ? ''
          : `body=${String(yt?.body ?? '').replace(/\s+/g, ' ').slice(0, 160)}`
        process.stderr.write(
          `[relay-feed][debug] ${ip} ${youtubeOk ? 'YOUTUBE' : 'CF+X'} ` +
            `cf=${cf.code} apiX=${apiX.code ?? apiX.error} x=${xHome.code ?? xHome.error} ` +
            `yt=${yt?.code ?? yt?.error ?? 'skip'} ${preview}${NL}`
        )
      }
      const scoreMs = cf.tlsMs + apiX.tlsMs + xHome.tlsMs + (yt?.tlsMs ?? 0)
      passed.push({
        ip,
        keep,
        youtube: youtubeOk,
        scoreMs,
        // 通过体检的老条目按原顺序保留；这个加权只用于「新候选补位」时的排序。
        rankMs: keep ? Math.round(scoreMs * 0.9) : scoreMs,
        cfMs: cf.tlsMs,
        apiXMs: apiX.tlsMs,
        xMs: xHome.tlsMs,
        youtubeMs: yt?.tlsMs ?? 0,
      })
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))

  const keptPassed = passed.filter((x) => x.keep).length
  // 输出同时按 /16 最多留 2 条，避免单机房故障一锅端。
  const finalList = selectFinalEntries(passed, retainedOrder, maxKeep)

  const finalYouTube = finalList.filter((x) => x.youtube).length
  const passedYouTube = passed.filter((x) => x.youtube).length
  process.stderr.write(
    `[relay-feed] ${checkLabel}通过 ${passed.length} 条` +
      `（老条目 ${keptPassed}/${retained.size}，YouTube 可用 ${passedYouTube} 条），` +
      `最终 ${finalList.length} 条（含 YouTube 锚点 ${finalYouTube} 条）${NL}`
  )
  if (finalList.length < 4) {
    process.stderr.write(`[relay-feed] 可用条目不足 4 条，保留原 ${outPath} 不覆盖${NL}`)
    process.exit(0)
  }
  if (checkYouTube && finalYouTube === 0) {
    process.stderr.write(
      `[relay-feed] 本轮没有可用的 YouTube 锚点，保留原 ${outPath} 不覆盖（避免把评论区入口换没）${NL}`
    )
    process.exit(0)
  }

  // 清单 IP 集合与顺序都没变时不重写：避免每天只改时间戳，减少一次无意义的线上刷新。
  const finalIps = finalList.map((x) => x.ip)
  let previousIps = []
  try {
    previousIps = parseIps(readFileSync(outPath, 'utf8'))
  } catch {}
  if (
    previousIps.length === finalIps.length &&
    previousIps.every((ip, i) => ip === finalIps[i])
  ) {
    process.stderr.write(`[relay-feed] 清单未变化，保留 ${outPath}${NL}`)
    return
  }

  const now = new Date().toISOString()
  const content = [
    `# CFPilot 动态反代入口清单（${checkYouTube ? 'CF+X 双通 + YouTube 锚点' : 'CF 通用 + X 双通'}实测）`,
    `# 更新时间：${now}，共 ${finalList.length} 条（保留健康老条目，失败槽位才补新候选）`,
    ...finalIps,
    '',
  ].join(NL)
  writeFileSync(outPath, content, 'utf8')
  process.stderr.write(`[relay-feed] 已写入 ${outPath}${NL}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main()
}
