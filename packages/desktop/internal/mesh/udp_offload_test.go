package mesh

import (
	"bytes"
	"testing"
)

func TestValidateGSOBatch(t *testing.T) {
	cases := []struct {
		name string
		lens []int
		cap  int
		seg  uint16
		ok   bool
	}{
		{"等长加末帧更短", []int{1200, 1200, 500}, 1384, 1200, true},
		{"单帧不聚合", []int{1200}, 1384, 0, false},
		{"中间帧更短", []int{1200, 1100, 500}, 1384, 0, false},
		{"中间帧更长", []int{1200, 1200, 1300}, 1384, 0, false},
		{"超过 PMTU 上限", []int{1400, 1400}, 1280, 0, false},
		{"超过硬上限", []int{MaxFrame + 1, MaxFrame + 1}, 0, 0, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			seg, ok := validateGSOBatch(tc.lens, tc.cap)
			if ok != tc.ok || seg != tc.seg {
				t.Fatalf("validateGSOBatch(%v,%d) = (%d,%v)，期望 (%d,%v)", tc.lens, tc.cap, seg, ok, tc.seg, tc.ok)
			}
		})
	}
}

func TestSplitGROPayload(t *testing.T) {
	buf := bytes.Repeat([]byte{0xAA}, 2500)
	parts, err := splitGROPayload(buf, 1200)
	if err != nil {
		t.Fatalf("拆分失败: %v", err)
	}
	if len(parts) != 3 || len(parts[0]) != 1200 || len(parts[2]) != 100 {
		t.Fatalf("拆分结果不符: %d parts, lens=%d/%d/%d", len(parts), len(parts[0]), len(parts[1]), len(parts[2]))
	}
	if _, err := splitGROPayload(buf, 0); err == nil {
		t.Fatal("seg=0 应报错")
	}
	if _, err := splitGROPayload(buf, MaxFrame+128); err == nil {
		t.Fatal("超过 MaxFrame 的分段应报错")
	}
}

func TestUDPOffloadEnvFlags(t *testing.T) {
	t.Setenv("CFPILOT_UDP_GSO", "")
	t.Setenv("MH_UDP_GSO", "")
	t.Setenv("CFPILOT_UDP_GRO", "")
	t.Setenv("MH_UDP_GRO", "")
	if gsoRequested() || groRequested() {
		t.Fatal("默认应全部关闭")
	}
	t.Setenv("MH_UDP_GSO", "1")
	t.Setenv("CFPILOT_UDP_GRO", "true")
	if !gsoRequested() || !groRequested() {
		t.Fatal("两种环境变量前缀都应识别")
	}
}
