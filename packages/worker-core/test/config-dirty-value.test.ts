/**
 * 面板保存不能被 KV 里的历史脏值卡住（用户实测回归）。
 *
 * 现象：用户在「出站与高级」只改了自定义反代入口池（relayPool），
 * 保存却一直报「echDns 必须是 https:// 开头的 DoH 地址」——
 * 那是**更早以前**填进 KV 的非法 echDns，跟本次操作无关。
 *
 * 根因：`PUT /api/v1/config` 在 mergeConfig 之后把**整份**配置喂给
 * validateConfigPatch 做第二道校验。该函数约定「只校验本次提交的字段」，
 * 整份校验会把未提交的历史脏字段也卷进来，导致任何字段都存不了。
 *
 * 修复：第二道校验只针对本次提交的字段（path 字段连同兄弟字段，
 * 因为路径重复是跨字段约束）。以下用例守住这两条口径。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { handleApi, type ApiContext } from '../src/api'
import { DEFAULT_CONFIG, mergeConfig } from '../src/config'
import { createSession, SESSION_COOKIE } from '../src/auth'
import type { Store } from '../src/store'
import type { UserConfig } from '../src/types'

class MemStore implements Store {
  map = new Map<string, string>()
  async get(key: string): Promise<string | null> {
    return this.map.has(key) ? this.map.get(key)! : null
  }
  async put(key: string, value: string): Promise<void> {
    this.map.set(key, value)
  }
  async delete(key: string): Promise<void> {
    this.map.delete(key)
  }
  async list(prefix: string): Promise<string[]> {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix))
  }
}

let store: MemStore
let config: UserConfig
let cookie = ''

beforeEach(async () => {
  store = new MemStore()
  // KV 里带一个历史遗留的非法 echDns（没有 https:// 前缀）
  config = mergeConfig(DEFAULT_CONFIG, {
    relayPool: '1.1.1.1:443',
    echDns: 'dns.google/dns-query',
  })
  store.map.set('CONFIG', JSON.stringify(config))
  cookie = `${SESSION_COOKIE}=${await createSession(store)}`
})

function ctx(): ApiContext {
  return {
    store,
    env: {} as never,
    config,
    auth: {
      panelPath: '/panel',
      sessionOk: true,
      generatedPassword: false,
    } as never,
    onConfigChanged: () => undefined,
  }
}

async function put(patch: Partial<UserConfig>): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await handleApi(
    new Request('https://panel.example.com/api/v1/config', {
      method: 'PUT',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: patch }),
    }),
    new URL('https://panel.example.com/api/v1/config'),
    ctx()
  )
  expect(res).not.toBeNull()
  return { status: res!.status, json: (await res!.json()) as Record<string, unknown> }
}

describe('配置保存：只校验本次提交的字段', () => {
  it('KV 有非法 echDns 历史脏值时，只改 relayPool 仍能保存成功', async () => {
    const r = await put({ relayPool: '2.2.2.2:443' })
    expect(r.status).toBe(200)
    const saved = r.json.config as Record<string, unknown>
    expect(String(saved.relayPool)).toContain('2.2.2.2:443')
    // 未提交的echDns 原样保留，不被本次保存改写
    expect(String(saved.echDns)).toBe('dns.google/dns-query')
  })

  it('提交了非法 echDns 时仍要报错（校验没有消失）', async () => {
    const r = await put({ echDns: 'not-a-doh-address' })
    expect(r.status).toBe(400)
    expect(String(r.json.error ?? r.json.message ?? '')).toContain('echDns')
  })

  it('路径重复这种跨字段约束仍被拦住', async () => {
    // KV 里 xhttpPath 与要提交的 wsPath 相同
    config.xhttpPath = '/vless'
    store.map.set('CONFIG', JSON.stringify(config))
    const r = await put({ wsPath: '/vless' })
    expect(r.status).toBe(400)
  })
})
