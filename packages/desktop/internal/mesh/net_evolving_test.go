//go:build mesh

package mesh

import (
	"bytes"
	"encoding/binary"
	"math"
	"math/rand"
	"net"
	"testing"
	"time"
)

func testNode(n byte) NodeID {
	var id NodeID
	id[0] = n
	return id
}

// ---- Phase 4：QoS 头与分类 ----

func TestFrameQoSHeaderCompat(t *testing.T) {
	v1 := &Frame{Version: WireVersionV1, Type: MsgData, KeyMeta: 0x35}
	v1.WithQoSClass(QoSClassInteractive)
	if v1.KeyMeta != 0 {
		t.Fatalf("v1 帧 qos 必须强制 0，实际 0x%x", v1.KeyMeta)
	}
	v2 := &Frame{Version: WireVersionV2, Type: MsgData, KeyMeta: 0x50}
	v2.WithQoSClass(QoSClassInteractive)
	if v2.KeyMeta != 0x51 || v2.QoSClass() != QoSClassInteractive {
		t.Fatalf("v2 key_meta=%#x qos=%d，期望 0x51/1", v2.KeyMeta, v2.QoSClass())
	}
	if QoSClassForFrame(&Frame{Version: WireVersionV2, Type: MsgGossip, KeyMeta: 0x0f}) != QoSClassControl {
		t.Fatal("控制类消息类型必须优先映射 CONTROL")
	}
	if QoSClassForFrame(&Frame{Version: WireVersionV2, Type: MsgAgentRpc, KeyMeta: 0}) != QoSClassInteractive {
		t.Fatal("AgentRpc 必须映射 INTERACTIVE")
	}
	if QoSClassForFrame(&Frame{Version: WireVersionV2, Type: MsgData, KeyMeta: 0x01}) != QoSClassInteractive {
		t.Fatal("v2 Data CONTROL 头类别应映射 INTERACTIVE")
	}
	if QoSClassForFrame(&Frame{Version: WireVersionV1, Type: MsgData, KeyMeta: 0x01}) != QoSClassBulk {
		t.Fatal("v1 Data 必须恒 BULK")
	}
}

func TestClassifyIPQoS(t *testing.T) {
	// 小 IPv4 包（总长 20）→ INTERACTIVE
	v4small := make([]byte, 20)
	v4small[0] = 0x45
	binary.BigEndian.PutUint16(v4small[2:4], 20)
	v4small[9] = 17
	if ClassifyIPQoS(v4small) != QoSClassInteractive {
		t.Fatal("<=256B 包应为 INTERACTIVE")
	}
	// 大 TCP 数据包（非 SYN/ACK，payload >64）→ BULK
	big := make([]byte, 1000)
	big[0] = 0x45
	binary.BigEndian.PutUint16(big[2:4], uint16(len(big)))
	big[9] = 6
	big[20+12] = 0x50 // data offset 20
	big[20+13] = 0x10 // ACK
	if ClassifyIPQoS(big) != QoSClassBulk {
		t.Fatal("大 TCP 数据包应为 BULK")
	}
	// TCP SYN → INTERACTIVE
	big[20+13] = 0x02
	if ClassifyIPQoS(big) != QoSClassInteractive {
		t.Fatal("TCP SYN 应为 INTERACTIVE")
	}
	// 大 UDP 非 DNS → BULK
	udp := make([]byte, 1000)
	udp[0] = 0x45
	binary.BigEndian.PutUint16(udp[2:4], uint16(len(udp)))
	udp[9] = 17
	binary.BigEndian.PutUint16(udp[20:22], 12345)
	if ClassifyIPQoS(udp) != QoSClassBulk {
		t.Fatal("大 UDP 非 DNS 应为 BULK")
	}
	// DNS UDP → INTERACTIVE
	binary.BigEndian.PutUint16(udp[20:22], 53)
	if ClassifyIPQoS(udp) != QoSClassInteractive {
		t.Fatal("UDP 53 应为 INTERACTIVE")
	}
}

// ---- Phase 3：Peer Relay 能力位 ----

func TestPeerRelayCapabilityBits(t *testing.T) {
	meta := PeerRelayMetaForMaxKbps(60_000)
	if meta.Capacity != RelayCapacityHigh {
		t.Fatalf("60Mbps 应映射 High，实际 %v", meta.Capacity)
	}
	caps := WithPeerRelayMeta(CapSubnetGateway|CapOSLinux, PeerRelayMeta{
		Capacity: RelayCapacityMedium, Load: RelayLoadBusy, Constrained: true,
	})
	if caps&CapSubnetGateway == 0 || caps&CapOSLinux == 0 {
		t.Fatal("写入 Peer Relay 元数据不能破坏其它能力位")
	}
	got := DecodePeerRelayMeta(caps)
	if got == nil || got.Capacity != RelayCapacityMedium || got.Load != RelayLoadBusy || !got.Constrained {
		t.Fatalf("解码元数据不符: %+v", got)
	}
	if IsPeerRelayEligible(caps) {
		t.Fatal("constrained 节点不应作为自动 Peer Relay 候选")
	}
	if !IsPeerRelayEligible(WithPeerRelayMeta(0, PeerRelayMeta{Capacity: RelayCapacityLow, Load: RelayLoadIdle})) {
		t.Fatal("声明 CAP_RELAY 且空闲未受限节点应可用")
	}
	if DecodePeerRelayMeta(CapExitNode) != nil {
		t.Fatal("未声明 CAP_RELAY 应返回 nil")
	}
}

