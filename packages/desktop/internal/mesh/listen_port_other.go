//go:build mesh && !windows

package mesh

// windowsExcludedPortRanges 在非 Windows 平台没有系统端口排除段。
func windowsExcludedPortRanges(string) [][2]uint16 { return nil }
