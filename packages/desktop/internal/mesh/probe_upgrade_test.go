//go:build mesh

package mesh

import (
	"context"
	"net"
	"sync"
	"testing"
	"time"
)

// probePongFrame 构造一条 Pong（不带 ACK_REQ），nonce 与 SendProbe 一致。
func probePongFrame(t *testing.T, self, peer NodeID, nonce uint64) []byte {
	t.Helper()
	// Pong 与 Ping 载荷同构（都是 PingMsg），只有 ACK_REQ 标志位不同。
	payload, err := EncodePing(&PingMsg{TimestampMS: MonotonicMS(), Nonce: nonce})
	if err != nil {
		t.Fatal(err)
	}
	frame, err := (&Frame{
		Version: WireVersionV2, Type: MsgUdpProbe, Flags: 0, TTL: DefaultTTL,
		Payload: payload, Src: peer, Dst: self, Counter: nonce,
	}).Encode()
	if err != nil {
		t.Fatal(err)
	}
	return frame
}

// TestProbePongSourceIsRecorded 锁住「Pong 的真实来源地址必须被记下」。
//
// 这是「探针证明 UDP 可达」的唯一数据来源：早前 SetProbeHandler 只传帧字节，
// 源地址在这一层被丢弃，于是链路只能永远留在中继上。
func TestProbePongSourceIsRecorded(t *testing.T) {
	hub, err := NewUdpHub("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	self, peer := nodeID(0xA1), nodeID(0xB2)
	tr := NewProbeTracker(hub, self)

	// 发一条探针，拿到它的 nonce（目标不可达也没关系，只为占位）。
	tr.SetPeer(peer, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1})
	nonce, err := tr.SendProbe(context.Background(), peer)
	if err != nil {
		t.Fatal(err)
	}
	if got := tr.PongSource(peer); got != nil {
		t.Fatalf("未收到 Pong 前 PongSource = %v，期望 nil", got)
	}

	from := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 45678}
	if _, err := tr.onProbeFrameFrom(context.Background(), from, probePongFrame(t, self, peer, nonce)); err != nil {
		t.Fatal(err)
	}
	got := tr.PongSource(peer)
	if got == nil || got.Port != from.Port || !got.IP.Equal(from.IP) {
		t.Fatalf("PongSource = %v，期望 %v", got, from)
	}
}

// TestProbeNonceIsUniqueAcrossConcurrentSenders 锁住「nonce 单调唯一」。
//
// 探针有两个发送源（探针循环与降级控制器），可能在同一纳秒对同一 peer 各发一次。
// 旧实现直接取 UnixNano，两次会拿到相同 nonce：第二个 Pong 在待应答窗口里命中
// 「已应答」的那条后 break，被记成迟到应答（stale），现场表现是精确的 50% 丢包。
func TestProbeNonceIsUniqueAcrossConcurrentSenders(t *testing.T) {
	hub, err := NewUdpHub("127.0.0.1:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	peer := nodeID(0xB2)
	tr := NewProbeTracker(hub, nodeID(0xA1))
	tr.SetPeer(peer, &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1})

	// 必须真并发：单 goroutine 顺序调用时 UnixNano 天然递增，测不出问题。
	const senders, rounds = 8, 100
	nonces := make(chan uint64, senders*rounds)
	var wg sync.WaitGroup
	for i := 0; i < senders; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < rounds; j++ {
				nonce, err := tr.SendProbe(context.Background(), peer)
				if err != nil {
					t.Error(err)
					return
				}
				nonces <- nonce
			}
		}()
	}
	wg.Wait()
	close(nonces)

	seen := make(map[uint64]struct{}, senders*rounds)
	for nonce := range nonces {
		if _, dup := seen[nonce]; dup {
			t.Fatalf("并发发送产生的 nonce %d 重复", nonce)
		}
		seen[nonce] = struct{}{}
	}
	if len(seen) != senders*rounds {
		t.Fatalf("收到 %d 个 nonce，期望 %d", len(seen), senders*rounds)
	}
}

