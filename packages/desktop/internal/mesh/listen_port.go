//go:build mesh

package mesh

import (
	"log"
	"net"
	"strconv"
	"strings"
)

// listenPortScanLimit 是监听端口顺延时最多尝试的端口号跨度。
//
// 对齐 MobiHop：Windows 的 Hyper-V / WinNAT 会按连续区间保留动态端口
// （常见连续 200 个），旧实现只靠绑定失败重试会反复撞在排除段里；
// 先读取系统排除段并跳过，最多顺延 4096 个端口。
const listenPortScanLimit = 4096

// parseExcludedPortRanges 解析 netsh 输出中的「起始端口 结束端口」行。
// 表头、中文/英文标题与带 `*` 标记的行都会被忽略。
func parseExcludedPortRanges(text string) [][2]uint16 {
	var out [][2]uint16
	for _, line := range strings.Split(text, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		start, err1 := strconv.Atoi(fields[0])
		end, err2 := strconv.Atoi(fields[1])
		if err1 != nil || err2 != nil {
			continue
		}
		if start > 0 && end >= start && start <= 65535 && end <= 65535 {
			out = append(out, [2]uint16{uint16(start), uint16(end)})
		}
	}
	return out
}

func portExcluded(port int, excluded [][2]uint16) bool {
	if port <= 0 || port > 65535 {
		return false
	}
	p := uint16(port)
	for _, r := range excluded {
		if p >= r[0] && p <= r[1] {
			return true
		}
	}
	return false
}

// listenPortCandidates 生成监听端口候选：配置端口优先，随后向上顺延并跳过系统排除段。
// 端口 0 由内核分配，不做顺延。
func listenPortCandidates(basePort int, excluded [][2]uint16) []int {
	if basePort <= 0 || basePort > 65535 {
		return []int{basePort}
	}
	out := make([]int, 0, listenPortScanLimit+1)
	out = append(out, basePort)
	for off := 1; off <= listenPortScanLimit; off++ {
		p := basePort + off
		if p > 65535 {
			break
		}
		if portExcluded(p, excluded) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// listenAddrWithPort 把配置监听地址中的端口替换为实际端口，主机部分保持不变。
func listenAddrWithPort(configured string, port int) string {
	configured = strings.TrimSpace(configured)
	if configured == "" || port <= 0 || port > 65535 {
		return configured
	}
	host, _, err := net.SplitHostPort(configured)
	if err != nil {
		return configured
	}
	if host == "" {
		host = "0.0.0.0"
	}
	return net.JoinHostPort(host, strconv.Itoa(port))
}

// bindMeshUDPHub 绑定 UDP hub；端口被占用或落入系统排除段时顺延到下一个可用端口。
func bindMeshUDPHub(bindAddr string, dualStack bool) (*UdpHub, error) {
	addr, err := net.ResolveUDPAddr("udp", bindAddr)
	if err != nil {
		return nil, err
	}
	excluded := windowsExcludedPortRanges("udp")
	candidates := listenPortCandidates(addr.Port, excluded)
	var firstErr error
	for _, port := range candidates {
		candidate := *addr
		candidate.Port = port
		hub, berr := NewUdpHubWithDual(candidate.String(), dualStack, nil)
		if berr == nil {
			if addr.Port != 0 && port != addr.Port {
				log.Printf("[mesh] UDP 监听端口 %d 不可用（占用/系统排除），已顺延到 %d；后续宣告以实际端口为准",
					addr.Port, port)
			}
			return hub, nil
		}
		if firstErr == nil {
			firstErr = berr
		}
	}
	if firstErr == nil {
		firstErr = net.ErrClosed
	}
	return nil, firstErr
}
