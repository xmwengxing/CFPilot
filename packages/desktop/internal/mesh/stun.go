package mesh

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"fmt"
	"net"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// STUN 客户端（RFC 5389 Binding + XOR-MAPPED-ADDRESS）。
//
// ## 对齐与边界
//
// 对齐 MobiHop `crates/mobihop-transport/src/stun.rs` 的**最小可用子集**：
//   - 同一个 UdpHub socket 发出 Binding Request（⚠️ 必须复用监听 socket，
//     另开 socket 会拿到不同的 NAT 映射，后续打洞端口就对不上）；
//   - 解析 XOR-MAPPED-ADDRESS（回退 MAPPED-ADDRESS）；
//   - 多服务器并发探测，按「映射是否一致」保守判定 NAT 形态：
//     全部一致           → 锥形（保守按 NAT3，未做 CHANGE-REQUEST 细分）
//     同 IP 不同端口     → NAT4（对称）
//     不同 IP 的映射     → NAT4（地址相关映射）
//     无有效应答         → Unknown
//
// 未实现（如实标注，避免假装完整）：CHANGE-REQUEST 的 NAT1/NAT2 细分、
// OTHER-ADDRESS、以及 Public（无 NAT）判定 —— 后者需要知道本机公网出口地址，
// 单靠 STUN 映射无法可靠区分「无 NAT」与「端口保持型锥形」。
const (
	stunMagicCookie     uint32 = 0x2112A442
	stunBindingRequest  uint16 = 0x0001
	stunBindingResponse uint16 = 0x0101
	stunAttrMapped      uint16 = 0x0001
	stunAttrXorMapped   uint16 = 0x0020
	stunHeaderLen              = 20
	stunFamilyIPv4      byte   = 0x01
	stunFamilyIPv6      byte   = 0x02
	DefaultStunProbeMS         = 1500
	MinStunProbeMS             = 100
	MaxStunProbeMS             = 30000
)

// DefaultStunServers 对齐 MobiHop 的默认公共池（多家不同运营商，覆盖国内外）。
//
// 多放几家是为了在运营商屏蔽 / 单点抖动时仍有观测可用：对称 NAT 的模式推导
// 至少要 2 条有效观测，只剩 1 条时会退化成「不判定」（见 symMinServers）。
var DefaultStunServers = []string{
	"stun.cloudflare.com:3478",
	"stun.l.google.com:19302",
	"stun.miwifi.com:3478",
	"stun.qq.com:3478",
	"stun.hitv.com:3478",
	"stun.chat.bilibili.com:3478",
	"stun.nextcloud.com:443",
}

// defaultStunServerIPs 是上面默认池的地址兜底（与 DefaultStunServers 一一对应）。
//
// 域名解析在部分网络下会整批失败（运营商 DNS 对陌生域名丢包），而 STUN 是
// 组网判定 NAT 的第一步，解析失败就等于永远拿不到公网映射。这里给出直连地址，
// 只有当某一轮**全部域名都解析失败**时才会启用，正常网络不读取它。
//
// 公共 STUN 的任播 / 集群地址会变，使用前必须先用域名解析成功一次；这里的值
// 仅作「解析器不可用」时的最后兜底，不对解析结果做任何假设。
var defaultStunServerIPs = map[string]string{
	"stun.cloudflare.com:3478":    "162.159.207.0:3478",
	"stun.l.google.com:19302":     "74.125.250.129:19302",
	"stun.miwifi.com:3478":        "111.206.174.3:3478",
	"stun.qq.com:3478":            "175.178.155.243:3478",
	"stun.hitv.com:3478":          "175.6.157.108:3478",
	"stun.chat.bilibili.com:3478": "106.12.71.140:3478",
	"stun.nextcloud.com:443":      "46.225.95.169:443",
}

// stunResolveCache 缓存 STUN 服务器的解析结果（成功结果长期复用）。
//
// 运营商的 DNS 在部分网络下会对频繁查询的域名丢包（表现为并发解析只有少数
// 成功、后续整批 i/o timeout），而 STUN 每轮都要解析同一批域名。缓存成功结果
// 后，只要有一次解析成功，后续轮次就不再依赖 DNS，探测恢复稳定。
var stunResolveCache sync.Map // map[string]*net.UDPAddr

