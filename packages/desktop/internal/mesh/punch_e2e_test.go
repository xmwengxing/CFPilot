//go:build mesh

package mesh

// 打洞升级的端到端用例：真实 UDP socket + 真实 UdpHub，不用内存链路替身。
//
// 单元用例只验证 probeTargets / directProbeTargets 的返回值；这里验证 beginProbe
// 真的照这个顺序发、对称映射时真的一个 Host 包都不发，以及同一条信令经房间（WSS）
// 与 UDP 观察通道双路径到达时只回一次包。真机矩阵见 E2E_TEST.md「真机打洞验收」。

import (
	"context"
	"net"
	"testing"
	"time"
)

// listenPunchSink 起一个只收包的 IPv4 回环地址，代表对端的一个候选。
func listenPunchSink(t *testing.T) *net.UDPConn {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// readPunchWithin 在窗口内读一帧打洞信令；超时返回 nil（用于断言「不该有包」）。
func readPunchWithin(t *testing.T, conn *net.UDPConn, within time.Duration) *PunchMessage {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(within))
	buf := make([]byte, MaxFrame)
	n, _, err := conn.ReadFromUDP(buf)
	if err != nil {
		return nil
	}
	frame, err := Decode(buf[:n])
	if err != nil {
		return nil
	}
	msg, err := DecodePunchMessage(frame.Payload)
	if err != nil {
		return nil
	}
	return msg
}

// newProbeLifecycle 组装一个只差 NAT 判定的打洞现场：中继腿已建立、socket 已就绪。
func newProbeLifecycle(t *testing.T, natType string) (*meshLifecycle, *UdpHub, NodeID) {
	t.Helper()
	hub, err := NewUdpHub("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = hub.Close() })
	ctx, cancel := context.WithCancel(t.Context())
	lc := &meshLifecycle{
		cfg:    Config{NodeID: NodeID{1, 2, 3, 4, 5, 6, 7, 8}, Listen: "127.0.0.1:0"},
		hub:    hub,
		links:  make(map[NodeID]PeerLink),
		runCtx: ctx,
	}
	peer := NodeID{8, 7, 6, 5, 4, 3, 2, 1}
	lc.links[peer] = &fakeRelayLink{relayed: true}
	lc.natMu.Lock()
	lc.nat = NatAssessment{Type: natType}
	lc.natMu.Unlock()
	t.Cleanup(func() {
		cancel()
		lc.wg.Wait()
	})
	return lc, hub, peer
}

func candidateToSink(conn *net.UDPConn, kind CandidateKind) Candidate {
	port := uint16(conn.LocalAddr().(*net.UDPAddr).Port)
	return Candidate{Addr: NewV4Addr([4]byte{127, 0, 0, 1}, port), Kind: kind}
}

// 本机判成对称映射时只打对端的公网反射地址：Host 候选一个包都不发。
// 打 Host 会额外消耗本端下一批外部端口，把两端的端口偏差一起推走。
func TestBeginProbeSymmetricNatOnlyProbesReflexive(t *testing.T) {
	lc, _, peer := newProbeLifecycle(t, "NAT4")
	hostSink := listenPunchSink(t)
	reflexiveSink := listenPunchSink(t)
	cands := []Candidate{
		candidateToSink(hostSink, CandidateHost),
		candidateToSink(reflexiveSink, CandidateServerReflexive),
	}
	lc.beginProbe(peer, cands, 21)

	probe := readPunchWithin(t, reflexiveSink, 2*time.Second)
	if probe == nil || probe.PunchProbe == nil || probe.PunchProbe.Nonce != 21 {
		t.Fatalf("反射候选未收到当轮探针: %+v", probe)
	}
	if got := readPunchWithin(t, hostSink, 300*time.Millisecond); got != nil {
		t.Fatalf("对称映射不应向 Host 候选发探针，收到 %+v", got)
	}
	// 回环地址不是公网反射地址，所以 kind 停在 stun 而不是 port-predict；
	// 这里只断言探测窗口已开，kind 由 probeKind 的单元用例覆盖。
	if state, _ := lc.punchState(peer); state != "probing" {
		t.Fatalf("探测窗口未开，状态 %q", state)
	}
}

// 锥形映射（有稳定反射地址）时反射候选优先、Host 候选也要打：
// 两条路都可能命中，先打反射是为了不浪费对称侧的端口窗口。
func TestBeginProbeConicalNatProbesReflexiveAndHost(t *testing.T) {
	lc, _, peer := newProbeLifecycle(t, "NAT3")
	hostSink := listenPunchSink(t)
	reflexiveSink := listenPunchSink(t)
	cands := []Candidate{
		candidateToSink(hostSink, CandidateHost),
		candidateToSink(reflexiveSink, CandidateServerReflexive),
	}
	lc.beginProbe(peer, cands, 22)

	if probe := readPunchWithin(t, reflexiveSink, 2*time.Second); probe == nil || probe.PunchProbe == nil {
		t.Fatalf("反射候选未收到探针: %+v", probe)
	}
	if probe := readPunchWithin(t, hostSink, 2*time.Second); probe == nil || probe.PunchProbe == nil {
		t.Fatalf("锥形映射下 Host 候选也应收到探针: %+v", probe)
	}
}

// 同一条 PunchRequest 同时从房间（WSS，remote=nil）和 UDP 观察通道（源地址是中继）
// 到达时只回一次包：重复回包会让双方把对方的重复请求当成新一轮探测。
func TestPunchRequestDedupedAcrossRoomAndHubChannels(t *testing.T) {
	relaySink := listenPunchSink(t)
	relayAddr := relaySink.LocalAddr().(*net.UDPAddr)
	hub, err := NewUdpHub("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	hub.AddRelayAddr(relayAddr)
	lc := &meshLifecycle{
		cfg:    Config{NodeID: NodeID{1}, Listen: "127.0.0.1:0"},
		hub:    hub,
		links:  make(map[NodeID]PeerLink),
		runCtx: context.Background(),
	}
	peer := NodeID{2}
	setupPunchSession(lc, peer)
	link := &fakeRelayLink{relayed: true}
	lc.links[peer] = link
	req := &PunchMessage{PunchReq: &PunchRequest{From: peer, Nonce: 31, Candidates: []Candidate{
		{Addr: NewV4Addr([4]byte{127, 0, 0, 1}, 9), Kind: CandidateHost},
	}}}
	raw, err := (&meshLifecycle{cfg: Config{NodeID: peer}}).encodePunchFrame(lc.cfg.NodeID, req)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := Decode(raw)
	if err != nil {
		t.Fatal(err)
	}
	lc.handlePunch(peer, parsed, nil)       // 房间（WSS）路径
	lc.handlePunch(peer, parsed, relayAddr) // UDP 观察通道：真实源地址是中继
	if len(link.sent) != 1 {
		t.Fatalf("同一 nonce 的双路径请求只应回 1 条，实际 %d 条", len(link.sent))
	}
}
