/**
 * 数据源运营商标签与「按运营商偏好取样」。
 *
 * 路由按运营商分：池里同时有电信 / 联通 / 移动的源时，
 * 给了 --isp 就应该先取同运营商 + 通用的条目，而不是混着取。
 */
import { describe, expect, it } from 'vitest'
import { builtinSourceIsp, ispFromFlag, sourceIsp } from '../src/sources/isp'
import { sampleFromPool } from '../src/sources/sample'
import type { ExternalCandidate, ExternalPool } from '../src/sources/pool'

const NOW = 1794000000000

function candidate(ip: string, sources: string[]): ExternalCandidate {
  return {
    key: `${ip}:443`,
    ip,
    port: 443,
    ipVersion: 4,
    candidateType: 'entry_ip',
    sources,
    firstSeen: NOW,
    lastSeen: NOW,
    lightCheck: null,
    fullTest: null,
    status: 'pending',
    failCount: 0,
    successCount: 0,
  }
}

function poolOf(candidates: ExternalCandidate[]): ExternalPool {
  return { schema: 1, updatedAt: NOW, candidates }
}

describe('数据源运营商标签', () => {
  it('内置清单里按运营商分的源有标签', () => {
    expect(builtinSourceIsp('bestcf-mjz-cu')).toBe('cu')
    expect(builtinSourceIsp('bestcf-mjz-ct')).toBe('ct')
    expect(builtinSourceIsp('bestcf-ss-cmcc')).toBe('cm')
    expect(builtinSourceIsp('bestcf-lz-cu')).toBe('cu')
    expect(builtinSourceIsp('bestcf-api-cmcc')).toBe('all')
  })

  it('通用源与未知 id 都是中性', () => {
    expect(builtinSourceIsp('bestcf-domain-all')).toBe('all')
    expect(builtinSourceIsp('bestcf-api-all')).toBe('all')
    expect(builtinSourceIsp('no-such-source')).toBe('all')
  })

  it('自建来源只认独立词元，人名里的 cm 不误判', () => {
    expect(sourceIsp('my-ct-ips')).toBe('ct')
    expect(sourceIsp('unicom-pool')).toBe('cu')
    expect(sourceIsp('cf-cmcc-list')).toBe('cm')
    expect(sourceIsp('bestcf-cmliu')).toBe('all')
    expect(sourceIsp('misc-list')).toBe('all')
  })

  it('--isp 只认 ct / cu / cm，其它一律不偏好', () => {
    expect(ispFromFlag('CU')).toBe('cu')
    expect(ispFromFlag('other')).toBe('all')
    expect(ispFromFlag(undefined)).toBe('all')
  })
})

describe('按运营商偏好取样', () => {
  // 两个 /24：A 桶是联通源，B 桶是移动源
  const pool = poolOf([
    candidate('104.16.0.1', ['bestcf-mjz-cu']),
    candidate('104.16.0.2', ['bestcf-mjz-cu']),
    candidate('104.16.0.3', ['bestcf-mjz-cu']),
    candidate('104.16.0.4', ['bestcf-mjz-cu']),
    candidate('104.17.0.1', ['bestcf-ss-cmcc']),
    candidate('104.17.0.2', ['bestcf-ss-cmcc']),
    candidate('104.17.0.3', ['bestcf-ss-cmcc']),
    candidate('104.17.0.4', ['bestcf-ss-cmcc']),
  ])

  it('联通线路先取联通源的候选', () => {
    const sample = sampleFromPool(pool, { limit: 4, isp: 'cu' })
    expect(sample.candidates.sort()).toEqual(['104.16.0.1', '104.16.0.2', '104.16.0.3', '104.16.0.4'])
    expect(sample.note).toContain('运营商偏好 cu')
  })

  it('移动线路先取移动源的候选', () => {
    const sample = sampleFromPool(pool, { limit: 2, isp: 'cm' })
    expect(sample.candidates.sort()).toEqual(['104.17.0.1', '104.17.0.2'])
  })

  it('偏好候选不够时用其它运营商的源补足', () => {
    const mixed = poolOf([
      candidate('104.16.0.1', ['bestcf-mjz-cu']),
      candidate('104.16.0.2', ['bestcf-mjz-cu']),
      candidate('104.17.0.1', ['bestcf-ss-cmcc']),
      candidate('104.17.0.2', ['bestcf-ss-cmcc']),
    ])
    const sample = sampleFromPool(mixed, { limit: 4, isp: 'cu' })
    expect(sample.candidates).toHaveLength(4)
    expect(sample.candidates.slice(0, 2).sort()).toEqual(['104.16.0.1', '104.16.0.2'])
  })

  it('不传 isp 时与历史行为一致（不出现偏好说明）', () => {
    const sample = sampleFromPool(pool, { limit: 4 })
    expect(sample.note).not.toContain('运营商偏好')
    expect(sample.candidates).toHaveLength(4)
  })
})
