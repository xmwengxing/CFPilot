//go:build mesh

package mesh

// UDP 打洞编排：
//  1. 会话经**中继**建立后，立刻经该链路发 PunchRequest（携带本机候选）；
//  2. 对端回 PunchReply（携带它的候选），双方按 ~100ms 间隔向对方候选发 PunchProbe；
//  3. 收到 PunchProbe 的一方回 PunchAck（回到**探测来源地址**），并回发一条 PunchProbe
//     做**反向证明**（probe-back）——否则响应方永远拿不到「对端 Ack」这个直连证据，
//     升级只能是单边的；
//  4. 收到当轮 nonce 对应的 UDP 探针或应答后，把链路从中继升级到直连；
//     打洞失败则保持不变（继续走中继）——绝不静默切出口。
//
// 关键纪律：**信令走现有链路（通常是中继），探测走 UdpHub 同一个 socket**。
// 用另一个 socket 会让 NAT 映射不一致，打洞必然失败。

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"log"
	"net"
	"sort"
	"strconv"
	"time"
)

// punchRun 同时记录对端的一轮收发探测与主动重试状态，由 punchMu 保护。
type punchRun struct {
	requestNonce uint64
	requestUntil time.Time
	probeNonce   uint64
	probeUntil   time.Time
	probeKind    string
	retrying     bool
	retryKind    string
	result       string // direct / failed
	// acked 标记本轮是否已经被「对端直连可达」的证据确认（对齐 MobiHop punch.rs
	// `PeerPunch::acked`）：置位后同一轮的重复 Ack 不再重复升级，超时也不再把它
	// 降级 —— 否则已经打通的直连会被随后的超时判定打回中继。每轮开始时清零。
	acked bool
}

const (
	punchProbeInterval = 100 * time.Millisecond
	punchProbeWindow   = 3 * time.Second
	// 持续打洞：每轮窗口结束后按 2s/5s/10s/30s 退避重试，最长 5 分钟；
	// 对端上线晚、STUN 结果回来晚、IPv6 路由临时不可用时都能最终成功。
	punchRetryBase  = 2 * time.Second
	punchRetryMax   = 30 * time.Second
	punchRetryLimit = 5 * time.Minute

	// 硬对称洗牌扫描：
	// 跨度 2048、步长 1021（与 2048 互质 ⇒ [0,2048) 上的置换，连续调用不重复），
	// 每个探测间隔发一批（≈ hardSymBatch/0.1s ≈ 400 pkt/s）。
	hardSymSpan     = 2048
	hardSymStep     = 1021
	hardSymBatch    = 40
	hardSymPortBase = 1024

	// probeBackTracked 上限：防止对端用随机 nonce 把去重表撑爆。
	probeBackTracked = 256

	// hardSymPredictRange 是步长定向预测的单侧外推点数（对齐 punch.rs `1..=32`）。
	hardSymPredictRange = 32
	// peerStepMax 是可信步长上限：超过它说明端口是随机分配的，差值没有统计意义
	// （对齐 punch.rs `MAX_STUN_PORT_STEP`）。
	peerStepMax = 16
)

// randUint64 生成 nonce。
func randUint64() uint64 {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return binary.BigEndian.Uint64(b[:])
}

// listenPort 从监听串里取端口，取不出用 DefaultListenPort。
func listenPort(listen string) int {
	_, portStr, err := net.SplitHostPort(listen)
	if err != nil {
		return DefaultListenPort
	}
	port, err := strconv.Atoi(portStr)
	if err != nil || port <= 0 {
		return DefaultListenPort
	}
	return port
}

// localIPv6s 收集本机可用于直连的 IPv6 全球地址（排除回环 / 链路本地 / ULA）。
func localIPv6s() []string {
	var out []string
	for _, ip := range reachableInterfaceIPs() {
		if ip.To4() == nil {
			out = append(out, ip.String())
		}
	}
	return out
}

// candidateUDP 把候选地址转成 UDPAddr（v4 / v6 都支持）。
func candidateUDP(c Candidate) *net.UDPAddr {
	switch {
	case c.Addr.V4 != nil:
		v4 := c.Addr.V4
		return &net.UDPAddr{
			IP:   net.IPv4(v4.IP[0], v4.IP[1], v4.IP[2], v4.IP[3]),
			Port: int(v4.Port),
		}
	case c.Addr.V6 != nil:
		v6 := c.Addr.V6
		ip := make(net.IP, net.IPv6len)
		copy(ip, v6.IP[:])
		return &net.UDPAddr{IP: ip, Port: int(v6.Port)}
	default:
		return nil
	}
}

// candidateKey 用于候选去重。
func candidateKey(c Candidate) string {
	if a := candidateUDP(c); a != nil {
		return a.String()
	}
	return ""
}

// publicAddrCandidate 把配置里的 `public_addr` 变成固定端口候选。
//
// 语义（对齐 MobiHop `add_static_reflexive`）：手工声明的外网地址最可信、
// 端口固定，**排在候选表最前**；它不会按 skip 展开、也不参与端口偏移校准。
func (m *meshLifecycle) publicAddrCandidate() *Candidate {
	raw := m.cfg.PublicAddr
	if raw == "" {
		return nil
	}
	addr, err := ParsePublicAddr(raw)
	if err != nil || addr.Port == 0 {
		return nil
	}
	if addr.IP.IsLoopback() || addr.IP.IsPrivate() || addr.IP.IsLinkLocalUnicast() {
		return nil // 校验已在 Config.Validate 拒绝，这里再兜一层
	}
	if addr.IP.To4() != nil {
		v4 := addr.IP.To4()
		c := Candidate{
			Addr:     NewV4Addr([4]byte{v4[0], v4[1], v4[2], v4[3]}, uint16(addr.Port)),
			Kind:     CandidateServerReflexive,
			Priority: PriorityFor(CandidateServerReflexive, false) + 1000,
		}
		return &c
	}
	v6 := addr.IP.To16()
	var ip6 [16]byte
	copy(ip6[:], v6)
	c := Candidate{
		Addr:     NewV6Addr(ip6, uint16(addr.Port)),
		Kind:     CandidateServerReflexive,
		Priority: PriorityFor(CandidateServerReflexive, true) + 1000,
	}
	return &c
}

