//go:build mesh

package mesh

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// meshLifecycle 是 +mesh 变体的真实生命周期（Phase 3b-2c 阶段 1c）。
//
// 编排流程（对齐 MobiHop node.rs 启动链）：
//  1. 建 UdpHub（单 socket，按源地址分解帧）
//  2. 建 TUN 设备（需管理员/root）
//  3. 对每个静态 peer 建 PeerLink + HandshakeFSM
//  4. 起收发循环：
//     - tun→peer：TUN 读 IP 包 → 查表定目标 → 无会话则触发握手 → 加密帧 → PeerLink.Send
//     - peer→tun：PeerLink.Recv → Handshake 帧交 FSM / Data 帧解密 → TUN.Send
//  5. Stop：关 TUN / UdpHub / 取消循环
type meshLifecycle struct {
	cfg         Config
	lifecycleMu sync.Mutex
	mu          sync.Mutex
	running     bool
	startedAt   time.Time

	hub      *UdpHub
	tun      TunDevice
	room     *WssRoom
	roomHash string
	runCtx   context.Context
	// tunOverride 是外部注入的 TUN（Android VpnService 创建后传 fd）。
	// 非 nil 时 Start 直接用它，不再调平台 CreateTunDevice。
	tunOverride TunDevice
	fsm         *HandshakeFSM
	links       map[NodeID]PeerLink // peer -> PeerLink
	peerStatic  map[NodeID][]byte   // verified peer tunnel public keys
	blocked     map[NodeID]struct{} // 本机已断开的对端：不收、不发、不重新发现
	vipTable    *VirtualIPTable
	gossip      *Gossip // 描述符库：动态发现对端虚拟 IP（对齐 MobiHop Gossip）
	// lastOKRx 记录「最近一次成功解密该对端帧」的时刻，用于判定会话是否已失效。
	// 独立锁：Status 持有 m.mu 时会调 fsm.Session（拿 f.mu），
	// 握手回调持有 f.mu 时若再拿 m.mu 就会死锁，所以单独一把锁。
	rxMu     sync.Mutex
	lastOKRx map[NodeID]time.Time
	// lastTxData 记录最近一次**成功发出数据帧**的时刻。
	// 判定会话失效时必须同时看它：只有「我们在发数据、却长时间收不到可解密帧」
	// 才重置；健康但空闲的会话不能被误拆。
	txMu       sync.Mutex
	lastTxData map[NodeID]time.Time

	// STUN 探测结果（启动后后台异步更新；不阻断组网）。
	natMu sync.Mutex
	nat   NatAssessment
	// stunReady 在首次 STUN 探测结束（或跳过）后关闭；打洞发包前等待它，
	// 避免对称 NAT 尚未学到当前映射端口就抢先发送 PunchRequest。
	stunReady chan struct{}
	// 中继地址、节点和当前心跳状态由独立锁保护。
	relayMu        sync.Mutex
	relayEndpoints map[string]*relayEndpoint

	// P3 打洞编排状态（每个对端一份）。
	punchMu sync.Mutex
	punch   map[NodeID]*punchRun
	// probeBackSent 记录已回发过 probe-back 的 (peer|nonce)：
	// 两端互探必须去重，否则形成探测风暴。
	probeBackSent map[string]struct{}
	// seenPunchReq / seenPunchReply 记录每个对端最近一次处理过的打洞信令 nonce：
	// 同一条 PunchRequest/PunchReply 可能同时经 UdpHub 观察通道与房间（WSS）
	// 链路到达，重复处理会重复回包并把打洞计数刷成假象
	// （对齐 MobiHop punch_runtime.rs `seen_req` / `seen_reply`）。
	seenPunchReq   map[NodeID]uint64
	seenPunchReply map[NodeID]uint64
	// hardSymCursor 是硬对称洗牌扫描的游标（每对端一份，跨轮推进、不重复端口）。
	hardSymCursor map[NodeID]uint32
	// poolStarted 记录每个对端最近一次已开池的会话号（同一 nonce 不重复开池）。
	poolStarted map[NodeID]uint64

	// wireVersions 记录每个对端的线速版本（ADR-0016）：控制帧与数据帧都按它编码。
	// 只从能成功解码的入站帧学习，未知对端按 v2。
	wireVersions *PeerWireVersions

	// portMap 是路由器端口映射管理器（W4）；EnablePortMap 关闭时为 nil。
	// 自己一把锁，绝不阻塞 Start/Stop 之外的路径。
	portMapMu sync.Mutex
	portMap   *portMapManager

	// 转发表（W2）：LSDB 版本变化时惰性重建；forwardTo 只读快照。
	routeMu       sync.Mutex
	routes        *RouteTable
	routesVersion uint64
	routeRebuilds atomic.Uint64

	cancel context.CancelFunc
	wg     sync.WaitGroup

	txFrames  atomic.Uint64
	rxFrames  atomic.Uint64
	txDropped atomic.Uint64
	rxDropped atomic.Uint64
	hsOK      atomic.Uint64

	// 收发分账（K24 §6.1）：按链路类别分直连/中继，不看帧头 src。
	txDirect  atomic.Uint64
	txRelayed atomic.Uint64
	rxDirect  atomic.Uint64
	rxRelayed atomic.Uint64
	// 转发分账：替别人转发的帧与本地业务流量分开计。
	txForwarded    atomic.Uint64
	forwardDropped atomic.Uint64
	// 丢弃原因分类（W3，见 drops.go）：五种原因分开记，避免「有丢包」无法行动。
	drops     dropCounters
	statsStop chan struct{}

	// tcpListen 是 TCP 直连监听（TCPListen 为空时为 nil）。
	// 与 UDP 并行工作：任何一侧通了都算连通，上层不区分承载。
	tcpListen *tcpTransport

	// 阶段 2：降级控制器与 UDP 探针
	degrade   *DegradeController
	probes    *ProbeTracker
	udpLinks  map[NodeID]PeerLink  // 保留原始 UDP 链路（回切用）
	recvLoops map[NodeID]*recvLoop // 每 peer 当前接收循环（切换时 cancel 旧起新）

	// Phase 1/2 网络演进：每路径 PMTU 表、认证重绑定控制器与未认证源地址暂存。
	pmtu        *PmtuTable
	rebind      *RebindingController
	unauthHints *UnauthSrcHints
	netGen      atomic.Uint64
	// 自适应探活：最近收到任意可解码帧的时刻。
	activeMu   sync.Mutex
	lastActive map[NodeID]time.Time
	lastPing   map[NodeID]time.Time
	// Phase 4：每对端 QoS 投递队列与 worker。
	deliverMu  sync.Mutex
	deliveries map[NodeID]*peerDelivery
	qosDropped atomic.Uint64
	// Phase 2：并发打洞两级令牌桶预算。
	punchBudget *PunchBudget
}

type recvLoop struct {
	link   PeerLink
	cancel context.CancelFunc
}

// Stats 返回运行时统计（诊断用）。
func (m *meshLifecycle) Stats() (tx, rx, txDrop, rxDrop, hs uint64) {
	return m.txFrames.Load(), m.rxFrames.Load(), m.txDropped.Load(), m.rxDropped.Load(), m.hsOK.Load()
}

// wireVersionFor 返回发给某对端的线速版本（未初始化/未知时用默认 v2）。
func (m *meshLifecycle) wireVersionFor(id NodeID) byte {
	if m.wireVersions == nil {
		return WireVersionDefault
	}
	return m.wireVersions.VersionFor(id)
}

// markOKRx 记录一次「成功解密」的时刻（会话活性判据）。
func (m *meshLifecycle) markOKRx(id NodeID) {
	m.rxMu.Lock()
	if m.lastOKRx != nil {
		m.lastOKRx[id] = time.Now()
	}
	m.rxMu.Unlock()
}

// sinceOKRx 返回距上次成功解密的时间；从未成功过返回极大值。
func (m *meshLifecycle) sinceOKRx(id NodeID) time.Duration {
	age, ok := m.okRxAge(id)
	if !ok {
		return 1 << 62
	}
	return age
}

func (m *meshLifecycle) okRxAge(id NodeID) (time.Duration, bool) {
	m.rxMu.Lock()
	defer m.rxMu.Unlock()
	t, ok := m.lastOKRx[id]
	if !ok {
		return 0, false
	}
	return time.Since(t), true
}

func (m *meshLifecycle) clearOKRx(id NodeID) {
	m.rxMu.Lock()
	delete(m.lastOKRx, id)
	m.rxMu.Unlock()
}

// markTxData 记录一次成功的数据帧发送（会话活性判据的另一半）。
func (m *meshLifecycle) markTxData(id NodeID) {
	m.txMu.Lock()
	if m.lastTxData != nil {
		m.lastTxData[id] = time.Now()
	}
	m.txMu.Unlock()
}

// sinceTxData 返回距上次成功发送数据帧的时间；从未发过返回极大值。
func (m *meshLifecycle) sinceTxData(id NodeID) time.Duration {
	m.txMu.Lock()
	defer m.txMu.Unlock()
	if t, ok := m.lastTxData[id]; ok {
		return time.Since(t)
	}
	return 1 << 62
}

