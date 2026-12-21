package mesh

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/binary"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
)

// Phase 1：每路径 RFC 8899 DPLPMTUD 状态机与认证探针（对齐 MobiHop pmtu.rs）。
//
// 探针复用 UdpProbe (0x08) + 4B 魔数 "MPMT"；请求方向发满长度帧，
// 应答方向只回 31B 轻量帧，避免非对称下行丢包误杀上行 PMTU。
// MAC = HMAC-SHA256(derive_pmtu_probe_key(network_id, psk), ...) 截断 16B。

const (
	PmtuMaxProbes       uint32 = 3
	PmtuProbeTimeoutMS  uint64 = 1500
	PmtuErrorCooldownMS uint64 = 30000
	PmtuReconfirmMS     uint64 = 60000
)

type PmtuPathKind uint8

const (
	PmtuPathDirect PmtuPathKind = iota
	PmtuPathRelay
	PmtuPathWSRelay
)

func (k PmtuPathKind) String() string {
	switch k {
	case PmtuPathRelay:
		return "relay"
	case PmtuPathWSRelay:
		return "ws_relay"
	default:
		return "direct"
	}
}

type PmtuAddrFamily uint8

const (
	PmtuFamilyV4 PmtuAddrFamily = iota
	PmtuFamilyV6
)

func (f PmtuAddrFamily) String() string {
	if f == PmtuFamilyV6 {
		return "v6"
	}
	return "v4"
}

func (f PmtuAddrFamily) baseMTU() uint16 {
	if f == PmtuFamilyV6 {
		return PmtuBaseV6
	}
	return PmtuBaseV4
}

func (f PmtuAddrFamily) minMTU() uint16 {
	if f == PmtuFamilyV4 {
		return PmtuMinV4
	}
	return PmtuMinV6
}

type PmtuKey struct {
	Peer       NodeID
	PathKind   PmtuPathKind
	AddrFamily PmtuAddrFamily
	NetGen     uint64
}

type PmtuState string

const (
	PmtuStateBase           PmtuState = "base"
	PmtuStateSearching      PmtuState = "searching"
	PmtuStateSearchComplete PmtuState = "search_complete"
	PmtuStateError          PmtuState = "error"
)

type PmtuConfig struct {
	MaxMTU              uint16
	MaxProbes           uint32
	ProbeTimeoutMS      uint64
	ErrorCooldownMS     uint64
	ReconfirmIntervalMS uint64
}

func DefaultPmtuConfig() PmtuConfig {
	return PmtuConfig{
		MaxMTU:              PmtuMax,
		MaxProbes:           PmtuMaxProbes,
		ProbeTimeoutMS:      PmtuProbeTimeoutMS,
		ErrorCooldownMS:     PmtuErrorCooldownMS,
		ReconfirmIntervalMS: PmtuReconfirmMS,
	}
}

type PmtuProbeAction struct {
	Nonce    uint64
	ProbeMTU uint16
}

// DplpmtudMachine 是单路径纯逻辑状态机。
type DplpmtudMachine struct {
	key               PmtuKey
	cfg               PmtuConfig
	state             PmtuState
	effectiveMTU      uint16
	upperBound        uint16
	hasUpperBound     bool
	pendingMTU        uint16
	pendingNonce      uint64
	pendingSentMS     uint64
	hasPending        bool
	probeCount        uint32
	nextActionMS      uint64
	blackholeFallback uint64
	emsgsizeFallback  uint64
	nonceSeq          uint64
}

func NewDplpmtudMachine(key PmtuKey, cfg PmtuConfig) *DplpmtudMachine {
	if cfg.MaxMTU < PmtuMinV6 {
		cfg.MaxMTU = PmtuMinV6
	}
	if cfg.MaxMTU > PmtuMax {
		cfg.MaxMTU = PmtuMax
	}
	base := key.AddrFamily.baseMTU()
	if base > cfg.MaxMTU {
		base = cfg.MaxMTU
	}
	return &DplpmtudMachine{key: key, cfg: cfg, state: PmtuStateBase, effectiveMTU: base}
}

func (m *DplpmtudMachine) Key() PmtuKey           { return m.key }
func (m *DplpmtudMachine) State() PmtuState       { return m.state }
func (m *DplpmtudMachine) EffectiveMTU() uint16   { return m.effectiveMTU }
func (m *DplpmtudMachine) BlackholeCount() uint64 { return m.blackholeFallback }
func (m *DplpmtudMachine) EmsgsizeCount() uint64  { return m.emsgsizeFallback }

