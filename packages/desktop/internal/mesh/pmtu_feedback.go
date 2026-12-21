package mesh

import (
	"encoding/binary"
	"net"
)

// Phase 1 数据面反馈：巨包 → 本机注入 ICMP PTB；TCP SYN/SYN-ACK → MSS 钳制
// （对齐 MobiHop pmtu_feedback.rs）。

// OutboundExceedsPMTU 报告出站 IP 包是否超过有效内层 MTU 且不允许分片。
// IPv4 仅 DF=1 时依赖 PTB；IPv6 节点自身不分片，一律视为需要反馈。
func OutboundExceedsPMTU(packet []byte, effectiveMTU uint16) bool {
	if len(packet) == 0 || effectiveMTU == 0 {
		return false
	}
	switch packet[0] >> 4 {
	case 4:
		if len(packet) < 20 {
			return false
		}
		df := packet[6]&0x40 != 0
		total := int(binary.BigEndian.Uint16(packet[2:4]))
		return df && total > int(effectiveMTU)
	case 6:
		return len(packet) > int(effectiveMTU)
	default:
		return false
	}
}

// BuildPTBForPacket 按越界出站包生成应写回 TUN 的 ICMPv4/v6 分组过大报文。
// 生成失败（包非法）返回 nil。
func BuildPTBForPacket(original []byte, effectiveMTU uint16) []byte {
	if len(original) < 20 || effectiveMTU == 0 {
		return nil
	}
	switch original[0] >> 4 {
	case 4:
		return buildICMPv4PTB(original, effectiveMTU)
	case 6:
		if len(original) < 40 {
			return nil
		}
		return buildICMPv6PTB(original, effectiveMTU)
	default:
		return nil
	}
}

func buildICMPv4PTB(orig []byte, mtu uint16) []byte {
	ihl := int(orig[0]&0x0f) * 4
	if ihl < 20 || len(orig) < ihl {
		return nil
	}
	origLen := int(binary.BigEndian.Uint16(orig[2:4]))
	if origLen < ihl {
		origLen = len(orig)
	}
	quotedLen := ihl + 8
	if quotedLen > origLen {
		quotedLen = origLen
	}
	if quotedLen > len(orig) {
		quotedLen = len(orig)
	}
	icmp := make([]byte, 8+quotedLen)
	icmp[0] = 3 // Destination Unreachable
	icmp[1] = 4 // Fragmentation Needed and DF set
	// RFC 1191：unused(2B) + next-hop MTU(2B)
	binary.BigEndian.PutUint16(icmp[6:8], mtu)
	copy(icmp[8:], orig[:quotedLen])
	icmpChecksum(icmp)

	total := 20 + len(icmp)
	out := make([]byte, total)
	out[0] = 0x45
	binary.BigEndian.PutUint16(out[2:4], uint16(total))
	out[8] = 64
	out[9] = 1                    // ICMP
	copy(out[12:16], orig[16:20]) // src = original dst
	copy(out[16:20], orig[12:16]) // dst = original src
	binary.BigEndian.PutUint16(out[10:12], ipv4HeaderChecksum(out[:20]))
	copy(out[20:], icmp)
	return out
}

func buildICMPv6PTB(orig []byte, mtu uint16) []byte {
	quotedLen := len(orig)
	if quotedLen > 1232 {
		quotedLen = 1232
	}
	icmp := make([]byte, 8+quotedLen)
	icmp[0] = 2 // Packet Too Big
	icmp[1] = 0
	binary.BigEndian.PutUint32(icmp[4:8], uint32(mtu))
	copy(icmp[8:], orig[:quotedLen])
	icmpv6Checksum(icmp, orig[16:32], orig[8:24]) // src=orig dst, dst=orig src

	out := make([]byte, 40+len(icmp))
	out[0] = 0x60
	binary.BigEndian.PutUint16(out[4:6], uint16(len(icmp)))
	out[6] = 58 // ICMPv6
	out[7] = 64
	copy(out[8:24], orig[24:40]) // src = original dst
	copy(out[24:40], orig[8:24]) // dst = original src
	copy(out[40:], icmp)
	return out
}

