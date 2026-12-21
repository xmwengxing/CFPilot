// Package mesh 的协议常量（Phase 3b）。
//
// ⚠️ 本文件的所有值来自 E:\Projects\MobiHop\docs\MESH_INTEGRATION_CONTRACT.md
// （基于 main@1ccfdc1，审计修复后 wire 未改动）。**逐字节对齐，不要凭记忆改**。
//
// 协调约定（见 docs/mesh-integration-plan.md §7.1）：
// 若 MobiHop 演进 Phase C 引入可调参，只改本文件的读取来源，
// 不触碰编解码逻辑（frame.go / crypto.go）。
package mesh

// ---- 帧协议（契约 §1）----

const (
	MagicByte byte = 0x4D // 'M'，lib.rs:29

	// 线速版本（ADR-0016，2026-11-18 冻结）。
	//
	// 接受集合固定为 {v1, v2}；**出站默认 v2**。
	// 对已知 v1 对端必须显式降级（Frame.Version = WireVersionV1），
	// 否则旧节点在头部版本校验处直接丢帧。
	WireVersionV1      byte = 0x01 // LEGACY_VERSION，lib.rs:35
	WireVersionV2      byte = 0x02 // VERSION，lib.rs:31
	WireVersionDefault byte = WireVersionV2

	HeaderLen       = 32   // lib.rs:33
	MaxPayload      = 1400 // lib.rs:35，单帧载荷上限 = 隧道 MTU
	MaxFrame        = 1432 // HeaderLen + MaxPayload，ws.rs:55
	DefaultTTL byte = 16   // lib.rs:37
	MaxTTL     byte = 64   // lib.rs:39
)

// 消息类型（契约 §1.2，header.rs:50-65）
type MsgType byte

const (
	MsgHandshake MsgType = 0x01 // 控制面 MessagePack，e2e 路由
	MsgGossip    MsgType = 0x02 // 控制面 MessagePack，逐跳
	MsgPing      MsgType = 0x03 // 控制面 MessagePack，逐跳
	MsgData      MsgType = 0x04 // E2E AEAD 密文（原始 IP 包）
	MsgHolePunch MsgType = 0x05 // 控制面 MessagePack（PunchMessage）
	MsgRelayMgmt MsgType = 0x06 // 控制面 MessagePack（RelayMessage）
	MsgAgentRpc  MsgType = 0x07 // E2E AEAD 密文
	MsgUdpProbe  MsgType = 0x08 // UDP 健康探测，不 e2e 路由（中继收到即丢弃）
)

// IsE2ERouted 报告该类型是否走 e2e 路由（契约 §1.2，header.rs:76-81）。
func (t MsgType) IsE2ERouted() bool {
	switch t {
	case MsgHandshake, MsgData, MsgHolePunch, MsgRelayMgmt, MsgAgentRpc:
		return true
	default:
		return false
	}
}

// flags 位（契约 §1.3，header.rs:104-130）
const (
	FlagEncrypted byte = 0x01 // bit0：载荷已 E2E AEAD 加密
	FlagRelayed   byte = 0x02 // bit1：经过至少一次中继（不参与 AAD）
	FlagAckReq    byte = 0x04 // bit2：请求确认
	FlagReserved  byte = 0xF8 // bit3-7：必须为 0
)

// ---- 握手（契约 §2）----

const (
	// NoisePattern 是 Noise 模式串（session.rs:24）
	NoisePattern = "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s"
	// PskIndex 是 PSK 在握手中的 index（session.rs:102/139）
	PskIndex = 2
	// PskContext 是 BLAKE3 derive_key 的 context 字符串（kdf.rs:18）
	PskContext = "mobihop/psk/v1"
	// DirKeyI2R / DirKeyR2I 是方向密钥派生标签（session.rs:181-190）
	DirKeyI2R = "mobihop/i2r"
	DirKeyR2I = "mobihop/r2i"
	// RekeyCounterThreshold / RekeyAgeSec 触发重握手（session.rs:26-30）
	RekeyCounterThreshold uint64 = 1 << 32
	RekeyAgeSec                  = 600
	DrainAgeSec                  = 30
)

// ---- 数据面 AEAD（契约 §3）----

