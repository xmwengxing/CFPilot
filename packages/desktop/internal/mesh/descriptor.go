package mesh

import (
	"crypto/ed25519"
	"fmt"
	"net"
	"runtime"

	"github.com/vmihailenco/msgpack/v5"
)

// NodeDescriptor 是组网节点描述符（对齐 MobiHop mobihop-routing/src/descriptor.rs）。
//
// 字段顺序与 Rust 一致（node_id … lease_secs）；Rust 侧这批字段没有
// `#[serde(default)]`，缺任何一个都解码失败 —— 所以 virtual_ipv6/
// subnet_cidrs/capabilities/lease_secs 必须始终出现（None 编码为 null、
// 空编码为 0x90），不能用 omitempty 省略。agent_capabilities/alias/tags/
// announced_relays 是 Rust 侧的可选宣告，Go 子集不实现（解码时忽略、
// 编码时不出现，与 Rust 的 skip_serializing_if 语义一致）。
//
// ## 签名基线（H1-4）
//
//   - `sig_version == nil / 1`：v1 基线 —— signature 置 64 字节零后做 named
//     MessagePack 编码（descriptor.rs signing_bytes）。Rust 生产节点当前
//     发出的正是 v1（sig_version=None）。验签必须基于原始字节替换 signature
//     值（见 ReplaceSignatureZeros）：本地结构体重编码装不下 Rust 独有字段。
//   - `sig_version >= 2`：**线上原始载荷**去掉 `signature`（与 `raw_signed_bytes`）后
//     覆盖剩余字节。v2 同样必须用原始字节：本地结构体重编码会因字段顺序/
//     可选字段差异导致验签失败。CFPilot 作为端点对外发布时签 v2。
//
// ## loss_rate 量化
//
// 签名前必须把 `loss_rate` 量化到 0.01（`(x*100).round()/100`），
// 否则第 N 位小数会把签名基线抖掉，导致「内容没变却反复重签/验签失败」。
type NodeDescriptor struct {
	NodeID      NodeID          `msgpack:"node_id"`
	IdentityPub PubKey          `msgpack:"identity_pubkey"`
	TunnelPub   PubKey          `msgpack:"tunnel_pubkey"`
	VirtualIPv4 OptIPv4         `msgpack:"virtual_ipv4"`
	VirtualIPv6 OptIPv6         `msgpack:"virtual_ipv6"`
	SubnetCIDRs []string        `msgpack:"subnet_cidrs"`
	Neighbors   []NeighborEntry `msgpack:"neighbors"`
	// Capabilities 能力位（CAP_*）：低位是功能位，bits 3-5 编码 OS（见 osCapabilityBits）。
	Capabilities uint32 `msgpack:"capabilities"`
	Seq          uint64 `msgpack:"seq"`
	LeaseSecs    uint32 `msgpack:"lease_secs"`
	// NatProfile 省略时（nil）该键不出现，与 Rust 的 Option+skip 语义一致。
	NatProfile *NatProfile `msgpack:"nat_profile,omitempty"`
	// SigVersion 省略时与旧描述符逐字节一致（None ⇒ 不出现该键）。
	SigVersion *uint8        `msgpack:"sig_version,omitempty"`
	Signature  WireSignature `msgpack:"signature,omitempty"`

	// raw 是解码时保留的线上原始载荷（不参与序列化）。
	// v1/v2 验签都必须用它（替换/删除 signature）；本地新建的描述符没有它。
	raw []byte
}

// DefaultLeaseSecs 是描述符租约默认秒数（descriptor.rs DEFAULT_LEASE_SECS）。
const DefaultLeaseSecs = 90

