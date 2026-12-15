package mesh

import (
	"bytes"
	"sort"
)

// 描述符体积预算与构造期裁剪（对齐 MobiHop descriptor.rs trim_to_budget_protected）。
//
// 根因：Ed25519 签名每次重签字节随机，uint 数组编码下每个 >=128 的字节占
// 2 字节 ⇒ 同一描述符体积抖动最大 64 字节；卡在单帧上限（1400B）的描述符
// 时大时小，对端时而收到时而收不到。裁剪必须在**签名前**做（签名覆盖全部
// 字段，签完再裁验签必失败），且决策按「最坏情况签名」（全 0xFF）的体积，
// 保证裁完重签后仍装得进单帧。
//
// 裁剪优先级（先影响最小的信息）：
//  1. neighbors 的可选测量字段（rtt_min_ms/jitter_ms）——保留成员关系；
//  2. 不受保护的整条邻居声明（保护名单 = 与本机链路新鲜的邻居；砍掉成员
//     等于砍双向边确认 ⇒「反复重启才能连通」的断链）；
//  3. nat_profile.endpoints（打洞候选，最后手段）。
//
// Go 子集没有 tags/subnet_cidrs/announced_relays（恒空），对应阶段是 no-op。

// DescriptorMaxBytes 是签名前体积预算（descriptor.rs DESCRIPTOR_MAX_BYTES）。
const DescriptorMaxBytes = 1200

// TrimReport 是一次预算裁剪的账（诊断用）。
type TrimReport struct {
	Before           int
	After            int // 最坏情况签名口径
	Trimmed          bool
	StrippedOptional int
	DroppedNeighbors int
	DroppedEndpoints int
	OverBudget       bool
}

// encodedSizeWorstCase 是签名随机字节下的最坏线上体积（全 0xFF 签名编码）。
func (d *NodeDescriptor) encodedSizeWorstCase() int {
	probe := *d
	probe.raw = nil
	probe.Signature = WireSignature(bytes.Repeat([]byte{0xff}, 64))
	b, err := probe.Encode()
	if err != nil {
		return 0
	}
	return len(b)
}

// neighborRelevanceOrder 按相关性从高到低给邻居下标排序（descriptor.rs 同口径）。
func (d *NodeDescriptor) neighborRelevanceOrder() []int {
	order := make([]int, len(d.Neighbors))
	for i := range order {
		order[i] = i
	}
	rttMinOf := func(e NeighborEntry) uint32 {
		if e.RTTMinMS != nil {
			return *e.RTTMinMS
		}
		return e.RTTMS
	}
	sort.Slice(order, func(a, b int) bool {
		na, nb := d.Neighbors[order[a]], d.Neighbors[order[b]]
		if na.LossRate != nb.LossRate {
			return na.LossRate < nb.LossRate
		}
		if ra, rb := rttMinOf(na), rttMinOf(nb); ra != rb {
			return ra < rb
		}
		if na.RTTMS != nb.RTTMS {
			return na.RTTMS < nb.RTTMS
		}
		return lessNodeID(na.NodeID, nb.NodeID)
	})
	return order
}

func (d *NodeDescriptor) cloneForProbe() NodeDescriptor {
	c := *d
	c.Neighbors = append([]NeighborEntry(nil), d.Neighbors...)
	if d.NatProfile != nil {
		p := *d.NatProfile
		p.Endpoints = append([]Candidate(nil), d.NatProfile.Endpoints...)
		c.NatProfile = &p
	}
	c.raw = nil
	return c
}

// maxKeepPrefix 二分找最大的 k∈[0,n] 使 apply(k) 后的最坏体积 ≤ maxBytes。
// apply 必须单调：k 越大体积不减。
func (d *NodeDescriptor) maxKeepPrefix(n, maxBytes int, apply func(p *NodeDescriptor, k int)) int {
	lo, hi, best := 0, n, 0
	for lo <= hi {
		mid := lo + (hi-lo)/2
		probe := d.cloneForProbe()
		apply(&probe, mid)
		if probe.encodedSizeWorstCase() <= maxBytes {
			best = mid
			lo = mid + 1
		} else {
			hi = mid - 1
		}
	}
	return best
}

