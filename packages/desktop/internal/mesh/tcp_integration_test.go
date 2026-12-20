//go:build mesh

package mesh

import (
	"context"
	"net"
	"testing"
	"time"
)

// TestMeshTCPDirectConnectsAndCarriesData 验证 TCP 直连能建立并承载隧道包。
//
// 场景：一端开 TCPListen，另一端对该对端设置 TCP=true 主动拨号。
// 全程不经过中继与打洞 —— 这正是 TCP 通路存在的意义：UDP 完全不可用时的回退。
func TestMeshTCPDirectConnectsAndCarriesData(t *testing.T) {
	listenerID, dialerID := lifecycleTestIdentity(t, 31), lifecycleTestIdentity(t, 32)
	// 握手发起方必须是 NodeID 较小的一方（防对称，handshake_fsm.go IsInitiator）。
	// 监听侧靠「读首帧」认人，所以这里让拨号方成为发起方 —— 否则它不会主动发 Init，
	// 监听侧会因 5s 内无首帧而断开，这与上游 accept loop 的行为一致。
	if !lessNodeID(dialerID.NodeID, listenerID.NodeID) {
		listenerID, dialerID = dialerID, listenerID
	}

	listenerCfg := lifecycleTestConfig(listenerID, "10.99.0.1")
	// 端口 0 由内核分配；启动后从监听器取实际端口回填对端配置。
	listenerCfg.TCPListen = "127.0.0.1:0"
	listenerCfg.RelayDomain = ""
	listenerCfg.StunServers = []string{}

	dialerCfg := lifecycleTestConfig(dialerID, "10.99.0.2")
	dialerCfg.RelayDomain = ""
	dialerCfg.StunServers = []string{}

	listenerTun, dialerTun := newLifecycleTestTun(), newLifecycleTestTun()
	listener := &meshLifecycle{cfg: listenerCfg, tunOverride: listenerTun}

	// 监听方不配置对端：它靠 TCP 监听 + 首帧识别来源。
	if err := listener.Start(t.Context()); err != nil {
		t.Fatalf("监听方启动失败: %v", err)
	}
	t.Cleanup(func() { _ = listener.Stop() })

	listener.mu.Lock()
	ln := listener.tcpListen
	listener.mu.Unlock()
	if ln == nil {
		t.Fatal("TCP 监听未启用")
	}
	port := ln.tcpListenPort()
	if port == 0 {
		t.Fatal("TCP 监听端口为 0")
	}

	dialerCfg.Peers = []PeerConfig{{
		NodeID:    listenerID.NodeID,
		Addr:      net.JoinHostPort("127.0.0.1", itoa(port)),
		StaticPub: listenerID.TunnelPub,
		VirtualIP: listenerCfg.VirtualIP,
		TCP:       true,
	}}
	dialer := &meshLifecycle{cfg: dialerCfg, tunOverride: dialerTun}
	if err := dialer.Start(t.Context()); err != nil {
		t.Fatalf("拨号方启动失败: %v", err)
	}
	t.Cleanup(func() { _ = dialer.Stop() })

	// 两端都应把该对端识别为 tcp 且在线。
	waitForMeshPeerTransports(t, listener, dialer, "tcp")

	toListener := v4Packet([4]byte{10, 99, 0, 2}, [4]byte{10, 99, 0, 1})
	toDialer := v4Packet([4]byte{10, 99, 0, 1}, [4]byte{10, 99, 0, 2})
	assertMeshPacket(t, dialerTun, listenerTun, toListener)
	assertMeshPacket(t, listenerTun, dialerTun, toDialer)
}

// TestMeshTCPListenDisabledExplicitly 验证显式关闭 TCPListenEnabled 时不监听 TCP。
func TestMeshTCPListenDisabledExplicitly(t *testing.T) {
	cfg := lifecycleTestConfig(lifecycleTestIdentity(t, 33), "10.99.0.11")
	cfg.RelayDomain = ""
	disabled := false
	cfg.TCPListenEnabled = &disabled
	lifecycle := &meshLifecycle{cfg: cfg, tunOverride: newLifecycleTestTun()}
	if err := lifecycle.Start(t.Context()); err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	t.Cleanup(func() { _ = lifecycle.Stop() })

	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	if lifecycle.tcpListen != nil {
		t.Fatal("显式关闭 TCPListenEnabled 时不应启动 TCP 监听")
	}
}

// TestMeshTCPListenEnabledByDefault 验证未配置 TCPListen 时默认复用 UDP 监听端口。
func TestMeshTCPListenEnabledByDefault(t *testing.T) {
	cfg := lifecycleTestConfig(lifecycleTestIdentity(t, 34), "10.99.0.12")
	cfg.RelayDomain = ""
	lifecycle := &meshLifecycle{cfg: cfg, tunOverride: newLifecycleTestTun()}
	if err := lifecycle.Start(t.Context()); err != nil {
		t.Fatalf("启动失败: %v", err)
	}
	t.Cleanup(func() { _ = lifecycle.Stop() })

	lifecycle.mu.Lock()
	ln := lifecycle.tcpListen
	lifecycle.mu.Unlock()
	if ln == nil {
		t.Fatal("默认应启动 TCP 直连回退监听")
	}
	if got := ln.tcpListenPort(); got <= 0 {
		t.Fatalf("默认 TCP 监听端口非法: %d", got)
	}
}

// TestTCPListenPortZeroPicksFreePort 验证端口 0 由内核分配且能取回实际端口。
func TestTCPListenPortZeroPicksFreePort(t *testing.T) {
	ln, err := startTCPListener("127.0.0.1:0")
	if err != nil {
		t.Fatalf("启动监听失败: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	if p := ln.tcpListenPort(); p == 0 {
		t.Fatal("应分配到一个非 0 端口")
	}
}

// TestTCPAcceptStopsOnContextCancel 验证接受循环能被取消，不泄漏。
func TestTCPAcceptStopsOnContextCancel(t *testing.T) {
	ln, err := startTCPListener("127.0.0.1:0")
	if err != nil {
		t.Fatalf("启动监听失败: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() {
		_, _, aerr := ln.Accept(ctx)
		done <- aerr
	}()
	cancel()
	select {
	case aerr := <-done:
		if aerr == nil {
			t.Fatal("取消后 Accept 应返回错误")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("取消后 Accept 未返回（goroutine 泄漏）")
	}
}
