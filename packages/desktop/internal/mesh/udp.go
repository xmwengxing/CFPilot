package mesh

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"syscall"
	"time"
)

// UdpHub 是单 UDP socket 多路分解器（对齐 MobiHop hub.rs:229-787）。
//
// 一个 socket 服务多个 peer：后台读循环按**源 SocketAddr** 把帧投进对应
// HubLink 的接收队列；新地址解析 32B 头 src → 建 HubLink 并上报 NodeId。
// Go 版最小集用单包收（批量 recvmmsg 是优化，阶段 2 可加）。
//
// ## 双栈（2026-11-19 对齐 MobiHop）
//
// `listen` 为未指定地址（`0.0.0.0` / `::` / 空）时默认绑 `[::]:port` 并显式关闭
// `IPV6_V6ONLY`，**一个 socket 同时收 IPv4 与 IPv6**：
//   - IPv4 报文在 v6 socket 上以 v4-mapped（`::ffff:a.b.c.d`）出现，收包边界统一
//     还原成普通 IPv4（`canonicalAddr`），否则同一个对端会因两种写法被当成两个地址；
//   - 出站时 v4 目的地在 v6 socket 上映射回 v4-mapped（`wireAddr`）。
//
// 这样 IPv6 侧可以免端口映射直连（运营商 CGNAT 下的唯一出路），IPv4 侧仍走原路径。
//
// 关掉双栈（`DisableListenDual`）时必须**显式绑 udp4**：Go 的 `net.ListenUDP("udp",
// 通配地址)` 在支持 v4-mapped 的平台上总是返回 AF_INET6 双栈 socket，
// 「跳过双栈监听」这句话本身不足以得到单栈 socket（真机踩过，见 newUdpHub）。

const hubQueueSize = 4096 // hub.rs:445

func resolveMeshUDPAddr(ctx context.Context, family int, endpoint string) (*net.UDPAddr, error) {
	host, service, err := net.SplitHostPort(endpoint)
	if err != nil {
		return nil, err
	}
	port, err := net.DefaultResolver.LookupPort(ctx, "udp", service)
	if err != nil {
		return nil, err
	}
	if host == "" {
		return &net.UDPAddr{Port: port}, nil
	}
	if literal, err := netip.ParseAddr(host); err == nil {
		literal = literal.Unmap()
		if (family == 4 && !literal.Is4()) || (family == 6 && !literal.Is6()) {
			return nil, fmt.Errorf("UDP 地址族不匹配")
		}
		return &net.UDPAddr{IP: literal.AsSlice(), Port: port, Zone: literal.Zone()}, nil
	}
	network := "ip"
	switch family {
	case 4:
		network = "ip4"
	case 6:
		network = "ip6"
	}
	addresses, err := net.DefaultResolver.LookupNetIP(ctx, network, host)
	if err != nil {
		return nil, err
	}
	if len(addresses) == 0 {
		return nil, fmt.Errorf("未解析到 UDP 地址")
	}
	address := addresses[0]
	if family == 0 {
		for _, candidate := range addresses {
			if candidate.Unmap().Is4() {
				address = candidate.Unmap()
				break
			}
		}
	}
	return &net.UDPAddr{IP: address.AsSlice(), Port: port}, nil
}

