/**
 * 反代选路稳定性 —— 回归测试。
 *
 * 守护的缺陷（真机：YouTube 页面正常但评论区永远转圈）：
 * 假活重拨的候选顺序原先直接用**动态清单的原顺序**，而该清单由 CI
 * 每天重排重选 —— 于是同一域名的出口 IP 每天变一个；同一次页面加载里
 * 的健康降权还会让并发连接换到不同入口。反代的出口 IP 就是入口 IP，
 * Google / X 把出口 IP 绑进会话，出口一漂移就被判成机器人：
 * `POST /youtubei/v1/next` 恒定 403，评论区永远加载不出来。
 */
import { describe, expect, it } from 'vitest'
import { orderRelayCandidatesFor } from '../src/outbound/relay'

const entry = (ip: string, port = 443) => ({ ip, port })

const LIST = [
  entry('64.83.29.200'),
  entry('72.249.202.27'),
  entry('70.39.196.45'),
  entry('192.220.24.230'),
  entry('38.47.116.30'),
  entry('154.29.150.41'),
]

describe('反代选路稳定性', () => {
  it('同一域名与同一清单顺序无关：乱序输入得到同一个首选', () => {
    const a = orderRelayCandidatesFor(LIST, 'www.youtube.com')[0]
    const shuffled = [LIST[4]!, LIST[0]!, LIST[5]!, LIST[2]!, LIST[1]!, LIST[3]!]
    const b = orderRelayCandidatesFor(shuffled, 'www.youtube.com')[0]
    expect(a).toEqual(b)
  })

  it('大小写不影响选路', () => {
    expect(orderRelayCandidatesFor(LIST, 'WWW.YouTube.com')[0]).toEqual(
      orderRelayCandidatesFor(LIST, 'www.youtube.com')[0]
    )
  })

  it('不同域名分摊到不同入口（不是所有域名都挤同一个出口）', () => {
    const picks = new Set(
      [
        'www.youtube.com',
        'www.google.com',
        'github.com',
        'api.x.com',
        'x.com',
        'example.com',
      ].map((h) => orderRelayCandidatesFor(LIST, h)[0]!.ip)
    )
    expect(picks.size).toBeGreaterThan(1)
  })

  it('清单增删一条只影响本来就选中它的域名（环而非取模）', () => {
    const hosts = Array.from({ length: 200 }, (_, i) => `h${i}.example.com`)
    const before = new Map(hosts.map((h) => [h, orderRelayCandidatesFor(LIST, h)[0]!.ip]))
    const removed = LIST[2]!
    const after = hosts.map((h) => ({
      host: h,
      ip: orderRelayCandidatesFor(
        LIST.filter((e) => e.ip !== removed.ip),
        h
      )[0]!.ip,
    }))
    const moved = after.filter((x) => before.get(x.host) !== x.ip)
    // 只有「原本选中被删入口」的域名会换，其余必须一动不动
    expect(moved.every((x) => before.get(x.host) === removed.ip)).toBe(true)
    // 反过来：原本选中它的域名必须全部换（不会还留在已删除的入口上）
    const owned = hosts.filter((h) => before.get(h) === removed.ip)
    expect(owned.length).toBeGreaterThan(0)
    expect(moved.length).toBe(owned.length)
    // 绝大多数域名不受影响（环的核心性质：删一条只影响它的「扇区」）
    expect(moved.length).toBeLessThan(hosts.length)
  })

  it('记忆的入口排第一（该域名上次真正成功过的那条）', () => {
    const remembered = { ip: '192.220.24.230', port: 443 }
    const ordered = orderRelayCandidatesFor(LIST, 'www.youtube.com', remembered)
    expect(ordered[0]).toEqual(remembered)
    expect(ordered).toHaveLength(LIST.length)
    expect(new Set(ordered.map((e) => e.ip)).size).toBe(LIST.length)
  })

  it('记忆的入口已不在候选里时退回环序，不抛错', () => {
    const ordered = orderRelayCandidatesFor(LIST, 'www.youtube.com', entry('1.2.3.4'))
    expect(ordered[0]).toEqual(orderRelayCandidatesFor(LIST, 'www.youtube.com')[0])
  })

  it('空清单与单条清单是安全的', () => {
    expect(orderRelayCandidatesFor([], 'www.youtube.com')).toEqual([])
    expect(orderRelayCandidatesFor([entry('1.1.1.1')], 'www.youtube.com')).toEqual([
      entry('1.1.1.1'),
    ])
  })

  it('只读输入，不改调用方数组顺序', () => {
    const snapshot = LIST.map((e) => e.ip)
    orderRelayCandidatesFor(LIST, 'www.youtube.com')
    expect(LIST.map((e) => e.ip)).toEqual(snapshot)
  })
})