// localCandidates 生成本机候选：
//  1. `public_addr`（用户声明，固定端口，排最前）
//  2. STUN 反射地址（IPv6 优先：无 NAT，免映射即直连）
//  3. 网卡 Host 候选（IPv6 全球地址 + IPv4）
//
// 候选优先级为 Host > ServerReflexive > Relayed，IPv6 有加分。
func (m *meshLifecycle) localCandidates() []Candidate {
	port := listenPort(m.cfg.Listen)
	m.mu.Lock()
	hub := m.hub
	if hub != nil {
		port = hub.LocalAddr().Port
	}
	m.mu.Unlock()
	// 按 socket 地址族过滤：谁能发，才给谁候选（见 UdpHub.acceptsFamily）。
	allow4, allow6 := hub.acceptsFamily(true), hub.acceptsFamily(false)
	out := make([]Candidate, 0, 8)
	seen := make(map[string]bool, 8)
	add := func(c Candidate) {
		if a := candidateUDP(c); a != nil {
			v4 := a.IP.To4() != nil
			if (v4 && !allow4) || (!v4 && !allow6) {
				return
			}
		}
		if k := candidateKey(c); k != "" && !seen[k] {
			seen[k] = true
			out = append(out, c)
		}
	}
	if pub := m.publicAddrCandidate(); pub != nil {
		add(*pub)
	}
	m.natMu.Lock()
	nat := m.nat
	m.natMu.Unlock()
	if nat.Reflexive6 != "" {
		if addr, err := ParsePublicAddr(nat.Reflexive6); err == nil && addr.IP.To4() == nil {
			var ip6 [16]byte
			copy(ip6[:], addr.IP.To16())
			add(Candidate{
				Addr:     NewV6Addr(ip6, uint16(addr.Port)),
				Kind:     CandidateServerReflexive,
				Priority: PriorityFor(CandidateServerReflexive, true),
			})
		}
	}
	// 反射候选按「共识映射优先」注入。
	//
	// 锥形 NAT 只有一条一致映射（nat.Reflexive），直接用它。
	// 对称 NAT **每条观测的端口都不同**：只注入第一条（历史行为）等于把其他
	// 观测丢掉，对端做端口预测时的基准就只剩一个样本。这里把同一公网 IP 下的
	// 全部观测都注入（按端口去重），对端可据多样本估出更准的步长。
	for _, r := range reflexiveCandidates(nat) {
		add(r)
	}
	// Host 候选的端口必须是**监听端口**：NAT 保活与打洞都依赖同一个映射。
	for _, raw := range localIPv6s() {
		ip := net.ParseIP(raw)
		if ip == nil || ip.To4() != nil {
			continue
		}
		// 虚拟 IP 不能做候选：向它发 UDP 会被本机 TUN 吃掉，绕一圈又从
		// 隧道的另一端出来，等于自己给自己造了一条「直连」。
		if m.isVirtualMeshIP(ip) {
			continue
		}
		var ip6 [16]byte
		copy(ip6[:], ip.To16())
		add(Candidate{
			Addr:     NewV6Addr(ip6, uint16(port)),
			Kind:     CandidateHost,
			Priority: PriorityFor(CandidateHost, true),
		})
	}
	for _, raw := range localIPv4s() {
		ip := net.ParseIP(raw)
		if ip == nil {
			continue
		}
		v4 := ip.To4()
		if v4 == nil {
			continue
		}
		if m.isVirtualMeshIP(ip) {
			continue
		}
		add(Candidate{
			Addr:     NewV4Addr([4]byte{v4[0], v4[1], v4[2], v4[3]}, uint16(port)),
			Kind:     CandidateHost,
			Priority: PriorityFor(CandidateHost, false),
		})
	}
	return out
}

// isVirtualMeshIP 报告地址是否属于本网状网络的虚拟 IP（自身或任何静态对端）。
//
// 这些地址只在 TUN 内部有意义：直接向它们发 UDP 会被本机隧道吃掉，再从
// 对端隧道口出来（源地址也是虚拟 IP）。于是「打洞成功」实际是把链路换成一条
// 指向虚拟 IP 的假直连腿（真机：via=udp、中继侧看不到任何 Data、甚至无限封装）。
// isVirtualMeshIP 报告地址是否属于本网状网络的虚拟 IP。
//
// 这些地址只在 TUN 内部有意义：直接向它们发 UDP 会被本机隧道吃掉，再从
// 对端隧道口出来（源地址也是虚拟 IP）。于是「打洞成功」实际是把链路换成一条
// 指向虚拟 IP 的假直连腿（真机：via=udp、中继侧看不到任何 Data、甚至无限封装）。
//
// 判据覆盖**整个虚拟网段**（本机 VirtualIP 所在 /24，见 invite.go 的 NextPeerIP
// 与 TUN 固定 /24 的约束），而不仅是配置里列出的地址：邀请入网的对端不在
// `cfg.Peers` 里，只比对配置表会让它们的虚拟 IP 漏进候选与探针。
//
// 上游对照 MobiHop `punch_runtime.rs` 的虚拟网卡地址排除（按真实接口名判断）。
func (m *meshLifecycle) isVirtualMeshIP(ip net.IP) bool {
	if ip == nil {
		return false
	}
	own := net.ParseIP(m.cfg.VirtualIP)
	if own != nil && own.Equal(ip) {
		return true
	}
	for _, p := range m.cfg.Peers {
		if vip := net.ParseIP(p.VirtualIP); vip != nil && vip.Equal(ip) {
			return true
		}
	}
	// 同一 /24 内的其他地址同样是隧道内部地址。
	v4own, v4 := own.To4(), ip.To4()
	if v4own == nil || v4 == nil {
		return false
	}
	return v4own[0] == v4[0] && v4own[1] == v4[1] && v4own[2] == v4[2]
}

// isSymmetricNat 报告 IPv4 侧是否判成对称映射（只有这时才启用硬对称扫描）。
func (m *meshLifecycle) isSymmetricNat() bool {
	m.natMu.Lock()
	defer m.natMu.Unlock()
	return m.nat.Type == "NAT4"
}

