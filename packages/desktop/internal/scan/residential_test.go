package scan

// 家宽候选解析与 ASN 判定单测（与 CLI residential.test.ts 同口径）。

import "testing"

func TestParseResidentialEntry(t *testing.T) {
	e, ok := ParseResidentialEntry("socks5://user:pass@us.example.com:1080")
	if !ok || e.Host != "us.example.com" || e.Port != 1080 || e.Username != "user" || e.Password != "pass" || e.Declared != "socks5" {
		t.Fatalf("SOCKS5 解析不对：%+v ok=%v", e, ok)
	}
	e, ok = ParseResidentialEntry("1.2.3.4:1080")
	if !ok || e.Declared != "" || e.Host != "1.2.3.4" {
		t.Fatalf("裸 host:port 解析不对：%+v", e)
	}
	e, ok = ParseResidentialEntry("socks5://[2001:db8::1]:1080")
	if !ok || e.Host != "2001:db8::1" {
		t.Fatalf("IPv6 解析不对：%+v", e)
	}
	for _, bad := range []string{"", "# comment", "1.2.3.4:99999", "https://1.2.3.4:443", "proxy.example.com"} {
		if _, ok := ParseResidentialEntry(bad); ok {
			t.Errorf("不应识别：%q", bad)
		}
	}
}

func TestFormatBackfillLine(t *testing.T) {
	e, _ := ParseResidentialEntry("[2001:db8::1]:1080")
	if got := FormatBackfillLine(e, "socks5"); got != "socks5://[2001:db8::1]:1080" {
		t.Errorf("IPv6 回填行不对：%q", got)
	}
	e, _ = ParseResidentialEntry("http://user:pass@1.2.3.4:8080")
	if got := FormatBackfillLine(e, "http"); got != "http://user:pass@1.2.3.4:8080" {
		t.Errorf("HTTP 回填行不对：%q", got)
	}
}

func TestResidentialAsnJudgement(t *testing.T) {
	isp := ParseAsnResponse([]byte(`{"company":{"type":"ISP","name":"X"},"location":{"country_code":"US"}}`))
	if isp.Type != "isp" || isp.Country != "US" || !IsResidentialAsn(isp) {
		t.Fatalf("isp 判定不对：%+v", isp)
	}
	hosting := ParseAsnResponse([]byte(`{"company":{"type":"hosting"}}`))
	if IsResidentialAsn(hosting) {
		t.Fatalf("hosting 不应算住宅：%+v", hosting)
	}
	if got := ParseAsnResponse([]byte(`not json`)); got.Type != "unknown" || IsResidentialAsn(got) {
		t.Fatalf("坏响应应归 unknown：%+v", got)
	}
}