// ---- Phase 5A：Digest-First Gossip ----

func TestGossipDigestWireAndAntiEntropy(t *testing.T) {
	var d GossipDigest
	for i := range d {
		d[i] = byte(i*7 - 3)
	}
	raw, err := d.MarshalMsgpack()
	if err != nil {
		t.Fatal(err)
	}
	if raw[0] != 0xdc || raw[1] != 0 || raw[2] != 0x20 {
		t.Fatalf("摘要应按 32 元素数组编码，实际前缀 % x", raw[:4])
	}
	var back GossipDigest
	if err := back.UnmarshalMsgpack(raw); err != nil || back != d {
		t.Fatalf("摘要编解码不一致: %v", err)
	}
	msg := GossipDigestOnly(d)
	enc, err := msg.Encode()
	if err != nil {
		t.Fatal(err)
	}
	dec, err := DecodeGossip(enc)
	if err != nil || dec.Digest == nil || *dec.Digest != d || dec.NeedSync != nil {
		t.Fatalf("digest-only 解码不符: %+v err=%v", dec, err)
	}
	// 不设置新字段时不应出现额外键，与旧版编码兼容。
	plain := &GossipMessage{Descriptors: []NodeDescriptor{}}
	plainEnc, err := plain.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(plainEnc, []byte("digest")) || bytes.Contains(plainEnc, []byte("need_sync")) {
		t.Fatal("未启用反熵时不应编码 digest/need_sync 字段")
	}

	identA, _ := LoadOrCreateIdentity(t.TempDir())
	identB, _ := LoadOrCreateIdentity(t.TempDir())
	gA, _ := NewGossip(identA, "10.97.0.1")
	gB, _ := NewGossip(identB, "10.97.0.2")
	// 初始 LSDB 各自只有自己 → 摘要不同 → A 收到 B 的摘要应回复快照请求。
	digestOnly, _ := GossipDigestOnly(gB.Digest()).Encode()
	_, react, err := gA.OnGossipReaction(identB.NodeID, digestOnly)
	if err != nil || react.Reply == nil || react.Reply.NeedSync == nil || !*react.Reply.NeedSync {
		t.Fatalf("摘要不一致应请求快照: react=%+v err=%v", react, err)
	}
	// A 把同步请求发给 B → B 应回送全量快照。
	reqBytes, _ := react.Reply.Encode()
	_, reactB, err := gB.OnGossipReaction(identA.NodeID, reqBytes)
	if err != nil || !reactB.SendSnapshot {
		t.Fatalf("need_sync 应触发发送快照: react=%+v err=%v", reactB, err)
	}
	// A 收到 B 快照后，再发 digest-only 应命中一致并跳过。
	snap, _ := gB.GossipMessageBytes()
	if _, err := gA.OnGossip(identB.NodeID, snap); err != nil {
		t.Fatal(err)
	}
	// B 也要有 A 的描述符才能双方一致。
	snapA, _ := gA.GossipMessageBytes()
	if _, err := gB.OnGossip(identA.NodeID, snapA); err != nil {
		t.Fatal(err)
	}
	digestA, _ := GossipDigestOnly(gA.Digest()).Encode()
	_, react2, err := gB.OnGossipReaction(identA.NodeID, digestA)
	if err != nil || !react2.Matched || react2.Reply != nil || react2.SendSnapshot {
		t.Fatalf("摘要一致应直接跳过: %+v err=%v", react2, err)
	}
	if gB.DigestMatched() == 0 {
		t.Fatal("应记录摘要命中计数")
	}
}

// ---- Phase 1：DPLPMTUD + PMTU 线速 + MSS/PTB ----

