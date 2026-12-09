package server

// 单来源 / 多来源优选的接口级回归。
//
// 这里只走「自定义列表」这一路来源（清单拉取要真实网络，由
// fetchCandidateSources 的解析与合并单测覆盖）；重点验证：
//   · 只勾一路来源时能跑完整条链路，结果里带来源分组；
//   · 运行中点「停止优选」能真的中断，且不把半截结果当成功返回。

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

// waitScanResult 等一条 scan-result 事件，返回解析后的 payload。
func waitScanResult(t *testing.T, ch chan sseMessage, timeout time.Duration) map[string]any {
	t.Helper()
	deadline := time.After(timeout)
	for {
		select {
		case msg := <-ch:
			if msg.event != "scan-result" {
				continue
			}
			var payload map[string]any
			if err := json.Unmarshal(msg.data, &payload); err != nil {
				t.Fatalf("scan-result 不是合法 JSON：%v", err)
			}
			return payload
		case <-deadline:
			t.Fatalf("%v 内没有收到 scan-result", timeout)
		}
	}
}

// 只有一路「自定义列表」来源时，优选应完整跑完，并回传来源分组。
func TestScanRunSingleCustomSourceCompletes(t *testing.T) {
	t.Setenv("CFPILOT_CONFIG_DIR", t.TempDir())
	s, base := newTestServer(t)
	s.SetStore(newEmptyStore(t))
	cookie := loginCookie(t, s, base)
	ch := s.events.subscribe()
	defer s.events.unsubscribe(ch)

	code, body := postJSON(t, base+"/api/scan/run", cookie, map[string]any{
		"host":          "cf.example.com",
		"wsPath":        "/ws",
		"family":        "v4",
		"candidates":    "127.0.0.1",
		"sampleSources": false,
		"skipSpeed":     true,
		"top":           5,
	})
	if code != http.StatusOK || body["started"] != true {
		t.Fatalf("应启动扫描：code=%d body=%v", code, body)
	}
	if got, _ := body["candidates"].(float64); int(got) != 1 {
		t.Fatalf("应只有 1 个候选（未勾网段采样时不能追加采样），实际 %v", body["candidates"])
	}

	payload := waitScanResult(t, ch, 30*time.Second)
	if payload["ok"] != true {
		t.Fatalf("正常跑完应为 ok=true：%v", payload)
	}
	summaries, _ := payload["sourceSummaries"].([]any)
	if len(summaries) != 1 {
		t.Fatalf("只勾一路来源时应只回一组统计：%v", summaries)
	}
	group, _ := summaries[0].(map[string]any)
	if group["label"] != candidateSourceCustom || group["count"] != float64(1) {
		t.Fatalf("来源分组不对：%v", group)
	}
}

// 运行中点「停止优选」：探针中断，结果丢弃，界面收到 canceled 而不是成功结果。
func TestScanRunCancelDiscardsPartialResult(t *testing.T) {
	t.Setenv("CFPILOT_CONFIG_DIR", t.TempDir())
	s, base := newTestServer(t)
	s.SetStore(newEmptyStore(t))
	cookie := loginCookie(t, s, base)
	ch := s.events.subscribe()
	defer s.events.unsubscribe(ch)

	// 保留地址段：握手不会立刻失败，取消窗口稳定存在。
	lines := make([]string, 0, 200)
	for i := 1; i <= 200; i++ {
		lines = append(lines, fmt.Sprintf("192.0.2.%d", i))
	}
	code, body := postJSON(t, base+"/api/scan/run", cookie, map[string]any{
		"host":          "cf.example.com",
		"wsPath":        "/ws",
		"family":        "v4",
		"candidates":    strings.Join(lines, "\n"),
		"sampleSources": false,
		"skipSpeed":     true,
		"top":           5,
		"concurrency":   4,
		"tcpTimeoutMs":  30000,
	})
	if code != http.StatusOK || body["started"] != true {
		t.Fatalf("应启动扫描：code=%d body=%v", code, body)
	}

	cancelCode, cancelBody := postJSON(t, base+"/api/scan/cancel", cookie, map[string]any{})
	if cancelCode != http.StatusOK || cancelBody["ok"] != true {
		t.Fatalf("取消请求应被受理：code=%d body=%v", cancelCode, cancelBody)
	}

	payload := waitScanResult(t, ch, 20*time.Second)
	if payload["canceled"] != true || payload["ok"] != false {
		t.Fatalf("取消后应返回 canceled 且 ok=false：%v", payload)
	}
	if msg := str(payload["error"]); !strings.Contains(msg, "已停止") {
		t.Fatalf("取消提示应说明已停止，实际 %q", msg)
	}

	// 取消后不能再有第二个结果，也不应把这一轮写进历史。
	select {
	case msg := <-ch:
		if msg.event == "scan-result" {
			t.Fatalf("取消后不应再有 scan-result：%s", string(msg.data))
		}
	case <-time.After(500 * time.Millisecond):
	}
	sessions, err := s.historyStore().Load()
	if err == nil {
		for _, sess := range sessions {
			if sess.Host == "cf.example.com" {
				t.Fatalf("取消的这一轮不应写入历史：%+v", sess)
			}
		}
	}
}
