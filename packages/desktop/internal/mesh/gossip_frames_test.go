//go:build mesh

package mesh

import (
	"testing"
)

// pubKeyFromBytes 把 32 字节公钥转成定长 PubKey。
func pubKeyFromBytes(b []byte) PubKey {
	var k PubKey
	if len(b) == len(k) {
		copy(k[:], b)
	}
	return k
}

// peerDescriptorForTest 构造一个**真实签名**的外部描述符，便于塞进 LSDB。
func peerDescriptorForTest(t *testing.T, i int, virtualIP string) *NodeDescriptor {
	ident, err := LoadOrCreateIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	d := &NodeDescriptor{
		NodeID:      ident.NodeID,
		IdentityPub: pubKeyFromBytes(ident.IdentityPub),
		TunnelPub:   pubKeyFromBytes(ident.TunnelPub),
		VirtualIPv4: optIPv4Of(virtualIP),
		Neighbors:   []NeighborEntry{},
		Seq:         uint64(i),
	}
	if err := d.Sign(ident.IdentitySeed); err != nil {
		t.Fatal(err)
	}
	return d
}

// 拆帧后每一帧都必须能独立解码，且合起来覆盖全部描述符（不能丢节点）。
func TestSnapshotFramesCoversAll(t *testing.T) {
	ident, err := LoadOrCreateIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	g, err := NewGossip(ident, "10.93.0.1")
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 6; i++ {
		d := peerDescriptorForTest(t, i, itoa(i+1))
		g.mu.Lock()
		g.lsdb[d.NodeID] = *d
		g.mu.Unlock()
	}
	frames, err := g.SnapshotFrames(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) == 0 {
		t.Fatal("应至少产出一帧")
	}
	total := 0
	seen := make(map[NodeID]bool, 8)
	for _, raw := range frames {
		if len(raw) > MaxPayload {
			t.Fatalf("帧长 %d 超过上限 %d", len(raw), MaxPayload)
		}
		msg, derr := DecodeGossip(raw)
		if derr != nil {
			t.Fatalf("拆出的帧必须能独立解码: %v", derr)
		}
		for _, d := range msg.Descriptors {
			seen[d.NodeID] = true
			total++
		}
	}
	if total != g.DescriptorCount() {
		t.Fatalf("拆帧覆盖 %d 条，LSDB 有 %d 条", total, g.DescriptorCount())
	}
	if !seen[ident.NodeID] {
		t.Fatal("本地描述符必须出现在某一帧里")
	}
}

// 预算收紧时必须拆成多帧，而不是把节点截掉。
func TestSnapshotFramesSplitsUnderTightBudget(t *testing.T) {
	ident, err := LoadOrCreateIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	g, err := NewGossip(ident, "10.93.0.1")
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 5; i++ {
		d := peerDescriptorForTest(t, i, itoa(i+1))
		g.mu.Lock()
		g.lsdb[d.NodeID] = *d
		g.mu.Unlock()
	}
	one, err := (&GossipMessage{Descriptors: []NodeDescriptor{*peerDescriptorForTest(t, 9, "9")}}).Encode()
	if err != nil {
		t.Fatal(err)
	}
	// 预算须同时满足：两条描述符装不下一帧（触发拆帧）、超大单条的分片帧
	// （uint 数组编码，约比单条描述符帧大两成）能装下。签名大小随机抖动
	// ±64B，所以取「两条单帧长之和略下方」而不是恰好一条。
	frames, err := g.SnapshotFrames(2*len(one) - 50)
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) < 2 {
		t.Fatalf("预算只够一条描述符时应拆成多帧，实际 %d 帧", len(frames))
	}
	total := 0
	for _, raw := range frames {
		msg, derr := DecodeGossip(raw)
		if derr != nil {
			t.Fatal(derr)
		}
		total += len(msg.Descriptors)
	}
	if total != g.DescriptorCount() {
		t.Fatalf("拆分后丢了描述符：%d/%d", total, g.DescriptorCount())
	}
}

// 空 LSDB 也必须产出本地那条，否则拓扑永远不收敛。
func TestSnapshotFramesAlwaysHasLocal(t *testing.T) {
	ident, err := LoadOrCreateIdentity(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	g, err := NewGossip(ident, "10.93.0.1")
	if err != nil {
		t.Fatal(err)
	}
	frames, err := g.SnapshotFrames(0)
	if err != nil {
		t.Fatal(err)
	}
	if len(frames) != 1 {
		t.Fatalf("空 LSDB 应产出 1 帧，实际 %d", len(frames))
	}
	msg, derr := DecodeGossip(frames[0])
	if derr != nil || len(msg.Descriptors) != 1 {
		t.Fatalf("应只含本地描述符: %v", derr)
	}
}