func TestDplpmtudLadderAckTimeoutEmsgsize(t *testing.T) {
	key := PmtuKey{Peer: testNode(1), PathKind: PmtuPathDirect, AddrFamily: PmtuFamilyV4, NetGen: 1}
	m := NewDplpmtudMachine(key, DefaultPmtuConfig())
	now := uint64(1000)
	// 第一探针应 >1280 阶梯（1320），连续 ack 推到 max。
	seen := map[uint16]bool{}
	act, ok := m.NextProbe(now)
	if !ok || act.ProbeMTU != 1320 {
		t.Fatalf("首个 V4 探针应为 1320，实际 %+v ok=%v", act, ok)
	}
	for ok {
		seen[act.ProbeMTU] = true
		if !m.OnProbeAck(act.Nonce, act.ProbeMTU, now) {
			t.Fatalf("合法 ack 应接受: %+v", act)
		}
		now += 100
		act, ok = m.NextProbe(now)
	}
	if m.EffectiveMTU() != PmtuMax || m.State() != PmtuStateSearchComplete {
		t.Fatalf("全部 ack 后应达 max，实际 mtu=%d state=%s", m.EffectiveMTU(), m.State())
	}
	if !seen[1384] {
		t.Fatal("应探测到 1384")
	}
	// 伪造 nonce 必须拒绝。
	m2 := NewDplpmtudMachine(key, DefaultPmtuConfig())
	act2, _ := m2.NextProbe(now)
	if m2.OnProbeAck(act2.Nonce^1, act2.ProbeMTU, now) {
		t.Fatal("错误 nonce 不应被接受")
	}
	// 连续 max_probes 超时应回退并设置上界。
	for i := uint32(0); i < PmtuMaxProbes; i++ {
		m2.NextProbe(now)
		now += PmtuProbeTimeoutMS + 1
		m2.OnProbeTimeout(now)
	}
	if m2.EffectiveMTU() != 1280 || m2.State() != PmtuStateSearchComplete {
		t.Fatalf("1320 失败后应回退到 base 1280 并 search_complete，实际 mtu=%d state=%s", m2.EffectiveMTU(), m2.State())
	}
	// EMSGSIZE 回退到上界以下。
	m3 := NewDplpmtudMachine(key, DefaultPmtuConfig())
	m3.OnEmsgsize(1320, now)
	if m3.EffectiveMTU() != 1280 || m3.State() != PmtuStateSearching {
		t.Fatalf("EMSGSIZE(1320) 应保留 1280 并进入 Searching 验证，实际 mtu=%d state=%s", m3.EffectiveMTU(), m3.State())
	}
	// 验证 1280 也失败时继续回退到 1200。
	now += 10
	verify, ok := m3.NextProbe(now)
	if !ok || verify.ProbeMTU != 1280 {
		t.Fatalf("应验证当前 effective 1280，实际 %+v", verify)
	}
	m3.OnEmsgsize(verify.ProbeMTU, now+1)
	if m3.EffectiveMTU() != 1240 || m3.State() != PmtuStateSearching {
		t.Fatalf("1280 失败应退到阶梯下一档 1240，实际 mtu=%d state=%s", m3.EffectiveMTU(), m3.State())
	}
	// 1240 继续失败 → 落到 MIN_PMTU_V4 1200 并立即探测；1200 也失败才进入 Error。
	p1240, ok := m3.NextProbe(now + 1)
	if !ok || p1240.ProbeMTU != 1240 {
		t.Fatalf("应验证 1240，实际 %+v", p1240)
	}
	m3.OnEmsgsize(1240, now+2)
	if m3.EffectiveMTU() != PmtuMinV4 || m3.State() != PmtuStateSearching {
		t.Fatalf("1240 失败应退到 MIN_PMTU_V4 并 Searching，实际 mtu=%d state=%s", m3.EffectiveMTU(), m3.State())
	}
	p1200, ok := m3.NextProbe(now + 2)
	if !ok || p1200.ProbeMTU != PmtuMinV4 {
		t.Fatalf("应验证下限 1200，实际 %+v", p1200)
	}
	m3.OnEmsgsize(PmtuMinV4, now+3)
	if m3.State() != PmtuStateError {
		t.Fatalf("下限 1200 也失败应进入 Error，实际 %s", m3.State())
	}
	if m3.EmsgsizeCount() != 4 {
		t.Fatalf("EMSGSIZE 计数应累计 4 次，实际 %d", m3.EmsgsizeCount())
	}
}

// 确认不会在阶梯空档生成 1 字节递增探针：上界 1240 且当前 1200 时应停止而不是探 1239。
func TestPmtuNextCandidateNoOneByteOscillation(t *testing.T) {
	key := PmtuKey{Peer: testNode(2), PathKind: PmtuPathDirect, AddrFamily: PmtuFamilyV4, NetGen: 1}
	m := NewDplpmtudMachine(key, DefaultPmtuConfig())
	now := uint64(1000)
	m.OnEmsgsize(1240, now) // effective 1200, upper bound 1240, Searching
	if m.EffectiveMTU() != PmtuMinV4 || m.State() != PmtuStateSearching {
		t.Fatalf("前置状态不符: mtu=%d state=%s", m.EffectiveMTU(), m.State())
	}
	act, ok := m.NextProbe(now)
	if !ok || act.ProbeMTU != PmtuMinV4 {
		t.Fatalf("应立即验证下限 1200，实际 %+v", act)
	}
	if !m.OnProbeAck(act.Nonce, act.ProbeMTU, now+10) {
		t.Fatal("1200 ACK 应被接受")
	}
	if m.State() != PmtuStateSearchComplete {
		t.Fatalf("阶梯空档不应继续升探，实际 state=%s", m.State())
	}
	if act, ok := m.NextProbe(now + 20); ok {
		t.Fatalf("不应生成 1239 等 1 字节探针，实际 %+v", act)
	}
}

