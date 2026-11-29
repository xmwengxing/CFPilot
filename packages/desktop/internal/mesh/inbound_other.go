//go:build !windows

package mesh

import "context"

// ensureMeshInboundUDP 在非 Windows 平台是空操作：
// 组网数据面端口由用户自己的防火墙 / 安全组放行（文档已写明）。
func ensureMeshInboundUDP(context.Context, int) {}

// removeMeshInboundUDP 在非 Windows 平台是空操作。
func removeMeshInboundUDP(context.Context) {}