// reflexiveCandidates 从 STUN 判定结果生成 IPv4 反射候选。
//
// 锥形：一行一致映射（nat.Reflexive）。对称：同一公网 IP 下的多条观测
// （nat.punchReflexive 只是其中一条，不能代表整体）。
//
// 上游对照 MobiHop `punch_runtime.rs` 的 APDM 映射注入：对称 NAT 下把观测到的
// 公网 IPv4 映射全部加入候选，而不是只留 +1..+8 这类固定小偏移的「假喷洒」。
func reflexiveCandidates(nat NatAssessment) []Candidate {
	seen := make(map[string]bool, 8)
	out := make([]Candidate, 0, 8)
	push := func(raw string) {
		if raw == "" || seen[raw] {
			return
		}
		addr, err := ParsePublicAddr(raw)
		if err != nil || addr.Port == 0 {
			return
		}
		v4 := addr.IP.To4()
		if v4 == nil {
			return // IPv4 判定轮只产 IPv4 反射候；IPv6 走 Reflexive6
		}
		seen[raw] = true
		out = append(out, Candidate{
			Addr:     NewV4Addr([4]byte{v4[0], v4[1], v4[2], v4[3]}, uint16(addr.Port)),
			Kind:     CandidateServerReflexive,
			Priority: PriorityFor(CandidateServerReflexive, false),
		})
	}
	if nat.Reflexive != "" {
		push(nat.Reflexive)
	}
	if nat.punchReflexive != "" {
		push(nat.punchReflexive)
	}
	for _, o := range nat.Observations {
		push(o.Address)
	}
	return out
}

// hardSymTargets 生成对称 NAT 下的端口扫描目标。
//
// 只对**对端的公网 IP**（反射候选）换端口扫：对端在对称 NAT 后时，
// 它对每个目的端口都会重新分配映射，扫不中端口就永远打不通。
//
// 优先按**步长定向预测**（对齐 MobiHop punch.rs `probe_targets` 中
// `± step * 1..=32` 的补点逻辑）：对端如果按固定步长递增/递减分配端口，
// 从已观测端口按 step 向两侧外推就能直接落在它的下一批映射上，比盲目宽扫
// 的命中率高一个数量级。上游把这批预测点**排在反射候选之后、宽扫之前**，
// 因为它们是唯一确定性的目标。
//
// 步长来自本端观测到的对端候选端口差（见 observedPeerPortStep）：CFPilot 的
// Gossip 不传对端 NAT 画像，拿不到上游签名描述符里的 `peer_port_steps`，
// 因此只用本地证据推导；推导不出步长时退回宽幅洗牌扫描。
//
// 宽幅扫描以对端通告端口为**中心**向两侧展开（[p-1024, p+1024)），
// 而不是从固定 1024 起向上扫：对端端口距基准越远，向上单向扫的平均命中
// 步数越大。居中后最坏情况减半，且两侧都可能命中。
//
// 同一公网 IP 只扫一次：对称 NAT 下多条观测常来自同一 IP、只有端口不同，
// 按观测逐条 IP 展开会把同一批端口重复发 N 遍，把扫描配额浪费在重复包上。
func (m *meshLifecycle) hardSymTargets(peer NodeID, cands []Candidate, count int) []*net.UDPAddr {
	if count <= 0 {
		return nil
	}
	ips := make([]net.IP, 0, 2)
	seenIP := make(map[string]struct{}, 3)
	for _, c := range cands {
		if c.Kind != CandidateServerReflexive {
			continue
		}
		a := candidateUDP(c)
		if !isIPv4PublicCandidate(a) {
			continue
		}
		key := a.IP.To4().String()
		if _, dup := seenIP[key]; dup {
			continue
		}
		seenIP[key] = struct{}{}
		ips = append(ips, a.IP)
	}
	if len(ips) == 0 {
		return nil
	}
	m.punchMu.Lock()
	if m.hardSymCursor == nil {
		m.hardSymCursor = make(map[NodeID]uint32)
	}
	base := m.hardSymCursor[peer]
	m.hardSymCursor[peer] = base + uint32(count)
	m.punchMu.Unlock()

	// 以对端候选端口为中心展开：中心的取值优先用本端观测到的对端端口，
	// 拿不到时（对端未通告反射候选）退回固定基准 hardSymPortBase。
	center := hardSymPortBase
	for _, c := range cands {
		if a := candidateUDP(c); a != nil && a.Port > 0 && isIPv4PublicCandidate(a) {
			center = int(a.Port)
			break
		}
	}
	// 1. 步长定向预测：按观测到的端口步长向两侧外推（对齐 punch.rs `probe_targets`）。
	//    这批点是确定性目标，必须先于宽扫发出，否则配额先被随机端口吃掉。
	step, anchor, hasStep := observedPeerPortStep(cands)
	predicted := make([]*net.UDPAddr, 0, hardSymPredictRange*2*len(ips))
	seenPredicted := make(map[string]struct{}, hardSymPredictRange*2)
	if hasStep {
		for mult := 1; mult <= hardSymPredictRange; mult++ {
			delta := step * mult
			for _, port := range []int{anchor + delta, anchor - delta} {
				if port < 1 || port > 65535 {
					continue
				}
				key := strconv.Itoa(port)
				if _, dup := seenPredicted[key]; dup {
					continue
				}
				seenPredicted[key] = struct{}{}
				for _, ip := range ips {
					predicted = append(predicted, &net.UDPAddr{IP: ip, Port: port})
				}
			}
		}
		// 切到 IP 外层：同一轮里先把这个 IP 的全部预测点发完再换下一个 IP，
		// 与宽扫的「端口外层、IP 内层」互补，避免两端总在同一时刻打同一侧。
	}
	lo := center - hardSymSpan/2
	out := make([]*net.UDPAddr, 0, len(predicted)+count*len(ips))
	out = append(out, predicted...)
	for i := 0; i < count; i++ {
		// 置换保证一轮内不重复；再映射进 [lo, lo+span) 命中 1..65535。
		offset := int(((base + uint32(i)) * hardSymStep) % hardSymSpan)
		port := lo + offset
		if port < 1 {
			port += hardSymSpan
		}
		if port > 65535 {
			continue
		}
		// 与定向预测重叠的端口跳过：同一批目标里重复发包只会浪费扫描配额，
		// 对称 NAT 下每个重复包还会再消耗一次外部端口映射。
		if _, dup := seenPredicted[strconv.Itoa(port)]; dup {
			continue
		}
		for _, ip := range ips {
			out = append(out, &net.UDPAddr{IP: ip, Port: port})
		}
	}
	return out
}

