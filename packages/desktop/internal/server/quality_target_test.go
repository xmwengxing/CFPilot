package server

// 质量报告 / 质量检测必须接受域名形态的优选节点。
//
// 用户实测：用「域名·精选」清单优选后，点质量报告 / 质量检测报
// 「需要合法的 sessionId、IP 与端口」—— 四个接口统一用 net.ParseIP 校验，
// 把域名节点全部拒绝。优选结果里 IP 与域名都是合法形态。

import "testing"

func TestValidQualityTarget(t *testing.T) {
	ok := []string{
		"1.2.3.4",               // IPv4
		"2606:4700::1",          // IPv6
		"www.decathlon.com",     // 域名（用户场景）
		"cloudflare.182682.xyz", // 多级域名
		"saas.sin.fan",          // 优选域名
		"a-b.example.com",       // 带连字符
	}
	for _, s := range ok {
		if !validQualityTarget(s) {
			t.Errorf("应接受 %q", s)
		}
	}
	bad := []string{
		"", "   ", "localhost", // 空 / 裸主机名
		"bad host", "a b.com", // 空白
		"-bad.example.com", "bad-.com", // 非法连字符
		"example..com", ".example.com", // 空标签
		"host with space.example", // 空格
		"1.2.3.4:443",             // IP 带端口（端口应单独字段传）
		"example.com:443",         // 域名带端口
	}
	for _, s := range bad {
		if validQualityTarget(s) {
			t.Errorf("应拒绝 %q", s)
		}
	}
}
