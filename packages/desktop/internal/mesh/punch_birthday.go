//go:build mesh

package mesh

import (
	"context"
	"log"
	"net"
	"sync"
	"time"
)

// 生日悖论打洞（对照 MobiHop `punch_runtime.rs` 的 socket 池接线）。
//
// ## 何时开池
//
// **只有本端已收到对端合法 PunchReply 才允许开池**：PunchReply 是对端
// 「同意本轮打洞」的证据。没有它就直接开 K 个 socket 扫描，等于允许任何
// 能发一帧 PunchRequest 的节点诱导本机占用上百个临时端口。
//
// ## 为什么是多 socket
//
// 本端每开一个 socket，就多在 NAT 表上留下一个外部端口映射。对端的限速洗牌
// 扫描命中其中之一即成功，命中概率随 socket 数线性抬升（见 socket_pool.go）。

const (
	// punchReplyTimeout 是等对端 PunchReply 的硬超时。
	punchReplyTimeout = 10 * time.Second
	// poolProbeInterval 是池内向对端候选重发探测的间隔。
	poolProbeInterval = 250 * time.Millisecond
	// poolHitsBuffer 是命中投递通道缓冲。
	poolHitsBuffer = 16
)

// poolSizeFor 按「本端 / 对端是否对称」选池大小。
//
// 双方都对称时端口两端都在翻新，需要更多 socket 才能凑出碰撞；
// 本端对称、对端锥形时对端目的端口固定，中等数量即可。
func poolSizeFor(selfSym, peerSym bool) int {
	switch {
	case selfSym && peerSym:
		return poolBothSym
	case selfSym:
		return poolSymToCone
	default:
		return 0 // 本端锥形：换源端口不会改变对端看到的固定映射，多 socket 无收益
	}
}

// birthdayTargets 筛出值得换源端口去撞的对端目标（公网 IPv4 反射候选）。
func birthdayTargets(cands []Candidate) []*net.UDPAddr {
	seen := make(map[string]struct{}, 4)
	out := make([]*net.UDPAddr, 0, 4)
	for _, c := range cands {
		if c.Kind != CandidateServerReflexive {
			continue
		}
		a := candidateUDP(c)
		if !isIPv4PublicCandidate(a) {
			continue
		}
		key := a.String()
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, a)
	}
	return out
}

// startBirthdayPunch 在收到合法 PunchReply 后开启多 socket 生日悖论打洞。
//
// peer 是对端；cands 是对端通告的候选；nonce 是本轮会话号；frame 是重发用的 PunchProbe 帧。
// 失败或超时静默返回：打洞尽力而为，调用方已有中继链路。
func (m *meshLifecycle) startBirthdayPunch(peer NodeID, cands []Candidate, nonce uint64, frame []byte) {
	if m.cfg.DisablePunch || len(frame) == 0 {
		return
	}
	targets := birthdayTargets(cands)
	if len(targets) == 0 {
		return // 没有公网 IPv4 目标，开池只是空转
	}
	selfSym := m.isSymmetricNat()
	peerSym := peerLooksSymmetric(cands)
	size := poolSizeFor(selfSym, peerSym)
	if size <= 0 {
		return
	}
	m.mu.Lock()
	ctx, hub := m.runCtx, m.hub
	link := m.links[peer]
	m.mu.Unlock()
	if ctx == nil || ctx.Err() != nil || hub == nil || link == nil || !link.IsRelayed() {
		return
	}
	// 同一 (peer, nonce) 只开一次池。
	if !m.markPoolStarted(peer, nonce) {
		return
	}
	pool, err := bindPoolV4(size)
	if err != nil {
		if m.cfg.Verbose {
			log.Printf("[mesh] 打洞 socket 池创建失败: %v", err)
		}
		return
	}
	hits := make(chan PunchedSocket, poolHitsBuffer)
	// matcher 只认「来自对端目标地址且能解出本轮 nonce 的帧」：
	// 否则任何打到临时端口的杂包都会被误当成打洞成功。
	matcher := func(src *net.UDPAddr, payload []byte) bool {
		if src == nil || payload == nil {
			return false
		}
		if m.isVirtualMeshIP(src.IP) {
			return false
		}
		return punchFrameMatchesNonce(payload, nonce)
	}
	pool.Run(ctx, matcher, hits)
	go m.birthdayProbeLoop(ctx, pool, targets, frame, hits)
}