func TestPmtuWireRoundTripAndAuth(t *testing.T) {
	var netID, psk [32]byte
	netID[0], psk[1] = 7, 9
	key := DerivePmtuProbeKey(netID, psk)
	src, dst := testNode(1), testNode(2)
	frame, ok := EncodePmtuProbeRequest(key, src, dst, 1384, 0x1122334455667788)
	if !ok {
		t.Fatal("构造请求失败")
	}
	f, err := Decode(frame)
	if err != nil {
		t.Fatal(err)
	}
	if f.Type != MsgUdpProbe || len(f.Payload) != int(1384)+TagLen {
		t.Fatalf("请求应为满长度 UdpProbe: type=%v len=%d", f.Type, len(f.Payload))
	}
	msg, ok := DecodePmtuProbe(f.Payload)
	if !ok || msg.Kind != PmtuKindRequest || msg.ProbeMTU != 1384 || msg.Nonce != 0x1122334455667788 {
		t.Fatalf("解析请求不符: %+v", msg)
	}
	if !VerifyPmtuProbe(key, src, dst, msg) {
		t.Fatal("合法请求 MAC 校验失败")
	}
	if VerifyPmtuProbe(key, dst, src, msg) {
		t.Fatal("方向互换后 MAC 不应通过")
	}
	replyFrame, _ := EncodePmtuProbeReply(key, dst, src, 1384, msg.Nonce)
	rf, _ := Decode(replyFrame)
	if len(rf.Payload) != PmtuHeaderLen {
		t.Fatalf("应答应为轻量 31B，实际 %d", len(rf.Payload))
	}
	reply, ok := DecodePmtuProbe(rf.Payload)
	if !ok || !VerifyPmtuProbe(key, dst, src, reply) {
		t.Fatal("应答解码/验签失败")
	}
	if VerifyPmtuProbe(DerivePmtuProbeKey(netID, [32]byte{1}), dst, src, reply) {
		t.Fatal("错误 PSK 不应通过")
	}
}

func TestPmtuTableEffectiveAndSnapshots(t *testing.T) {
	key := DerivePmtuProbeKey([32]byte{1}, [32]byte{2})
	table := NewPmtuTable(DefaultPmtuConfig(), key)
	peer := testNode(3)
	if table.EffectiveMTU(peer) != PmtuMax {
		t.Fatal("未追踪对端应回退 max_mtu")
	}
	table.EnsurePath(PmtuKey{Peer: peer, PathKind: PmtuPathDirect, AddrFamily: PmtuFamilyV4, NetGen: 1})
	now := uint64(100)
	act, ok := table.NextProbe(peer, now)
	if !ok || !table.OnProbeAck(peer, act.Nonce, act.ProbeMTU, now+50) {
		t.Fatal("探针 ack 失败")
	}
	if table.EffectiveMTU(peer) != 1320 {
		t.Fatalf("ack 后有效 MTU 应为 1320，实际 %d", table.EffectiveMTU(peer))
	}
	snaps := table.Snapshots()
	if len(snaps) != 1 || snaps[0].EffectiveMTU != 1320 || snaps[0].PathKind != "direct" {
		t.Fatalf("快照不符: %+v", snaps)
	}
}

