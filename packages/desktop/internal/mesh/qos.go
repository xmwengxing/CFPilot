package mesh

import "sync"

// Phase 4：3 级 QoS 防饿死队列（对齐 MobiHop transport/qos.rs）。
//
// Control 独立预留 128 KiB、单次连续突发上限 16 帧；Interactive 与 Bulk 共享
// 1.5 MiB 数据高水位 / 1024 包上限，Interactive 预留 128 KiB 余量；两者按
// 加权 DRR（quantum 4096 : 2048 = 2:1）公平出队。

const (
	QosDefaultControlReserveBytes = 128 * 1024
	QosDefaultPeerDataBytes       = 1536 * 1024
	QosDefaultInteractiveHeadroom = 128 * 1024
	QosDefaultPeerPacketCap       = 1024
	QosControlBurstCap            = 16
	QosQuantumInteractive         = 4096
	QosQuantumBulk                = 2048
)

type QosQueueConfig struct {
	ControlReserveBytes      int
	DataByteQuota            int
	InteractiveHeadroomBytes int
	DataPacketCap            int
	InteractiveQuantum       int
	BulkQuantum              int
}

func DefaultQosQueueConfig() QosQueueConfig {
	return QosQueueConfig{
		ControlReserveBytes:      QosDefaultControlReserveBytes,
		DataByteQuota:            QosDefaultPeerDataBytes,
		InteractiveHeadroomBytes: QosDefaultInteractiveHeadroom,
		DataPacketCap:            QosDefaultPeerPacketCap,
		InteractiveQuantum:       QosQuantumInteractive,
		BulkQuantum:              QosQuantumBulk,
	}
}

// QosQueue 是纯逻辑、可确定性单测的 3 级队列。
type QosQueue struct {
	cfg                QosQueueConfig
	control            [][]byte
	interactive        [][]byte
	bulk               [][]byte
	controlBytes       int
	interactiveBytes   int
	bulkBytes          int
	deficitInteractive int
	deficitBulk        int
	nextInteractive    bool
	controlBurst       int
	highWaterBytes     int
	drops              [3]uint64
	queuedPackets      int
}

func NewQosQueue(cfg QosQueueConfig) *QosQueue {
	return &QosQueue{cfg: cfg, nextInteractive: true}
}

func (q *QosQueue) QueuedBytes() int    { return q.controlBytes + q.interactiveBytes + q.bulkBytes }
func (q *QosQueue) QueuedPackets() int  { return len(q.control) + len(q.interactive) + len(q.bulk) }
func (q *QosQueue) HighWaterBytes() int { return q.highWaterBytes }
func (q *QosQueue) Drops() [3]uint64    { return q.drops }
func (q *QosQueue) IsEmpty() bool {
	return len(q.control) == 0 && len(q.interactive) == 0 && len(q.bulk) == 0
}

// Push 按 QoS 类别入队；超配额丢帧并计数（返回 false）。
func (q *QosQueue) Push(class byte, frame []byte) bool {
	n := len(frame)
	cp := append([]byte(nil), frame...)
	switch class {
	case QoSClassControl:
		if q.controlBytes+n > q.cfg.ControlReserveBytes && len(q.control) > 0 {
			q.drops[0]++
			return false
		}
		q.control = append(q.control, cp)
		q.controlBytes += n
	case QoSClassInteractive:
		dataBytes := q.interactiveBytes + q.bulkBytes
		dataPkts := len(q.interactive) + len(q.bulk)
		if dataPkts >= q.cfg.DataPacketCap ||
			(dataBytes+n > q.cfg.DataByteQuota && len(q.interactive) > 0) {
			q.drops[1]++
			return false
		}
		q.interactive = append(q.interactive, cp)
		q.interactiveBytes += n
	default:
		bulkCap := q.cfg.DataByteQuota - q.cfg.InteractiveHeadroomBytes
		if bulkCap < 0 {
			bulkCap = 0
		}
		dataBytes := q.interactiveBytes + q.bulkBytes
		dataPkts := len(q.interactive) + len(q.bulk)
		bulkPktCap := q.cfg.DataPacketCap - 64
		if bulkPktCap < 1 {
			bulkPktCap = 1
		}
		if dataPkts >= bulkPktCap ||
			(dataBytes+n > bulkCap && len(q.bulk) > 0) {
			q.drops[2]++
			return false
		}
		q.bulk = append(q.bulk, cp)
		q.bulkBytes += n
	}
	if total := q.QueuedBytes(); total > q.highWaterBytes {
		q.highWaterBytes = total
	}
	return true
}

