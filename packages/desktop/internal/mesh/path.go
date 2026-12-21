package mesh

import (
	"fmt"
	"sort"
	"strings"
	"time"
)

// Path Manager 选路（契约 §5，对齐 MobiHop crates/mobihop-node/src/path.rs）。
//
// 评分公式（H3-2 质量加权，见 PathCandidate.Score）：
// score = 1.0*rtt_min + 1.5*(rtt-rtt_min) + 2.0*jitter + loss*500 + 15/跳
// 切换纪律：先探测后切换 + 滞回 10ms + 冷却 1s + 失效回滚上一路径。
//
// ## ⚠️ 路由覆盖（H0-2b）的纪律
//
// MobiHop 的 `PathManager.active_paths_map()` 只供**展示**，禁止喂给
// `Router::set_path_overrides`；路由覆盖只应包含「**经中继**的激活路径」。
// 早期把直连也写成 `dst → dst` 的恒等覆盖，会把 Dijkstra 的选路强行按回直连，
// 于是真实丢包写进 LSDB 也绕不开（H0-2 的收益归零）。
//
// CFPilot Go 子集目前没有 Router 覆盖接口（只有 PathManager 自身决策），
// 因此不存在这个 bug；**将来若加覆盖入口，必须只下发经中继的档位**。

// PathID 是一条路径的标识：直连对端 或 经中继（契约 §5.1，path.rs:36-60）。
type PathID struct {
	Direct bool   // true = 直连对端；false = 经中继
	Peer   NodeID // 直连时的对端 / 中继时的中继节点
}

func (p PathID) RelayPenaltyMS() float64 {
	if p.Direct {
		return 0
	}
	return RelayPenaltyMS
}

func (p PathID) String() string {
	if p.Direct {
		return fmt.Sprintf("direct:%x", p.Peer[:4])
	}
	return fmt.Sprintf("relay:%x", p.Peer[:4])
}

// PathTier 是 Phase 3 四级级联承载层级。
type PathTier uint8

const (
	PathTierDirectV6 PathTier = iota
	PathTierDirectV4
	PathTierPeerRelay
	PathTierDedicatedRelay
	PathTierWsEdge
)

func (t PathTier) String() string {
	switch t {
	case PathTierDirectV6:
		return "direct_v6"
	case PathTierDirectV4:
		return "direct_v4"
	case PathTierPeerRelay:
		return "peer_relay"
	case PathTierDedicatedRelay:
		return "dedicated_relay"
	default:
		return "ws_edge"
	}
}

// PathPreference 是多目标选路偏好。
type PathPreference uint8

const (
	PathPreferenceBalanced PathPreference = iota
	PathPreferenceLowLatency
	PathPreferenceHighThroughput
)

// ParsePathPreference 解析配置字符串（未知/空 = balanced）。
func ParsePathPreference(raw string) PathPreference {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "low_latency", "low-latency", "latency":
		return PathPreferenceLowLatency
	case "high_throughput", "high-throughput", "throughput":
		return PathPreferenceHighThroughput
	default:
		return PathPreferenceBalanced
	}
}

// PathQos 是统一链路 QoS 快照（Phase 3）。
type PathQos struct {
	RTTMinMS   uint32  `json:"rttMinMs"`
	RTTEwmaMS  float64 `json:"rttEwmaMs"`
	RTTP95MS   uint32  `json:"rttP95Ms"`
	JitterMS   float64 `json:"jitterMs"`
	LossRate   float64 `json:"lossRate"`
	GoodputBps uint64  `json:"goodputBps"`
	Samples    uint32  `json:"samples"`
	AgeMS      uint64  `json:"ageMs"`
}