// TestUpgradeFromProbePromotesRelayLink 验证「探针证明可达」能把中继腿换成直连。
//
// 场景：打洞打不通（双层 NAT / 对称 NAT），但探针 Pong 能从对端真实地址回来 ——
// 这时链路必须升级，否则明明可以直连却一直绕中继。
func TestUpgradeFromProbePromotesRelayLink(t *testing.T) {
	lifecycle := &meshLifecycle{cfg: lifecycleTestConfig(lifecycleTestIdentity(t, 21), "10.97.0.1"), tunOverride: newLifecycleTestTun()}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	t.Cleanup(func() { stopLifecycleWithin(t, lifecycle) })
	go func() {
		_ = lifecycle.start(ctx, func(dialCtx context.Context) (*WssRoom, error) {
			<-dialCtx.Done()
			return nil, dialCtx.Err()
		})
	}()
	waitLifecycleRunning(t, lifecycle)

	peer := nodeID(0xB2)
	relayAddr := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 9}
	peerAddr := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 2), Port: 51820}
	waitLifecycleRunning(t, lifecycle)
	lifecycle.mu.Lock()
	lifecycle.links[peer] = &hubLink{hub: lifecycle.hub, relayed: true, addr: relayAddr, rx: make(chan []byte, hubQueueSize)}
	lifecycle.mu.Unlock()

	if got := peerTransportName(lifecycleLinks(lifecycle, peer)); got != "relay" {
		t.Fatalf("初始 via = %q，期望 relay", got)
	}
	lifecycle.upgradeFromProbe(peer, peerAddr)
	link := lifecycleLinks(lifecycle, peer)
	if link == nil {
		t.Fatal("升级后链路为空")
	}
	if link.IsRelayed() {
		t.Fatalf("探针证明 %v 可达后链路仍在中继", peerAddr)
	}
	if got := link.PeerAddr(); got == nil || got.Port != peerAddr.Port {
		t.Fatalf("升级后 PeerAddr = %v，期望端口 %d", got, peerAddr.Port)
	}
	// ⚠️ 换链路必须连带重启接收循环。旧循环绑在中继腿上，新直连腿上的帧
	// 没人读，现场症状是 via 显示直连、handshakeOK 恒为 0。
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		lifecycle.mu.Lock()
		loop := lifecycle.recvLoops[peer]
		lifecycle.mu.Unlock()
		if loop != nil && loop.link == link {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("升级直连后接收循环仍绑在旧链路上")
}

// TestUpgradeFromProbeRejectsUnusableSources 验证中继回显与虚拟地址都不会被当成直连。
//
// 中继回显的源地址是 Worker，虚拟地址会被 TUN 送回自己的隧道口 —— 两者都会
// 制造「已直连但 ping 100% 丢」的假象（见 punch_runtime.go 的 MsgHolePunch 注释）。
func TestUpgradeFromProbeRejectsUnusableSources(t *testing.T) {
	lifecycle := &meshLifecycle{cfg: lifecycleTestConfig(lifecycleTestIdentity(t, 22), "10.97.0.1"), tunOverride: newLifecycleTestTun()}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	t.Cleanup(func() { stopLifecycleWithin(t, lifecycle) })
	go func() {
		_ = lifecycle.start(ctx, func(dialCtx context.Context) (*WssRoom, error) {
			<-dialCtx.Done()
			return nil, dialCtx.Err()
		})
	}()
	waitLifecycleRunning(t, lifecycle)

	peer := nodeID(0xB2)
	lifecycle.mu.Lock()
	lifecycle.links[peer] = &hubLink{hub: lifecycle.hub, relayed: true, addr: &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 9}, rx: make(chan []byte, hubQueueSize)}
	lifecycle.mu.Unlock()

	// 虚拟组网地址：必须拒绝。
	lifecycle.upgradeFromProbe(peer, &net.UDPAddr{IP: net.ParseIP("10.97.0.2"), Port: 51820})
	if link := lifecycleLinks(lifecycle, peer); link == nil || !link.IsRelayed() {
		t.Fatal("虚拟组网地址被当成了直连证据")
	}
	// nil 源地址：必须拒绝。
	lifecycle.upgradeFromProbe(peer, nil)
	if link := lifecycleLinks(lifecycle, peer); link == nil || !link.IsRelayed() {
		t.Fatal("nil 源地址被当成了直连证据")
	}
}

// waitLifecycleRunning 等到组网就绪（盲中继连接可以一直挂起，见同包其它用例）。
func waitLifecycleRunning(t *testing.T, m *meshLifecycle) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if m.Status().Running {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("组网未在 2s 内就绪")
}

func lifecycleLinks(m *meshLifecycle, id NodeID) PeerLink {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.links[id]
}