// learnWireVersion 从**解码成功**的入站帧学习对端版本（ADR-0016 协商纪律）。
func (m *meshLifecycle) learnWireVersion(src NodeID, version byte) {
	if m.wireVersions != nil {
		m.wireVersions.Learn(src, version)
	}
}

// NewLifecycle 返回 +mesh 变体的 Lifecycle 实现（使用默认空配置，需 SetConfig 注入）。
func NewLifecycle() Lifecycle { return &meshLifecycle{} }

// NewLifecycleWithConfig 用配置构造（桌面版/CLI 用）。
func NewLifecycleWithConfig(cfg Config) Lifecycle { return &meshLifecycle{cfg: cfg} }

// NewLifecycleWithTun 用配置 + 外部注入的 TUN 构造（Android VpnService 用）。
func NewLifecycleWithTun(cfg Config, tun TunDevice) Lifecycle {
	return &meshLifecycle{cfg: cfg, tunOverride: tun}
}

// SetConfig 注入配置（供 NewLifecycle 后用）。
func (m *meshLifecycle) SetConfig(cfg Config) { m.cfg = cfg }

func (m *meshLifecycle) Start(ctx context.Context) error {
	return m.start(ctx, m.dialWssRoom)
}

func (m *meshLifecycle) start(ctx context.Context, dialRoom func(context.Context) (*WssRoom, error)) error {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.running {
		return fmt.Errorf("mesh: 已在运行")
	}
	if err := m.cfg.Validate(); err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}

	// 1. 身份与网络
	// 优先用面板传入的密钥构造身份（对齐本地派生的 NodeId）；旧配置/CLI 缺密钥时回落到 tunnelKey。
	var ident *Identity
	var identitySeed [32]byte
	if len(m.cfg.IdentitySeed) == 32 && len(m.cfg.TunnelPrivate) == 32 {
		copy(identitySeed[:], m.cfg.IdentitySeed)
		var tunnelSeed [32]byte
		copy(tunnelSeed[:], m.cfg.TunnelPrivate)
		var idErr error
		ident, idErr = IdentityFromSeeds(identitySeed, tunnelSeed)
		if idErr != nil {
			return idErr
		}
		m.cfg.NodeID = ident.NodeID // 以身份派生为准，忽略手填值
	}
	network := DeriveNetworkID(m.cfg.NetworkName)
	psk := DerivePSK(m.cfg.NetworkName, m.cfg.PSK)
	m.netGen.Store(1)
	if m.cfg.PMTUProbeActive() {
		m.pmtu = NewPmtuTable(DefaultPmtuConfig(), DerivePmtuProbeKey(network, psk))
	} else {
		m.pmtu = nil
	}
	m.rebind = NewRebindingController(DeriveRebindingKey(network, psk))
	m.unauthHints = NewUnauthSrcHints()
	m.punchBudget = NewPunchBudget()
	m.lastActive = make(map[NodeID]time.Time)
	m.lastPing = make(map[NodeID]time.Time)
	m.runCtx = ctx
	m.deliverMu.Lock()
	m.deliveries = make(map[NodeID]*peerDelivery)
	m.deliverMu.Unlock()
	m.roomHash = ""
	if m.cfg.RelayDomain != "" {
		m.roomHash = ResolveRelayRoomHash(m.cfg.RelayRoom, psk)
	}
	tunnel, err := m.cfg.tunnelKey()
	if err != nil {
		return err
	}
	selfIP := net.ParseIP(m.cfg.VirtualIP)
	m.vipTable = NewVirtualIPTable(m.cfg.NodeID, selfIP)
	// Gossip：描述符签名需要身份私钥种子；缺种子（旧 CLI）时不启用动态发现
	if ident != nil {
		m.gossip, err = NewGossip(ident, m.cfg.VirtualIP)
		if err != nil {
			return err
		}
		m.gossip.SetVerbose(m.cfg.Verbose)
		if m.cfg.PeerRelayEnabled {
			meta := PeerRelayMetaForMaxKbps(m.cfg.PeerRelayMaxKBPS)
			m.gossip.SetExtraCapabilities(WithPeerRelayMeta(0, meta))
		}
	}

	resolveCtx, stopResolving := context.WithTimeout(ctx, 5*time.Second)
	defer stopResolving()
	bindAddr, err := resolveMeshUDPAddr(resolveCtx, 0, m.cfg.Listen)
	if err != nil {
		return fmt.Errorf("mesh: 解析 UDP 监听地址失败: %w", err)
	}
	seedAddrs := make(map[NodeID]*net.UDPAddr, len(m.cfg.Peers))
	for _, peer := range m.cfg.Peers {
		addr, err := resolveMeshUDPAddr(resolveCtx, 0, peer.Addr)
		if err != nil {
			return fmt.Errorf("mesh: 解析对端地址失败: %w", err)
		}
		seedAddrs[peer.NodeID] = addr
	}
	stopResolving()
	if err := ctx.Err(); err != nil {
		return err
	}
	// 双栈默认开启，监听地址为通配地址时由同一个 socket 接收 IPv4 与 IPv6。
	// 端口被占用或落入 Windows 系统排除段时顺延到下一个可用端口，避免启动反复失败。
	m.hub, err = bindMeshUDPHub(bindAddr.String(), !m.cfg.DisableListenDual)
	if err != nil {
		return err
	}

	// 2.5 TCP 直连监听（默认开启，对齐 MobiHop：复用 UDP 监听主机与实际端口）。
	// 必须在创建 TUN 之前绑定：端口被占用/排除时直接暴露，避免反复创建销毁网卡。
	// 默认派生地址绑定失败只告警并继续 UDP；显式填写 TCPListen 时保持 fail-closed。
	udpActualListen := listenAddrWithPort(m.cfg.Listen, m.hub.LocalAddr().Port)
	if tcpAddr := m.cfg.EffectiveTCPListen(udpActualListen); tcpAddr != "" {
		explicitTCP := strings.TrimSpace(m.cfg.TCPListen) != ""
		if ln, tcpErr := startTCPListener(tcpAddr); tcpErr != nil {
			if explicitTCP {
				_ = m.hub.Close()
				m.hub = nil
				return fmt.Errorf("mesh: %w", tcpErr)
			}
			log.Printf("[mesh] TCP 直连监听未启用（默认回退，本次仅使用 UDP）: %v", tcpErr)
		} else {
			m.tcpListen = ln
			if m.cfg.Verbose {
				log.Printf("[mesh] TCP 直连监听已就绪: %s", ln.tcpListenAddr())
			}
		}
	}

	// 3. TUN（失败时关 hub / TCP 监听）
	// Android VpnService 已在 Java 侧建好 TUN 并传 fd：用注入的 TunDevice，
	// 不再走平台 CreateTunDevice（它需要 root / 管理员，Android 上由 VpnService 授权）。
	if m.tunOverride != nil {
		m.tun = m.tunOverride
	} else {
		tunName := m.cfg.TunName
		if tunName == "" {
			tunName = "cfpilot0"
		}
		m.tun, err = CreateTunDevice(tunName, m.cfg.VirtualIP, m.cfg.MTU)
		if err != nil {
			_ = m.hub.Close()
			m.hub = nil
			if m.tcpListen != nil {
				_ = m.tcpListen.Close()
				m.tcpListen = nil
			}
			return err
		}
		// Windows 默认丢弃未放行的入站 UDP：没有这条规则，对端的握手/打洞探测
		// 全部进不来（两端都「识别到地址」却永远连不上）。放在建 TUN 之后：
		// 走到这里说明已有管理员权限（CreateTunDevice 需要），注入 TUN 的
		// 平台（Android / 测试）不会执行到。失败不阻断启动。
		if ctxErr := ctx.Err(); ctxErr == nil {
			ensureMeshInboundUDP(ctx, m.hub.LocalAddr().Port)
		}
	}
	if err := ctx.Err(); err != nil {
		_ = m.hub.Close()
		_ = m.tun.Close()
		if m.tcpListen != nil {
			_ = m.tcpListen.Close()
			m.tcpListen = nil
		}
		m.hub, m.tun = nil, nil
		return err
	}
	runCtx, cancel := context.WithCancel(ctx)
	m.cancel = cancel
	m.runCtx = runCtx

	// 4. FSM（sendFn 经 peer 的 PeerLink 发帧）
	m.links = make(map[NodeID]PeerLink)
	m.peerStatic = make(map[NodeID][]byte)
	m.blocked = make(map[NodeID]struct{}, len(m.cfg.BlockedPeers))
	for _, id := range m.cfg.BlockedPeers {
		if id != (NodeID{}) && id != m.cfg.NodeID {
			m.blocked[id] = struct{}{}
		}
	}
	m.recvLoops = make(map[NodeID]*recvLoop)
	// 线速版本登记表：FSM / 探针 / 数据面共用一个实例，保证「学到 v1 后全部降级」。
	m.wireVersions = NewPeerWireVersions()
	m.lastOKRx = make(map[NodeID]time.Time)
	m.lastTxData = make(map[NodeID]time.Time)
	m.punch = make(map[NodeID]*punchRun)
	m.relayEndpoints = make(map[string]*relayEndpoint)
	m.probeBackSent = make(map[string]struct{})
	m.seenPunchReq = make(map[NodeID]uint64)
	m.seenPunchReply = make(map[NodeID]uint64)
	m.hardSymCursor = make(map[NodeID]uint32)
	m.fsm = NewHandshakeFSM(m.cfg.NodeID, network, psk, tunnel)
	m.fsm.SetWireVersions(m.wireVersions)
	m.fsm.SetOnEstablished(func(peer NodeID, sess *Session) {
		m.hsOK.Add(1)
		m.markOKRx(peer)
		go func() {
			// Defer map access until the FSM lock has been released.
			if link := m.linkForPeer(peer); link != nil && link.IsRelayed() && !m.cfg.DisablePunch {
				m.startPunch(peer, link)
			}
			if m.cfg.Verbose {
				log.Printf("[mesh] 握手建立 peer=%x vip=%s epoch=%x", peer[:4], m.cfg.VirtualIP, sess.EpochID())
			}
		}()
	})
	m.fsm.SetSendFn(func(dst NodeID, frame []byte) error {
		// 多跳：dst 不是直连邻居时交给转发表的下一跳 —— 握手帧同样要能翻山，
		// 否则 A 与 C 不直连时永远建不起会话，多跳数据面依旧不通。
		_, err := m.sendToPeer(runCtx, dst, frame)
		return err
	})

	// 5. 为每个静态 peer 建 link + 记录虚拟 IP（用 peer NodeID 派生的占位 IP 不便，留空由实际发现填）
	//
	// 标记了 TCP 的对端**不建 UDP 链路**（对齐 MobiHop node.rs:2064「seed 声明 tcp：
	// 跳过 UDP 建链，交由 TCP 传输器连接」）：UDP 链路一旦占住 links 槽位，
	// 后面的 TCP 直连就会被判成「已有直连」而拒掉，等于 TCP 永远挂不上。
	for _, p := range m.cfg.Peers {
		if !p.TCP {
			m.links[p.NodeID] = m.hub.LinkTo(seedAddrs[p.NodeID])
		}
		m.peerStatic[p.NodeID] = append([]byte(nil), p.StaticPub...)
		m.vipTable.Add(net.ParseIP(p.VirtualIP), p.NodeID)
	}
	m.udpLinks = make(map[NodeID]PeerLink, len(m.links))
	for id, link := range m.links {
		m.udpLinks[id] = link
	}

	// 5a. 路由器端口映射（可选，W4）：把 UDP 监听端口映射到公网。
	// 失败只记计数，绝不阻断组网 —— 打洞与中继仍是主通路。
	if m.cfg.EnablePortMap {
		if port := m.hub.LocalAddr().Port; port > 0 && port <= 65535 {
			pm := newPortMapManager(portMapConfig{
				InternalPort: uint16(port),
				InternalIP:   localIPv4For(nil),
				Gateway:      m.cfg.PortMapGateway,
			})
			pm.Start()
			m.portMapMu.Lock()
			m.portMap = pm
			m.portMapMu.Unlock()
		}
	}

	// 5b. UDP 探针：**始终开启**（不只降级时）。
	// 它同时承担三件事：给面板提供真实 RTT/丢包、给 NAT 打洞保活、让对端学到我们的地址。
	// 早前只在 EnableDegrade 时创建，普通模式下界面上永远是 0ms/无数据。
	m.probes = NewProbeTracker(m.hub, m.cfg.NodeID)
	m.probes.SetWireVersionProvider(m.wireVersionFor)
	for _, p := range m.cfg.Peers {
		m.probes.SetPeer(p.NodeID, seedAddrs[p.NodeID])
	}
	// 阶段 2：降级控制器（启用自动降级或盲中继房间时）
	if m.cfg.EnableDegrade || m.cfg.RelayDomain != "" {
		m.degrade = NewDegradeController(m.cfg.NodeID, m.probes, m.cfg.RelayDomain, m.cfg.RelayRoom, m.cfg.RelayConnectIP, nil, m.cfg.Verbose)
		m.degrade.SetWsConnOptions(m.cfg.WsConnOptions())
		for _, p := range m.cfg.Peers {
			m.degrade.AddPeer(p.NodeID, p.Addr)
		}
		m.degrade.SetSharedWssRoomRequired(m.cfg.RelayDomain != "")
		// switchFn：切换 active link（nil kind=UDP 表示恢复原始 UDP link）
		m.degrade.SetSwitchFn(func(peer NodeID, link PeerLink, kind TransportKind) {
			m.mu.Lock()
			if runCtx.Err() != nil || m.degrade.IsDirectLocked(peer) {
				m.mu.Unlock()
				return
			}
			if kind == TransportWSS {
				if link == nil && m.room != nil {
					link = m.room.Link(peer)
				}
				if shared, ok := link.(*WssRoomPeer); ok && shared.room != m.room {
					m.mu.Unlock()
					return
				}
				if link != nil {
					m.links[peer] = link
				}
			} else {
				if udp, ok := m.udpLinks[peer]; ok {
					m.links[peer] = udp
				}
			}
			active := m.links[peer]
			m.mu.Unlock()
			if active == nil {
				return
			}
			// 换链：旧链路质量样本清零并立即重发邻居声明（对齐 replace_link）。
			m.resetPeerQuality(peer)
			// ⚠️ 关键：切换链路后必须**重启该 peer 的接收循环**，否则旧循环还绑在
			// 原来的 UDP link 上，WSS 上收到的握手帧永远没人读（handshakeOK 恒 0）。
			m.syncRecvLoops(runCtx)
			// 新链路上重发 Init（打洞/中继建立后双方都需要重新握手）。
			if _, ok := m.fsm.Session(peer); !ok {
				if pub := m.peerStaticKey(peer); len(pub) == 32 {
					_ = m.fsm.StartOutbound(peer, pub)
				}
			}
			// ⚠️ 切到 WSS（中继）后必须主动打洞：
			// 若会话最初在 UDP 阶段建立，onEstablished 回调时 link 还不是 relayed，
			// 那次不会触发 startPunch；而 UDP 不通才降级到 WSS，正是最需要打洞的时候。
			if kind == TransportWSS && m.fsm.HasSession(peer) {
				m.startPunch(peer, active)
			}
			if m.cfg.Verbose {
				log.Printf("[mesh] 链路切换完成 peer=%x kind=%v，接收循环已重启", peer[:4], kind)
			}
		})
	}

	// onIncoming：新 peer 自动建 link
	m.hub.setIncomingHandler(func(id NodeID, addr *net.UDPAddr) {
		m.mu.Lock()
		if runCtx.Err() != nil || m.isVirtualMeshIP(addr.IP) {
			m.mu.Unlock()
			return
		}
		isNew := false
		if cur, ok := m.links[id]; !ok {
			m.links[id] = m.hub.LinkTo(addr)
			m.clearOKRx(id)
			isNew = true
		} else if cur.IsRelayed() {
			// 收到来自该对端**新地址**的帧，证明直连可达（打洞/NAT 重绑定）：
			// 把中继腿换成这个 hubLink，recv 循环会随 m.links 自动重建。
			m.links[id] = m.hub.LinkTo(addr)
			m.clearOKRx(id)
			isNew = true
			if m.degrade != nil {
				m.degrade.LockDirect(id)
			}
			if m.cfg.Verbose {
				log.Printf("[mesh] 对端 %x 直连地址可达，从中继切换：%s", id[:4], addr)
			}
		} else if old, ok := cur.(*hubLink); ok {
			// 已有直连时收到该对端的新源地址（NAT 重绑定 / 换网络）：
			// 只更新直连地址并清掉旧 hubLink，否则旧地址会持续占着 links，
			// 新地址的 hubLink 无人读取，表现为「有包进来但永远超时」。
			oldAddr := old.PeerAddr()
			newAddr := canonicalAddr(addr)
			if oldAddr == nil || oldAddr.String() != newAddr.String() {
				m.links[id] = m.hub.LinkTo(addr)
				m.clearOKRx(id)
				isNew = true
				if m.degrade != nil {
					m.degrade.LockDirect(id)
				}
				if udp := m.udpLinks[id]; udp == old {
					m.udpLinks[id] = m.links[id]
				}
				if oldAddr != nil {
					_ = old.Close()
				}
				if m.cfg.Verbose {
					log.Printf("[mesh] 对端 %x 直连地址更新：%s -> %s", id[:4], oldAddr, newAddr)
				}
			} else {
				// 已经指向当前直连地址；但 hub 已把这条新帧挂到新 hubLink 上，
				// 无需替换，保持现有链路即可。
				_ = cur
			}
		}
		link := m.links[id]
		m.mu.Unlock()
		// 新链路建立后立即发一次本地描述符（不等 5s tick），加速双向发现
		if isNew && m.gossip != nil {
			go func() {
				// 中继腿被直连替换时清旧质量样本（对齐 replace_link）。
				if m.probes != nil {
					m.probes.ResetPeer(id)
				}
				m.refreshNeighbors()
				m.sendGossipFrames(runCtx, link, m.wireVersionFor(id))
			}()
		}
	})

	// 6. 起收发循环
	m.wg.Add(2)
	go m.tunToPeersLoop(runCtx)
	go m.peersToTunLoop(runCtx)
	if configurer, ok := m.tun.(interface{ configureNetwork(context.Context) }); ok {
		m.wg.Go(func() { configurer.configureNetwork(runCtx) })
	}
	if m.roomConfigured() {
		m.wg.Go(func() { m.reconnectWssRoom(runCtx, dialRoom) })
		m.wg.Add(1)
		go m.roomGossipLoop(runCtx)
	}
	// TCP 直连（可选）：监听侧接受入站，拨号侧为标记了 TCP 的对端维持长连接。
	m.startTCPLoops(runCtx)

	// 6.0a STUN 探测（后台异步，失败只记状态）：跨 NAT 的第一步。
	// 必须复用 m.hub 的 socket —— 换 socket 会拿到不同 NAT 映射，打洞端口对不上。
	readyCh := make(chan struct{})
	m.stunReady = readyCh
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		defer close(readyCh)
		if len(m.cfg.StunServers) == 0 {
			m.natMu.Lock()
			m.nat = NatAssessment{Type: "Unknown"}
			m.natMu.Unlock()
			return
		}
		timeout := time.Duration(m.cfg.StunProbeTimeoutMS) * time.Millisecond
		// 第一轮 IPv4：NAT 类型语义只对 v4 有意义（对称/锥形）。
		nat4 := DiscoverNatFamily(runCtx, m.hub, m.cfg.StunServers, timeout, 4)
		m.natMu.Lock()
		m.nat = nat4
		m.natMu.Unlock()
		m.refreshNatProfile()
		// 第二轮 IPv6：只为了拿反射地址（无 NAT 即本机全球地址），
		// 它是「免端口映射直连」的直接依据。失败不降级也不报错。
		//
		// 关掉双栈监听时**必须**跳过这一轮：Reflexive6 会成为打洞的 IPv6 候选，
		// 而 IPv6 没有 NAT，候选直接可达 —— 链路会走 IPv6 直连，打洞逻辑一行都不执行。
		if !m.cfg.DisableListenDual {
			nat6 := DiscoverNatFamily(runCtx, m.hub, m.cfg.StunServers, timeout, 6)
			if v6 := v6Reflexive(nat6); v6 != "" {
				nat4.Reflexive6 = v6
			}
		}
		m.natMu.Lock()
		m.nat = nat4
		m.natMu.Unlock()
		m.refreshNatProfile()
		if m.cfg.Verbose {
			log.Printf("[mesh] STUN 探测完成 nat=%s reflexive=%s reflexive6=%s",
				nat4.Type, nat4.Reflexive, nat4.Reflexive6)
		}
	}()

	// UdpProbe (0x08) 由 UdpHub.demux 直接交探针跟踪器（对齐 observe_probes），
	// 不进普通 peer 队列 —— 降级后 active=WSS 时 UDP 探针仍能被接收。
	// **始终注册**：普通模式也要靠它算 RTT / 打洞保活。
	m.hub.SetProbeHandler(func(remote *net.UDPAddr, frame []byte) {
		if m.probes == nil {
			return
		}
		parsed, derr := Decode(frame)
		if derr == nil {
			m.learnWireVersion(parsed.Src, parsed.Version)
			m.markPeerActive(parsed.Src)
			if m.handleAuxProbeFrame(remote, parsed) {
				return
			}
		}
		_, _ = m.probes.onProbeFrameFrom(runCtx, remote, frame)
		if derr != nil {
			return
		}
		// Pong 从对端真实地址回来 ⇒ 该地址 UDP 双向可达，直接升级为中继替代腿。
		// 打洞打不通时这是唯一能让链路脱离中继的证据（见 upgradeFromProbe）。
		if src := m.probes.PongSource(parsed.Src); src != nil {
			m.upgradeFromProbe(parsed.Src, src)
		}
	})

	// Phase 2：未知源地址仅作为未认证候选暂存，待 AEAD 通过后再挑战迁移。
	m.hub.SetUnauthHintHandler(func(peer NodeID, counter uint64, addr *net.UDPAddr) {
		if m.unauthHints != nil {
			m.unauthHints.Record(peer, counter, addr)
		}
	})

	// 控制帧（HolePunch / RelayMgmt）的独立入站观察通道：在 demux 分流前按真实源地址处理，
	// 与活跃链路无关（MobiHop hub.rs:386-393 / CROSS_PROJECT_SYNC §11.5）。
	// 这是打洞探测与中继注册应答能被处理的关键 —— 之前塞在活跃 link 的 recv 队列里，
	// 切 WSS 后 UDP 探测就没人读了。
	m.hub.SetControlHandler(func(remote *net.UDPAddr, frame []byte) {
		parsed, derr := Decode(frame)
		if derr != nil {
			return
		}
		m.learnWireVersion(parsed.Src, parsed.Version)
		switch parsed.Type {
		case MsgHolePunch:
			m.handlePunch(parsed.Src, parsed, remote)
		case MsgRelayMgmt:
			m.handleRelayMgmt(parsed, remote)
		}
	})

	m.spawnRelayClients(runCtx, DeriveRoomTag(psk))

	// 6a. 启动即主动握手：UDP 无连接，双方都只「等对方先发包」就会永远无事发生。
	// 小 NodeId 一方作为发起方直接发 Init（对齐 FSM 的破对称角色），
	// 非发起方等对端 Init；对端没起来时由 RetryPending 周期重发。
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		for _, p := range m.cfg.Peers {
			if !m.fsm.IsInitiator(p.NodeID) {
				continue
			}
			if err := m.fsm.StartOutbound(p.NodeID, p.StaticPub); err != nil && m.cfg.Verbose {
				log.Printf("[mesh] 主动握手失败 peer=%x: %v", p.NodeID[:4], err)
			}
		}
	}()

	// 6b-0. Phase 1：PMTU DPLPMTUD 2s tick + 重绑定超时清理。
	if m.pmtu != nil {
		m.wg.Add(1)
		go m.runPMTUTicker(runCtx)
	}

	// 6b. 探针循环（1s）：给面板 RTT、给 NAT 保活、让对端从首帧学地址。
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				m.mu.Lock()
				pairs := make(map[NodeID]*net.UDPAddr, len(m.links))
				for id, link := range m.links {
					if addr := link.PeerAddr(); addr != nil {
						pairs[id] = addr
					}
				}
				m.mu.Unlock()
				nowProbe := time.Now()
				for id, addr := range pairs {
					m.probes.SetPeer(id, addr)
					// Phase 3：活跃/空闲/深空闲自适应探活频率，减少空闲挂机流量。
					if !m.shouldSendProbe(id, nowProbe) {
						continue
					}
					// 发送失败必须可见：旧实现丢掉错误，于是「对端地址不可达 / 地址族不匹配」
					// 只会表现为「探针一直 loss=1」，完全看不出是发不出去还是收不到。
					if _, err := m.probes.SendProbe(runCtx, id); err != nil && m.cfg.Verbose {
						log.Printf("[mesh] UDP 探针发送失败 peer=%x addr=%s: %v", id[:4], addr, err)
					}
				}
			}
		}
	}()

	if m.degrade != nil {
		m.degrade.Start(runCtx)
		if m.cfg.Verbose {
			log.Printf("[mesh] 降级控制器已启动 relay=%s room=%s", m.cfg.RelayDomain, m.cfg.RelayRoom)
		}
	}
	// 直连活性摘除（对齐 MobiHop router maintenance）：中继兜底时 30s、
	// 无兜底时按 livenessTimeoutMs；从未收到过帧的链路不摘除。
	// 摘除后清直连锁并尝试强制降级回中继 / 恢复原始 UDP 链路，避免直连死掉后
	// 被 directLocked 永久卡死。
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				m.evictDeadDirectLinks(runCtx)
			}
		}
	}()
	// Gossip 广播：每 5s 把本地描述符发给所有已建链路，让对端动态得知本机虚拟 IP
	if m.gossip != nil {
		m.wg.Add(1)
		go func() {
			defer m.wg.Done()
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()
			round := 0
			for {
				select {
				case <-runCtx.Done():
					return
				case <-ticker.C:
					round++
					// Phase 5A Digest-First 反熵：常规轮只发 32B 摘要，摘要不一致再拉快照；
					// 每 12 轮（60s）补发一次全量快照，兼容不认识 digest 字段的旧节点。
					m.refreshNeighbors()
					// ⚠️ 版本必须**按对端**分别编码：广播帧只有头字节不同，
					// 但混合集群里 v1 节点会丢弃 0x02 帧（Gossip 收不到 ⇒ 拓扑永远不收敛）。
					m.mu.Lock()
					type peerLink struct {
						id   NodeID
						link PeerLink
					}
					pairs := make([]peerLink, 0, len(m.links))
					for id, link := range m.links {
						pairs = append(pairs, peerLink{id, link})
					}
					m.mu.Unlock()
					digest := m.gossip.Digest()
					for _, p := range pairs {
						if round%12 == 1 {
							m.sendGossipFrames(runCtx, p.link, m.wireVersionFor(p.id))
						} else {
							m.sendGossipMessage(runCtx, p.link, broadcastNodeID(), GossipDigestOnly(digest), m.wireVersionFor(p.id))
						}
					}
				}
			}
		}()
	}
	// 握手降级兜底（ADR-0016 / session.rs:1452）：
	// 发出 Init 后 5 s 仍**从未收到该对端任何帧** → 用同一份 Init 载荷以 v1 重发，
	// 并把该对端置 v1。没有这条兜底，v1 对端会永远解不开我们的 v2 Init。
	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		ticker := time.NewTicker(1 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-runCtx.Done():
				return
			case <-ticker.C:
				m.fsm.RetryPending(time.Now(), 5*time.Second)
			}
		}
	}()

	if m.cfg.Verbose {
		m.wg.Add(1)
		go func() {
			defer m.wg.Done()
			ticker := time.NewTicker(3 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case <-runCtx.Done():
					return
				case <-ticker.C:
					tx, rx, td, rd, hs := m.Stats()
					probeInfo := ""
					if m.probes != nil {
						for _, p := range m.cfg.Peers {
							sent, pong, rtt := m.probes.Counters(p.NodeID)
							loss, samples, _ := m.probes.Measurement(p.NodeID)
							bad, good, cool := uint32(0), uint32(0), uint32(0)
							kindName := "?"
							if m.degrade != nil {
								bad, good, cool = m.degrade.PolicyCounters(p.NodeID)
								if m.degrade.Kind(p.NodeID) == TransportWSS {
									kindName = "wss"
								} else {
									kindName = "udp"
								}
							}
							probeInfo += fmt.Sprintf(" probe[%x]:sent=%d,pong=%d,rtt=%d,loss=%.2f,samples=%d,bad=%d,good=%d,cool=%d,kind=%s", p.NodeID[:4], sent, pong, rtt, loss, samples, bad, good, cool, kindName)
						}
					}
					log.Printf("[mesh] stats tx=%d rx=%d txDrop=%d rxDrop=%d handshakeOK=%d%s", tx, rx, td, rd, hs, probeInfo)
				}
			}
		}()
	}

	m.running = true
	m.startedAt = time.Now()
	if m.cfg.Verbose {
		log.Printf("[mesh] 节点已启动 node=%x vip=%s listen=%s peers=%d", m.cfg.NodeID[:4], m.cfg.VirtualIP, m.cfg.Listen, len(m.cfg.Peers))
	}
	return nil
}

