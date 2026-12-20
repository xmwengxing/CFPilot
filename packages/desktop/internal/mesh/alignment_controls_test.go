//go:build mesh

package mesh

import (
	"context"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestConfigNormalizesWSTimeoutControls(t *testing.T) {
	cfg := Config{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1"}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if cfg.WSAuthTimeoutMS == nil || *cfg.WSAuthTimeoutMS != 5000 {
		t.Fatalf("默认 wsAuthTimeoutMs 应为 5000，实际 %v", cfg.WSAuthTimeoutMS)
	}
	if cfg.WSPingIntervalMS == nil || *cfg.WSPingIntervalMS != 15000 {
		t.Fatalf("默认 wsPingIntervalMs 应为 15000，实际 %v", cfg.WSPingIntervalMS)
	}
	if cfg.WSPingTimeoutMS == nil || *cfg.WSPingTimeoutMS != 45000 {
		t.Fatalf("默认 wsPingTimeoutMs 应为 45000，实际 %v", cfg.WSPingTimeoutMS)
	}
	if cfg.LivenessTimeoutMS == nil || *cfg.LivenessTimeoutMS != 15000 {
		t.Fatalf("默认 livenessTimeoutMs 应为 15000，实际 %v", cfg.LivenessTimeoutMS)
	}

	bad := []Config{
		{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", WSAuthTimeoutMS: int64Ptr(1000)},
		{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", WSPingIntervalMS: int64Ptr(500)},
		{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", WSPingIntervalMS: int64Ptr(10000), WSPingTimeoutMS: int64Ptr(15000)},
		{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", LivenessTimeoutMS: int64Ptr(2000)},
	}
	for i := range bad {
		if err := bad[i].Validate(); err == nil {
			t.Fatalf("非法配置 #%d 应被拒绝", i)
		}
	}

	// 0 = 关闭心跳；显式 30s 也可合法读取。
	off := Config{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", WSPingIntervalMS: int64Ptr(0)}
	if err := off.Validate(); err != nil {
		t.Fatal(err)
	}
	if !off.WsConnOptions().DisablePing {
		t.Fatal("wsPingIntervalMs=0 应关闭心跳")
	}
}

func TestWsHeartbeatClosesSilentConnection(t *testing.T) {
	upgraded := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upgrader := websocket.Upgrader{}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		close(upgraded)
		<-release // 不读取也不回 Pong，模拟半开死链
		_ = conn.Close()
	}))
	defer server.Close()
	defer close(release)

	endpoint, err := ParseWsUrl("wss" + strings.TrimPrefix(server.URL, "https") + "/mesh")
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificate())
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, err := DialWss(ctx, endpoint, roots, WsConnOptions{
		AuthTimeout:  2 * time.Second,
		PingInterval: 50 * time.Millisecond,
		PingTimeout:  150 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	select {
	case <-upgraded:
	case <-time.After(2 * time.Second):
		t.Fatal("未完成 WS 升级")
	}
	done := make(chan error, 1)
	go func() {
		_, recvErr := conn.RecvFrame(ctx)
		done <- recvErr
	}()
	select {
	case recvErr := <-done:
		if recvErr == nil {
			t.Fatal("静默连接应因读超时/心跳失败返回错误")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("心跳未在超时窗口内关闭静默连接")
	}
	if err := conn.SendFrame(ctx, []byte("x")); !errors.Is(err, errWsFailed) {
		t.Fatalf("失败后的连接应拒绝继续发送，实际 %v", err)
	}
}

func TestAtomicWriteFileOverwritesExisting(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "profiles.json")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := atomicWriteFile(path, []byte("new-content"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "new-content" {
		t.Fatalf("内容未替换：%q", got)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".profiles.json.tmp-") {
			t.Fatalf("临时文件未清理：%s", e.Name())
		}
	}
}

func TestNoteLinkNotDirectClearsStaleDirectState(t *testing.T) {
	m := &meshLifecycle{punch: map[NodeID]*punchRun{}}
	peer := NodeID{1}
	now := time.Now()
	m.punch[peer] = &punchRun{
		result:       "direct",
		acked:        true,
		requestNonce: 11,
		probeNonce:   22,
		probeKind:    "stun",
		requestUntil: now,
		probeUntil:   now,
	}
	m.noteLinkNotDirect(peer)
	run := m.punch[peer]
	if run.result != "" || run.acked || run.requestNonce != 0 || run.probeNonce != 0 || run.probeKind != "" {
		t.Fatalf("直连状态未清空：%+v", run)
	}
}

func TestProfileEndpointsHostFirstWhenReflexiveFillBudget(t *testing.T) {
	host := Candidate{Addr: NewV4Addr([4]byte{192, 168, 31, 19}, 52027), Kind: CandidateHost, Priority: PriorityFor(CandidateHost, false)}
	all := []Candidate{host}
	for i := 0; i < 8; i++ {
		all = append(all, Candidate{
			Addr:     NewV4Addr([4]byte{222, 76, 198, 43}, uint16(33140+i)),
			Kind:     CandidateServerReflexive,
			Priority: PriorityFor(CandidateServerReflexive, false),
		})
	}
	got := profileEndpoints(all, nil, MaxProfileEndpoints)
	if len(got) != MaxProfileEndpoints {
		t.Fatalf("端点数量 = %d，期望 %d", len(got), MaxProfileEndpoints)
	}
	if got[0].Kind != CandidateHost || candidateUDP(got[0]).String() != "192.168.31.19:52027" {
		t.Fatalf("首条端点应为 Host 192.168.31.19:52027，实际 %+v", got[0])
	}
}

func TestListenPortCandidatesSkipWindowsExcludedRange(t *testing.T) {
	text := "\n协议 udp 端口排除范围\n\n起始端口    结束端口\n----------    --------\n   51727       51826     *\n   51827       51926\n"
	excluded := parseExcludedPortRanges(text)
	if len(excluded) != 2 || excluded[0] != [2]uint16{51727, 51826} || excluded[1] != [2]uint16{51827, 51926} {
		t.Fatalf("排除段解析错误: %+v", excluded)
	}
	got := listenPortCandidates(51820, excluded)
	if len(got) < 2 || got[0] != 51820 || got[1] != 51927 {
		t.Fatalf("候选端口应跳过排除段: %v", got[:min(3, len(got))])
	}
	if parseExcludedPortRanges("没有数据") != nil && len(parseExcludedPortRanges("没有数据")) != 0 {
		t.Fatal("空输出不应解析出排除段")
	}
}

func TestEffectiveTCPListenDefaultsToUDPListen(t *testing.T) {
	cfg := Config{NetworkName: "n", PSK: "p", VirtualIP: "10.97.0.1", Listen: "0.0.0.0:52018"}
	if err := cfg.Validate(); err != nil {
		t.Fatal(err)
	}
	if got := cfg.EffectiveTCPListen(""); got != "0.0.0.0:52018" {
		t.Fatalf("默认 TCP 监听应复用 UDP 地址，实际 %q", got)
	}
	if got := cfg.EffectiveTCPListen("0.0.0.0:52027"); got != "0.0.0.0:52027" {
		t.Fatalf("端口顺延后应复用实际 UDP 端口，实际 %q", got)
	}
	disabled := false
	cfg.TCPListenEnabled = &disabled
	if got := cfg.EffectiveTCPListen(""); got != "" {
		t.Fatalf("显式关闭后不应返回 TCP 监听地址，实际 %q", got)
	}
}