// cachedStunAddr 返回缓存里的解析结果。
func cachedStunAddr(family int, srv string) *net.UDPAddr {
	key := fmt.Sprintf("%d|%s", family, srv)
	if v, ok := stunResolveCache.Load(key); ok {
		if addr, ok := v.(*net.UDPAddr); ok {
			return addr
		}
	}
	return nil
}

// cacheStunAddr 记录解析结果，供后续轮次直接复用。
func cacheStunAddr(family int, srv string, addr *net.UDPAddr) {
	if addr == nil {
		return
	}
	stunResolveCache.Store(fmt.Sprintf("%d|%s", family, srv), addr)
}

// StunMapping 是一次成功探测的结果（服务器看到的「我们的公网 IP:端口」）。
type StunMapping struct {
	Server  string
	Address string // ip:port
	IP      string
	Port    int
}

// NatAssessment 是 NAT 判定结果（供状态面板展示）。
type NatAssessment struct {
	// Type：Unknown / NAT3（锥形，保守）/ NAT4（对称）/ Public（v6 无 NAT）
	Type string `json:"type"`
	// Reflexive 是某一致映射（ip:port），仅当探测成功时存在。
	Reflexive string `json:"reflexive,omitempty"`
	// Reflexive6 是 IPv6 侧的反射地址（无 NAT 时即本机全球地址）。
	// IPv6 轮探测到它就足以作为免映射直连候选，无需端口映射。
	Reflexive6 string `json:"reflexive6,omitempty"`
	// Observations 是各服务器的原始观测（诊断用）。
	Observations []StunMapping `json:"observations,omitempty"`
	// punchReflexive 仅供打洞使用：公网 IP 一致但端口变化时，保留一条观测供端口探测。
	punchReflexive string
	// Pattern 是对称 NAT 的端口分配模式；非对称或观测不足时 Kind 为空。
	Pattern SymmetricPattern
	// PortStep 是预测步长（同 Pattern.Step），便于打洞侧直接读取。
	PortStep int
}

// SymmetricPattern 是对称 NAT（APDM）的端口分配模式。
//
// 对照 MobiHop `crates/mobihop-transport/src/stun.rs` 的 `SymmetricPattern`：
// 打洞策略据此在「定向小步长预测」与「宽幅洗牌扫描」之间选择。
// 纯观测推导，不做额外探测。
type SymmetricPattern struct {
	// Kind 是 easy-inc / easy-dec / hard。
	Kind string
	// Step 是相邻映射端口的步长（仅 easy 型有意义）。
	Step int
	// BasePort 是后续预测的基准端口：递增型取最大观测，递减型取最小观测。
	BasePort int
}

const (
	// symMaxEasyStep 是小步长上限：超过它就不再视为「易预测」。
	symMaxEasyStep = 16
	// symMinServers 是推导对称模式所需的最少有效观测。
	symMinServers = 2
	// stunSoftSettle 是「观测已够」后仍等待的宽限，用于顺手多收几家再下判断。
	//
	// 必须远小于 DefaultStunProbeMS：组网默认单轮只有 1.5s，宽限若比它长，
	// 软早退就永远不会触发，等于白等满一轮。
	stunSoftSettle = 250 * time.Millisecond
	// stunMinResolveBudget 是解析阶段的最低预算：冷启动首个查询可能数秒才回。
	// 对齐 MobiHop STUN_DNS_TIMEOUT=12s；另有 2s 软截止：已拿到至少 3 家时
	// 提前停止等待慢域名，用已解析的地址先发包（不必等全部域名超时）。
	stunMinResolveBudget = 12 * time.Second
	stunDNSSoftWait      = 2 * time.Second
	stunDNSEarlyEnough   = 3
)

func (p SymmetricPattern) Label() string { return p.Kind }