func (m *DplpmtudMachine) resetForPath(newKey PmtuKey) {
	bh, em, seq := m.blackholeFallback, m.emsgsizeFallback, m.nonceSeq
	*m = *NewDplpmtudMachine(newKey, m.cfg)
	m.blackholeFallback, m.emsgsizeFallback, m.nonceSeq = bh, em, seq
}

func (m *DplpmtudMachine) nextNonce() uint64 {
	m.nonceSeq++
	p := binary.LittleEndian.Uint64(m.key.Peer[:])
	return p ^ rotateLeft64(m.key.NetGen, 17) ^ (m.nonceSeq * 0x9E3779B97F4A7C15)
}

func rotateLeft64(v uint64, k uint) uint64 { k &= 63; return v<<k | v>>(64-k) }

func (m *DplpmtudMachine) nextCandidateAbove(current uint16) (uint16, bool) {
	ceiling := m.cfg.MaxMTU
	if m.hasUpperBound {
		if m.upperBound == 0 {
			ceiling = 0
		} else if m.upperBound-1 < ceiling {
			ceiling = m.upperBound - 1
		}
	}
	for _, v := range PmtuLadder {
		if v > current && v <= ceiling {
			return v, true
		}
	}
	return 0, false
}

func (m *DplpmtudMachine) prevCandidateBelow(failed uint16) uint16 {
	floor := m.key.AddrFamily.minMTU()
	if floor > m.cfg.MaxMTU {
		floor = m.cfg.MaxMTU
	}
	for i := len(PmtuLadder) - 1; i >= 0; i-- {
		if v := PmtuLadder[i]; v < failed && v >= floor {
			return v
		}
	}
	return floor
}

// NextProbe 推进状态机并返回当前应发的探针。
func (m *DplpmtudMachine) NextProbe(now uint64) (PmtuProbeAction, bool) {
	if m.key.PathKind == PmtuPathWSRelay {
		m.state = PmtuStateSearchComplete
		return PmtuProbeAction{}, false
	}
	if m.hasPending && now-m.pendingSentMS >= m.cfg.ProbeTimeoutMS {
		m.OnProbeTimeout(now)
	}
	switch m.state {
	case PmtuStateBase:
		target := m.effectiveMTU
		if t, ok := m.nextCandidateAbove(m.effectiveMTU); ok {
			target = t
		}
		m.state = PmtuStateSearching
		m.probeCount = 1
		nonce := m.nextNonce()
		m.hasPending = true
		m.pendingMTU, m.pendingNonce, m.pendingSentMS = target, nonce, now
		return PmtuProbeAction{Nonce: nonce, ProbeMTU: target}, true
	case PmtuStateSearching:
		target := m.pendingMTU
		if target == 0 {
			t, ok := m.nextCandidateAbove(m.effectiveMTU)
			if !ok {
				return PmtuProbeAction{}, false
			}
			target = t
		}
		if m.probeCount >= m.cfg.MaxProbes {
			m.OnProbeTimeout(now)
			return PmtuProbeAction{}, false
		}
		m.probeCount++
		nonce := m.nextNonce()
		m.hasPending = true
		m.pendingMTU, m.pendingNonce, m.pendingSentMS = target, nonce, now
		return PmtuProbeAction{Nonce: nonce, ProbeMTU: target}, true
	case PmtuStateSearchComplete:
		if m.effectiveMTU >= m.cfg.MaxMTU || now < m.nextActionMS {
			return PmtuProbeAction{}, false
		}
		m.hasUpperBound = false
		m.state = PmtuStateBase
		return m.NextProbe(now)
	case PmtuStateError:
		if now < m.nextActionMS {
			return PmtuProbeAction{}, false
		}
		m.hasUpperBound = false
		m.state = PmtuStateBase
		return m.NextProbe(now)
	}
	return PmtuProbeAction{}, false
}

// OnProbeAck 处理通过 MAC 校验的应答；严格校验 nonce 与 mtu。
func (m *DplpmtudMachine) OnProbeAck(nonce uint64, probeMTU uint16, now uint64) bool {
	if !m.hasPending || m.pendingNonce != nonce || m.pendingMTU != probeMTU {
		return false
	}
	m.hasPending = false
	m.pendingNonce, m.pendingMTU, m.pendingSentMS = 0, 0, 0
	m.probeCount = 0
	accepted := probeMTU
	if accepted < m.key.AddrFamily.minMTU() {
		accepted = m.key.AddrFamily.minMTU()
	}
	if accepted > m.cfg.MaxMTU {
		accepted = m.cfg.MaxMTU
	}
	if accepted > m.effectiveMTU {
		m.effectiveMTU = accepted
	}
	if _, ok := m.nextCandidateAbove(m.effectiveMTU); ok {
		m.state = PmtuStateSearching
		m.nextActionMS = now
	} else {
		m.state = PmtuStateSearchComplete
		m.nextActionMS = now + m.cfg.ReconfirmIntervalMS
	}
	return true
}

