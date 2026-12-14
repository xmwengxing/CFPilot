package server

// 候选来源合并的实测：网段采样置灰（sample 传空）时，
// assembleSourceBatch 产出的候选只能来自勾选的清单，不能混进网段采样。
//
// 这与 /api/scan/run 走的是同一个合并函数（见 buildSourceBatch），
// 直接验证用户可见的「候选 N 个」口径。

import (
	"context"
	"strings"
	"testing"
)

func TestBatchWithoutSamplingOnlyHasPickedSource(t *testing.T) {
	s, _ := newTestServer(t)
	// 6 份清单，每份 2 个候选（模拟用户勾的迷你版等）
	texts := map[string]string{}
	names := map[string]string{}
	ids := make([]string, 0, 6)
	for i := 0; i < 6; i++ {
		id := "src-" + string(rune('a'+i))
		ids = append(ids, id)
		names[id] = "清单" + string(rune('A'+i))
		// 每份清单用不同 IP，避免被去重抹掉（前面用相同 IP 正好验证了去重生效）
		texts[id] = "104.16." + string(rune('1'+i)) + ".1\n104.16." + string(rune('1'+i)) + ".2"
	}

	// 网段采样置灰 → sample 传空；自定义列表也没勾 → custom 空
	batch := s.assembleSourceBatch(context.Background(), nil, "", ids, sourceFetchResult{
		Texts: texts, Names: names,
	})
	if len(batch.List) != 12 {
		t.Fatalf("置灰时应只有 6×2=12 个清单候选，实际 %d：%v", len(batch.List), batch.List)
	}
	for _, label := range batch.Labels {
		if label == candidateSourceSample {
			t.Fatal("网段采样置灰时不应出现「网段采样」来源标签")
		}
	}
}

func TestBatchWithSamplingIncludesSample(t *testing.T) {
	s, _ := newTestServer(t)
	// 网段采样开启：sample 里有地址，应并入候选并带采样标签
	sample := []string{"1.1.1.1", "2.2.2.2"}
	batch := s.assembleSourceBatch(context.Background(), sample, "", nil, sourceFetchResult{})
	if len(batch.List) != 2 {
		t.Fatalf("应只有 2 个采样候选，实际 %d", len(batch.List))
	}
	found := false
	for _, label := range batch.Labels {
		if label == candidateSourceSample {
			found = true
		}
	}
	if !found {
		t.Fatal("采样开启时应有「网段采样」标签")
	}
}

func TestBatchDedupsSampleAndSource(t *testing.T) {
	s, _ := newTestServer(t)
	// 采样与清单重叠的 IP 只算一次
	sample := []string{"104.16.1.1"}
	batch := s.assembleSourceBatch(context.Background(), sample, "", []string{"src-a"}, sourceFetchResult{
		Texts: map[string]string{"src-a": "104.16.1.1\n104.16.1.2"},
		Names: map[string]string{"src-a": "清单A"},
	})
	if len(batch.List) != 2 {
		t.Fatalf("去重后应 2 个候选，实际 %d：%v", len(batch.List), batch.List)
	}
	if strings.Join(batch.List, ",") != "104.16.1.1,104.16.1.2" {
		t.Fatalf("顺序/内容不对：%v", batch.List)
	}
}
