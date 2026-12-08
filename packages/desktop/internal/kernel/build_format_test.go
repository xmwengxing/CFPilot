package kernel

import "testing"

// TestExtractBuildStableFormat 锁定内核内容指纹的解析口径。
//
// 指纹只由**内核源码内容**决定（`src<内容哈希前8位>`）。
// 不能掺入 git 提交标识：那样每次应用发版都会让指纹变一次，
// 线上已部署的内核永远被判成「需要更新」，提示消不掉。
func TestExtractBuildStableFormat(t *testing.T) {
	// 当前格式：src + 8 位内容哈希
	if got := extractBuild(`var BUILD_VERSION = "src3002d279"`); got != "src3002d279" {
		t.Fatalf("应解出 src3002d279，实际 %q", got)
	}
	// 旧格式（<git短hash>-<源码哈希>）：存量线上产物还有这种，必须仍能解
	if got := extractBuild(`var BUILD_VERSION = "a946dfa-1f2e3d4c"`); got != "a946dfa-1f2e3d4c" {
		t.Fatalf("旧格式应继续可解，实际 %q", got)
	}
	// 纯数字旧格式
	if got := extractBuild(`var BUILD_VERSION = "202610251200"`); got != "202610251200" {
		t.Fatalf("纯数字格式应可解，实际 %q", got)
	}
	// 读不到就空串（绝不返回 unknown，否则界面显示「unknown ≠ xxx」）
	if got := extractBuild("nothing here"); got != "" {
		t.Fatalf("读不到时应返回空串，实际 %q", got)
	}
}