// SymmetricPatternOf 从观测推导对称 NAT 的端口分配模式。
//
// 仅当「同一公网 IP 下观测到 ≥2 个不同映射端口」时返回 ok=true；
// 锥形（EIM）、多公网出口（ADM）或观测不足时返回 false。
//
// obs 必须**按发送顺序**排列（见 StunObservations 的排序说明）：
// 递增 / 递减是相对时间顺序的，按回包先后排序会把顺序打乱，
// 于是 EasyInc 被误判成 Hard、方向也可能反过来。
func SymmetricPatternOf(obs []StunMapping) (SymmetricPattern, bool) {
	successes := make([]StunMapping, 0, len(obs))
	for _, o := range obs {
		if o.Port > 0 && o.IP != "" {
			successes = append(successes, o)
		}
	}
	if len(successes) < symMinServers {
		return SymmetricPattern{}, false
	}
	// 优先取 IPv4 观测（NAT 主要发生在 IPv4）；没有则取首个观测的 IP。
	primary := ""
	for _, o := range successes {
		if ip := net.ParseIP(o.IP); ip != nil && ip.To4() != nil {
			primary = o.IP
			break
		}
	}
	if primary == "" {
		primary = successes[0].IP
	}
	ports := make([]int, 0, len(successes))
	for _, o := range successes {
		if o.IP == primary {
			ports = append(ports, o.Port)
		}
	}
	if len(ports) < symMinServers {
		return SymmetricPattern{}, false
	}
	minPort, maxPort := ports[0], ports[0]
	for _, p := range ports[1:] {
		if p < minPort {
			minPort = p
		}
		if p > maxPort {
			maxPort = p
		}
	}
	if minPort == maxPort {
		// 同 IP 同端口 ⇒ EIM，不是对称 NAT。
		return SymmetricPattern{}, false
	}

	posDeltas := make([]int, 0, len(ports))
	negDeltas := make([]int, 0, len(ports))
	for i := 1; i < len(ports); i++ {
		d := ports[i] - ports[i-1]
		if d > 0 {
			posDeltas = append(posDeltas, d)
		} else if d < 0 {
			negDeltas = append(negDeltas, -d)
		}
	}
	maxBurst := symMaxEasyStep * 4
	if len(negDeltas) == 0 && len(posDeltas) > 0 {
		step := medianInt(posDeltas)
		if step >= 1 && step <= symMaxEasyStep && maxInt(posDeltas) <= maxBurst {
			return SymmetricPattern{Kind: "easy-inc", Step: step, BasePort: maxPort}, true
		}
	} else if len(posDeltas) == 0 && len(negDeltas) > 0 {
		step := medianInt(negDeltas)
		if step >= 1 && step <= symMaxEasyStep && maxInt(negDeltas) <= maxBurst {
			return SymmetricPattern{Kind: "easy-dec", Step: step, BasePort: minPort}, true
		}
	} else {
		// 并发探测下内核偶发 1~2 端口乱序到达：整体跨度紧凑且排序后相邻步长小时仍判 Easy。
		sorted := append([]int(nil), ports...)
		sort.Ints(sorted)
		diffs := make([]int, 0, len(sorted))
		for i := 1; i < len(sorted); i++ {
			if d := sorted[i] - sorted[i-1]; d > 0 {
				diffs = append(diffs, d)
			}
		}
		spanLimit := symMaxEasyStep * len(ports) * 2
		if len(diffs) > 0 {
			step := medianInt(diffs)
			if step >= 1 && step <= symMaxEasyStep && maxPort-minPort <= spanLimit {
				if ports[len(ports)-1] >= ports[0] {
					return SymmetricPattern{Kind: "easy-inc", Step: step, BasePort: maxPort}, true
				}
				return SymmetricPattern{Kind: "easy-dec", Step: step, BasePort: minPort}, true
			}
		}
	}
	return SymmetricPattern{Kind: "hard", BasePort: ports[len(ports)-1]}, true
}

// medianInt 返回中位数（偶数取两中值平均，向下取整）。
func medianInt(vals []int) int {
	if len(vals) == 0 {
		return 0
	}
	s := append([]int(nil), vals...)
	sort.Ints(s)
	mid := len(s) / 2
	if len(s)%2 == 0 {
		return (s[mid-1] + s[mid]) / 2
	}
	return s[mid]
}

// maxInt 返回最大值。
func maxInt(vals []int) int {
	m := 0
	for i, v := range vals {
		if i == 0 || v > m {
			m = v
		}
	}
	return m
}

