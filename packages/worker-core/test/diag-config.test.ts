/**
 * `/__diag` 的配置摘要（/__diag.config）—— 回归测试。
 *
 * ## 为什么需要
 *
 * 数据面仅凭环境变量里的 UUID / WS 路径就能通过鉴权并转发流量，
 * 而 socks5 / httpProxy / proxyIp 等出站设置只来自 KV CONFIG（或环境变量）。
 * 当 KV 没绑定、绑定错命名空间，或用户只改了控制面 KV 时，数据面会静默
 * 降级为内存 Store、继续走直连，没有任何报错；用户无法区分
 * 「没配代理」「配置没被数据面读到」与「代理拨号失败」。
 *
 * 这里钉住 `/__diag` 返回的 config 摘要：存储后端、KV 是否绑定、CONFIG
 * 是否存在、KV / 环境变量 / 最终生效值各自有没有配置，以及解析出的代理端点
 * （绝不包含用户名与密码）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { routeDataPlane } from '../src/routes/data'
import { invalidateConfig } from '../src/routes/shared'
import type { Env } from '../src/types'

const UUID = '11111111-2222-3333-4444-555555555555'
const SECRET = 'super-secret-password'

function makeKv(data: Record<string, string>): KVNamespace {
  return {
    async get(key: string) {
      return data[key] ?? null
    },
    async put(key: string, value: string) {
      data[key] = value
    },
    async delete(key: string) {
      delete data[key]
    },
    async list() {
      return { keys: Object.keys(data).map((name) => ({ name })), list_complete: true }
    },
  } as unknown as KVNamespace
}

interface DiagConfig {
  config: {
    store: 'kv' | 'memory'
    kvBound: boolean
    configKeyPresent: boolean
    effective: { proxyMode: string; socks5: boolean; httpProxy: boolean; proxyIp: boolean }
    kv: { socks5: boolean; httpProxy: boolean; proxyIp: boolean; proxyMode: string }
    env: { socks5: boolean; httpProxy: boolean; proxyIp: boolean; proxyMode: string }
    proxies: Array<{ kind: string; host: string; port: number }>
    warnings: string[]
  }
}

async function diag(env: Env): Promise<DiagConfig> {
  invalidateConfig()
  const res = await routeDataPlane(
    new Request('https://data.example.com/__diag', {
      headers: { 'x-cfpilot-token': UUID },
    }),
    env
  )
  expect(res?.status).toBe(200)
  return (await res!.json()) as DiagConfig
}

beforeEach(() => {
  invalidateConfig()
})

describe('/__diag 配置摘要', () => {
  it('KV 已绑定且 CONFIG 有 socks5 → 摘要显示生效，且不泄露凭据', async () => {
    const env: Env = {
      UUID,
      WS_PATH: '/ws-test',
      KV: makeKv({
        CONFIG: JSON.stringify({
          uuid: UUID,
          wsPath: '/ws-test',
          socks5: `cfpilot:${SECRET}@203.0.113.9:32101`,
        }),
      }),
    }
    const body = await diag(env)
    expect(body.config.store).toBe('kv')
    expect(body.config.kvBound).toBe(true)
    expect(body.config.configKeyPresent).toBe(true)
    expect(body.config.kv.socks5).toBe(true)
    expect(body.config.effective.socks5).toBe(true)
    expect(body.config.effective.proxyMode).toBe('only')
    expect(body.config.proxies).toEqual([{ kind: 'socks5', host: '203.0.113.9', port: 32101 }])
    expect(body.config.warnings).toEqual([])
    // 摘要只列端点，绝不回显用户名 / 密码
    expect(JSON.stringify(body)).not.toContain(SECRET)
  })

  it('未绑定 KV → 明确标出 memory 存储与告警（解释为何只走直连）', async () => {
    const env: Env = {
      UUID,
      WS_PATH: '/ws-test',
      SOCKS5: `cfpilot:${SECRET}@203.0.113.9:32101`,
    }
    const body = await diag(env)
    expect(body.config.store).toBe('memory')
    expect(body.config.kvBound).toBe(false)
    expect(body.config.configKeyPresent).toBe(false)
    expect(body.config.kv.socks5).toBe(false)
    expect(body.config.env.socks5).toBe(true)
    expect(body.config.effective.socks5).toBe(true)
    expect(body.config.proxies).toEqual([{ kind: 'socks5', host: '203.0.113.9', port: 32101 }])
    expect(body.config.warnings.some((w) => w.includes('KV 未绑定'))).toBe(true)
  })

  it('KV 已绑定但 CONFIG 里没有代理 → 与「配置没读到」可区分', async () => {
    const env: Env = {
      UUID,
      WS_PATH: '/ws-test',
      KV: makeKv({ CONFIG: JSON.stringify({ uuid: UUID, wsPath: '/ws-test' }) }),
    }
    const body = await diag(env)
    expect(body.config.store).toBe('kv')
    expect(body.config.configKeyPresent).toBe(true)
    expect(body.config.kv.socks5).toBe(false)
    expect(body.config.env.socks5).toBe(false)
    expect(body.config.effective.socks5).toBe(false)
    expect(body.config.proxies).toEqual([])
  })
})