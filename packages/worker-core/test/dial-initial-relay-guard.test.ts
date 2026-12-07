/**
 * 初始建连阶段的「失败 → 反代池」兜底护栏 —— 回归测试。
 *
 * ## 守护的缺陷（2026-11-30 真机定位）
 *
 * 目标是**非 80/443 端口**时（例如 Clash `dialer-proxy` 把出站指向 SS 落地
 * `host:14000`），直连抖动失败一次，`dial()` 就会无条件回退到内置反代入口
 * 的 443。反代只按 SNI 转发，根本到不了 14000，客户端只看到 443 上的
 * HTTP 400 / 1011 —— 表现为「大规模误路由」。
 *
 * `域名=noredial` 的明确策略同样被绕过（该策略只在连上后的假活重拨生效）。
 * 现在初始兜底与假活重拨共用同一套端口 / noredial 护栏。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONFIG, mergeConfig } from '../src/config'
import { buildDialOptions } from '../src/outbound/dial-options'

const TARGET = 'ss-node.example-nocf.test'
const RELAY = '198.51.100.10'

let failHosts: Set<string> = new Set()
let records: Array<{ host: string; port: number }> = []

vi.mock('cloudflare:sockets', () => ({
  connect: (address: { hostname: string; port: number }) => {
    records.push({ host: address.hostname, port: address.port })
    const host = address.hostname
    return {
      opened: (async () => {
        // 模拟建连需要一点时间，失败路径与真机一致（reject 而不是同步抛）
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
})

afterEach(() => {
  vi.clearAllMocks()
})

const { dial } = await import('../src/outbound/dial')

function dialOptions(overrides: Partial<Parameters<typeof dial>[0]> = {}): Parameters<typeof dial>[0] {
  return {
    hostname: TARGET,
    port: 443,
    relayPool: { userEntries: RELAY, useBuiltin: false },
    timeoutMs: 1000,
    budgetMs: 3000,
    resolvePreferred: false,
    concurrent: false,
    ...overrides,
  }
}

describe('初始建连失败后的反代兜底', () => {
  it('非 80/443 端口不再回退反代池（SS 落地 14001）', async () => {
    failHosts = new Set([TARGET])
    await expect(dial(dialOptions({ port: 14001 }))).rejects.toThrow()
    // 关键：反代入口一次都不许试 —— 它只会把流量送到 443
    expect(records.some((r) => r.host === RELAY)).toBe(false)
  })

  it('noredial 策略在初始建连阶段同样生效', async () => {
    failHosts = new Set([TARGET])
    await expect(dial(dialOptions({ noRedial: true }))).rejects.toThrow()
    expect(records.some((r) => r.host === RELAY)).toBe(false)
  })

  it('固定反代入口（r:）也受 noredial 约束', async () => {
    failHosts = new Set([TARGET])
    await expect(
      dial(
        dialOptions({
          noRedial: true,
          pinnedRelays: [{ ip: RELAY, port: 443 }],
        })
      )
    ).rejects.toThrow()
    expect(records.some((r) => r.host === RELAY)).toBe(false)
  })

  it('443 且未被禁止时仍保留反代兜底（既有行为不变）', async () => {
    failHosts = new Set([TARGET])
    const result = await dial(dialOptions())
    expect(result.isRelay).toBe(true)
    expect(result.endpoint.startsWith(RELAY)).toBe(true)
    expect(records.some((r) => r.host === RELAY)).toBe(true)
  })

  it('YouTube 页面在直连之前先走反代，页面与评论不换出口', async () => {
    const result = await dial(dialOptions({ hostname: 'www.youtube.com' }))
    expect(result.isRelay).toBe(true)
    expect(records[0]).toEqual({ host: RELAY, port: 443 })
    // 直连一次都不试：直连返回的 403 是 HTTP 层响应，拨号层不会重拨
    expect(records.some((r) => r.host === 'www.youtube.com')).toBe(false)
  })

  it('没有用户入口时 YouTube 先走内置锚点', async () => {
    const result = await dial(
      dialOptions({
        hostname: 'www.youtube.com',
        relayPool: { useBuiltin: true, useRemoteFeed: false },
      })
    )
    expect(result.isRelay).toBe(true)
    expect(records[0]).toEqual({ host: '47.251.95.178', port: 443 })
  })

  it('非 YouTube 目标仍保持直连优先', async () => {
    const result = await dial(dialOptions({ hostname: TARGET }))
    expect(result.isRelay).toBeFalsy()
    expect(records[0]).toEqual({ host: TARGET, port: 443 })
  })

  it('YouTube 上传子域不强制反代，避免大流量被入口上限截断', async () => {
    const target = 'upload.youtube.com'
    const result = await dial(dialOptions({ hostname: target }))
    expect(result.isRelay).toBeFalsy()
    expect(records[0]).toEqual({ host: target, port: 443 })
  })

  it('buildDialOptions 把 pinnedHosts 的 noredial 带进 DialOptions', () => {
    const config = {
      ...DEFAULT_CONFIG,
      pinnedHosts: `${TARGET}=noredial,stall:15000`,
    }
    const options = buildDialOptions(config, { hostname: TARGET, port: 443 }, [], {
      relayPool: { userEntries: RELAY, useBuiltin: false },
    })
    expect(options.noRedial).toBe(true)
    expect(options.aggressiveRedial).toBe(false)
  })

  it('配置层关闭内置表 + 清空 relayPool：直连失败也不碰出厂入口', async () => {
    failHosts = new Set([TARGET])
    const config = mergeConfig(DEFAULT_CONFIG, { useBuiltinRelay: false, relayPool: '' })
    const options = buildDialOptions(config, { hostname: TARGET, port: 443 }, [], {
      timeoutMs: 500,
      budgetMs: 2000,
      resolvePreferred: false,
    })
    await expect(dial(options)).rejects.toThrow()
    // 本次只该出现目标本身的直连尝试，9 条出厂入口一条都不该被试
    expect(records.every((r) => r.host === TARGET)).toBe(true)
  })
})
