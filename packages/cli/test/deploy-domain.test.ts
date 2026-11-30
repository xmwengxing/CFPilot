import { describe, expect, it } from 'vitest'

import { DataHostError, matchZoneForHostname, normalizeDataHost } from '../src/deploy/domain'
import type { CloudflareZone } from '../src/deploy/cf-api'

function zone(name: string, id = name): CloudflareZone {
  return { id, name, status: 'active' }
}

describe('normalizeDataHost', () => {
  it('去空白、转小写并移除末尾根点', () => {
    expect(normalizeDataHost('  W1.Example.COM.  ')).toBe('w1.example.com')
    expect(normalizeDataHost(undefined)).toBe('')
  })

  it('拒绝 scheme / 端口 / 路径 / 通配符 / IPv4', () => {
    const bad = [
      'https://w1.example.com',
      'w1.example.com:443',
      'w1.example.com/a',
      '*.example.com',
      '1.2.3.4',
      '-bad.example.com',
      'bad_.example.com',
    ]
    for (const value of bad) {
      expect(() => normalizeDataHost(value), value).toThrow(DataHostError)
    }
  })
})

describe('matchZoneForHostname', () => {
  it('按标签边界取最长后缀，不误匹配 badexample.com', () => {
    const zones = [zone('example.com'), zone('sub.example.com'), zone('badexample.com')]
    expect(matchZoneForHostname(zones, 'a.sub.example.com')?.name).toBe('sub.example.com')
    expect(matchZoneForHostname(zones, 'badexample.com')?.name).toBe('badexample.com')
    expect(matchZoneForHostname(zones, 'x.badexample.com')?.name).toBe('badexample.com')
    expect(matchZoneForHostname(zones, 'other.com')).toBeNull()
  })
})