// UdpHub 管理单 socket 与多个 peer 的链路。
type UdpHub struct {
	conn      *net.UDPConn
	localAddr *net.UDPAddr
	// rx 是入站分账（W3，见 hub_rx.go）：demux 每读到一个数据报记一次分母。
	rx hubRxCounters
	// socketIsV6 表示底层 socket 是 AF_INET6（可能是双栈）；出站要按它映射地址。
	socketIsV6 bool
	// dualStack 表示 AF_INET6 socket 已关闭 IPV6_V6ONLY（v4-mapped 收发都可用）。
	// 打洞候选要按 (socketIsV6, dualStack) 过滤地址族，见 acceptsFamily。
	dualStack bool

	mu      sync.RWMutex
	peers   map[string]*hubLink // canonical addr.String() -> HubLink（直连）
	byNode  map[NodeID]*hubLink // NodeID -> 该对端当前链路（中继转发分派用）
	relays  map[string]bool     // 已配置的中继地址（canonical string）
	closing bool
	wg      sync.WaitGroup

	// 新对端发现回调（NodeId + 地址），供上层 Router::add_link
	onIncoming func(NodeID, *net.UDPAddr)
	// UdpProbe 帧回调（0x08 不进普通队列，直接交探针跟踪器 —— 对齐 observe_probes）
	onProbe func(*net.UDPAddr, []byte)
	// 非 32B 帧的原始报文回调（STUN 响应用）。
	// STUN 与打洞必须复用**同一个 socket**，否则 NAT 映射不同、打洞端口对不上。
	onRaw func([]byte)
	// 控制帧的独立入站观察回调（HolePunch 0x05 / RelayMgmt 0x06）。
	//
	// 对齐 MobiHop hub.rs:386-393：demux 在**分流之前**把 (真实源地址, 帧副本)
	// 交给 observer，不管该地址有没有链路、活跃链路是不是 WSS。
	// CFPilot 曾把这些帧塞进活跃 link 的 recv 队列，切 WSS 后 UDP 打洞探测无人处理
	// （真机 txFrames 暴涨、rxFrames 不涨）—— CROSS_PROJECT_SYNC §11.5 指出这是移植 bug。
	onControl func(*net.UDPAddr, []byte)
	// Phase 2：来自未知源地址、但帧头指向已有直连对端的候选地址（尚未认证）。
	onUnauthHint func(NodeID, uint64, *net.UDPAddr)
}

// listenDualStack 在 [::]:port 上建一个 IPv4/IPv6 双栈 UDP socket。
//
// 必须在 bind **之前**设置 IPV6_V6ONLY=0：Go 的 net.ListenConfig.Control 正好在
// socket 创建后、bind 前被调用。
func listenDualStack(port int) (*net.UDPConn, error) {
	lc := net.ListenConfig{
		Control: func(network, address string, c syscall.RawConn) error {
			var sockErr error
			if err := c.Control(func(fd uintptr) {
				sockErr = setV6Only(fd, 0)
			}); err != nil {
				return err
			}
			return sockErr
		},
	}
	pc, err := lc.ListenPacket(context.Background(), "udp", net.JoinHostPort("::", fmt.Sprintf("%d", port)))
	if err != nil {
		return nil, err
	}
	conn, ok := pc.(*net.UDPConn)
	if !ok {
		_ = pc.Close()
		return nil, fmt.Errorf("mesh udp: 双栈监听返回非 UDPConn")
	}
	return conn, nil
}

// NewUdpHub 绑定 UDP socket 并启动 demux 循环（双栈默认开启）。
//
// bindAddr 是未指定地址（`0.0.0.0` / `::` / 空）时优先尝试 `[::]` 双栈绑定，
// 失败则回退到配置原地址（保证老环境仍能起来）；写具体 IP 时按该地址单族绑定。
func NewUdpHub(bindAddr string, onIncoming func(NodeID, *net.UDPAddr)) (*UdpHub, error) {
	return newUdpHub(bindAddr, true, onIncoming)
}

// NewUdpHubWithDual 显式指定是否允许双栈绑定（配置项 disableListenDual 用）。
func NewUdpHubWithDual(bindAddr string, dualStack bool, onIncoming func(NodeID, *net.UDPAddr)) (*UdpHub, error) {
	return newUdpHub(bindAddr, dualStack, onIncoming)
}

