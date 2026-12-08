package scan

// Phase 4 · 从本地池分层取样 + 完整优选结果回写。
//
// 与 packages/cli/src/sources/sample.ts 同语义：
// 地址族配额 → /24 或 /48 轮转 → 桶内按历史成功次数 / 最近发现排序。
// 不做随机，保证同一份池在两端取样结果一致，便于回归测试。

import (
	"fmt"
	"net"
	"sort"
	"strings"
)

const PoolSampleLimit = 200

type PoolSample struct {
	Candidates    []string
	Keys          []string
	V4            int
	V6            int
	TotalEligible int
	Note          string
}

// NetworkBucket 返回 IPv4 的 /24 或 IPv6 的 /48 归一化键。
func NetworkBucket(ip string) string {
	if strings.Contains(ip, ":") {
		parsed := net.ParseIP(strings.Trim(ip, "[]"))
		if parsed == nil {
			return ip
		}
		v6 := parsed.To16()
		if v6 == nil || parsed.To4() != nil {
			return ip
		}
		return fmt.Sprintf("%x:%x:%x", uint16(v6[0])<<8|uint16(v6[1]),
			uint16(v6[2])<<8|uint16(v6[3]), uint16(v6[4])<<8|uint16(v6[5]))
	}
	parts := strings.Split(ip, ".")
	if len(parts) == 4 {
		return strings.Join(parts[:3], ".")
	}
	return ip
}

func eligibleCandidates(pool *ExternalPool, port int) []*ExternalCandidate {
	out := make([]*ExternalCandidate, 0, len(pool.Candidates))
	for i := range pool.Candidates {
		c := &pool.Candidates[i]
		if c.Port != port || c.Status == StatusDisabled || c.Status == StatusExpired {
			continue
		}
		if c.LightCheck != nil && (!c.LightCheck.TCPOk || !c.LightCheck.TLSOk) {
			continue
		}
		out = append(out, c)
	}
	return out
}

// SourceISP 返回数据源 id 的运营商标签（ct / cu / cm）；中性 / 未知返回空串。
//
// 对照 packages/cli/src/sources/isp.ts 的 sourceIsp：
// 先查内置清单生成表，再用同一套**独立词元**规则兜底
// （`my-ct-ips` 认得出，人名里的 cm 不算移动）。
func SourceISP(id string) string {
	if tag := BuiltinSourceISP(id); tag != "" {
		return tag
	}
	lower := strings.ToLower(id)
	hasToken := func(tok string) bool {
		for _, part := range strings.FieldsFunc(lower, func(r rune) bool {
			return r == '-' || r == '_' || r == ' ' || r == '\t'
		}) {
			if part == tok {
				return true
			}
		}
		return false
	}
	switch {
	case hasToken("ct") || strings.Contains(lower, "ctcc") ||
		strings.Contains(lower, "telecom") || strings.Contains(lower, "电信"):
		return "ct"
	case hasToken("cu") || strings.Contains(lower, "cucc") ||
		strings.Contains(lower, "unicom") || strings.Contains(lower, "联通"):
		return "cu"
	case hasToken("cm") || strings.Contains(lower, "cmcc") || strings.Contains(lower, "移动"):
		return "cm"
	}
	return ""
}

// sourceIspRank 候选对某条线路的偏好名次：0 同运营商源，1 中性源，2 其它运营商源。
func sourceIspRank(c *ExternalCandidate, isp string) int {
	if isp == "" || isp == "all" {
		return 0
	}
	best := 2
	for _, id := range c.Sources {
		switch tag := SourceISP(id); tag {
		case isp:
			return 0
		case "", "all":
			best = 1
		}
	}
	return best
}

// roundRobinPick 桶间轮转取样，保证网段分散度。
func roundRobinPick(items []*ExternalCandidate, quota int) []*ExternalCandidate {
	return roundRobinPickRanked(items, quota, func(*ExternalCandidate) int { return 0 })
}

// roundRobinPickRanked 与 roundRobinPick 相同，但桶内与桶间都先按偏好名次排序。
func roundRobinPickRanked(items []*ExternalCandidate, quota int, rank func(*ExternalCandidate) int) []*ExternalCandidate {
	buckets := map[string][]*ExternalCandidate{}
	for _, c := range items {
		k := NetworkBucket(c.IP)
		buckets[k] = append(buckets[k], c)
	}
	keys := make([]string, 0, len(buckets))
	for k := range buckets {
		keys = append(keys, k)
	}
	sort.SliceStable(keys, func(i, j int) bool {
		if ri, rj := rank(buckets[keys[i]][0]), rank(buckets[keys[j]][0]); ri != rj {
			return ri < rj
		}
		return keys[i] < keys[j]
	})
	for _, k := range keys {
		list := buckets[k]
		sort.SliceStable(list, func(i, j int) bool {
			if ri, rj := rank(list[i]), rank(list[j]); ri != rj {
				return ri < rj
			}
			if list[i].SuccessCount != list[j].SuccessCount {
				return list[i].SuccessCount > list[j].SuccessCount
			}
			if list[i].LastSeen != list[j].LastSeen {
				return list[i].LastSeen > list[j].LastSeen
			}
			return list[i].Key < list[j].Key
		})
	}
	out := make([]*ExternalCandidate, 0, quota)
	for round := 0; len(out) < quota; round++ {
		progressed := false
		for _, k := range keys {
			if len(out) >= quota {
				break
			}
			if round < len(buckets[k]) {
				out = append(out, buckets[k][round])
				progressed = true
			}
		}
		if !progressed {
			break
		}
	}
	return out
}

