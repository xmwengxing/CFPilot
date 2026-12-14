package server

// 候选来源合并：网段采样、数据源清单、手填列表可以同时生效。
//
// ## 为什么要合并而不是三选一
//
// 网段采样按权重在 Cloudflare 网段里随机取址，覆盖面广但命中质量不受控；
// 第三方清单是别人用真连接测过、按地区筛过的地址，命中率高但覆盖面窄。
// 只给其中一种，用户永远看不到两者的差别：同一批候选里一起测、
// 结果按来源分组比均速，差别才是一个可读的事实。
//
// 来源标签只用于**结果回传**（界面「来源」列与分组均速），
// 不参与采样、排序与任何判定。

import (
	"context"
	"fmt"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
)

// 合并候选时每个来源最多取多少行。
//
// 一次优选按数千个候选的批处理量设计；某个清单有上万行时
// 全量吃进来会把预算烧在这一个来源上，其它来源等于没测。
const maxLinesPerCandidateSource = 3000

// 候选来源标签（结果里回传，界面按它分组）。
const (
	// candidateSourceSample 网段采样（默认来源，没有具体清单名）。
	candidateSourceSample = "网段采样"
	// candidateSourceCustom 用户在「自定义列表」里手填或导入的地址。
	candidateSourceCustom = "自定义列表"
)

// sourceBatch 是「网段采样 + 清单 + 手填」合并后的候选。
type sourceBatch struct {
	// Input 是每行的来源标签，与 List 一一对应（同一 IP 取首次出现的来源）。
	Input map[string]string
	List  []string
	// Labels 是按出现顺序排列的来源标签，用于「采样」标签的措辞。
	Labels []string
	// Fetched 是成功取到清单的来源个数。
	Fetched int
	// Counts 是每份清单解析出的地址个数（单份上限之后、跨来源去重之前）。
	Counts []sourceCount
}

// sourceCount 是一份清单的地址个数，只用于日志与预取提示。
type sourceCount struct {
	Label string
	Count int
}

// parseTagged 清洗一段原文并按来源打标签。
//
// 清洗逻辑仍只走 scan.ParseCandidateList（不许另写一份）；
// 这里只是把「每一行认出了哪个地址」与清洗结果对齐。
func parseTagged(raw, label string) (candidates []string, sources map[string]string) {
	candidates = scan.ParseCandidateList(raw)
	sources = make(map[string]string, len(candidates))
	if label == "" {
		return candidates, sources
	}
	parsed := make(map[string]struct{}, len(candidates))
	for _, ip := range candidates {
		parsed[ip] = struct{}{}
	}
	for _, line := range strings.Split(raw, "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		for _, ip := range scan.ParseCandidateList(line) {
			if _, ok := parsed[ip]; !ok {
				continue
			}
			if _, exists := sources[ip]; !exists {
				sources[ip] = label
			}
		}
	}
	return candidates, sources
}

// normalizeSourceIDs 去空白、去重并保序；超过单次上限的部分丢弃。
func normalizeSourceIDs(ids []string) []string {
	seen := make(map[string]bool, len(ids))
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > maxFetchSelectedSources {
		out = out[:maxFetchSelectedSources]
	}
	return out
}

