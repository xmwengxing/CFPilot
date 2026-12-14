/**
 * `scan residential` 纯逻辑测试（解析 / 回填格式化 / ASN 判定）。
 *
 * 网络探测（SOCKS5/HTTP 握手）需要真代理，本地用 mock server 另验；
 * 这里只锁定不依赖网络的口径：认得哪些行、回填写成什么协议、
 * 哪种 ASN 类型算住宅。判定口径必须与 Go 版 residential.go 一致。
 */
import { describe, expect, it } from 'vitest'
import {
  formatBackfillLine,
  isResidentialAsn,
  parseAsnResponse,
  parseResidentialEntry,
} from '../src/scan/residential'

describe('parseResidentialEntry', () => {
  it('带账号密码的 SOCKS5', () => {
    const e = parseResidentialEntry('socks5://user:pass@us.example.com:1080')
    expect(e).toMatchObject({ host: 'us.example.com', port: 1080, username: 'user', password: 'pass', declared: 'socks5' })
  })

  it('HTTP 与裸 host:port', () => {
    expect(parseResidentialEntry('http://1.2.3.4:8080')?.declared).toBe('http')
    const bare = parseResidentialEntry('1.2.3.4:1080')
    expect(bare).toMatchObject({ host: '1.2.3.4', port: 1080, declared: null })
  })

  it('[IPv6]:port', () => {
    const e = parseResidentialEntry('socks5://[2001:db8::1]:1080')
    expect(e).toMatchObject({ host: '2001:db8::1', port: 1080 })
  })

  it('注释、空行、非法端口、未知协议、无端口都拒绝', () => {
    expect(parseResidentialEntry('# comment')).toBeNull()
    expect(parseResidentialEntry('')).toBeNull()
    expect(parseResidentialEntry('1.2.3.4:99999')).toBeNull()
    expect(parseResidentialEntry('https://1.2.3.4:443')).toBeNull()
    expect(parseResidentialEntry('proxy.example.com')).toBeNull()
  })
})

describe('formatBackfillLine', () => {
  it('按实际通的协议写回，凭据转义', () => {
    const e = parseResidentialEntry('user:p@ss@1.2.3.4:1080')!
    expect(formatBackfillLine(e, 'socks5')).toContain('socks5://')
    expect(formatBackfillLine(e, 'http')).toContain('http://')
    expect(formatBackfillLine(e, 'socks5')).toContain('1.2.3.4:1080')
  })

  it('IPv6 主机加方括号', () => {
    const e = parseResidentialEntry('[2001:db8::1]:1080')!
    expect(formatBackfillLine(e, 'socks5')).toBe('socks5://[2001:db8::1]:1080')
  })
})

describe('ASN 判定', () => {
  it('parseAsnResponse 只看 company.type', () => {
    expect(parseAsnResponse({ company: { type: 'ISP', name: 'X' }, location: { country_code: 'US' } })).toEqual({
      type: 'isp',
      org: 'X',
      country: 'US',
    })
    expect(parseAsnResponse(null).type).toBe('unknown')
    expect(parseAsnResponse({}).type).toBe('unknown')
  })

  it('只有 isp 算住宅，hosting/unknown 都不算', () => {
    expect(isResidentialAsn({ type: 'isp', org: '', country: '' })).toBe(true)
    expect(isResidentialAsn({ type: 'hosting', org: '', country: '' })).toBe(false)
    expect(isResidentialAsn({ type: 'unknown', org: '', country: '' })).toBe(false)
  })
})