// SampleFromPool 只取端口匹配的候选（扫描器的候选是纯 IP，端口由 Options.Port 统一决定）。
func SampleFromPool(pool *ExternalPool, limit, port int) PoolSample {
	return SampleFromPoolIsp(pool, limit, port, "")
}

// SampleFromPoolIsp 与 SampleFromPool 相同，但按运营商偏好取样。
//
// isp 为空 / "all" 时与历史行为完全一致；否则先把「同运营商源 + 中性源」
// 的名额排满，不足的部分再用其它运营商的源补足 ——
// 池里同时躺着三条线的源，混着取会浪费测速预算。
func SampleFromPoolIsp(pool *ExternalPool, limit, port int, isp string) PoolSample {
	if limit <= 0 {
		limit = PoolSampleLimit
	}
	if port <= 0 {
		port = 443
	}
	all := eligibleCandidates(pool, port)
	var v4, v6 []*ExternalCandidate
	for _, c := range all {
		if c.IPVersion == 6 {
			v6 = append(v6, c)
		} else {
			v4 = append(v4, c)
		}
	}
	v4Quota := (limit + 1) / 2
	v6Quota := limit - v4Quota
	if len(v4) < v4Quota {
		v6Quota += v4Quota - len(v4)
		v4Quota = len(v4)
	}
	if len(v6) < v6Quota {
		v4Quota += v6Quota - len(v6)
		v6Quota = len(v6)
	}
	rank := func(c *ExternalCandidate) int { return sourceIspRank(c, isp) }
	pickFamily := func(items []*ExternalCandidate, quota int) []*ExternalCandidate {
		if isp == "" || isp == "all" || quota <= 0 {
			return roundRobinPickRanked(items, quota, rank)
		}
		preferred := make([]*ExternalCandidate, 0, len(items))
		for _, c := range items {
			if rank(c) <= 1 {
				preferred = append(preferred, c)
			}
		}
		first := roundRobinPickRanked(preferred, quota, rank)
		if len(first) >= quota {
			return first
		}
		taken := make(map[string]bool, len(first))
		for _, c := range first {
			taken[c.Key] = true
		}
		rest := make([]*ExternalCandidate, 0, len(items))
		for _, c := range items {
			if !taken[c.Key] {
				rest = append(rest, c)
			}
		}
		return append(first, roundRobinPickRanked(rest, quota-len(first), rank)...)
	}
	picked := append(pickFamily(v4, v4Quota), pickFamily(v6, v6Quota)...)
	if len(picked) > limit {
		picked = picked[:limit]
	}
	sample := PoolSample{
		Candidates:    make([]string, 0, len(picked)),
		Keys:          make([]string, 0, len(picked)),
		TotalEligible: len(all),
	}
	for _, c := range picked {
		sample.Candidates = append(sample.Candidates, c.IP)
		sample.Keys = append(sample.Keys, c.Key)
		if c.IPVersion == 6 {
			sample.V6++
		} else {
			sample.V4++
		}
	}
	sample.Note = fmt.Sprintf("本地池分层取样：端口 %d，可取样 %d 条（v4 %d / v6 %d），本次取 %d 条",
		port, len(all), len(v4), len(v6), len(picked))
	if isp != "" && isp != "all" {
		preferredAvailable := 0
		for _, c := range all {
			if rank(c) <= 1 {
				preferredAvailable++
			}
		}
		sample.Note += fmt.Sprintf("；运营商偏好 %s：同运营商 / 通用来源可优先 %d 条", isp, preferredAvailable)
	}
	return sample
}

// ApplyFullTestResults 把完整优选结论回写本地池（只在 FromPool 模式调用）。
//
// 进 top N → active + fullTest + successCount++；其余被取样的 → failed + failCount++。
// 不碰 KV：回填仍由 scan_quick.go 的 PostResults 完成（默认 replace，即 E3）。
func ApplyFullTestResults(keys []string, port int, summary *Summary, now int64) (active int, failed int, err error) {
	if now == 0 {
		now = nowMS()
	}
	winners := map[string]Entry{}
	if summary != nil {
		for _, e := range summary.Entries {
			p := e.Port
			if p <= 0 {
				p = port
			}
			key, ok := NormalizeCandidateKey(e.IP, p)
			if ok {
				winners[key] = e
			}
		}
	}
	err = WithPool(func(pool *ExternalPool) error {
		for _, key := range keys {
			var target *ExternalCandidate
			for i := range pool.Candidates {
				if pool.Candidates[i].Key == key {
					target = &pool.Candidates[i]
					break
				}
			}
			if target == nil || target.Status == StatusDisabled {
				continue
			}
			if e, ok := winners[key]; ok {
				speed := e.PeakSpeed
				if speed <= 0 {
					speed = e.Speed
				}
				wsOK := true
				speedPtr := speed
				colo := e.Colo
				target.Status = StatusActive
				target.FullTest = &FullTest{At: &now, WSOk: &wsOK, SpeedMBps: &speedPtr, Colo: &colo}
				target.SuccessCount++
				active++
			} else {
				wsOK := false
				target.Status = StatusFailed
				target.FullTest = &FullTest{At: &now, WSOk: &wsOK, SpeedMBps: nil, Colo: nil}
				target.FailCount++
				failed++
			}
		}
		pool.UpdatedAt = now
		return nil
	})
	return active, failed, err
}
