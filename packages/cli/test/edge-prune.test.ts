/**
 * 盲中继清理安全单测。
 *
 * 红线：只删 mobihop-*；D1 仍被其它 Worker 引用时绝不能删；dry-run 必须零写入。
 */
import { describe, it, expect, vi } from 'vitest'
import { planEdgePrune, pruneEdgeRelay } from '../src/edge/prune'
import { CloudflareError, type CloudflareClient } from '../src/deploy/cf-api'

interface FakeOptions {
  workerName?: string
  d1Uuid?: string
  pages?: boolean
  refs?: Array<{ worker: string; d1Uuid: string }>
  domain?: string
}

function fakeClient(options: FakeOptions = {}) {
  const workerName = options.workerName ?? 'mobihop-old-relay'
  const d1Uuid = options.d1Uuid ?? 'd1-uuid-1234'
  const calls: string[] = []
  const refs = options.refs ?? []
  const bindings = [
    { name: 'MESH_ROOM', type: 'durable_object_namespace', class_name: 'MeshRoom' },
    { name: 'DB', type: 'd1', id: d1Uuid },
    { name: 'MONITOR_TOKEN', type: 'secret_text' },
  ]
  const client = {
    listScripts: vi.fn(async () => [workerName, ...refs.map((r) => r.worker)]),
    getScriptSettings: vi.fn(async (_a: string, name: string) => {
      const ref = refs.find((r) => r.worker === name)
      return {
        bindings: ref
          ? [{ name: 'DB', type: 'd1', id: ref.d1Uuid }]
          : bindings,
      }
    }),
    listWorkerDomains: vi.fn(async () => options.domain
      ? [{ id: 'dom-1', hostname: options.domain, service: workerName, zone_id: 'z', zone_name: 'example.com' }]
      : []),
    listD1Databases: vi.fn(async () => [{ uuid: d1Uuid, name: 'mobihop-old-relay-monitor' }]),
    getPagesProject: vi.fn(async () => {
      if (!options.pages) throw new CloudflareError('not found', 404)
      return { name: 'mobihop-old-relay-dashboard' }
    }),
    deletePagesProject: vi.fn(async () => { calls.push('pages') }),
    deleteWorkerDomain: vi.fn(async () => { calls.push('domain') }),
    deleteScript: vi.fn(async () => { calls.push('worker') }),
    deleteD1Database: vi.fn(async () => { calls.push('d1') }),
  }
  return { client: client as unknown as CloudflareClient, calls, workerName, d1Uuid }
}

const base = { accountId: 'acct', confirm: '', dryRun: false }

describe('planEdgePrune', () => {
  it('按 Worker 解析 D1/域名/Pages，并生成可预演动作', async () => {
    const { client } = fakeClient({ pages: true, domain: 'relay.example.com' })
    const plan = await planEdgePrune(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      deleteD1: true,
      deletePages: true,
    })
    expect(plan.workerName).toBe('mobihop-old-relay')
    expect(plan.domain).toBe('relay.example.com')
    expect(plan.d1Name).toBe('mobihop-old-relay-monitor')
    expect(plan.pagesExists).toBe(true)
    expect(plan.actions).toEqual(expect.arrayContaining([
      '删除 Pages 项目 mobihop-old-relay-dashboard',
      '删除 D1 mobihop-old-relay-monitor (d1-uuid-…)',
      '删除 Worker mobihop-old-relay',
    ]))
  })

  it('D1 仍被其它 Worker 引用时只提示，不加入删除动作', async () => {
    const { client } = fakeClient({ refs: [{ worker: 'mobihop-new-relay', d1Uuid: 'd1-uuid-1234' }] })
    const plan = await planEdgePrune(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      deleteD1: true,
    })
    expect(plan.d1ReferencedBy).toEqual(['mobihop-new-relay'])
    expect(plan.actions.some((a) => a.startsWith('删除 D1'))).toBe(false)
    expect(plan.warnings.join(' ')).toContain('拒绝删除')
  })

  it('--keep-worker 保留 Worker，且把它算作 D1 引用方，拒绝删库', async () => {
    const { client } = fakeClient({ pages: true, domain: 'relay.example.com' })
    const plan = await planEdgePrune(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      deleteD1: true,
      deletePages: true,
      keepWorker: true,
    })
    expect(plan.actions).toContain('删除 Pages 项目 mobihop-old-relay-dashboard')
    expect(plan.actions.some((a) => a.startsWith('删除 Worker'))).toBe(false)
    expect(plan.actions.some((a) => a.startsWith('解绑域名'))).toBe(false)
    expect(plan.d1ReferencedBy).toContain('mobihop-old-relay')
    expect(plan.warnings.join(' ')).toContain('仍被引用')
  })

  it('非 mobihop-* Worker 拒绝清理', async () => {
    const { client } = fakeClient({ workerName: 'dymail-edge' })
    await expect(planEdgePrune(client, { ...base, workerName: 'dymail-edge' })).rejects.toThrow('非 mobihop-*')
  })
})

describe('pruneEdgeRelay', () => {
  it('dry-run 不需要 --confirm，且零删除', async () => {
    const { client, calls } = fakeClient({ pages: true })
    const plan = await pruneEdgeRelay(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      dryRun: true,
      deleteD1: true,
      deletePages: true,
    })
    expect(plan.actions.length).toBeGreaterThan(0)
    expect(calls).toEqual([])
    expect(client.deleteScript).not.toHaveBeenCalled()
  })

  it('--confirm 不匹配时拒绝删除', async () => {
    const { client, calls } = fakeClient()
    await expect(pruneEdgeRelay(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      confirm: 'mobihop-other',
    })).rejects.toThrow('确认名不匹配')
    expect(calls).toEqual([])
  })

  it('确认后按 Pages → 域名 → Worker → D1 顺序删除', async () => {
    const { client, calls } = fakeClient({ pages: true, domain: 'relay.example.com' })
    await pruneEdgeRelay(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      confirm: 'mobihop-old-relay',
      deleteD1: true,
      deletePages: true,
    })
    expect(calls).toEqual(['pages', 'domain', 'worker', 'd1'])
  })

  it('--keep-worker 执行时不动 Worker/域名，并拒绝删除其绑定库', async () => {
    const { client, calls } = fakeClient({ pages: true, domain: 'relay.example.com' })
    await pruneEdgeRelay(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      confirm: 'mobihop-old-relay',
      deleteD1: true,
      deletePages: true,
      keepWorker: true,
    })
    expect(calls).toEqual(['pages'])
    expect(client.deleteScript).not.toHaveBeenCalled()
    expect(client.deleteWorkerDomain).not.toHaveBeenCalled()
    expect(client.deleteD1Database).not.toHaveBeenCalled()
  })

  it('未显式 --delete-d1 / --delete-pages 时保留资源', async () => {
    const { client, calls } = fakeClient({ pages: true })
    await pruneEdgeRelay(client, {
      ...base,
      workerName: 'mobihop-old-relay',
      confirm: 'mobihop-old-relay',
    })
    expect(calls).toEqual(['worker'])
  })
})
