//go:build linux && (amd64 || arm64)

package mesh

import (
	"encoding/binary"
	"fmt"
	"net"
	"strconv"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// Linux UDP GSO/GRO 与 DF 套接字选项（对齐 MobiHop offload_linux.rs / pmtu.rs）。
//
// GSO/GRO 默认关闭，必须显式设置环境变量（见 udp_offload.go）才尝试启用；
// 内核不支持时静默回退到普通 sendto / recvmmsg，不改变协议语义。

const (
	solUDP          = 17
	udpSegmentOpt   = 103 // UDP_SEGMENT
	udpGROOpt       = 104 // UDP_GRO
	groRecvBufBytes = 65535
)

var gsoDisabled atomic.Bool

// udpGROFrame 是 GRO 合并数据报拆出的一帧（含来源地址）。
type udpGROFrame struct {
	addr *net.UDPAddr
	data []byte
}

// probeUDPOffloadCapabilities 在回环 socket 上探测当前内核是否接受 UDP_SEGMENT / UDP_GRO。
func probeUDPOffloadCapabilities() (gso, gro bool) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		return false, false
	}
	defer conn.Close()
	rc, err := conn.SyscallConn()
	if err != nil {
		return false, false
	}
	_ = rc.Control(func(fd uintptr) {
		if unix.SetsockoptInt(int(fd), solUDP, udpSegmentOpt, 1) == nil {
			gso = true
		}
		if unix.SetsockoptInt(int(fd), solUDP, udpGROOpt, 1) == nil {
			gro = true
		}
	})
	return gso, gro
}

// enableGROIfRequested 在显式开启时尝试对接收 socket 设置 UDP_GRO；失败返回 false 走普通批读。
func enableGROIfRequested(conn *net.UDPConn) bool {
	if conn == nil || !groRequested() {
		return false
	}
	rc, err := conn.SyscallConn()
	if err != nil {
		return false
	}
	enabled := false
	_ = rc.Control(func(fd uintptr) {
		if unix.SetsockoptInt(int(fd), solUDP, udpGROOpt, 1) == nil {
			enabled = true
		}
	})
	return enabled
}

// recvGROBatch 用一次 ReadMsgUDP 收一个（可能被 GRO 合并的）数据报，并拆成若干帧。
func recvGROBatch(conn *net.UDPConn, buf, cbuf []byte) ([]udpGROFrame, error) {
	n, oobn, _, addr, err := conn.ReadMsgUDP(buf, cbuf)
	if err != nil {
		return nil, err
	}
	if n <= 0 || addr == nil {
		return nil, nil
	}
	addr = canonicalAddr(addr)
	segSize := 0
	if oobn > 0 {
		msgs, err := syscall.ParseSocketControlMessage(cbuf[:oobn])
		if err != nil {
			return nil, err
		}
		for _, m := range msgs {
			if int(m.Header.Level) == solUDP && int(m.Header.Type) == udpGROOpt && len(m.Data) >= 2 {
				segSize = int(binary.NativeEndian.Uint16(m.Data[:2]))
				break
			}
		}
	}
	if segSize == 0 {
		return []udpGROFrame{{
			addr: addr,
			data: append([]byte(nil), buf[:n]...),
		}}, nil
	}
	parts, err := splitGROPayload(buf[:n], segSize)
	if err != nil {
		return nil, err
	}
	out := make([]udpGROFrame, 0, len(parts))
	for _, part := range parts {
		out = append(out, udpGROFrame{
			addr: addr,
			data: append([]byte(nil), part...),
		})
	}
	return out, nil
}

