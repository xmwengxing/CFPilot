/**
 * 配置保存的并发合并回归。
 *
 * 两个页面同时打开时各自读到同一份旧配置，后保存的一方如果基于
 * 请求上下文里的 15 秒缓存合并，就会把先保存的字段改回旧值。
 * 保存接口必须重新读 KV 最新配置，再只合并本次提交的字段。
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
let staleConfig: UserConfig
let cookie = ''

beforeEach(async () => {
  store = new MemStore()
  staleConfig = mergeConfig(DEFAULT_CONFIG, {
    add: '1.2.3.4:443',
    proxyMode: 'only',
    addApi: 'https://old.example.com/ips',
  })
  store.map.set('CONFIG', JSON.stringify(staleConfig))
  cookie = `${SESSION_COOKIE}=${await createSession(store)}`
})

function ctx(): ApiContext {
  return {
    store,
    env: {} as never,
    config: staleConfig,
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

describe('配置保存基于 KV 最新值合并', () => {
  it('两个页面先后保存，不互相改回未提交字段', async () => {
    const first = await put({ proxyMode: 'smart' })
    expect(first.status).toBe(200)

    // 第二个请求仍使用旧上下文（模拟另一个页面的 15 秒缓存）
    const second = await put({ addApi: 'https://new.example.com/ips' })
    expect(second.status).toBe(200)

    const saved = JSON.parse((await store.get('CONFIG')) ?? '{}') as UserConfig
    expect(saved.proxyMode).toBe('smart')
    expect(saved.addApi).toBe('https://new.example.com/ips')
    expect(saved.uuid).toBe(staleConfig.uuid)
  })
})