// punchedLink 是一条独占池中获胜 socket 的专用直连链路。
//
// 与共享 UdpHub 的 hubLink 不同：它的收发都经这个 socket，因此不再与
// 其他对端争用同一端口映射 —— 这正是对称 NAT 下能连通的物理原因。
type punchedLink struct {
	baseLink
	conn   *net.UDPConn
	remote *net.UDPAddr
	closed chan struct{}
	once   sync.Once
}

func newPunchedLink(conn *net.UDPConn, remote *net.UDPAddr) *punchedLink {
	return &punchedLink{conn: conn, remote: remote, closed: make(chan struct{})}
}

// Send 经专用 socket 直接发往对端真实地址。
func (l *punchedLink) Send(ctx context.Context, frame []byte) error {
	_, err := l.conn.WriteToUDP(frame, l.remote)
	return err
}

// SendProbe 与 Send 等价（专用链路上探测帧就是普通帧）。
func (l *punchedLink) SendProbe(ctx context.Context, frame []byte) error {
	return l.Send(ctx, frame)
}

// Recv 从专用 socket 收帧；关闭时返回错误。
func (l *punchedLink) Recv(ctx context.Context) ([]byte, error) {
	buf := make([]byte, poolDatagram)
	for {
		select {
		case <-l.closed:
			return nil, net.ErrClosed
		case <-ctx.Done():
			return nil, ctx.Err()
		default:
		}
		_ = l.conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		n, _, err := l.conn.ReadFromUDP(buf)
		if err != nil {
			if isTimeout(err) {
				continue
			}
			return nil, err
		}
		out := make([]byte, n)
		copy(out, buf[:n])
		return out, nil
	}
}

// PeerAddr 返回对端真实地址。
func (l *punchedLink) PeerAddr() *net.UDPAddr { return l.remote }

// Close 关闭专用 socket。
func (l *punchedLink) Close() error {
	l.once.Do(func() { close(l.closed) })
	return l.conn.Close()
}

// peerLooksSymmetric 用本轮可观测证据推断对端是否对称 NAT。
//
// 对端 NAT 画像目前不经 Gossip 传递（见 gossip.go 的候选通告），所以只能看它
// 自己通告的反射候选：同一公网 IP 下出现 ≥2 个不同端口 ⇒ 对端换目的就换端口。
func peerLooksSymmetric(cands []Candidate) bool {
	ports := make(map[string]map[int]struct{}, 2)
	for _, c := range cands {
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
			return true
		}
	}
	return false
}

// markPoolStarted 保证同一 (peer, nonce) 只开一次打洞池。
func (m *meshLifecycle) markPoolStarted(peer NodeID, nonce uint64) bool {
	m.punchMu.Lock()
	defer m.punchMu.Unlock()
	if m.poolStarted == nil {
		m.poolStarted = make(map[NodeID]uint64)
	}
	if v, ok := m.poolStarted[peer]; ok && v == nonce {
		return false
	}
	// 只保留最近一轮，避免 map 随打洞轮次无限增长。
	if len(m.poolStarted) > 64 {
		m.poolStarted = make(map[NodeID]uint64)
	}
	m.poolStarted[peer] = nonce
	return true
}