// strPtrOrNil 把空字符串编码为 null（Rust Option 语义），非空包成指针。
func strPtrOrNil(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// OptIPv4 是 Rust Option<Ipv4Addr> 的 wire 形态：4 元素 uint 数组或 null。
// Rust 按数组形态解码（serde Ipv4Addr = [u8;4]），字符串形态会解码失败；
// 解码同时接受字符串（旧 CFPilot 形态）以便混合版本过渡。
type OptIPv4 struct{ IP net.IP }

func optIPv4Of(s string) OptIPv4 {
	if s == "" {
		return OptIPv4{}
	}
	return OptIPv4{IP: net.ParseIP(s)}
}

func (o OptIPv4) MarshalMsgpack() ([]byte, error) {
	ip4 := o.IP.To4()
	if ip4 == nil {
		return []byte{0xc0}, nil
	}
	return msgpack.Marshal([]int{int(ip4[0]), int(ip4[1]), int(ip4[2]), int(ip4[3])})
}

func (o *OptIPv4) UnmarshalMsgpack(b []byte) error {
	if len(b) == 1 && b[0] == 0xc0 {
		o.IP = nil
		return nil
	}
	var arr []int
	if err := msgpack.Unmarshal(b, &arr); err == nil {
		if len(arr) != 4 {
			return fmt.Errorf("mesh: virtual_ipv4 数组长度应为 4，实际 %d", len(arr))
		}
		o.IP = net.IPv4(byte(arr[0]), byte(arr[1]), byte(arr[2]), byte(arr[3]))
		return nil
	}
	var s string
	if err := msgpack.Unmarshal(b, &s); err != nil {
		return err
	}
	o.IP = net.ParseIP(s)
	return nil
}

// OptIPv6 是 Rust Option<Ipv6Addr> 的 wire 形态：8 元素 u16 数组或 null。
// 解码同时接受字符串形态（旧 CFPilot）。
type OptIPv6 struct{ IP net.IP }

func optIPv6Of(s string) OptIPv6 {
	if s == "" {
		return OptIPv6{}
	}
	return OptIPv6{IP: net.ParseIP(s)}
}

func (o OptIPv6) MarshalMsgpack() ([]byte, error) {
	ip16 := o.IP.To16()
	if ip16 == nil || o.IP.To4() != nil {
		return []byte{0xc0}, nil
	}
	segs := make([]int, 8)
	for i := 0; i < 8; i++ {
		segs[i] = int(ip16[2*i])<<8 | int(ip16[2*i+1])
	}
	return msgpack.Marshal(segs)
}

func (o *OptIPv6) UnmarshalMsgpack(b []byte) error {
	if len(b) == 1 && b[0] == 0xc0 {
		o.IP = nil
		return nil
	}
	var arr []int
	if err := msgpack.Unmarshal(b, &arr); err == nil {
		if len(arr) != 8 {
			return fmt.Errorf("mesh: virtual_ipv6 数组长度应为 8，实际 %d", len(arr))
		}
		ip := make(net.IP, net.IPv6len)
		for i, v := range arr {
			ip[2*i] = byte(v >> 8)
			ip[2*i+1] = byte(v)
		}
		o.IP = ip
		return nil
	}
	var s string
	if err := msgpack.Unmarshal(b, &s); err != nil {
		return err
	}
	o.IP = net.ParseIP(s)
	return nil
}

// VirtualIPv4Str 返回虚拟 IPv4 字符串（未宣告时为空）。
func (d *NodeDescriptor) VirtualIPv4Str() string {
	if d.VirtualIPv4.IP == nil {
		return ""
	}
	return d.VirtualIPv4.IP.String()
}

// NatProfile 是 NAT 画像（descriptor.rs NatProfile）。
// mapping/filtering 无 default 语义时为空串表示未探测（Rust 侧 #[serde(default)]）。
type NatProfile struct {
	Mapping    string      `msgpack:"mapping"`
	Filtering  string      `msgpack:"filtering"`
	MappedPort *uint16     `msgpack:"mapped_port,omitempty"`
	PortStep   *uint16     `msgpack:"port_step,omitempty"`
	Endpoints  []Candidate `msgpack:"endpoints,omitempty"`
}

// IsKnown 是否已探测且可信（mapping 非空且不是 insufficient）。
func (p *NatProfile) IsKnown() bool {
	return p != nil && p.Mapping != "" && p.Mapping != "insufficient"
}

// MaxProfileEndpoints 是画像内自报候选上限（descriptor.rs MAX_PROFILE_ENDPOINTS）。
const MaxProfileEndpoints = 6

// NatLabelFromProfile 由对端画像推导展示标签（对齐 mhop-rpc nat_type_from_profile）。
// 画像缺失或未知时返回 ("", false) —— 不编造（对端没有自报就不要把对端标成本机类型）。
func NatLabelFromProfile(p *NatProfile) (string, bool) {
	if !p.IsKnown() {
		return "", false
	}
	switch p.Mapping {
	case "APDM", "ADM":
		return "NAT4(Symmetric)", true
	case "EIM":
		switch p.Filtering {
		case "ip-change-honored", "EIF":
			return "NAT1(FullCone)", true
		case "ip-change-blocked", "ip-change-ignored", "port-change-honored", "ADF":
			return "NAT2(Restricted)", true
		default:
			// port-change-blocked / server-ignored-change / not-probed / APDF / "" 及其它
			return "NAT3(PortRestricted)", true
		}
	}
	return "", false
}

// ---- 能力位（descriptor.rs CAP_*）----

// 能力位布局（descriptor.rs CAP_*）：bit0 可中继、bit1 子网网关、bit2 出口节点、
// bits 3-5 操作系统；Phase 3 Peer Relay 元数据占 bits 6-10（旧节点安全忽略）。
const (
	CapRelay                uint32 = 0x01
	CapSubnetGateway        uint32 = 0x02
	CapExitNode             uint32 = 0x04
	CapOSMask               uint32 = 0x38
	CapOSWindows            uint32 = 1 << 3
	CapOSLinux              uint32 = 2 << 3
	CapOSMacOS              uint32 = 3 << 3
	CapOSAndroid            uint32 = 4 << 3
	CapOSIOS                uint32 = 5 << 3
	CapOSOther              uint32 = 6 << 3
	CapPeerRelayCapMask     uint32 = 0x3 << 6
	CapPeerRelayLoadMask    uint32 = 0x3 << 8
	CapPeerRelayConstrained uint32 = 1 << 10
)

// RelayCapacityTier / RelayLoadTier 编码 Peer Relay 容量与负载等级。
type RelayCapacityTier uint8

const (
	RelayCapacityLow RelayCapacityTier = iota
	RelayCapacityMedium
	RelayCapacityHigh
	RelayCapacityUnlimited
)

type RelayLoadTier uint8

const (
	RelayLoadIdle RelayLoadTier = iota
	RelayLoadModerate
	RelayLoadBusy
	RelayLoadOverloaded
)

// PeerRelayMeta 是随签名描述符广播的脱敏 Peer Relay 元数据。
type PeerRelayMeta struct {
	Capacity    RelayCapacityTier `json:"capacity"`
	Load        RelayLoadTier     `json:"load"`
	Constrained bool              `json:"constrained"`
}

// PeerRelayMetaForMaxKbps 按配置上限推导容量等级（0=不限；>=50Mbps High；>=10Mbps Medium）。
func PeerRelayMetaForMaxKbps(maxKbps uint64) PeerRelayMeta {
	switch {
	case maxKbps == 0:
		return PeerRelayMeta{Capacity: RelayCapacityUnlimited}
	case maxKbps >= 50_000:
		return PeerRelayMeta{Capacity: RelayCapacityHigh}
	case maxKbps >= 10_000:
		return PeerRelayMeta{Capacity: RelayCapacityMedium}
	default:
		return PeerRelayMeta{Capacity: RelayCapacityLow}
	}
}

// EncodePeerRelayBits 把元数据编码为能力位掩码（自动含 CAP_RELAY）。
func EncodePeerRelayBits(meta PeerRelayMeta) uint32 {
	bits := CapRelay | (uint32(meta.Capacity)&0x3)<<6 | (uint32(meta.Load)&0x3)<<8
	if meta.Constrained {
		bits |= CapPeerRelayConstrained
	}
	return bits
}

// WithPeerRelayMeta 幂等写入 Peer Relay 元数据位（不影响 OS/网关等其它位）。
func WithPeerRelayMeta(capabilities uint32, meta PeerRelayMeta) uint32 {
	mask := CapPeerRelayCapMask | CapPeerRelayLoadMask | CapPeerRelayConstrained
	return (capabilities &^ mask) | EncodePeerRelayBits(meta)
}

// DecodePeerRelayMeta 从能力位解出 Peer Relay 元数据；未声明 CAP_RELAY 返回 nil。
func DecodePeerRelayMeta(capabilities uint32) *PeerRelayMeta {
	if capabilities&CapRelay == 0 {
		return nil
	}
	m := &PeerRelayMeta{Constrained: capabilities&CapPeerRelayConstrained != 0}
	switch (capabilities & CapPeerRelayCapMask) >> 6 {
	case 1:
		m.Capacity = RelayCapacityMedium
	case 2:
		m.Capacity = RelayCapacityHigh
	case 3:
		m.Capacity = RelayCapacityUnlimited
	default:
		m.Capacity = RelayCapacityLow
	}
	switch (capabilities & CapPeerRelayLoadMask) >> 8 {
	case 1:
		m.Load = RelayLoadModerate
	case 2:
		m.Load = RelayLoadBusy
	case 3:
		m.Load = RelayLoadOverloaded
	default:
		m.Load = RelayLoadIdle
	}
	return m
}

// IsPeerRelayEligible 判断节点是否适合作为自动选路的 Peer Relay 候选。
func IsPeerRelayEligible(capabilities uint32) bool {
	m := DecodePeerRelayMeta(capabilities)
	return m != nil && !m.Constrained && m.Load != RelayLoadOverloaded
}

// osCapabilityBits 返回本进程的操作系统能力位（runtime.GOOS 映射）。
func osCapabilityBits() uint32 {
	switch runtime.GOOS {
	case "windows":
		return CapOSWindows
	case "linux":
		return CapOSLinux
	case "darwin":
		return CapOSMacOS
	case "android":
		return CapOSAndroid
	case "ios":
		return CapOSIOS
	default:
		return CapOSOther
	}
}

// withOSCapabilityBits 给能力位补本机 OS 位（先清掩码再写入，幂等）。
func withOSCapabilityBits(capabilities uint32) uint32 {
	return (capabilities &^ CapOSMask) | osCapabilityBits()
}

// OSLabelFromCapabilities 从能力位解出操作系统标签（设备列表展示用）；
// 未宣告（掩码位为 0）返回 ""。
func OSLabelFromCapabilities(capabilities uint32) string {
	switch capabilities & CapOSMask {
	case CapOSWindows:
		return "windows"
	case CapOSLinux:
		return "linux"
	case CapOSMacOS:
		return "macos"
	case CapOSAndroid:
		return "android"
	case CapOSIOS:
		return "ios"
	case CapOSOther:
		return "other"
	default:
		return ""
	}
}

// NeighborEntry 是对端权重声明（descriptor.rs:125-142）。
//
// ⚠️ 新增字段必须在**末尾**（rtt_min_ms / jitter_ms）——这是向后兼容的前提，
// 插到中间会让旧端解码错位。
type NeighborEntry struct {
	NodeID   NodeID  `msgpack:"node_id"`
	RTTMS    uint32  `msgpack:"rtt_ms"`
	LossRate float64 `msgpack:"loss_rate"`
	RTTMinMS *uint32 `msgpack:"rtt_min_ms,omitempty"`
	JitterMS *uint32 `msgpack:"jitter_ms,omitempty"`
}

// QuantizeLoss 把丢包率量化到 0.01（router.rs:123）。
func QuantizeLoss(x float64) float64 {
	if x < 0 {
		x = 0
	}
	if x > 1 {
		x = 1
	}
	// 四舍五入到百分位；用 math.Round 语义
	return float64(int64(x*100+0.5)) / 100
}

// ---- v1 签名基线（与 Rust rmp-serde 类型化编码逐字节对齐）----
//
// Rust v1 基线是类型化结构体 named 编码：rmp-serde 按值选最小整数标记
// （fixint/cc/cd/ce/cf），而 vmihailenco 对 uint32/uint64 字段**总是**写
// 固定宽度（ce/cf）。基线一旦差一个标记字节，验签必失败 —— 这正是 Go
// 签 v2 老路在 Rust 侧验不过的原因之一（v2 的 JSON Value 路径同理）。
// 解法：签名时用影子结构（下方）把整数编码成最小宽度，线上编码不变
// （Rust 解码任意宽度）。验他人 v1 描述符仍走原始字节替换
// （ReplaceSignatureZeros），因为本地结构体重编码装不下发送方字段。

type minU16 uint16
type minU32 uint32
type minU64 uint64

func appendMinUint(b []byte, v uint64) []byte {
	switch {
	case v < 0x80:
		return append(b, byte(v))
	case v < 0x100:
		return append(b, 0xcc, byte(v))
	case v < 0x10000:
		return append(b, 0xcd, byte(v>>8), byte(v))
	case v < 0x100000000:
		return append(b, 0xce, byte(v>>24), byte(v>>16), byte(v>>8), byte(v))
	default:
		return append(b, 0xcf, byte(v>>56), byte(v>>48), byte(v>>40), byte(v>>32), byte(v>>24), byte(v>>16), byte(v>>8), byte(v))
	}
}

func (v minU16) MarshalMsgpack() ([]byte, error) { return appendMinUint(nil, uint64(v)), nil }
func (v minU32) MarshalMsgpack() ([]byte, error) { return appendMinUint(nil, uint64(v)), nil }
func (v minU64) MarshalMsgpack() ([]byte, error) { return appendMinUint(nil, uint64(v)), nil }

type neighborSignV1 struct {
	NodeID   NodeID  `msgpack:"node_id"`
	RTTMS    minU32  `msgpack:"rtt_ms"`
	LossRate float64 `msgpack:"loss_rate"`
	RTTMinMS *minU32 `msgpack:"rtt_min_ms,omitempty"`
	JitterMS *minU32 `msgpack:"jitter_ms,omitempty"`
}

type candidateAddrSignV1 struct {
	V4 *v4SignV1 `msgpack:"V4,omitempty"`
	V6 *v6SignV1 `msgpack:"V6,omitempty"`
}

type v4SignV1 struct {
	IP   [4]byte
	Port uint16
}

func (a v4SignV1) MarshalMsgpack() ([]byte, error) {
	b := []byte{0x82, 0xa2, 'i', 'p', 0x94}
	for _, x := range a.IP {
		b = appendMinUint(b, uint64(x))
	}
	b = append(b, 0xa4, 'p', 'o', 'r', 't')
	return appendMinUint(b, uint64(a.Port)), nil
}

type v6SignV1 struct {
	IP   [16]byte
	Port uint16
}

func (a v6SignV1) MarshalMsgpack() ([]byte, error) {
	b := []byte{0x82, 0xa2, 'i', 'p', 0xdc, 0x00, 0x10}
	for _, x := range a.IP {
		b = appendMinUint(b, uint64(x))
	}
	b = append(b, 0xa4, 'p', 'o', 'r', 't')
	return appendMinUint(b, uint64(a.Port)), nil
}

type candidateSignV1 struct {
	Addr     candidateAddrSignV1 `msgpack:"addr"`
	Kind     CandidateKind       `msgpack:"kind"`
	Priority minU64              `msgpack:"priority"`
}

type natProfileSignV1 struct {
	Mapping    string            `msgpack:"mapping"`
	Filtering  string            `msgpack:"filtering"`
	MappedPort *minU16           `msgpack:"mapped_port,omitempty"`
	PortStep   *minU16           `msgpack:"port_step,omitempty"`
	Endpoints  []candidateSignV1 `msgpack:"endpoints,omitempty"`
}

// descriptorSignV1 与 NodeDescriptor 同字段序，整数用最小宽度类型。
type descriptorSignV1 struct {
	NodeID       NodeID            `msgpack:"node_id"`
	IdentityPub  PubKey            `msgpack:"identity_pubkey"`
	TunnelPub    PubKey            `msgpack:"tunnel_pubkey"`
	VirtualIPv4  OptIPv4           `msgpack:"virtual_ipv4"`
	VirtualIPv6  OptIPv6           `msgpack:"virtual_ipv6"`
	SubnetCIDRs  []string          `msgpack:"subnet_cidrs"`
	Neighbors    []neighborSignV1  `msgpack:"neighbors"`
	Capabilities minU32            `msgpack:"capabilities"`
	Seq          minU64            `msgpack:"seq"`
	LeaseSecs    minU32            `msgpack:"lease_secs"`
	NatProfile   *natProfileSignV1 `msgpack:"nat_profile,omitempty"`
	Signature    WireSignature     `msgpack:"signature"`
}

func (d *NodeDescriptor) toSignV1() descriptorSignV1 {
	s := descriptorSignV1{
		NodeID: d.NodeID, IdentityPub: d.IdentityPub, TunnelPub: d.TunnelPub,
		VirtualIPv4: d.VirtualIPv4, VirtualIPv6: d.VirtualIPv6,
		SubnetCIDRs:  d.SubnetCIDRs,
		Capabilities: minU32(d.Capabilities), Seq: minU64(d.Seq), LeaseSecs: minU32(d.LeaseSecs),
		Signature: WireSignature(make([]byte, msgpackSignaturePadding)),
	}
	if s.SubnetCIDRs == nil {
		s.SubnetCIDRs = []string{}
	}
	if s.Neighbors == nil {
		s.Neighbors = []neighborSignV1{}
	}
	if d.Neighbors != nil {
		s.Neighbors = make([]neighborSignV1, len(d.Neighbors))
		for i, e := range d.Neighbors {
			ns := neighborSignV1{NodeID: e.NodeID, RTTMS: minU32(e.RTTMS), LossRate: e.LossRate}
			if e.RTTMinMS != nil {
				v := minU32(*e.RTTMinMS)
				ns.RTTMinMS = &v
			}
			if e.JitterMS != nil {
				v := minU32(*e.JitterMS)
				ns.JitterMS = &v
			}
			s.Neighbors[i] = ns
		}
	}
	if d.NatProfile != nil {
		p := &natProfileSignV1{Mapping: d.NatProfile.Mapping, Filtering: d.NatProfile.Filtering}
		if d.NatProfile.MappedPort != nil {
			v := minU16(*d.NatProfile.MappedPort)
			p.MappedPort = &v
		}
		if d.NatProfile.PortStep != nil {
			v := minU16(*d.NatProfile.PortStep)
			p.PortStep = &v
		}
		for _, c := range d.NatProfile.Endpoints {
			cs := candidateSignV1{Kind: c.Kind, Priority: minU64(c.Priority)}
			if c.Addr.V4 != nil {
				cs.Addr.V4 = &v4SignV1{IP: c.Addr.V4.IP, Port: c.Addr.V4.Port}
			}
			if c.Addr.V6 != nil {
				cs.Addr.V6 = &v6SignV1{IP: c.Addr.V6.IP, Port: c.Addr.V6.Port}
			}
			p.Endpoints = append(p.Endpoints, cs)
		}
		s.NatProfile = p
	}
	return s
}

// signingBytesV1 生成 v1 签名基线（signature=64 零字节 + 最小宽度 named 编码），
// 与 Rust signing_bytes() v1 分支逐字节一致。
// 仅本地自签/自验路径使用；验他人 v1 描述符必须走原始字节（Verify 中的
// ReplaceSignatureZeros），因为本地结构体重编码装不下发送方的全部字段。
func (d *NodeDescriptor) signingBytesV1() ([]byte, error) {
	return msgpack.Marshal(d.toSignV1())
}

// signingBytesV2 生成 v2 签名基线：编码时**省略 signature**。
//
// 与验签侧等价：验签从原始载荷删掉 signature 键后按原顺序重编码，
// 而这里编码的正是「除 signature 外的全部字段、按结构体顺序」，
// 收到我们帧的一方删除 signature 后得到同一串字节。
func (d *NodeDescriptor) signingBytesV2() ([]byte, error) {
	copyD := *d
	copyD.raw = nil
	copyD.Signature = nil
	return msgpack.Marshal(&copyD)
}

// Sign 用 Ed25519 身份私钥签名描述符（v1 基线，与 Rust 生产节点一致）。
//
// Rust 生产节点 sig_version=None 走 v1 基线；Go 旧版签的 v2 基线（结构体直编）
// 与 Rust v2 的 JSON Value 重编码在整数宽度上不一致，Rust 侧验不过。
// 改签 v1 后双向基线都与 Rust 类型化编码逐字节一致（见 signingBytesV1）。
// 验签侧仍接受 v>=2（旧 CFPilot 节点在网时兼容）。
func (d *NodeDescriptor) Sign(identitySeed [32]byte) error {
	d.SigVersion = nil
	bytes, err := d.signingBytesV1()
	if err != nil {
		return err
	}
	priv := ed25519.NewKeyFromSeed(identitySeed[:])
	d.Signature = WireSignature(ed25519.Sign(priv, bytes))
	return nil
}

// Verify 校验描述符签名与 node_id 绑定：
//   - node_id == BLAKE3(identity_pubkey)[0..8]
//   - sig_version>=2 用原始字节基线；否则用 v1 重编码基线
func (d *NodeDescriptor) Verify() error {
	if len(d.Signature) != ed25519.SignatureSize {
		return fmt.Errorf("descriptor: 签名长度非法 %d", len(d.Signature))
	}
	expect := NodeIDFromIdentityPub(d.IdentityPub[:])
	if d.NodeID != expect {
		return fmt.Errorf("descriptor: node_id 与 identity_pubkey 不符")
	}

	var signed []byte
	var err error
	if d.SigVersion != nil && *d.SigVersion >= 2 {
		if len(d.raw) > 0 {
			// 收到别人发的描述符：必须从原始载荷删键重编码（保留原 map 顺序与未知字段）
			signed, err = StripSignedKeys(d.raw)
		} else {
			// 本地刚签完还没经过线上编码：按同一口径重算
			signed, err = d.signingBytesV2()
		}
	} else if len(d.raw) > 0 {
		// v1 且是收到的描述符：原始字节替换 signature 为 64 零（Rust signing_bytes），
		// 再把整数归一到最小宽度 —— Rust 基线是类型化编码（最小标记），
		// Go 线上编码对 uint32/uint64 是固定宽度，不归一必然对不齐。
		// 本地结构体重编码还会丢 Rust 独有/可选字段，所以必须走原始字节。
		var replaced []byte
		replaced, err = ReplaceSignatureZeros(d.raw)
		if err == nil {
			signed, err = NormalizeMsgpackInts(replaced)
		}
	} else {
		signed, err = d.signingBytesV1()
	}
	if err != nil {
		return err
	}
	if !ed25519.Verify(d.IdentityPub[:], signed, []byte(d.Signature)) {
		return fmt.Errorf("descriptor: 签名验证失败")
	}
	return nil
}

// normalizedCopy 返回 nil 切片归一后的副本：Rust 侧 Vec 恒编码为数组（0x90），
// null 会与 v1 基线（数组）不一致、也会被 Rust 的 Vec 解码拒绝。
func (d *NodeDescriptor) normalizedCopy() NodeDescriptor {
	c := *d
	if c.SubnetCIDRs == nil {
		c.SubnetCIDRs = []string{}
	}
	if c.Neighbors == nil {
		c.Neighbors = []NeighborEntry{}
	}
	c.raw = nil
	return c
}

// Encode 编码描述符为 named MessagePack（wire 兼容 MobiHop）。
func (d *NodeDescriptor) Encode() ([]byte, error) {
	c := d.normalizedCopy()
	return msgpack.Marshal(&c)
}

// DecodeDescriptor 解码描述符，并保留原始载荷供 v2 验签。
func DecodeDescriptor(b []byte) (*NodeDescriptor, error) {
	var d NodeDescriptor
	if err := msgpack.Unmarshal(b, &d); err != nil {
		return nil, err
	}
	d.raw = append([]byte(nil), b...)
	return &d, nil
}

// GossipDigest 是 32 字节 BLAKE3 LSDB 摘要。Rust serde 将 [u8;32] 编码为
// 32 元素整数数组（不是 bin），这里手工按该形态编解码，保持与上游逐字节一致。
type GossipDigest [32]byte

func (d GossipDigest) MarshalMsgpack() ([]byte, error) {
	out := make([]byte, 0, 4+32*2)
	out = append(out, 0xdc, 0x00, 0x20) // array 32
	for _, b := range d {
		if b < 0x80 {
			out = append(out, b)
		} else {
			out = append(out, 0xcc, b)
		}
	}
	return out, nil
}

func (d *GossipDigest) UnmarshalMsgpack(b []byte) error {
	var arr []int
	if err := msgpack.Unmarshal(b, &arr); err == nil {
		if len(arr) != 32 {
			return fmt.Errorf("mesh: gossip digest 长度应为 32，实际 %d", len(arr))
		}
		for i, v := range arr {
			if v < 0 || v > 255 {
				return fmt.Errorf("mesh: gossip digest 字节越界 %d", v)
			}
			d[i] = byte(v)
		}
		return nil
	}
	var raw []byte
	if err := msgpack.Unmarshal(b, &raw); err != nil {
		return err
	}
	if len(raw) != 32 {
		return fmt.Errorf("mesh: gossip digest 长度应为 32，实际 %d", len(raw))
	}
	copy(d[:], raw)
	return nil
}

// GossipMessage 是 Gossip 帧载荷（gossip.rs）：一批描述符。
// Fragment 是超大描述符的跨帧分片（fragment.rs）：未用分片时该键完全不出现，
// 编码与旧版逐字节一致；旧节点解码时忽略未知键。
// Digest / NeedSync 是 Phase 5A Digest-First 反熵可选字段；nil 时不编码，
// 与旧版 Gossip 消息逐字节一致。
type GossipMessage struct {
	Descriptors []NodeDescriptor `msgpack:"descriptors"`
	Fragment    *GossipFragment  `msgpack:"fragment,omitempty"`
	Digest      *GossipDigest    `msgpack:"digest,omitempty"`
	NeedSync    *bool            `msgpack:"need_sync,omitempty"`
}

func (g *GossipMessage) Encode() ([]byte, error) {
	c := *g
	if g.Descriptors != nil {
		c.Descriptors = make([]NodeDescriptor, len(g.Descriptors))
		for i := range g.Descriptors {
			c.Descriptors[i] = g.Descriptors[i].normalizedCopy()
		}
	}
	return msgpack.Marshal(&c)
}

// GossipDigestOnly 构造 Digest-First 周期反熵探针（仅摘要，无描述符）。
func GossipDigestOnly(d GossipDigest) *GossipMessage {
	return &GossipMessage{Descriptors: []NodeDescriptor{}, Digest: &d}
}

// GossipSyncRequest 构造摘要不一致时的快照请求（need_sync=true）。
func GossipSyncRequest(d GossipDigest) *GossipMessage {
	yes := true
	return &GossipMessage{Descriptors: []NodeDescriptor{}, Digest: &d, NeedSync: &yes}
}

// DecodeGossip 解码 Gossip 消息。
//
// ⚠️ 不能直接 `Unmarshal` 到 []NodeDescriptor：那样会丢掉每个描述符的**原始字节**，
// 而 sig_version>=2 的验签必须基于原始字节（见 NodeDescriptor 注释）。
// 这里先解出每条描述符的 RawMessage，再逐条解码并挂上 raw。
func DecodeGossip(b []byte) (*GossipMessage, error) {
	var raw struct {
		Descriptors []msgpack.RawMessage `msgpack:"descriptors"`
		Fragment    *GossipFragment      `msgpack:"fragment,omitempty"`
		Digest      *GossipDigest        `msgpack:"digest,omitempty"`
		NeedSync    *bool                `msgpack:"need_sync,omitempty"`
	}
	if err := msgpack.Unmarshal(b, &raw); err != nil {
		return nil, err
	}
	msg := &GossipMessage{Descriptors: make([]NodeDescriptor, 0, len(raw.Descriptors)), Fragment: raw.Fragment, Digest: raw.Digest, NeedSync: raw.NeedSync}
	for _, item := range raw.Descriptors {
		var d NodeDescriptor
		if err := msgpack.Unmarshal(item, &d); err != nil {
			return nil, err
		}
		d.raw = append([]byte(nil), item...)
		msg.Descriptors = append(msg.Descriptors, d)
	}
	return msg, nil
}

// VirtualIP 返回虚拟 IPv4（字符串 → net.IP）。
func (d *NodeDescriptor) VirtualIP() net.IP {
	s := d.VirtualIPv4Str()
	if s == "" {
		return nil
	}
	return net.ParseIP(s)
}
