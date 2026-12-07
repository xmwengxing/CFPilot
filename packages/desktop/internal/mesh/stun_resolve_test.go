//go:build mesh

package mesh

import (
	"context"
	"net"
	"testing"
)

// TestStunResolveCacheRoundTrip 覆盖解析结果缓存：命中后不再依赖 DNS。
func TestStunResolveCacheRoundTrip(t *testing.T) {
	const srv = "stun.cache.test:3478"
	if got := cachedStunAddr(4, srv); got != nil {
		t.Fatalf("未写入前不应命中缓存，得到 %v", got)
	}
	addr := mustResolveLiteral(t, "127.0.0.1:9999")
	cacheStunAddr(4, srv, addr)
	got := cachedStunAddr(4, srv)
	if got == nil || got.Port != 9999 {
		t.Fatalf("命中缓存的地址不符合预期: %v", got)
	}
	// 族隔离：同一服务器的 IPv6 结果不能被 IPv4 读走。
	if v6 := cachedStunAddr(6, srv); v6 != nil {
		t.Fatalf("IPv6 不应命中 IPv4 的缓存: %v", v6)
	}
}

// TestDefaultStunServerIPsCoverPool 保证兜底地址与默认池一一对应。
//
// 兜底只在「全部域名解析失败」时启用；漏一家就等于那一轮少一条观测，
// 对称 NAT 的模式推导需要 ≥2 条，缺项会直接把判定退化成「不判定」。
func TestDefaultStunServerIPsCoverPool(t *testing.T) {
	for _, srv := range DefaultStunServers {
		if _, ok := defaultStunServerIPs[srv]; !ok {
			t.Errorf("默认池服务器 %s 缺少兜底地址", srv)
		}
	}
	// 端口一致性用字符串比对，不触发任何 DNS（单测不得依赖外网）。
	for srv, raw := range defaultStunServerIPs {
		_, wantPort, err := net.SplitHostPort(srv)
		if err != nil {
			t.Fatalf("默认池地址格式错误 %s: %v", srv, err)
		}
		_, gotPort, err := net.SplitHostPort(raw)
		if err != nil {
			t.Fatalf("兜底地址格式错误 %s: %v", raw, err)
		}
		if gotPort != wantPort {
			t.Errorf("%s 的兜底端口与默认池不一致: %s", srv, gotPort)
		}
		host, _, _ := net.SplitHostPort(raw)
		if ip := net.ParseIP(host); ip == nil || ip.To4() == nil {
			t.Errorf("%s 的兜底地址不是 IPv4 字面量: %s", srv, raw)
		}
	}
}

func mustResolveLiteral(t *testing.T, endpoint string) *net.UDPAddr {
	t.Helper()
	addr, err := resolveMeshUDPAddr(context.Background(), 0, endpoint)
	if err != nil {
		t.Fatalf("解析 %s 失败: %v", endpoint, err)
	}
	return addr
}