func newUdpHub(bindAddr string, dualStack bool, onIncoming func(NodeID, *net.UDPAddr)) (*UdpHub, error) {
	addr, err := net.ResolveUDPAddr("udp", bindAddr)
	if err != nil {
		return nil, fmt.Errorf("mesh udp: 解析地址失败: %w", err)
	}
	var conn *net.UDPConn
	unspecified := addr.IP == nil || addr.IP.IsUnspecified()
	dualBound := false
	if dualStack && unspecified {
		if c, derr := listenDualStack(addr.Port); derr == nil {
			conn, dualBound = c, true
		}
	}
	if conn == nil {
		// 必须显式选地址族（udp4 / udp6）：net.ListenUDP("udp", 通配地址) 在支持
		// v4-mapped 的平台上**总是**返回 AF_INET6 双栈 socket —— Go 的
		// favoriteAddrFamily 对「listen + 通配地址」一律给 AF_INET6。
		// 真机实测：Listen=0.0.0.0:51820 + DisableListenDual=true 仍绑 [::]，
		// 配置项形同虚设，所以这里不能把地址族交给 "udp" 让它自己猜。
		network := "udp"
		switch {
		case addr.IP != nil && addr.IP.To4() != nil:
			network = "udp4"
		case addr.IP != nil:
			network = "udp6"
		case !dualStack:
			// 空主机名（":51820"）语义同配置默认的 IPv4 通配；关双栈就按 v4 绑。
			network = "udp4"
		}
		conn, err = net.ListenUDP(network, addr)
		if err != nil {
			return nil, fmt.Errorf("mesh udp: 绑定 %s 失败: %w", bindAddr, err)
		}
	}
	// Phase 1：尝试启用 OS 级 DF（Don't Fragment），使超限探测触发真实 EMSGSIZE。
	// 不支持的平台/内核静默降级，不阻塞节点启动（对齐上游 pmtu::set_dont_fragment）。
	_ = setUDPDontFragment(conn)
	local := conn.LocalAddr().(*net.UDPAddr)
	h := &UdpHub{
		conn:       conn,
		localAddr:  local,
		socketIsV6: local.IP.To4() == nil,
		dualStack:  dualBound,
		peers:      make(map[string]*hubLink),
		byNode:     make(map[NodeID]*hubLink),
		relays:     make(map[string]bool),
		onIncoming: onIncoming,
	}
	h.wg.Add(1)
	go h.demuxLoop()
	return h, nil
}

// LocalAddr 返回实际绑定地址（双栈时为 `[::]:port`）。
func (h *UdpHub) LocalAddr() *net.UDPAddr { return h.localAddr }

// acceptsFamily 报告该 socket 能否向指定地址族发包。
//
// v6 单栈 socket 发不了 v4；v6 双栈（已关 IPV6_V6ONLY）可以发 v4-mapped。
// 打洞候选必须按它过滤：IPv4-only socket 若仍带上 IPv6 候选，那些探针根本发不出去，
// 还会把状态里的 punch 标签顶成 "ipv6"（真机：listen=192.168.1.6:51820，
// 却显示 punch=retrying/ipv6，让人以为正在打 IPv6）。
func (h *UdpHub) acceptsFamily(v4 bool) bool {
	if h == nil {
		return true
	}
	if v4 {
		return !h.socketIsV6 || h.dualStack
	}
	return h.socketIsV6
}

// listenActual 返回给面板/日志看的实际监听地址。
//
// 配置写 `0.0.0.0:51820` 而实际绑了 `[::]:51820` 时，用户必须能看到真实值，
// 否则排查「IPv4 能通、IPv6 不通」时会被配置值误导。
func listenActual(configured string, hub *UdpHub) string {
	if hub != nil {
		if a := hub.LocalAddr(); a != nil {
			return a.String()
		}
	}
	return configured
}

// IsDualStack 报告底层 socket 是否为 AF_INET6（双栈）。
func (h *UdpHub) IsDualStack() bool { return h.socketIsV6 }

