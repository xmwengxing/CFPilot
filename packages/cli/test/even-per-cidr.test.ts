import { describe, expect, it } from 'vitest'
import { expandCidrs } from '../src/scan/ip-ranges'

describe('按机房国家筛选时的等额采样', () => {
  it('每个 CIDR 拿到相同预算，权重 0 的段也参与', () => {
    const list = expandCidrs(['104.16.0.0/13', '103.21.244.0/22', '103.22.200.0/22'], {
      sample: 300,
      seed: 9,
      evenPerCidr: true,
    })
    expect(list.filter((ip) => ip.startsWith('104.')).length).toBe(100)
    expect(list.filter((ip) => ip.startsWith('103.21.')).length).toBe(100)
    expect(list.filter((ip) => ip.startsWith('103.22.')).length).toBe(100)
  })

  it('不启用时仍按权重排除 0 权重段', () => {
    const list = expandCidrs(['104.16.0.0/13', '103.22.200.0/22'], { sample: 200, seed: 9 })
    expect(list.some((ip) => ip.startsWith('103.22.'))).toBe(false)
  })
})