// looksLikeSTUN 判断一个 UDP 数据包是否是 STUN 报文（magic cookie 校验）。
func looksLikeSTUN(b []byte) bool {
	if len(b) < stunHeaderLen {
		return false
	}
	return binary.BigEndian.Uint32(b[4:8]) == stunMagicCookie
}

// buildBindingRequest 生成一条无属性的 Binding Request。
func buildBindingRequest(txid [12]byte) []byte {
	buf := make([]byte, stunHeaderLen)
	binary.BigEndian.PutUint16(buf[0:2], stunBindingRequest)
	binary.BigEndian.PutUint16(buf[2:4], 0) // 无属性
	binary.BigEndian.PutUint32(buf[4:8], stunMagicCookie)
	copy(buf[8:20], txid[:])
	return buf
}

// parseBindingResponse 解析 Binding Success Response，提取映射地址。
//
// txid 是本次请求的事务 ID：XOR-MAPPED-ADDRESS 的 IPv6 地址要与
// `magic cookie || txid` 逐字节异或，不传进来就还原不出真实地址（旧实现
// 只处理了 IPv4，IPv6 会直接拿到被异或过的值）。
func parseBindingResponse(b []byte, txid [12]byte) (addr string, port int, err error) {
	if len(b) < stunHeaderLen {
		return "", 0, fmt.Errorf("stun: 报文过短")
	}
	if binary.BigEndian.Uint32(b[4:8]) != stunMagicCookie {
		return "", 0, fmt.Errorf("stun: magic cookie 不符")
	}
	if binary.BigEndian.Uint16(b[0:2]) != stunBindingResponse {
		return "", 0, fmt.Errorf("stun: 非 Binding Success Response")
	}
	msgLen := int(binary.BigEndian.Uint16(b[2:4]))
	if stunHeaderLen+msgLen > len(b) {
		return "", 0, fmt.Errorf("stun: 声明长度超出报文")
	}
	var mapped, xorMapped string
	var mappedPort, xorPort int
	for off := stunHeaderLen; off+4 <= stunHeaderLen+msgLen; {
		typ := binary.BigEndian.Uint16(b[off : off+2])
		alen := int(binary.BigEndian.Uint16(b[off+2 : off+4]))
		valStart := off + 4
		if valStart+alen > len(b) {
			return "", 0, fmt.Errorf("stun: 属性越界")
		}
		val := b[valStart : valStart+alen]
		switch typ {
		case stunAttrXorMapped:
			xorMapped, xorPort, _ = parseAddressAttr(val, true, txid)
		case stunAttrMapped:
			mapped, mappedPort, _ = parseAddressAttr(val, false, txid)
		}
		// 属性按 4 字节对齐
		off = valStart + alen
		if pad := alen % 4; pad != 0 {
			off += 4 - pad
		}
	}
	if xorMapped != "" {
		return xorMapped, xorPort, nil
	}
	if mapped != "" {
		return mapped, mappedPort, nil
	}
	return "", 0, fmt.Errorf("stun: 无 MAPPED/XOR-MAPPED 属性")
}

// parseAddressAttr 解析 MAPPED-ADDRESS / XOR-MAPPED-ADDRESS 属性体。
//
// ⚠️ 属性体布局（RFC 5389 §15.1/§15.2）是：
//
//	[0]    保留（恒 0）
//	[1]    地址族（0x01 = IPv4，0x02 = IPv6）
//	[2:4]  端口（大端）
//	[4:]   地址
//
// 旧实现把 `val[0]` 当地址族、`val[1:3]` 当端口，于是每一个真实 STUN 响应都会
// 解析成「未知地址族 / 属性过短」，`natType` 永远 Unknown、候选表里永远没有反射地址
// （真机定位：Cloudflare 回包 32 字节，`00 20 00 08 | 00 01 36 7c ...`）。
func parseAddressAttr(val []byte, xor bool, txid [12]byte) (ip string, port int, err error) {
	if len(val) < 8 {
		return "", 0, fmt.Errorf("stun: 地址属性过短")
	}
	family := val[1]
	p := int(binary.BigEndian.Uint16(val[2:4]))
	var addr []byte
	switch family {
	case stunFamilyIPv4:
		addr = append([]byte(nil), val[4:8]...)
	case stunFamilyIPv6:
		if len(val) < 20 {
			return "", 0, fmt.Errorf("stun: IPv6 属性过短")
		}
		addr = append([]byte(nil), val[4:20]...)
	default:
		return "", 0, fmt.Errorf("stun: 未知地址族 %#x", family)
	}
	if xor {
		// XOR-MAPPED-ADDRESS：端口 ^ (magic>>16)；地址与 `magic cookie || txid` 逐字节异或
		// （IPv4 用前 4 字节，IPv6 用完整 16 字节，RFC 5389 §15.2）。
		p ^= int(stunMagicCookie >> 16)
		mask := make([]byte, 16)
		binary.BigEndian.PutUint32(mask[0:4], stunMagicCookie)
		copy(mask[4:16], txid[:])
		for i := 0; i < len(addr) && i < len(mask); i++ {
			addr[i] ^= mask[i]
		}
	}
	ip = net.IP(addr).String()
	return ip, p, nil
}

