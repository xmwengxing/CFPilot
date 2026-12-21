/**
 * only 模式代理全失败时不得静默改走其它出口 —— 回归测试。
 *
 * ## 守护的缺陷（2026-12-20 用户反馈）
 *
 * 面板配置 SOCKS5 出站代理（proxyMode 缺省回落 only）后，若代理拨号失败，
 * 旧实现会继续尝试 `dialRelayFallback()`（内置/自配反代池，第三方共享出口）
 * 与 `dialFallback()`（降权候选，可能包含直连），并且成功后**没有任何报错** ——
 * 用户看到的出口 IP 与配置的落地机完全无关，落地机侧零连接，
 * 无法区分「没配置代理」「配置没被读到」与「代理拨号失败」。
 *
 * only 的语义是「配了代理只走代理」：代理全失败就抛错，并把每个代理的
 * 失败原因通过 onFailure 暴露到 close reason / `/__diag`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const TARGET = 'target.example-nocf.test'
const PROXY = '203.0.113.9'
const RELAY = '198.51.100.10'

let failHosts: Set<string> = new Set()
let records: Array<{ host: string; port: number }> = []

vi.mock('cloudflare:sockets', () => ({
  connect: (address: { hostname: string; port: number }) => {
    records.push({ host: address.hostname, port: address.port })
    const host = address.hostname
    return {
      opened: (async () => {
        await new Promise((r) => setTimeout(r, 1))
        if (failHosts.has(host)) throw new Error(`连接失败：${host}`)
      })(),
      readable: new ReadableStream({
        start(c) {
          c.close()
        },
      }),
      writable: new WritableStream(),
      close: async () => {},
    }
  },
}))

beforeEach(async () => {
  failHosts = new Set()
  records = []
  const { clearEndpointHealth } = await import('../src/outbound/endpoint-health')
  clearEndpointHealth()
  const { clearProxyHealth } = await import('../src/outbound/proxy-health')
  clearProxyHealth()
})

afterEach(() => {
  vi.clearAllMocks()
})

const { dial } = await import('../src/outbound/dial')
type DialFailure = import('../src/outbound/route').DialFailure

describe('only 模式：代理失败后不静默改走反代池 / 直连', () => {
  it('SOCKS5 拨号失败 → 抛错，不碰内置反代池、固定反代入口与直连目标', async () => {
    failHosts = new Set([PROXY])
    const failures: DialFailure[] = []

    await expect(
      dial({
        hostname: TARGET,
        port: 443,
        proxies: [
          {
            host: PROXY,
            port: 32101,
            kind: 'socks5',
            username: 'cfpilot',
            password: 'secret',
          },
        ],
        proxyMode: 'only',
        relayPool: { userEntries: RELAY, useBuiltin: true, useRemoteFeed: false },
        pinnedRelays: [{ ip: RELAY, port: 443 }],
        timeoutMs: 500,
        budgetMs: 2000,
        resolvePreferred: false,
        concurrent: false,
        onFailure: (failure) => failures.push(failure),
      })
    ).rejects.toThrow()

    // 只应尝试用户配置的 SOCKS5 代理；反代池与直连目标一次都不能出现
    expect(records.every((r) => r.host === PROXY)).toBe(true)
    expect(records.some((r) => r.host === PROXY)).toBe(true)
    expect(records.some((r) => r.host === RELAY)).toBe(false)
    expect(records.some((r) => r.host === TARGET)).toBe(false)
    // 失败原因带候选标签，便于在 close reason / /__diag 里定位
    expect(failures.some((f) => f.candidate.includes('SOCKS5'))).toBe(true)
  })
})