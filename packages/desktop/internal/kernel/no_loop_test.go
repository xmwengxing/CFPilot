package kernel

import (
	"context"
	"testing"
)

// TestNoUpdateLoopAfterRedeploy 模拟用户真实操作序列：更新内核后再检查。
//
// 缺陷现象：点「检查部署状态」→ 更新内核 → 再检查仍提示更新，无限循环。
// 根因：内核指纹里混入了 git 提交标识，应用每次发版重新构建都会改变指纹，
// 线上已部署的内核永远被判成「和现在要部署的不是同一份」。
//
// 本用例锁定收敛性：只要线上跑的就是当前构建出的内核，判定必须为「无更新」，
// 且重复检查结论稳定（不会来回翻转）。
func TestNoUpdateLoopAfterRedeploy(t *testing.T) {
	// 模拟「更新内核」：部署的就是本程序现在会用的内核产物。
	t.Setenv(kernelChannelBaseEnv, "http://127.0.0.1:1")
	target := ResolveTarget(context.Background(), "0.0.0")
	if target.Build == "" {
		t.Fatal("目标内核 build 为空，无法判断更新")
	}

	// 线上报告的 build 就是刚部署的这一份。
	deployed := target.Build
	for i := 0; i < 3; i++ {
		if target.HasUpdateAgainstDeployed(deployed) {
			t.Fatalf("第 %d 次检查仍提示有更新（build=%s）—— 提示消不掉", i+1, deployed)
		}
	}

	// 反证：线上确实是别的产物时要能提示，避免「永远说最新」的另一个极端。
	if !target.HasUpdateAgainstDeployed("stale000-00000000") {
		t.Fatal("线上是旧内核时应提示有更新")
	}
}