// observedPeerPortStep 从对端公告的反射候选推导端口步长。
//
// 对照 MobiHop punch.rs `observed_port_step`：只取**同一公网 IP** 上相邻端口
// 的正差值，取中位数作为步长（随机分配型 NAT 的差值没有统计意义，因此钳到
// `peerStepMax` 以内，超出就当「无步长」）。
//
// 上游用对端**签名描述符**里的 `peer_port_steps` 作为权威值；CFPilot 的 Gossip
// 不传对端 NAT 画像，这里只能退一步用对端候选自身呈现的端口差 —— 对端候选来自
// 它自己的 STUN 观测，同样是「同一公网 IP 上一串相邻端口」，语义一致。
//
// 返回 (step, anchor, ok)：anchor 是这批端口的最大值（递增型从它往上推）。
func observedPeerPortStep(cands []Candidate) (int, int, bool) {
	byIP := make(map[string][]int, 2)
	for _, c := range cands {
		if c.Kind != CandidateServerReflexive {
			continue
		}
		a := candidateUDP(c)
		if !isIPv4PublicCandidate(a) {
			continue
		}
		byIP[a.IP.To4().String()] = append(byIP[a.IP.To4().String()], a.Port)
	}
	bestStep, bestAnchor, found := 0, 0, false
	for _, ports := range byIP {
		if len(ports) < 2 {
			continue
		}
		sort.Ints(ports)
		diffs := make([]int, 0, len(ports)-1)
		for i := 1; i < len(ports); i++ {
			if d := ports[i] - ports[i-1]; d > 0 {
				diffs = append(diffs, d)
			}
		}
		if len(diffs) == 0 {
			continue
		}
		step := medianInt(diffs)
		// 步长 0 / 超过上限：端口不是按固定步长分配的，预测无意义。
		if step < 1 || step > peerStepMax {
			continue
		}
		if !found || step < bestStep {
			bestStep, bestAnchor, found = step, ports[len(ports)-1], true
		}
	}
	return bestStep, bestAnchor, found
}

func isIPv4PublicCandidate(addr *net.UDPAddr) bool {
	if addr == nil || !addr.IP.IsGlobalUnicast() || addr.IP.IsPrivate() {
		return false
	}
	v4 := addr.IP.To4()
	return v4 != nil && !(v4[0] == 100 && v4[1]&0xc0 == 64)
}

// shouldSprayHardSym 决定本轮是否向对端公网 IP 做宽幅端口扫描。
//
// 对照 MobiHop `punch_runtime.rs` 的 `should_spray_hard_sym`：宽幅扫描只在
// **本端对称 + 对端锥形**时有意义 —— 锥形对端对所有目的端口复用同一条映射，
// 本端换一个源端口就等于换一个外网端口，扫得越宽越容易撞上对端的固定映射。
//
// 对端也是对称时，两端端口都会随目的翻新，单轮宽扫几乎不可能同时命中；
// 上游为此改走多 socket 生日悖论（Phase B）。这里仍保留小批量扫描作为
// 兜底（Go 子集暂无 socket 池），但**不把配额浪费在必然落空的宽扫上**。
//
// 对端 NAT 画像 CFPilot 尚未经 Gossip 传递（见 gossip.go），因此用本轮
// 可观测证据推断：对端通告了 ≥2 条同 IP 不同端口的反射候选 ⇒ 对端对称。
func shouldSprayHardSym(selfSym bool, peerCands []Candidate) bool {
	if !selfSym {
		// 锥形本端：目的端口固定，换源端口没有意义，宽扫纯属浪费配额。
		return false
	}
	ports := make(map[string]map[int]struct{}, 2)
	for _, c := range peerCands {
		if c.Kind != CandidateServerReflexive {
			continue
		}
		a := candidateUDP(c)
		if !isIPv4PublicCandidate(a) {
			continue
		}
		key := a.IP.To4().String()
		if ports[key] == nil {
			ports[key] = make(map[int]struct{}, 4)
		}
		ports[key][a.Port] = struct{}{}
	}
	for _, set := range ports {
		if len(set) > 1 {
			return false // 对端也是对称：单轮宽扫命中率过低
		}
	}
	return true
}

// shouldProbeBack 保证同一 (peer, nonce) 只回发一次 probe-back，防止互探回环。
func (m *meshLifecycle) shouldProbeBack(peer NodeID, nonce uint64) bool {
	key := fmt.Sprintf("%x|%d", peer, nonce)
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	if m.probeBackSent == nil {
		m.probeBackSent = make(map[string]struct{})
	}
	if _, ok := m.probeBackSent[key]; ok {
		return false
	}
	if len(m.probeBackSent) >= probeBackTracked {
		for k := range m.probeBackSent {
			delete(m.probeBackSent, k)
			break
		}
	}
	m.probeBackSent[key] = struct{}{}
	return true
}

// probeTargets 决定向对端候选发探测的顺序（对齐 MobiHop punch.rs `probe_targets`）。
//
// 反射候选必须排在 Host 前面，并保持对端通告的相对顺序：先打 Host 会额外消耗
// 对称 NAT 的下一批外部端口，把整组端口预测整体推后一位，双方偏移仍然相同，
// 于是「存在固定点」的前提再次消失。中继候选不参与直连探测。
func probeTargets(cands []Candidate) []Candidate {
	return orderedPunchCandidates(cands, true)
}

// directProbeTargets 是「本机是对称 NAT」时唯一有意义的探测目标：
// 只有打对端的公网反射地址才可能命中端口预测的固定点；打对端的私网 Host 地址
// 只会白白消耗本端的下一批外部端口，把两端的端口偏移一起推走
// （对齐 MobiHop punch.rs `direct_probe_targets`）。
func directProbeTargets(cands []Candidate) []Candidate {
	return orderedPunchCandidates(cands, false)
}