// canonicalAddr 把 v4-mapped 源地址还原为普通 IPv4。
//
// 关键：同一个对端在双栈 socket 上会以 `::ffff:1.2.3.4` 出现，
// 若不做归一，`map[string]` 里会有两份、打洞候选也会出现两种写法。
func canonicalAddr(a *net.UDPAddr) *net.UDPAddr {
	if a == nil {
		return nil
	}
	if v4 := a.IP.To4(); v4 != nil {
		return &net.UDPAddr{IP: v4, Port: a.Port}
	}
	return a
}

// wireAddr 把规范化后的地址映射成当前 socket 能直接发的地形式。
//
// v6 socket 发 IPv4 时显式换成 v4-mapped，不依赖 net 包对平台的隐式映射。
func (h *UdpHub) wireAddr(a *net.UDPAddr) *net.UDPAddr {
	if a == nil {
		return nil
	}
	if h.socketIsV6 && a.IP.To4() != nil {
		ip16 := make(net.IP, net.IPv6len)
		copy(ip16, []byte{0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff})
		copy(ip16[12:], a.IP.To4())
		return &net.UDPAddr{IP: ip16, Port: a.Port}
	}
	return a
}

// AddRelayAddr 登记一台专用中继的地址。
//
// 中继转发来的帧**源地址是中继而不是对端**，必须按帧头 Src 分派给对端链路，
// 否则同一房间的多个对端会串台（都会落进同一个按地址建的队列）。
func (h *UdpHub) AddRelayAddr(addr *net.UDPAddr) {
	addr = canonicalAddr(addr)
	if addr == nil {
		return
	}
	h.mu.Lock()
	h.relays[addr.String()] = true
	h.mu.Unlock()
}

func (h *UdpHub) isRelayAddr(addr *net.UDPAddr) bool {
	addr = canonicalAddr(addr)
	if addr == nil {
		return false
	}
	h.mu.RLock()
	ok := h.relays[addr.String()]
	h.mu.RUnlock()
	return ok
}

// hubReadBatch 是一次批读最多取回的数据报数（Linux recvmmsg 用）。
// 取值折中：太小起不到减系统调用的作用，太大让单个 peer 的积压延迟变差。
const hubReadBatch = 8

// hubPacketReader 抽象「一次取回 N 个数据报」，让 recvmmsg 只影响 Linux。
//
// 读出的帧必须按 bufs[i][:length(i)] 切片：批读实现会复用缓冲区，
// 调用方要在下一次 readBatch 之前把帧拷贝走。
type hubPacketReader interface {
	// readBatch 阻塞直到至少取回 1 个数据报（或出错），返回条数。
	// remotes[i] 是第 i 条数据报的源地址（已规范化前的原始地址）。
	readBatch(bufs [][]byte, remotes []*net.UDPAddr) (int, error)
	// length 返回第 i 条数据报的实际长度（仅在 readBatch 之后有效）。
	length(i int) int
}

// singleReader 是逐包读实现（非 Linux 与批读不可用时的回退）。
type singleReader struct {
	conn *net.UDPConn
	last int
}

func (s *singleReader) readBatch(bufs [][]byte, remotes []*net.UDPAddr) (int, error) {
	n, remote, err := s.conn.ReadFromUDP(bufs[0])
	if err != nil {
		return 0, err
	}
	s.last = n
	remotes[0] = remote
	return 1, nil
}

func (s *singleReader) length(int) int { return s.last }

// demuxLoop 读 socket，按源地址分解帧（hub.rs:304-470）。
func (h *UdpHub) demuxLoop() {
	defer h.wg.Done()
	reader := newHubPacketReader(h.conn)
	bufs := make([][]byte, hubReadBatch)
	for i := range bufs {
		bufs[i] = make([]byte, MaxFrame)
	}
	remotes := make([]*net.UDPAddr, hubReadBatch)
	for {
		n, err := reader.readBatch(bufs, remotes)
		if err != nil {
			h.mu.RLock()
			closing := h.closing
			h.mu.RUnlock()
			if closing {
				return
			}
			// ICMP Port Unreachable 会让 Windows 下次 recv 返回 WSAECONNRESET；
			// UDP socket 仍可用，瞬时错误继续（hub.rs:321-334）
			time.Sleep(10 * time.Millisecond)
			continue
		}
		for i := 0; i < n; i++ {
			length := reader.length(i)
			if length <= 0 {
				continue
			}
			frame := append([]byte(nil), bufs[i][:length]...)
			h.observeDatagram(canonicalAddr(remotes[i]), frame)
		}
	}
}

