package server

// 质量报告 / 质量检测系列接口的目标地址校验。
//
// 优选结果的节点地址**既可能是 IP，也可能是优选域名**（内置「域名·精选」
// 清单就是域名）。过去这四个接口统一用 net.ParseIP 校验，把域名全部拒绝，
// 用户点「质量报告 / 质量检测」就报「需要合法的 sessionId、IP 与端口」。
//
// 这里统一放宽到「合法 IP 或合法域名」：
//   - IP：net.ParseIP
//   - 域名：点分结构、每段只含字母数字与连字符、不含空白 / 控制字符
//     （与 scan 包的 isHostname 同口径，但不接纳不带点的裸主机名，
//     避免把「localhost」这类当成跨域目标）
//
// 拒绝空白 / 控制字符 / 超长，避免把畸形字符串塞进下游 DNS 与 URL 构造。

import (
	"net"
	"strings"
	"unicode"
)

func validQualityTarget(text string) bool {
	s := strings.TrimSpace(text)
	if s == "" || len(s) > 253 {
		return false
	}
	if net.ParseIP(s) != nil {
		return true
	}
	if strings.ContainsAny(s, " \t\r\n") {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) {
			return false
		}
	}
	// 域名必须至少两段且每段合法（字母数字起止，中间可含连字符）
	parts := strings.Split(s, ".")
	if len(parts) < 2 {
		return false
	}
	for _, part := range parts {
		if part == "" || len(part) > 63 {
			return false
		}
		for i, r := range part {
			ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-'
			if !ok || (r == '-' && (i == 0 || i == len(part)-1)) {
				return false
			}
		}
	}
	return true
}