// orderedPunchCandidates 按「反射在前、Host 在后、去掉重复与中继」重排候选。
func orderedPunchCandidates(cands []Candidate, allowHost bool) []Candidate {
	reflexives := make([]Candidate, 0, len(cands))
	hosts := make([]Candidate, 0, len(cands))
	seen := make(map[string]struct{}, len(cands))
	add := func(dst []Candidate, c Candidate) []Candidate {
		if k := candidateKey(c); k != "" {
			if _, ok := seen[k]; ok {
				return dst
			}
			seen[k] = struct{}{}
		}
		return append(dst, c)
	}
	for _, c := range cands {
		switch c.Kind {
		case CandidateServerReflexive:
			reflexives = add(reflexives, c)
		case CandidateHost:
			if allowHost {
				hosts = add(hosts, c)
			}
		}
	}
	return append(reflexives, hosts...)
}

// markPunchSeen 报告 (peer, nonce) 是否是本轮首次见到（对齐 MobiHop punch_runtime.rs
// `seen_req` / `seen_reply`）。
//
// 同一条 PunchRequest/PunchReply 可能同时从 UDP 观察通道与房间（WSS）链路到达：
// 重复处理会重复回包（探测风暴）并把打洞计数刷成假象。每个对端只保留最近一个
// nonce —— 条目数上界就是对端数，不需要额外淘汰。
func (m *meshLifecycle) markPunchSeen(request bool, peer NodeID, nonce uint64) bool {
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	if request {
		if m.seenPunchReq == nil {
			m.seenPunchReq = make(map[NodeID]uint64)
		}
		if v, ok := m.seenPunchReq[peer]; ok && v == nonce {
			return false
		}
		m.seenPunchReq[peer] = nonce
		return true
	}
	if m.seenPunchReply == nil {
		m.seenPunchReply = make(map[NodeID]uint64)
	}
	if v, ok := m.seenPunchReply[peer]; ok && v == nonce {
		return false
	}
	m.seenPunchReply[peer] = nonce
	return true
}

// encodePunchFrame 封装 0x05 PunchMessage 帧。
//
// 载荷按 `MaxPunchPayload` 裁剪且**优先保留反射候选**（见 EncodePunchMessageCapped）：
// 反射候选是唯一可能打通的直连目标，被裁掉对端就再也打不到本端。
func (m *meshLifecycle) encodePunchFrame(dst NodeID, msg *PunchMessage) ([]byte, error) {
	payload, err := EncodePunchMessageCapped(msg)
	if err != nil {
		return nil, err
	}
	return (&Frame{
		Version: m.wireVersionFor(dst),
		Type:    MsgHolePunch, TTL: DefaultTTL,
		Payload: payload, Src: m.cfg.NodeID, Dst: dst,
	}).Encode()
}

// noteLinkNotDirect 在链路已不再是直连时清掉上一轮打洞的「已直连」状态，
// 让后续经中继的会话还能重新发起打洞（对齐 MobiHop `note_link_not_direct`）。
// 旧实现里 result 一旦写成 direct 就永不复位，直连失效回退中继后永远不会再打洞。
func (m *meshLifecycle) noteLinkNotDirect(peer NodeID) {
	m.punchMu.Lock()
	if run := m.punch[peer]; run != nil {
		run.result = ""
		run.acked = false
		run.requestNonce = 0
		run.requestUntil = time.Time{}
		run.probeNonce = 0
		run.probeUntil = time.Time{}
		run.probeKind = ""
	}
	m.punchMu.Unlock()
}

// waitBootStun 在首轮 STUN 探测结束前稍等，避免对称 NAT 在 STUN 学到当前
// 映射端口之前抢先发出 PunchRequest，把候选锁死在旧映射上。
// 回环地址或显式关闭 STUN 时立即返回（测试与服务端本机场景不等待）。
func (m *meshLifecycle) waitBootStun(ctx context.Context) bool {
	m.mu.Lock()
	ready := m.stunReady
	hub := m.hub
	m.mu.Unlock()
	if len(m.cfg.StunServers) == 0 || hub == nil || ready == nil {
		return true
	}
	if addr := hub.LocalAddr(); addr == nil || addr.IP.IsLoopback() {
		return true
	}
	timeout := time.Duration(m.cfg.StunProbeTimeoutMS)*time.Millisecond*4 + 2*stunMinResolveBudget + 4*time.Second
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-ready:
		return true
	case <-timer.C:
		return false
	case <-ctx.Done():
		return false
	}
}

// startPunch 经现有链路（通常是中继）启动持续打洞循环。
func (m *meshLifecycle) startPunch(peer NodeID, via PeerLink) {
	if m.cfg.DisablePunch || via == nil || !via.IsRelayed() {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	ctx := m.runCtx
	link := m.links[peer]
	if ctx == nil || ctx.Err() != nil || link == nil || !link.IsRelayed() {
		return
	}
	m.punchMu.Lock()
	run := m.ensurePunchRunLocked(peer)
	if run.result == "direct" || run.acked {
		// 当前链路已是中继，旧轮次的直连结论不再成立：清掉后再开始新一轮。
		run.result = ""
		run.acked = false
		run.requestNonce = 0
		run.requestUntil = time.Time{}
		run.probeNonce = 0
		run.probeUntil = time.Time{}
		run.probeKind = ""
	}
	if run.retrying {
		m.punchMu.Unlock()
		return
	}
	run.retrying, run.retryKind, run.result = true, "wss", ""
	m.punchMu.Unlock()
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer func() {
			m.punchMu.Lock()
			run.retrying = false
			m.punchMu.Unlock()
		}()
		m.punchLoop(ctx, peer, run)
	}()
}

// punchLoop 在 WSS 链路上持续重试打洞，直到直连升级成功或达到总时限。
func (m *meshLifecycle) punchLoop(ctx context.Context, peer NodeID, run *punchRun) {
	backoff := punchRetryBase
	deadline := time.Now().Add(punchRetryLimit)
	for round := uint32(0); ; round++ {
		if ctx.Err() != nil {
			return
		}
		via := m.linkForPeer(peer)
		if via == nil || !via.IsRelayed() {
			return
		}
		if time.Now().After(deadline) {
			m.punchMu.Lock()
			// 已确认直连的对端不因超时降级（对齐 punch.rs `on_timeout` 里的
			// `if !entry.acked`）：它已经通了，再打一个 failed 只会误导状态展示。
			if run.result != "direct" && !run.acked {
				run.result = "failed"
			}
			m.punchMu.Unlock()
			return
		}
		wait := backoff
		if m.punchOnce(ctx, peer, via, run, round) {
			wait = max(wait, punchProbeWindow)
		}
		timer := time.NewTimer(min(wait, time.Until(deadline)))
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return
		}
		backoff = min(2*backoff, punchRetryMax)
	}
}

