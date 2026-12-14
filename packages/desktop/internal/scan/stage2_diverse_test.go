package scan

// 「选亚洲组 0 命中」根因修复的回归：
// 带地区筛选时阶段二候选按 /16 网段轮流取样，避免延迟最低的单一机房
// （如 LAX）占满阶段二池，把目标地区（SIN/NRT）节点挤到截断线外。

import "testing"

func TestStage2RoundRobinAcrossPrefixes(t *testing.T) {
	// 模拟 400 个候选：全部来自 LAX 所在的 104.16 / 104.18（低延迟），
	// 只有少数来自 SIN 所在的 162.159，且延迟略高排在后面。
	ips := make([]string, 0, 400)
	for i := 0; i < 380; i++ {
		ips = append(ips, "104.16.1.1") // 同桶占位即可，看桶分布
	}
	for i := 0; i < 20; i++ {
		ips = append(ips, "162.159.198.1")
	}

	// 纯延迟截断：前 50 个全是 104.16，SIN 一个都进不去
	head := ips[:50]
	onlyOnePrefix := true
	for _, ip := range head {
		if entryBucketKey(ip) != "104.16" {
			onlyOnePrefix = false
		}
	}
	if !onlyOnePrefix {
		t.Fatal("前提应成立：纯延迟截断只覆盖一个网段")
	}

	// 按 /16 轮流：前 50 个应同时覆盖两个网段
	picked := roundRobinBy(ips, 50, entryBucketKey)
	seen := map[string]bool{}
	for _, ip := range picked {
		seen[entryBucketKey(ip)] = true
	}
	if len(seen) < 2 {
		t.Fatalf("按网段轮流应覆盖至少 2 个网段，实际 %v（%d 条）", seen, len(picked))
	}
	// 目标地区所在的 162.159 网段必须进入阶段二
	if !seen["162.159"] {
		t.Fatal("SIN 所在的 162.159 网段应进入阶段二候选")
	}
}

func TestPickWSDiverseStillWorks(t *testing.T) {
	// 阶段三的多样性取样不受本次改动影响
	items := []WSResult{
		{IP: "104.16.1.1", OK: true}, {IP: "104.16.1.2", OK: true},
		{IP: "162.159.1.1", OK: true},
	}
	got := pickWSDiverse(items, 2)
	if len(got) != 2 {
		t.Fatalf("应取 2 条，实际 %d", len(got))
	}
}
