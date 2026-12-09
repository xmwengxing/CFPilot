package server

import (
	"context"
	"strings"
	"testing"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
)

// 清单与手填地址按来源打标签：同一地址取首次出现的来源。
func TestParseTaggedKeepsFirstSource(t *testing.T) {
	raw := strings.Join([]string{
		"104.16.1.1",
		"104.17.2.2:443#香港",
		"IP 地址,已发送,已接收",
		"104.18.3.3,4,4",
	}, "\n")
	candidates, sources := parseTagged(raw, "天诚1 全量")
	if len(candidates) != 3 {
		t.Fatalf("应认出 3 个候选，实际 %v", candidates)
	}
	for _, ip := range candidates {
		if sources[ip] != "天诚1 全量" {
			t.Errorf("%s 的来源应为清单名，实际 %q", ip, sources[ip])
		}
	}
}

// 标签为空时只清洗不打标签（保持旧行为）。
func TestParseTaggedWithoutLabel(t *testing.T) {
	candidates, sources := parseTagged("104.16.1.1\n", "")
	if len(candidates) != 1 || len(sources) != 0 {
		t.Fatalf("无标签时不应产生来源记录：%v / %v", candidates, sources)
	}
}

// 三个来源合并：网段采样 → 自定义列表 → 清单，重复地址只留首次出现的那一个。
func TestBuildSourceBatchMergesAndDedupes(t *testing.T) {
	s := &Server{}
	sample := []string{"104.16.1.1", "104.17.2.2"}
	custom := "104.17.2.2\n104.19.9.9"
	batch := s.buildSourceBatch(context.Background(), sample, custom, nil)
	want := []string{"104.16.1.1", "104.17.2.2", "104.19.9.9"}
	if len(batch.List) != len(want) {
		t.Fatalf("应合并成 %v，实际 %v", want, batch.List)
	}
	for i, ip := range want {
		if batch.List[i] != ip {
			t.Errorf("第 %d 个应为 %s，实际 %s", i, ip, batch.List[i])
		}
	}
	if batch.Input["104.16.1.1"] != candidateSourceSample {
		t.Errorf("网段采样地址标签错误：%q", batch.Input["104.16.1.1"])
	}
	if batch.Input["104.19.9.9"] != candidateSourceCustom {
		t.Errorf("手填地址标签错误：%q", batch.Input["104.19.9.9"])
	}
	// 两个来源都出现了地址，标签顺序固定为先采样后自定义
	if len(batch.Labels) != 2 || batch.Labels[0] != candidateSourceSample || batch.Labels[1] != candidateSourceCustom {
		t.Errorf("来源标签顺序不对：%v", batch.Labels)
	}
}

// 多份清单合并：按勾选顺序打标签、跨清单去重、各自计数。
// 这是「多选来源」真正的合并语义：同一地址只测一次，标签取首次出现的那份。
func TestAssembleSourceBatchMergesTwoLists(t *testing.T) {
	s := &Server{}
	fetched := sourceFetchResult{
		Texts: map[string]string{
			"a": "1.1.1.1\n2.2.2.2\n3.3.3.3",
			"b": "3.3.3.3\n4.4.4.4",
		},
		Names: map[string]string{"a": "清单甲", "b": "清单乙"},
	}
	batch := s.assembleSourceBatch(context.Background(), nil, "", []string{"a", "b"}, fetched)
	if got := strings.Join(batch.List, ","); got != "1.1.1.1,2.2.2.2,3.3.3.3,4.4.4.4" {
		t.Fatalf("合并去重结果不对：%s", got)
	}
	if batch.Input["3.3.3.3"] != "清单甲" {
		t.Errorf("重复地址应保留首次出现的来源，实际 %q", batch.Input["3.3.3.3"])
	}
	if batch.Fetched != 2 {
		t.Errorf("应记录 2 份清单取回成功，实际 %d", batch.Fetched)
	}
	if len(batch.Counts) != 2 || batch.Counts[0].Label != "清单甲" || batch.Counts[0].Count != 3 ||
		batch.Counts[1].Label != "清单乙" || batch.Counts[1].Count != 2 {
		t.Errorf("每份清单的地址数不对：%+v", batch.Counts)
	}
}

// 结果按来源分组统计：候选数、通过数、均速与最快值。
func TestSummarizeSources(t *testing.T) {
	batch := sourceBatch{
		Input: map[string]string{
			"104.16.1.1": candidateSourceSample,
			"104.17.2.2": candidateSourceSample,
			"104.18.3.3": "天诚1 全量",
		},
		List:   []string{"104.16.1.1", "104.17.2.2", "104.18.3.3"},
		Labels: []string{candidateSourceSample, "天诚1 全量"},
	}
	shown := []scan.Entry{
		{IP: "104.16.1.1", Speed: 1.0},
		{IP: "104.18.3.3", Speed: 6.0},
	}
	got := summarizeSources(batch, shown)
	if len(got) != 2 {
		t.Fatalf("应分两组，实际 %d 组：%v", len(got), got)
	}
	if got[0].Label != candidateSourceSample || got[0].Count != 2 || got[0].Passed != 1 {
		t.Errorf("采样组统计不对：%+v", got[0])
	}
	if got[0].AvgSpeedMBps != 1 {
		t.Errorf("采样组均速应为 1，实际 %v", got[0].AvgSpeedMBps)
	}
	if got[1].Label != "天诚1 全量" || got[1].Passed != 1 || got[1].MaxSpeedMBps != 6 {
		t.Errorf("清单组统计不对：%+v", got[1])
	}
}

// 跳过测速时没有速度值：均速保持 0，不能除出 NaN。
func TestSummarizeSourcesWithoutSpeed(t *testing.T) {
	batch := sourceBatch{
		Input:  map[string]string{"104.18.3.3": "天诚1 全量"},
		List:   []string{"104.18.3.3"},
		Labels: []string{"天诚1 全量"},
	}
	got := summarizeSources(batch, []scan.Entry{{IP: "104.18.3.3"}})
	if got[0].AvgSpeedMBps != 0 || got[0].Passed != 1 {
		t.Errorf("跳过测速时应为 0 均速且计入通过数：%+v", got[0])
	}
}

// 数据源全失败时的报错要说清是「没取到清单」，而不是笼统的「没有候选」。
func TestCandidateSourcePlanError(t *testing.T) {
	if err := candidateSourcePlanError(0, 0, nil, 0); err == nil || !strings.Contains(err.Error(), "至少选择一种") {
		t.Errorf("三种来源全空时应提示选择来源，实际 %v", err)
	}
	if err := candidateSourcePlanError(0, 0, []string{"a", "b"}, 0); err == nil || !strings.Contains(err.Error(), "没取到清单") {
		t.Errorf("清单全失败时应提示换来源，实际 %v", err)
	}
	if err := candidateSourcePlanError(0, 0, []string{"a"}, 1); err == nil || !strings.Contains(err.Error(), "没有解析出") {
		t.Errorf("取回但无候选时应提示内容格式，实际 %v", err)
	}
	if err := candidateSourcePlanError(5, 0, nil, 0); err != nil {
		t.Errorf("有采样候选时不应报错，实际 %v", err)
	}
}

// 单行上限与行数截断：超长清单只取前 n 行，避免一个来源吃掉全部预算。
func TestTruncateLines(t *testing.T) {
	if got := truncateLines("a\nb\nc\n", 2); got != "a\nb" {
		t.Errorf("应截成两行，实际 %q", got)
	}
	if got := truncateLines("a\nb", 0); got != "a\nb" {
		t.Errorf("n=0 时应原样返回，实际 %q", got)
	}
}
