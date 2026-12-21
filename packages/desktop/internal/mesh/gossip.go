package mesh

import (
	"bytes"
	"encoding/binary"
	"log"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vmihailenco/msgpack/v5"
	"github.com/zeebo/blake3"
)

func msgpackMarshalProfile(p *NatProfile) ([]byte, error) { return msgpack.Marshal(p) }

// Gossip 维护节点描述符库（LSDB）并生成/校验 Gossip 消息。
// 对齐 MobiHop gossip.rs:31-48 + K22 反熵：收到的描述符由各节点重算转发表。
//
// W2 起 CFPilot 做**全量反熵**（对齐 MobiHop 的 LSDB 同步）：每条 Gossip 消息
// 既带本地描述符，也带本机已知的其它描述符，按字节预算截断。只广播自己的描述符
// 时，A—B—C 三个节点永远只有「直连邻居」的一手信息，多跳拓扑不收敛。
//
// 邻居声明（Neighbors）是本机对**直连对端**的实测质量（rtt/loss），
// 由生命周期在每次广播前刷新（SetNeighbors），是 Dijkstra 的边权来源。
type Gossip struct {
	mu        sync.RWMutex
	selfID    NodeID
	localDesc NodeDescriptor
	lsdb      map[NodeID]NodeDescriptor
	seen      map[NodeID]time.Time
	version   uint64
	seq       uint64
	neighbors []NeighborEntry
	identSeed [32]byte
	identPub  [32]byte
	tunnelPub [32]byte
	virtualIP string
	// natProfile 是本机 NAT 画像（STUN 结果），随本地描述符签名宣告；
	// nil = 未探测/不宣告。由生命周期在 STUN 完成时写入（SetNatProfile）。
	natProfile *NatProfile
	// protected 是与本机有新鲜链路的邻居（体积裁剪时不可整条删除，
	// 见 descriptor_budget.go）。由生命周期在刷新邻居声明时同步。
	protected []NodeID
	verbose   bool
	// assembler 是分片重组器（g.mu 保护，懒初始化）。
	assembler *gossipFragmentAssembler
	// oversized 是因单帧超限被丢弃的描述符/分片计数（可观测，不静默丢弃）。
	oversized atomic.Uint64
	// 可选能力位（Peer Relay 元数据），rebuildLocal 时并入。
	extraCaps uint32
	// Phase 5A：Digest-First 反熵命中一致次数。
	digestMatched atomic.Uint64
}

// GossipReaction 是处理一条 Gossip 控制消息后需要回复的动作。
type GossipReaction struct {
	// Reply 非 nil 时要发回给来源邻居的控制消息（摘要探针/快照请求）。
	Reply *GossipMessage
	// SendSnapshot 为 true 时向来源邻居发送本机全量快照。
	SendSnapshot bool
	// Matched 表示双方摘要一致，已跳过快照传输。
	Matched bool
}

// Digest 返回 LSDB 摘要（排序 (node_id, seq) 的 BLAKE3，与 MobiHop lsdb.rs 一致）。
func (g *Gossip) Digest() GossipDigest {
	g.mu.RLock()
	defer g.mu.RUnlock()
	entries := make([]struct {
		id  NodeID
		seq uint64
	}, 0, len(g.lsdb))
	for _, d := range g.lsdb {
		entries = append(entries, struct {
			id  NodeID
			seq uint64
		}{d.NodeID, d.Seq})
	}
	sort.Slice(entries, func(i, j int) bool { return lessNodeID(entries[i].id, entries[j].id) })
	h := blake3.New()
	var seqBuf [8]byte
	for _, e := range entries {
		_, _ = h.Write(e.id[:])
		binary.BigEndian.PutUint64(seqBuf[:], e.seq)
		_, _ = h.Write(seqBuf[:])
	}
	var out GossipDigest
	copy(out[:], h.Sum(nil))
	return out
}

// DigestMatched 返回摘要一致跳过传输的累计次数。
func (g *Gossip) DigestMatched() uint64 { return g.digestMatched.Load() }

// SetExtraCapabilities 设置随本地描述符宣告的额外能力位（如 Peer Relay）。
func (g *Gossip) SetExtraCapabilities(caps uint32) {
	g.mu.Lock()
	changed := g.extraCaps != caps
	if changed {
		g.extraCaps = caps
	}
	g.mu.Unlock()
	if changed {
		g.mu.Lock()
		g.seq++
		_ = g.rebuildLocal()
		g.version++
		g.mu.Unlock()
	}
}

