import { describe, it, expect } from 'vitest'
import { extractBuildVersion } from '../src/deploy/kernel-remote'

// 内核构建指纹的解析口径。
//
// 指纹格式一变，凡是从产物里读它的地方都要跟着变。曾经只改了产出方，
// 发布侧仍用旧格式，把 build 读成空串，内核发布直接失败。
describe('extractBuildVersion', () => {
  it('认当前格式 src<内容哈希>', () => {
    expect(extractBuildVersion(`var BUILD_VERSION = "src3002d279";`)).toBe('src3002d279')
  })

  it('认旧格式 <git短hash>-<内容哈希>', () => {
    expect(extractBuildVersion(`const BUILD_VERSION = "a946dfa-1f2e3d4c";`)).toBe('a946dfa-1f2e3d4c')
    expect(extractBuildVersion(`const BUILD_VERSION = "a946dfa-202610251200";`)).toBe(
      'a946dfa-202610251200'
    )
  })

  it('认最早的纯数字时间戳', () => {
    expect(extractBuildVersion(`var v = "202610251200"`)).toBe('202610251200')
  })

  it('当前格式优先于旧格式', () => {
    const src = `var a = "src3002d279"; var b = "a946dfa-1f2e3d4c";`
    expect(extractBuildVersion(src)).toBe('src3002d279')
  })

  it('读不到返回空串，绝不返回 unknown', () => {
    expect(extractBuildVersion('console.log("hello")')).toBe('')
    expect(extractBuildVersion(`const BUILD_VERSION = "unknown";`)).toBe('')
  })
})
