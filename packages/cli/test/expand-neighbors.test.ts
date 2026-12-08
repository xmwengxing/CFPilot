/**
 * 邻域扩样：从结果所在 /24 反向取邻居。
 *
 * 重点不是「随机」而是三条边界：不重测已测地址、不取网络 / 广播地址、
 * 预算与每段条数必须被尊重。
 */
import { describe, expect, it } from 'vitest'
import { neighborCandidates } from '../src/scan/expand'

function networkOf(ip: string): string {
  return ip.split('.').slice(0, 3).join('.')
}

describe('邻域扩样', () => {
  it('只在种子所在 /24 内扩，且不超过预算', () => {
    const seeds = [
      { ip: '104.16.0.1', speed: 20 },
      { ip: '104.17.0.1', speed: 10 },
    ]
    const out = neighborCandidates(seeds, new Set(), { budget: 5, perNetwork: 4, seed: 7 })
    expect(out).toHaveLength(5)
    for (const ip of out) {
      expect(['104.16.0', '104.17.0']).toContain(networkOf(ip))
    }
  })

  it('排除已测地址与种子本身，且不取 .0 / .255', () => {
    const seeds = [{ ip: '104.16.0.1' }]
    const tested = new Set(['104.16.0.2', '104.16.0.3'])
    const out = neighborCandidates(seeds, tested, { budget: 60, perNetwork: 60, seed: 3 })
    expect(out.length).toBeGreaterThan(0)
    expect(out).not.toContain('104.16.0.1')
    expect(out).not.toContain('104.16.0.2')
    expect(new Set(out).size).toBe(out.length)
    for (const ip of out) {
      const host = Number(ip.split('.')[3])
      expect(host).toBeGreaterThanOrEqual(1)
      expect(host).toBeLessThanOrEqual(254)
    }
  })

  it('同一种子结果可复现，不同种子换一批邻居', () => {
    const seeds = [{ ip: '104.16.0.1' }, { ip: '104.16.0.2' }]
    const a = neighborCandidates(seeds, new Set(), { budget: 10, seed: 42 })
    const b = neighborCandidates(seeds, new Set(), { budget: 10, seed: 42 })
    const c = neighborCandidates(seeds, new Set(), { budget: 10, seed: 43 })
    expect(a).toEqual(b)
    expect(c).not.toEqual(a)
  })

  it('每段条数受限：预算比「段数 × 每段」大时也只取段内这么多', () => {
    const seeds = [{ ip: '104.16.0.1' }, { ip: '104.17.0.1' }, { ip: '104.18.0.1' }]
    const out = neighborCandidates(seeds, new Set(), { budget: 20, perNetwork: 4, seed: 9 })
    expect(out).toHaveLength(12)
    const counts = new Map<string, number>()
    for (const ip of out) {
      const net = networkOf(ip)
      counts.set(net, (counts.get(net) ?? 0) + 1)
    }
    expect([...counts.values()].every((n) => n === 4)).toBe(true)
  })

  it('同一段里多条种子只扩一次', () => {
    const seeds = [{ ip: '104.16.0.1' }, { ip: '104.16.0.2' }, { ip: '104.16.0.3' }]
    const out = neighborCandidates(seeds, new Set(), { budget: 12, perNetwork: 8, seed: 1 })
    expect(out).toHaveLength(8)
  })

  it('IPv6 种子与 0 预算都不产生候选', () => {
    expect(neighborCandidates([{ ip: '2606:4700:3035::1' }], new Set(), { budget: 8 })).toEqual([])
    expect(neighborCandidates([{ ip: '104.16.0.1' }], new Set(), { budget: 0 })).toEqual([])
  })
})