// PathCandidate 是候选路径的测量与状态（path.rs:63-95 + H3-2 质量样本 + Phase 3 QoS）。
type PathCandidate struct {
	Path        PathID
	RTTMS       uint32
	LossRate    float64
	Validated   bool // 先探测后切换的凭据
	Failed      bool // 链路丢失 / 中继宕机
	LastProbeMS uint64

	// H3-2：质量样本（nil = 无样本，退化为旧公式）。
	RTTMinMS *uint32
	JitterMS *uint32

	// Phase 3：统一 QoS 快照（Samples=0 时退回传统口径）。
	Qos                *PathQos
	Tier               PathTier
	RelayLoadPenaltyMS float64
	ConfirmCount       uint32
}

// Score 返回边权（对齐 route.rs:43 edge_cost_quality）。
//
//	edge_cost = W_RTT_MIN*rtt_min + W_RTT_VAR*max(0, rtt - rtt_min)
//	          + W_JITTER*jitter + loss*500 + relay_penalty(每跳 15ms)
//
// 缺样本时 rtt_min = rtt、variance = 0、jitter = 0 ⇒ 退化为
// `rtt + loss*500 + 15`，与 H3 之前完全等价（避免改公式反而让旧边变贵）。
// `rtt_min` 再做一次 min(rtt) 夹紧：样本回退时声明值可能大于当前 RTT，
// 不夹会让 variance 变负、把丢包边算得比直连还便宜。
func (c *PathCandidate) Score() float64 {
	return c.ScoreWithPreference(PathPreferenceBalanced)
}

// ScoreWithPreference 按 Phase 3 策略权重计算多目标代价；Balanced 且无 QoS
// 快照时与旧 H3 质量加权公式完全一致。
func (c *PathCandidate) ScoreWithPreference(pref PathPreference) float64 {
	loss := c.LossRate
	var baseLatency float64
	if c.Qos != nil && c.Qos.Samples > 0 {
		q := c.Qos
		loss = q.LossRate
		delta := q.RTTEwmaMS - float64(q.RTTMinMS)
		if delta < 0 {
			delta = 0
		}
		p95Tail := float64(q.RTTP95MS) - q.RTTEwmaMS
		if p95Tail < 0 {
			p95Tail = 0
		}
		switch pref {
		case PathPreferenceLowLatency:
			baseLatency = float64(q.RTTMinMS) + 2.0*delta + 3.0*q.JitterMS + 0.5*p95Tail
		case PathPreferenceHighThroughput:
			baseLatency = q.RTTEwmaMS + q.JitterMS
		default:
			baseLatency = float64(q.RTTMinMS) + 1.5*delta + 2.0*q.JitterMS + 0.25*p95Tail
		}
	} else {
		// 传统 H3 延迟项（含 jitter/variance）。
		rtt := float64(c.RTTMS)
		rttMin := rtt
		if c.RTTMinMS != nil {
			rttMin = float64(*c.RTTMinMS)
			if rttMin > rtt {
				rttMin = rtt
			}
		}
		variance := rtt - rttMin
		if variance < 0 {
			variance = 0
		}
		jitter := 0.0
		if c.JitterMS != nil {
			jitter = float64(*c.JitterMS)
		}
		baseLatency = WRttMin*rttMin + WRttVar*variance + WJitter*jitter
	}
	lossWeight := LossWeight
	switch pref {
	case PathPreferenceLowLatency:
		lossWeight = LossWeight * 0.8
	case PathPreferenceHighThroughput:
		lossWeight = LossWeight * 1.4
	}
	bonus := 0.0
	if pref == PathPreferenceHighThroughput && c.Qos != nil {
		bonus = float64(c.Qos.GoodputBps) / 1_000_000.0
		if bonus > 25 {
			bonus = 25
		}
	}
	v := baseLatency + loss*lossWeight + c.Path.RelayPenaltyMS() + c.RelayLoadPenaltyMS - bonus
	if v < 0 {
		v = 0
	}
	return v
}

func (c *PathCandidate) effectiveRTT() float64 {
	if c.Qos != nil && c.Qos.Samples > 0 {
		return c.Qos.RTTEwmaMS + c.Qos.JitterMS
	}
	return float64(c.RTTMS)
}