// Pop 按 Control 优先（带突发上限）+ Interactive/Bulk 加权 DRR 弹出下一帧。
func (q *QosQueue) Pop() ([]byte, bool) {
	hasData := len(q.interactive) > 0 || len(q.bulk) > 0
	if len(q.control) > 0 && (q.controlBurst < QosControlBurstCap || !hasData) {
		q.controlBurst++
		f := q.control[0]
		q.control = q.control[1:]
		q.controlBytes -= len(f)
		if q.controlBytes < 0 {
			q.controlBytes = 0
		}
		return f, true
	}
	q.controlBurst = 0
	if !hasData {
		return nil, false
	}
	if len(q.bulk) == 0 {
		q.deficitBulk = 0
		f := q.interactive[0]
		q.interactive = q.interactive[1:]
		q.interactiveBytes -= len(f)
		if q.interactiveBytes < 0 {
			q.interactiveBytes = 0
		}
		return f, true
	}
	if len(q.interactive) == 0 {
		q.deficitInteractive = 0
		f := q.bulk[0]
		q.bulk = q.bulk[1:]
		q.bulkBytes -= len(f)
		if q.bulkBytes < 0 {
			q.bulkBytes = 0
		}
		return f, true
	}
	for i := 0; i < 8; i++ {
		if q.nextInteractive {
			q.deficitInteractive += q.cfg.InteractiveQuantum
			if len(q.interactive) > 0 && q.deficitInteractive >= len(q.interactive[0]) {
				f := q.interactive[0]
				q.interactive = q.interactive[1:]
				q.deficitInteractive -= len(f)
				q.interactiveBytes -= len(f)
				if q.interactiveBytes < 0 {
					q.interactiveBytes = 0
				}
				q.nextInteractive = false
				return f, true
			}
			q.nextInteractive = false
		} else {
			q.deficitBulk += q.cfg.BulkQuantum
			if len(q.bulk) > 0 && q.deficitBulk >= len(q.bulk[0]) {
				f := q.bulk[0]
				q.bulk = q.bulk[1:]
				q.deficitBulk -= len(f)
				q.bulkBytes -= len(f)
				if q.bulkBytes < 0 {
					q.bulkBytes = 0
				}
				q.nextInteractive = true
				return f, true
			}
			q.nextInteractive = true
		}
	}
	if len(q.interactive) > 0 {
		f := q.interactive[0]
		q.interactive = q.interactive[1:]
		q.interactiveBytes -= len(f)
		if q.interactiveBytes < 0 {
			q.interactiveBytes = 0
		}
		return f, true
	}
	return nil, false
}

// PeerQosInbox 是每对端线程安全 QoS 入队视图（供诊断/运行时接线使用）。
type PeerQosInbox struct {
	mu sync.Mutex
	q  *QosQueue
}

func NewPeerQosInbox() *PeerQosInbox {
	return &PeerQosInbox{q: NewQosQueue(DefaultQosQueueConfig())}
}

func (p *PeerQosInbox) PushRawFrame(frame []byte) bool {
	class := QoSClassForWireFrame(frame)
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.q.Push(class, frame)
}

func (p *PeerQosInbox) Push(class byte, frame []byte) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.q.Push(class, frame)
}

func (p *PeerQosInbox) Pop() ([]byte, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.q.Pop()
}

func (p *PeerQosInbox) Stats() (queuedBytes, highWater int, drops [3]uint64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.q.QueuedBytes(), p.q.HighWaterBytes(), p.q.Drops()
}
