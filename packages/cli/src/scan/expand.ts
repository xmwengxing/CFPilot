/**
 * 邻域扩样：从本轮测出的快 IP 反向扩到同 /24 的邻居。
 *
 * ## 为什么值得扩
 *
 * Cloudflare 的路由按**前缀**聚合：同一个 /24 里的地址基本走同一条
 * 国际出口、落到同一个机房。实测里经常出现「一个 /24 只测到 1 条快 IP、
 * 旁边 200 多个地址没测过」的情况 —— 候选是几千分之一抽出来的，
 * 命中快 IP 本身说明这一段路由是好的，邻居里大概率还有同样快的。
 *
 * 反向也成立：抽到劣质 /24 时邻居也是慢的，所以扩样只花在已经出现
 * 快样本的 /24 上，不扩大盲采样的分母。
 *
 * ## 边界
 *
 * - 只扩 IPv4：IPv6 一条 /48 有 2^80 个地址，随机取邻居没有意义。
 * - 排除网络地址 / 广播地址（.0 / .255），只取 1~254。
 * - 已经测过的 IP（本轮候选 + 结果）不重复测。
 * - 每个 /24 取固定条数、总条数有预算，避免把测速时间全吃光。
 */

export interface NeighborSeed {
  ip: string
  speed?: number
  tlsMs?: number
}

export interface NeighborOptions {
  /** 总共最多生成多少个候选（0 = 不扩） */
  budget: number
  /** 每个 /24 取几个，默认 8 */
  perNetwork?: number
  /** 随机种子；同样输入 + 同样种子 → 同样结果（测试与复现用） */
  seed?: number
}

/** mulberry32：小而确定的 PRNG，不引入依赖。 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function isIPv4(ip: string): boolean {
  const parts = ip.split('.')
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

/**
 * 从快样本扩出同 /24 的邻居候选。
 *
 * 种子按速度降序（没有速度时按握手耗时升序）处理；同一个 /24 只用最快的那条
 * 做种子，避免几条结果挤在同一段里重复扩。
 */
export function neighborCandidates(
  seeds: readonly NeighborSeed[],
  tested: ReadonlySet<string> | readonly string[],
  options: NeighborOptions
): string[] {
  const budget = Math.max(0, Math.floor(options.budget))
  if (budget === 0) return []
  const perNetwork = Math.max(1, Math.floor(options.perNetwork ?? 8))
  const rand = mulberry32(options.seed ?? 1)
  const testedSet = tested instanceof Set ? tested : new Set(tested)

  const ordered = seeds
    .filter((s) => isIPv4(s.ip))
    .slice()
    .sort((a, b) => (b.speed ?? 0) - (a.speed ?? 0) || (a.tlsMs ?? 0) - (b.tlsMs ?? 0))
  const seedsInNetwork = new Map<string, string[]>()
  for (const seed of ordered) {
    const net = seed.ip.split('.').slice(0, 3).join('.')
    const list = seedsInNetwork.get(net)
    if (list) list.push(seed.ip)
    else seedsInNetwork.set(net, [seed.ip])
  }

  const out: string[] = []
  const usedNetworks = new Set<string>()
  for (const seed of ordered) {
    if (out.length >= budget) break
    const parts = seed.ip.split('.')
    const net = parts.slice(0, 3).join('.')
    if (usedNetworks.has(net)) continue
    usedNetworks.add(net)
    // 网络里已有的种子 + 本轮测过的地址都不能再取
    const exclude = new Set<string>([...(seedsInNetwork.get(net) ?? []), ...testedSet])
    let taken = 0
    // 上界只防「这段几乎全被排除」时死循环，正常一两轮就够
    for (let tries = 0; taken < perNetwork && out.length < budget && tries < 2048; tries++) {
      const host = 1 + Math.floor(rand() * 254)
      const ip = `${net}.${host}`
      if (exclude.has(ip)) continue
      exclude.add(ip)
      out.push(ip)
      taken++
    }
  }
  return out
}