// punchFrameMatchesNonce 判断一个数据报是否是本轮打洞的合法帧（含指定 nonce）。
//
// 临时 socket 收到的任何 UDP 包都可能来自扫描器或旧一轮探测，必须解出
// PunchProbe / PunchAck / PunchReply 且 nonce 与本轮一致，才算打洞成功。
func punchFrameMatchesNonce(frame []byte, nonce uint64) bool {
	parsed, err := Decode(frame)
	if err != nil {
		return false
	}
	msg, err := DecodePunchMessage(parsed.Payload)
	if err != nil {
		return false
	}
	switch {
	case msg.PunchProbe != nil:
		return msg.PunchProbe.Nonce == nonce
	case msg.PunchAck != nil:
		return msg.PunchAck.Nonce == nonce
	case msg.PunchReply != nil:
		return msg.PunchReply.Nonce == nonce
	}
	return false
}

// adoptPunchedSocket 把获胜 socket 升级为专用直连链路。
//
// 与 upgradeToDirect 的区别：那条走共享 UdpHub socket；这条是池里独立 socket，
// 后续收发都经它，因此需要一条自己的 PeerLink 实现（见 punchedLink）。
func (m *meshLifecycle) adoptPunchedSocket(ctx context.Context, hit PunchedSocket) {
	if hit.Socket == nil || hit.RemoteAddr == nil {
		return
	}
	if m.isVirtualMeshIP(hit.RemoteAddr.IP) {
		return // 隧道自环，不是真实直连
	}
	parsed, err := Decode(hit.Payload)
	if err != nil {
		return
	}
	if m.cfg.Verbose {
		log.Printf("[mesh] 打洞池命中：%s（本地 %s）", hit.RemoteAddr, hit.LocalAddr)
	}
	m.adoptPunchedLink(ctx, parsed.Src, hit)
}

// adoptPunchedLink 把获胜 socket 接入路由层，替换该对端的中继腿。
//
// 只在「当前是中继腿」时替换：直连已可用时不做无谓切换（与 upgradeToDirect 同口径）。
func (m *meshLifecycle) adoptPunchedLink(ctx context.Context, peer NodeID, hit PunchedSocket) {
	link := newPunchedLink(hit.Socket, hit.RemoteAddr)
	m.mu.Lock()
	current := m.links[peer]
	if current == nil || !current.IsRelayed() || ctx.Err() != nil {
		m.mu.Unlock()
		_ = link.Close()
		return
	}
	m.links[peer] = link
	if m.degrade != nil {
		m.degrade.LockDirect(peer)
	}
	m.mu.Unlock()
	// 旧中继腿由收尾流程统一关闭；这里只登记结果。
	m.punchMu.Lock()
	run := m.ensurePunchRunLocked(peer)
	run.result, run.probeKind = "direct", punchAddrKind(hit.RemoteAddr)
	m.punchMu.Unlock()
	// 换链：清中继期残留质量样本（与 upgradeToDirect 同口径）。
	m.resetPeerQuality(peer)
	if m.cfg.Verbose {
		log.Printf("[mesh] 打洞成功：%x 经池内 socket 升级为直连 %s", peer[:4], hit.RemoteAddr)
	}
}

// birthdayProbeLoop 向对端目标反复发探测，并在命中或超时后收池。
func (m *meshLifecycle) birthdayProbeLoop(ctx context.Context, pool *UdpSocketPool, targets []*net.UDPAddr, frame []byte, hits <-chan PunchedSocket) {
	deadline := time.Now().Add(punchReplyTimeout)
	ticker := time.NewTicker(poolProbeInterval)
	defer ticker.Stop()
	defer pool.Close()
	for {
		// 每个 socket 都向每个目标发一份：K 个 socket ⇒ NAT 表上 K 个映射同时在线。
		for _, conn := range pool.Sockets() {
			for _, addr := range targets {
				_, _ = conn.WriteToUDP(frame, addr)
			}
		}
		select {
		case hit := <-hits:
			// 获胜 socket 已脱离收包循环，读权交给专用链路。
			m.adoptPunchedSocket(ctx, hit)
			// 其余 socket 由 defer pool.Close() 关闭。
			return
		case <-ctx.Done():
			return
		case <-time.After(time.Until(deadline)):
			return
		case <-ticker.C:
		}
		if time.Now().After(deadline) {
			return
		}
	}
}
