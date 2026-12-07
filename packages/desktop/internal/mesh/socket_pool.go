package mesh

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"
)

// 多 socket 生日悖论打洞池（对照 MobiHop `crates/mobihop-transport/src/socket_pool.rs`）。
//
// ## 为什么需要它
//
// 对称 NAT（尤其电信 / 移动的多核多池 CGNAT）下，单 socket 只会在 NAT 表上打开
// **1 个**外部端口映射；对端对每个目的端口又会重新分配映射。于是一端单 socket、
// 另一端限速洗牌扫描时，两端的外部端口是两个独立随机过程，单轮命中概率极低。
//
// 同时打开 K 个临时 socket 就能同时在 NAT 表上打开 K 个映射，把命中概率从
// O(1/N) 抬到 O(K/N) —— 这就是生日悖论打洞。
//
// ## 生命周期
//
// - 池持有期间每个 socket 各有一个后台收包任务。
// - 首个满足 matcher 的数据报触发移交：该 socket 退出收包循环，交给获胜链路独占收发。
// - 池释放（Close / defer）时中止剩余任务并关闭未获胜 socket，不留悬挂端口。

const (
	// maxPoolSockets 是池的硬上限：防止单节点耗尽系统临时端口或压爆家用路由器 NAT 表。
	maxPoolSockets = 84
	// poolSymToCone 是「本端对称 ↔ 对端锥形」建议 socket 数。
	poolSymToCone = 64
	// poolBothSym 是「双方都对称」建议 socket 数。
	poolBothSym = 32
	// poolDatagram 与 UdpHub 的单包接收缓冲区一致。
	poolDatagram = 65535
)

// PunchedSocket 是池中首个命中的获胜 socket。
type PunchedSocket struct {
	// Socket 是已脱离池收包循环的 UDP socket，可直接交给专用链路独占收发。
	Socket *net.UDPConn
	// LocalAddr 是本端临时监听地址。
	LocalAddr *net.UDPAddr
	// RemoteAddr 是对端真实直连源地址。
	RemoteAddr *net.UDPAddr
	// Payload 是触发命中的首包完整字节（供调用方解析 PunchProbe / PunchAck）。
	Payload []byte
}

// UdpSocketPool 是一组临时 IPv4 UDP socket（生日悖论打洞用）。
type UdpSocketPool struct {
	sockets []*net.UDPConn
	closing chan struct{}
	mu      sync.Mutex
	closed  bool
	done    chan struct{}
}

// bindPoolV4 绑定 count 个临时 IPv4 UDP socket 并开始监听。
//
// count 会被钳位到 1..maxPoolSockets。系统端口耗尽时按已绑定数量继续
// （只要至少成功绑定一个）；一个都绑不上才返回错误。
func bindPoolV4(count int) (*UdpSocketPool, error) {
	target := count
	if target < 1 {
		target = 1
	}
	if target > maxPoolSockets {
		target = maxPoolSockets
	}
	p := &UdpSocketPool{
		sockets: make([]*net.UDPConn, 0, target),
		closing: make(chan struct{}),
		done:    make(chan struct{}),
	}
	for i := 0; i < target; i++ {
		conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
		if err != nil {
			if len(p.sockets) == 0 {
				return nil, fmt.Errorf("mesh punch: 临时打洞 socket 绑定失败: %w", err)
			}
			break // 达到系统限制，按已绑定数量继续
		}
		p.sockets = append(p.sockets, conn)
	}
	return p, nil
}

// Len 返回池中 socket 数量。
func (p *UdpSocketPool) Len() int { return len(p.sockets) }

// Sockets 返回池中全部 socket（用于向每个 socket 发探测）。
func (p *UdpSocketPool) Sockets() []*net.UDPConn { return p.sockets }

// Run 并发监听所有 socket，并把首个满足 match 的数据报投递到 hits。
//
// 命中后该 socket 退出收包循环（不再读），读权完整交给获胜链路；
// 未命中的 socket 在池关闭时被中止。hits 有缓冲，不会阻塞收包。
func (p *UdpSocketPool) Run(ctx context.Context, match func(src *net.UDPAddr, payload []byte) bool, hits chan<- PunchedSocket) {
	for _, conn := range p.sockets {
		go p.serveOne(ctx, conn, match, hits)
	}
}

func (p *UdpSocketPool) serveOne(ctx context.Context, conn *net.UDPConn, match func(src *net.UDPAddr, payload []byte) bool, hits chan<- PunchedSocket) {
	buf := make([]byte, poolDatagram)
	for {
		select {
		case <-p.closing:
			return
		case <-ctx.Done():
			return
		default:
		}
		// 设置短读超时，让上面的退出信号能及时生效。
		_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		n, src, err := conn.ReadFromUDP(buf)
		if err != nil {
			if isTimeout(err) {
				continue
			}
			return // socket 已关闭
		}
		if n == 0 {
			continue
		}
		payload := make([]byte, n)
		copy(payload, buf[:n])
		if match != nil && !match(src, payload) {
			continue
		}
		local, _ := conn.LocalAddr().(*net.UDPAddr)
		select {
		case hits <- PunchedSocket{Socket: conn, LocalAddr: local, RemoteAddr: src, Payload: payload}:
		case <-p.closing:
		}
		return // 退出收包循环，把读权完整让给获胜链路
	}
}

// Close 关闭池中所有 socket（含已被移交给获胜链路的那个）。
//
// 池的生命周期与获胜链路一致：调用方应在专用链路关闭时一并调用。
func (p *UdpSocketPool) Close() error {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return nil
	}
	p.closed = true
	p.mu.Unlock()
	close(p.closing)
	var first error
	for _, conn := range p.sockets {
		if err := conn.Close(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// isTimeout 判断读取错误是否只是超时（超时不算 socket 失效）。
func isTimeout(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var ne net.Error
	if errors.As(err, &ne) {
		return ne.Timeout()
	}
	return false
}
