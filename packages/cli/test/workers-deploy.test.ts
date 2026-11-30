/**
 * Workers 数据面部署原语的单元测试。
 *
 * 只测**纯逻辑**与权限判定：真正上传要打真实 API，放在真机验证里做，
 * 否则单测会变成「网络抖动即失败」的噪声源。
 *
 * 2026-11 起工具**托管**自定义域名：真实绑定 + 多轮确认。
 * 绑定/轮询本身的网络行为由 domain.ts 的单测覆盖；这里测纯逻辑与冲突判定。
 */
import { describe, expect, it } from 'vitest'
import { CloudflareError, type CloudflareClient } from '../src/deploy/cf-api'
import { detachAllPagesDomains } from '../src/deploy/pages-deploy'
import {
  describeWorkersPermissionError,
  findNodeHostClash,
  isPermissionError,
  preflightWorkersDataPlane,
  workersDevHost,
  WORKERS_COMPAT_DATE,
} from '../src/deploy/workers-deploy'

describe('workersDevHost', () => {
  it('有子域时拼成 <name>.<sub>.workers.dev', () => {
    expect(workersDevHost('abc123', 'wxgo8609')).toBe('abc123.wxgo8609.workers.dev')
  })

  it('没注册子域时退回 <name>.workers.dev（调用方会告警）', () => {
    expect(workersDevHost('abc123', '')).toBe('abc123.workers.dev')
    expect(workersDevHost('abc123', '   ')).toBe('abc123.workers.dev')
  })
})

describe('findNodeHostClash', () => {
  it('节点域名是控制面自定义域名 → 阻断', async () => {
    const client = {
      listPagesDomainRecords: async () => [{ name: 'cp.example.com', status: 'active' }],
      getPagesProject: async () => ({ domains: [] }),
      listWorkerDomains: async () => [],
    } as unknown as CloudflareClient
    const reason = await findNodeHostClash(client, 'acct', 'control', 'data', 'cp.example.com')
    expect(reason).toContain('控制面')
  })

  it('域名已绑在别的 Worker → 阻断', async () => {
    const client = {
      listPagesDomainRecords: async () => [],
      getPagesProject: async () => ({ domains: [] }),
      listWorkerDomains: async () => [
        { id: 'd1', hostname: 'w.example.com', service: 'other', zone_id: 'z' },
      ],
    } as unknown as CloudflareClient
    const reason = await findNodeHostClash(client, 'acct', 'control', 'data', 'w.example.com')
    expect(reason).toContain('另一个 Worker')
  })

  it('绑在目标 Worker 自己身上 → 不阻断（交给幂等绑定复用）', async () => {
    const client = {
      listPagesDomainRecords: async () => [],
      getPagesProject: async () => ({ domains: [] }),
      listWorkerDomains: async () => [
        { id: 'd1', hostname: 'w.example.com', service: 'data', zone_id: 'z' },
      ],
    } as unknown as CloudflareClient
    expect(await findNodeHostClash(client, 'acct', 'control', 'data', 'w.example.com')).toBe('')
  })
})

describe('权限错误识别', () => {
  it('401 / 403 判为权限问题', () => {
    expect(isPermissionError(new CloudflareError('Authentication error', 403))).toBe(true)
    expect(isPermissionError(new CloudflareError('Unauthorized', 401))).toBe(true)
  })

  it('5xx 与普通异常不判为权限问题（否则会让人白改 Token）', () => {
    expect(isPermissionError(new CloudflareError('boom', 500))).toBe(false)
    expect(isPermissionError(new Error('dial timeout'))).toBe(false)
  })

  it('权限错误必须给出「去哪勾什么」', () => {
    const message = describeWorkersPermissionError(
      new CloudflareError('Authentication error', 403),
      'scripts'
    )
    expect(message).toBeTruthy()
    expect(message).toContain('Workers Scripts')
    expect(message).toContain('Edit')
  })

  it('非权限错误返回 null（交给调用方按普通失败处理）', () => {
    expect(describeWorkersPermissionError(new CloudflareError('boom', 500), 'scripts')).toBeNull()
  })
})

describe('preflightWorkersDataPlane', () => {
  it('缺 Workers 脚本权限 → 在创建任何资源之前中止', async () => {
    const client = {
      listScripts: async () => {
        throw new CloudflareError('Authentication error', 403)
      },
      listWorkerDomains: async () => [],
      getWorkersSubdomain: async () => 'wxgo8609',
    } as unknown as CloudflareClient

    await expect(preflightWorkersDataPlane(client, 'acct', () => {}, [])).rejects.toThrow(
      /Workers Scripts/
    )
  })

  it('没有 workers.dev 子域 → 只告警（还能部署，但节点域名不可用）', async () => {
    const client = {
      listScripts: async () => [],
      listWorkerDomains: async () => [],
      getWorkersSubdomain: async () => '',
    } as unknown as CloudflareClient

    const warnings: string[] = []
    await preflightWorkersDataPlane(client, 'acct', () => {}, warnings)
    expect(warnings.join('')).toContain('workers.dev')
  })

  it('权限与子域都正常 → 不告警', async () => {
    const client = {
      listScripts: async () => [{ id: 'a' }, { id: 'b' }],
      listWorkerDomains: async () => [],
      getWorkersSubdomain: async () => 'wxgo8609',
    } as unknown as CloudflareClient

    const warnings: string[] = []
    const logs: string[] = []
    await preflightWorkersDataPlane(client, 'acct', (m) => logs.push(m), warnings)
    expect(warnings).toEqual([])
    expect(logs.join('')).toContain('wxgo8609')
  })
})

describe('WORKERS_COMPAT_DATE', () => {
  it('必须是可复现的固定日期（不能是当天）', () => {
    expect(WORKERS_COMPAT_DATE).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(WORKERS_COMPAT_DATE).not.toBe(new Date().toISOString().slice(0, 10))
  })
})

describe('detachAllPagesDomains（8000028 的修法）', () => {
  function fakePages(domains: string[], failOn?: string) {
    const removed: string[] = []
    const client = {
      listPagesDomains: async () => domains,
      removePagesDomain: async (_a: string, _p: string, name: string) => {
        if (name === failOn) throw new CloudflareError('boom', 500)
        removed.push(name)
      },
    } as unknown as CloudflareClient
    return { client, removed }
  }

  it('先解绑全部自定义域名，跳过 *.pages.dev', async () => {
    const { client, removed } = fakePages(['a.example.com', 'b.example.com'])
    const out = await detachAllPagesDomains(client, 'acct', 'proj', () => {}, [])
    expect(removed).toEqual(['a.example.com', 'b.example.com'])
    expect(out).toEqual(['a.example.com', 'b.example.com'])
  })

  it('没有自定义域名时是空操作', async () => {
    const { client, removed } = fakePages([])
    await detachAllPagesDomains(client, 'acct', 'proj', () => {}, [])
    expect(removed).toEqual([])
  })

  it('单个解绑失败不阻断其余，但要告警（否则项目删不掉且没线索）', async () => {
    const { client, removed } = fakePages(['a.example.com', 'b.example.com'], 'a.example.com')
    const warnings: string[] = []
    await detachAllPagesDomains(client, 'acct', 'proj', () => {}, warnings)
    expect(removed).toEqual(['b.example.com'])
    expect(warnings.join('')).toContain('a.example.com')
  })
})