// DiscoverNat 用**同一个 UdpHub socket**并发探测多个 STUN 服务器。
//
// ctx 取消 / 超时即返回已收集到的观测（可能为空）。失败只返回 Unknown，
// 绝不阻断组网（与 MobiHop 的异步后台探测语义一致）。
func DiscoverNat(ctx context.Context, hub *UdpHub, servers []string, timeout time.Duration) NatAssessment {
	return DiscoverNatFamily(ctx, hub, servers, timeout, 4)
}

// DiscoverNatFamily 用指定地址族（4 或 6）探测公共 STUN。
//
// IPv4 轮用来判定 NAT 类型（对称/锥形，NAT 语义只对 v4 有意义）；
// IPv6 轮只为了拿到**反射地址**——IPv6 通常没有 NAT，它就是本机全球地址，
// 直接作为免端口映射的直连候选。
//
// 超时预算**先划给解析，再划给收包**：服务器都是域名，冷启动时个别域名首解析
// 可能要数秒（DNSSEC/上游慢应答），若与探测共用同一个截止时间，解析就吃掉全部预算，
// 结果一条观测都没有（表现为状态永远 Unknown，且 raw 入口计数为 0）。
// 因此这里先并发解析出全部地址，再对已解析地址统一发包。
func DiscoverNatFamily(ctx context.Context, hub *UdpHub, servers []string, timeout time.Duration, family int) NatAssessment {
	if hub == nil || len(servers) == 0 {
		return NatAssessment{Type: "Unknown"}
	}
	if timeout <= 0 {
		timeout = DefaultStunProbeMS * time.Millisecond
	}
	// 0. 并发解析（解析有自己的预算，不与探测抢时间）。
	//
	// 首轮解析要一个**独立且充裕**的预算：冷启动时并发解析 7 个域名，实测首轮
	// 常常只回来一小部分、耗时数秒（之后命中系统缓存才降到毫秒级）。若复用
	// 探测的 1.5s 预算，首轮会几乎全军覆没，状态就停在 Unknown。
	resolveBudget := timeout
	if resolveBudget < stunMinResolveBudget {
		resolveBudget = stunMinResolveBudget
	}
	resolveCtx, stopResolving := context.WithTimeout(ctx, resolveBudget)
	defer stopResolving()
	// 解析结果走 channel：谁先解析出来谁先发包，解析慢的域名不再堵住整轮。
	type resolvedServer struct {
		idx  int
		srv  string
		addr *net.UDPAddr
	}
	resolved := make(chan resolvedServer, len(servers))
	var rg sync.WaitGroup
	for idx, srv := range servers {
		rg.Add(1)
		go func(idx int, srv string) {
			defer rg.Done()
			// 命中缓存就不再查 DNS：这一轮完全不依赖解析器的可用性。
			if addr := cachedStunAddr(family, srv); addr != nil {
				resolved <- resolvedServer{idx: idx, srv: srv, addr: addr}
				return
			}
			addr, err := resolveMeshUDPAddr(resolveCtx, family, srv)
			if err != nil {
				// 解析失败的先交占位，由主循环统一决定是否启用地址兜底。
				resolved <- resolvedServer{idx: idx, srv: srv}
				return
			}
			cacheStunAddr(family, srv, addr)
			resolved <- resolvedServer{idx: idx, srv: srv, addr: addr}
		}(idx, strings.TrimSpace(srv))
	}
	go func() { rg.Wait(); close(resolved) }()
	// 先流式收集解析结果：全部完成立即继续；超过 2s 且已拿到至少 3 家结果时
	// 提前收尾，用已解析地址先发包；否则最多等满 12s 硬预算。
	// 未返回的槽位保留 nil 占位，保证下标与 servers 顺序一致。
	resolvedList := make([]resolvedServer, len(servers))
	for idx, srv := range servers {
		resolvedList[idx] = resolvedServer{idx: idx, srv: strings.TrimSpace(srv)}
	}
	started := time.Now()
	received := 0
	var softC <-chan time.Time
	softTimer := time.NewTimer(stunDNSSoftWait)
	defer softTimer.Stop()
	softC = softTimer.C
	hardTimer := time.NewTimer(time.Until(started.Add(resolveBudget)))
	defer hardTimer.Stop()
collect:
	for received < len(servers) {
		select {
		case rs, ok := <-resolved:
			if !ok {
				break collect
			}
			resolvedList[rs.idx] = rs
			received++
		case <-softC:
			softC = nil
			if received >= stunDNSEarlyEnough {
				break collect
			}
		case <-resolveCtx.Done():
			break collect
		case <-hardTimer.C:
			break collect
		}
	}
	// 决定兜底：全部域名都解析失败时启用内置地址，
	// 否则按原样（解析失败的那几家就不探测）。
	anyResolved := false
	for _, rs := range resolvedList {
		if rs.addr != nil {
			anyResolved = true
			break
		}
	}
	if !anyResolved {
		fallbackCtx, cancelFallback := context.WithTimeout(ctx, 2*time.Second)
		defer cancelFallback()
		for idx, srv := range servers {
			key := strings.TrimSpace(srv)
			if raw, ok := defaultStunServerIPs[key]; ok {
				if addr, aerr := resolveMeshUDPAddr(fallbackCtx, family, raw); aerr == nil {
					resolvedList[idx] = resolvedServer{idx: idx, srv: key, addr: addr}
					continue
				}
			}
		}
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	type waiter struct {
		ch chan StunMapping
	}
	var mu sync.Mutex
	waiters := make(map[[12]byte]*waiter)
	defer func() {
		mu.Lock()
		waiters = make(map[[12]byte]*waiter)
		mu.Unlock()
	}()

	// 复用 hub 的原始报文回调：STUN 不是 32B 帧，走 raw 通道。
	hub.SetRawHandler(func(b []byte) {
		if !looksLikeSTUN(b) {
			return
		}
		var txid [12]byte
		copy(txid[:], b[8:20])
		mu.Lock()
		w := waiters[txid]
		mu.Unlock()
		if w == nil {
			return
		}
		ip, port, err := parseBindingResponse(b, txid)
		if err != nil {
			return
		}
		select {
		case w.ch <- StunMapping{IP: ip, Port: port, Address: net.JoinHostPort(ip, strconv.Itoa(port))}:
		default:
		}
	})

	// perServer 按**发送顺序**（servers 下标）落位，而不是按回包先后 append。
	//
	// 对称 NAT 的端口递增 / 递减是相对时间顺序的判据：并发探测时各服务器
	// RTT 不同，按完成先后收集会把顺序打乱 —— 于是 EasyInc 被判成 Hard、
	// 方向也可能整体反过来（这一步错了，后面的定向预测端口一定落空）。
	var wg sync.WaitGroup
	perServer := make([]*StunMapping, len(servers))
	var rmu sync.Mutex
	ready := 0
	// 软早退：拿到 symMinServers 条观测后再等一小会儿就收工。
	//
	// STUN 池里总有几家在部分运营商下完全不应答（真机常见 3s 才放弃），
	// 死等满 timeout 会把组网页与状态面板的首屏拖上十几秒。判定只需 2 条观测，
	// 多出的时间对结果没有帮助，因此够用就提前返回。
	soft := make(chan struct{})
	var softOnce sync.Once
	for _, rs := range resolvedList {
		idx, srv, addr := rs.idx, rs.srv, rs.addr
		if addr == nil {
			continue
		}
		wg.Add(1)
		go func(idx int, srv string, addr *net.UDPAddr) {
			defer wg.Done()
			if ctx.Err() != nil {
				return
			}
			txid := randomTxID()
			w := &waiter{ch: make(chan StunMapping, 1)}
			mu.Lock()
			waiters[txid] = w
			mu.Unlock()
			defer func() {
				mu.Lock()
				delete(waiters, txid)
				mu.Unlock()
			}()
			if err := hub.SendProbeTo(ctx, addr, buildBindingRequest(txid)); err != nil {
				return
			}
			select {
			case m := <-w.ch:
				m.Server = srv
				rmu.Lock()
				perServer[idx] = &m
				ready++
				hit := ready >= symMinServers
				rmu.Unlock()
				if hit {
					softOnce.Do(func() {
						go func() {
							select {
							case <-time.After(stunSoftSettle):
							case <-ctx.Done():
							}
							close(soft)
						}()
					})
				}
			case <-ctx.Done():
			}
		}(idx, srv, addr)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-soft:
	}
	results := make([]StunMapping, 0, len(servers))
	for _, m := range perServer {
		if m != nil {
			results = append(results, *m)
		}
	}
	return classifyMappings(results, family)
}

// randomTxID 生成 12 字节事务 ID。
func randomTxID() [12]byte {
	var t [12]byte
	// 复用加密随机源（crypto/rand 的 12 字节）
	b := make([]byte, 12)
	_, _ = rand.Read(b)
	copy(t[:], b)
	return t
}

// v6Reflexive 从 IPv6 轮探测结果里取反射地址（MobiHop A2）。
//
// IPv6 没有 NAT：**一台**服务器回包就足以确定本机真实出站全局 IPv6
// （Windows 上它选中的正是可入站的隐私地址）。IPv6 分支要求「多服务器映射一致」
// 才写入 `Reflexive6`，单台成功会被直接丢掉，这里回退到首条成功观测
// （对齐 MobiHop punch_runtime.rs `inject_v6_reflexive` 的 A2 回退）。
func v6Reflexive(nat NatAssessment) string {
	if nat.Reflexive6 != "" {
		return nat.Reflexive6
	}
	if len(nat.Observations) > 0 {
		return nat.Observations[0].Address
	}
	return ""
}

// classifyMappings 按映射一致性保守判定 NAT 形态。
func classifyMappings(ms []StunMapping, family int) NatAssessment {
	out := NatAssessment{Observations: ms}
	if len(ms) == 0 {
		out.Type = "Unknown"
		return out
	}
	if family == 6 {
		// IPv6 没有 NAT：映射就是本机地址。一致即可直接用；不一致说明多出口。
		consistent := true
		for _, m := range ms[1:] {
			if m.Address != ms[0].Address {
				consistent = false
			}
		}
		if consistent {
			out.Type = "Public"
			out.Reflexive6 = ms[0].Address
		} else {
			out.Type = "NAT6-varies"
		}
		return out
	}
	first := ms[0].Address
	sameIP := true
	sameAddr := true
	for _, m := range ms[1:] {
		if m.IP != ms[0].IP {
			sameIP = false
		}
		if m.Address != first {
			sameAddr = false
		}
	}
	switch {
	case !sameIP:
		// 不同服务器看到不同公网 IP：地址相关映射/多出口，保守按对称处理
		out.Type = "NAT4"
	case !sameAddr:
		// 同 IP 不同端口：对称 NAT
		out.Type = "NAT4"
		out.punchReflexive = first
	default:
		// 映射一致：锥形；未做 CHANGE-REQUEST 细分，保守 NAT3
		out.Type = "NAT3"
		out.Reflexive = first
	}
	// 对称 NAT 的端口分配模式：打洞据此在定向预测与宽幅洗牌之间选择。
	if p, ok := SymmetricPatternOf(ms); ok {
		out.Pattern = p
		// 递增型从最大观测起预测，递减型从最小观测起预测（见 SymmetricPattern.BasePort）。
		out.PortStep = p.Step
	}
	return out
}