// punchOnce 发一轮 PunchRequest，返回是否已送出信令。
func (m *meshLifecycle) punchOnce(ctx context.Context, peer NodeID, via PeerLink, run *punchRun, round uint32) bool {
	if !m.waitBootStun(ctx) {
		return false
	}
	cands := m.localCandidates()
	if ctx.Err() != nil || len(cands) == 0 {
		return false
	}
	nonce := randUint64()
	m.punchMu.Lock()
	if run.result == "direct" {
		m.punchMu.Unlock()
		return false
	}
	run.requestNonce = nonce
	run.requestUntil = time.Now().Add(punchProbeWindow)
	run.retryKind = punchKindForCandidates(cands)
	m.punchMu.Unlock()

	// encodePunchFrame 会按 MaxPunchPayload 裁剪，且优先丢 Host 候选：
	// 反射地址是唯一可能打通的直连目标，被裁掉对端就再也打不到本端。
	// `cands` 本身保持原样，本轮探测与统计仍按完整候选表走。
	msg := &PunchMessage{PunchReq: &PunchRequest{From: m.cfg.NodeID, Candidates: cands, Nonce: nonce}}
	frame, err := m.encodePunchFrame(peer, msg)
	if err != nil {
		return false
	}
	if err := via.Send(ctx, frame); err != nil {
		return false
	}
	if m.cfg.Verbose {
		log.Printf("[mesh] 经中继向 %x 发起打洞（第 %d 轮，候选 %d 个，对称NAT=%v）", peer[:4], round+1, len(cands), m.isSymmetricNat())
	}
	return true
}

func (m *meshLifecycle) ensurePunchRunLocked(peer NodeID) *punchRun {
	if m.punch == nil {
		m.punch = make(map[NodeID]*punchRun)
	}
	run := m.punch[peer]
	if run == nil {
		run = &punchRun{}
		m.punch[peer] = run
	}
	return run
}

func (m *meshLifecycle) punchState(peer NodeID) (string, string) {
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	run := m.punch[peer]
	if run == nil {
		return "", ""
	}
	switch {
	case run.result == "direct":
		return "direct", run.probeKind
	case time.Now().Before(run.probeUntil):
		return "probing", run.probeKind
	case run.retrying:
		return "retrying", run.retryKind
	case run.result == "failed":
		return "failed", "wss"
	default:
		return "", ""
	}
}

// markPunchAcked 报告本轮是否是**第一次**收到直连证据。
//
// 对照 MobiHop punch.rs `on_punch_ack`：确认标记一旦置位，同一轮的后续 Ack
// 直接丢弃。返回 false 时调用方必须原样返回，不做任何升级动作。
func (m *meshLifecycle) markPunchAcked(peer NodeID) bool {
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	// 会话记录可能尚未建立（Ack 先于本地 beginProbe 到达），这里惰性创建：
	// 上游的 `entry` 同样在收到任何打洞信令时就会 or_insert 出来。
	run := m.ensurePunchRunLocked(peer)
	if run.acked {
		return false
	}
	run.acked = true
	return true
}

func (m *meshLifecycle) punchNonceMatches(peer NodeID, nonce uint64, includeProbe bool) bool {
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	run := m.punch[peer]
	if run == nil {
		return false
	}
	now := time.Now()
	return (run.requestNonce == nonce && now.Before(run.requestUntil)) ||
		(includeProbe && run.probeNonce == nonce && now.Before(run.probeUntil))
}

// punchKindForCandidates 挑一个最值得展示的候选类型（IPv6 > STUN > Host）。
func punchKindForCandidates(cands []Candidate) string {
	kind := ""
	for _, c := range cands {
		a := candidateUDP(c)
		if a == nil {
			continue
		}
		switch c.Kind {
		case CandidateServerReflexive:
			if a.IP.To4() == nil {
				return "ipv6"
			}
			if kind == "" {
				kind = "stun"
			}
		case CandidateHost:
			if a.IP.To4() == nil {
				return "ipv6"
			}
			if kind == "" {
				kind = "host"
			}
		}
	}
	if kind == "" {
		return "wss"
	}
	return kind
}