func (m *meshLifecycle) dialWssRoom(ctx context.Context) (*WssRoom, error) {
	url, err := RelayRoomURL(m.cfg.RelayDomain, m.roomHash, m.cfg.NodeID.Hex())
	if err != nil {
		return nil, err
	}
	parsed, err := ParseWsUrl(url)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(m.cfg.RelayConnectIP) != "" {
		parsed = parsed.WithConnectIP(m.cfg.RelayConnectIP)
	}
	conn, err := DialWss(ctx, parsed, nil, m.cfg.WsConnOptions())
	if err != nil {
		return nil, err
	}
	return NewWssRoom(conn, m.cfg.NodeID), nil
}

// installWssRoomLocked 只更新链路引用，不在状态锁内执行网络 I/O。
func (m *meshLifecycle) installWssRoomLocked(ctx context.Context, room *WssRoom) []NodeID {
	m.room = room
	var relayed []NodeID
	if m.degrade != nil {
		m.degrade.SetWssRoom(room)
	}
	for id := range m.peerStatic {
		if m.blockedLocked(id) {
			continue
		}
		current := m.links[id]
		if current != nil && !current.IsRelayed() && m.fsm.HasSession(id) {
			continue
		}
		m.links[id] = room.Link(id)
		relayed = append(relayed, id)
		if m.degrade != nil {
			m.degrade.AddPeerWithoutUDP(id, TransportWSS)
		}
	}
	room.SetPeerHandler(func(id NodeID, link PeerLink) {
		m.mu.Lock()
		if ctx.Err() != nil || m.room != room || id == m.cfg.NodeID || m.blockedLocked(id) {
			m.mu.Unlock()
			return
		}
		if current := m.links[id]; current == nil || current.IsRelayed() {
			m.links[id] = link
		}
		m.mu.Unlock()
	})
	room.Start(ctx)
	return relayed
}

