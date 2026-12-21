package mesh

import (
	"crypto/subtle"
	"encoding/binary"
	"net"
	"sync"
)

// Phase 2：Authenticated NAT Rebinding（认证路径迁移，对齐 MobiHop rebinding.rs）。
//
// 安全边界：UdpHub 绝不凭未认证 UDP 源地址改活跃直连；只有会话帧通过 AEAD +
// 防重放后，按 (peer, counter) 取候选新源地址并发起双向 HMAC 认证挑战，
// 收到严格匹配 (peer, candidate_addr, nonce) 的 MRBD RESPONSE 后才原地迁移。

const (
	RebindMinIntervalMS uint64 = 1000
	RebindTimeoutMS     uint64 = 2000
	RebindDrainMS       uint64 = 3000
	MaxUnauthHints             = 256
)

type RebindMsg struct {
	Kind  byte
	Nonce uint64
	MAC   [16]byte
}

type RebindMigration struct {
	Peer         NodeID
	NewAddr      *net.UDPAddr
	OldAddr      *net.UDPAddr
	DrainUntilMS uint64
}

type RebindMetrics struct {
	ChallengesSent      uint64 `json:"challengesSent"`
	MigrationsSucceeded uint64 `json:"migrationsSucceeded"`
	ForgedRejected      uint64 `json:"forgedRejected"`
	Timeouts            uint64 `json:"timeouts"`
}

// DeriveRebindingKey 由 (network_id, psk) 派生重绑定认证密钥。
func DeriveRebindingKey(networkID, psk [32]byte) [32]byte {
	msg := make([]byte, 0, 51)
	msg = append(msg, []byte("mobihop-rebind-key1")...)
	msg = append(msg, networkID[:]...)
	return hmacSHA256(psk[:], msg)
}

func computeRebindMAC(key [32]byte, kind byte, nonce uint64, src, dst NodeID) [16]byte {
	input := make([]byte, 0, 42)
	input = append(input, []byte("mobihop-rebind-v1")...)
	input = append(input, kind)
	var b8 [8]byte
	binary.BigEndian.PutUint64(b8[:], nonce)
	input = append(input, b8[:]...)
	input = append(input, src[:]...)
	input = append(input, dst[:]...)
	full := hmacSHA256(key[:], input)
	var out [16]byte
	copy(out[:], full[:16])
	return out
}

func IsRebindPayload(p []byte) bool {
	return len(p) == RebindPayloadLen && string(p[:4]) == RebindMagic
}

func DecodeRebindMsg(payload []byte) (*RebindMsg, bool) {
	if !IsRebindPayload(payload) {
		return nil, false
	}
	kind := payload[4]
	if kind != RebindKindChallenge && kind != RebindKindResponse {
		return nil, false
	}
	m := &RebindMsg{Kind: kind, Nonce: binary.BigEndian.Uint64(payload[5:13])}
	copy(m.MAC[:], payload[13:29])
	return m, true
}

func VerifyRebindMsg(key [32]byte, src, dst NodeID, msg *RebindMsg) bool {
	exp := computeRebindMAC(key, msg.Kind, msg.Nonce, src, dst)
	return subtle.ConstantTimeCompare(exp[:], msg.MAC[:]) == 1
}

func EncodeRebindFrame(key [32]byte, kind byte, src, dst NodeID, nonce uint64) ([]byte, bool) {
	if kind != RebindKindChallenge && kind != RebindKindResponse {
		return nil, false
	}
	mac := computeRebindMAC(key, kind, nonce, src, dst)
	payload := make([]byte, RebindPayloadLen)
	copy(payload[:4], RebindMagic)
	payload[4] = kind
	binary.BigEndian.PutUint64(payload[5:13], nonce)
	copy(payload[13:29], mac[:])
	frame, err := (&Frame{Version: WireVersionDefault, Type: MsgUdpProbe, TTL: DefaultTTL,
		Payload: payload, Src: src, Dst: dst, Counter: nonce}).Encode()
	if err != nil {
		return nil, false
	}
	return frame, true
}

// UnauthSrcHints 按 (peer, counter) 暂存未知源地址，仅在 AEAD 通过后消费。
type UnauthSrcHints struct {
	mu    sync.Mutex
	order []hintKey
	m     map[hintKey]*net.UDPAddr
}

type hintKey struct {
	peer    NodeID
	counter uint64
}

func NewUnauthSrcHints() *UnauthSrcHints {
	return &UnauthSrcHints{m: make(map[hintKey]*net.UDPAddr)}
}