// handlePunch 处理打洞信令和探针。remote 是 UDP 的真实源地址，WSS 上为 nil。
func (m *meshLifecycle) handlePunch(peer NodeID, parsed *Frame, remote *net.UDPAddr) {
	if m.cfg.DisablePunch || parsed.Src != peer || parsed.Dst != m.cfg.NodeID || peer == m.cfg.NodeID {
		return
	}
	msg, err := DecodePunchMessage(parsed.Payload)
	if err != nil {
		return
	}
	m.mu.Lock()
	replyLink, ctx, hub, fsm := m.links[peer], m.runCtx, m.hub, m.fsm
	m.mu.Unlock()
	if replyLink == nil || ctx == nil || ctx.Err() != nil || fsm == nil || !fsm.HasSession(peer) {
		return
	}
	switch {
	case msg.PunchReq != nil:
		req := msg.PunchReq
		if req.From != peer || !replyLink.IsRelayed() || !isRelayedPunchSignal(hub, remote) {
			return
		}
		// 同一 (peer, nonce) 只回一次：经 UDP 中继 + 房间双路径到达的重复帧
		// 若各自回包，双方会互相把对方的重复请求当成新一轮探测。
		if !m.markPunchSeen(true, peer, req.Nonce) {
			return
		}
		reply := &PunchMessage{PunchReply: &PunchReply{
			From: m.cfg.NodeID, Candidates: m.localCandidates(), Nonce: req.Nonce,
		}}
		if frame, e := m.encodePunchFrame(peer, reply); e == nil {
			_ = replyLink.Send(ctx, frame)
		}
		m.beginProbe(peer, req.Candidates, req.Nonce)
	case msg.PunchReply != nil:
		reply := msg.PunchReply
		if reply.From != peer || !replyLink.IsRelayed() || !isRelayedPunchSignal(hub, remote) || !m.punchNonceMatches(peer, reply.Nonce, false) {
			return
		}
		if !m.markPunchSeen(false, peer, reply.Nonce) {
			return
		}
		m.beginProbe(peer, reply.Candidates, reply.Nonce)
		// 收到对方合法 PunchReply 之后才允许开多 socket 池（见 startBirthdayPunch）：
		// 这是「对端已同意本轮打洞」的证据，避免被单帧请求诱导占用大量临时端口。
		m.punchMu.Lock()
		run := m.ensurePunchRunLocked(peer)
		probeNonce := run.probeNonce
		m.punchMu.Unlock()
		if probeNonce == reply.Nonce {
			if frame, e := m.encodePunchFrame(peer, &PunchMessage{PunchProbe: &PunchProbe{
				From: m.cfg.NodeID, Nonce: reply.Nonce,
			}}); e == nil {
				m.startBirthdayPunch(peer, reply.Candidates, reply.Nonce, frame)
			}
		}
	case msg.PunchProbe != nil:
		probe := msg.PunchProbe
		// ⚠️ 经中继转发来的帧源地址是**中继**，不是对端。把它当直连证据会把
		// 中继腿换成「到中继地址的直连腿」（Send 不再经中继，对端收不到），
		// 真机症状：握手已成功、via=udp、rtt 有值，但 ping 100% 丢。
		// 只有真正从对端地址直发的探针才算直连可达。
		if probe.From != peer || !isDirectPunchSource(hub, remote) || m.isVirtualMeshIP(remote.IP) || !m.punchNonceMatches(peer, probe.Nonce, true) {
			return // 没有真实源地址 / 中继回显 / 隧道自环：都不算直连
		}
		ack := &PunchMessage{PunchAck: &PunchAck{From: m.cfg.NodeID, Nonce: probe.Nonce}}
		if frame, e := m.encodePunchFrame(peer, ack); e == nil {
			_ = hub.SendProbeTo(ctx, remote, frame)
		}
		// 反向证明（probe-back）：让对端也从我们的真实地址看到一条 PunchProbe，
		// 它回 Ack 后双方都有「对端直连可达」的证据。每个 (peer,nonce) 只发一次。
		if m.shouldProbeBack(peer, probe.Nonce) {
			back := &PunchMessage{PunchProbe: &PunchProbe{From: m.cfg.NodeID, Nonce: probe.Nonce}}
			if frame, e := m.encodePunchFrame(peer, back); e == nil {
				_ = hub.SendProbeTo(ctx, remote, frame)
			}
		}
		m.upgradeToDirect(peer, remote)
	case msg.PunchAck != nil:
		ack := msg.PunchAck
		if ack.From != peer || !isDirectPunchSource(hub, remote) || m.isVirtualMeshIP(remote.IP) || !m.punchNonceMatches(peer, ack.Nonce, true) {
			return
		}
		// 同一轮的重复 Ack 只认第一条（对齐 punch.rs `if entry.nonce != *nonce || entry.acked`）：
		// 双向探测会让双方各自回多条 Ack，重复升级会反复锁档位、刷日志。
		if !m.markPunchAcked(peer) {
			return
		}
		if m.cfg.Verbose {
			log.Printf("[mesh] 收到 PunchAck：%x 直连可达 %s", peer[:4], remote)
		}
		m.upgradeToDirect(peer, remote)
	}
}

func isRelayedPunchSignal(hub *UdpHub, remote *net.UDPAddr) bool {
	return remote == nil || (hub != nil && hub.isRelayAddr(remote))
}

func isDirectPunchSource(hub *UdpHub, remote *net.UDPAddr) bool {
	return hub != nil && remote != nil && !hub.isRelayAddr(remote)
}

// upgradeFromProbe 用「探针 Pong 的真实来源地址」作为直连证据升级链路。
//
// 与 PunchProbe 路径的区别：打洞要先把候选交换出去、再靠端口预测命中，
// 对双层 NAT / 对称 NAT 经常打不通；而探针是**周期性单向发包**，只要对端能回
// Pong，就说明这个源地址到本机双向可达 —— 这在已知道路地址（同一 LAN、
// EasyTier、公网直连）时立刻可用，不该被困在打洞失败里白白多走一趟中继。
//
// 判据与 PunchProbe 路径保持一致（见 punch_runtime.go OnFrame 的 MsgHolePunch 分支）：
//   - 源地址必须是真实对端，不是中继回显；
//   - 不能是虚拟组网地址（会被 TUN 送回自己的隧道口，制造假直连）。
//
// 只记 Pong 不发新包：重复调用安全，直连已生效时由 upgradeToDirect 自行短路。
func (m *meshLifecycle) upgradeFromProbe(peer NodeID, remote *net.UDPAddr) {
	if remote == nil || m.probes == nil || m.hub == nil {
		return
	}
	if !isDirectPunchSource(m.hub, remote) || m.isVirtualMeshIP(remote.IP) {
		return
	}
	m.mu.Lock()
	cur := m.links[peer]
	alreadyDirect := cur != nil && !cur.IsRelayed()
	m.mu.Unlock()
	if alreadyDirect {
		return
	}
	m.upgradeToDirect(peer, remote)
	// ⚠️ 换链路之后必须重启该 peer 的接收循环（与中继切换同一约束，见
	// lifecycle_mesh.go 的 WSS 分支）：旧循环绑在原来的链路上，新链路上的
	// 握手帧 / 数据帧没人读，症状是 via 显示直连但 handshakeOK 一直是 0。
	m.mu.Lock()
	recvCtx := m.runCtx
	m.mu.Unlock()
	if recvCtx != nil {
		m.syncRecvLoops(recvCtx)
	}
	// 换链路会让进行中的握手作废，需要在新链路上重发 Init。
	if _, ok := m.fsm.Session(peer); !ok {
		if pub := m.peerStaticKey(peer); len(pub) == 32 {
			_ = m.fsm.StartOutbound(peer, pub)
		}
	}
}

