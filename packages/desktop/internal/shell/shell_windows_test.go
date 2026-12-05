//go:build windows

package shell

import "testing"

// TestMaximizedBounds 守护「最大化不遮挡任务栏」的坐标计算。
//
// 真机上一旦这里算错，用户看到的就是窗口盖住任务栏（或最大化后偏移到屏幕外）。
// 重点覆盖多显示器负坐标与任务栏在顶部两种边界。
func TestMaximizedBounds(t *testing.T) {
	cases := []struct {
		name     string
		monitor  winRect
		work     winRect
		wantPos  winPoint
		wantSize winPoint
	}{
		{
			name:     "主屏 1920x1080，任务栏在底部 40px",
			monitor:  winRect{0, 0, 1920, 1080},
			work:     winRect{0, 0, 1920, 1040},
			wantPos:  winPoint{0, 0},
			wantSize: winPoint{1920, 1040},
		},
		{
			name:     "副屏在左侧（负坐标），任务栏在底部",
			monitor:  winRect{-1920, 0, 0, 1080},
			work:     winRect{-1920, 0, 0, 1040},
			wantPos:  winPoint{0, 0},
			wantSize: winPoint{1920, 1040},
		},
		{
			name:     "任务栏在顶部 40px",
			monitor:  winRect{0, 0, 1920, 1080},
			work:     winRect{0, 40, 1920, 1080},
			wantPos:  winPoint{0, 40},
			wantSize: winPoint{1920, 1040},
		},
		{
			name:     "任务栏在左侧（竖屏），副屏负坐标",
			monitor:  winRect{-1080, -200, 0, 1000},
			work:     winRect{-1040, -200, 0, 1000},
			wantPos:  winPoint{40, 0},
			wantSize: winPoint{1040, 1200},
		},
		{
			name:     "工作区等于整屏（任务栏自动隐藏）",
			monitor:  winRect{0, 0, 1920, 1080},
			work:     winRect{0, 0, 1920, 1080},
			wantPos:  winPoint{0, 0},
			wantSize: winPoint{1920, 1080},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pos, size := maximizedBounds(tc.monitor, tc.work)
			if pos != tc.wantPos || size != tc.wantSize {
				t.Fatalf("maximizedBounds = pos %+v size %+v，期望 pos %+v size %+v",
					pos, size, tc.wantPos, tc.wantSize)
			}
		})
	}
}

func TestTopResizeHitTest(t *testing.T) {
	rect := winRect{Left: 100, Top: 200, Right: 900, Bottom: 700}
	cases := []struct {
		name   string
		x, y   int32
		zoomed bool
		want   int32
	}{
		{"顶边中段", 500, 201, false, htTop},
		{"左上角", 105, 202, false, htTopLeft},
		{"右上角", 895, 202, false, htTopRight},
		{"顶边下沿以外", 500, 208, false, 0},
		{"窗口内部", 500, 400, false, 0},
		{"最大化不补热区", 500, 201, true, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := topResizeHitTest(rect, tc.x, tc.y, tc.zoomed); got != tc.want {
				t.Fatalf("topResizeHitTest = %d，期望 %d", got, tc.want)
			}
		})
	}
}

func TestAdjustNCCalcSizeRect(t *testing.T) {
	normal := winRect{Left: 108, Top: 106, Right: 1272, Bottom: 912}
	adjustNCCalcSizeRect(100, &normal, false)
	if normal.Top != 100 || normal.Left != 108 || normal.Bottom != 912 {
		t.Fatalf("非最大化应恢复 Top 消除顶边白线，实际 %+v", normal)
	}

	zoomed := winRect{Left: 0, Top: 8, Right: 1920, Bottom: 1040}
	adjustNCCalcSizeRect(-8, &zoomed, true)
	if zoomed.Top != 8 {
		t.Fatalf("最大化时应保留系统顶部内缩，实际 %+v", zoomed)
	}
}