// SetProbeHandler 设置 UdpProbe 帧回调（0x08 直接交探针跟踪器，不进普通队列）。
//
// 回调必须带上**数据报的真实源地址**：Pong 从对端真实地址回来，就是「该地址
// 到本机 UDP 双向可达」的唯一直接证据，链路据此可以从中继升级为直连。
// 早前签名只有帧字节，源地址在这一层被丢弃，探针只能算 RTT 无法升级链路。
func (h *UdpHub) SetProbeHandler(fn func(remote *net.UDPAddr, frame []byte)) {
	h.mu.Lock()
	h.onProbe = fn
	h.mu.Unlock()
}

func (h *UdpHub) setIncomingHandler(fn func(NodeID, *net.UDPAddr)) {
	h.mu.Lock()
	h.onIncoming = fn
	h.mu.Unlock()
}

// SetRawHandler 设置「非 MobiHop 帧」的原始报文回调（STUN 响应用）。
func (h *UdpHub) SetRawHandler(fn func([]byte)) {
	h.mu.Lock()
	h.onRaw = fn
	h.mu.Unlock()
}

// SetControlHandler 设置控制帧的独立入站观察回调（HolePunch / RelayMgmt）。
// 这些帧在 demux 分流之前、按真实源地址交给 observer，与活跃链路无关。
func (h *UdpHub) SetControlHandler(fn func(*net.UDPAddr, []byte)) {
	h.mu.Lock()
	h.onControl = fn
	h.mu.Unlock()
}

// SetUnauthHintHandler 设置未认证候选源地址回调（仅在帧通过 AEAD 后消费）。
func (h *UdpHub) SetUnauthHintHandler(fn func(NodeID, uint64, *net.UDPAddr)) {
	h.mu.Lock()
	h.onUnauthHint = fn
	h.mu.Unlock()
}