// OnProbeTimeout 处理在途探针超时（max_probes 防抖 + 黑洞回退）。
func (m *DplpmtudMachine) OnProbeTimeout(now uint64) bool {
	if !m.hasPending {
		return false
	}
	failed := m.pendingMTU
	m.pendingSentMS = 0
	m.pendingNonce = 0
	m.hasPending = false
	if m.probeCount < m.cfg.MaxProbes {
		return false
	}
	m.pendingMTU = 0
	m.probeCount = 0
	if failed > m.effectiveMTU {
		m.upperBound, m.hasUpperBound = failed, true
		m.state = PmtuStateSearchComplete
		m.nextActionMS = now + m.cfg.ReconfirmIntervalMS
	} else {
		m.effectiveMTU = m.prevCandidateBelow(failed)
		m.upperBound, m.hasUpperBound = failed, true
		m.state = PmtuStateError
		m.nextActionMS = now + m.cfg.ErrorCooldownMS
		m.blackholeFallback++
	}
	return true
}

// OnEmsgsize 处理内核 EMSGSIZE：回退并记录上界。
// 严格 1280B 禁分片 IPv4 underlay：若升探值（如 1320）触发 EMSGSIZE 且尚未验证
// 当前 effective_mtu（如 1280）本身能否通过，不得直接锁定 SearchComplete，
// 而是立刻向下探测 effective_mtu；若它同样失败则继续阶梯回退至 MIN_PMTU_V4 (1200)。
func (m *DplpmtudMachine) OnEmsgsize(failed uint16, now uint64) {
	m.hasPending = false
	m.pendingNonce, m.pendingMTU, m.pendingSentMS = 0, 0, 0
	m.probeCount = 0
	m.emsgsizeFallback++
	fallback := m.prevCandidateBelow(failed)
	if !m.hasUpperBound || failed < m.upperBound {
		m.upperBound, m.hasUpperBound = failed, true
	}
	minMTU := m.key.AddrFamily.minMTU()
	if failed > m.effectiveMTU && fallback == m.effectiveMTU && m.effectiveMTU > minMTU {
		m.state = PmtuStateSearching
		m.pendingMTU = m.effectiveMTU
		m.nextActionMS = now
		return
	}
	if fallback < m.effectiveMTU {
		m.effectiveMTU = fallback
		// 尚未真正探测过 fallback（包括刚好落到 min_mtu 时）：先验证 fallback 可达性，
		// 只有 min_mtu 本身也失败（failed_mtu <= min_mtu）才进入 Error 冷却。
		if failed > minMTU {
			m.state = PmtuStateSearching
			m.pendingMTU = fallback
			m.nextActionMS = now
			return
		}
	}
	if m.effectiveMTU <= minMTU && failed <= minMTU {
		m.state = PmtuStateError
	} else {
		m.state = PmtuStateSearchComplete
	}
	m.nextActionMS = now + m.cfg.ErrorCooldownMS
}

func (m *DplpmtudMachine) Snapshot() PmtuPeerSnapshot {
	s := PmtuPeerSnapshot{
		Peer: m.key.Peer.Hex(), PathKind: m.key.PathKind.String(), AddrFamily: m.key.AddrFamily.String(),
		NetGen: m.key.NetGen, State: string(m.state), EffectiveMTU: m.effectiveMTU,
		BlackholeFallbacks: m.blackholeFallback, EmsgsizeFallbacks: m.emsgsizeFallback,
	}
	if m.hasUpperBound {
		v := m.upperBound
		s.UpperBound = &v
	}
	return s
}

type PmtuPeerSnapshot struct {
	Peer               string  `json:"peer"`
	PathKind           string  `json:"pathKind"`
	AddrFamily         string  `json:"addrFamily"`
	NetGen             uint64  `json:"netGen"`
	State              string  `json:"state"`
	EffectiveMTU       uint16  `json:"effectiveMtu"`
	UpperBound         *uint16 `json:"upperBound,omitempty"`
	BlackholeFallbacks uint64  `json:"blackholeFallbacks"`
	EmsgsizeFallbacks  uint64  `json:"emsgsizeFallbacks"`
}

