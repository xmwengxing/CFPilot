//go:build windows

package mesh

import (
	"encoding/base64"
	"strings"
	"testing"
)

func TestMeshInboundUDPRulePowerShell(t *testing.T) {
	exe := `D:\网络通信\CFPilot-Mesh\cfpilot-meshd.exe`
	encoded := base64.StdEncoding.EncodeToString([]byte(exe))
	script := meshInboundUDPRulePowerShell(windowsPowerShellLiteral(exe), 51820)
	for _, want := range []string{
		"[Convert]::FromBase64String('" + encoded + "')",
		"$port = 51820",
		"$name = '" + meshUDPRuleName + "'",
		"-DisplayName $name",
		"-Direction Inbound",
		"-Action Allow",
		"-Protocol UDP",
		"-LocalPort $port",
		"-Program $program",
		"-Profile Any",
		"Remove-NetFirewallRule",
	} {
		if !strings.Contains(script, want) {
			t.Fatalf("script missing %q: %s", want, script)
		}
	}
	if strings.Contains(script, exe) {
		t.Fatalf("脚本不应出现未编码的路径: %s", script)
	}
	if strings.Contains(script, "-InterfaceAlias") {
		t.Fatalf("数据面放行不能绑接口别名（TUN 规则另有实现）: %s", script)
	}
}