func (h *UnauthSrcHints) Record(peer NodeID, counter uint64, addr *net.UDPAddr) {
	if h == nil || addr == nil {
		return
	}
	addr = canonicalAddr(addr)
	k := hintKey{peer, counter}
	h.mu.Lock()
	defer h.mu.Unlock()
	if _, exists := h.m[k]; !exists {
		h.order = append(h.order, k)
		for len(h.order) > MaxUnauthHints {
			old := h.order[0]
			h.order = h.order[1:]
			delete(h.m, old)
		}
	}
	h.m[k] = addr
}

func (h *UnauthSrcHints) Take(peer NodeID, counter uint64) *net.UDPAddr {
	if h == nil {
		return nil
	}
	k := hintKey{peer, counter}
	h.mu.Lock()
	defer h.mu.Unlock()
	addr := h.m[k]
	delete(h.m, k)
	return addr
}

func (h *UnauthSrcHints) Len() int {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.m)
}

type pendingChallenge struct {
	candidate *net.UDPAddr
	old       *net.UDPAddr
	nonce     uint64
	sentMS    uint64
}

// RebindingController 是每节点认证重绑定控制器（纯逻辑）。
type RebindingController struct {
	mu         sync.Mutex
	key        [32]byte
	pending    map[NodeID]*pendingChallenge
	lastSentMS map[NodeID]uint64
	nonceSeq   uint64
	challenges uint64
	migrations uint64
	forged     uint64
	timeouts   uint64
}

func NewRebindingController(key [32]byte) *RebindingController {
	return &RebindingController{key: key, pending: make(map[NodeID]*pendingChallenge), lastSentMS: make(map[NodeID]uint64)}
}

func (c *RebindingController) Key() [32]byte { return c.key }

func (c *RebindingController) Metrics() RebindMetrics {
	c.mu.Lock()
	defer c.mu.Unlock()
	return RebindMetrics{ChallengesSent: c.challenges, MigrationsSucceeded: c.migrations,
		ForgedRejected: c.forged, Timeouts: c.timeouts}
}

func (c *RebindingController) RecordForged() {
	c.mu.Lock()
	c.forged++
	c.mu.Unlock()
}

func sameUDPAddr(a, b *net.UDPAddr) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	a, b = canonicalAddr(a), canonicalAddr(b)
	return a.Port == b.Port && a.IP.Equal(b.IP)
}

// OnAuthenticatedObservation 在帧已通过 AEAD+防重放且源地址不同于当前直连地址时调用。
// 返回需发往 observedAddr 的挑战 nonce（限速）。
func (c *RebindingController) OnAuthenticatedObservation(peer NodeID, current, observed *net.UDPAddr, now uint64) (uint64, bool) {
	if observed == nil || sameUDPAddr(current, observed) {
		return 0, false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if last, ok := c.lastSentMS[peer]; ok && now >= last && now-last < RebindMinIntervalMS {
		return 0, false
	}
	c.nonceSeq++
	p := binary.LittleEndian.Uint64(peer[:])
	nonce := p ^ rotateLeft64(now, 23) ^ (c.nonceSeq * 0x9E3779B97F4A7C15)
	c.pending[peer] = &pendingChallenge{candidate: canonicalAddr(observed), old: current, nonce: nonce, sentMS: now}
	c.lastSentMS[peer] = now
	c.challenges++
	return nonce, true
}

// OnChallengeResponse 严格核验 peer/nonce/src_addr/超时后返回迁移结果。
func (c *RebindingController) OnChallengeResponse(peer NodeID, nonce uint64, src *net.UDPAddr, now uint64) *RebindMigration {
	c.mu.Lock()
	defer c.mu.Unlock()
	ch := c.pending[peer]
	if ch == nil {
		return nil
	}
	if now > ch.sentMS && now-ch.sentMS > RebindTimeoutMS {
		delete(c.pending, peer)
		c.timeouts++
		return nil
	}
	if ch.nonce != nonce || !sameUDPAddr(ch.candidate, src) {
		c.forged++
		return nil
	}
	delete(c.pending, peer)
	c.migrations++
	return &RebindMigration{Peer: peer, NewAddr: ch.candidate, OldAddr: ch.old, DrainUntilMS: now + RebindDrainMS}
}

func (c *RebindingController) Expire(now uint64) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for peer, ch := range c.pending {
		if now > ch.sentMS && now-ch.sentMS > RebindTimeoutMS {
			delete(c.pending, peer)
			c.timeouts++
			n++
		}
	}
	return n
}