func (c *PathCandidate) effectiveLoss() float64 {
	if c.Qos != nil {
		return c.Qos.LossRate
	}
	return c.LossRate
}

// ParetoFront 剔除在延迟/丢包/中继负载/吞吐四维均劣于另一候选的路径
// （吞吐越高越好，因此 goodput 更高不会被低延迟候选支配）。
func ParetoFront(candidates []*PathCandidate) []*PathCandidate {
	out := make([]*PathCandidate, 0, len(candidates))
	for _, cand := range candidates {
		dominated := false
		cGoodput := goodputOf(cand)
		for _, other := range candidates {
			if other.Path == cand.Path {
				continue
			}
			or, cr := other.effectiveRTT(), cand.effectiveRTT()
			ol, cl := other.effectiveLoss(), cand.effectiveLoss()
			oLoad, cLoad := other.RelayLoadPenaltyMS, cand.RelayLoadPenaltyMS
			oGoodput := goodputOf(other)
			noWorse := or <= cr && ol <= cl && oLoad <= cLoad && oGoodput >= cGoodput
			strict := or < cr || ol < cl || oLoad < cLoad || oGoodput > cGoodput
			if noWorse && strict {
				dominated = true
				break
			}
		}
		if !dominated {
			out = append(out, cand)
		}
	}
	return out
}

func goodputOf(c *PathCandidate) uint64 {
	if c != nil && c.Qos != nil && c.Qos.Samples > 0 {
		return c.Qos.GoodputBps
	}
	return 0
}

// SelectFourTierCascade 按 DirectV6/V4 → PeerRelay → DedicatedRelay → WsEdge 选首个可用。
func SelectFourTierCascade(candidates []*PathCandidate) *PathCandidate {
	var best *PathCandidate
	var bestScore float64
	for _, c := range candidates {
		if !c.usable() {
			continue
		}
		sc := c.Score()
		if best == nil || c.Tier < best.Tier || (c.Tier == best.Tier && sc < bestScore) {
			best, bestScore = c, sc
		}
	}
	return best
}

func (c *PathCandidate) usable() bool { return c.Validated && !c.Failed }

// SwitchRecord 是切换日志（path.rs:102-109）。
type SwitchRecord struct {
	AtMS   uint64
	Dst    NodeID
	From   *PathID
	To     PathID
	Reason string
}

// PathConfig 是选路参数（path.rs:112-130 + Phase 3）。
type PathConfig struct {
	HysteresisMS     float64
	SwitchCooldownMS uint64
	ProbeTimeoutMS   uint64
	Preference       PathPreference
	MinDwellMS       uint64
	ConfirmSamples   uint32
}

func DefaultPathConfig() PathConfig {
	return PathConfig{
		HysteresisMS:     HysteresisMS,
		SwitchCooldownMS: SwitchCooldownMS,
		ProbeTimeoutMS:   ProbeTimeoutMS,
		Preference:       PathPreferenceBalanced,
	}
}

// AntiFlappingPathConfig 是 Phase 3 生产防抖推荐配置（最小驻留 3s + 连续 2 样本确认）。
func AntiFlappingPathConfig(pref PathPreference) PathConfig {
	cfg := DefaultPathConfig()
	cfg.Preference = pref
	cfg.MinDwellMS = 3000
	cfg.ConfirmSamples = 2
	return cfg
}

// PathManager 管理到各对端的候选路径与当前激活路径。
type PathManager struct {
	Cfg          PathConfig
	NowMS        uint64
	Candidates   map[NodeID][]PathCandidate // dst -> 候选路径列表
	Active       map[NodeID]PathID          // dst -> 当前激活路径
	Previous     map[NodeID]PathID          // dst -> 上一路径（回滚用）
	LastSwitchMS map[NodeID]uint64          // dst -> 上次切换时刻
	SwitchLog    []SwitchRecord
}

