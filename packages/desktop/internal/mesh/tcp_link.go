package mesh

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"sync"
	"time"
)

// ErrLinkClosed 表示链路已被对端关闭（半关闭与整体关闭同义）。
//
// 上层见到它按「链路断开」处理：清理会话、交给选路层重连，不要当成帧错误重试。
var ErrLinkClosed = errors.New("mesh tcp: 链路已关闭")

// TcpLink 把一条 TCP 流适配为 PeerLink（对齐 MobiHop tcp.rs:30-142 的 TcpLink）。
//
// ## 为什么复用 32B 线速头分帧
//
// TCP 是字节流，必须显式分帧。这里**不引入额外私有分帧协议**：先读满 HeaderLen 字节，
// 由 Decode 校验 Magic / Version / Type / payload_len，再按 payload_len 读满载荷，
// 拼回一个完整帧。这样路由层、Session、Noise 握手都无需知道底层是 UDP 还是 TCP。
//
// ## 半连接与 EOF
//
// 对端关闭写端（半连接）或整条连接 EOF，统一映射为 ErrLinkClosed，
// 让上层按「链路断开」处理，不用区分 FIN / RST。
//
// ## 首帧窥探
//
// 监听侧接受连接后需要先读一帧判断 Header.src（不知道是谁连上来的），
// 再交给按 NodeID 建链路的上层。Peek 与 PushBack 配合保证这一帧不丢：
// 与 WSS 侧同一纪律，否则首帧（Register / Noise 握手帧）会永久丢失。
type TcpLink struct {
	baseLink

	conn net.Conn
	peer *net.TCPAddr

	recvMu  sync.Mutex // 串行化读，避免并发 Recv 把字节流读错位
	sendMu  sync.Mutex // 串行化写，避免两帧字节交错
	pending []byte     // Peek 之后放回的首帧（nil = 无）
	pendMu  sync.Mutex

	closeOnce sync.Once
	closeErr  error
	// done 在链路关闭时关闭，供上层等待「这条链路什么时候死」，
	// 不必轮询、更不能靠一次读去探测（那会把真正的帧吃掉）。
	done chan struct{}
}

const (
	// tcpDialTimeout 是主动拨号的连接超时。
	//
	// 不能依赖系统默认：不可达目标在部分平台上要等 21s 才返回，
	// 而这条链路位于启动路径上，会把整体启动拖到超时。
	tcpDialTimeout = 5 * time.Second
	// tcpPeekTimeout 是监听侧「读首帧识别来源」的等待上限。
	//
	// 连接已建立却迟迟不发帧，多半是误连 / 探测；超时即断开，避免占满接受队列。
	tcpPeekTimeout = 10 * time.Second
)

// DialTCPLink 主动连接对端并构造链路（对齐 tcp.rs:47 的 connect_timeout）。
func DialTCPLink(peer *net.TCPAddr) (*TcpLink, error) {
	return DialTCPLinkTimeout(peer, tcpDialTimeout)
}

// DialTCPLinkTimeout 带显式连接超时的主动拨号。timeout <= 0 时用默认值。
func DialTCPLinkTimeout(peer *net.TCPAddr, timeout time.Duration) (*TcpLink, error) {
	if peer == nil {
		return nil, errors.New("mesh tcp: 对端地址为空")
	}
	if timeout <= 0 {
		timeout = tcpDialTimeout
	}
	d := net.Dialer{Timeout: timeout}
	conn, err := d.Dial("tcp", peer.String())
	if err != nil {
		return nil, fmt.Errorf("mesh tcp: 连接 %s 失败: %w", peer, err)
	}
	return NewTCPLink(conn)
}