func TestPMTUFeedbackPTBAndMSSClamp(t *testing.T) {
	// 构造带 DF 的 1400B IPv4 包。
	pkt := make([]byte, 1400)
	pkt[0] = 0x45
	binary.BigEndian.PutUint16(pkt[2:4], 1400)
	pkt[6] = 0x40
	pkt[8] = 64
	pkt[9] = 6
	copy(pkt[12:16], net.ParseIP("10.97.0.1").To4())
	copy(pkt[16:20], net.ParseIP("10.97.0.2").To4())
	ihl := 20
	pkt[ihl+12] = 0x80 // data offset 32B（20 + 12 选项）
	pkt[ihl+13] = 0x02 // SYN
	// MSS option kind=2 len=4 value=1460
	pkt[ihl+20], pkt[ihl+21], pkt[ihl+22], pkt[ihl+23] = 2, 4, 0x05, 0xb4
	if !OutboundExceedsPMTU(pkt, 1384) {
		t.Fatal("DF 1400B 应判定超过 1384")
	}
	ptb := BuildPTBForPacket(pkt, 1384)
	if len(ptb) < 28 || ptb[0]>>4 != 4 || ptb[9] != 1 || ptb[20] != 3 || ptb[21] != 4 {
		t.Fatalf("ICMPv4 PTB 头不符: %+v", ptb)
	}
	if got := binary.BigEndian.Uint16(ptb[26:28]); got != 1384 {
		t.Fatalf("PTB MTU 应为 1384，实际 %d", got)
	}
	if ipv4HeaderChecksum(ptb[:20]) != 0 {
		t.Fatal("PTB IPv4 头校验和错误")
	}
	// 去掉 DF 不应触发 PTB。
	pkt[6] = 0
	if OutboundExceedsPMTU(pkt, 1384) {
		t.Fatal("非 DF 包不应触发 PTB")
	}

	// MSS 钳制：1320 -> v4 MSS 1280。
	small := make([]byte, 60)
	small[0] = 0x45
	binary.BigEndian.PutUint16(small[2:4], uint16(len(small)))
	small[9] = 6
	copy(small[12:16], net.ParseIP("10.97.0.1").To4())
	copy(small[16:20], net.ParseIP("10.97.0.2").To4())
	small[20+12] = 0x60 // 24B header
	small[20+13] = 0x02
	small[20+20], small[20+21], small[20+22], small[20+23] = 2, 4, 0x05, 0xb4
	got, changed := ClampTCPMSS(small, MSSForMTU(1320, false))
	if !changed || binary.BigEndian.Uint16(got[42:44]) != 1280 {
		t.Fatalf("MSS 应钳制到 1280，实际 %d changed=%v", binary.BigEndian.Uint16(got[42:44]), changed)
	}
	// 超 MTU 的出站包应返回 PTB 且不放行。
	pkt[6] = 0x40
	ptb2, allow, _ := ApplyOutboundPMTUFeedback(pkt, 1384, true)
	if allow || ptb2 == nil {
		t.Fatal("超 MTU DF 包应丢弃并生成 PTB")
	}
	// IPv6 PTB 基本结构。
	v6 := make([]byte, 1300)
	v6[0] = 0x60
	binary.BigEndian.PutUint16(v6[4:6], 1260)
	v6[6] = 6
	copy(v6[8:24], net.ParseIP("fd00::1").To16())
	copy(v6[24:40], net.ParseIP("fd00::2").To16())
	ptb6 := BuildPTBForPacket(v6, 1200)
	if len(ptb6) < 48 || ptb6[6] != 58 || ptb6[40] != 2 || ptb6[41] != 0 {
		t.Fatalf("ICMPv6 PTB 头不符")
	}
	if binary.BigEndian.Uint32(ptb6[44:48]) != 1200 {
		t.Fatal("ICMPv6 PTB MTU 应为 1200")
	}
}

// ---- Phase 2：认证重绑定 ----

func TestRebindControllerAndHints(t *testing.T) {
	hints := NewUnauthSrcHints()
	oldAddr := &net.UDPAddr{IP: net.IPv4(1, 2, 3, 4), Port: 1000}
	newAddr := &net.UDPAddr{IP: net.IPv4(1, 2, 3, 4), Port: 2000}
	peer := testNode(5)
	for i := 0; i < MaxUnauthHints+10; i++ {
		hints.Record(peer, uint64(i), &net.UDPAddr{IP: net.IPv4(1, 2, 3, 4), Port: 1000 + i})
	}
	if hints.Len() != MaxUnauthHints {
		t.Fatalf("未认证提示上限应为 %d，实际 %d", MaxUnauthHints, hints.Len())
	}
	if hints.Take(peer, 0) != nil {
		t.Fatal("超出上限的最旧提示应被淘汰")
	}
	hints = NewUnauthSrcHints()
	hints.Record(peer, 42, newAddr)
	if got := hints.Take(peer, 42); got == nil || got.Port != 2000 {
		t.Fatal("应按 (peer,counter) 取回候选地址")
	}
	if hints.Take(peer, 42) != nil {
		t.Fatal("提示只能消费一次")
	}

	key := DeriveRebindingKey([32]byte{1}, [32]byte{2})
	c := NewRebindingController(key)
	nonce, ok := c.OnAuthenticatedObservation(peer, oldAddr, newAddr, 1000)
	if !ok {
		t.Fatal("应发起挑战")
	}
	if _, ok := c.OnAuthenticatedObservation(peer, oldAddr, newAddr, 1500); ok {
		t.Fatal("1s 间隔内应限速")
	}
	if c.OnChallengeResponse(peer, nonce, &net.UDPAddr{IP: net.IPv4(1, 2, 3, 4), Port: 2001}, 2000) != nil {
		t.Fatal("候选地址不匹配必须拒绝")
	}
	if c.OnChallengeResponse(peer, nonce^1, newAddr, 2000) != nil {
		t.Fatal("nonce 不匹配必须拒绝")
	}
	mig := c.OnChallengeResponse(peer, nonce, newAddr, 2000)
	if mig == nil || mig.NewAddr.Port != 2000 || mig.DrainUntilMS != 2000+RebindDrainMS {
		t.Fatalf("合法响应应迁移: %+v", mig)
	}
	m := c.Metrics()
	if m.MigrationsSucceeded != 1 || m.ForgedRejected == 0 {
		t.Fatalf("指标不符: %+v", m)
	}

	// 线速 MAC 与方向绑定。
	frame, ok := EncodeRebindFrame(key, RebindKindChallenge, testNode(1), testNode(2), 0xaabb)
	if !ok {
		t.Fatal("编码失败")
	}
	f, _ := Decode(frame)
	msg, ok := DecodeRebindMsg(f.Payload)
	if !ok || !VerifyRebindMsg(key, testNode(1), testNode(2), msg) {
		t.Fatal("MRBD 验签失败")
	}
	if VerifyRebindMsg(key, testNode(2), testNode(1), msg) {
		t.Fatal("方向互换不应通过")
	}
}