const (
	// DescriptorLease 是 LSDB 条目的保鲜期（gossip.rs 的 lease 语义近似）。
	// 超过该时长没再收到刷新就丢弃：否则已下线节点会长期留在转发表里当黑洞。
	DescriptorLease = 15 * time.Minute
	// gossipMaxDescriptors 是单条 Gossip 消息携带的描述符数量上限（防御性）。
	gossipMaxDescriptors = 64
)

// NewGossip 用本机身份与虚拟 IP 构造 Gossip 引擎（本地描述符自动签名）。
func NewGossip(ident *Identity, virtualIP string) (*Gossip, error) {
	var pub, tun [32]byte
	copy(pub[:], ident.IdentityPub)
	copy(tun[:], ident.TunnelPub)
	g := &Gossip{
		selfID:    ident.NodeID,
		lsdb:      make(map[NodeID]NodeDescriptor),
		seen:      make(map[NodeID]time.Time),
		seq:       1,
		identSeed: ident.IdentitySeed,
		identPub:  pub,
		tunnelPub: tun,
		virtualIP: virtualIP,
	}
	if err := g.rebuildLocal(); err != nil {
		return nil, err
	}
	g.lsdb[ident.NodeID] = g.localDesc
	g.seen[ident.NodeID] = time.Now()
	return g, nil
}

// rebuildLocal 重建并签名本地描述符（虚拟 IP / 邻居 / seq 变化时调用）。
//
// 签名前按体积预算裁剪（trimToBudgetProtected）：裁剪后重签的签名最坏仍
// 装得进单帧，避免描述符卡在帧上限时「时而收到时而收不到」。受保护邻居
// （与本机链路新鲜）只丢可选测量字段、不整条删除。
func (g *Gossip) rebuildLocal() error {
	d := NodeDescriptor{
		NodeID:       g.selfID,
		IdentityPub:  g.identPub,
		TunnelPub:    g.tunnelPub,
		VirtualIPv4:  optIPv4Of(g.virtualIP),
		SubnetCIDRs:  []string{},
		Neighbors:    append([]NeighborEntry{}, g.neighbors...),
		Capabilities: withOSCapabilityBits(g.extraCaps),
		Seq:          g.seq,
		LeaseSecs:    DefaultLeaseSecs,
		NatProfile:   g.natProfile,
	}
	if rep := d.trimToBudgetProtected(DescriptorMaxBytes, g.protected); rep.Trimmed && g.verbose {
		log.Printf("[mesh] 本地描述符体积裁剪：node=%x before=%d after=%d stripped=%d droppedNeighbors=%d droppedEndpoints=%d overBudget=%v",
			g.selfID[:4], rep.Before, rep.After, rep.StrippedOptional, rep.DroppedNeighbors, rep.DroppedEndpoints, rep.OverBudget)
	}
	if err := d.Sign(g.identSeed); err != nil {
		return err
	}
	g.localDesc = d
	g.lsdb[g.selfID] = d
	return nil
}

// SetVerbose 设定是否输出裁剪等诊断日志（生命周期从配置注入）。
func (g *Gossip) SetVerbose(v bool) {
	g.mu.Lock()
	g.verbose = v
	g.mu.Unlock()
}

// SetProtectedNeighbors 声明「与本机有新鲜链路」的邻居集合（裁剪时优先保留成员）。
func (g *Gossip) SetProtectedNeighbors(ids []NodeID) {
	g.mu.Lock()
	g.protected = append([]NodeID(nil), ids...)
	g.mu.Unlock()
}

// SetNatProfile 更新本机 NAT 画像并重签（STUN 完成时调用）。内容不变时不动 seq。
// 返回是否真的发生了变化。
func (g *Gossip) SetNatProfile(p *NatProfile) (bool, error) {
	enc := func(x *NatProfile) []byte {
		if x == nil {
			return nil
		}
		b, err := msgpackMarshalProfile(x)
		if err != nil {
			return nil
		}
		return b
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if bytes.Equal(enc(g.natProfile), enc(p)) {
		return false, nil
	}
	g.natProfile = p
	g.seq++
	if err := g.rebuildLocal(); err != nil {
		return false, err
	}
	g.version++
	return true, nil
}

// OversizedCount 返回因单帧超限被丢弃的描述符/分片计数（可观测）。
func (g *Gossip) OversizedCount() uint64 { return g.oversized.Load() }

// LocalDescriptorBytes 返回已签名的本地描述符（用于广播）。
func (g *Gossip) LocalDescriptorBytes() ([]byte, error) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.localDesc.Encode()
}