// fetchCandidateSources 按选中的数据源 ID 拉取清单原文。
//
// 与「数据源」页的「立即同步」不同：这里不写本地池、不要求来源已启用、
// 不做 TCP / TLS 轻量校验 —— 候选质量由本次优选实测决定。
func fetchCandidateSources(ctx context.Context, ids []string) sourceFetchResult {
	seen := make(map[string]bool, len(ids))
	uniq := make([]string, 0, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		uniq = append(uniq, id)
	}
	if len(uniq) > maxFetchSelectedSources {
		uniq = uniq[:maxFetchSelectedSources]
	}

	cfg := scan.LoadSources()
	byID := make(map[string]scan.SourceConfig, len(cfg.Sources))
	for _, src := range cfg.Sources {
		byID[src.ID] = src
	}

	out := sourceFetchResult{
		Texts:  make(map[string]string, len(uniq)),
		Names:  make(map[string]string, len(uniq)),
		Errors: make([]string, 0),
	}
	var mu sync.Mutex
	sem := make(chan struct{}, 6)
	var wg sync.WaitGroup
	for _, id := range uniq {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			fail := func(msg string) {
				mu.Lock()
				out.Errors = append(out.Errors, msg)
				mu.Unlock()
			}
			src, ok := byID[id]
			if !ok {
				fail("数据源不存在：" + id)
				return
			}
			if scan.IsAPISource(src) {
				fail(src.Name + " 是 API 型来源，不提供清单文本")
				return
			}
			// 真正优选时要清单原文：带条件头遇到 304 会拿到空文本，
			// 于是整份来源一条候选都不进（与预取计数口径一致）
			res, err := scan.FetchSourceText(ctx, src, scan.SourceFetchOptions{TimeoutMS: 8000, NoConditional: true})
			if err != nil {
				fail(src.Name + "：" + err.Error())
				return
			}
			mu.Lock()
			out.Texts[id] = res.Text
			out.Names[id] = src.Name
			mu.Unlock()
		}(id)
	}
	wg.Wait()
	return out
}

// buildSourceBatch 按请求里的三项来源生成合并候选。
//
// sample 是网段采样的候选（已解析完地址族）；custom 是手填 / 导入的原文；
// sourceIDs 是选中的数据源清单。三者都为空时返回空批次，由调用方报错。
func (s *Server) buildSourceBatch(ctx context.Context, sample []string, custom string, sourceIDs []string) sourceBatch {
	return s.assembleSourceBatch(ctx, sample, custom, sourceIDs, fetchCandidateSources(ctx, sourceIDs))
}

// assembleSourceBatch 把已取回的清单原文与采样 / 手填合并，
// 与网络拉取分开，测试才能在不发请求的前提下覆盖多来源合并。
func (s *Server) assembleSourceBatch(ctx context.Context, sample []string, custom string, sourceIDs []string, fetched sourceFetchResult) sourceBatch {
	batch := sourceBatch{Input: make(map[string]string, len(sample))}
	labels := make(map[string]struct{}, 4)
	seen := make(map[string]struct{}, len(sample))

	add := func(ip, label string) {
		if ip == "" {
			return
		}
		if _, dup := seen[ip]; dup {
			return
		}
		seen[ip] = struct{}{}
		batch.List = append(batch.List, ip)
		batch.Input[ip] = label
		if _, ok := labels[label]; !ok {
			labels[label] = struct{}{}
			batch.Labels = append(batch.Labels, label)
		}
	}

	for _, ip := range sample {
		add(ip, candidateSourceSample)
	}

	if strings.TrimSpace(custom) != "" {
		candidates, sources := parseTagged(custom, candidateSourceCustom)
		for _, ip := range candidates {
			add(ip, sources[ip])
		}
	}

	batch.Fetched = len(fetched.Texts)
	// 清单顺序按用户勾选顺序，结果标签才与弹窗里的勾选一一对应
	for _, id := range sourceIDs {
		text, ok := fetched.Texts[id]
		if !ok {
			continue
		}
		label := fetched.Names[id]
		if label == "" {
			label = id
		}
		candidates, sources := parseTagged(truncateLines(text, maxLinesPerCandidateSource), label)
		for _, ip := range candidates {
			add(ip, sources[ip])
		}
		batch.Counts = append(batch.Counts, sourceCount{Label: label, Count: len(candidates)})
		// 每份清单的实际地址数写进运行日志：勾选清单后、开始优选时就能看到
		// 这次到底吃进多少候选，不用等结果出来才知道规模。
		s.logLevel(fmt.Sprintf("数据源清单「%s」：%d 个地址", label, len(candidates)), "info")
	}
	// 取消时每个在途来源都会报 context canceled：那是用户主动停止的副作用，
	// 不该刷一屏「取清单失败」。
	if ctx.Err() == nil {
		for _, e := range fetched.Errors {
			s.logLevel("候选来源："+e, "warn")
		}
	}
	return batch
}

// sourceFetchResult 是一次清单批量拉取的结果。
type sourceFetchResult struct {
	// Texts 是 id → 清单原文（只含拉取成功的）。
	Texts map[string]string
	// Names 是 id → 来源名称，用作结果里的来源标签。
	Names map[string]string
	// Errors 是给日志看的失败说明（已带来源名）。
	Errors []string
}