const (
	NonceLen = 12 // aead.rs:20
	TagLen   = 16 // aead.rs:23
	// ReplayWindowBits 是每会话每 epoch 的滑动窗口位图（replay.rs:8）
	ReplayWindowBits = 2048
)

// ---- 打洞（契约 §4）----

const (
	PunchWindowMs   int64 = 3000 // punch.rs:30
	PunchIntervalMs int64 = 100  // punch.rs:31
	PunchTimeoutMs  int64 = 6000 // punch.rs:32
	PunchCooldownMs int64 = 2000 // punch.rs:33
	MinStunServers        = 2    // stun.rs:77

	PriorityHost            uint64 = 1_000_000 // control.rs:59
	PriorityServerReflexive uint64 = 500_000   // control.rs:60
	PriorityRelayed         uint64 = 100_000   // control.rs:61
	PriorityIPv6Bonus       uint64 = 10_000    // control.rs:62
)

// ---- 打洞信令预算 ----

const (
	// MaxPunchPayload 是打洞信令帧的载荷预算（MobiHop punch_runtime.rs `MAX_PUNCH_PAYLOAD`）。
	//
	// 32B 头 + 帧体受 1400B 隧道 MTU 约束，中继还要逐跳封装；候选列表超过这个值后
	// 只能裁剪。1200B 能容纳正常候选集（约 12 条），避免锥形 NAT 的真实映射端口
	// 被裁掉后退化中继；仍保留上限，防止异常候选制造超大控制帧。
	MaxPunchPayload = 1200
)

// ---- 选路（契约 §5）----

const (
	LossWeight     = 500.0 // route.rs:18，每 1.0 丢包率折算 500ms
	RelayPenaltyMS = 15.0  // route.rs:20，**每跳** 15ms

	// H3-2 质量加权边权（route.rs:22/24/26）。
	// 专项都已是「毫秒当量」，**不归一化**（归一化在实现中被否决）。
	// 缺质量样本时退化为 rtt + loss*500 + 15，与 H3 之前逐字节等价。
	WRttMin          = 1.0  // W_RTT_MIN
	WRttVar          = 1.5  // W_RTT_VAR：相对 rtt_min 的方差惩罚
	WJitter          = 2.0  // W_JITTER
	HysteresisMS     = 10.0 // path.rs:122，新路径需优出至少此值
	SwitchCooldownMS = 1000 // path.rs:123
	ProbeTimeoutMS   = 2000 // path.rs:124
)

// ---- Phase 4：端到端 QoS 类别 ----
//
// qos_class 编码在 v2 帧头的 key_meta 低 4 位（高 4 位仍是 key_slot）。
// 旧版 v1 帧该字节必须为 0；接收方解析 QoS 时按「消息类型优先」：
// 控制类消息一律 CONTROL，AgentRpc 为 INTERACTIVE，Data 才读取头部类别。
const (
	QoSClassControl     byte = 0 // 控制面：握手/探测/Gossip/打洞/中继管理
	QoSClassInteractive byte = 1 // 交互流量：小包、ICMP、DNS、TCP 控制包、AgentRPC
	QoSClassBulk        byte = 2 // 大流量数据面
)

// QoSClassForMsgType 返回消息类型的固定 QoS 类别（对齐 MobiHop header.rs）。
func QoSClassForMsgType(t MsgType) byte {
	switch t {
	case MsgHandshake, MsgPing, MsgHolePunch, MsgGossip, MsgRelayMgmt, MsgUdpProbe:
		return QoSClassControl
	case MsgAgentRpc:
		return QoSClassInteractive
	default:
		return QoSClassBulk
	}
}

// QoSClassForFrame 提取线速帧的端到端 QoS 类别（无法解码时安全归 BULK）。
func QoSClassForFrame(f *Frame) byte {
	if f == nil {
		return QoSClassBulk
	}
	switch f.Type {
	case MsgHandshake, MsgPing, MsgHolePunch, MsgGossip, MsgRelayMgmt, MsgUdpProbe:
		return QoSClassControl
	case MsgAgentRpc:
		return QoSClassInteractive
	case MsgData:
		if f.WireVersion() == WireVersionV2 {
			if c := f.QoSClass(); c == QoSClassControl || c == QoSClassInteractive {
				return QoSClassInteractive
			}
		}
		return QoSClassBulk
	default:
		return QoSClassBulk
	}
}