// trimToBudgetProtected 签名前裁剪（descriptor.rs trim_to_budget_protected）。
// protected 是与本机有新鲜链路的邻居清单：只丢其可选测量字段，不整条删除。
func (d *NodeDescriptor) trimToBudgetProtected(maxBytes int, protected []NodeID) TrimReport {
	rep := TrimReport{Before: d.encodedSizeWorstCase(), After: d.encodedSizeWorstCase()}
	if rep.Before <= maxBytes {
		return rep
	}
	rep.Trimmed = true

	protectedSet := make(map[NodeID]bool, len(protected))
	for _, id := range protected {
		protectedSet[id] = true
	}

	// 阶段 1：邻居可选测量字段（保成员、丢细化）。
	if len(d.Neighbors) > 0 {
		order := d.neighborRelevanceOrder()
		keep := d.maxKeepPrefix(len(d.Neighbors), maxBytes, func(p *NodeDescriptor, k int) {
			for rank, idx := range order {
				if rank >= k {
					p.Neighbors[idx].RTTMinMS = nil
					p.Neighbors[idx].JitterMS = nil
				}
			}
		})
		for rank, idx := range order {
			if rank < keep {
				continue
			}
			if d.Neighbors[idx].RTTMinMS != nil || d.Neighbors[idx].JitterMS != nil {
				d.Neighbors[idx].RTTMinMS = nil
				d.Neighbors[idx].JitterMS = nil
				rep.StrippedOptional++
			}
		}
	}
	if d.encodedSizeWorstCase() <= maxBytes {
		rep.After = d.encodedSizeWorstCase()
		return rep
	}

	// 阶段 2：删除不受保护的邻居（最不相关者优先）。
	if len(d.Neighbors) > 0 {
		order := d.neighborRelevanceOrder()
		var deletable []NodeID
		for i := len(order) - 1; i >= 0; i-- {
			id := d.Neighbors[order[i]].NodeID
			if !protectedSet[id] {
				deletable = append(deletable, id)
			}
		}
		if len(deletable) > 0 {
			// 二分最小删除数（体积随删除数单调不增）。
			lo, hi, best := 0, len(deletable), len(deletable)
			for lo <= hi {
				mid := lo + (hi-lo)/2
				probe := d.cloneForProbe()
				drop := make(map[NodeID]bool, mid)
				for _, id := range deletable[:mid] {
					drop[id] = true
				}
				kept := probe.Neighbors[:0]
				for _, e := range probe.Neighbors {
					if !drop[e.NodeID] {
						kept = append(kept, e)
					}
				}
				probe.Neighbors = kept
				if probe.encodedSizeWorstCase() <= maxBytes {
					best = mid
					if mid == 0 {
						break
					}
					hi = mid - 1
				} else {
					lo = mid + 1
				}
			}
			if best > 0 {
				drop := make(map[NodeID]bool, best)
				for _, id := range deletable[:best] {
					drop[id] = true
				}
				kept := d.Neighbors[:0]
				for _, e := range d.Neighbors {
					if !drop[e.NodeID] {
						kept = append(kept, e)
					}
				}
				d.Neighbors = kept
				rep.DroppedNeighbors = best
			}
		}
	}
	if d.encodedSizeWorstCase() <= maxBytes {
		rep.After = d.encodedSizeWorstCase()
		return rep
	}

	// 阶段 3：nat_profile.endpoints 截断（最后手段：它直接关系打洞目标）。
	if d.NatProfile != nil && len(d.NatProfile.Endpoints) > 0 {
		n := len(d.NatProfile.Endpoints)
		keep := d.maxKeepPrefix(n, maxBytes, func(p *NodeDescriptor, k int) {
			if p.NatProfile != nil {
				p.NatProfile.Endpoints = p.NatProfile.Endpoints[:k]
			}
		})
		if keep < n {
			rep.DroppedEndpoints = n - keep
			d.NatProfile.Endpoints = d.NatProfile.Endpoints[:keep]
		}
	}

	rep.After = d.encodedSizeWorstCase()
	rep.OverBudget = rep.After > maxBytes
	return rep
}
