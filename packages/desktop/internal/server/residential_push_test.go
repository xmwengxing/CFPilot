package server

// 家宽优选入选行必须写入**链式代理**（proxyIp），不是反代入口池。
//
// 家宽候选是 SOCKS5/HTTP 落地代理：全部流量经它出去、出口即家宽 IP。
// 若误写 relayPool，只会在 CF 网段目标时被当 SNI 入口用，
// 其他流量根本不走这里，用户以为配了家宽其实没生效。

import (
	"net/http"
	"testing"
)

func TestResidentialPushWritesProxyIP(t *testing.T) {
	fake := &fakePanelSession{cfg: map[string]any{}}
	_, base, cookie := newRelayPushServer(t, fake)

	code, body := postJSON(t, base+"/api/residential/push-results", cookie, map[string]any{
		"ips":  []string{"socks5://user:pass@1.2.3.4:1080"},
		"mode": "overwrite",
	})
	if code != http.StatusOK || body["ok"] != true {
		t.Fatalf("应成功：code=%d body=%v", code, body)
	}
	// ⚠️ 必须是 proxyIp，不是 relayPool
	if _, ok := fake.patch["relayPool"]; ok {
		t.Fatalf("不应写 relayPool：%v", fake.patch)
	}
	got, ok := fake.patch["proxyIp"].(string)
	if !ok || got != "socks5://user:pass@1.2.3.4:1080" {
		t.Fatalf("应写入 proxyIp 原行，实际 %v", fake.patch)
	}
}

func TestResidentialPushIncrementalTruncatesAt20(t *testing.T) {
	fake := &fakePanelSession{cfg: map[string]any{"proxyIp": "socks5://old@9.9.9.9:1080"}}
	_, base, cookie := newRelayPushServer(t, fake)

	ips := make([]string, 0, 25)
	for i := 0; i < 25; i++ {
		ips = append(ips, "socks5://u:p@1.2.3.4:1080")
	}
	// 同一行重复会被 mergePool 去重；用不同端口造 25 条
	for i := range ips {
		ips[i] = "socks5://u:p@1.2.3.4:" + itoa(2000+i)
	}
	code, body := postJSON(t, base+"/api/residential/push-results", cookie, map[string]any{
		"ips": ips, "mode": "incremental",
	})
	if code != http.StatusOK || body["ok"] != true {
		t.Fatalf("应成功：code=%d body=%v", code, body)
	}
	got, _ := fake.patch["proxyIp"].(string)
	lines := splitPool(got)
	if len(lines) != 20 {
		t.Fatalf("链式代理上限 20 应截断，实际 %d 条：%q", len(lines), got)
	}
}
