//go:build mesh

package mesh

import "testing"

// TestMarkPunchAckedIdempotent 覆盖「同一轮只认第一条直连证据」。
//
// 对照 MobiHop punch.rs `on_punch_ack` 里的 `if entry.nonce != *nonce || entry.acked`：
// 双向探测时双方都会回多条 Ack，重复升级会反复锁档位并刷日志。
func TestMarkPunchAckedIdempotent(t *testing.T) {
	m := &meshLifecycle{}
	var peer NodeID
	peer[0] = 0xAB
	if !m.markPunchAcked(peer) {
		t.Fatal("本轮第一条 Ack 应被接受")
	}
	if m.markPunchAcked(peer) {
		t.Fatal("同一轮的重复 Ack 必须被拒绝")
	}
}

// TestMarkPunchAckedResetsPerRound 确认新一轮开始后能重新接受直连证据。
//
// 对照 punch.rs：发起新一轮（或收到新的 PunchRequest）时把 `acked` 复位。
// 不复位会让对端在第一轮之后永远无法再次升级直连。
func TestMarkPunchAckedResetsPerRound(t *testing.T) {
	m := &meshLifecycle{}
	var peer NodeID
	peer[0] = 0xCD
	if !m.markPunchAcked(peer) {
		t.Fatal("第一轮首条 Ack 应被接受")
	}
	// 模拟新一轮：beginProbe 里会清掉 acked。
	m.punchMu.Lock()
	run := m.ensurePunchRunLocked(peer)
	run.acked = false
	m.punchMu.Unlock()
	if !m.markPunchAcked(peer) {
		t.Fatal("新一轮必须重新接受直连证据")
	}
}

// TestMarkPunchAckedUnknownPeer 确认 Ack 先于本地会话建立时仍被接受。
func TestMarkPunchAckedUnknownPeer(t *testing.T) {
	m := &meshLifecycle{}
	var peer NodeID
	if !m.markPunchAcked(peer) {
		t.Fatal("Ack 先于本地会话建立时也必须被接受（惰性创建记录）")
	}
	if _, ok := m.punch[peer]; !ok {
		t.Fatal("确认后应留下会话记录")
	}
}