// dispatch 把帧按源地址投进对应队列；新地址则建链路并上报。
//
// 返回该数据报的**入口分类**（W3 分账）：每条 return 路径都必须给出一个分类，
// 由 observeDatagram 记进唯一一个桶。新增分支时务必照做 —— 少给一个就会让
// HubRxStats.Unexplained 变成非 0。
func (h *UdpHub) dispatch(remote *net.UDPAddr, frame []byte) rxClass {
	// 源地址解析失败（sockaddr 族不可识别）：不能拿 nil 去查表，按损坏帧记。
	if remote == nil {
		return rxClassMalformed
	}
	// 不是 MobiHop 帧（首字节不是 magic）⇒ 交给原始回调（STUN 等）。
	if len(frame) < 3 || frame[0] != MagicByte {
		h.mu.RLock()
		raw := h.onRaw
		h.mu.RUnlock()
		if raw != nil {
			raw(frame)
		}
		return rxClassRaw
	}
	// class 默认按直连入口；控制帧会覆盖成 control（RelayMgmt 仍要继续投递）。
	class := rxClassDirect
	// 控制帧（HolePunch 0x05 / RelayMgmt 0x06）：**分流之前**无条件交观察通道，
	// 与「该地址有没有链路、活跃链路是不是 WSS」无关（MobiHop hub.rs:386-393）。
	// 这样切 WSS 后，来自 UDP 候选地址的打洞探测/中继应答仍能被处理。
	if typ := frame[2]; typ == byte(MsgHolePunch) || typ == byte(MsgRelayMgmt) {
		class = rxClassControl
		h.mu.RLock()
		ctrl := h.onControl
		h.mu.RUnlock()
		if ctrl != nil {
			ctrl(remote, frame)
			if typ == byte(MsgHolePunch) {
				return class
			}
		}
	}
	// 0x08 UdpProbe 直接交探针跟踪器（对齐 UdpHub.observe_probes），不进 peer 队列，
	// 这样降级后 active link 为 WSS 时 UDP 探针仍能被接收。
	if frame[2] == byte(MsgUdpProbe) {
		h.mu.RLock()
		fn := h.onProbe
		h.mu.RUnlock()
		if fn != nil {
			fn(remote, frame)
			return rxClassProbe
		}
	}
	// 中继转发来的帧：源地址是中继，必须按帧头 Src 找对端链路。
	if h.isRelayAddr(remote) {
		parsed, err := Decode(frame)
		if err != nil {
			return rxClassMalformed
		}
		h.mu.Lock()
		link := h.byNode[parsed.Src]
		if link == nil {
			// 还没收到过该对端的直连帧：先建一条中继腿，保证首帧（握手）不丢。
			link = &hubLink{
				hub:     h,
				addr:    remote,
				rx:      make(chan []byte, hubQueueSize),
				nodeID:  parsed.Src,
				relayed: true,
			}
			h.byNode[parsed.Src] = link
		}
		h.mu.Unlock()
		h.enqueue(link, frame)
		if class == rxClassControl {
			return class
		}
		return rxClassRelay
	}
	key := remote.String()
	h.mu.RLock()
	link, exists := h.peers[key]
	h.mu.RUnlock()

	if exists {
		h.enqueue(link, frame)
		return class
	}

	// 新对端：从帧头解析 NodeId（hub.rs:432）
	if len(frame) < HeaderLen {
		return rxClassMalformed
	}
	parsed, err := Decode(frame)
	if err != nil {
		return rxClassMalformed
	}
	// Phase 2：已有活跃直连对端从新源地址发来非握手帧时，绝不据此直接改链路。
	// 只记未认证候选并让当前链路继续接收，等 AEAD+防重放通过后再走 MRBD 挑战。
	if parsed.Type != MsgHandshake {
		h.mu.Lock()
		active := h.byNode[parsed.Src]
		if active != nil && !active.relayed && active.addr != nil && !sameUDPAddr(active.addr, remote) {
			hint := h.onUnauthHint
			h.mu.Unlock()
			if hint != nil {
				hint(parsed.Src, parsed.Counter, canonicalAddr(remote))
			}
			h.enqueue(active, frame)
			if class == rxClassControl {
				return class
			}
			return rxClassDiscovered
		}
		h.mu.Unlock()
	}
	h.mu.Lock()
	// 双重检查（并发首包）
	link, exists = h.peers[key]
	if !exists {
		link = &hubLink{
			hub:    h,
			addr:   remote,
			rx:     make(chan []byte, hubQueueSize),
			nodeID: parsed.Src,
		}
		h.peers[key] = link
	}
	// 直连帧证明该对端在此地址可达：按 NodeID 记为它的当前链路。
	h.byNode[parsed.Src] = link
	onIncoming := h.onIncoming
	h.mu.Unlock()

	if !exists && onIncoming != nil {
		onIncoming(parsed.Src, remote)
	}
	h.enqueue(link, frame)
	if class == rxClassControl {
		return class
	}
	return rxClassDiscovered
}

// enqueue 非阻塞投递；队列满计入 QueueDrop（不阻塞 demux 循环，hub.rs:405-428 同理）。
func (h *UdpHub) enqueue(link *hubLink, frame []byte) {
	select {
	case link.rx <- frame:
	default:
		h.rx.queueDrop.Add(1)
	}
}

