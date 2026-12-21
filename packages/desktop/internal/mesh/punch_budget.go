package mesh

import "sync"

// Phase 2：打洞探测两级令牌桶预算（对齐 MobiHop punch_runtime.rs 默认 600pps 全局 / 200pps 单对端；
// 移动省电 120 / 40）。令牌桶不会阻塞发送方，拒绝时返回 false 由调用方跳过本包。

const (
	PunchBudgetGlobalPPS = 600
	PunchBudgetPeerPPS   = 200
	PunchBudgetEcoGlobal = 120
	PunchBudgetEcoPeer   = 40
)

type punchBucket struct {
	tokens   float64
	lastMS   uint64
	rate     float64
	capacity float64
}

func (b *punchBucket) refill(now uint64, rate, capacity float64) {
	b.rate, b.capacity = rate, capacity
	if b.lastMS == 0 {
		b.lastMS = now
		if b.tokens == 0 {
			b.tokens = capacity
		}
		return
	}
	if now > b.lastMS {
		b.tokens += float64(now-b.lastMS) / 1000.0 * rate
		if b.tokens > capacity {
			b.tokens = capacity
		}
		b.lastMS = now
	}
}

func (b *punchBucket) allow(now uint64, rate, capacity float64) bool {
	b.refill(now, rate, capacity)
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

type PunchBudget struct {
	mu          sync.Mutex
	global      punchBucket
	peers       map[NodeID]*punchBucket
	globalPPS   float64
	peerPPS     float64
	powerSaving bool
	allowed     uint64
	rejected    uint64
}

func NewPunchBudget() *PunchBudget {
	return &PunchBudget{peers: make(map[NodeID]*punchBucket),
		globalPPS: PunchBudgetGlobalPPS, peerPPS: PunchBudgetPeerPPS}
}

// SetPowerSaving 切换移动省电预算档位（120 / 40 pps）。
func (b *PunchBudget) SetPowerSaving(on bool) {
	b.mu.Lock()
	b.powerSaving = on
	if on {
		b.globalPPS, b.peerPPS = PunchBudgetEcoGlobal, PunchBudgetEcoPeer
	} else {
		b.globalPPS, b.peerPPS = PunchBudgetGlobalPPS, PunchBudgetPeerPPS
	}
	b.mu.Unlock()
}

// ResetPeer 在新候选出现时清除该对端桶（不留旧限速欠账）。
func (b *PunchBudget) ResetPeer(peer NodeID) {
	b.mu.Lock()
	delete(b.peers, peer)
	b.mu.Unlock()
}

// Allow 同时扣减全局桶与单对端桶；任一不足则整体拒绝（不部分扣减）。
func (b *PunchBudget) Allow(peer NodeID, nowMS uint64) bool {
	if b == nil {
		return true
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	capacityGlobal := b.globalPPS
	if capacityGlobal < 1 {
		capacityGlobal = 1
	}
	capacityPeer := b.peerPPS
	if capacityPeer < 1 {
		capacityPeer = 1
	}
	// 先 refill 再检查，避免先扣全局再被单对端拒绝造成泄漏。
	b.global.refill(nowMS, b.globalPPS, capacityGlobal)
	p := b.peers[peer]
	if p == nil {
		p = &punchBucket{}
		b.peers[peer] = p
	}
	p.refill(nowMS, b.peerPPS, capacityPeer)
	if b.global.tokens < 1 || p.tokens < 1 {
		b.rejected++
		return false
	}
	b.global.tokens--
	p.tokens--
	b.allowed++
	return true
}

func (b *PunchBudget) Stats() (allowed, rejected uint64) {
	if b == nil {
		return 0, 0
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.allowed, b.rejected
}
