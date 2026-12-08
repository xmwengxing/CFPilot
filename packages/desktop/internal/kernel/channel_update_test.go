package kernel

import "testing"

// TestHasUpdateAgainstDeployedSemantics 锁定 build 比对的三种情形。
//
// 这个是「内核有没有更新」的唯一判据：两边 build 一致 = 没有更新。
func TestHasUpdateAgainstDeployedSemantics(t *testing.T) {
	tg := Target{Build: "9a5c19a-3002d279"}
	// 同一个产物 → 没有更新（更新完成后必须是这个结论，否则提示永远消不掉）
	if tg.HasUpdateAgainstDeployed("9a5c19a-3002d279") {
		t.Fatal("build 相同时不应判为有更新")
	}
	// 不同产物 → 有更新
	if !tg.HasUpdateAgainstDeployed("deadbee-1234abcd") {
		t.Fatal("build 不同时应判为有更新")
	}
	// 大小写不应影响判定（清单可能被别的工具写成大写）
	if tg.HasUpdateAgainstDeployed("9A5C19A-3002D279") {
		t.Fatal("build 比对应忽略大小写")
	}
}

// TestHasUpdateAgainstDeployedNoTarget 确认目标内核读不到时不催更新。
func TestHasUpdateAgainstDeployedNoTarget(t *testing.T) {
	tg := Target{Build: ""}
	if tg.HasUpdateAgainstDeployed("anything") {
		t.Fatal("目标内核读不到时不应凭「不知道」催用户更新")
	}
}

// TestHasUpdateAgainstDeployedBlocked 确认被兼容护栏拦下时不催更新。
func TestHasUpdateAgainstDeployedBlocked(t *testing.T) {
	tg := Target{Build: "9a5c19a-3002d279", Blocked: true}
	if tg.HasUpdateAgainstDeployed("deadbee-1234abcd") {
		t.Fatal("被兼容护栏拦下时不应提示可更新")
	}
}