// GossipMessageBytes 返回包含本地描述符的 Gossip 帧载荷（向后兼容入口）。
func (g *Gossip) GossipMessageBytes() ([]byte, error) {
	return g.SnapshotBytes(0)
}

// SnapshotBytes 返回「本地 + 已知」描述符的反熵载荷，总长不超过 budget 字节。
// budget<=0 时用 MaxPayload。超预算时按「本地优先、其余按 NodeID 升序」截断：
// 本机描述符永远在，链路再窄也不会因为装不下别人而让自己消失。
func (g *Gossip) SnapshotBytes(budget int) ([]byte, error) {
	if budget <= 0 || budget > MaxPayload {
		budget = MaxPayload
	}
	g.mu.Lock()
	g.pruneLocked(time.Now())
	local := g.localDesc
	known := make([]NodeDescriptor, 0, len(g.lsdb))
	for id, d := range g.lsdb {
		if id == g.selfID {
			continue
		}
		known = append(known, d)
	}
	g.mu.Unlock()

	sort.Slice(known, func(i, j int) bool { return lessNodeID(known[i].NodeID, known[j].NodeID) })
	cands := append([]NodeDescriptor{local}, known...)
	if len(cands) > gossipMaxDescriptors {
		cands = cands[:gossipMaxDescriptors]
	}
	for n := len(cands); n >= 2; n-- {
		raw, err := (&GossipMessage{Descriptors: cands[:n]}).Encode()
		if err != nil {
			return nil, err
		}
		if len(raw) <= budget {
			return raw, nil
		}
	}
	// 连一个描述符都装不下时至少把本地描述符发出去（否则拓扑永不收敛）。
	return (&GossipMessage{Descriptors: cands[:1]}).Encode()
}

// SnapshotFrames 把反熵快照拆成**多条**不超过 budget 的 Gossip 载荷。
//
// SnapshotBytes 只能在预算内截断：一旦单个描述符就逼近 MaxPayload，它只能
// 退化到「只发本地那条」，其余节点永远同步不到，拓扑不收敛。拆帧后
// 一轮里所有候选都能发出去，接收端按 (Src, seq) 合并即可。
//
// 单个描述符仍装不下时单独成帧——帧体上限由调用方 Encoder 校验，
// 这里不静默丢弃，让问题在编码处显式报错而不是在网络里消失。
func (g *Gossip) SnapshotFrames(budget int) ([][]byte, error) {
	if budget <= 0 || budget > MaxPayload {
		budget = MaxPayload
	}
	g.mu.Lock()
	g.pruneLocked(time.Now())
	local := g.localDesc
	known := make([]NodeDescriptor, 0, len(g.lsdb))
	for id, d := range g.lsdb {
		if id == g.selfID {
			continue
		}
		known = append(known, d)
	}
	g.mu.Unlock()

	sort.Slice(known, func(i, j int) bool { return lessNodeID(known[i].NodeID, known[j].NodeID) })
	cands := append([]NodeDescriptor{local}, known...)
	if len(cands) > gossipMaxDescriptors {
		cands = cands[:gossipMaxDescriptors]
	}

	out := make([][]byte, 0, 4)
	for _, d := range cands {
		// 逐个描述符落位：能塞进当前帧就塞，塞不下就开新帧。
		if n := len(out); n > 0 {
			// 回读上一帧，试加一条再比较长度（比预估精确，且与 Encode 同口径）。
			prev, derr := DecodeGossip(out[n-1])
			if derr == nil && prev != nil {
				prev.Descriptors = append(prev.Descriptors, d)
				raw, err := prev.Encode()
				if err == nil && len(raw) <= budget {
					out[n-1] = raw
					continue
				}
			}
		}
		raw, err := (&GossipMessage{Descriptors: []NodeDescriptor{d}}).Encode()
		if err != nil {
			return nil, err
		}
		if len(raw) > budget {
			// 单条描述符装不进一帧：走跨帧分片（他方已签名描述符无权裁剪），
			// 分片帧仍超预算的记账丢弃，不再把超限载荷静默塞给编码层失败。
			desc := d
			fragFrames, dropped := fragmentFramesOf(&desc, budget)
			if dropped {
				g.oversized.Add(1)
			}
			out = append(out, fragFrames...)
			continue
		}
		out = append(out, raw)
	}
	return out, nil
}

