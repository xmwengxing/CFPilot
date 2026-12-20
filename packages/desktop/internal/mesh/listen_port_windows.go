//go:build mesh && windows

package mesh

import (
	"os/exec"
	"strings"
)

// windowsExcludedPortRanges 读取 Windows 当前被系统保留的指定协议（udp/tcp）端口段。
// 非 Windows 平台返回空，调用方无需再判断 GOOS。
func windowsExcludedPortRanges(protocol string) [][2]uint16 {
	var out [][2]uint16
	for _, family := range []string{"ipv4", "ipv6"} {
		raw, err := exec.Command(
			"netsh", "interface", family, "show", "excludedportrange", "protocol="+protocol,
		).Output()
		if err != nil {
			continue
		}
		out = append(out, parseExcludedPortRanges(string(strings.ReplaceAll(string(raw), "\r\n", "\n")))...)
	}
	return out
}