// truncateLines 只保留前 n 行（n <= 0 时原样返回）。
func truncateLines(text string, n int) string {
	if n <= 0 {
		return text
	}
	lines := strings.Split(text, "\n")
	if len(lines) <= n {
		return text
	}
	return strings.Join(lines[:n], "\n")
}

// sourceSummary 是结果里的一种候选来源及其统计。
type sourceSummary struct {
	// Label 是来源标签：网段采样 / 自定义列表 / 具体清单名。
	Label string `json:"label"`
	// Count 是本来源进入候选的地址个数（去重前）。
	Count int `json:"count"`
	// Passed 是本来源最终进入结果表的个数。
	Passed int `json:"passed"`
	// AvgSpeedMBps 是这些结果的稳态下行均值，跳过测速时为 0。
	AvgSpeedMBps float64 `json:"avgSpeedMBps"`
	// MaxSpeedMBps 是本来源最快的一条。
	MaxSpeedMBps float64 `json:"maxSpeedMBps"`
}

// summarizeSources 按来源分组统计本次结果。
//
// 分组顺序固定为「网段采样 → 自定义列表 → 清单（按候选顺序）」，
// 保证同一批候选多次优选的对比行位置稳定。
func summarizeSources(batch sourceBatch, shown []scan.Entry) []sourceSummary {
	byLabel := make(map[string]*sourceSummary, len(batch.Labels))
	order := make([]string, 0, len(batch.Labels))
	ensure := func(label string) *sourceSummary {
		if one, ok := byLabel[label]; ok {
			return one
		}
		one := &sourceSummary{Label: label}
		byLabel[label] = one
		order = append(order, label)
		return one
	}
	counts := make(map[string]int, len(batch.Labels))
	for _, label := range batch.Labels {
		ensure(label)
	}
	for _, ip := range batch.List {
		counts[batch.Input[ip]]++
	}
	speedSum := make(map[string]float64, len(batch.Labels))
	for _, label := range order {
		one := byLabel[label]
		one.Count = counts[label]
	}
	for _, e := range shown {
		label := batch.Input[e.IP]
		if label == "" {
			label = candidateSourceSample
		}
		one := ensure(label)
		one.Passed++
		speedSum[label] += e.Speed
		if e.Speed > one.MaxSpeedMBps {
			one.MaxSpeedMBps = e.Speed
		}
	}
	out := make([]sourceSummary, 0, len(order))
	for _, label := range order {
		one := byLabel[label]
		one.AvgSpeedMBps = 0
		if one.Passed > 0 && speedSum[label] > 0 {
			one.AvgSpeedMBps = round2(speedSum[label] / float64(one.Passed))
		}
		one.MaxSpeedMBps = round2(one.MaxSpeedMBps)
		out = append(out, *one)
	}
	return out
}

// round2 保留两位小数：均速只用于对比展示，不需要更高精度。
func round2(v float64) float64 {
	return math.Round(v*100) / 100
}

// candidateSourcePlanError 说明「一个候选都没有」时的原因。
//
// parsedCandidates 是清单实际解析出的候选数（不是取回的清单份数）——
// 取回 1 份清单并解析出 14 个地址时它是 14，不应误报「没有解析出候选」。
func candidateSourcePlanError(sample, custom int, sourceIDs []string, parsedCandidates int) error {
	if sample > 0 || custom > 0 {
		return nil
	}
	if len(sourceIDs) > 0 && parsedCandidates == 0 {
		return fmt.Errorf("选中的 %d 个数据源都没取到清单，换一个来源或勾上「网段采样」", len(sourceIDs))
	}
	if len(sourceIDs) > 0 && parsedCandidates > 0 {
		return nil
	}
	return fmt.Errorf("请至少选择一种候选来源")
}

// candidateSourceTimeout 是拉取清单的等待上限。
//
// 清单拉取放在真正握手之前：慢来源只会推迟开始，不会让校验阶段
// 的计时与超时口径跟着变。
const candidateSourceTimeout = 30 * time.Second
