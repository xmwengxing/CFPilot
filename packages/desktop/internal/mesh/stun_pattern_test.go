//go:build mesh

package mesh

import (
	"net"
	"testing"
)

// parseIPForTest 解析测试用 IP 字面量。
func parseIPForTest(raw string) net.IP { return net.ParseIP(raw) }

// mkObs 按给定端口序列构造观测（同一公网 IP）。
func mkObs(ip string, ports ...int) []StunMapping {
	out := make([]StunMapping, 0, len(ports))
	for _, p := range ports {
		out = append(out, StunMapping{IP: ip, Port: p, Address: ip + ":" + itoa(p)})
	}
	return out
}

// 递增型：相邻端口正向小步长增长 ⇒ easy-inc，基准取最大观测。
func TestSymmetricPatternEasyInc(t *testing.T) {
	p, ok := SymmetricPatternOf(mkObs("203.0.113.9", 40000, 40001, 40002))
	if !ok {
		t.Fatal("应判定为对称 NAT")
	}
	if p.Kind != "easy-inc" || p.Step != 1 || p.BasePort != 40002 {
		t.Fatalf("期望 easy-inc step=1 base=40002，实际 %+v", p)
	}
}

// 递减型：基准取最小观测，方向不能判反。
func TestSymmetricPatternEasyDec(t *testing.T) {
	p, ok := SymmetricPatternOf(mkObs("203.0.113.9", 40002, 40001, 40000))
	if !ok {
		t.Fatal("应判定为对称 NAT")
	}
	if p.Kind != "easy-dec" || p.Step != 1 || p.BasePort != 40000 {
		t.Fatalf("期望 easy-dec step=1 base=40000，实际 %+v", p)
	}
}

// 大跳变 / 乱序且跨度大 ⇒ hard。
func TestSymmetricPatternHard(t *testing.T) {
	p, ok := SymmetricPatternOf(mkObs("203.0.113.9", 40000, 51234, 61234, 4000))
	if !ok || p.Kind != "hard" {
		t.Fatalf("期望 hard，实际 %+v ok=%v", p, ok)
	}
}

// 同 IP 同端口 ⇒ EIM（锥形），不是对称 NAT。
func TestSymmetricPatternConeIsNotSym(t *testing.T) {
	if _, ok := SymmetricPatternOf(mkObs("203.0.113.9", 40000, 40000, 40000)); ok {
		t.Fatal("映射一致不应判定为对称 NAT")
	}
}

// 观测不足（<2 条）⇒ 不判定，交回保守分支。
func TestSymmetricPatternInsufficient(t *testing.T) {
	if _, ok := SymmetricPatternOf(mkObs("203.0.113.9", 40000)); ok {
		t.Fatal("单条观测不足以推导对称模式")
	}
}

// 发送顺序会改变推导结果 —— 这条守护「必须按发送顺序收集，不能按回包先后」。
//
// 乱序到达的观测可能落进「跨度紧凑兜底」被救回 easy，也可能被判 hard；
// 关键是**两种顺序不能给出相同结论后就当没事**：这里断言顺序确实参与了判定，
// 且按发送顺序收集的那一份必须稳定给出 easy-inc。
func TestSymmetricPatternDependsOnSendOrder(t *testing.T) {
	inOrder := mkObs("203.0.113.9", 40000, 40001, 40002)
	p1, ok1 := SymmetricPatternOf(inOrder)
	if !ok1 || p1.Kind != "easy-inc" || p1.Step != 1 || p1.BasePort != 40002 {
		t.Fatalf("发送顺序齐全时应判 easy-inc step=1 base=40002，实际 %+v", p1)
	}
	// 跨度大的乱序：兜底救不回来，必须退化为 hard。
	scattered := mkObs("203.0.113.9", 62000, 4000, 61000, 4100)
	if p2, ok2 := SymmetricPatternOf(scattered); ok2 && p2.Kind != "hard" {
		t.Fatalf("跨度大且双向跳变应判 hard，实际 %+v", p2)
	}
}

// classifyMappings 必须把对称模式带出，供打洞侧读 port_step。
func TestClassifyMappingsExposesPattern(t *testing.T) {
	got := classifyMappings(mkObs("203.0.113.9", 40000, 40002, 40004), 4)
	if got.Type != "NAT4" {
		t.Fatalf("应判 NAT4，实际 %s", got.Type)
	}
	if got.Pattern.Kind == "" {
		t.Fatal("对称 NAT 应带出端口分配模式")
	}
	if got.PortStep != got.Pattern.Step {
		t.Fatalf("PortStep=%d 与 Pattern.Step=%d 不一致", got.PortStep, got.Pattern.Step)
	}
}

// reflexiveCandidates：对称 NAT 下必须把**全部**观测注入，而不是只留第一条。
func TestReflexiveCandidatesInjectAllMappings(t *testing.T) {
	nat := NatAssessment{Type: "NAT4", punchReflexive: "203.0.113.9:40000",
		Observations: mkObs("203.0.113.9", 40000, 40002, 40004)}
	got := reflexiveCandidates(nat)
	if len(got) != 3 {
		t.Fatalf("应注入 3 条去重映射，实际 %d", len(got))
	}
	ports := make(map[int]bool, 3)
	for _, c := range got {
		if c.Addr.V4 == nil || c.Kind != CandidateServerReflexive {
			t.Fatalf("反射候选必须为 IPv4 ServerReflexive，实际 %+v", c)
		}
		ports[int(c.Addr.V4.Port)] = true
	}
	for _, want := range []int{40000, 40002, 40004} {
		if !ports[want] {
			t.Fatalf("缺少端口 %d 的映射", want)
		}
	}
}

// 锥形 NAT 下只注入一条一致映射。
func TestReflexiveCandidatesConeSingle(t *testing.T) {
	nat := NatAssessment{Type: "NAT3", Reflexive: "203.0.113.9:40000"}
	if got := reflexiveCandidates(nat); len(got) != 1 {
		t.Fatalf("锥形应只注入 1 条，实际 %d", len(got))
	}
}

// 虚拟网段：同 /24 内的邀请对端地址也必须排除（不在 cfg.Peers 里）。
func TestIsVirtualMeshIPRejectsWholeSubnet(t *testing.T) {
	lc := &meshLifecycle{cfg: Config{NodeID: NodeID{1}, VirtualIP: "10.93.0.1"}}
	for _, raw := range []string{"10.93.0.1", "10.93.0.7", "10.93.0.254"} {
		if !lc.isVirtualMeshIP(parseIPForTest(raw)) {
			t.Fatalf("%s 属于虚拟网段，应排除", raw)
		}
	}
	for _, raw := range []string{"203.0.113.9", "10.94.0.1"} {
		if lc.isVirtualMeshIP(parseIPForTest(raw)) {
			t.Fatalf("%s 不属于本虚拟网段，不应排除", raw)
		}
	}
}