func NewPathManager(cfg PathConfig) *PathManager {
	return &PathManager{
		Cfg:          cfg,
		Candidates:   make(map[NodeID][]PathCandidate),
		Active:       make(map[NodeID]PathID),
		Previous:     make(map[NodeID]PathID),
		LastSwitchMS: make(map[NodeID]uint64),
	}
}

func nowMS() uint64 { return uint64(time.Now().UnixMilli()) }

// SetCandidates 设置到某对端的候选路径（带当前时间戳作为 last_probe）。
func (m *PathManager) SetCandidates(dst NodeID, paths []PathID) {
	cands := make([]PathCandidate, 0, len(paths))
	for _, p := range paths {
		tier := PathTierDirectV4
		if !p.Direct {
			tier = PathTierDedicatedRelay
		}
		cands = append(cands, PathCandidate{Path: p, Tier: tier, LastProbeMS: m.NowMS})
	}
	m.Candidates[dst] = cands
}

// ApplyMeasurement 更新某条路径的实测 RTT/丢包并标记 validated（契约 §5.4）。
func (m *PathManager) ApplyMeasurement(dst, via NodeID, rttMS uint32, lossRate float64) bool {
	cands := m.Candidates[dst]
	for i := range cands {
		if cands[i].Path.Peer == via {
			cands[i].RTTMS = rttMS
			cands[i].LossRate = lossRate
			cands[i].Validated = true
			cands[i].Failed = false
			cands[i].LastProbeMS = m.NowMS
			m.Candidates[dst] = cands
			return true
		}
	}
	return false
}

// ApplyQuality 更新某条路径的质量样本（H3-2）：
// rtt_min 取窗口最小、jitter 取 RFC 3550 平滑值（由调用方维护窗口/EWMA）。
func (m *PathManager) ApplyQuality(dst, via NodeID, rttMinMS, jitterMS uint32) bool {
	cands := m.Candidates[dst]
	for i := range cands {
		if cands[i].Path.Peer == via {
			minV := rttMinMS
			jitV := jitterMS
			cands[i].RTTMinMS = &minV
			cands[i].JitterMS = &jitV
			m.Candidates[dst] = cands
			return true
		}
	}
	return false
}

// ApplyQoS 写入统一 PathQos 快照并同步兼容字段（Phase 3）。
func (m *PathManager) ApplyQoS(dst, via NodeID, qos PathQos) bool {
	cands := m.Candidates[dst]
	for i := range cands {
		if cands[i].Path.Peer == via {
			q := qos
			cands[i].Qos = &q
			if qos.RTTEwmaMS > 0 {
				cands[i].RTTMS = uint32(qos.RTTEwmaMS + 0.5)
			}
			cands[i].LossRate = qos.LossRate
			cands[i].Validated = true
			cands[i].Failed = false
			cands[i].LastProbeMS = m.NowMS
			m.Candidates[dst] = cands
			return true
		}
	}
	return false
}

// SetCandidateTier 设置候选路径层级。
func (m *PathManager) SetCandidateTier(dst, via NodeID, tier PathTier) {
	cands := m.Candidates[dst]
	for i := range cands {
		if cands[i].Path.Peer == via {
			cands[i].Tier = tier
		}
	}
	m.Candidates[dst] = cands
}

// UpdateRelayCapacity 把中继利用率/限速拒绝增量接入 Relay 路径评分并重评受影响对端。
func (m *PathManager) UpdateRelayCapacity(relay NodeID, rejectedDelta uint64, utilization float64) []SwitchRecord {
	if utilization < 0 {
		utilization = 0
	}
	if utilization > 1 {
		utilization = 1
	}
	penalty := utilization*60.0 + 120.0*float64(min(rejectedDelta, 1))
	if rejectedDelta >= 100 {
		penalty += 200.0
	}
	var affected []NodeID
	for dst, list := range m.Candidates {
		changed := false
		for i := range list {
			if !list[i].Path.Direct && list[i].Path.Peer == relay {
				if list[i].RelayLoadPenaltyMS != penalty {
					list[i].RelayLoadPenaltyMS = penalty
					changed = true
				}
			}
		}
		if changed {
			affected = append(affected, dst)
		}
	}
	var out []SwitchRecord
	for _, dst := range affected {
		if r := m.Reevaluate(dst); r != nil {
			out = append(out, *r)
		}
	}
	return out
}