func TestHubDoesNotSwitchDirectOnUnauthenticatedSource(t *testing.T) {
	h := newRxTestHub()
	peer := testNode(0x77)
	oldAddr := udpAddr(41001)
	newAddr := udpAddr(41002)
	h.peers[oldAddr.String()] = &hubLink{hub: h, addr: oldAddr, rx: make(chan []byte, 4), nodeID: peer}
	h.byNode[peer] = h.peers[oldAddr.String()]
	var hintedAddr *net.UDPAddr
	var hintedCounter uint64
	h.SetUnauthHintHandler(func(_ NodeID, counter uint64, addr *net.UDPAddr) {
		hintedCounter = counter
		hintedAddr = addr
	})
	frame := &Frame{Version: WireVersionV2, Type: MsgData, Src: peer, Dst: testNode(1), Counter: 99, Payload: []byte("cipher")}
	raw, _ := frame.Encode()
	h.observeDatagram(newAddr, raw)
	if hintedAddr == nil || hintedAddr.Port != newAddr.Port || hintedCounter != 99 {
		t.Fatalf("应记录未认证候选提示: addr=%v counter=%d", hintedAddr, hintedCounter)
	}
	if h.byNode[peer].addr.String() != oldAddr.String() {
		t.Fatal("未认证源地址绝不能直接改写活跃直连链路")
	}
	if _, exists := h.peers[newAddr.String()]; exists {
		t.Fatal("未认证新地址不应新建直连链路")
	}
	if len(h.byNode[peer].rx) != 1 {
		t.Fatal("帧应进入既有链路等待 AEAD 认证")
	}
}

// ---- Phase 4：DRR QoS 队列 ----

func TestQosQueueDRRAndControlHeadroom(t *testing.T) {
	q := NewQosQueue(DefaultQosQueueConfig())
	for i := 0; i < 20; i++ {
		q.Push(QoSClassControl, make([]byte, 100))
	}
	q.Push(QoSClassInteractive, make([]byte, 1000))
	q.Push(QoSClassBulk, make([]byte, 4000))
	q.Push(QoSClassBulk, make([]byte, 4000))
	// Control 连发上限 16 后应让位给数据。
	for i := 0; i < QosControlBurstCap; i++ {
		f, ok := q.Pop()
		if !ok || len(f) != 100 {
			t.Fatalf("第 %d 帧应为 control(100B)", i)
		}
	}
	f, _ := q.Pop()
	if len(f) != 1000 {
		t.Fatalf("让位后应优先 interactive(1000B)，实际 %d", len(f))
	}
	// 数据帧让位后 control 可继续享受下一轮 16 帧突发。
	f, _ = q.Pop()
	if len(f) != 100 {
		t.Fatalf("让位后应恢复 control 优先，实际 %d", len(f))
	}
	// 独立的 interactive/bulk DRR 队列：quantum 2:1 且避免饿死。
	qd := NewQosQueue(DefaultQosQueueConfig())
	qd.Push(QoSClassInteractive, make([]byte, 1000))
	qd.Push(QoSClassBulk, make([]byte, 4000))
	qd.Push(QoSClassBulk, make([]byte, 4000))
	if f, _ := qd.Pop(); len(f) != 1000 {
		t.Fatalf("DRR 首帧应 interactive(1000B)，实际 %d", len(f))
	}
	if f, _ := qd.Pop(); len(f) != 4000 {
		t.Fatalf("DRR 下一轮应轮到 bulk(4000B)，实际 %d", len(f))
	}
	if f, _ := qd.Pop(); len(f) != 4000 {
		t.Fatalf("DRR 应继续发第二个 bulk(4000B)，实际 %d", len(f))
	}
	if f, ok := qd.Pop(); ok || f != nil {
		t.Fatal("队列耗尽后应返回空")
	}
	// 控制队列超预留且非空应丢帧计数。
	q2 := NewQosQueue(DefaultQosQueueConfig())
	for i := 0; i < 2000; i++ {
		q2.Push(QoSClassControl, make([]byte, 100))
	}
	if q2.Drops()[0] == 0 {
		t.Fatal("控制队列超预留应丢帧并计数")
	}
	if q2.HighWaterBytes() < QosDefaultControlReserveBytes-1024 {
		t.Fatalf("高水位统计应更新，实际 %d", q2.HighWaterBytes())
	}
}

