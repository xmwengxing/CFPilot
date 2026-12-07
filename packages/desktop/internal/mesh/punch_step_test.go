//go:build mesh

package mesh

import (
	"net"
	"testing"
)

// TestObservedPeerPortStep 覆盖端口步长推导（对照 MobiHop punch.rs `observed_port_step`）。
//
// 步长是「易预测对称 NAT」的唯一定向依据：推导错了，后续按 step 外推的端口
// 全部落空，打洞退化成盲目宽扫。
func TestObservedPeerPortStep(t *testing.T) {
	reflexive := func(ip string, port int) Candidate {
		var v4 [4]byte
		copy(v4[:], net.ParseIP(ip).To4())
		return Candidate{Kind: CandidateServerReflexive, Addr: CandidateAddr{V4: &V4Addr{IP: v4, Port: uint16(port)}}}
	}
	case1 := []Candidate{reflexive("1.2.3.4", 1000), reflexive("1.2.3.4", 1001), reflexive("1.2.3.4", 1002)}
	if step, anchor, ok := observedPeerPortStep(case1); !ok || step != 1 || anchor != 1002 {
		t.Fatalf("递增 step=1 应推出 (1,1002,true)，得到 (%d,%d,%v)", step, anchor, ok)
	}
	// step == 2 是最常见的非 1 步长，必须保留（上游钳位下限就是 1，不是 >1）。
	case2 := []Candidate{reflexive("1.2.3.4", 2000), reflexive("1.2.3.4", 2002), reflexive("1.2.3.4", 2004)}
	if step, anchor, ok := observedPeerPortStep(case2); !ok || step != 2 || anchor != 2004 {
		t.Fatalf("step=2 应推出 (2,2004,true)，得到 (%d,%d,%v)", step, anchor, ok)
	}
	// 单条观测：推导不出步长，调用方应退回宽扫。
	if _, _, ok := observedPeerPortStep([]Candidate{reflexive("1.2.3.4", 1000)}); ok {
		t.Fatal("单条观测不应推导出步长")
	}
	// 跨 IP 的端口差没有统计意义，不能混算。
	cross := []Candidate{reflexive("1.2.3.4", 1000), reflexive("5.6.7.8", 5000)}
	if _, _, ok := observedPeerPortStep(cross); ok {
		t.Fatal("不同公网 IP 之间不应推导步长")
	}
	// 端口相同（锥形 NAT，所有服务器看到同一映射）：无差值，不应宣称有步长。
	same := []Candidate{reflexive("1.2.3.4", 1000), reflexive("1.2.3.4", 1000)}
	if _, _, ok := observedPeerPortStep(same); ok {
		t.Fatal("端口相同时不应推导出步长")
	}
}

// TestObservedPeerPortStepRejectsRandom 确认大步长（随机分配型 NAT）被判为无步长。
func TestObservedPeerPortStepRejectsRandom(t *testing.T) {
	reflexive := func(ip string, port int) Candidate {
		var v4 [4]byte
		copy(v4[:], net.ParseIP(ip).To4())
		return Candidate{Kind: CandidateServerReflexive, Addr: CandidateAddr{V4: &V4Addr{IP: v4, Port: uint16(port)}}}
	}
	cands := []Candidate{
		reflexive("1.2.3.4", 1000),
		reflexive("1.2.3.4", 12000),
		reflexive("1.2.3.4", 40000),
	}
	if _, _, ok := observedPeerPortStep(cands); ok {
		t.Fatal("随机分配型的大端口差不应被当成步长")
	}
}