func (m *meshLifecycle) reconnectWssRoom(ctx context.Context, dialRoom func(context.Context) (*WssRoom, error)) {
	for ctx.Err() == nil {
		next, err := dialRoom(ctx)
		if err != nil {
			if m.cfg.Verbose && ctx.Err() == nil {
				log.Printf("[mesh] 连接盲中继失败，将重试: %v", err)
			}
		} else {
			m.mu.Lock()
			if ctx.Err() != nil {
				m.mu.Unlock()
				_ = next.Close()
				return
			}
			old := m.room
			relayed := m.installWssRoomLocked(ctx, next)
			m.mu.Unlock()
			if old != nil {
				_ = old.Close()
			}
			m.syncRecvLoops(ctx)
			m.sendRoomGossip(ctx, next)
			for _, id := range relayed {
				if m.fsm.HasSession(id) {
					m.startPunch(id, next.Link(id))
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-next.done:
				m.resumeUDPRelay(ctx)
			}
		}
		timer := time.NewTimer(5 * time.Second)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func (m *meshLifecycle) roomGossipLoop(ctx context.Context) {
	defer m.wg.Done()
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		m.mu.Lock()
		room := m.room
		m.mu.Unlock()
		m.sendRoomGossip(ctx, room)
	}
}

func (m *meshLifecycle) sendRoomGossip(ctx context.Context, room *WssRoom) {
	if room == nil || m.gossip == nil {
		return
	}
	m.refreshNeighbors()
	// 拆成多条：单个描述符逼近帧上限时，单帧版本只能退化成「只发本地那条」，
	// 其余节点永远同步不到，拓扑不收敛（见 Gossip.SnapshotFrames）。
	payloads, err := m.gossip.SnapshotFrames(0)
	if err != nil {
		return
	}
	link := room.Link(m.cfg.NodeID)
	for _, payload := range payloads {
		frame, err := (&Frame{
			Version: WireVersionDefault, Type: MsgGossip, TTL: DefaultTTL,
			Src: m.cfg.NodeID, Dst: broadcastNodeID(), Payload: payload,
		}).Encode()
		if err != nil {
			continue
		}
		_ = link.Send(ctx, frame)
	}
}

// sendGossipFrames 把当前 LSDB 反熵快照拆帧发给一条链路。
//
// 单个描述符逼近帧上限时，单帧版本（SnapshotBytes）只能退化成「只发本地那条」，
// 其余节点永远同步不到，拓扑不收敛。拆帧后一轮里所有候选都能发出去。
func (m *meshLifecycle) sendGossipFrames(ctx context.Context, link PeerLink, version byte) {
	if m.gossip == nil || link == nil {
		return
	}
	payloads, err := m.gossip.SnapshotFrames(0)
	if err != nil {
		return
	}
	var broadcast NodeID
	for i := range broadcast {
		broadcast[i] = 0xff
	}
	for _, payload := range payloads {
		frame, ferr := (&Frame{
			Version: version, Type: MsgGossip, TTL: DefaultTTL,
			Src: m.cfg.NodeID, Dst: broadcast, Payload: payload,
		}).Encode()
		if ferr != nil {
			continue
		}
		_ = link.Send(ctx, frame)
	}
}

// tunToPeersLoop：TUN 读 IP 包 → 加密 → PeerLink 发送。
func (m *meshLifecycle) tunToPeersLoop(ctx context.Context) {
	defer m.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		packet, err := m.tun.Recv(ctx)
		if err != nil || len(packet) == 0 {
			if err != nil && ctx.Err() == nil {
				time.Sleep(10 * time.Millisecond)
			}
			continue
		}
		dst, err := ParseDstAddr(packet)
		if err != nil {
			m.txDropped.Add(1)
			m.drops.badPacket.Add(1)
			continue
		}
		peerID, isBroadcast, ok := m.vipTable.Lookup(dst)
		if ok && isBroadcast {
			// 虚拟网段广播（Windows 上会周期性出现 10.97.0.255）暂不支持转发：
			// 静默忽略、不计数 —— 否则状态面板长期显示「丢弃 12」，
			// 用户会误以为链路有问题。
			continue
		}
		if !ok {
			m.txDropped.Add(1)
			m.drops.unknownVIP.Add(1)
			if m.cfg.Verbose && m.txDropped.Load()%20 == 1 {
				log.Printf("[mesh] 丢弃出站包：目的 %s 不在虚拟 IP 表", dst)
			}
			continue // 未知目标：丢弃（最小集，无子网网关）
		}
		if m.isBlocked(peerID) {
			m.txDropped.Add(1)
			m.drops.sendFail.Add(1)
			continue
		}
		// Phase 1：出站巨包回注 ICMP PTB / TCP MSS 钳制（按对端当前有效 MTU）。
		if m.pmtu != nil {
			eff := m.pmtu.EffectiveMTU(peerID)
			ptb, allow, clamped := ApplyOutboundPMTUFeedback(packet, eff, m.cfg.TCPMSSClampActive())
			if clamped {
				m.pmtu.RecordMSSClamped()
			}
			if !allow {
				if ptb != nil {
					if err := m.tun.Send(ctx, ptb); err == nil {
						m.pmtu.RecordPTBInjected()
					}
				}
				continue
			}
		}
		// 确保会话（无则触发握手）
		sess, hasSession := m.fsm.Session(peerID)
		if !hasSession {
			// 多跳：peerID 只要在转发表里可达（不必直连）就先发起握手。
			if len(m.forwardHops(peerID, nil)) == 0 {
				m.drops.noRoute.Add(1)
				continue
			}
			peerStatic := m.peerStaticKey(peerID)
			if len(peerStatic) != 32 {
				m.drops.noRoute.Add(1)
				continue
			}
			// 需要发数据但还没有会话 ⇒ 强制发起（忽略破对称角色）：
			// 对端可能持有我们重启前的旧会话，它不会主动重来，只能由我们发 Init 触发重建。
			if err := m.fsm.StartOutboundForce(peerID, peerStatic); err != nil {
				m.drops.noRoute.Add(1)
				continue
			}
			// 握手异步进行；首个包丢弃（对齐 MobiHop：queued 可缓存，最小集简化为丢弃）
			continue
		}
		frameBytes, err := Encapsulate(packet, m.cfg.NodeID, peerID, sess, m.wireVersionFor(peerID))
		if err != nil {
			m.drops.encode.Add(1)
			continue
		}
		link, sendErr := m.sendToPeer(ctx, peerID, frameBytes)
		if sendErr != nil {
			m.txDropped.Add(1)
			m.drops.sendFail.Add(1)
			continue
		}
		m.txFrames.Add(1)
		m.countTX(link)
	}
}

// peersToTunLoop：监控 active link 变化，为每个 peer 维护一个接收循环。
//
// 切换（UDP↔WSS）时 m.links[peer] 变化，本循环检测到后 cancel 旧 recv loop、
// 对新 link 起新 loop（对齐 MobiHop replace_link 递增 epoch 令旧 recv_loop 自退）。
func (m *meshLifecycle) peersToTunLoop(ctx context.Context) {
	defer m.wg.Done()
	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.syncRecvLoops(ctx)
		}
	}
}