// NewTCPLink 从已建立的连接构造链路（监听侧接受后调用）。
func NewTCPLink(conn net.Conn) (*TcpLink, error) {
	if conn == nil {
		return nil, errors.New("mesh tcp: 连接为空")
	}
	// 隧道帧多为小包 / 交互包：不开 NODELAY 会被 Nagle 攒包，
	// 单次往返平白多出约 40ms，探测与握手的观感全毁在这一步。
	if tc, ok := conn.(*net.TCPConn); ok {
		if err := tc.SetNoDelay(true); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("mesh tcp: 设置 TCP_NODELAY 失败: %w", err)
		}
	}
	l := &TcpLink{conn: conn, done: make(chan struct{})}
	if a, ok := conn.RemoteAddr().(*net.TCPAddr); ok {
		l.peer = a
	}
	return l, nil
}

// PeekFrame 读一帧但不消费（暂存到内部队列，下一次 Recv 会先返回它）。
//
// 监听侧用它识别 Header.src：先知道是谁，才能把链路挂到对应的 Peer 上。
func (l *TcpLink) PeekFrame(ctx context.Context) (*Frame, error) {
	b, err := l.readFrame(ctx)
	if err != nil {
		return nil, err
	}
	f, err := Decode(b)
	if err != nil {
		return nil, err
	}
	l.pendMu.Lock()
	l.pending = b
	l.pendMu.Unlock()
	return f, nil
}

// PushBack 把已读出的帧放回队首，供下一次 Recv 消费。
//
// 只有一帧缓冲：帧必须按原顺序回放，多帧回填会打乱后续读取的期望。
func (l *TcpLink) PushBack(frame []byte) {
	if len(frame) == 0 {
		return
	}
	cp := make([]byte, len(frame))
	copy(cp, frame)
	l.pendMu.Lock()
	l.pending = cp // 覆盖：上层对一帧只窥探一次
	l.pendMu.Unlock()
}

func (l *TcpLink) Send(ctx context.Context, frame []byte) error {
	if len(frame) > MaxFrame {
		return fmt.Errorf("mesh tcp: 帧 %d 超过 %d", len(frame), MaxFrame)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	l.sendMu.Lock()
	defer l.sendMu.Unlock()
	// 一次 WriteAll：TCP 是字节流，拆成多次写只会增加小包数量。
	if _, err := l.conn.Write(frame); err != nil {
		return fmt.Errorf("mesh tcp: 发送失败: %w", err)
	}
	return nil
}

func (l *TcpLink) SendProbe(ctx context.Context, frame []byte) error { return l.Send(ctx, frame) }

func (l *TcpLink) Recv(ctx context.Context) ([]byte, error) {
	l.pendMu.Lock()
	if l.pending != nil {
		b := l.pending
		l.pending = nil
		l.pendMu.Unlock()
		return b, nil
	}
	l.pendMu.Unlock()
	return l.readFrame(ctx)
}

// readFrame 从字节流读出一个完整帧（先 32B 头，再按 payload_len 读载荷）。
func (l *TcpLink) readFrame(ctx context.Context) ([]byte, error) {
	l.recvMu.Lock()
	defer l.recvMu.Unlock()

	// ctx 到期要能中断阻塞读：用 SetReadDeadline 把 ctx 翻译成读超时，
	// 并在 ctx 结束时立即把 deadline 拨到过去，唤醒正在等待的 Read。
	if dl, ok := ctx.Deadline(); ok {
		_ = l.conn.SetReadDeadline(dl)
	} else {
		_ = l.conn.SetReadDeadline(time.Time{})
	}
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		select {
		case <-ctx.Done():
			_ = l.conn.SetReadDeadline(time.Unix(1, 0))
		case <-stop:
		}
	}()

	head := make([]byte, HeaderLen)
	if _, err := io.ReadFull(l.conn, head); err != nil {
		return nil, wrapTCPReadErr(err)
	}
	// 先校验头字段（magic / version / type / ttl / payload_len 越界）。
	// 校验通过后 payload_len 才可信，再按它读满载荷。
	//
	// 注意不能直接用 Decode(head)：它按 payload_len 校验「缓冲是否够长」，
	// 此刻载荷还没读，会被判 truncated。这里只需 headPayloadLen 的越界检查。
	if err := validateTCPHeader(head); err != nil {
		return nil, err
	}
	payloadLen := headerPayloadLen(head)
	if payloadLen == 0 {
		return head, nil
	}
	buf := make([]byte, HeaderLen+payloadLen)
	copy(buf, head)
	if _, err := io.ReadFull(l.conn, buf[HeaderLen:]); err != nil {
		return nil, wrapTCPReadErr(err)
	}
	return buf, nil
}