// beginProbe 向对端候选喷洒 PunchProbe（窗口 3s、间隔 100ms）。
//
// 本端判为对称映射并收到公网反射候选时，沿用固定范围的端口探测。
func (m *meshLifecycle) beginProbe(peer NodeID, cands []Candidate, nonce uint64) {
	usable := make([]Candidate, 0, len(cands))
	targets := make([]*net.UDPAddr, 0, len(cands))
	hardSym := m.isSymmetricNat()
	// 反射候选先打（见 probeTargets）：对端通告顺序不可信，尤其是优先级排序后
	// Host 会排在最前，照抄顺序会把对称 NAT 的端口预测整体推后一位。
	// 本机是对称 NAT 时连 Host 也不打（见 directProbeTargets）。
	ordered := probeTargets(cands)
	if hardSym {
		ordered = directProbeTargets(cands)
	}
	for _, c := range ordered {
		if a := candidateUDP(c); a != nil {
			// 虚拟 IP 候选一律不打：探针会被本机 TUN 送回对端隧道口，
			// 制造出「已直连」的假象（见 isVirtualMeshIP）。
			// 地址族收不进来的候选同样跳过：对端候选可能带本端 socket 发不到的一族，
			// 打过去只会静默丢包，还会把 punch 标签记成那一族。
			if a.Port != 0 && !a.IP.IsUnspecified() && !a.IP.IsMulticast() && !m.isVirtualMeshIP(a.IP) &&
				m.hubAcceptsFamily(a.IP.To4() != nil) {
				usable = append(usable, c)
				targets = append(targets, a)
			}
		}
	}
	if len(targets) == 0 {
		return
	}
	msg := &PunchMessage{PunchProbe: &PunchProbe{From: m.cfg.NodeID, Nonce: nonce}}
	frame, err := m.encodePunchFrame(peer, msg)
	if err != nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	hub, ctx := m.hub, m.runCtx
	link := m.links[peer]
	if ctx == nil || ctx.Err() != nil || hub == nil || link == nil || !link.IsRelayed() {
		return
	}
	deadline := time.Now().Add(punchProbeWindow)
	// 打不通时最需要知道的就是「到底往哪些地址发过包」：候选数量对不上、
	// 反射地址缺失、地址族被过滤，都只在这条日志里看得出来。
	if m.cfg.Verbose {
		log.Printf("[mesh] 打洞探测目标 peer=%x 数量=%d: %v", peer[:4], len(targets), targets)
	}
	// 宽幅端口扫描只在本端对称、对端锥形时启用（见 shouldSprayHardSym）：
	// 双方都对称时单轮命中率过低，配额应留给多 socket 打洞而不是重复包。
	spray := shouldSprayHardSym(hardSym, usable)
	kind := punchKindForCandidates(usable)
	if hardSym && hasIPv4Reflexive(usable) {
		kind = "port-predict"
	}
	m.punchMu.Lock()
	run := m.ensurePunchRunLocked(peer)
	if run.result == "direct" || time.Now().Before(run.probeUntil) {
		m.punchMu.Unlock()
		return
	}
	run.probeNonce, run.probeUntil, run.probeKind = nonce, deadline, kind
	// 新一轮开始：清掉上一轮的确认标记（对齐 punch.rs 在 on_punch_request /
	// 发起新一轮时把 `acked` 复位），否则本轮永远不会再接受新的直连证据。
	run.acked = false
	m.punchMu.Unlock()
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(punchProbeInterval)
		defer ticker.Stop()
		budget := m.punchBudget
		for ctx.Err() == nil && time.Now().Before(deadline) {
			now := nowMS()
			for _, addr := range targets {
				if budget != nil && !budget.Allow(peer, now) {
					continue
				}
				_ = hub.SendProbeTo(ctx, addr, frame)
			}
			if spray {
				for _, addr := range m.hardSymTargets(peer, usable, hardSymBatch) {
					if budget != nil && !budget.Allow(peer, now) {
						continue
					}
					_ = hub.SendProbeTo(ctx, addr, frame)
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
}

// hubAcceptsFamily 报告当前 hub 的 socket 能否向该地址族发包（未建 hub 时视为可以）。
func (m *meshLifecycle) hubAcceptsFamily(v4 bool) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.hub.acceptsFamily(v4)
}

func hasIPv4Reflexive(cands []Candidate) bool {
	for _, candidate := range cands {
		if candidate.Kind == CandidateServerReflexive && isIPv4PublicCandidate(candidateUDP(candidate)) {
			return true
		}
	}
	return false
}

// resetPeerQuality 换链后清旧链路质量样本并重发邻居声明（对齐 replace_link
// 的 measurements/quality/loss 清零 + 同步节流复位）。调用时**不得持有 m.mu**。
func (m *meshLifecycle) resetPeerQuality(peer NodeID) {
	if m.probes != nil {
		m.probes.ResetPeer(peer)
	}
	m.refreshNeighbors()
}

// upgradeToDirect 把该对端的链路替换为到候选地址的直连 hubLink。
//
// 只有「当前是中继腿」时才替换：直连已经可用时不做无谓切换。
func (m *meshLifecycle) upgradeToDirect(peer NodeID, addr *net.UDPAddr) {
	if addr == nil {
		return
	}
	addr = canonicalAddr(addr)
	m.mu.Lock()
	cur := m.links[peer]
	if m.hub == nil || cur == nil || (m.runCtx != nil && m.runCtx.Err() != nil) {
		m.mu.Unlock()
		return
	}
	if !cur.IsRelayed() {
		// 直连已经生效（例如 onIncoming 先完成升级）：仍然要锁定档位，
		// 否则降级控制器会按残留的 WSS 探针窗口把已建立的 P2P 切回中继。
		m.mu.Unlock()
		if m.degrade != nil {
			m.degrade.LockDirect(peer)
		}
		return
	}
	m.links[peer] = m.hub.LinkTo(addr)
	if m.degrade != nil {
		m.degrade.LockDirect(peer)
	}
	m.punchMu.Lock()
	run := m.ensurePunchRunLocked(peer)
	run.result, run.probeKind = "direct", punchAddrKind(addr)
	m.punchMu.Unlock()
	m.mu.Unlock()
	// 换链：清中继期残留质量样本，让新直连边权与邻居宣告立即按新链路基线计算。
	m.resetPeerQuality(peer)
	if m.cfg.Verbose {
		log.Printf("[mesh] 打洞成功：%x 升级为直连 %s", peer[:4], addr)
	}
}

func punchAddrKind(addr *net.UDPAddr) string {
	if addr == nil {
		return "wss"
	}
	if addr.IP.To4() == nil {
		return "ipv6"
	}
	if addr.IP.IsPrivate() {
		return "host"
	}
	return "stun"
}
