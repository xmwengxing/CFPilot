package mesh

import (
	"fmt"
	"sort"
	"time"
)

// Gossip 描述符跨帧分片与重组（对齐 MobiHop mobihop-routing/src/fragment.rs）。
//
// 背景：单帧载荷上限 1400B，单条描述符必须整条装进一帧；装不下就整条跳过，
// 对端永远收不到该节点的最新描述符/候选（表现为「反复重启才能连通」）。
// 本机描述符签名前可裁剪（descriptor_budget.go），但别人的描述符已签名、
// 无权裁剪（裁了验签必失败），出路是把已签名描述符的字节流切成多片、
// 分散在多个 Gossip 帧里发送，接收端按原字节重组 —— 字节逐字节相同，
// 签名仍然可验。
//
// 线格式：复用 MessageType::Gossip（不新增消息类型 —— CF Worker 白名单只认
// 0x01..0x08），给 GossipMessage 加可选字段 `fragment`；未用分片时该键不出现
// （omitempty），编码与旧版逐字节一致；旧节点解码时忽略未知键，安全。
const (
	// FragmentChunkBytes 单片字节上限：900B 原始字节 + uint 数组膨胀开销
	// + Gossip 包装仍需 ≤ MaxPayload，装不下的分片帧由发送方检查后丢弃并计数。
	FragmentChunkBytes = 900
	// MaxFragmentsPerDescriptor 单条描述符分片数上限（防帧风暴）。
	MaxFragmentsPerDescriptor = 16
	// FragmentTTL 重组等待上限，超时未集齐即丢弃（防半截分片占内存）。
	FragmentTTL = 30 * time.Second
	// MaxPendingFragmentGroups 同时等待重组的分组上限，超出淘汰最老的一组。
	MaxPendingFragmentGroups = 64
)

// GossipFragment 是一条描述符的一个分片（fragment.rs GossipFragment）。
type GossipFragment struct {
	NodeID   NodeID    `msgpack:"node_id"`
	Index    uint32    `msgpack:"index"`
	Total    uint32    `msgpack:"total"`
	TotalLen uint32    `msgpack:"total_len"`
	Bytes    WireBytes `msgpack:"bytes"`
}

// splitDescriptorBytes 把已序列化描述符字节切成分片（原样切、不改一字节）。
func splitDescriptorBytes(nodeID NodeID, raw []byte) ([]GossipFragment, error) {
	total := (len(raw) + FragmentChunkBytes - 1) / FragmentChunkBytes
	if total < 1 {
		total = 1
	}
	if total > MaxFragmentsPerDescriptor {
		return nil, fmt.Errorf("mesh fragment: 描述符 %d 字节超过分片上限（%d 片 × %dB）", len(raw), MaxFragmentsPerDescriptor, FragmentChunkBytes)
	}
	out := make([]GossipFragment, 0, total)
	for i := 0; i < total; i++ {
		start := i * FragmentChunkBytes
		end := start + FragmentChunkBytes
		if end > len(raw) {
			end = len(raw)
		}
		out = append(out, GossipFragment{
			NodeID:   nodeID,
			Index:    uint32(i),
			Total:    uint32(total),
			TotalLen: uint32(len(raw)),
			Bytes:    WireBytes(raw[start:end]),
		})
	}
	return out, nil
}

// fragmentFramesOf 把一个描述符切成多条 Gossip 分片载荷（逐条 ≤ budget 才保留）。
// 返回 (载荷列表, 是否有一片因超预算被丢弃)。
func fragmentFramesOf(d *NodeDescriptor, budget int) ([][]byte, bool) {
	raw, err := d.Encode()
	if err != nil {
		return nil, true
	}
	frags, err := splitDescriptorBytes(d.NodeID, raw)
	if err != nil {
		return nil, true
	}
	out := make([][]byte, 0, len(frags))
	dropped := false
	for _, f := range frags {
		frag := f
		enc, err := (&GossipMessage{Descriptors: []NodeDescriptor{}, Fragment: &frag}).Encode()
		if err != nil || len(enc) > budget {
			dropped = true
			continue
		}
		out = append(out, enc)
	}
	return out, dropped
}

type fragmentGroup struct {
	total    uint32
	totalLen uint32
	parts    map[uint32][]byte
	created  time.Time
}

// gossipFragmentAssembler 是接收端分片重组器（fragment.rs GossipFragmentAssembler）。
// 无内部锁：由 Gossip.mu 保护。
type gossipFragmentAssembler struct {
	groups map[[16]byte]*fragmentGroup
}

func newGossipFragmentAssembler() *gossipFragmentAssembler {
	return &gossipFragmentAssembler{groups: make(map[[16]byte]*fragmentGroup)}
}

func fragmentKey(from, node NodeID) [16]byte {
	var k [16]byte
	copy(k[:8], from[:])
	copy(k[8:], node[:])
	return k
}

// accept 收一片。集齐时返回重组后的原始字节（调用方解码+验签，与普通路径同一口径）。
// 非法分片返回 valid=false（丢弃）；未集齐返回 ok=false。
func (a *gossipFragmentAssembler) accept(from NodeID, f *GossipFragment, now time.Time) (raw []byte, ok bool, valid bool) {
	a.pruneExpired(now)
	if f.Total == 0 || f.Total > MaxFragmentsPerDescriptor {
		return nil, false, false
	}
	if f.Index >= f.Total {
		return nil, false, false
	}
	if len(f.Bytes) > FragmentChunkBytes {
		return nil, false, false
	}
	if uint64(f.TotalLen) > uint64(MaxFragmentsPerDescriptor*FragmentChunkBytes) {
		return nil, false, false
	}
	key := fragmentKey(from, f.NodeID)
	if len(a.groups) >= MaxPendingFragmentGroups {
		if _, exists := a.groups[key]; !exists {
			var oldestKey [16]byte
			var oldestAt time.Time
			first := true
			for k, g := range a.groups {
				if first || g.created.Before(oldestAt) {
					oldestKey, oldestAt, first = k, g.created, false
				}
			}
			if !first {
				delete(a.groups, oldestKey)
			}
		}
	}
	g, exists := a.groups[key]
	if !exists {
		g = &fragmentGroup{total: f.Total, totalLen: f.TotalLen, parts: make(map[uint32][]byte), created: now}
		a.groups[key] = g
	}
	// 组头不一致（同一描述符被两种切法描述）⇒ 整组作废重来。
	if g.total != f.Total || g.totalLen != f.TotalLen {
		g.total, g.totalLen = f.Total, f.TotalLen
		g.parts = make(map[uint32][]byte)
		g.created = now
	}
	g.parts[f.Index] = append([]byte(nil), f.Bytes...)
	if uint32(len(g.parts)) != g.total {
		return nil, false, true
	}
	delete(a.groups, key)
	out := make([]byte, 0, g.totalLen)
	idxs := make([]int, 0, len(g.parts))
	for i := range g.parts {
		idxs = append(idxs, int(i))
	}
	sort.Ints(idxs)
	for _, i := range idxs {
		out = append(out, g.parts[uint32(i)]...)
	}
	if uint32(len(out)) != g.totalLen {
		return nil, false, false
	}
	return out, true, true
}

func (a *gossipFragmentAssembler) pruneExpired(now time.Time) int {
	before := len(a.groups)
	for k, g := range a.groups {
		if now.Sub(g.created) > FragmentTTL {
			delete(a.groups, k)
		}
	}
	return before - len(a.groups)
}

// PendingGroups 当前等待重组的分组数（观测用）。
func (a *gossipFragmentAssembler) PendingGroups() int { return len(a.groups) }
