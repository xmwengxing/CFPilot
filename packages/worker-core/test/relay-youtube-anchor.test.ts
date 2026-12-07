/**
 * YouTube 评论区出口锚点 —— 回归测试。
 *
 * 页面与评论请求必须从同一个反代出口发出；否则 Google 会把评论请求
 * 判成自动查询并返回 403，表现为页面能打开、评论区一直转圈。
 */
import { describe, expect, it } from 'vitest'
import {
  BUILTIN_RELAY_DOMAINS,
  YOUTUBE_RELAY_DOMAINS,
  isYouTubeHost,
  preferredRelayEndpointsFor,
} from '../src/outbound/relay'

describe('YouTube 出口锚点', () => {
  it('只把页面 / 评论入口识别为 YouTube 宿主', () => {
    expect(isYouTubeHost('www.youtube.com')).toBe(true)
    expect(isYouTubeHost('YOUTUBE.COM')).toBe(true)
    expect(isYouTubeHost('m.youtube.com')).toBe(true)
    expect(isYouTubeHost('upload.youtube.com')).toBe(false)
    expect(isYouTubeHost('studio.youtube.com')).toBe(false)
    expect(isYouTubeHost('www.youtube-nocookie.com')).toBe(false)
    expect(isYouTubeHost('rr1.googlevideo.com')).toBe(false)
  })

  it('锚点至少有一条进入内置表，清单缺失时仍有兜底', () => {
    expect(BUILTIN_RELAY_DOMAINS).toContain('47.251.95.178')
  })

  it('YouTube 主机返回全部静态锚点，非 YouTube 主机不返回', () => {
    const picked = preferredRelayEndpointsFor('www.youtube.com')
    expect(picked.map((x) => x.ip)).toEqual([...YOUTUBE_RELAY_DOMAINS])
    expect(picked.every((x) => x.port === 443)).toBe(true)
    expect(preferredRelayEndpointsFor('www.google.com')).toEqual([])
  })

  it('锚点顺序由常量决定', () => {
    expect(preferredRelayEndpointsFor('m.youtube.com').map((x) => x.ip)).toEqual([
      ...YOUTUBE_RELAY_DOMAINS,
    ])
  })
})