// pruneLocked 丢弃超过 DescriptorLease 未刷新的条目（本机条目除外）。
func (g *Gossip) pruneLocked(now time.Time) {
	changed := false
	for id, at := range g.seen {
		if id == g.selfID {
			continue
		}
		if now.Sub(at) > DescriptorLease {
			delete(g.seen, id)
			delete(g.lsdb, id)
			changed = true
		}
	}
	if changed {
		g.version++
	}
}

// acceptFragment 把一片喂入重组器；集齐且解码一致时返回描述符。
// 重组字节必须与发送方序列化逐字节相同（签名基线不漂移），
// 解码后 node_id 必须与分片头一致，否则整组丢弃并计数。
func (g *Gossip) acceptFragment(from NodeID, f *GossipFragment, now time.Time) (NodeDescriptor, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.assembler == nil {
		g.assembler = newGossipFragmentAssembler()
	}
	raw, complete, valid := g.assembler.accept(from, f, now)
	if !valid {
		g.oversized.Add(1)
		if g.verbose {
			log.Printf("[mesh] Gossip 分片非法丢弃：from=%x node=%x index=%d total=%d", from[:4], f.NodeID[:4], f.Index, f.Total)
		}
		return NodeDescriptor{}, false
	}
	if !complete {
		return NodeDescriptor{}, false
	}
	d, err := DecodeDescriptor(raw)
	if err != nil || d.NodeID != f.NodeID {
		g.oversized.Add(1)
		if g.verbose {
			log.Printf("[mesh] Gossip 分片重组失败：node=%x err=%v", f.NodeID[:4], err)
		}
		return NodeDescriptor{}, false
	}
	return *d, true
}

// OnGossip 处理收到的 Gossip 帧：验签每个描述符，valid 则入 LSDB。
// from 是帧来源节点（分片重组键的一部分）；分片帧集齐重组后按普通描述符摄入。
// 返回新登记/更新的描述符（调用方据此更新虚拟 IP 表与转发表）。
func (g *Gossip) OnGossip(from NodeID, frameBytes []byte) ([]NodeDescriptor, error) {
	added, _, err := g.OnGossipReaction(from, frameBytes)
	return added, err
}

// OnGossipReaction 在 OnGossip 基础上处理 Phase 5A Digest-First 反熵控制帧，
// 返回调用方需要回复的动作（摘要一致跳过、请求本地摘要或回送全量快照）。
func (g *Gossip) OnGossipReaction(from NodeID, frameBytes []byte) ([]NodeDescriptor, GossipReaction, error) {
	msg, err := DecodeGossip(frameBytes)
	if err != nil {
		return nil, GossipReaction{}, err
	}
	// Phase 5A：无描述符/分片的纯摘要控制帧。
	if len(msg.Descriptors) == 0 && msg.Fragment == nil && msg.Digest != nil {
		local := g.Digest()
		if *msg.Digest == local {
			g.digestMatched.Add(1)
			return nil, GossipReaction{Matched: true}, nil
		}
		if msg.NeedSync != nil && *msg.NeedSync {
			return nil, GossipReaction{SendSnapshot: true}, nil
		}
		return nil, GossipReaction{Reply: GossipSyncRequest(local)}, nil
	}
	now := time.Now()
	descs := msg.Descriptors
	if msg.Fragment != nil {
		if reassembled, ok := g.acceptFragment(from, msg.Fragment, now); ok {
			descs = append(append([]NodeDescriptor{}, descs...), reassembled)
		}
	}
	var added []NodeDescriptor
	for _, d := range descs {
		if d.NodeID == g.selfID {
			continue // 自己的描述符忽略
		}
		if err := d.Verify(); err != nil {
			continue // 伪造/篡改描述符丢弃
		}
		g.mu.Lock()
		g.pruneLocked(now)
		old, exists := g.lsdb[d.NodeID]
		// Lamport 序号：只接受更新的描述符
		if !exists || d.Seq > old.Seq {
			g.lsdb[d.NodeID] = d
			g.seen[d.NodeID] = now
			g.version++
			added = append(added, d)
		} else {
			g.seen[d.NodeID] = now // 旧序号但确实刷新过：续租
		}
		g.mu.Unlock()
	}
	return added, GossipReaction{}, nil
}