// syncRecvLoops 对比 m.links 与 recvLoops，起新停旧。
func (m *meshLifecycle) syncRecvLoops(ctx context.Context) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if ctx.Err() != nil {
		return
	}
	for id, link := range m.links {
		if m.blockedLocked(id) {
			continue
		}
		if loop := m.recvLoops[id]; loop != nil {
			if loop.link == link {
				continue
			}
			loop.cancel()
		}
		loopCtx, cancel := context.WithCancel(ctx)
		m.recvLoops[id] = &recvLoop{link: link, cancel: cancel}
		m.wg.Go(func() { m.recvFromPeer(loopCtx, id, link) })
	}
}

// peerConfig 按 NodeID 查静态对端配置（用于链路切换后重发握手）。
func (m *meshLifecycle) peerConfig(id NodeID) *PeerConfig {
	for i := range m.cfg.Peers {
		if m.cfg.Peers[i].NodeID == id {
			return &m.cfg.Peers[i]
		}
	}
	return nil
}

func (m *meshLifecycle) peerStaticKey(id NodeID) []byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]byte(nil), m.peerStatic[id]...)
}

// lookupPeerVirtualIP 返回签名 Gossip 描述符登记的对端虚拟 IP。
// 独立函数避免在 Status() 中重复 nil 判断，也减少与 gossip 内部锁的耦合。
func (m *meshLifecycle) lookupPeerVirtualIP(id NodeID) (string, bool) {
	if m.gossip == nil {
		return "", false
	}
	return m.gossip.LookupVirtualIP(id)
}