// sendGSOBatch 尝试把同一目的地址的连续帧用 UDP_SEGMENT 聚合发送。
//
// 返回值：
//   - attempted=false：未请求 / 内核不支持 / 批次不满足条件，调用方走普通逐帧发送；
//   - attempted=true, err=nil：已成功发出 sent 帧，其余帧由调用方继续单发；
//   - attempted=true, err!=nil：真实发送错误。
func sendGSOBatch(conn *net.UDPConn, socketIsV6 bool, frames [][]byte, dst *net.UDPAddr) (sent int, attempted bool, err error) {
	if conn == nil || dst == nil || !gsoRequested() || gsoDisabled.Load() || len(frames) < 2 {
		return 0, false, nil
	}
	seg, count := gsoPrefix(frames)
	if count < 2 || seg <= 0 {
		return 0, false, nil
	}
	sa, err := udpSockaddr(dst, socketIsV6)
	if err != nil {
		return 0, false, nil
	}
	total := 0
	for i := 0; i < count; i++ {
		total += len(frames[i])
	}
	payload := make([]byte, 0, total)
	for i := 0; i < count; i++ {
		payload = append(payload, frames[i]...)
	}
	oob := make([]byte, syscall.CmsgSpace(2))
	hdr := (*syscall.Cmsghdr)(unsafe.Pointer(&oob[0]))
	hdr.Level = solUDP
	hdr.Type = udpSegmentOpt
	hdr.SetLen(syscall.CmsgLen(2))
	binary.NativeEndian.PutUint16(oob[syscall.CmsgLen(0):], uint16(seg))

	rc, err := conn.SyscallConn()
	if err != nil {
		return 0, false, nil
	}
	var (
		written int
		opErr   error
	)
	err = rc.Write(func(fd uintptr) bool {
		opErr = nil
		n, e := unix.SendmsgN(int(fd), payload, oob, sa, unix.MSG_DONTWAIT)
		if e != nil {
			if e == unix.EAGAIN || e == unix.EWOULDBLOCK {
				return false
			}
			opErr = e
			return true
		}
		written = n
		return true
	})
	if err != nil {
		return 0, true, err
	}
	if opErr != nil {
		if opErr == unix.ENOPROTOOPT || opErr == unix.EOPNOTSUPP || opErr == unix.EIO || opErr == unix.EINVAL {
			gsoDisabled.Store(true)
			return 0, false, nil
		}
		return 0, true, opErr
	}
	if written != len(payload) {
		return 0, true, fmt.Errorf("mesh udp: GSO 部分写入 %d/%d", written, len(payload))
	}
	return count, true, nil
}

func udpSockaddr(dst *net.UDPAddr, socketIsV6 bool) (unix.Sockaddr, error) {
	if socketIsV6 {
		ip16 := dst.IP.To16()
		if ip16 == nil {
			return nil, fmt.Errorf("mesh udp: 非 IPv6 目标地址")
		}
		var addr [16]byte
		copy(addr[:], ip16)
		zoneID := uint32(0)
		if dst.Zone != "" {
			if ifi, err := net.InterfaceByName(dst.Zone); err == nil {
				zoneID = uint32(ifi.Index)
			} else if z, err := strconv.Atoi(dst.Zone); err == nil && z >= 0 {
				zoneID = uint32(z)
			}
		}
		return &unix.SockaddrInet6{Port: dst.Port, Addr: addr, ZoneId: zoneID}, nil
	}
	ip4 := dst.IP.To4()
	if ip4 == nil {
		return nil, fmt.Errorf("mesh udp: 非 IPv4 目标地址")
	}
	var addr [4]byte
	copy(addr[:], ip4)
	return &unix.SockaddrInet4{Port: dst.Port, Addr: addr}, nil
}

// setUDPDontFragment 在 Linux hub socket 上开启 PMTUDISC_DO（对齐上游 pmtu::set_dont_fragment）。
// 失败时由调用方降级为不分片探测不可用，不阻塞启动。
func setUDPDontFragment(conn *net.UDPConn) error {
	rc, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	local, ok := conn.LocalAddr().(*net.UDPAddr)
	isV6 := ok && local != nil && local.IP.To4() == nil
	var setErr error
	if err := rc.Control(func(fd uintptr) {
		if isV6 {
			if e := unix.SetsockoptInt(int(fd), unix.IPPROTO_IPV6, unix.IPV6_MTU_DISCOVER, unix.IPV6_PMTUDISC_DO); e != nil {
				setErr = e
			}
			return
		}
		if e := unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, unix.IP_MTU_DISCOVER, unix.IP_PMTUDISC_DO); e != nil {
			setErr = e
		}
	}); err != nil {
		return err
	}
	return setErr
}