// QoSClassForWireFrame 直接从原始帧提取 QoS（解析失败归 BULK）。
func QoSClassForWireFrame(raw []byte) byte {
	f, err := Decode(raw)
	if err != nil {
		return QoSClassBulk
	}
	return QoSClassForFrame(f)
}

// ClassifyIPQoS 根据内层 IP 包特征归类 QoS（对齐 MobiHop classify_ip_qos）。
func ClassifyIPQoS(packet []byte) byte {
	if len(packet) == 0 {
		return QoSClassBulk
	}
	switch packet[0] >> 4 {
	case 4:
		ihl := int(packet[0]&0x0f) * 4
		if ihl < 20 || len(packet) < ihl {
			return QoSClassBulk
		}
		if len(packet) <= 256 {
			return QoSClassInteractive
		}
		proto := packet[9]
		if proto == 1 { // ICMPv4
			return QoSClassInteractive
		}
		if proto == 17 && len(packet) >= ihl+4 {
			if int(packet[ihl])<<8|int(packet[ihl+1]) == 53 {
				return QoSClassInteractive
			}
		}
		if proto == 6 && len(packet) >= ihl+20 {
			flags := packet[ihl+13]
			totalLen := int(packet[2])<<8 | int(packet[3])
			tcpHdrLen := (int(packet[ihl+12]) >> 4) * 4
			payloadLen := totalLen - ihl - tcpHdrLen
			if flags&0x07 != 0 || payloadLen <= 64 {
				return QoSClassInteractive
			}
		}
	case 6:
		if len(packet) < 40 {
			return QoSClassBulk
		}
		if len(packet) <= 256 {
			return QoSClassInteractive
		}
		proto := packet[6]
		if proto == 58 { // ICMPv6
			return QoSClassInteractive
		}
		if proto == 17 && len(packet) >= 44 {
			if int(packet[40])<<8|int(packet[41]) == 53 {
				return QoSClassInteractive
			}
		}
		if proto == 6 && len(packet) >= 60 {
			flags := packet[53]
			payloadLen := len(packet) - 40 - (int(packet[52])>>4)*4
			if flags&0x07 != 0 || payloadLen <= 64 {
				return QoSClassInteractive
			}
		}
	}
	return QoSClassBulk
}

// ---- Phase 1/2：复用 UdpProbe 的认证探针魔数与线速常量 ----

const (
	PmtuMagic       = "MPMT"
	PmtuKindRequest = 1
	PmtuKindReply   = 2
	PmtuHeaderLen   = 31

	PmtuMinV4  uint16 = 1200
	PmtuMinV6  uint16 = 1184
	PmtuBaseV6 uint16 = 1200
	PmtuBaseV4 uint16 = 1280
	PmtuMax    uint16 = 1384 // MaxPayload - TagLen

	RebindMagic         = "MRBD"
	RebindKindChallenge = 1
	RebindKindResponse  = 2
	RebindPayloadLen    = 29
)

// PmtuLadder 是 RFC 8899 探测阶梯（升序）。
var PmtuLadder = []uint16{1184, 1200, 1240, 1280, 1320, 1360, 1384}

// DefaultListenPort 是组网 UDP 默认监听端口（对齐上游 403956c：统一为
// 专用 52018。51820 是 WireGuard 的众所周知端口，且常落在 Windows 动态
// 端口排除段内导致绑定失败后顺延、与对端配置不一致）。
const DefaultListenPort = 52018

// ---- WSS（契约 §6）----

const (
	WssDefaultPort = 443 // ws.rs:175
	NBadWindows    = 3   // node.rs:2776，连续差观测窗
	NGoodWindows   = 3   // node.rs:2778，连续好观测窗
	BadLossPct     = 20  // node.rs:2780，降级丢包阈值（百分比）
	BadRttMS       = 300 // node.rs:2781，降级 RTT 阈值
	GoodLossPct    = 5   // node.rs:2784，回切丢包阈值
	GoodRttMS      = 150 // node.rs:2785，回切 RTT 阈值
	CooldownTicks  = 10  // node.rs:2779
	LossMinSamples = 5   // router.rs:49
)
