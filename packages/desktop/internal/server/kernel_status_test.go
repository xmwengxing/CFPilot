package server

import (
	"testing"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/kernel"
)

// TestUpdatableUsesDeployedSemver 锁定内核更新判定的口径。
//
// 用户反复遇到的「更新完还提示更新」来自这里：
// 判定必须基于**线上已部署的语义版本**，且线上已经等于通道最新时不能再提示。
func TestUpdatableUsesDeployedSemver(t *testing.T) {
	// 线上版本比远程新 → 不提示（用户可能手工部署过更新的内核）
	if (kernelStatus{Deployed: "0.9.0", Remote: "0.8.0"}).Updatable() {
		t.Fatal("线上已比远程新时不应提示更新")
	}
	// 线上版本与远程相同 → 不提示（这是「更新完成后」的正常状态）
	if (kernelStatus{Deployed: "0.8.0", Remote: "0.8.0"}).Updatable() {
		t.Fatal("线上与远程同版本时不应提示更新")
	}
	// 远程更新 → 提示
	if !(kernelStatus{Deployed: "0.8.0", Remote: "0.9.0"}).Updatable() {
		t.Fatal("远程比线上新时应提示更新")
	}
	// 离线（远程查不到）→ 绝不提示
	if (kernelStatus{Deployed: "0.8.0", Remote: ""}).Updatable() {
		t.Fatal("远程查不到时不应提示更新")
	}
	// 线上已是通道最新 → 不提示，哪怕语义版本对不上
	if (kernelStatus{Deployed: "0.8.0", Remote: "k202612071616", ChannelLatest: true}).Updatable() {
		t.Fatal("线上已是通道最新时不应提示更新")
	}
}

// TestCompareSemverEmptyDeployed 记录「线上读不到版本」时的既定语义。
func TestCompareSemverEmptyDeployed(t *testing.T) {
	if kernel.CompareSemver("0.8.0", "") <= 0 {
		t.Fatal("空串应被视为更旧（提示重新部署拿到确定版本）")
	}
}

// TestDeployStatusSettlesAfterUpdate 锁定「更新完成后必须收敛」。
//
// 真实缺陷：用户点「检查部署状态」→ 更新内核 → 再检查仍是「可升级」，
// 于是反复点、提示永远消不掉。收敛要求：线上 build 等于目标内核 build 时，
// state 必须是 latest，且 kernelUpdatable 必须是 false —— 两者不能打架。
func TestDeployStatusSettlesAfterUpdate(t *testing.T) {
	const build = "src3002d279"
	m := &deploy.Manifest{Build: build, KernelVersion: "0.9.0", DataSubdomain: "d.example.com"}
	// 通道可用且线上已是最新：ChannelNewer=false / ChannelLatest=true
	ks := kernelStatus{Deployed: "0.9.0", Local: "0.9.0", Remote: "k202612080020", ChannelLatest: true}
	resp := buildDeployStatusResponse(m, "latest", build, build, ks)
	if resp["state"] != "latest" {
		t.Fatalf("线上等于目标内核时 state 应为 latest，实际 %v", resp["state"])
	}
	if resp["kernelUpdatable"] != false {
		t.Fatalf("线上等于目标内核时不应可升级，实际 %v", resp["kernelUpdatable"])
	}
	if resp["kernelChannelLatest"] != true {
		t.Fatalf("应标记为已是官方最新，实际 %v", resp["kernelChannelLatest"])
	}
}

// TestDeployStatusOutdatedWhenBuildDiffers 确认真的是旧内核时仍会提示。
func TestDeployStatusOutdatedWhenBuildDiffers(t *testing.T) {
	m := &deploy.Manifest{Build: "old1234-aaaa", KernelVersion: "0.8.0", DataSubdomain: "d.example.com"}
	ks := kernelStatus{Deployed: "0.8.0", Local: "0.9.0", Remote: "k202612080020", ChannelNewer: true}
	resp := buildDeployStatusResponse(m, "outdated", "src3002d279", "old1234-aaaa", ks)
	if resp["state"] != "outdated" {
		t.Fatalf("线上仍是旧内核时 state 应为 outdated，实际 %v", resp["state"])
	}
	if resp["kernelUpdatable"] != true {
		t.Fatalf("线上仍是旧内核时应可升级，实际 %v", resp["kernelUpdatable"])
	}
}
