//go:build mesh

package mesh

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"
)

// TestProbeNatLive 是**手工**真机探针：按组网默认超时打印本机真实 NAT 判定。
//
// 仅在设置 CFPILOT_MESH_LIVE=1 时运行（默认跳过），因为它要访问公网 STUN 服务器。
func TestProbeNatLive(t *testing.T) {
	if os.Getenv("CFPILOT_MESH_LIVE") != "1" {
		t.Skip("默认跳过真机 STUN 探针（设 CFPILOT_MESH_LIVE=1 启用）")
	}
	hub, err := NewUdpHub("0.0.0.0:0", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer hub.Close()
	// 与组网默认一致：DefaultStunProbeMS 单轮。
	timeout := time.Duration(DefaultStunProbeMS) * time.Millisecond
	for round := 1; round <= 3; round++ {
		start := time.Now()
		nat := DiscoverNat(context.Background(), hub, DefaultStunServers, timeout)
		took := time.Since(start).Round(time.Millisecond)
		fmt.Printf("第 %d 轮：耗时 %-7s Type=%-6s Pattern=%-8s Step=%d 观测=%d\n",
			round, took, nat.Type, nat.Pattern.Kind, nat.PortStep, len(nat.Observations))
	}
}
