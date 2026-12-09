package server

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// 清单预取只计个数、不回原文：勾选来源后立刻能看到规模。

func TestSourcesPreviewRejectsEmptySelection(t *testing.T) {
	_, client, base := newSourcesAPIServer(t)
	code, body := sourcesRequest(t, client, http.MethodPost, base+"/api/sources/preview", `{"ids":[]}`)
	if code != 200 || body["ok"] != false {
		t.Fatalf("空选择应返回 ok=false：code=%d body=%v", code, body)
	}
}

func TestSourcesPreviewUnknownIDIsReported(t *testing.T) {
	_, client, base := newSourcesAPIServer(t)
	code, body := sourcesRequest(t, client, http.MethodPost, base+"/api/sources/preview", `{"ids":["no-such-source"]}`)
	if code != 200 {
		t.Fatalf("未知 ID 不应让接口报错：code=%d body=%v", code, body)
	}
	if body["ok"] != false {
		t.Fatalf("一份都没取到时 ok 应为 false：%v", body)
	}
	sources, ok := body["sources"].([]any)
	if !ok || len(sources) != 1 {
		t.Fatalf("应逐条返回来源结果：%v", body["sources"])
	}
	row, _ := sources[0].(map[string]any)
	if row["id"] != "no-such-source" || !strings.Contains(str(row["error"]), "不存在") {
		t.Fatalf("应说明来源不存在：%v", row)
	}
}

func TestSourcesPreviewRequiresSession(t *testing.T) {
	ts, _, _ := newSourcesAPIServer(t)
	res, err := http.Post(ts.URL+"/api/sources/preview", "application/json", strings.NewReader(`{"ids":["a"]}`))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("无会话应 401，实际 %d", res.StatusCode)
	}
}

// 解析口径与优选合并共用：注释、表头、重复行都只算一次。
func TestPreviewCandidateListCountsParsedAddresses(t *testing.T) {
	text := strings.Join([]string{
		"# 清单注释",
		"IP 地址,延迟",
		"104.16.1.1",
		"104.16.1.1",
		"104.17.2.2:443#香港",
		"[2606:4700::1]:443",
		"不是地址",
	}, "\n")
	got := previewCandidateList(text)
	if len(got) != 3 {
		t.Fatalf("应认出 3 个地址，实际 %d 个：%v", len(got), got)
	}
}

// 单份上限与优选合并一致：超长清单只数前 maxPreviewCandidateLines 行，
// 预取的个数才不会高于真正会测的候选数。
func TestPreviewCandidateListTruncates(t *testing.T) {
	var b strings.Builder
	for i := 0; i < maxPreviewCandidateLines+50; i++ {
		b.WriteString(fmt.Sprintf("10.0.%d.%d\n", i/250, i%250))
	}
	if got := len(previewCandidateList(b.String())); got != maxPreviewCandidateLines {
		t.Fatalf("超过单份上限时应只数 %d 个，实际 %d", maxPreviewCandidateLines, got)
	}
}