// ---- Phase 3：路径偏好/防抖 ----

func TestPathPreferenceAndAntiFlapping(t *testing.T) {
	dst := testNode(9)
	direct := PathID{Direct: true, Peer: testNode(1)}
	relay := PathID{Direct: false, Peer: testNode(2)}
	pm := NewPathManager(AntiFlappingPathConfig(PathPreferenceBalanced))
	pm.NowMS = 1000
	pm.SetCandidates(dst, []PathID{direct, relay})
	// direct 延迟更低但吞吐一般；relay 延迟略高但 goodput 极高。
	pm.ApplyQoS(dst, direct.Peer, PathQos{RTTMinMS: 60, RTTEwmaMS: 72, RTTP95MS: 85, JitterMS: 3, LossRate: 0.001, Samples: 10, GoodputBps: 1_000_000})
	pm.ApplyQoS(dst, relay.Peer, PathQos{RTTMinMS: 60, RTTEwmaMS: 66, RTTP95MS: 72, JitterMS: 3, LossRate: 0.001, Samples: 10, GoodputBps: 100_000_000})
	if r := pm.Reevaluate(dst); r == nil || r.To != direct {
		t.Fatalf("初始 balanced 应选低延迟 direct: %+v", r)
	}
	// 切到高吞吐偏好：relay 的 goodput 奖励使其更优；防抖需连续 2 样本确认。
	pm.Cfg = AntiFlappingPathConfig(PathPreferenceHighThroughput)
	pm.NowMS = 5000
	if r := pm.Reevaluate(dst); r != nil {
		t.Fatalf("首次候选不应立即切换（需连续 2 样本确认）: %+v", r)
	}
	pm.NowMS = 9000
	if r := pm.Reevaluate(dst); r == nil || r.To != relay {
		t.Fatalf("高吞吐偏好确认后应切到 relay: %+v", r)
	}
	// 高吞吐偏好应给 goodput 奖励：同样延迟下高 goodput 代价更低。
	a := &PathCandidate{Path: relay, Qos: &PathQos{Samples: 5, RTTMinMS: 100, RTTEwmaMS: 100, RTTP95MS: 100, GoodputBps: 1_000_000}}
	b := &PathCandidate{Path: relay, Qos: &PathQos{Samples: 5, RTTMinMS: 100, RTTEwmaMS: 100, RTTP95MS: 100, GoodputBps: 20_000_000}}
	if b.ScoreWithPreference(PathPreferenceHighThroughput) >= a.ScoreWithPreference(PathPreferenceHighThroughput) {
		t.Fatal("高吞吐偏好下高 goodput 代价应更低")
	}
	// 中继容量拒绝率应增加中继惩罚并可触发重评切换（切回 balanced 后 relay 不再最优）。
	pm.Cfg = AntiFlappingPathConfig(PathPreferenceBalanced)
	pm.Cfg.MinDwellMS = 0
	pm.Cfg.ConfirmSamples = 1
	pm.NowMS = 20000
	if switches := pm.UpdateRelayCapacity(relay.Peer, 200, 1.0); len(switches) == 0 || switches[0].To != direct {
		t.Fatalf("中继拥塞惩罚应触发切换回 direct: %+v", switches)
	}
	if sum := pm.DecisionSummary(dst); sum == nil || sum.Active == nil {
		t.Fatal("决策摘要应可用")
	}
}

func TestAdaptivePingInterval(t *testing.T) {
	if AdaptivePingInterval(0, false) != time.Second ||
		AdaptivePingInterval(20*time.Second, false) != 2*time.Second ||
		AdaptivePingInterval(120*time.Second, false) != 5*time.Second {
		t.Fatal("桌面自适应探活间隔不符")
	}
	if AdaptivePingInterval(0, true) != 10*time.Second ||
		AdaptivePingInterval(120*time.Second, true) != 25*time.Second {
		t.Fatal("省电自适应探活间隔不符")
	}
}

