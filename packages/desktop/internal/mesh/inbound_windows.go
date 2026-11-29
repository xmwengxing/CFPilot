//go:build windows

package mesh

import (
	"context"
	"encoding/base64"
	"log"
	"os"
	"strconv"
	"strings"
	"time"
)

// meshUDPRuleName 是数据面入站放行规则的固定名（幂等更新，不按端口分裂）。
const meshUDPRuleName = "CFPilot Mesh UDP Inbound"

// meshUDPRuleTimeout 是一次放行操作的上限：PowerShell 冷启动约 0.3~1s。
const meshUDPRuleTimeout = 8 * time.Second

// ensureMeshInboundUDP 为「本进程 + UDP 数据端口」幂等创建 Windows 入站放行规则。
//
// 为什么必须有：Windows 对未放行的入站 UDP 一律**静默丢弃**，而组网的数据面、
// 握手与打洞探测全部走这个 UDP 端口。没有规则时对端的每个包都进不来，
// 现象就是「两端都识别到地址、但在线/直连状态永远不动」——
// 打洞信令本身又依赖一条已建立的中继链路（punch_runtime.go 的 IsRelayed 判定），
// 于是没有中继时整条链路彻底停在等待对端。
//
// 需要管理员：meshd 以服务（SYSTEM）运行；桌面版直接启动时若没提权，只记一条日志。
func ensureMeshInboundUDP(ctx context.Context, port int) {
	if port <= 0 || port > 65535 {
		return
	}
	exe, err := os.Executable()
	if err != nil || strings.TrimSpace(exe) == "" {
		log.Printf("[mesh] 无法取得自身可执行文件路径，跳过入站放行：%v", err)
		return
	}
	script := meshInboundUDPRulePowerShell(windowsPowerShellLiteral(exe), port)
	ctx, cancel := context.WithTimeout(ctx, meshUDPRuleTimeout)
	defer cancel()
	out, err := runWindowsNetworkCommand(ctx, meshUDPRuleTimeout, windowsPowerShellPath,
		"-NoProfile", "-NonInteractive", "-Command", script)
	if err != nil {
		log.Printf("[mesh] 放行入站 UDP %d 失败（需管理员；对端将无法直连）：%v (%s)",
			port, err, strings.TrimSpace(string(out)))
	}
}

// meshInboundUDPRulePowerShell 返回幂等创建数据面入站规则的脚本。
// program 是 PowerShell 字符串表达式，端口来自本机监听（不含用户输入）。
func meshInboundUDPRulePowerShell(program string, port int) string {
	q := "\x27"
	name := q + meshUDPRuleName + q
	desc := q + "Allow inbound UDP to the CFPilot mesh data port" + q
	return "$ErrorActionPreference = " + q + "Stop" + q + "; " +
		"$program = " + program + "; $port = " + strconv.Itoa(port) + "; $name = " + name + "; " +
		"$rules = @(Get-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue); " +
		"$ok = $false; " +
		"foreach ($r in $rules) { " +
		"$app = @($r | Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue); " +
		"$pf = @($r | Get-NetFirewallPortFilter -ErrorAction SilentlyContinue); " +
		"if ($app.Count -eq 1 -and $pf.Count -eq 1 -and $app[0].Program -eq $program -and @($pf[0].LocalPort)[0] -eq $port " +
		"-and $r.Enabled -eq " + q + "True" + q + " -and $r.Action -eq " + q + "Allow" + q +
		" -and $r.Direction -eq " + q + "Inbound" + q + " -and $r.Profile -eq " + q + "Any" + q + ") { $ok = $true; break } }; " +
		"if (-not $ok) { " +
		"if ($rules.Count -gt 0) { Remove-NetFirewallRule -DisplayName $name -ErrorAction SilentlyContinue }; " +
		"New-NetFirewallRule -DisplayName $name -Description " + desc +
		" -Direction Inbound -Action Allow -Enabled True -Profile Any -Program $program -Protocol UDP -LocalPort $port | Out-Null }"
}

// windowsPowerShellLiteral 把任意字符串安全地写进 PowerShell 表达式。
// 走 base64 而不是转义：程序路径含中文 / 空格 / 引号时都能原样还原。
func windowsPowerShellLiteral(s string) string {
	encoded := base64.StdEncoding.EncodeToString([]byte(s))
	return "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(\x27" + encoded + "\x27))"
}

// removeMeshInboundUDP 删除入站规则（卸载流程用；失败只记日志）。
func removeMeshInboundUDP(ctx context.Context) {
	q := "\x27"
	script := "$ErrorActionPreference = " + q + "SilentlyContinue" + q +
		"; Remove-NetFirewallRule -DisplayName " + q + meshUDPRuleName + q
	ctx, cancel := context.WithTimeout(ctx, meshUDPRuleTimeout)
	defer cancel()
	if _, err := runWindowsNetworkCommand(ctx, meshUDPRuleTimeout, windowsPowerShellPath,
		"-NoProfile", "-NonInteractive", "-Command", script); err != nil {
		log.Printf("[mesh] 删除入站放行规则失败：%v", err)
	}
}