// LinkTo 返回到指定地址的 PeerLink（不存在则创建，hub.rs:753）。
func (h *UdpHub) LinkTo(addr *net.UDPAddr) PeerLink {
	addr = canonicalAddr(addr)
	key := addr.String()
	h.mu.Lock()
	defer h.mu.Unlock()
	if link, ok := h.peers[key]; ok {
		return link
	}
	link := &hubLink{
		hub:  h,
		addr: addr,
		rx:   make(chan []byte, hubQueueSize),
	}
	h.peers[key] = link
	return link
}

// RelayLinkTo 返回到「经中继转发」的伪链路。
//
// 它把帧发给中继地址，由中继按帧头 Dst 转发给对端；`IsRelayed()` 为 true，
// 因此打洞升级、状态显示、探针目标都能识别出这条腿不是直连。
func (h *UdpHub) RelayLinkTo(relayAddr *net.UDPAddr, peer NodeID) PeerLink {
	relayAddr = canonicalAddr(relayAddr)
	h.mu.Lock()
	defer h.mu.Unlock()
	if l, ok := h.byNode[peer]; ok && l.relayed && relayAddr != nil && l.addr.String() == relayAddr.String() {
		return l
	}
	link := &hubLink{
		hub:     h,
		addr:    relayAddr,
		rx:      make(chan []byte, hubQueueSize),
		nodeID:  peer,
		relayed: true,
	}
	h.byNode[peer] = link
	return link
}

// Forget 移除地址条目（hub.rs:602）。
func (h *UdpHub) Forget(addr *net.UDPAddr) {
	if addr == nil {
		return
	}
	key := canonicalAddr(addr).String()
	h.mu.Lock()
	if l, ok := h.peers[key]; ok {
		delete(h.peers, key)
		if h.byNode[l.nodeID] == l {
			delete(h.byNode, l.nodeID)
		}
	}
	h.mu.Unlock()
}

// SendProbeTo 复用同一 socket 向任意地址发探测帧（hub.rs:580，打洞用）。
func (h *UdpHub) SendProbeTo(ctx context.Context, addr *net.UDPAddr, frame []byte) error {
	_, err := h.conn.WriteToUDP(frame, h.wireAddr(canonicalAddr(addr)))
	return err
}

// writeFramesTo 向同一目的地址发送一批帧：Linux 显式开启 GSO 时先尝试 UDP_SEGMENT
// 聚合，其余帧（或未开启/不支持时）退回普通逐帧 WriteToUDP。
func (h *UdpHub) writeFramesTo(wire *net.UDPAddr, frames [][]byte) error {
	if len(frames) == 0 {
		return nil
	}
	if n, attempted, err := sendGSOBatch(h.conn, h.socketIsV6, frames, wire); attempted {
		if err != nil {
			return err
		}
		if n > len(frames) {
			n = len(frames)
		}
		frames = frames[n:]
	}
	for _, frame := range frames {
		if _, err := h.conn.WriteToUDP(frame, wire); err != nil {
			return err
		}
	}
	return nil
}

// SendFramesTo 向任意地址批量发送完整线速帧（对齐上游 send_frames_to）。
func (h *UdpHub) SendFramesTo(ctx context.Context, addr *net.UDPAddr, frames [][]byte) error {
	if addr == nil {
		return fmt.Errorf("mesh udp: 目标地址为空")
	}
	return h.writeFramesTo(h.wireAddr(canonicalAddr(addr)), frames)
}

// Close 关闭 socket 并等待 demux 退出。
func (h *UdpHub) Close() error {
	h.mu.Lock()
	h.closing = true
	h.mu.Unlock()
	err := h.conn.Close()
	h.wg.Wait()
	return err
}

// hubLink 是 UdpHub 中到单个地址的 PeerLink（hub.rs:818-934）。
type hubLink struct {
	baseLink
	hub     *UdpHub
	addr    *net.UDPAddr
	rx      chan []byte
	nodeID  NodeID
	relayed bool
}

// IsRelayed 报告这条腿是否经中继（伪链路）。
func (l *hubLink) IsRelayed() bool { return l.relayed }

