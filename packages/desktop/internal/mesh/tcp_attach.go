//go:build mesh

package mesh

import (
	"context"
	"log"
	"time"
)

// TCP 直连在生命周期里的接入（对齐 MobiHop node.rs 的 tcp_listen 与出站拨号责任划分）。

// startTCPLoops 启动 TCP 接受循环与出站拨号循环。
//
// ctx 结束时两个循环都退出；Stop 里通过 Close 监听器唤醒 Accept。
func (m *meshLifecycle) startTCPLoops(ctx context.Context) {
	if m.tcpListen != nil {
		m.wg.Go(func() { m.tcpAcceptLoop(ctx) })
	}
	// 只有显式标记了 TCP 的对端才主动拨号：不要对每个 seed 都去试 TCP，
	// 那会在对端没开监听时刷一堆连接失败。
	for _, peer := range m.cfg.Peers {
		if !peer.TCP {
			continue
		}
		peer := peer
		m.wg.Go(func() {
			m.runTCPPeerLoop(ctx, peer, func(id NodeID, link PeerLink) {
				m.attachTCPLink(ctx, id, link)
			})
		})
	}
}

// tcpAcceptLoop 接受入站 TCP 直连。
func (m *meshLifecycle) tcpAcceptLoop(ctx context.Context) {
	for {
		if ctx.Err() != nil {
			return
		}
		id, link, err := m.tcpListen.Accept(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			// 监听器被 Close 后 Accept 返回永久错误：直接退出，不要空转。
			if m.tcpListen == nil {
				return
			}
			log.Printf("[mesh] TCP 接受连接失败: %v", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(200 * time.Millisecond):
			}
			continue
		}
		if m.isBlocked(id) {
			_ = link.Close()
			continue
		}
		if m.cfg.Verbose {
			log.Printf("[mesh] 收到对端 %s 的 TCP 直连 %s", shortNodeID(id), link.TCPAddr())
		}
		m.attachTCPLink(ctx, id, link)
	}
}

// attachTCPLink 把 TCP 链路挂到对端上（必要时替换现有链路）。
//
// 挂载规则与 UDP 入站保持一致：
//   - 还没有链路：直接挂上；
//   - 现有链路是中继腿：换成 TCP 直连（直连优于中继）；
//   - 现有链路已是直连（UDP 或 TCP）：保留现有的，把新链路关掉。
//     UDP 直连能通说明打洞已成功，没必要换成有队头阻塞的 TCP。
func (m *meshLifecycle) attachTCPLink(ctx context.Context, id NodeID, link PeerLink) {
	m.mu.Lock()
	if ctx.Err() != nil || m.recvLoops == nil {
		m.mu.Unlock()
		_ = link.Close()
		return
	}
	cur, exists := m.links[id]
	if exists && !cur.IsRelayed() {
		m.mu.Unlock()
		_ = link.Close()
		return
	}
	m.links[id] = link
	m.mu.Unlock()

	// 与 UDP 入站同一纪律：切链路后必须重启接收循环，并把旧链路关掉，
	// 否则旧循环还绑在原来的腿上，新链路上的握手帧没人读。
	m.syncRecvLoops(ctx)
	if exists && cur != link {
		_ = cur.Close()
	}
	// 新链路上重发 Init（握手按链路独立进行）。
	if _, ok := m.fsm.Session(id); !ok {
		if pub := m.peerStaticKey(id); len(pub) == 32 {
			_ = m.fsm.StartOutbound(id, pub)
		}
	}
	if m.cfg.Verbose {
		log.Printf("[mesh] 对端 %s 已切换到 TCP 直连", shortNodeID(id))
	}
}
