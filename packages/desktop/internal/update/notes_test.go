package update

import (
	"strings"
	"testing"
	"unicode/utf8"
)

// 发行说明不得在 2000 字节处被截断：一篇完整的「新增 / 修复 / 优化」
// 很容易超过这个长度，界面上就成了「说明显示不完整」。
func TestClampNotesKeepsReasonablyLongNotes(t *testing.T) {
	notes := strings.Repeat("· 修复了某个用户可见的问题\n", 400)
	if len(notes) <= 2000 {
		t.Fatalf("样例不足 2000 字节：%d", len(notes))
	}
	if got := clampNotes(notes); got != notes {
		t.Fatalf("上限以内的发行说明被截断：%d → %d 字节", len(notes), len(got))
	}
}

// 超长正文按上限截断，且必须落在 UTF-8 字符边界上，
// 否则界面上会显示替换字符。
func TestClampNotesCutsOnRuneBoundary(t *testing.T) {
	// 全中文：每个字 3 字节，20000 不是 3 的倍数，硬切必然切在字中间。
	notes := strings.Repeat("测", maxNotesBytes)
	got := clampNotes(notes)
	if len(got) > maxNotesBytes {
		t.Fatalf("截断后仍超上限：%d", len(got))
	}
	if !utf8.ValidString(got) {
		t.Fatal("截断后不是合法 UTF-8：查看说明会显示替换字符")
	}
	if maxNotesBytes-len(got) > 2 {
		t.Fatalf("为对齐字符边界回退过多：比上限少 %d 字节", maxNotesBytes-len(got))
	}
}

func TestClampNotesPassesThroughShortInput(t *testing.T) {
	short := "## 修复\n- 一条"
	if got := clampNotes(short); got != short {
		t.Fatalf("短正文被改动：%q", got)
	}
}