func (l *hubLink) Send(ctx context.Context, frame []byte) error {
	l.hub.mu.RLock()
	addr := l.addr
	l.hub.mu.RUnlock()
	if addr == nil {
		return fmt.Errorf("mesh udp: 链路地址为空")
	}
	_, err := l.hub.conn.WriteToUDP(frame, l.hub.wireAddr(addr))
	return err
}

// SendBatch 向该链路当前目的地址批量发送帧（Linux 可合并 GSO）。
func (l *hubLink) SendBatch(ctx context.Context, frames [][]byte) error {
	if len(frames) == 0 {
		return nil
	}
	l.hub.mu.RLock()
	addr := l.addr
	l.hub.mu.RUnlock()
	if addr == nil {
		return fmt.Errorf("mesh udp: 链路地址为空")
	}
	return l.hub.writeFramesTo(l.hub.wireAddr(addr), frames)
}

// MigrateDirectNode 对指定 NodeID 的当前直连 hubLink 执行认证迁移。
func (h *UdpHub) MigrateDirectNode(node NodeID, newAddr *net.UDPAddr, drainMS uint64) bool {
	h.mu.RLock()
	link := h.byNode[node]
	h.mu.RUnlock()
	if link == nil {
		return false
	}
	return h.MigrateDirect(link, newAddr, drainMS)
}

// MigrateDirect 原地把活跃直连 hubLink 迁移到认证通过的新源地址（不重握手、保留队列与接收循环）。
// 旧地址映射保留 drainMS 以吸收在途乱序包，随后仅在同名映射仍指向本链路时删除。
func (h *UdpHub) MigrateDirect(link PeerLink, newAddr *net.UDPAddr, drainMS uint64) bool {
	hl, ok := link.(*hubLink)
	if !ok || hl == nil || hl.hub != h || newAddr == nil {
		return false
	}
	newAddr = canonicalAddr(newAddr)
	newKey := newAddr.String()
	h.mu.Lock()
	if hl.relayed {
		h.mu.Unlock()
		return false
	}
	oldAddr := hl.addr
	if sameUDPAddr(oldAddr, newAddr) {
		h.mu.Unlock()
		return false
	}
	oldKey := ""
	if oldAddr != nil {
		oldKey = canonicalAddr(oldAddr).String()
		if cur, ok := h.peers[oldKey]; ok && cur == hl {
			delete(h.peers, oldKey)
		}
	}
	hl.addr = newAddr
	h.peers[newKey] = hl
	h.byNode[hl.nodeID] = hl
	h.mu.Unlock()
	if oldKey != "" && drainMS > 0 {
		time.AfterFunc(time.Duration(drainMS)*time.Millisecond, func() {
			h.mu.Lock()
			if cur, ok := h.peers[oldKey]; ok && cur == hl {
				delete(h.peers, oldKey)
			}
			h.mu.Unlock()
		})
	}
	return true
}

func (l *hubLink) SendProbe(ctx context.Context, frame []byte) error {
	return l.Send(ctx, frame)
}

func (l *hubLink) Recv(ctx context.Context) ([]byte, error) {
	select {
	case frame := <-l.rx:
		return frame, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// PeerAddr 返回对端传输层地址；中继腿没有真实对端地址，返回 nil
// （探针与面板都不该把它当成直连地址）。
func (l *hubLink) PeerAddr() *net.UDPAddr {
	l.hub.mu.RLock()
	relayed, addr := l.relayed, l.addr
	l.hub.mu.RUnlock()
	if relayed {
		return nil
	}
	return addr
}

func (l *hubLink) Close() error {
	if l.relayed {
		l.hub.mu.Lock()
		if l.hub.byNode[l.nodeID] == l {
			delete(l.hub.byNode, l.nodeID)
		}
		l.hub.mu.Unlock()
		return nil
	}
	// 单 socket 多路分解：单条链路关闭只从 hub 移除地址条目，不关共享 socket。
	l.hub.Forget(l.addr)
	return nil
}