// PmtuTable 是全节点共享的每对端 PMTU 管理表。
type PmtuTable struct {
	cfg       PmtuConfig
	probeKey  [32]byte
	mu        sync.Mutex
	machines  map[NodeID]*DplpmtudMachine
	effective atomic.Value // map[NodeID]uint16
	ptbCount  atomic.Uint64
	mssCount  atomic.Uint64
}

func NewPmtuTable(cfg PmtuConfig, probeKey [32]byte) *PmtuTable {
	t := &PmtuTable{cfg: cfg, probeKey: probeKey, machines: make(map[NodeID]*DplpmtudMachine)}
	t.effective.Store(map[NodeID]uint16{})
	return t
}

func (t *PmtuTable) ProbeKey() [32]byte { return t.probeKey }
func (t *PmtuTable) Config() PmtuConfig { return t.cfg }

// EffectiveMTU 无锁读取某对端当前有效内层 MTU（未追踪回退 max_mtu）。
func (t *PmtuTable) EffectiveMTU(peer NodeID) uint16 {
	if t == nil {
		return PmtuMax
	}
	if m, ok := t.effective.Load().(map[NodeID]uint16); ok {
		if v, ok := m[peer]; ok {
			return v
		}
	}
	return t.cfg.MaxMTU
}

func (t *PmtuTable) publishLocked() {
	snap := make(map[NodeID]uint16, len(t.machines))
	for id, m := range t.machines {
		snap[id] = m.effectiveMTU
	}
	t.effective.Store(snap)
}

// EnsurePath 确保对端条目匹配 (path_kind, family, net_gen)；变化时复位。
func (t *PmtuTable) EnsurePath(key PmtuKey) {
	t.mu.Lock()
	defer t.mu.Unlock()
	m, ok := t.machines[key.Peer]
	if !ok {
		t.machines[key.Peer] = NewDplpmtudMachine(key, t.cfg)
		t.publishLocked()
		return
	}
	if m.Key() != key {
		m.resetForPath(key)
		t.publishLocked()
	}
}

func (t *PmtuTable) RemovePeer(peer NodeID) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.machines[peer]; ok {
		delete(t.machines, peer)
		t.publishLocked()
	}
}

func (t *PmtuTable) NextProbe(peer NodeID, now uint64) (PmtuProbeAction, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.machines[peer]
	if m == nil {
		return PmtuProbeAction{}, false
	}
	before := m.effectiveMTU
	act, ok := m.NextProbe(now)
	if m.effectiveMTU != before {
		t.publishLocked()
	}
	return act, ok
}

func (t *PmtuTable) OnProbeAck(peer NodeID, nonce uint64, probeMTU uint16, now uint64) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	m := t.machines[peer]
	if m == nil {
		return false
	}
	before := m.effectiveMTU
	ok := m.OnProbeAck(nonce, probeMTU, now)
	if ok && m.effectiveMTU != before {
		t.publishLocked()
	}
	return ok
}

func (t *PmtuTable) OnEmsgsize(peer NodeID, failed uint16, now uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if m := t.machines[peer]; m != nil {
		m.OnEmsgsize(failed, now)
		t.publishLocked()
	}
}

func (t *PmtuTable) CheckTimeouts(now uint64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	changed := false
	for _, m := range t.machines {
		before := m.effectiveMTU
		if m.hasPending && now-m.pendingSentMS >= t.cfg.ProbeTimeoutMS {
			m.OnProbeTimeout(now)
			if m.effectiveMTU != before {
				changed = true
			}
		}
	}
	if changed {
		t.publishLocked()
	}
}

func (t *PmtuTable) RecordPTBInjected()  { t.ptbCount.Add(1) }
func (t *PmtuTable) PTBInjected() uint64 { return t.ptbCount.Load() }
func (t *PmtuTable) RecordMSSClamped()   { t.mssCount.Add(1) }
func (t *PmtuTable) MSSClamped() uint64  { return t.mssCount.Load() }

func (t *PmtuTable) Snapshots() []PmtuPeerSnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]PmtuPeerSnapshot, 0, len(t.machines))
	for _, m := range t.machines {
		out = append(out, m.Snapshot())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Peer < out[j].Peer })
	return out
}

// ---- 线速编解码 ----

type PmtuProbeMsg struct {
	Kind     byte
	ProbeMTU uint16
	Nonce    uint64
	MAC      [16]byte
}

