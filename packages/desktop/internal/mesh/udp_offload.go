package mesh

import (
	"fmt"
	"os"
	"strings"
)

// Linux UDP GSO/GRO 的跨平台约束与纯逻辑（对齐 MobiHop offload_linux.rs / batch.rs）。
//
// 真正调用内核 setsockopt / sendmsg / recvmsg 的实现分别在 udp_offload_linux.go 与
// udp_offload_other.go；本文件只放可在所有平台单测的校验与拆分逻辑。

const (
	// maxGSOFrames 是单次 GSO 聚合最多帧数（与 sendmmsg 64 槽上限一致）。
	maxGSOFrames = 64
	// maxGSOBytes 为 IP/UDP 头留出余量，避免聚合后超过 65507 触发 EMSGSIZE。
	maxGSOBytes = 65000
)

// meshEnvFlagEnabled 按顺序检查环境变量；"1"/"true"/"yes" 视为开启（大小写不敏感）。
// 上游开关为 MH_UDP_GSO / MH_UDP_GRO；CFPilot 同时接受 CFPILOT_ 前缀便于独立部署。
func meshEnvFlagEnabled(names ...string) bool {
	for _, name := range names {
		switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
		case "1", "true", "yes", "on":
			return true
		}
	}
	return false
}

func gsoRequested() bool { return meshEnvFlagEnabled("CFPILOT_UDP_GSO", "MH_UDP_GSO") }
func groRequested() bool { return meshEnvFlagEnabled("CFPILOT_UDP_GRO", "MH_UDP_GRO") }

// validateGSOBatch 校验一组帧长度能否用同一个 UDP_SEGMENT 分段值发送。
//
// 规则与上游 validate_gso_batch 一致：所有帧等长，或只有最后一帧更短；
// 单帧长度不得超过硬上限（CFPilot 的 MaxFrame 已是线速帧上限，即上游 MAX_FRAME + 32）。
func validateGSOBatch(lens []int, pmtuCap int) (uint16, bool) {
	if len(lens) < 2 {
		return 0, false
	}
	if len(lens) > maxGSOFrames {
		lens = lens[:maxGSOFrames]
	}
	hardCap := MaxFrame
	if pmtuCap > 0 && pmtuCap < hardCap {
		hardCap = pmtuCap
	}
	seg := lens[0]
	if seg <= 0 || seg > hardCap || seg > 0xffff {
		return 0, false
	}
	for i := 1; i < len(lens); i++ {
		l := lens[i]
		if l <= 0 || l > seg {
			return 0, false
		}
		if l < seg && i != len(lens)-1 {
			return 0, false
		}
	}
	return uint16(seg), true
}

// gsoPrefix 从一批帧中取出可一次性 GSO 发送的最长前缀。
// 返回分段长度与帧数；不足 2 帧或总字节超过 maxGSOBytes 时返回 0, 0。
func gsoPrefix(frames [][]byte) (seg, count int) {
	if len(frames) < 2 {
		return 0, 0
	}
	limit := len(frames)
	if limit > maxGSOFrames {
		limit = maxGSOFrames
	}
	lens := make([]int, 0, limit)
	total := 0
	for i := 0; i < limit; i++ {
		l := len(frames[i])
		if l == 0 {
			break
		}
		if i > 0 && total+l > maxGSOBytes {
			break
		}
		lens = append(lens, l)
		total += l
		if i > 0 && l < lens[0] {
			break
		}
		if i > 0 && l > lens[0] {
			// 不满足 GSO 等长/末帧更短规则：截到前一段（已经 append 的不能包含它）。
			lens = lens[:len(lens)-1]
			break
		}
	}
	seg16, ok := validateGSOBatch(lens, MaxFrame)
	if !ok {
		return 0, 0
	}
	return int(seg16), len(lens)
}

// splitGROPayload 把一个 GRO 合并数据报按 UDP_SEGMENT 报告的分段大小拆回原始帧。
// 与上游 split_gro_payload 一致：segSize 非法或数据报超过 MaxFrame 分段上限时返回错误。
func splitGROPayload(payload []byte, segSize int) ([][]byte, error) {
	if segSize <= 0 || segSize > MaxFrame {
		return nil, fmt.Errorf("mesh udp: GRO 分段大小非法: %d", segSize)
	}
	if len(payload) == 0 {
		return nil, nil
	}
	out := make([][]byte, 0, (len(payload)+segSize-1)/segSize)
	for off := 0; off < len(payload); off += segSize {
		end := off + segSize
		if end > len(payload) {
			end = len(payload)
		}
		out = append(out, payload[off:end])
	}
	return out, nil
}
