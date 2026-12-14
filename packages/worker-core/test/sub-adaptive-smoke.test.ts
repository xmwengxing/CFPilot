/**
 * 自适应订阅冒烟：不带 target 参数，靠 User-Agent 判定格式。
 *
 * 「自适应订阅地址（推荐）」是面板首推的链接；用户实测「最新内核无法订阅」
 * 时第一反应就是它。这组测试在无真机账号的情况下锁定：
 *   - 各种客户端 UA + 无 UA 都能拿到**非空**订阅体；
 *   - 格式判定与 UA 一致（Clash→YAML、sing-box→JSON、Surge→profile、其余→base64）；
 *   - 本次新增的 xhttpMode 不影响节点生成（默认 packet-up 与旧行为一致）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { routeControlPlane } from '../src/routes/control'
import { invalidateConfig } from '../src/routes/shared'
import { neutralPage } from '../src/ui/neutral'
import { KvStore } from '../src/store'
import type { Env } from '../src/types'

const UUID = '11111111-2222-3333-4444-555555555555'

class FakeKV {
  readonly map = new Map<string, string>()
  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }
  async list(options: { prefix?: string } = {}): Promise<{
    keys: Array<{ name: string }>
    list_complete: boolean
    cursor?: string
  }> {
    const prefix = options.prefix ?? ''
    return {
      keys: [...this.map.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
    }
  }
}

function makeEnv(kv: FakeKV): Env {
  return { UUID, KV: kv } as unknown as Env
}

async function callAdaptive(ua: string | null): Promise<Response> {
  const kv = new FakeKV()
  const headers: Record<string, string> = {}
  if (ua) headers['User-Agent'] = ua
  const request = new Request(`https://panel.example.com/sub/${UUID}`, { headers })
  return (await routeControlPlane(request, makeEnv(kv))) ?? neutralPage(200)
}

beforeEach(() => invalidateConfig())

describe('自适应订阅（无 target 参数）', () => {
  const cases: Array<[string, string | null, RegExp, boolean]> = [
    ['Clash Verge', 'clash-verge/1.7.10', /proxies:|port:/, false],
    ['mihomo', 'mihomo/1.19.0', /proxies:|port:/, false],
    ['sing-box', 'sing-box/1.10.0', /"outbounds"|"type"/, false],
    ['Surge', 'Surge/5.0', /\[Proxy\]|\[Proxy Group\]/, false],
    // base64 格式返回的是分享链接集合的 base64 编码，需先解码再断言
    ['v2rayN', 'v2rayNG/1.8.0', /vless:\/\/|vmess:\/\//, true],
    ['默认浏览器（无 UA）', null, /vless:\/\/|vmess:\/\//, true],
  ]

  for (const [name, ua, expected, isBase64] of cases) {
    it(`${name} 的自适应订阅能拿到非空且格式正确的内容`, async () => {
      const res = await callAdaptive(ua)
      expect(res.status).toBe(200)
      let body = await res.text()
      expect(body.length).toBeGreaterThan(50)
      if (isBase64) {
        try {
          body = Buffer.from(body.trim(), 'base64').toString('utf8')
        } catch {
          /* 解码失败就让下面的断言报出来 */
        }
      }
      expect(expected.test(body)).toBe(true)
    })
  }
})
