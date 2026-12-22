//go:build mesh

package mesh

import (
	"context"
	"log"
	"net"
	"time"
)

// Phase 1-3 运行时接线：PMTU 探针收发/反馈、认证重绑定、自适应探活。

// markPeerActive 记录来自对端的最近一次可解码帧，用于自适应探活降频。
func (m *meshLifecycle) markPeerActive(id NodeID) {
	m.activeMu.Lock()
	if m.lastActive == nil {
		m.lastActive = make(map[NodeID]time.Time)
	}
	m.lastActive[id] = time.Now()
	m.activeMu.Unlock()
}

// AdaptivePingInterval 返回桌面节点在不同空闲时长下的探针间隔：
// 活跃(<15s)=1s，空闲(15–60s)=2s，深度空闲(>=60s)=5s。
// 省电模式（移动端）用更慢节奏：10s / 25s。
func AdaptivePingInterval(idle time.Duration, powerSaving bool) time.Duration {
	if powerSaving {
		if idle >= 60*time.Second {
			return 25 * time.Second
		}
		return 10 * time.Second
	}
	if idle >= 60*time.Second {
		return 5 * time.Second
	}
	if idle >= 15*time.Second {
		return 2 * time.Second
	}
	return time.Second
}

// shouldSendProbe 按自适应阈值决定本轮 1s tick 是否真的发送探针。
func (m *meshLifecycle) shouldSendProbe(id NodeID, now time.Time) bool {
	m.activeMu.Lock()
	defer m.activeMu.Unlock()
	if m.lastPing == nil {
		m.lastPing = make(map[NodeID]time.Time)
	}
	lastAct, seen := m.lastActive[id]
	var idle time.Duration
	if seen {
		idle = now.Sub(lastAct)
		if idle < 0 {
			idle = 0
		}
	}
	interval := AdaptivePingInterval(idle, false)
	if last, ok := m.lastPing[id]; ok && now.Sub(last) < interval {
		return false
	}
	// 无任何活动记录（新邻居/从未连通）保持 1s 快速探测，直到首帧建立基线。
	if !seen {
		interval = time.Second
	} else if last, ok := m.lastPing[id]; ok && now.Sub(last) < interval {
		return false
	}
	m.lastPing[id] = now
	return true
}

// sendGossipMessage 发送一条 Phase 5A 控制 Gossip（摘要探针或快照请求）。
func (m *meshLifecycle) sendGossipMessage(ctx context.Context, link PeerLink, dst NodeID, msg *GossipMessage, version byte) {
	if link == nil || msg == nil {
		return
	}
	payload, err := msg.Encode()
	if err != nil {
		return
	}
	if dst == (NodeID{}) {
		dst = broadcastNodeID()
	}
	frame, err := (&Frame{
		Version: version, Type: MsgGossip, TTL: DefaultTTL,
		Src: m.cfg.NodeID, Dst: dst, Payload: payload,
	}).Encode()
	if err != nil {
		return
	}
	_ = link.Send(ctx, frame)
}

// handleAuxProbeFrame 在常规 ProbeTracker 之前拦截复用 UdpProbe 的 MPMT/MRBD 认证帧。
// 返回 true 表示已消费（不应再交给旧 Pong 解析）。
func (m *meshLifecycle) handleAuxProbeFrame(remote *net.UDPAddr, parsed *Frame) bool {
	if remote == nil || parsed == nil || parsed.Type != MsgUdpProbe {
		return false
	}
	payload := parsed.Payload
	if m.pmtu != nil && IsPmtuProbePayload(payload) {
		msg, ok := DecodePmtuProbe(payload)
		if !ok {
			return true
		}
		key := m.pmtu.ProbeKey()
		if !VerifyPmtuProbe(key, parsed.Src, m.cfg.NodeID, msg) {
			return true // 未认证请求绝不应答
		}
		switch msg.Kind {
		case PmtuKindRequest:
			// 回 31B 轻量应答到真实源地址。
			if reply, ok := EncodePmtuProbeReply(key, m.cfg.NodeID, parsed.Src, msg.ProbeMTU, msg.Nonce); ok {
				_ = m.hub.SendProbeTo(context.Background(), remote, reply)
			}
		case PmtuKindReply:
			m.pmtu.OnProbeAck(parsed.Src, msg.Nonce, msg.ProbeMTU, nowMS())
		}
		return true
	}
	if m.rebind != nil && IsRebindPayload(payload) {
		msg, ok := DecodeRebindMsg(payload)
		if !ok {
			return true
		}
		key := m.rebind.Key()
		if !VerifyRebindMsg(key, parsed.Src, m.cfg.NodeID, msg) {
			m.rebind.RecordForged()
			return true
		}
		switch msg.Kind {
		case RebindKindChallenge:
			// 对端要求验证它的新源地址：用同一 nonce 签名回 RESPONSE。
			if resp, ok := EncodeRebindFrame(key, RebindKindResponse, m.cfg.NodeID, parsed.Src, msg.Nonce); ok {
				_ = m.hub.SendProbeTo(context.Background(), remote, resp)
			}
		case RebindKindResponse:
			m.completeRebind(parsed.Src, msg.Nonce, remote)
		}
		return true
	}
	return false
}