// validateTCPHeader 只校验 32B 头的字段合法性，不检查载荷是否已到齐。
//
// 字节流分帧的顺序是「先读头、校验、再按长度读载荷」，此时缓冲里只有头，
// 不能复用 Decode（它会按 payload_len 判 truncated）。校验项与 Decode 保持一致：
// magic / version（含 v1 保留字节）/ type / reserved flags / ttl / payload_len 上界。
func validateTCPHeader(head []byte) error {
	if len(head) < HeaderLen {
		return fmt.Errorf("%w: 需要 %d 字节，实际 %d", ErrTruncated, HeaderLen, len(head))
	}
	if head[0] != MagicByte {
		return fmt.Errorf("%w: magic=%#x", ErrInvalidMagic, head[0])
	}
	switch head[1] {
	case WireVersionV1:
		if head[5] != 0 {
			return fmt.Errorf("%w: reserved=%#x", ErrReservedField, head[5])
		}
	case WireVersionV2:
	default:
		return fmt.Errorf("%w: version=%#x", ErrInvalidVersion, head[1])
	}
	if !MsgType(head[2]).valid() {
		return fmt.Errorf("%w: type=%#x", ErrInvalidType, head[2])
	}
	if head[3]&FlagReserved != 0 {
		return fmt.Errorf("%w: flags=%#x", ErrInvalidFlags, head[3])
	}
	if head[4] > MaxTTL {
		return fmt.Errorf("%w: ttl=%d", ErrTtlOutOfRange, head[4])
	}
	if int(binary.BigEndian.Uint16(head[6:8])) > MaxPayload {
		return fmt.Errorf("%w: payload_len=%d", ErrOversized, binary.BigEndian.Uint16(head[6:8]))
	}
	return nil
}

// headerPayloadLen 从 32B 头读出 payload_len（buf[6:8]，大端）。
//
// 只做取值，不做校验：越界检查由 Decode 负责，调用方必须先 Decode 成功。
func headerPayloadLen(head []byte) int {
	if len(head) < HeaderLen {
		return 0
	}
	return int(binary.BigEndian.Uint16(head[6:8]))
}

// wrapTCPReadErr 把底层读错误归一成链路语义。
func wrapTCPReadErr(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF),
		errors.Is(err, net.ErrClosed):
		// 半连接与整体关闭同义：对端不再发帧了。
		return ErrLinkClosed
	}
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return context.DeadlineExceeded
	}
	return fmt.Errorf("mesh tcp: 读取失败: %w", err)
}

// PeerAddr 返回对端传输层地址。
//
// 接口约定返回 *net.UDPAddr；TCP 链路没有 UDP 地址，返回 nil 表示「无 UDP 对端」，
// 上层据此不做 UDP 失效清理。真实 TCP 地址用 TCPAddr() 取。
func (l *TcpLink) PeerAddr() *net.UDPAddr { return nil }

// TCPAddr 返回对端 TCP 地址（用于日志与去重）。
func (l *TcpLink) TCPAddr() *net.TCPAddr { return l.peer }

// IsRelayed 恒为 false：这是点对点 TCP 直连，不经中继。
func (l *TcpLink) IsRelayed() bool { return false }

func (l *TcpLink) Close() error {
	l.closeOnce.Do(func() {
		l.closeErr = l.conn.Close()
		close(l.done)
	})
	return l.closeErr
}

// Done 返回一个在链路关闭时关闭的 channel，用于等待链路失效。
//
// 不要用「读一次看报不报错」来判断存活：那会和其他读者抢同一批帧。
func (l *TcpLink) Done() <-chan struct{} { return l.done }