// DecisionSummary 返回对端路径决策诊断摘要。
type PathDecisionSummary struct {
	Dst            NodeID   `json:"dst"`
	Active         *PathID  `json:"active,omitempty"`
	Tier           *string  `json:"tier,omitempty"`
	Score          *float64 `json:"score,omitempty"`
	CandidateCount int      `json:"candidateCount"`
	ParetoCount    int      `json:"paretoCount"`
	LastReason     string   `json:"lastReason,omitempty"`
}

func (m *PathManager) DecisionSummary(dst NodeID) *PathDecisionSummary {
	list, ok := m.Candidates[dst]
	if !ok {
		return nil
	}
	ptrs := make([]*PathCandidate, 0, len(list))
	for i := range list {
		if list[i].usable() {
			ptrs = append(ptrs, &list[i])
		}
	}
	front := ParetoFront(ptrs)
	sum := &PathDecisionSummary{Dst: dst, CandidateCount: len(list), ParetoCount: len(front)}
	if active, exists := m.Active[dst]; exists {
		a := active
		sum.Active = &a
		for i := range list {
			if list[i].Path == active {
				t := list[i].Tier.String()
				sc := list[i].ScoreWithPreference(m.Cfg.Preference)
				sum.Tier, sum.Score = &t, &sc
				break
			}
		}
	}
	for i := len(m.SwitchLog) - 1; i >= 0; i-- {
		if m.SwitchLog[i].Dst == dst {
			sum.LastReason = m.SwitchLog[i].Reason
			break
		}
	}
	return sum
}

// bestUsable 返回可用候选经 Pareto 过滤后按策略偏好评分最低的一条。
func (m *PathManager) bestUsable(dst NodeID) (PathCandidate, bool) {
	list := m.Candidates[dst]
	ptrs := make([]*PathCandidate, 0, len(list))
	for i := range list {
		if list[i].usable() {
			ptrs = append(ptrs, &list[i])
		}
	}
	if len(ptrs) == 0 {
		return PathCandidate{}, false
	}
	// 不在选路前用粗粒度 Pareto 硬裁剪：综合代价还包含 p95 尾部/最小 RTT/策略权重，
	// 简单三维支配可能误删综合评分更优的路径（ParetoFront 保留作诊断）。
	pool := ptrs
	best := pool[0]
	bestScore := best.ScoreWithPreference(m.Cfg.Preference)
	for _, c := range pool[1:] {
		sc := c.ScoreWithPreference(m.Cfg.Preference)
		if sc < bestScore || (sc == bestScore && c.Tier < best.Tier) {
			best, bestScore = c, sc
		}
	}
	return *best, true
}

func (m *PathManager) activeScore(dst NodeID) (float64, bool) {
	cur, ok := m.Active[dst]
	if !ok {
		return 0, false
	}
	for _, c := range m.Candidates[dst] {
		if c.Path == cur && c.usable() {
			return c.ScoreWithPreference(m.Cfg.Preference), true
		}
	}
	return 0, false
}

func (m *PathManager) recordSwitch(dst NodeID, to PathID, reason string) SwitchRecord {
	var fromPtr *PathID
	if from, exists := m.Active[dst]; exists {
		fromCopy := from
		fromPtr = &fromCopy
		if from != to {
			m.Previous[dst] = from
		}
	}
	m.Active[dst] = to
	m.LastSwitchMS[dst] = m.NowMS
	r := SwitchRecord{AtMS: m.NowMS, Dst: dst, From: fromPtr, To: to, Reason: reason}
	m.SwitchLog = append(m.SwitchLog, r)
	return r
}

