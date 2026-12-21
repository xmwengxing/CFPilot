//go:build linux && (amd64 || arm64)

package mesh

import (
	"bytes"
	"net"
	"syscall"
	"testing"
	"time"
)

func TestLinuxUDPOffloadGSOSendGROReceive(t *testing.T) {
	gsoOK, groOK := probeUDPOffloadCapabilities()
	if !gsoOK || !groOK {
		t.Skipf("当前内核不支持 UDP_SEGMENT/UDP_GRO（gso=%v gro=%v）", gsoOK, groOK)
	}
	t.Setenv("CFPILOT_UDP_GSO", "1")
	t.Setenv("CFPILOT_UDP_GRO", "1")
	t.Setenv("MH_UDP_GSO", "")
	t.Setenv("MH_UDP_GRO", "")

	rx, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("bind rx: %v", err)
	}
	defer rx.Close()
	if err := rx.SetReadDeadline(time.Now().Add(800 * time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	tx, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("bind tx: %v", err)
	}
	defer tx.Close()
	dst := rx.LocalAddr().(*net.UDPAddr)

	frames := make([][]byte, 4)
	for i := range frames {
		frames[i] = bytes.Repeat([]byte{byte(i + 1)}, 1200)
	}
	sent, attempted, err := sendGSOBatch(tx, false, frames, dst)
	if err != nil || !attempted || sent != len(frames) {
		t.Fatalf("GSO 发送失败: sent=%d attempted=%v err=%v", sent, attempted, err)
	}
	time.Sleep(20 * time.Millisecond)

	reader, err := newRecvmmsgReader(rx)
	if err != nil {
		t.Fatalf("newRecvmmsgReader: %v", err)
	}
	if !reader.groEnabled {
		t.Fatal("UDP_GRO 应已启用")
	}
	bufs := make([][]byte, 2)
	for i := range bufs {
		bufs[i] = make([]byte, MaxFrame)
	}
	remotes := make([]*net.UDPAddr, 2)
	var received [][]byte
	for i := 0; i < 4; i++ {
		n, err := reader.readBatch(bufs, remotes)
		if err != nil {
			if ne, ok := err.(net.Error); ok && ne.Timeout() {
				break
			}
			if err == syscall.EAGAIN || err == syscall.EWOULDBLOCK {
				i--
				time.Sleep(5 * time.Millisecond)
				continue
			}
			t.Fatalf("readBatch: %v", err)
		}
		for j := 0; j < n; j++ {
			received = append(received, append([]byte(nil), bufs[j][:reader.length(j)]...))
		}
		if len(received) >= len(frames) {
			break
		}
	}
	if len(received) != len(frames) {
		t.Fatalf("GRO 拆分后应收到 %d 帧，实际 %d", len(frames), len(received))
	}
	for i, frame := range received {
		want := bytes.Repeat([]byte{byte(i + 1)}, 1200)
		if !bytes.Equal(frame, want) {
			t.Fatalf("第 %d 帧内容/长度不符: len=%d", i, len(frame))
		}
	}
}
