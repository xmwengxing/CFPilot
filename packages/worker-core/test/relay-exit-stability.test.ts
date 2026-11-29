/**
 * 反代出口稳定性 —— 回归测试。
 *
 * 守护 真机定位的缺陷：同一页面里的多条连接换了反代出口 IP，
 * Google 把 /youtubei/v1/next 判成会话不一致 → 403「automated queries」
 * → 评论区永远转圈。真机表现：偶发一次成功，刷新后必定失败。
 *
 * 两个成因各自锁定：
 * 1. 静默（首字节慢于确认窗口）被当成「入口坏了」→ 立刻冷却 → 健康排序
 *    把该入口压到末尾 → 下一条连接换出口。静默只能记一次普通失败。
 * 2. 健康排序作用在**整张候选表**上，会把首选（环头 / 成功记忆）也压下去。
 *    首选必须钉在最前，排序只排尾巴。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import {
  clearEndpointHealth,
  clearRelaySuccessMemory,
  confirmRelaySuccess,
  endpointKey,
  isEndpointCooled,
  penalizeRelayEndpoint,
  relaySuccessFor,
  sortByEndpointHealth,
} from '../src/outbound/endpoint-health'
import { orderRelayCandidatesFor } from '../src/outbound/relay'

const HOST = 'www.youtube.com'
const now = (): number => Date.now()

/** 与 `websocket-self.ts` 的候选组装保持一致（首选钉最前，其余按健康排序） */
function composeOrder(
  candidates: Array<{ ip: string; port: number }>,
  hostname: string,
) {
  const ordered = orderRelayCandidatesFor(candidates, hostname, relaySuccessFor(hostname))
  const pinned = ordered.length > 0 ? ordered[0] : undefined
  return [
    ...(pinned ? [pinned] : []),
    ...sortByEndpointHealth(
      pinned ? ordered.slice(1) : ordered,
      (e) => endpointKey('relay', e.ip, e.port),
      now(),
    ),
  ]
}

const pool = [
  { ip: '172.98.207.58', port: 443 },
  { ip: '66.253.43.133', port: 443 },
  { ip: '70.39.196.45', port: 443 },
]

beforeEach(() => {
  clearEndpointHealth()
  clearRelaySuccessMemory()
})

describe('静默不等于入口坏', () => {
  it('单次静默只记一次普通失败，不进冷却', () => {
    penalizeRelayEndpoint(HOST, '172.98.207.58:443', false)
    expect(isEndpointCooled(endpointKey('relay', '172.98.207.58', 443), now())).toBe(false)
  })

  it('连续两次静默才进冷却（阈值 2）', () => {
    penalizeRelayEndpoint(HOST, '172.98.207.58:443', false)
    penalizeRelayEndpoint(HOST, '172.98.207.58:443', false)
    expect(isEndpointCooled(endpointKey('relay', '172.98.207.58', 443), now())).toBe(true)
  })

  it('一次「立即冷却」等价于记两次失败（TLS 告警 / 拨号失败 / 零下行 EOF）', () => {
    penalizeRelayEndpoint(HOST, '66.253.43.133:443', true)
    expect(isEndpointCooled(endpointKey('relay', '66.253.43.133', 443), now())).toBe(true)
  })
})

describe('首选入口固定在最前', () => {
  it('成功记忆的入口排第一', () => {
    confirmRelaySuccess(HOST, '66.253.43.133:443')
    expect(composeOrder(pool, HOST)[0]).toEqual({ ip: '66.253.43.133', port: 443 })
  })

  it('首选在冷却中也不被压到末尾（否则就是「一次抖动换一次出口 IP」）', () => {
    confirmRelaySuccess(HOST, '66.253.43.133:443')
    penalizeRelayEndpoint(HOST, '66.253.43.133:443', true)
    const order = composeOrder(pool, HOST)
    // 首选仍钉在最前
    expect(order[0]).toEqual({ ip: '66.253.43.133', port: 443 })
    expect(order).toHaveLength(pool.length)
  })

  it('同样的候选集与域名 → 顺序确定（不随调用变化）', () => {
    const a = composeOrder(pool, HOST).map((e) => e.ip)
    const b = composeOrder(pool, HOST).map((e) => e.ip)
    expect(a).toEqual(b)
  })
})