func hmacSHA256(key, data []byte) [32]byte {
	h := hmac.New(sha256.New, key)
	_, _ = h.Write(data)
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// DerivePmtuProbeKey 由 (network_id, psk) 派生 PMTU 认证密钥。
func DerivePmtuProbeKey(networkID, psk [32]byte) [32]byte {
	msg := make([]byte, 0, 49)
	msg = append(msg, []byte("mobihop-pmtu-key1")...)
	msg = append(msg, networkID[:]...)
	return hmacSHA256(psk[:], msg)
}

func computePmtuMAC(key [32]byte, kind byte, probeMTU uint16, nonce uint64, src, dst NodeID) [16]byte {
	input := make([]byte, 0, 42)
	input = append(input, []byte("mobihop-pmtu-v1")...)
	input = append(input, kind)
	var b2 [2]byte
	binary.BigEndian.PutUint16(b2[:], probeMTU)
	input = append(input, b2[:]...)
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

func IsPmtuProbePayload(p []byte) bool {
	return len(p) >= PmtuHeaderLen && string(p[:4]) == PmtuMagic
}

func DecodePmtuProbe(payload []byte) (*PmtuProbeMsg, bool) {
	if !IsPmtuProbePayload(payload) {
		return nil, false
	}
	kind := payload[4]
	if kind != PmtuKindRequest && kind != PmtuKindReply {
		return nil, false
	}
	mtu := binary.BigEndian.Uint16(payload[5:7])
	if mtu < PmtuMinV6 || mtu > PmtuMax {
		return nil, false
	}
	msg := &PmtuProbeMsg{Kind: kind, ProbeMTU: mtu, Nonce: binary.BigEndian.Uint64(payload[7:15])}
	copy(msg.MAC[:], payload[15:31])
	return msg, true
}

func VerifyPmtuProbe(key [32]byte, src, dst NodeID, msg *PmtuProbeMsg) bool {
	exp := computePmtuMAC(key, msg.Kind, msg.ProbeMTU, msg.Nonce, src, dst)
	return subtle.ConstantTimeCompare(exp[:], msg.MAC[:]) == 1
}

// EncodePmtuProbeRequest 构造满长度请求帧（载荷长度 = probe_mtu + 16）。
func EncodePmtuProbeRequest(key [32]byte, src, dst NodeID, probeMTU uint16, nonce uint64) ([]byte, bool) {
	if probeMTU < PmtuMinV6 || probeMTU > PmtuMax {
		return nil, false
	}
	payloadLen := int(probeMTU) + TagLen
	if payloadLen > MaxPayload {
		return nil, false
	}
	mac := computePmtuMAC(key, PmtuKindRequest, probeMTU, nonce, src, dst)
	payload := make([]byte, payloadLen)
	copy(payload[:4], PmtuMagic)
	payload[4] = PmtuKindRequest
	binary.BigEndian.PutUint16(payload[5:7], probeMTU)
	binary.BigEndian.PutUint64(payload[7:15], nonce)
	copy(payload[15:31], mac[:])
	frame, err := (&Frame{Version: WireVersionDefault, Type: MsgUdpProbe, TTL: DefaultTTL,
		Payload: payload, Src: src, Dst: dst, Counter: nonce}).Encode()
	if err != nil {
		return nil, false
	}
	return frame, true
}

// EncodePmtuProbeReply 构造轻量 31B 应答帧。
func EncodePmtuProbeReply(key [32]byte, src, dst NodeID, probeMTU uint16, nonce uint64) ([]byte, bool) {
	if probeMTU < PmtuMinV6 || probeMTU > PmtuMax {
		return nil, false
	}
	mac := computePmtuMAC(key, PmtuKindReply, probeMTU, nonce, src, dst)
	payload := make([]byte, PmtuHeaderLen)
	copy(payload[:4], PmtuMagic)
	payload[4] = PmtuKindReply
	binary.BigEndian.PutUint16(payload[5:7], probeMTU)
	binary.BigEndian.PutUint64(payload[7:15], nonce)
	copy(payload[15:31], mac[:])
	frame, err := (&Frame{Version: WireVersionDefault, Type: MsgUdpProbe, TTL: DefaultTTL,
		Payload: payload, Src: src, Dst: dst, Counter: nonce}).Encode()
	if err != nil {
		return nil, false
	}
	return frame, true
}

// String 便于日志。
func (s PmtuPeerSnapshot) String() string {
	return fmt.Sprintf("%s:%s/%s/%s=%d", s.Peer, s.PathKind, s.AddrFamily, s.State, s.EffectiveMTU)
}