func TestPunchBudgetTwoLevelTokenBucket(t *testing.T) {
	b := NewPunchBudget()
	peerA, peerB := testNode(1), testNode(2)
	allowed := 0
	for i := 0; i < PunchBudgetPeerPPS+50; i++ {
		if b.Allow(peerA, 1000) {
			allowed++
		}
	}
	if allowed != PunchBudgetPeerPPS {
		t.Fatalf("单对端瞬时容量应限制在 %d，实际 %d", PunchBudgetPeerPPS, allowed)
	}
	if _, rejected := b.Stats(); rejected != 50 {
		t.Fatalf("拒绝计数应为 50，实际 %d", rejected)
	}
	// 经过 1s 桶应补充约 200 令牌。
	allowed = 0
	for i := 0; i < 500; i++ {
		if b.Allow(peerA, 2000) {
			allowed++
		}
	}
	if allowed < PunchBudgetPeerPPS-2 || allowed > PunchBudgetPeerPPS+2 {
		t.Fatalf("1s 后应恢复约 %d 令牌，实际 %d", PunchBudgetPeerPPS, allowed)
	}
	// 全局预算：多个对端同时打洞不得突破 600pps。
	b2 := NewPunchBudget()
	total := 0
	for p := 0; p < 10; p++ {
		id := testNode(byte(10 + p))
		for i := 0; i < 150; i++ {
			if b2.Allow(id, 1000) {
				total++
			}
		}
	}
	if total > PunchBudgetGlobalPPS || total < PunchBudgetGlobalPPS-5 {
		t.Fatalf("全局瞬时容量应约 %d，实际 %d", PunchBudgetGlobalPPS, total)
	}
	b2.SetPowerSaving(true)
	eco := 0
	for i := 0; i < 200; i++ {
		if b2.Allow(peerB, 5000) {
			eco++
		}
	}
	if eco > PunchBudgetEcoPeer {
		t.Fatalf("省电档单对端不应超过 %d，实际 %d", PunchBudgetEcoPeer, eco)
	}
	b2.ResetPeer(peerB)
	if !b2.Allow(peerB, 5001) {
		t.Fatal("ResetPeer 后应立即有权重新发送")
	}
}

func TestConfigNewDefaults(t *testing.T) {
	var cfg Config
	if !cfg.PMTUProbeActive() || !cfg.TCPMSSClampActive() {
		t.Fatal("PMTU/MSS 默认应开启")
	}
	off := false
	cfg.PMTUProbeEnabled = &off
	if cfg.PMTUProbeActive() {
		t.Fatal("显式关闭应生效")
	}
	if ParsePathPreference("low_latency") != PathPreferenceLowLatency ||
		ParsePathPreference("unknown") != PathPreferenceBalanced {
		t.Fatal("路径偏好解析不符")
	}
}

// ---- Phase 5B：DenseDijkstra 与参考实现等价 ----

func TestDenseDijkstraMatchesReferenceRandomGraphs(t *testing.T) {
	rng := rand.New(rand.NewSource(20261221))
	for trial := 0; trial < 40; trial++ {
		n := 4 + rng.Intn(10)
		ids := make([]NodeID, n)
		for i := range ids {
			ids[i] = testNode(byte(i + 1))
		}
		descs := make(map[NodeID]NodeDescriptor, n)
		// 非对称随机有向图（每个节点随机连若干邻居，权重唯一扰动减少平局）。
		for i := 0; i < n; i++ {
			d := NodeDescriptor{NodeID: ids[i], Seq: 1}
			for j := 0; j < n; j++ {
				if i == j || rng.Intn(100) >= 42 {
					continue
				}
				rtt := uint32(5 + rng.Intn(120))
				loss := float64(rng.Intn(4)) * 0.05
				var minP, jitP *uint32
				if rng.Intn(2) == 0 {
					v := rtt - uint32(rng.Intn(int(rtt)))
					minP = &v
				}
				if rng.Intn(2) == 0 {
					v := uint32(rng.Intn(15))
					jitP = &v
				}
				d.Neighbors = append(d.Neighbors, NeighborEntry{NodeID: ids[j], RTTMS: rtt, LossRate: loss, RTTMinMS: minP, JitterMS: jitP})
			}
			descs[ids[i]] = d
		}
		self := ids[0]
		got := computeRouteTable(self, descs, 1)
		want := computeRouteTableReference(self, descs, 1)
		if len(got.Routes) != len(want.Routes) {
			t.Fatalf("trial %d 路由数量不等: got %d want %d", trial, len(got.Routes), len(want.Routes))
		}
		for dst, w := range want.Routes {
			g, ok := got.Decision(dst)
			if !ok {
				t.Fatalf("trial %d 缺少目的 %v 路由", trial, dst[:2])
			}
			if g.Primary != w.Primary || g.Hops != w.Hops || g.HasBackup != w.HasBackup || (g.HasBackup && g.Backup != w.Backup) {
				t.Fatalf("trial %d dst %v 不一致: got %+v want %+v", trial, dst[:2], g, w)
			}
			if math.Abs(g.Cost-w.Cost) > 1e-6 || (w.HasBackup && math.Abs(g.BackupCost-w.BackupCost) > 1e-6) {
				t.Fatalf("trial %d dst %v 代价不一致: got %+v want %+v", trial, dst[:2], g, w)
			}
		}
	}
}
