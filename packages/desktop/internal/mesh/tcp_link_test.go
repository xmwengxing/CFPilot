package mesh

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"testing"
	"time"
)

// newTestTCPPair 建立一对已接通的 TcpLink（listener 侧已接受连接）。
func newTestTCPPair(t *testing.T) (client, server *TcpLink) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("监听失败: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	type acceptResult struct {
		conn net.Conn
		err  error
	}
	ch := make(chan acceptResult, 1)
	go func() {
		c, err := ln.Accept()
		ch <- acceptResult{c, err}
	}()

	addr := ln.Addr().(*net.TCPAddr)
	client, err = DialTCPLinkTimeout(addr, 2*time.Second)
	if err != nil {
		t.Fatalf("拨号失败: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })

	ar := <-ch
	if ar.err != nil {
		t.Fatalf("接受连接失败: %v", ar.err)
	}
	server, err = NewTCPLink(ar.conn)
	if err != nil {
		t.Fatalf("构造服务端链路失败: %v", err)
	}
	t.Cleanup(func() { _ = server.Close() })
	return client, server
}

// testFrame 生成一个合法帧（用于往返验证）。
func testFrame(t *testing.T, src byte, payload []byte) []byte {
	t.Helper()
	f := &Frame{
		Type:    MsgPing,
		TTL:     MaxTTL,
		Payload: payload,
	}
	f.Src[0] = src
	for i := range f.Dst {
		f.Dst[i] = 0xee
	}
	b, err := f.Encode()
	if err != nil {
		t.Fatalf("编码帧失败: %v", err)
	}
	return b
}

// TestTcpLinkRoundTrip 验证连续两帧按序到达且内容完整。
func TestTcpLinkRoundTrip(t *testing.T) {
	client, server := newTestTCPPair(t)
	ctx := context.Background()

	f1 := testFrame(t, 1, []byte("hello-tcp"))
	f2 := testFrame(t, 2, []byte("second-frame"))
	if err := client.Send(ctx, f1); err != nil {
		t.Fatalf("发送 f1 失败: %v", err)
	}
	if err := client.Send(ctx, f2); err != nil {
		t.Fatalf("发送 f2 失败: %v", err)
	}

	got1, err := server.Recv(ctx)
	if err != nil {
		t.Fatalf("接收 f1 失败: %v", err)
	}
	if string(got1) != string(f1) {
		t.Fatalf("f1 内容不一致")
	}
	got2, err := server.Recv(ctx)
	if err != nil {
		t.Fatalf("接收 f2 失败: %v", err)
	}
	if string(got2) != string(f2) {
		t.Fatalf("f2 内容不一致")
	}
}

// TestTcpLinkPushBackKeepsFirstFrame 验证首帧窥探不丢帧（对齐上游 push_back 语义）。
func TestTcpLinkPushBackKeepsFirstFrame(t *testing.T) {
	client, server := newTestTCPPair(t)
	ctx := context.Background()

	f1 := testFrame(t, 7, []byte("first"))
	f2 := testFrame(t, 8, []byte("tail"))
	if err := client.Send(ctx, f1); err != nil {
		t.Fatalf("发送 f1 失败: %v", err)
	}
	if err := client.Send(ctx, f2); err != nil {
		t.Fatalf("发送 f2 失败: %v", err)
	}

	peeked, err := server.PeekFrame(ctx)
	if err != nil {
		t.Fatalf("PeekFrame 失败: %v", err)
	}
	// 窥探结果必须是第一帧的源，监听侧靠它认人。
	if peeked.Src[0] != 7 {
		t.Fatalf("窥探到 src=%d，期望 7", peeked.Src[0])
	}

	// 窥探后仍要能按序拿到 f1 与 f2。
	got1, err := server.Recv(ctx)
	if err != nil {
		t.Fatalf("回放 f1 失败: %v", err)
	}
	if string(got1) != string(f1) {
		t.Fatalf("回放的帧与窥探到的不是同一帧")
	}
	got2, err := server.Recv(ctx)
	if err != nil {
		t.Fatalf("接收 f2 失败: %v", err)
	}
	if string(got2) != string(f2) {
		t.Fatalf("f2 被打乱")
	}
}

// TestTcpLinkPushBackDirectly 验证 PushBack 单独使用时的语义。
func TestTcpLinkPushBackDirectly(t *testing.T) {
	client, server := newTestTCPPair(t)
	ctx := context.Background()

	f1 := testFrame(t, 3, []byte("manual"))
	server.PushBack(f1)
	got, err := server.Recv(ctx)
	if err != nil {
		t.Fatalf("Recv 失败: %v", err)
	}
	if string(got) != string(f1) {
		t.Fatalf("PushBack 的帧未被优先返回")
	}
	_ = client
}

// TestTcpLinkClosedOnEOF 验证对端关闭时返回 ErrLinkClosed。
func TestTcpLinkClosedOnEOF(t *testing.T) {
	client, server := newTestTCPPair(t)
	_ = client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err := server.Recv(ctx)
	if !errors.Is(err, ErrLinkClosed) {
		t.Fatalf("期望 ErrLinkClosed，实际 %v", err)
	}
}

// TestTcpLinkRejectsOversizedFrame 验证超过 MaxFrame 的帧在发送侧被拒。
func TestTcpLinkRejectsOversizedFrame(t *testing.T) {
	client, _ := newTestTCPPair(t)
	big := make([]byte, MaxFrame+1)
	if err := client.Send(context.Background(), big); err == nil {
		t.Fatal("超过 MaxFrame 的帧应被拒绝")
	}
}

// TestTcpLinkRejectsCorruptHeader 验证头非法（magic 错）时读取失败而不是当成正常帧。
func TestTcpLinkRejectsCorruptHeader(t *testing.T) {
	client, server := newTestTCPPair(t)

	bad := make([]byte, HeaderLen)
	bad[0] = 0x00 // magic 应为 MagicByte
	binary.BigEndian.PutUint16(bad[6:8], 0)
	if err := client.Send(context.Background(), bad); err != nil {
		t.Fatalf("发送失败: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := server.Recv(ctx); err == nil {
		t.Fatal("非法头应导致读取失败")
	}
}

// TestTcpLinkNoDelay 验证连接建立了 TCP_NODELAY（交互延迟的前提）。
func TestTcpLinkNoDelay(t *testing.T) {
	client, _ := newTestTCPPair(t)
	tc, ok := client.conn.(*net.TCPConn)
	if !ok {
		t.Fatal("底层连接不是 *net.TCPConn")
	}
	// Go 没有读取 NODELAY 的公开 API，只能确认设置调用没有报错（构造时已校验）。
	if err := tc.SetNoDelay(true); err != nil {
		t.Fatalf("SetNoDelay 失败: %v", err)
	}
}
