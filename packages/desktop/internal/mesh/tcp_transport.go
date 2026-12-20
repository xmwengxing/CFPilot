//go:build mesh

package mesh

import (
	"context"
	"fmt"
	"log"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"
)

// TCP 直连传输（对齐 MobiHop node.rs 的 tcp_listen 接入与 run_tcp_outbound_loop）。
//
// ## 与 UDP 的关系
//
// 这是一条**额外的可选通路**，不是替代：UDP 照常工作，TCP 只在配置了
// `TCPListen`（本机监听）或对端 `PeerConfig.TCP=true`（我方发起）时参与。
// 两端都用同一套 Noise IKpsk2 + 32B 帧，上层不需要区分承载。
//
// ## 什么时候有用
//
// 运营商对 UDP 限速、丢包或直接阻断时，TCP 往往还能通。代价是队头阻塞：
// 一个帧丢了会让后续帧一起等重传，所以只作回退，不做默认。
//
// ## 首帧识别
//
// 监听侧接受连接后并不知道是谁连上来的（握手前还没有 NodeID）。
// 因此先 PeekFrame 读一帧、取 Header.src，再按 NodeID 挂到 links 上，
// 并用 PushBack 把这一帧还给接收循环 —— 否则首帧（通常是握手帧）会丢，
// 表现为「TCP 连着但永远握不上手」。

// shortNodeID 返回日志用的短 NodeID（前 8 位十六进制）。
func shortNodeID(id NodeID) string {
	h := id.Hex()
	if len(h) > 8 {
		return h[:8]
	}
	return h
}

// tcpTransport 持有本机的 TCP 监听器与出站链路。
type tcpTransport struct {
	ln   net.Listener
	addr net.Addr

	mu     sync.Mutex
	closed bool
}

// startTCPListener 绑定并开始接受 TCP 直连。addr 为空时返回 (nil, nil) 表示未启用。
// 端口被占用或落入系统排除段时与 UDP 一样顺延到下一个可用端口。
func startTCPListener(addr string) (*tcpTransport, error) {
	addr = strings.TrimSpace(addr)
	if addr == "" {
		return nil, nil
	}
	host, portStr, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, fmt.Errorf("mesh tcp: 解析监听地址 %s 失败: %w", addr, err)
	}
	port, err := strconv.Atoi(portStr)
	if err != nil {
		return nil, fmt.Errorf("mesh tcp: 解析监听端口 %s 失败: %w", addr, err)
	}
	if host == "" {
		host = "0.0.0.0"
	}
	excluded := windowsExcludedPortRanges("tcp")
	candidates := listenPortCandidates(port, excluded)
	var firstErr error
	for _, p := range candidates {
		target := net.JoinHostPort(host, strconv.Itoa(p))
		ln, lerr := net.Listen("tcp", target)
		if lerr == nil {
			if port != 0 && p != port {
				log.Printf("[mesh] TCP 监听端口 %d 不可用（占用/系统排除），已顺延到 %d", port, p)
			}
			return &tcpTransport{ln: ln, addr: ln.Addr()}, nil
		}
		if firstErr == nil {
			firstErr = lerr
		}
	}
	if firstErr == nil {
		firstErr = net.ErrClosed
	}
	return nil, fmt.Errorf("mesh tcp: 监听 %s 失败: %w", addr, firstErr)
}

// Accept 接受一个连接并按首帧识别来源。
//
// 返回的 link 已经把首帧放回缓冲，调用方直接交给接收循环即可。
func (t *tcpTransport) Accept(ctx context.Context) (NodeID, *TcpLink, error) {
	type res struct {
		conn net.Conn
		err  error
	}
	ch := make(chan res, 1)
	go func() {
		c, err := t.ln.Accept()
		ch <- res{c, err}
	}()
	select {
	case <-ctx.Done():
		// Accept 没有 ctx：用一次短超时唤醒它，避免 goroutine 泄漏到进程结束。
		if tl, ok := t.ln.(*net.TCPListener); ok {
			_ = tl.SetDeadline(time.Now())
		}
		r := <-ch
		if r.conn != nil {
			_ = r.conn.Close()
		}
		return NodeID{}, nil, ctx.Err()
	case r := <-ch:
		if r.err != nil {
			return NodeID{}, nil, r.err
		}
		return t.adopt(ctx, r.conn)
	}
}

// adopt 读首帧认人，并把该帧放回链路缓冲。
func (t *tcpTransport) adopt(ctx context.Context, conn net.Conn) (NodeID, *TcpLink, error) {
	link, err := NewTCPLink(conn)
	if err != nil {
		return NodeID{}, nil, err
	}
	peekCtx, cancel := context.WithTimeout(ctx, tcpPeekTimeout)
	defer cancel()
	f, err := link.PeekFrame(peekCtx)
	if err != nil {
		_ = link.Close()
		return NodeID{}, nil, fmt.Errorf("mesh tcp: 读取首帧失败: %w", err)
	}
	return f.Src, link, nil
}

// Close 停止接受新连接（已建立的链路不受影响）。
func (t *tcpTransport) Close() error {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return nil
	}
	t.closed = true
	return t.ln.Close()
}

// tcpListenPort 返回实际监听端口（端口填 0 时由内核分配）。
func (t *tcpTransport) tcpListenPort() int {
	if t == nil {
		return 0
	}
	if a, ok := t.addr.(*net.TCPAddr); ok {
		return a.Port
	}
	return 0
}

// tcpListenAddr 返回实际监听地址（端口顺延后可能与配置值不同）。
func (t *tcpTransport) tcpListenAddr() string {
	if t == nil || t.addr == nil {
		return ""
	}
	return t.addr.String()
}

// tcpPeerDialer 负责为配置了 TCP 的对端维护一条长连接（对齐 run_tcp_outbound_loop）。
//
// 采用指数退避重连（1s → 10s）：对端没开 TCP 监听时不要打成秒级的连接风暴。
const (
	tcpBackoffMin = 1 * time.Second
	tcpBackoffMax = 10 * time.Second
)

// runTCPPeerLoop 为单个对端维护 TCP 直连，链路建立后交给 onLink 挂载。
//
// 链路断开后自动重连；ctx 结束时返回。
func (m *meshLifecycle) runTCPPeerLoop(ctx context.Context, peer PeerConfig, onLink func(NodeID, PeerLink)) {
	dialAddr, err := net.ResolveTCPAddr("tcp", peer.Addr)
	if err != nil {
		log.Printf("[mesh] 对端 %s 的 TCP 地址 %q 无法解析: %v", shortNodeID(peer.NodeID), peer.Addr, err)
		return
	}
	backoff := tcpBackoffMin
	for {
		if ctx.Err() != nil {
			return
		}
		link, err := DialTCPLinkTimeout(dialAddr, tcpDialTimeout)
		if err != nil {
			if m.cfg.Verbose {
				log.Printf("[mesh] 对端 %s TCP 连接失败（%s 后重试）: %v", shortNodeID(peer.NodeID), backoff, err)
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			if backoff *= 2; backoff > tcpBackoffMax {
				backoff = tcpBackoffMax
			}
			continue
		}
		backoff = tcpBackoffMin
		if m.cfg.Verbose {
			log.Printf("[mesh] 对端 %s 已建立 TCP 直连 %s", shortNodeID(peer.NodeID), dialAddr)
		}
		onLink(peer.NodeID, link)
		// 挂载后等它断开再重连。用 Done() 等待，绝不靠读探测（会吃掉真实帧）。
		select {
		case <-ctx.Done():
			_ = link.Close()
			return
		case <-link.Done():
		}
	}
}