func printablePeerName(raw string) string {
	var out strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if r < 32 || r == 127 || r == 0xfffd {
			continue
		}
		out.WriteRune(r)
	}
	return strings.TrimSpace(out.String())
}

func (m *meshLifecycle) roomConfigured() bool {
	return strings.TrimSpace(m.cfg.RelayDomain) != "" && strings.TrimSpace(m.roomHash) != ""
}

// hasAcceptedRelayEndpoint 报告是否至少有一台专用中继已完成注册（可用作兜底）。
func (m *meshLifecycle) hasAcceptedRelayEndpoint() bool {
	m.relayMu.Lock()
	defer m.relayMu.Unlock()
	for _, ep := range m.relayEndpoints {
		if ep != nil && ep.accepted != nil {
			return true
		}
	}
	return false
}

// evictDeadDirectLinks 摘除长时间没有入站帧的直连链路（对齐 MobiHop router maintenance）。
//
// 判据：只处理非中继链路，且必须**曾经收到过帧**（lastOKRx 有记录）；
// 有中继兜底时预算取 max(30s, livenessTimeoutMs)，无兜底时用 livenessTimeoutMs。
// 摘除后依次尝试：强制切到 WSS 中继 → 恢复专用中继 → 重建到种子地址的新链路。
func (m *meshLifecycle) evictDeadDirectLinks(ctx context.Context) {
	if m.hub == nil || m.fsm == nil || ctx.Err() != nil {
		return
	}
	budget := m.cfg.LivenessTimeout()
	fallback := m.roomConfigured() || m.hasAcceptedRelayEndpoint()
	if fallback && budget < fallbackLivenessTimeout {
		budget = fallbackLivenessTimeout
	}
	m.mu.Lock()
	type directCandidate struct {
		id   NodeID
		link PeerLink
	}
	candidates := make([]directCandidate, 0, len(m.links))
	for id, link := range m.links {
		if link == nil || link.IsRelayed() || m.blockedLocked(id) {
			continue
		}
		candidates = append(candidates, directCandidate{id: id, link: link})
	}
	m.mu.Unlock()

	for _, cand := range candidates {
		if ctx.Err() != nil {
			return
		}
		rxAge, seen := m.okRxAge(cand.id)
		if !seen {
			continue // 从未收到过帧的链路不摘除
		}
		age := rxAge
		// 探针 Pong 同样是链路活着的证据（空闲直连可能没有业务帧）。
		if m.probes != nil {
			if pongAge := m.probes.LastPongAge(cand.id); pongAge < age {
				age = pongAge
			}
		}
		if age < budget {
			continue
		}
		m.mu.Lock()
		still := m.links[cand.id] == cand.link && cand.link != nil && !cand.link.IsRelayed() && !m.blockedLocked(cand.id)
		m.mu.Unlock()
		if !still {
			continue
		}
		if m.cfg.Verbose {
			log.Printf("[mesh] 直连链路 %x 已 %s 无入站帧，摘除并尝试回退", cand.id[:4], age.Round(time.Second))
		}
		m.noteLinkNotDirect(cand.id)
		if m.degrade != nil {
			m.degrade.ClearDirectLock(cand.id)
		}
		if m.roomConfigured() && m.degrade != nil {
			if err := m.degrade.ForceWSS(ctx, cand.id); err == nil {
				_ = cand.link.Close()
				continue
			} else if m.cfg.Verbose {
				log.Printf("[mesh] 强制降级到 WSS 失败 peer=%x: %v", cand.id[:4], err)
			}
		}
		// 从 links 摘掉旧直连，并取消它对应的接收循环；保留种子地址用于重建。
		m.mu.Lock()
		if m.links[cand.id] != cand.link {
			m.mu.Unlock()
			continue
		}
		delete(m.links, cand.id)
		if loop := m.recvLoops[cand.id]; loop != nil {
			loop.cancel()
			delete(m.recvLoops, cand.id)
		}
		var seedAddr *net.UDPAddr
		if udp := m.udpLinks[cand.id]; udp != nil && udp != cand.link {
			seedAddr = udp.PeerAddr()
		}
		if seedAddr == nil {
			if pa := cand.link.PeerAddr(); pa != nil {
				seedAddr = pa
			}
		}
		m.mu.Unlock()
		m.clearOKRx(cand.id)
		_ = cand.link.Close()

		if m.hasAcceptedRelayEndpoint() {
			m.resumeUDPRelay(ctx)
		}
		m.mu.Lock()
		_, exists := m.links[cand.id]
		m.mu.Unlock()
		if !exists && seedAddr != nil {
			fresh := m.hub.LinkTo(seedAddr)
			m.mu.Lock()
			if _, ok := m.links[cand.id]; !ok {
				m.links[cand.id] = fresh
			}
			if m.udpLinks[cand.id] == cand.link || m.udpLinks[cand.id] == nil {
				m.udpLinks[cand.id] = fresh
			}
			m.mu.Unlock()
			m.clearOKRx(cand.id)
		}
		m.syncRecvLoops(ctx)
	}
}

func (m *meshLifecycle) linkForPeer(id NodeID) PeerLink {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.links[id]
}