// noteAuthenticatedRebindCandidate 在数据帧 AEAD+防重放通过后调用：
// 若该 (peer, counter) 有未知源地址提示，则向候选地址发起 MRBD 挑战。
func (m *meshLifecycle) noteAuthenticatedRebindCandidate(ctx context.Context, peer NodeID, link PeerLink, counter uint64) {
	if m.rebind == nil || m.unauthHints == nil {
		return
	}
	observed := m.unauthHints.Take(peer, counter)
	if observed == nil {
		return
	}
	current := link.PeerAddr()
	if current == nil || sameUDPAddr(current, observed) {
		return
	}
	nonce, ok := m.rebind.OnAuthenticatedObservation(peer, current, observed, nowMS())
	if !ok {
		return
	}
	frame, ok := EncodeRebindFrame(m.rebind.Key(), RebindKindChallenge, m.cfg.NodeID, peer, nonce)
	if !ok {
		return
	}
	_ = m.hub.SendProbeTo(ctx, observed, frame)
}

// completeRebind 在收到严格匹配的 MRBD RESPONSE 后原地迁移直连链路。
func (m *meshLifecycle) completeRebind(peer NodeID, nonce uint64, remote *net.UDPAddr) {
	mig := m.rebind.OnChallengeResponse(peer, nonce, remote, nowMS())
	if mig == nil {
		return
	}
	m.mu.Lock()
	link := m.links[peer]
	m.mu.Unlock()
	if link == nil {
		return
	}
	hl, ok := link.(*hubLink)
	if !ok || hl.IsRelayed() {
		return
	}
	drain := uint64(0)
	if mig.DrainUntilMS > 0 {
		now := nowMS()
		if mig.DrainUntilMS > now {
			drain = mig.DrainUntilMS - now
		}
	}
	if !m.hub.MigrateDirect(link, mig.NewAddr, drain) {
		return
	}
	if m.probes != nil {
		m.probes.SetPeer(peer, mig.NewAddr)
	}
	if m.cfg.Verbose {
		log.Printf("[mesh] 对端 %x 完成认证重绑定: %v → %v", peer[:4], mig.OldAddr, mig.NewAddr)
	}
}

// runPMTUTicker 每 2s 推进所有活跃 UDP 直连路径的 DPLPMTUD，并清理重绑定超时。
func (m *meshLifecycle) runPMTUTicker(ctx context.Context) {
	defer m.wg.Done()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.stepPMTU(ctx)
		}
	}
}

func (m *meshLifecycle) stepPMTU(ctx context.Context) {
	now := nowMS()
	if m.rebind != nil {
		m.rebind.Expire(now)
	}
	if m.pmtu == nil {
		return
	}
	m.pmtu.CheckTimeouts(now)
	type target struct {
		id     NodeID
		link   PeerLink
		addr   *net.UDPAddr
		pk     PmtuPathKind
		family PmtuAddrFamily
	}
	m.mu.Lock()
	targets := make([]target, 0, len(m.links))
	for id, link := range m.links {
		if link == nil {
			continue
		}
		if addr := link.PeerAddr(); addr != nil {
			fam := PmtuFamilyV4
			if addr.IP != nil && addr.IP.To4() == nil {
				fam = PmtuFamilyV6
			}
			targets = append(targets, target{id: id, link: link, addr: addr, pk: PmtuPathDirect, family: fam})
		}
	}
	m.mu.Unlock()
	gen := m.netGen.Load()
	for _, t := range targets {
		key := PmtuKey{Peer: t.id, PathKind: t.pk, AddrFamily: t.family, NetGen: gen}
		m.pmtu.EnsurePath(key)
		act, ok := m.pmtu.NextProbe(t.id, now)
		if !ok || act.ProbeMTU == 0 {
			continue
		}
		frame, ok := EncodePmtuProbeRequest(m.pmtu.ProbeKey(), m.cfg.NodeID, t.id, act.ProbeMTU, act.Nonce)
		if !ok {
			continue
		}
		if err := t.link.Send(ctx, frame); err != nil {
			if isEmsgsizeError(err) {
				// 内核拒绝超限探测帧：立即按 EMSGSIZE 回退/进入下一档，不等超时。
				m.pmtu.OnEmsgsize(t.id, act.ProbeMTU, nowMS())
				continue
			}
			if m.cfg.Verbose {
				log.Printf("[mesh] PMTU 探针发送失败 peer=%x mtu=%d: %v", t.id[:4], act.ProbeMTU, err)
			}
		}
	}
}
