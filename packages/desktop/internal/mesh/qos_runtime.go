//go:build mesh

package mesh

import (
	"context"
	"log"
)

// Phase 4 运行时：每对端 3 级 QoS 队列 + 单个投递 worker，
// 把解密后的数据包按 Control/Interactive/Bulk DRR 调度写入 TUN，
// 避免大流量 Bulk 包长期占住接收循环、延迟控制/交互小包。

type peerDelivery struct {
	inbox  *PeerQosInbox
	notify chan struct{}
}

func (m *meshLifecycle) enqueuePeerDeliver(peer NodeID, parsed *Frame, packet []byte) {
	if m.tun == nil || m.runCtx == nil {
		return
	}
	class := QoSClassForFrame(parsed)
	m.deliverMu.Lock()
	if m.deliveries == nil {
		m.deliveries = make(map[NodeID]*peerDelivery)
	}
	d := m.deliveries[peer]
	if d == nil {
		d = &peerDelivery{inbox: NewPeerQosInbox(), notify: make(chan struct{}, 1)}
		m.deliveries[peer] = d
		ctx := m.runCtx
		m.wg.Add(1)
		go m.runPeerDelivery(ctx, peer, d)
	}
	m.deliverMu.Unlock()
	if !d.inbox.Push(class, packet) {
		m.qosDropped.Add(1)
		return
	}
	select {
	case d.notify <- struct{}{}:
	default:
	}
}

func (m *meshLifecycle) runPeerDelivery(ctx context.Context, peer NodeID, d *peerDelivery) {
	defer m.wg.Done()
	for {
		select {
		case <-ctx.Done():
			return
		case <-d.notify:
		}
		for {
			frame, ok := d.inbox.Pop()
			if !ok {
				break
			}
			if m.tun != nil {
				if err := m.tun.Send(ctx, frame); err != nil && ctx.Err() == nil && m.cfg.Verbose {
					log.Printf("[mesh] QoS 投递到 TUN 失败 peer=%x: %v", peer[:4], err)
				}
			}
		}
	}
}