func ipv4HeaderChecksum(h []byte) uint16 {
	var sum uint32
	for i := 0; i+1 < len(h); i += 2 {
		sum += uint32(h[i])<<8 | uint32(h[i+1])
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	return ^uint16(sum)
}

func icmpChecksum(b []byte) {
	b[2], b[3] = 0, 0
	var sum uint32
	for i := 0; i+1 < len(b); i += 2 {
		sum += uint32(b[i])<<8 | uint32(b[i+1])
	}
	if len(b)%2 == 1 {
		sum += uint32(b[len(b)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	binary.BigEndian.PutUint16(b[2:4], ^uint16(sum))
}

func icmpv6Checksum(icmp, src, dst []byte) {
	icmp[2], icmp[3] = 0, 0
	var sum uint32
	add := func(b []byte) {
		for i := 0; i+1 < len(b); i += 2 {
			sum += uint32(b[i])<<8 | uint32(b[i+1])
		}
		if len(b)%2 == 1 {
			sum += uint32(b[len(b)-1]) << 8
		}
	}
	add(src)
	add(dst)
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(icmp)))
	sum += uint32(lenBuf[0])<<24 | uint32(lenBuf[1])<<16 | uint32(lenBuf[2])<<8 | uint32(lenBuf[3])
	// next header = 58 (0x003a)
	sum += 58
	add(icmp)
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	binary.BigEndian.PutUint16(icmp[2:4], ^uint16(sum))
}

func transportChecksumIPv4(packet []byte, proto byte, l4Start int) {
	total := int(binary.BigEndian.Uint16(packet[2:4]))
	if l4Start < 20 || total <= l4Start || total > len(packet) {
		return
	}
	l4 := packet[l4Start:total]
	// 先把校验和字段清零
	switch proto {
	case 6:
		if len(l4) < 20 {
			return
		}
		l4[16], l4[17] = 0, 0
	case 17:
		if len(l4) < 8 {
			return
		}
		l4[6], l4[7] = 0, 0
	}
	var sum uint32
	for i := 0; i < 12; i += 2 {
		sum += uint32(packet[12+i])<<8 | uint32(packet[13+i])
	}
	sum += uint32(proto)
	sum += uint32(len(l4))
	for i := 0; i+1 < len(l4); i += 2 {
		sum += uint32(l4[i])<<8 | uint32(l4[i+1])
	}
	if len(l4)%2 == 1 {
		sum += uint32(l4[len(l4)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	csum := ^uint16(sum)
	if proto == 6 {
		binary.BigEndian.PutUint16(l4[16:18], csum)
	} else {
		binary.BigEndian.PutUint16(l4[6:8], csum)
	}
}

func transportChecksumIPv6(packet []byte, proto byte, l4Start int) {
	if len(packet) <= l4Start {
		return
	}
	l4 := packet[l4Start:]
	switch proto {
	case 6:
		if len(l4) < 20 {
			return
		}
		l4[16], l4[17] = 0, 0
	case 17:
		if len(l4) < 8 {
			return
		}
		l4[6], l4[7] = 0, 0
	}
	var sum uint32
	for i := 0; i < 16; i += 2 {
		sum += uint32(packet[8+i])<<8 | uint32(packet[9+i])
		sum += uint32(packet[24+i])<<8 | uint32(packet[25+i])
	}
	l := uint32(len(l4))
	sum += l>>16 + (l & 0xffff) + uint32(proto)
	for i := 0; i+1 < len(l4); i += 2 {
		sum += uint32(l4[i])<<8 | uint32(l4[i+1])
	}
	if len(l4)%2 == 1 {
		sum += uint32(l4[len(l4)-1]) << 8
	}
	for sum>>16 != 0 {
		sum = (sum & 0xffff) + (sum >> 16)
	}
	csum := ^uint16(sum)
	if proto == 6 {
		binary.BigEndian.PutUint16(l4[16:18], csum)
	} else {
		binary.BigEndian.PutUint16(l4[6:8], csum)
	}
}

// ClampTCPMSS 就地把 TCP SYN/SYN-ACK 的 MSS 选项钳制到不超过 mss（有效 MTU 推导值），
// 并重算校验和。返回 (包, 是否修改)。
func ClampTCPMSS(packet []byte, mss uint16) ([]byte, bool) {
	if len(packet) < 40 || mss == 0 {
		return packet, false
	}
	var l4Start int
	var proto byte
	var isV4 bool
	switch packet[0] >> 4 {
	case 4:
		isV4 = true
		ihl := int(packet[0]&0x0f) * 4
		if ihl < 20 || len(packet) < ihl+20 {
			return packet, false
		}
		proto = packet[9]
		l4Start = ihl
	case 6:
		proto = packet[6]
		l4Start = 40
	default:
		return packet, false
	}
	if proto != 6 {
		return packet, false
	}
	tcp := packet[l4Start:]
	tcpLen := len(tcp)
	if isV4 {
		total := int(binary.BigEndian.Uint16(packet[2:4]))
		if total < l4Start+20 || total > len(packet) {
			return packet, false
		}
		tcpLen = total - l4Start
		tcp = packet[l4Start:total]
	}
	flags := tcp[13]
	// 仅 SYN（含 SYN-ACK）携带 MSS；非 SYN 包不改。
	if flags&0x02 == 0 {
		return packet, false
	}
	dataOff := int(tcp[12]>>4) * 4
	if dataOff < 20 || dataOff > tcpLen {
		return packet, false
	}
	changed := false
	for i := 20; i < dataOff; {
		if i+1 >= dataOff {
			break
		}
		kind := tcp[i]
		if kind == 0 {
			break
		}
		if kind == 1 {
			i++
			continue
		}
		if i+1 >= dataOff {
			break
		}
		l := int(tcp[i+1])
		if l < 2 || i+l > dataOff {
			break
		}
		if kind == 2 && l == 4 {
			cur := binary.BigEndian.Uint16(tcp[i+2 : i+4])
			if cur > mss {
				binary.BigEndian.PutUint16(tcp[i+2:i+4], mss)
				changed = true
			}
		}
		i += l
	}
	if !changed {
		return packet, false
	}
	if isV4 {
		transportChecksumIPv4(packet, 6, l4Start)
	} else {
		transportChecksumIPv6(packet, 6, l4Start)
	}
	return packet, true
}

// MSSForMTU 由内层有效 MTU 推导 TCP MSS（IPv4: -40，IPv6: -60）。
func MSSForMTU(effectiveMTU uint16, ipv6 bool) uint16 {
	overhead := uint16(40)
	if ipv6 {
		overhead = 60
	}
	if effectiveMTU <= overhead {
		return 0
	}
	return effectiveMTU - overhead
}

// ApplyOutboundPMTUFeedback 对发往 dst 的 IP 包做 PMTU 反馈：
//   - 超过 effectiveMTU 且不可分片 → 返回 PTB 包（应写回 TUN，原包丢弃）；
//   - 否则若为 TCP SYN/SYN-ACK 且开启 MSS 钳制 → 原地钳制。
//
// 返回 (待写回 TUN 的 PTB 或 nil, 是否放行原包, 是否发生 MSS 钳制)。
func ApplyOutboundPMTUFeedback(packet []byte, effectiveMTU uint16, mssClamp bool) (ptb []byte, allow bool, clamped bool) {
	if effectiveMTU > 0 && OutboundExceedsPMTU(packet, effectiveMTU) {
		return BuildPTBForPacket(packet, effectiveMTU), false, false
	}
	if mssClamp && effectiveMTU > 0 {
		ipv6 := len(packet) > 0 && packet[0]>>4 == 6
		if mss := MSSForMTU(effectiveMTU, ipv6); mss > 0 {
			_, clamped = ClampTCPMSS(packet, mss)
		}
	}
	return nil, true, clamped
}

// PeerIPFamilyOfPacket 返回包地址族（用于日志/测试）。
func PacketFamily(packet []byte) string {
	if len(packet) == 0 {
		return ""
	}
	switch packet[0] >> 4 {
	case 4:
		return "v4"
	case 6:
		return "v6"
	}
	return ""
}

// Unused import guard for net in older Go versions.
var _ = net.IPv4len