// DisconnectPeer 在本机断开一个对端：立即停止收发，并在 meshd 重启后继续阻断。
//
// 这是**发起方本机**的隔离，不是全网撤销：其它节点若仍能直达该设备，仍可能
// 与它通信。协议里没有管理员签名，不能把本地拉黑伪装成全网踢出。
func (m *meshLifecycle) DisconnectPeer(id NodeID) error {
	if id == (NodeID{}) || id == m.cfg.NodeID {
		return fmt.Errorf("mesh: 不能断开本机")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.blocked == nil {
		m.blocked = make(map[NodeID]struct{})
	}
	m.blocked[id] = struct{}{}
	return nil
}

// ReconnectPeer 解除本机阻断；链路与会话仍在时下一帧即可恢复。
func (m *meshLifecycle) ReconnectPeer(id NodeID) error {
	if id == (NodeID{}) || id == m.cfg.NodeID {
		return fmt.Errorf("mesh: 不能恢复本机")
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.blocked, id)
	return nil
}

func (m *meshLifecycle) BlockedPeer(id NodeID) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.blockedLocked(id)
}

func (m *meshLifecycle) blockedLocked(id NodeID) bool {
	_, ok := m.blocked[id]
	return ok
}

func (m *meshLifecycle) isBlocked(id NodeID) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.blockedLocked(id)
}

func (m *meshLifecycle) registerDiscoveredPeer(d NodeDescriptor) {
	if d.NodeID == m.cfg.NodeID || len(d.TunnelPub) != 32 || d.Verify() != nil {
		return
	}
	if m.isBlocked(d.NodeID) {
		return
	}
	pub := append([]byte(nil), d.TunnelPub[:]...)
	m.mu.Lock()
	if previous := m.peerStatic[d.NodeID]; len(previous) == 32 && !bytes.Equal(previous, pub) {
		m.mu.Unlock()
		return
	}
	m.peerStatic[d.NodeID] = pub
	vip := d.VirtualIP()
	if vip != nil {
		if cfg := m.peerConfig(d.NodeID); cfg != nil {
			if old := net.ParseIP(cfg.VirtualIP); old != nil && !old.Equal(vip) {
				log.Printf("[mesh] 对端 %x 虚拟 IP 与静态配置不一致：配置=%s 描述符=%s，按签名描述符修正路由",
					d.NodeID[:4], cfg.VirtualIP, vip.String())
			}
		}
	}
	link := m.links[d.NodeID]
	if link == nil && m.room != nil {
		link = m.room.Link(d.NodeID)
		m.links[d.NodeID] = link
	}
	m.mu.Unlock()
	if vip != nil {
		m.vipTable.Add(vip, d.NodeID)
	}
	if m.degrade != nil && peerTransportName(link) == "wss" {
		m.degrade.AddPeerWithoutUDP(d.NodeID, TransportWSS)
	}
	if lessNodeID(m.cfg.NodeID, d.NodeID) {
		if err := m.fsm.StartOutbound(d.NodeID, pub); err != nil && m.cfg.Verbose {
			log.Printf("[mesh] 发现对端后发起握手失败 peer=%x: %v", d.NodeID[:4], err)
		}
	}
}

func (m *meshLifecycle) recvFromPeer(loopCtx context.Context, id NodeID, link PeerLink) {
	for {
		select {
		case <-loopCtx.Done():
			return
		default:
		}
		frame, err := link.Recv(loopCtx)
		if loopCtx.Err() != nil {
			return
		}
		if err != nil || len(frame) == 0 {
			if err != nil && loopCtx.Err() == nil {
				time.Sleep(10 * time.Millisecond)
			}
			continue
		}
		if m.isBlocked(id) {
			continue
		}
		parsed, err := Decode(frame)
		if err != nil {
			continue
		}
		if m.isBlocked(parsed.Src) {
			continue
		}
		m.rxFrames.Add(1)
		// 按**链路**分账（K24 §6.1）：中继投递的帧绝不记进直连收。
		m.countRX(link)
		// 任何从该 peer 链路成功解出的帧都是「链路活着」的证据 —— 不能只在
		// Decapsulate 成功后才 markOKRx：经中继的链路在没有业务数据时只有周期
		// Gossip，面板会一直显示「已断开（无响应）」而实际 ping 全通（真机）。
		// 只认本循环所属的 peer（不用帧头 src，避免同房间冒名改写别人状态）。
		m.markOKRx(id)
		// 解码成功才学习版本（v1 已过 buf[5]==0 校验）；伪造帧最多让本机降级。
		m.learnWireVersion(parsed.Src, parsed.Version)
		m.markPeerActive(parsed.Src)
		// 节点转发（W2）：目标既不是本机也不是广播的**单播**帧，按转发表转发；
		// 转发不成就丢弃，绝不落进下面的握手/数据面分支（那些分支都假设帧是发给本机的）。
		// 广播帧只本地处理：Gossip 走「全量 LSDB 反熵」，每个节点自己向直连对端交换，
		// 不需要泛洪（泛洪会让每轮 5s 的 Gossip 变成 O(n²) 消息 + 去重难题）。
		if parsed.Dst != m.cfg.NodeID && parsed.Dst != broadcastNodeID() {
			m.forwardTo(parsed, link)
			continue
		}
		// HolePunch 在 UDP 上由 UdpHub 的独立观察通道处理；但在 WSS 房间里
		// 没有 UDP 源地址，必须在链路 recv 循环里处理 PunchReq/PunchReply，
		// 否则「经 WSS 的中继会话」永远无法发起打洞（真机症状：一直中继）。
		// 探测类帧（PunchProbe/Ack）仍要求真实 UDP 源地址，handlePunch 会忽略 nil remote。
		if parsed.Type == MsgHolePunch {
			m.handlePunch(parsed.Src, parsed, nil)
			continue
		}
		if parsed.Type == MsgRelayMgmt {
			continue
		}
		if parsed.Type == MsgHandshake {
			if _, err := m.fsm.OnFrame(frame); err != nil && m.cfg.Verbose {
				log.Printf("[mesh] 握手帧处理失败: %v", err)
			}
			continue
		}
		if parsed.Type == MsgGossip {
			if m.gossip != nil {
				added, reaction, gerr := m.gossip.OnGossipReaction(parsed.Src, parsed.Payload)
				if gerr != nil && m.cfg.Verbose {
					log.Printf("[mesh] Gossip 处理失败: %v", gerr)
				}
				// 动态登记发现的对端虚拟 IP（一次链接双向自动发现的核心）
				for _, d := range added {
					m.registerDiscoveredPeer(d)
					if m.cfg.Verbose {
						log.Printf("[mesh] 发现对端 %s → %s", d.NodeID.Hex(), d.VirtualIPv4Str())
					}
				}
				// Phase 5A：Digest-First 反熵控制动作。
				if reaction.SendSnapshot {
					m.sendGossipFrames(loopCtx, link, parsed.Version)
				} else if reaction.Reply != nil {
					m.sendGossipMessage(loopCtx, link, parsed.Src, reaction.Reply, parsed.Version)
				}
			}
			continue
		}
		if parsed.Type == MsgUdpProbe {
			if m.probes == nil {
				continue
			}
			// 这条路径的帧来自已建立的链路（读循环），源地址由 link 提供：
			// WSS / 中继腿的 PeerAddr 不是对端真实地址，因此这里**不做**直连升级，
			// 只交给直连来源的 demux 回调（见 SetProbeHandler 注册处）。
			_, _ = m.probes.OnProbeFrame(loopCtx, frame)
			continue
		}
		var sess *Session
		for _, pid := range []NodeID{parsed.Src, id} {
			if s, ok := m.fsm.Session(pid); ok {
				sess = s
				break
			}
		}
		if sess == nil {
			continue
		}
		packet, err := Decapsulate(frame, m.cfg.NodeID, sess)
		if err != nil {
			continue
		}
		m.markOKRx(parsed.Src)
		m.markPeerActive(parsed.Src)
		// Phase 2：仅在此刻（AEAD+防重放均通过）消费候选源地址并触发 MRBD 挑战。
		m.noteAuthenticatedRebindCandidate(loopCtx, parsed.Src, link, parsed.Counter)
		// Phase 1：入站 TCP SYN/SYN-ACK 也按对端有效 MTU 钳制 MSS。
		if m.pmtu != nil && m.cfg.TCPMSSClampActive() {
			eff := m.pmtu.EffectiveMTU(parsed.Src)
			ipv6 := len(packet) > 0 && packet[0]>>4 == 6
			if mss := MSSForMTU(eff, ipv6); mss > 0 {
				if _, changed := ClampTCPMSS(packet, mss); changed {
					m.pmtu.RecordMSSClamped()
				}
			}
		}
		// Phase 4：经每对端 QoS DRR 队列异步投递到 TUN（不阻塞接收循环）。
		m.enqueuePeerDeliver(parsed.Src, parsed, packet)
	}
}

