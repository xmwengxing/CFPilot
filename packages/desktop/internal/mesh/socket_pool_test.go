//go:build mesh

package mesh

import (
	"context"
	"net"
	"testing"
	"time"
)

// 池必须真的绑定出 K 个互不相同的本地端口。
func TestPoolBindsDistinctPorts(t *testing.T) {
	p, err := bindPoolV4(16)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if p.Len() == 0 {
		t.Fatal("池为空")
	}
	seen := make(map[int]bool, p.Len())
	for _, c := range p.Sockets() {
		addr, _ := c.LocalAddr().(*net.UDPAddr)
		if addr.Port == 0 {
			t.Fatal("本地端口未绑定")
		}
		if seen[addr.Port] {
			t.Fatalf("端口 %d 重复", addr.Port)
		}
		seen[addr.Port] = true
	}
}

// 池大小必须钳位到硬上限，不能因为调用方传大数就耗尽系统端口。
func TestPoolClampsToMax(t *testing.T) {
	p, err := bindPoolV4(maxPoolSockets + 500)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	if p.Len() > maxPoolSockets {
		t.Fatalf("池大小 %d 超过上限 %d", p.Len(), maxPoolSockets)
	}
}

// 命中移交：向池中某个 socket 发包，matcher 认可后必须投递命中并携带对端地址。
func TestPoolDeliversHit(t *testing.T) {
	p, err := bindPoolV4(4)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	hits := make(chan PunchedSocket, 1)
	p.Run(context.Background(), func(_ *net.UDPAddr, payload []byte) bool {
		return string(payload) == "hello"
	}, hits)
	// 从外部 socket 打向池中的第一个 socket。
	local, _ := p.Sockets()[0].LocalAddr().(*net.UDPAddr)
	// 池绑定在 0.0.0.0，LocalAddr 的 IP 是未指定地址，发包目标必须换成回环。
	target := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: local.Port}
	sender, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	if _, err := sender.WriteToUDP([]byte("hello"), target); err != nil {
		t.Fatal(err)
	}
	select {
	case hit := <-hits:
		if hit.RemoteAddr == nil || hit.Socket == nil {
			t.Fatalf("命中缺少 socket 或对端地址: %+v", hit)
		}
		if string(hit.Payload) != "hello" {
			t.Fatalf("载荷 = %q", hit.Payload)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("未投递命中")
	}
}

// matcher 不认可的数据报不得触发移交。
func TestPoolIgnoresUnmatched(t *testing.T) {
	p, err := bindPoolV4(2)
	if err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	hits := make(chan PunchedSocket, 1)
	p.Run(context.Background(), func(_ *net.UDPAddr, payload []byte) bool {
		return string(payload) == "wanted"
	}, hits)
	local, _ := p.Sockets()[0].LocalAddr().(*net.UDPAddr)
	// 池绑定在 0.0.0.0，LocalAddr 的 IP 是未指定地址，发包目标必须换成回环。
	target := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: local.Port}
	sender, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer sender.Close()
	_, _ = sender.WriteToUDP([]byte("noise"), target)
	select {
	case <-hits:
		t.Fatal("未匹配的数据报不应触发移交")
	case <-time.After(300 * time.Millisecond):
	}
}

// 关闭池后所有 socket 都必须失效（不留悬挂端口）。
func TestPoolCloseReleasesAll(t *testing.T) {
	p, err := bindPoolV4(4)
	if err != nil {
		t.Fatal(err)
	}
	socks := append([]*net.UDPConn(nil), p.Sockets()...)
	if err := p.Close(); err != nil {
		t.Fatal(err)
	}
	for _, c := range socks {
		if _, err := c.WriteToUDP([]byte("x"), &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 9}); err == nil {
			t.Fatal("关闭后 socket 仍可写")
		}
	}
}

// 池大小按场景选择：本端锥形不开池。
func TestPoolSizeFor(t *testing.T) {
	if got := poolSizeFor(false, true); got != 0 {
		t.Fatalf("本端锥形不应开池，实际 %d", got)
	}
	if got := poolSizeFor(true, false); got != poolSymToCone {
		t.Fatalf("本端对称↔对端锥形应开 %d，实际 %d", poolSymToCone, got)
	}
	if got := poolSizeFor(true, true); got != poolBothSym {
		t.Fatalf("双方对称应开 %d，实际 %d", poolBothSym, got)
	}
}

// 硬上限必须小于操作系统常见临时端口耗尽阈值。
func TestPoolLimitsSane(t *testing.T) {
	if maxPoolSockets > 84 {
		t.Fatalf("池上限 %d 过大", maxPoolSockets)
	}
	if poolSymToCone > maxPoolSockets || poolBothSym > maxPoolSockets {
		t.Fatal("建议值不得超过硬上限")
	}
}
