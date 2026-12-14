package scan

// 清单预取 / 加载 / 优选合并要的是「原文」：不能带条件头。
//
// 用户实测：优选页勾选清单显示「0 个地址」，但数据源页「测试」解析出 2 条。
// 根因是来源配置里存了 ETag/LastModified，FetchSourceText 带上条件头后
// 上游回 304，Text 为空；数据源页测试显式清了条件头所以正常。
// 这里用本地服务器复现 304，并钉住 NoConditional 的修复口径。

import (
	"context"
	"io"
	"net/http"
	"strings"
	"testing"
)

// conditionalRoundTripper 模拟一个上游：带条件头就回 304，否则回清单正文。
// 用注入的 Client 拦截，避免真实网络与私网 SSRF 校验。
type conditionalRoundTripper struct{ body string }

func (rt conditionalRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	status := http.StatusOK
	text := rt.body
	if req.Header.Get("If-None-Match") != "" || req.Header.Get("If-Modified-Since") != "" {
		status = http.StatusNotModified
		text = ""
	}
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"text/plain"}},
		Body:       io.NopCloser(strings.NewReader(text)),
		Request:    req,
	}, nil
}

func TestFetchSourceTextNoConditionalGetsBodyOn304(t *testing.T) {
	const body = "162.159.198.1:8443#精选\n162.159.197.1:443#官方入口\n"
	client := &http.Client{Transport: conditionalRoundTripper{body: body}}
	src := SourceConfig{
		ID: "s1", Name: "测试清单", Type: "custom-url", URL: "https://public.example.com/mini.txt",
		ETag: `"abc"`, LastModified: "Wed, 21 Oct 2015 07:28:00 GMT",
	}

	// 默认（定时同步）：带条件头 → 304 → NotModified，Text 为空
	sync, err := FetchSourceText(context.Background(), src, SourceFetchOptions{Client: client})
	if err != nil {
		t.Fatal(err)
	}
	if !sync.NotModified || sync.Text != "" {
		t.Fatalf("同步路径应拿 304 空文本：%+v", sync)
	}

	// NoConditional（预取/加载/优选合并）：拿到正文
	raw, err := FetchSourceText(context.Background(), src, SourceFetchOptions{Client: client, NoConditional: true})
	if err != nil {
		t.Fatal(err)
	}
	if raw.NotModified || raw.Text != body {
		t.Fatalf("原文路径应拿到正文，实际 %+v", raw)
	}
	if got := len(ParseCandidateList(raw.Text)); got != 2 {
		t.Fatalf("正文应解析出 2 个地址，实际 %d", got)
	}
}