func (m *meshLifecycle) Stop() error {
	m.lifecycleMu.Lock()
	defer m.lifecycleMu.Unlock()
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return nil
	}
	tun, hub, degrade := m.tun, m.hub, m.degrade
	room := m.room
	tcpLn := m.tcpListen
	m.cancel()
	m.mu.Unlock()

	// 关掉 TCP 监听，唤醒阻塞在 Accept 上的循环。
	if tcpLn != nil {
		_ = tcpLn.Close()
	}

	m.portMapMu.Lock()
	pm := m.portMap
	m.portMap = nil
	m.portMapMu.Unlock()
	if pm != nil {
		pm.Stop()
	}

	// 关闭传输以唤醒尚在读写的任务，再等待退出，期间不持状态锁。
	if room != nil {
		_ = room.Close()
	}
	if hub != nil {
		_ = hub.Close()
	}
	if tun != nil {
		_ = tun.Close()
	}
	if degrade != nil {
		degrade.Stop()
	}
	m.wg.Wait()

	m.mu.Lock()
	m.running = false
	m.tun = nil
	m.hub = nil
	m.room = nil
	m.links = nil
	m.recvLoops = nil
	m.degrade = nil
	m.tcpListen = nil
	m.deliverMu.Lock()
	m.deliveries = nil
	m.deliverMu.Unlock()
	m.mu.Unlock()
	return nil
}

func (m *meshLifecycle) Status() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.natMu.Lock()
	nat := m.nat
	m.natMu.Unlock()
	st := Status{
		Running:     m.running,
		NatType:     nat.Type,
		Reflexive:   nat.Reflexive,
		Reflexive6:  nat.Reflexive6,
		Network:     m.cfg.NetworkName,
		VirtualIP:   m.cfg.VirtualIP,
		NodeID:      fmt.Sprintf("%x", m.cfg.NodeID[:]),
		Listen:      listenActual(m.cfg.Listen, m.hub),
		TCPListen:   m.tcpListen.tcpListenAddr(),
		TXFrames:    m.txFrames.Load(),
		RXFrames:    m.rxFrames.Load(),
		TXDropped:   m.txDropped.Load(),
		RXDropped:   m.rxDropped.Load(),
		HandshakeOK: m.hsOK.Load(),

		TXDirect:    m.txDirect.Load(),
		TXRelayed:   m.txRelayed.Load(),
		RXDirect:    m.rxDirect.Load(),
		RXRelayed:   m.rxRelayed.Load(),
		TXForwarded: m.txForwarded.Load(),
		ForwardDrop: m.forwardDropped.Load(),
	}
	if m.hub != nil {
		rx := m.hub.RXStats()
		st.HubRX = &rx
	}
	drops := m.drops.snapshot()
	st.Drops = &drops
	m.portMapMu.Lock()
	if m.portMap != nil {
		pmSt := m.portMap.Status()
		st.PortMap = &pmSt
	}
	m.portMapMu.Unlock()
	if m.gossip != nil {
		st.LSDB = m.gossip.DescriptorCount()
		st.Routes = len(m.routeTable().Routes)
		st.OversizedDescriptors = m.gossip.OversizedCount()
		st.GossipDigestMatched = m.gossip.DigestMatched()
	}
	if m.pmtu != nil {
		st.PMTUStatus = m.pmtu.Snapshots()
	}
	if m.rebind != nil {
		rm := m.rebind.Metrics()
		st.Rebinding = &rm
	}
	st.RouteRebuilds = m.routeRebuilds.Load()
	st.PathPreference = strings.ToLower(strings.TrimSpace(m.cfg.PathPreference))
	if st.PathPreference == "" {
		st.PathPreference = "balanced"
	}
	st.PeerRelayEnabled = m.cfg.PeerRelayEnabled
	st.QoSDropped = m.qosDropped.Load()
	if m.probes != nil {
		st.ProbeStale = m.probes.StaleReplies()
	}
	if m.fsm != nil {
		st.HandshakeKeyConfirmed, st.HandshakeKeyMismatch = m.fsm.KeyConfirmCounters()
		st.HandshakePQOK, st.HandshakePQFallback, st.HandshakePQFailed = m.fsm.PqCounters()
	}
	if m.running {
		st.UptimeSec = int64(time.Since(m.startedAt).Seconds())
	} else {
		st.Note = "+mesh 未运行"
		return st
	}

	// 先列**配置里的对端**（即使还没建链路），否则用户看到的是空列表，
	// 完全不知道自己在等谁。再按实际链路/会话补充地址与状态。
	type peerView struct {
		peer Peer
		set  bool
	}
	views := make(map[NodeID]*peerView)
	for _, p := range m.cfg.Peers {
		vip := p.VirtualIP
		if discovered, ok := m.lookupPeerVirtualIP(p.NodeID); ok && discovered != "" {
			// 签名描述符是运行时权威值：静态配置里的旧网段只应作为未发现时的兜底。
			vip = discovered
		}
		if vip == "" {
			if discovered, ok := m.lookupPeerVirtualIP(p.NodeID); ok {
				vip = discovered
			}
		}
		v := &peerView{peer: Peer{
			NodeID:    p.NodeID.Hex(),
			VirtualIP: vip,
			Addr:      p.Addr,
			State:     "等待对端",
			Via:       "udp",
			Name:      printablePeerName(p.Name),
		}, set: true}
		views[p.NodeID] = v
	}
	for id, link := range m.links {
		v := views[id]
		if v == nil {
			vip := ""
			if discovered, ok := m.lookupPeerVirtualIP(id); ok && discovered != "" {
				vip = discovered
			}
			if discovered, ok := m.lookupPeerVirtualIP(id); ok {
				vip = discovered
			}
			v = &peerView{peer: Peer{NodeID: id.Hex(), VirtualIP: vip, Via: "udp", State: "等待对端"}, set: true}
			views[id] = v
		}
		if addr := link.PeerAddr(); addr != nil && v.peer.Addr == "" {
			v.peer.Addr = addr.String()
		}
	}

	// 持久化的断开名单可能没有对应配置或链路（例如重启前断开的是发现出来的
	// 对端）。仍要列出来，否则用户无法在界面上恢复它。
	for id := range m.blocked {
		if views[id] != nil {
			continue
		}
		views[id] = &peerView{peer: Peer{NodeID: id.Hex(), State: "已断开（本机）"}, set: true}
	}

	for id, v := range views {
		p := &v.peer
		if m.blockedLocked(id) {
			p.Blocked = true
			p.Online = false
			p.State = "已断开（本机）"
			p.Via = peerTransportName(m.links[id])
			p.PunchState, p.PunchKind = "", ""
			st.Peers = append(st.Peers, *p)
			continue
		}
		// 会话状态：已连接 / 已断开（无响应）/ 握手中 / 未连接（仅配置）
		if _, ok := m.fsm.Session(id); ok {
			onlineWindow := m.cfg.LivenessTimeout()
			// 有会话不等于还活着：对端停止组网后我们仍持有旧会话。
			// 判据：livenessTimeoutMs（默认 15s）内既没收到可解密帧、也没收到探针 Pong。
			pongAge := time.Duration(1 << 62)
			if m.probes != nil {
				pongAge = m.probes.LastPongAge(id)
			}
			if m.sinceOKRx(id) < onlineWindow || pongAge < onlineWindow {
				p.Online = true
				p.State = "已连接"
			} else {
				p.Online = false
				p.State = "已断开（无响应）"
			}
		} else if hs := m.fsm.State(id); hs != HSIdle {
			p.State = "握手中"
		} else {
			p.State = "未连接（仅配置）"
		}
		// 传输档位：经中继转发 / 降级到 WSS 都要明确标出来
		// （直连假活、却其实走中继时，用户最需要看这个）。
		p.Via = peerTransportName(m.links[id])
		p.PunchState, p.PunchKind = m.punchState(id)
		if p.PunchKind == "port-predict" {
			// 硬对称扫描由状态机在探测阶段内部执行，当前用 stun + 端口预测概括。
			p.PunchKind = "stun+预测端口"
		}
		// 探针实测 RTT / 丢包（样本不足时 Measurement 返回 0，不误报）
		if m.probes != nil {
			loss, samples, rtt := m.probes.Measurement(id)
			p.LossRate = loss
			p.RTTMs = int64(rtt)
			p.Health = probeHealth(m.probes.LastPongAge(id), loss, samples)
		}
		// 对端 NAT 标签只认对端签名画像（本机类型不冒充对端）
		if m.gossip != nil {
			if desc, ok := m.gossip.Descriptor(id); ok {
				if label, ok := NatLabelFromProfile(desc.NatProfile); ok {
					p.NatType = label
				}
			}
		}
		st.Peers = append(st.Peers, *p)
	}
	// 输出顺序固定（NodeID 升序），便于界面与日志对比
	sort.Slice(st.Peers, func(i, j int) bool { return st.Peers[i].NodeID < st.Peers[j].NodeID })
	st.Health = aggregateHealth(st.Peers)

	if st.HandshakeOK == 0 {
		st.Note = "尚无任何对端完成握手：确认两端网络名/PSK 一致、对端 UDP 地址可达、防火墙放行"
	}
	return st
}

func peerTransportName(link PeerLink) string {
	switch link.(type) {
	case nil:
		return ""
	case *WssRoomPeer, *WssLink:
		return "wss"
	case *TcpLink:
		// TCP 直连必须与 UDP 区分：面板要能看出「这条是 TCP 回退通路」，
		// 否则 UDP 被限速时用户会误以为 UDP 直连仍然正常。
		return "tcp"
	}
	if link.IsRelayed() {
		return "relay"
	}
	if addr := link.PeerAddr(); addr != nil && addr.IP.To4() == nil {
		return "udp6"
	}
	return "udp4"
}