// Reevaluate 重新评估选路，返回切换记录（无切换返回 nil）。
// 严格对齐 path.rs:435-476：
//  1. 无可用候选 → nil
//  2. 无当前激活 → 初始选路
//  3. 当前路径失效 → 优先回滚上一路径，其次选最优
//  4. 滞回：新路径必须优出 hysteresis_ms
//  5. 冷却：切换后 cooldown 内不再切
func (m *PathManager) Reevaluate(dst NodeID) *SwitchRecord {
	best, ok := m.bestUsable(dst)
	if !ok {
		return nil
	}
	cur, hasCur := m.Active[dst]
	if !hasCur {
		r := m.recordSwitch(dst, best.Path, "初始选路")
		return &r
	}

	// 当前激活路径是否失效
	curFailed := true
	for _, c := range m.Candidates[dst] {
		if c.Path == cur {
			curFailed = !c.usable()
			break
		}
	}
	if curFailed {
		rollback, hasRollback := m.Previous[dst]
		if hasRollback {
			// 确认回滚目标仍可用
			usable := false
			for _, c := range m.Candidates[dst] {
				if c.Path == rollback && c.usable() {
					usable = true
					break
				}
			}
			if !usable {
				hasRollback = false
			}
		}
		target := best.Path
		reason := "当前路径失效：切换到最优路径"
		if hasRollback {
			target = rollback
			reason = "当前路径失效：回滚到上一路径"
		}
		r := m.recordSwitch(dst, target, reason)
		return &r
	}

	// 滞回（按策略偏好评分）
	curScore, ok := m.activeScore(dst)
	if !ok {
		return nil
	}
	if best.Path == cur || best.ScoreWithPreference(m.Cfg.Preference)+m.Cfg.HysteresisMS >= curScore {
		for i := range m.Candidates[dst] {
			m.Candidates[dst][i].ConfirmCount = 0
		}
		return nil
	}
	// 冷却 / 最小驻留（故障 failover 在上方已绕过）
	last := m.LastSwitchMS[dst]
	minWait := m.Cfg.SwitchCooldownMS
	if m.Cfg.MinDwellMS > minWait {
		minWait = m.Cfg.MinDwellMS
	}
	if m.NowMS >= last && m.NowMS-last < minWait {
		return nil
	}
	// 连续样本确认防抖
	required := m.Cfg.ConfirmSamples
	if required < 1 {
		required = 1
	}
	confirmed := false
	list := m.Candidates[dst]
	for i := range list {
		if list[i].Path == best.Path {
			list[i].ConfirmCount++
			if list[i].ConfirmCount >= required {
				confirmed = true
				list[i].ConfirmCount = 0
			}
		} else {
			list[i].ConfirmCount = 0
		}
	}
	m.Candidates[dst] = list
	if !confirmed {
		return nil
	}
	reason := "探测到更优路径"
	for _, c := range list {
		if c.Path == cur && c.RelayLoadPenaltyMS >= 100 && best.RelayLoadPenaltyMS < 1 {
			reason = "中继限速拥塞：切往更优路径"
		}
	}
	r := m.recordSwitch(dst, best.Path, reason)
	return &r
}

// OnLinkLoss 标记链路失效并立即重新评估（path.rs:478+）。
func (m *PathManager) OnLinkLoss(dst, via NodeID) *SwitchRecord {
	cands := m.Candidates[dst]
	for i := range cands {
		if cands[i].Path.Peer == via {
			cands[i].Failed = true
			cands[i].Validated = false
		}
	}
	m.Candidates[dst] = cands
	return m.Reevaluate(dst)
}

// ActivePath 返回当前激活路径。
func (m *PathManager) ActivePath(dst NodeID) (PathID, bool) {
	p, ok := m.Active[dst]
	return p, ok
}

// SortByScore 按评分排序候选（仅供诊断/测试）。
func SortByScore(cands []PathCandidate) []PathCandidate {
	out := append([]PathCandidate(nil), cands...)
	sort.SliceStable(out, func(i, j int) bool { return out[i].Score() < out[j].Score() })
	return out
}