// SetNeighbors 更新本地邻居声明；内容不变时不重签、不动 seq（避免签名抖动）。
// 返回是否真的发生了变化。邻居变化必须体现在描述符里，否则对端算不出多跳路径。
func (g *Gossip) SetNeighbors(entries []NeighborEntry) (bool, error) {
	norm := normalizeNeighbors(entries, g.selfID)
	g.mu.Lock()
	defer g.mu.Unlock()
	if sameNeighbors(g.neighbors, norm) {
		return false, nil
	}
	g.neighbors = norm
	g.seq++
	if err := g.rebuildLocal(); err != nil {
		return false, err
	}
	g.version++
	return true, nil
}

// Neighbors 返回当前本地邻居声明（诊断用）。
func (g *Gossip) Neighbors() []NeighborEntry {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return append([]NeighborEntry{}, g.neighbors...)
}

// Version 返回 LSDB / 本地描述符的版本号：变化即需要重算转发表。
func (g *Gossip) Version() uint64 {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return g.version
}

// Descriptors 返回 LSDB 全量快照（含本机），供路由计算。
func (g *Gossip) Descriptors() map[NodeID]NodeDescriptor {
	g.mu.RLock()
	defer g.mu.RUnlock()
	out := make(map[NodeID]NodeDescriptor, len(g.lsdb))
	for id, d := range g.lsdb {
		out[id] = d
	}
	return out
}

// LookupVirtualIP 查某节点的虚拟 IP（从 LSDB）。
func (g *Gossip) LookupVirtualIP(id NodeID) (string, bool) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	d, ok := g.lsdb[id]
	if !ok || d.VirtualIPv4Str() == "" {
		return "", false
	}
	return d.VirtualIPv4Str(), true
}

// Descriptor 查 LSDB 中某节点的描述符（状态如对端 NAT 画像标签用）。
func (g *Gossip) Descriptor(id NodeID) (NodeDescriptor, bool) {
	g.mu.RLock()
	defer g.mu.RUnlock()
	d, ok := g.lsdb[id]
	return d, ok
}

// AllPeers 返回 LSDB 中所有非本机描述符（用于虚拟 IP 表全量重建）。
func (g *Gossip) AllPeers() []NodeDescriptor {
	g.mu.RLock()
	defer g.mu.RUnlock()
	out := make([]NodeDescriptor, 0, len(g.lsdb))
	for id, d := range g.lsdb {
		if id == g.selfID {
			continue
		}
		out = append(out, d)
	}
	return out
}

// BumpSeq 递增本地 seq 并重新签名（虚拟 IP 等本机属性变化时调用）。
func (g *Gossip) BumpSeq() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.seq++
	if err := g.rebuildLocal(); err != nil {
		return err
	}
	g.version++
	return nil
}

// DescriptorCount 返回 LSDB 大小（诊断）。
func (g *Gossip) DescriptorCount() int {
	g.mu.RLock()
	defer g.mu.RUnlock()
	return len(g.lsdb)
}

// normalizeNeighbors 去掉自环与重复项，按 NodeID 升序排列，并量化丢包率。
// 排序是为了让「同一组邻居」的编码稳定：描述符内容一抖就得重签 + 全量重传。
func normalizeNeighbors(in []NeighborEntry, self NodeID) []NeighborEntry {
	seen := make(map[NodeID]struct{}, len(in))
	out := make([]NeighborEntry, 0, len(in))
	for _, e := range in {
		if e.NodeID == self {
			continue
		}
		if _, dup := seen[e.NodeID]; dup {
			continue
		}
		seen[e.NodeID] = struct{}{}
		e.LossRate = QuantizeLoss(e.LossRate)
		out = append(out, e)
	}
	sort.Slice(out, func(i, j int) bool { return lessNodeID(out[i].NodeID, out[j].NodeID) })
	return out
}

func sameNeighbors(a, b []NeighborEntry) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].NodeID != b[i].NodeID || a[i].RTTMS != b[i].RTTMS ||
			a[i].LossRate != b[i].LossRate || !sameU32Ptr(a[i].RTTMinMS, b[i].RTTMinMS) ||
			!sameU32Ptr(a[i].JitterMS, b[i].JitterMS) {
			return false
		}
	}
	return true
}

func sameU32Ptr(a, b *uint32) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
