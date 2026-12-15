//go:build mesh

package mesh

import (
	"testing"
)

// 构造一个签好名、体积必然超单帧的描述符（48 个邻居 + 测量字段，
// 对齐上游 fragment.rs oversized_descriptor 夹具）。
func oversizedTestDescriptor(t *testing.T) *NodeDescriptor {
	t.Helper()
	ident, err := IdentityFromSeeds([32]byte{3, 3, 3}, [32]byte{4, 4, 4})
	if err != nil {
		t.Fatal(err)
	}
	var pub [32]byte
	copy(pub[:], ident.IdentityPub)
	d := &NodeDescriptor{
		NodeID: ident.NodeID, IdentityPub: pub, TunnelPub: pubKeyFromBytes(ident.TunnelPub),
		VirtualIPv4: optIPv4Of("10.97.0.9"), SubnetCIDRs: []string{},
		Capabilities: withOSCapabilityBits(0), Seq: 5, LeaseSecs: DefaultLeaseSecs,
	}
	for i := 1; i <= 48; i++ {
		rttMin, jitter := uint32(5), uint32(1)
		d.Neighbors = append(d.Neighbors, NeighborEntry{
			NodeID: NodeID{byte(i)}, RTTMS: uint32(10 + i),
			LossRate: QuantizeLoss(0.01 * float64(i)), RTTMinMS: &rttMin, JitterMS: &jitter,
		})
	}
	if err := d.Sign(ident.IdentitySeed); err != nil {
		t.Fatal(err)
	}
	return d
}

// 超大描述符经 SnapshotFrames 分片后，接收端重组并入 LSDB（不再整条丢失）。
func TestFragmentRoundTripOversizedDescriptor(t *testing.T) {
	big := oversizedTestDescriptor(t)
	enc, err := big.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if len(enc) <= 900 {
		t.Fatalf("夹具描述符应足够大，实际 %dB", len(enc))
	}
	identB, err := IdentityFromSeeds([32]byte{9, 9, 9}, [32]byte{8, 8, 8})
	if err != nil {
		t.Fatal(err)
	}
	gB, err := NewGossip(identB, "10.97.0.2")
	if err != nil {
		t.Fatal(err)
	}
	src := NodeID{0xef}
	frames, dropped := fragmentFramesOf(big, MaxPayload)
	if dropped {
		t.Fatal("生产预算下分片不应被丢弃")
	}
	if len(frames) < 2 {
		t.Fatalf("应至少 2 片，实际 %d", len(frames))
	}
	var added []NodeDescriptor
	for _, fr := range frames {
		got, err := gB.OnGossip(src, fr)
		if err != nil {
			t.Fatal(err)
		}
		added = append(added, got...)
	}
	if len(added) != 1 || added[0].NodeID != big.NodeID {
		t.Fatalf("重组后应恰好入一条目标描述符，实际 %d 条", len(added))
	}
	if _, ok := gB.Descriptor(big.NodeID); !ok {
		t.Fatal("LSDB 未登记重组描述符")
	}
	// 篡改一片应导致整组作废（验签/长度必失败），不能入 LSDB 伪造条目。
	bad := oversizedTestDescriptor(t)
	badFrames, _ := fragmentFramesOf(bad, MaxPayload)
	if len(badFrames) == 0 {
		t.Fatal("篡改夹具无帧")
	}
	// 把第一片的字节换掉（解码后改 bytes 再重编码，保证线格式合法但内容坏）。
	msg, err := DecodeGossip(badFrames[0])
	if err != nil || msg.Fragment == nil {
		t.Fatalf("分片帧解码失败: %v", err)
	}
	msg.Fragment.Bytes[0] ^= 0xff
	rawBad, err := msg.Encode()
	if err != nil {
		t.Fatal(err)
	}
	gC, err := NewGossip(identB, "10.97.0.3")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := gC.OnGossip(src, rawBad); err != nil {
		t.Fatal(err)
	}
	for _, fr := range badFrames[1:] {
		if _, err := gC.OnGossip(src, fr); err != nil {
			t.Fatal(err)
		}
	}
	if _, ok := gC.Descriptor(bad.NodeID); ok {
		t.Fatal("篡改分片重组出的描述符不应入 LSDB")
	}
}

// 构造期裁剪：最坏签名体积 ≤ 预算、受保护邻居保留成员、裁后重签仍可验（可被对端接收）。
func TestTrimToBudgetProtectsNeighbors(t *testing.T) {
	ident, err := IdentityFromSeeds([32]byte{5, 5, 5}, [32]byte{6, 6, 6})
	if err != nil {
		t.Fatal(err)
	}
	var pub [32]byte
	copy(pub[:], ident.IdentityPub)
	d := &NodeDescriptor{
		NodeID: ident.NodeID, IdentityPub: pub, TunnelPub: pubKeyFromBytes(ident.TunnelPub),
		VirtualIPv4: optIPv4Of("10.97.0.5"), SubnetCIDRs: []string{},
		Capabilities: withOSCapabilityBits(0), LeaseSecs: DefaultLeaseSecs,
	}
	protected := NodeID{200}
	for i := 1; i <= 40; i++ {
		rttMin, jitter := uint32(5), uint32(1)
		e := NeighborEntry{NodeID: NodeID{byte(i)}, RTTMS: uint32(10 + i), LossRate: QuantizeLoss(0.01 * float64(i)), RTTMinMS: &rttMin, JitterMS: &jitter}
		if i == 40 {
			e.NodeID = protected
		}
		d.Neighbors = append(d.Neighbors, e)
	}
	rep := d.trimToBudgetProtected(DescriptorMaxBytes, []NodeID{protected})
	if !rep.Trimmed {
		t.Fatal("夹具应触发裁剪")
	}
	if after := d.encodedSizeWorstCase(); after > DescriptorMaxBytes {
		t.Fatalf("裁剪后最坏体积 %d > 预算 %d", after, DescriptorMaxBytes)
	}
	foundProtected := false
	for _, e := range d.Neighbors {
		if e.NodeID == protected {
			foundProtected = true
		}
	}
	if !foundProtected {
		t.Fatal("受保护邻居被整条删除 —— 双向边确认会断")
	}
	if err := d.Sign(ident.IdentitySeed); err != nil {
		t.Fatal(err)
	}
	raw, err := d.Encode()
	if err != nil {
		t.Fatal(err)
	}
	got, err := DecodeDescriptor(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := got.Verify(); err != nil {
		t.Fatalf("裁剪重签后验签失败: %v", err)
	}
}
