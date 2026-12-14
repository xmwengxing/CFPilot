package server

// 候选来源开关回归：网段采样置灰时不能被偷偷补上 6556 个默认采样。
//
// 用户实测：只勾 6 个数据源清单（网段采样/自定义列表都置灰），
// 开始优选后候选却是 6692（6556 采样 + 146 清单）——
// 根因是 wantSample 判据只看 customRaw == ""，忽略了数据源清单也是来源。

import "testing"

func TestShouldSampleCandidates(t *testing.T) {
	cases := []struct {
		name       string
		custom     string
		sourceIDs  []string
		sampleOn   bool
		wantSample bool
	}{
		{"什么都没勾 → 补默认采样", "", nil, false, true},
		{"只勾网段采样", "", nil, true, true},
		{"只勾自定义列表", "1.2.3.4", nil, false, false},
		{"只勾数据源清单（用户场景）", "", []string{"bestcf-domain-mini"}, false, false},
		{"清单 + 网段采样都勾", "", []string{"bestcf-domain-mini"}, true, true},
		{"自定义 + 清单，都不采样", "1.2.3.4", []string{"bestcf-domain-mini"}, false, false},
		{"空白自定义当作没给", "   ", []string{}, false, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := shouldSampleCandidates(c.custom, c.sourceIDs, c.sampleOn)
			if got != c.wantSample {
				t.Errorf("shouldSampleCandidates(%q, %v, %v) = %v，期望 %v",
					c.custom, c.sourceIDs, c.sampleOn, got, c.wantSample)
			}
		})
	}
}
