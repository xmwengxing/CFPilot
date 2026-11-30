/**
 * 盲中继部署编排单测（全部 mock 外部调用）。
 *
 * 重点防：
 *   1. 版本化 migration 被跳过/重复执行；
 *   2. secret_text 没有随 Worker 上传，或明文进入结果/汇总；
 *   3. 409 被当成“密码已设置成功”；
 *   4. 默认仍偷偷部署 Pages；
 *   5. 初始化失败没有回滚旧 Worker。
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  deployEdgeRelay,
  extractEdgeVersion,
  formatEdgeDeploySummary,
  isMonitorSetupDone,
  zoneNameFromDomain,
  type EdgeDeploySecrets,
} from '../src/edge/deploy'
import { CloudflareError, type CloudflareClient } from '../src/deploy/cf-api'

afterEach(() => vi.unstubAllGlobals())

interface FakeClientOptions {
  existingD1?: boolean
  applied?: number[]
  onQuery?: (sql: string) => Promise<void>
}

function fakeClient(options: FakeClientOptions = {}) {
  const calls: string[] = []
  const sqlCalls: string[] = []
  const uploads: Array<Record<string, unknown>> = []
  const applied = new Set<number>(options.applied ?? [])
  let d1: Array<{ uuid: string; name: string }> = options.existingD1 === false
    ? []
    : [{ uuid: 'db-uuid-existing', name: 'edge-relay-test-monitor' }]

  const client = {
    createD1Database: vi.fn(async (_a: string, name: string) => {
      calls.push(`d1:${name}`)
      const created = { uuid: 'db-uuid-new', name }
      d1.push(created)
      return created
    }),
    listD1Databases: vi.fn(async (_a: string, name?: string) => {
      calls.push(`d1-list:${name}`)
      return d1.filter((db) => !name || db.name === name)
    }),
    queryD1: vi.fn(async (_a: string, _id: string, sql: string) => {
      calls.push(`sql:${sql.slice(0, 24)}`)
      sqlCalls.push(sql)
      await options.onQuery?.(sql)
      const version = /SELECT version FROM schema_migrations WHERE version=(\d+)/.exec(sql)
      if (version) {
        return [{ results: applied.has(Number(version[1])) ? [{ version: Number(version[1]) }] : [] }]
      }
      const appliedVersion = /INSERT INTO schema_migrations \(version, applied_at_ms\) VALUES \((\d+),/.exec(sql)
      if (appliedVersion) applied.add(Number(appliedVersion[1]))
      return [{ results: [] }]
    }),
    getScriptContent: vi.fn(async () => {
      calls.push('backup')
      return 'export default { fetch() { return new Response("old") } }'
    }),
    uploadScript: vi.fn(async (_a: string, name: string, opts: Record<string, unknown>) => {
      calls.push(`worker:${name}`)
      uploads.push(opts)
    }),
attachCustomDomain: vi.fn(async () => { calls.push('domain') }),
    putScriptSchedules: vi.fn(async (_a: string, name: string, crons: readonly string[]) => {
      calls.push(`cron:${name}:${crons.join(',')}`)
    }),
    listScriptSchedules: vi.fn(async () => []),

    getPagesProject: vi.fn(async () => { throw Object.assign(new Error('404'), { status: 404 }) }),
    createPagesProject: vi.fn(async () => { calls.push('pages-create') }),
    deployPagesWorker: vi.fn(async (_a: string, _p: string, opts: { code: string }) => {
      calls.push('pages-upload')
      ;(globalThis as Record<string, unknown>).__lastWorker = opts.code
    }),
    listZones: vi.fn(async () => []),
  }
  return { client: client as unknown as CloudflareClient, calls, sqlCalls, uploads }
}

const baseOpts = {
  accountId: 'acct',
  domain: 'relay.example.com',
  monitorPassword: 'password123',
  monitorToken: 'mon-token-xyz',
  monitorSetupToken: 'setup-token-xyz',
  zoneId: 'zone-1',
  workerName: 'edge-relay-test',
}

function stubFetch(overrides?: (url: string, init?: RequestInit) => Response | Promise<Response> | null) {
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    const custom = overrides?.(String(url), init)
    if (custom) return custom
    if (String(url).includes('/health')) return new Response('{"ok":true}', { status: 200 })
    if (String(url).includes('/auth/status')) return new Response('{"setupRequired":false}', { status: 200 })
    if (String(url).includes('/auth/setup') || String(url).includes('/auth/reset')) {
      return new Response('{"ok":true}', { status: 200 })
    }
    throw new Error('unexpected fetch ' + url)
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

describe('zoneNameFromDomain', () => {
  it('从三级域名提取主域', () => {
    expect(zoneNameFromDomain('relay.example.com')).toBe('example.com')
    expect(zoneNameFromDomain('a.b.Example.COM')).toBe('example.com')
  })
})

describe('deployEdgeRelay 编排', () => {
  it('复用 D1 → 版本化 migration → Worker → 域名 → 密码；默认不建 Pages', async () => {
    const { client, calls, sqlCalls, uploads } = fakeClient()
    const fetchMock = stubFetch()
    const secrets: EdgeDeploySecrets[] = []

    const result = await deployEdgeRelay(client, {
      ...baseOpts,
      onSecrets: (value) => secrets.push(value),
      onProgress: () => {},
    })

    expect(calls[0]).toBe('d1-list:edge-relay-test-monitor')
    expect(calls).toContain('sql:SELECT 1')
    expect(sqlCalls).toContain('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)')
    expect(sqlCalls.some((sql) => sql.includes('INSERT INTO schema_migrations (version, applied_at_ms) VALUES (3,'))).toBe(true)
    // 1 次 SELECT 1 + 1 次建版本表 + 3 次版本检查 + 27 条 schema + 3 次版本记录。
    expect(sqlCalls).toHaveLength(35)
    expect(calls).toContain('worker:edge-relay-test')
    expect(calls.indexOf('domain')).toBeGreaterThan(calls.indexOf('worker:edge-relay-test'))
    expect(calls).toContain('backup')
    expect(calls).not.toContain('pages-upload')

    const upload = uploads[0] as {
      bindings: Array<{ name: string; type: string; id?: string; class_name?: string; text?: string }>
      doExports?: Record<string, { type: string; state: string; storage: string }>
      code: string
    }
    expect(upload.bindings.find((b) => b.name === 'DB')).toMatchObject({ type: 'd1', id: 'db-uuid-existing' })
    expect(upload.bindings.find((b) => b.name === 'MESH_ROOM')).toMatchObject({
      type: 'durable_object_namespace',
      class_name: 'MeshRoom',
    })
    expect(upload.bindings.find((b) => b.name === 'MONITOR_TOKEN')).toMatchObject({
      type: 'secret_text',
      text: 'mon-token-xyz',
    })
    expect(upload.bindings.find((b) => b.name === 'MONITOR_SETUP_TOKEN')).toMatchObject({
      type: 'secret_text',
      text: 'setup-token-xyz',
    })
    expect(upload.doExports).toEqual({
      MeshRoom: { type: 'durable-object', state: 'created', storage: 'sqlite' },
    })
    expect(upload.code).toContain('export')

    expect(secrets).toEqual([
      { monitorToken: 'mon-token-xyz', monitorPassword: 'password123', monitorSetupToken: 'setup-token-xyz' },
    ])
    expect(result.workerUrl).toBe('https://relay.example.com')
    expect(result.wssEndpoint).toContain('/mesh/')
    expect(result.monitorTokenMasked).toBe('（已隐藏）')
    expect(result.monitorPasswordMasked).toBe('（已隐藏）')
    expect(result.monitorSetupTokenMasked).toBe('（已隐藏）')
    expect(result.dashboardUrl).toBeNull()
    expect(result.passwordChanged).toBe(true)
    expect(result.secretsDelivered).toBe(true)
    expect(JSON.stringify(result)).not.toContain('mon-token-xyz')
    expect(formatEdgeDeploySummary(result)).not.toContain('mon-token-xyz')

    const setupCall = fetchMock.mock.calls.find((c) => String(c[0]).includes('/auth/setup'))!
    expect((setupCall[1]?.headers as Record<string, string>)['X-Setup-Token']).toBe('setup-token-xyz')
  })

  it('D1 不存在时创建，并记录 d1Reused=false', async () => {
    const { client, calls, uploads } = fakeClient({ existingD1: false })
    stubFetch()
    const result = await deployEdgeRelay(client, { ...baseOpts, withDashboard: false })
    expect(calls).toContain('d1:edge-relay-test-monitor')
    expect(result.d1Reused).toBe(false)
    expect(result.d1Uuid).toBe('db-uuid-new')
    expect(uploads[0]!.bindings).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'DB', id: 'db-uuid-new' })]),
    )
  })

  it('已应用的 migration 不重复执行', async () => {
    const { client, sqlCalls } = fakeClient({ applied: [1, 2, 3] })
    stubFetch()
    await deployEdgeRelay(client, { ...baseOpts, withDashboard: false })
    expect(sqlCalls.some((sql) => sql.includes('CREATE TABLE IF NOT EXISTS devices'))).toBe(false)
    expect(sqlCalls.some((sql) => sql.includes('ALTER TABLE sessions'))).toBe(false)
    expect(sqlCalls.filter((sql) => sql.startsWith('SELECT version FROM schema_migrations')).length).toBe(3)
  })

  it('D1 瞬时不可用会重试，最终只上传一次 Worker', async () => {
    let readinessAttempts = 0
    let schemaAttempts = 0
    const { client } = fakeClient({
      onQuery: async (sql) => {
        if (sql === 'SELECT 1' && ++readinessAttempts === 1) {
          throw new CloudflareError('D1 database is not ready', 503)
        }
        if (sql !== 'SELECT 1' && ++schemaAttempts === 1) {
          throw new CloudflareError('D1 temporarily unavailable', 429)
        }
      },
    })
    stubFetch()
    const result = await deployEdgeRelay(client, { ...baseOpts, withDashboard: false })
    expect(result.workerName).toBe('edge-relay-test')
    expect(readinessAttempts).toBe(2)
    expect(schemaAttempts).toBe(35)
    expect(client.uploadScript).toHaveBeenCalledOnce()
  })

  it('D1 永久错误不重试，也不上传 Worker', async () => {
    const { client } = fakeClient({
      onQuery: async (sql) => {
        if (sql !== 'SELECT 1') throw new CloudflareError('invalid SQL', 400)
      },
    })
    await expect(deployEdgeRelay(client, { ...baseOpts, withDashboard: false })).rejects.toThrow('invalid SQL')
    expect(client.uploadScript).not.toHaveBeenCalled()
  })

  it('/auth/setup 409 不假装成功：warnings + passwordChanged=false', async () => {
    const { client } = fakeClient()
    stubFetch((url) => String(url).includes('/auth/setup')
      ? new Response('{"code":"conflict"}', { status: 409 })
      : null)
    const result = await deployEdgeRelay(client, { ...baseOpts, withDashboard: false })
    expect(result.passwordChanged).toBe(false)
    expect(result.warnings.join('\n')).toContain('--reset-password')
  })

  it('--reset-password 使用 /auth/reset，并带 setup header', async () => {
    const { client } = fakeClient()
    const fetchMock = stubFetch()
    const result = await deployEdgeRelay(client, { ...baseOpts, withDashboard: false, resetPassword: true })
    expect(result.passwordChanged).toBe(true)
    const reset = fetchMock.mock.calls.find((c) => String(c[0]).includes('/auth/reset'))!
    expect(reset).toBeTruthy()
    expect((reset[1]?.headers as Record<string, string>)['X-Setup-Token']).toBe('setup-token-xyz')
  })

  it('Worker/D1 暂不可达或限流时重试密码初始化', async () => {
    const { client } = fakeClient()
    let attempts = 0
    stubFetch((url) => {
      if (String(url).includes('/auth/setup')) {
        attempts += 1
        if (attempts === 1) throw new TypeError('fetch failed')
        if (attempts === 2) return new Response('initializing', { status: 503 })
        return new Response('{"ok":true}', { status: 200 })
      }
      return null
    })
    await expect(deployEdgeRelay(client, { ...baseOpts, withDashboard: false })).resolves.toBeTruthy()
    expect(attempts).toBe(3)
  })

  it('密码初始化永久 4xx 时回滚旧 Worker', async () => {
    const { client, uploads } = fakeClient()
    const fetchMock = stubFetch((url) => String(url).includes('/auth/setup')
      ? new Response('bad password', { status: 400 })
      : null)
    await expect(deployEdgeRelay(client, { ...baseOpts, withDashboard: false })).rejects.toThrow('HTTP 400')
    // /health 1 次 + /auth/setup 1 次；永久 4xx 不重试。
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/auth/setup'))).toHaveLength(1)
    expect(uploads).toHaveLength(2)
    expect(uploads[1]!.code).toContain('old')
  })

  it('只有显式 withDashboard 才部署 Pages，并替换 DEFAULT_API', async () => {
    const { client, calls } = fakeClient()
    stubFetch()
    const result = await deployEdgeRelay(client, { ...baseOpts, withDashboard: true, dashboardProject: 'custom-dash' })
    expect(calls).toContain('pages-create')
    expect(calls).toContain('pages-upload')
    expect(result.dashboardUrl).toBe('https://custom-dash.pages.dev')
    const code = (globalThis as Record<string, unknown>).__lastWorker as string
    expect(code).toContain("const DEFAULT_API = 'https://relay.example.com'")
    expect(code).toContain('export default')
  })

  it('dry-run 不写任何 Cloudflare 资源，也不交付秘密', async () => {
    const { client } = fakeClient({ existingD1: false })
    let delivered = false
    const result = await deployEdgeRelay(client, {
      ...baseOpts,
      dryRun: true,
      onSecrets: () => { delivered = true },
    })
    expect(client.listD1Databases).not.toHaveBeenCalled()
    expect(client.uploadScript).not.toHaveBeenCalled()
    expect(delivered).toBe(false)
    expect(result.warnings.join('')).toContain('dry-run')
  })

  it('密码不足 8 位直接拒绝', async () => {
    const { client } = fakeClient()
    await expect(deployEdgeRelay(client, { ...baseOpts, monitorPassword: 'short' })).rejects.toThrow('8 位')
  })
})

describe('isMonitorSetupDone', () => {
  it('setupRequired=false 表示已初始化', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"setupRequired":false}', { status: 200 })))
    expect(await isMonitorSetupDone('https://x')).toBe(true)
  })
  it('setupRequired=true 表示未初始化', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"setupRequired":true}', { status: 200 })))
    expect(await isMonitorSetupDone('https://x')).toBe(false)
  })
})

describe('extractEdgeVersion', () => {
  it('从 Worker 产物里提取源码里的 EDGE_VERSION 常量', () => {
    const code = 'const EDGE_VERSION = "2026.12.2";\nexport default { fetch() {} };'
    expect(extractEdgeVersion(code)).toBe('2026.12.2')
  })

  it('支持单引号写法', () => {
    expect(extractEdgeVersion("const EDGE_VERSION = '1.2.3'")).toBe('1.2.3')
  })

  it('提取不到时返回 null（调用方回退到内置默认值）', () => {
    expect(extractEdgeVersion('export default {}')).toBeNull()
    expect(extractEdgeVersion('')).toBeNull()
  })
})

describe('extractEdgeVersion（esbuild 产物）', () => {
  it('esbuild 把 const 折叠成 var 后仍能提取', () => {
    const code = 'var EDGE_VERSION = "2026.12.2";\nvar x = env.EDGE_VERSION || EDGE_VERSION;'
    expect(extractEdgeVersion(code)).toBe('2026.12.2')
  })
})

describe('Cron 触发器（保留策略）', () => {
  it('部署时会写入 Cron 触发器', async () => {
    const { client, calls } = fakeClient()
    stubFetch()
    await deployEdgeRelay(client, baseOpts)
    expect(calls.some((c) => c.startsWith('cron:edge-relay-test:'))).toBe(true)
    expect(calls.find((c) => c.startsWith('cron:'))).toContain('17 3 * * *')
  })

  it('Cron 设置失败只记警告，不让整个部署失败', async () => {
    const { client } = fakeClient()
    ;(client as unknown as { putScriptSchedules: () => Promise<void> }).putScriptSchedules =
      async () => { throw new Error('cron not allowed') }
    stubFetch()
    const result = await deployEdgeRelay(client, baseOpts)
    expect(result.warnings.join(' ')).toContain('Cron')
  })
})
