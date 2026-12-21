package mesh

import (
	"fmt"
	"net"
	"strconv"
	"strings"
	"time"

	"github.com/flynn/noise"
)

// Config 是 +mesh 节点的启动配置（桌面版/CLI 构造后注入 Lifecycle）。
//
// 字段对齐 MobiHop 的 node.toml 最小集：
//   - NodeID / NetworkName / PSK / TunnelKey → 身份与加密
//   - Listen → UDP 监听地址（UdpHub 单 socket）
//   - VirtualIP / MTU → TUN 设备
//   - Peers → 静态对端（seed）：NodeID + UDP 地址 + X25519 静态公钥
type Config struct {
	NodeID      NodeID `json:"nodeId"`
	NetworkName string `json:"networkName"`
	PSK         string `json:"psk"`
	// TunnelPrivate 是 X25519 隧道静态私钥（32 字节原始字节）；留空则随机生成
	TunnelPrivate []byte `json:"tunnelPrivate,omitempty"`
	// IdentitySeed 是 Ed25519 身份私钥种子（32 字节原始字节），用于描述符签名。
	// 由面板从本地身份传入；留空则用 TunnelPrivate 派生（兼容旧配置/CLI）。
	IdentitySeed []byte `json:"identitySeed,omitempty"`
	Listen       string `json:"listen,omitempty"` // UDP 监听，如 "0.0.0.0:51820"
	// DisableListenDual 关闭双栈监听（默认 false = 开启）。
	//
	// 具体行为：`Listen` 是未指定地址（0.0.0.0 / :: / 空）时优先绑 `[::]:port`
	// 并显式关闭 IPV6_V6ONLY，一个 socket 同时收 IPv4 与 IPv6；
	// 绑失败则回退到配置地址。`Listen` 写具体 IP 时本项无效。
	//
	// 置 true 且 `Listen` 是 IPv4 通配（0.0.0.0 / 空）时**显式绑 udp4** —— 不能只
	// 跳过双栈监听就交给 "udp"：Go 对通配地址一律给 AF_INET6 双栈 socket，
	// 那样开关等于没写（真机实测 `Listen=0.0.0.0:51820` 仍绑 `[::]:51820`）。
	DisableListenDual bool `json:"disableListenDual"`
	// TCPListen 是 TCP 直连监听地址（如 "0.0.0.0:51820"）。
	//
	// 用途：UDP 被运营商限速 / 阻断，或对端只能出 TCP 时，仍能建立点对点直连。
	// 与「经中继转发」不同，这里是直连：端到端身份与加密仍由 Noise IKpsk2
	// 与本机设备准入闸门保障，TCP 只更换传输层。
	//
	// 对齐 MobiHop：默认开启，留空时复用 Listen 的主机与（实际绑定的）端口；
	// 需要关闭时必须显式设 TCPListenEnabled=false（清空地址不再等于关闭）。
	// 与 Listen（UDP）互不影响：可以只开其一，也可以两个都开（同端口号不冲突）。
	TCPListen string `json:"tcpListen,omitempty"`
	// TCPListenEnabled 是 TCP 直连回退的总开关（nil = 缺省 true，兼容旧配置默认开启）。
	TCPListenEnabled *bool `json:"tcpListenEnabled,omitempty"`
	// PublicAddr 是手工声明的外网地址（`ip:port`），用于路由器端口映射 / DMZ /
	// 公网 IPv6 这类「STUN 看不准但确实可达」的场景。填了就按**固定端口**
	// 注入候选并排在候选表最前（不按偏移展开、不参与端口校准）。
	// 留空 = 完全按 STUN/网卡推导。
	PublicAddr string       `json:"publicAddr,omitempty"`
	VirtualIP  string       `json:"virtualIp"`     // 本节点虚拟 IP，如 "10.93.0.1"
	MTU        int          `json:"mtu,omitempty"` // TUN MTU，默认 1400
	Peers      []PeerConfig `json:"peers,omitempty"`
	// BlockedPeers 是已断开/拉黑的节点；启动时从 meshd 的邀请账本注入。
	// 只用于本机过滤，不影响其它节点对该设备的转发。
	BlockedPeers []NodeID `json:"blockedPeers,omitempty"`
	// Verbose 打开关键节点日志（通过 log.Printf 输出）。
	Verbose bool `json:"verbose"`
	// RelayDomain / RelayRoom 是盲中继 WSS 地址（降级目标）；留空则禁用降级。
	RelayDomain string `json:"relayDomain,omitempty"` // 如 relay.example.com
	RelayRoom   string `json:"relayRoom,omitempty"`   // 8-64 位小写 hex（房间名）
	// RelayConnectIP 是 WSS 盲中继的**优选入口 IP**（可选）。
	// 填了就连这个 IP，TLS SNI / HTTP Host 仍是 RelayDomain ——
	// 用来避开被污染的域名解析、或换到延迟更低的 Cloudflare 边缘 IP。
	// 留空 = 按域名解析（行为与之前一致）。
	RelayConnectIP string `json:"relayConnectIp,omitempty"`
	// EnableDegrade 打开 UDP→WSS 降级 / WSS→UDP 回切控制器。
	EnableDegrade bool `json:"enableDegrade"`
	// DisablePunch 关闭打洞升级（默认 false=启用）。
	// 只在「会话经中继建立」时尝试：直连本来可用就不会触发。
	DisablePunch bool `json:"disablePunch"`

	// ---- 专用服务器中继（兜底，对齐 MobiHop [[relays]] + mobihop-relay）----
	//
	// 与「盲中继 WSS」不同：这是**有准入令牌的专用 UDP 中继**（如部署在阿里云 ECS 的
	// mobihop-relay），节点启动后向它注册并维持心跳，直连不可达时经它转发密文。
	// 注册只上传 BLAKE3(token) 摘要，令牌原文不落盘、不进日志。
	// 留空/条目不完整则不启用。
	RelayServers []RelayServerConfig `json:"relayServers,omitempty"`
	// TunName 是 TUN 设备名（多节点同机时必须不同）；留空 = cfpilot0。
	TunName string `json:"tunName,omitempty"`

	// ---- 云监测台上报（对齐 MobiHop node/monitor.rs）----
	//
	// 仅在 MonitoringEndpoint + MonitoringToken 都非空时启用；留空=完全不上报。
	// 每 MonitoringIntervalMS 周期 POST <endpoint>/heartbeat（默认 30s，最低 5s），
	// 失败只记日志、绝不阻断组网；令牌不进日志。
	MonitoringEndpoint string `json:"monitoringEndpoint,omitempty"`
	MonitoringToken    string `json:"monitoringToken,omitempty"`
	// MonitoringIntervalMS 上报间隔（毫秒）；<=0 用默认 30000，低于 5000 按 5000。
	MonitoringIntervalMS int64 `json:"monitoringIntervalMs,omitempty"`
	// MonitoringAlias 监测台显示名；留空用主机名。
	MonitoringAlias string `json:"monitoringAlias,omitempty"`
	// ClientVersion 上报给监测台的客户端版本；留空由 meshd/移动端填。
	ClientVersion string `json:"clientVersion,omitempty"`

	// ---- 跨 NAT：STUN 探测（对齐 MobiHop stun.rs）----
	// StunServers 是公共 STUN 服务器池（host:port）。nil = 用默认四家；
	// **显式空数组 = 关闭主动探测**（与 MobiHop 语义一致）。
	//
	// 注意：这里不能加 omitempty —— 否则 [] 会被当成 nil，重新解码后又启用默认 STUN。
	StunServers []string `json:"stunServers"`
	// StunProbeTimeoutMS 单轮探测超时（毫秒，默认 1500，范围 100..30000）。
	StunProbeTimeoutMS int64 `json:"stunProbeTimeoutMs,omitempty"`

	// ---- 跨 NAT：路由器端口映射（UPnP IGD / NAT-PMP / PCP，W4）----
	//
	// EnablePortMap 打开「把本机 UDP 监听端口映射到公网」，让 NAT 后的对端能直连。
	// 默认关闭：会主动向路由器发 SSDP / SOAP / NAT-PMP 请求，部分网关会告警；
	// 映射失败只记计数，不影响打洞与中继（它们才是主通路）。
	EnablePortMap bool `json:"enablePortMap"`
	// PortMapGateway 手工指定网关（NAT-PMP / PCP 用），如 "192.168.1.1"。
	// 留空 = 由 NAT-PMP 探测各本机网段的 .1 / .254 自动发现。
	PortMapGateway string `json:"portMapGateway,omitempty"`

	// ---- WSS 心跳与链路活性（对齐 MobiHop PLAT-3）----
	//
	// WSAuthTimeoutMS 是 TCP 拨号 + TLS + WS Upgrade 总超时（默认 5000，
	// 范围 2000..60000）。
	WSAuthTimeoutMS *int64 `json:"wsAuthTimeoutMs,omitempty"`
	// WSPingIntervalMS 是 WS Ping 间隔（默认 15000，0 关闭心跳，范围 1000..300000）。
	WSPingIntervalMS *int64 `json:"wsPingIntervalMs,omitempty"`
	// WSPingTimeoutMS 是等待 Pong/入站帧超时（默认 max(3*间隔, 30000)，
	// 范围 2000..600000；显式配置时必须不小于 2 倍间隔）。
	WSPingTimeoutMS *int64 `json:"wsPingTimeoutMs,omitempty"`
	// LivenessTimeoutMS 是直连链路无入站帧的摘除时限（默认 15000，
	// 范围 3000..120000）；存在中继兜底时取 max(30000, 本值)。
	LivenessTimeoutMS *int64 `json:"livenessTimeoutMs,omitempty"`

	// ---- Phase 1-3 网络演进（对齐 MobiHop config.rs）----
	//
	// PMTUProbeEnabled 开启每路径 DPLPMTUD 认证探测（nil = 缺省 true）。
	PMTUProbeEnabled *bool `json:"pmtuProbeEnabled,omitempty"`
	// TCPMSSClamp 开启 TCP SYN/SYN-ACK MSS 钳制（nil = 缺省 true）。
	TCPMSSClamp *bool `json:"tcpMssClamp,omitempty"`
	// PeerRelayEnabled 是否在签名描述符宣告 Peer Relay 能力（默认 false）。
	PeerRelayEnabled bool `json:"peerRelayEnabled,omitempty"`
	// PeerRelayMaxKBPS 作为 Peer Relay 的容量上限（0 = 不额外限制）。
	PeerRelayMaxKBPS uint64 `json:"peerRelayMaxKbps,omitempty"`
	// PathPreference 选路偏好：balanced（默认）/ low_latency / high_throughput。
	PathPreference string `json:"pathPreference,omitempty"`
}

// PMTUProbeActive 返回是否启用 PMTU 探测（缺省开启）。
func (c *Config) PMTUProbeActive() bool {
	return c.PMTUProbeEnabled == nil || *c.PMTUProbeEnabled
}

// TCPMSSClampActive 返回是否启用 TCP MSS 钳制（缺省开启）。
func (c *Config) TCPMSSClampActive() bool {
	return c.TCPMSSClamp == nil || *c.TCPMSSClamp
}

const (
	defaultWSAuthTimeoutMS   = 5000
	minWSAuthTimeoutMS       = 2000
	maxWSAuthTimeoutMS       = 60000
	defaultWSPingIntervalMS  = 15000
	minWSPingIntervalMS      = 1000
	maxWSPingIntervalMS      = 300000
	defaultWSPingTimeoutMS   = 30000
	minWSPingTimeoutMS       = 2000
	maxWSPingTimeoutMS       = 600000
	defaultLivenessTimeoutMS = 15000
	minLivenessTimeoutMS     = 3000
	maxLivenessTimeoutMS     = 120000
	fallbackLivenessTimeout  = 30 * time.Second
)

func int64Ptr(v int64) *int64 { return &v }

// WsConnOptions 返回该配置对应的 WSS 建链与心跳参数。
func (c *Config) WsConnOptions() WsConnOptions {
	auth := defaultWSAuthTimeoutMS
	if c.WSAuthTimeoutMS != nil {
		auth = int(*c.WSAuthTimeoutMS)
	}
	interval := defaultWSPingIntervalMS
	if c.WSPingIntervalMS != nil {
		interval = int(*c.WSPingIntervalMS)
	}
	timeout := 0
	if c.WSPingTimeoutMS != nil {
		timeout = int(*c.WSPingTimeoutMS)
	}
	opts := WsConnOptions{
		AuthTimeout: time.Duration(auth) * time.Millisecond,
	}
	if interval <= 0 {
		opts.DisablePing = true
		opts.PingInterval = 0
		if timeout > 0 {
			opts.PingTimeout = time.Duration(timeout) * time.Millisecond
		}
		return opts
	}
	opts.PingInterval = time.Duration(interval) * time.Millisecond
	if timeout <= 0 {
		timeout = 3 * interval
		if timeout < defaultWSPingTimeoutMS {
			timeout = defaultWSPingTimeoutMS
		}
	}
	opts.PingTimeout = time.Duration(timeout) * time.Millisecond
	return opts
}

// LivenessTimeout 返回直连链路活性摘除时限（未配置或越界时回落默认值）。
func (c *Config) LivenessTimeout() time.Duration {
	ms := int64(defaultLivenessTimeoutMS)
	if c.LivenessTimeoutMS != nil {
		ms = *c.LivenessTimeoutMS
	}
	if ms < minLivenessTimeoutMS {
		ms = minLivenessTimeoutMS
	}
	if ms > maxLivenessTimeoutMS {
		ms = maxLivenessTimeoutMS
	}
	return time.Duration(ms) * time.Millisecond
}

// normalizeWSTimeouts 校验并补齐新增的毫秒参数。
func (c *Config) normalizeWSTimeouts() error {
	if c.WSAuthTimeoutMS == nil {
		c.WSAuthTimeoutMS = int64Ptr(defaultWSAuthTimeoutMS)
	} else if v := *c.WSAuthTimeoutMS; v < minWSAuthTimeoutMS || v > maxWSAuthTimeoutMS {
		return fmt.Errorf("mesh config: ws_auth_timeout_ms 需在 %d..%d 之间，实际 %d", minWSAuthTimeoutMS, maxWSAuthTimeoutMS, v)
	}
	intervalExplicit := c.WSPingIntervalMS != nil
	if !intervalExplicit {
		c.WSPingIntervalMS = int64Ptr(defaultWSPingIntervalMS)
	}
	interval := *c.WSPingIntervalMS
	if interval != 0 && (interval < minWSPingIntervalMS || interval > maxWSPingIntervalMS) {
		return fmt.Errorf("mesh config: ws_ping_interval_ms 需为 0 或 %d..%d，实际 %d", minWSPingIntervalMS, maxWSPingIntervalMS, interval)
	}
	if c.WSPingTimeoutMS == nil {
		timeout := int64(defaultWSPingTimeoutMS)
		if interval > 0 && 3*interval > timeout {
			timeout = 3 * interval
		}
		if timeout > maxWSPingTimeoutMS {
			timeout = maxWSPingTimeoutMS
		}
		c.WSPingTimeoutMS = &timeout
	} else {
		timeout := *c.WSPingTimeoutMS
		if timeout < minWSPingTimeoutMS || timeout > maxWSPingTimeoutMS {
			return fmt.Errorf("mesh config: ws_ping_timeout_ms 需在 %d..%d 之间，实际 %d", minWSPingTimeoutMS, maxWSPingTimeoutMS, timeout)
		}
		if interval > 0 && timeout < 2*interval {
			return fmt.Errorf("mesh config: ws_ping_timeout_ms 不能小于 2 倍 ws_ping_interval_ms（%d）", 2*interval)
		}
	}
	if c.LivenessTimeoutMS == nil {
		c.LivenessTimeoutMS = int64Ptr(defaultLivenessTimeoutMS)
	} else if v := *c.LivenessTimeoutMS; v < minLivenessTimeoutMS || v > maxLivenessTimeoutMS {
		return fmt.Errorf("mesh config: liveness_timeout_ms 需在 %d..%d 之间，实际 %d", minLivenessTimeoutMS, maxLivenessTimeoutMS, v)
	}
	return nil
}

// RelayServerConfig 是一台专用中继服务器的接入参数（对齐 MobiHop [[relays]]）。
type RelayServerConfig struct {
	NodeID string `json:"nodeId"`          // 中继节点 ID（16 hex）
	Addr   string `json:"addr"`            // 中继 UDP 地址，如 203.0.113.10:51830
	Token  string `json:"token,omitempty"` // 准入令牌（只用于计算 BLAKE3 摘要，不写日志/不落盘）
	// Blind 表示这是**零知识公共盲中继**（`mobihop-relay --relay-only`）：
	// 按 PSK 派生的 `room_tag` 分房，不需要令牌（Token 可留空）。
	Blind bool `json:"blind"`
	// TCP 表示用 TCP 连这台中继，而不是 UDP（UDP 被限速 / 阻断时开启）。
	//
	// 前提是中继侧开了 `--tcp-listen`；对端没开时连接会失败并退避重连，
	// 不影响其它通路。
	TCP bool `json:"tcp,omitempty"`
}

// PeerConfig 是静态对端（seed）配置。
// JSON 编解码由 MarshalJSON / UnmarshalJSON 统一成面板的 camelCase，
// 不能只靠结构体 tag（自定义方法会覆盖 tag）。
type PeerConfig struct {
	NodeID    NodeID
	Addr      string // "host:port"
	StaticPub []byte // X25519 静态公钥（32 字节）；IK 握手需预知
	VirtualIP string // 对端虚拟 IP（如 "10.96.0.2"），用于 IP 包→NodeID 查表
	Name      string `json:"name,omitempty"` // 设备名/别名，仅用于面板展示
	// TCP 表示用 TCP 直连这个对端（对端需开启 TCPListen）。
	//
	// Addr 仍填同一台机器的 host:port：开 TCP 时按它走 TCP，不开时走 UDP。
	// 两种传输共用同一套身份与加密，只是承载不同。
	TCP bool `json:"tcp,omitempty"`
}

// ParsePublicAddr 解析 `public_addr`，同时接受 `1.2.3.4:51820`、`[240e::1]:51820`
// 与**裸 IPv6 带端口** `240e::1:51820`。
//
// 裸 IPv6 是用户最常见的写法：直接交给 `net.SplitHostPort` 会报
// "too many colons"，于是看似合法的配置被拒（真机踩到）。这里按最后一个冒号切。
func ParsePublicAddr(raw string) (*net.UDPAddr, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("mesh config: PublicAddr 为空")
	}
	host, portStr, err := net.SplitHostPort(s)
	if err != nil {
		// 再试一次；ip:port 形式（含裸 IPv6）用最后一个冒号切
		if i := strings.LastIndex(s, ":"); i > 0 {
			host, portStr = s[:i], s[i+1:]
		} else {
			return nil, fmt.Errorf("mesh config: PublicAddr 需为 ip:port: %w", err)
		}
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return nil, fmt.Errorf("mesh config: PublicAddr 不是合法 IP: %s", host)
	}
	port, perr := strconv.Atoi(portStr)
	if perr != nil || port <= 0 || port > 65535 {
		return nil, fmt.Errorf("mesh config: PublicAddr 端口非法: %s", portStr)
	}
	return &net.UDPAddr{IP: ip, Port: port}, nil
}

// TCPListenActive 报告是否启用 TCP 直连监听；未显式配置时默认开启（对齐 MobiHop）。
func (c *Config) TCPListenActive() bool {
	return c.TCPListenEnabled == nil || *c.TCPListenEnabled
}

// EffectiveTCPListen 返回生效的 TCP 监听地址（对齐 MobiHop Config::effective_tcp_listen）。
//
// udpListen 是实际生效的 UDP 监听地址（端口顺延后可能与配置值不同）；为空时回退 Listen。
func (c *Config) EffectiveTCPListen(udpListen string) string {
	if !c.TCPListenActive() {
		return ""
	}
	if s := strings.TrimSpace(c.TCPListen); s != "" {
		return s
	}
	if strings.TrimSpace(udpListen) == "" {
		udpListen = c.Listen
	}
	host, port, err := net.SplitHostPort(strings.TrimSpace(udpListen))
	if err != nil {
		return ""
	}
	if host == "" {
		host = "0.0.0.0"
	}
	return net.JoinHostPort(host, port)
}

// Validate 校验配置（fail-closed）。
func (c *Config) Validate() error {
	if c.NetworkName == "" {
		return fmt.Errorf("mesh config: NetworkName 不能为空")
	}
	if len(c.PSK) == 0 {
		return fmt.Errorf("mesh config: PSK 不能为空")
	}
	if c.Listen == "" {
		c.Listen = "0.0.0.0:52018"
	}
	if _, _, err := net.SplitHostPort(c.Listen); err != nil {
		return fmt.Errorf("mesh config: UDP 监听需填写地址和端口")
	}
	// TCP 直连监听：默认开启；显式关闭时忽略地址。填了就必须是合法 host:port。
	// 端口 0 不拦（由内核分配），但要在启动日志里打出实际端口，否则对端无从配置。
	if s := strings.TrimSpace(c.TCPListen); s != "" && c.TCPListenActive() {
		if _, _, err := net.SplitHostPort(s); err != nil {
			return fmt.Errorf("mesh config: TCP 监听需填写地址和端口")
		}
	}
	if c.VirtualIP == "" {
		return fmt.Errorf("mesh config: VirtualIP 不能为空")
	}
	if net.ParseIP(c.VirtualIP) == nil {
		return fmt.Errorf("mesh config: VirtualIP 非法: %s", c.VirtualIP)
	}
	if c.MTU <= 0 {
		c.MTU = 1400
	}
	// public_addr：必须是「非回环 / 非私网 / 非链路本地 / 端口非 0」的 ip:port，
	// 否则写进候选池只会制造假希望（MobiHop validate_public_addr 同款约束）。
	if c.PublicAddr != "" {
		addr, err := ParsePublicAddr(c.PublicAddr)
		if err != nil {
			return err
		}
		if addr.Port == 0 {
			return fmt.Errorf("mesh config: PublicAddr 端口不能为 0")
		}
		switch {
		case addr.IP == nil:
			return fmt.Errorf("mesh config: PublicAddr 必须是 ip:port")
		case addr.IP.IsLoopback():
			return fmt.Errorf("mesh config: PublicAddr 不能是回环地址: %s", c.PublicAddr)
		case addr.IP.IsPrivate():
			return fmt.Errorf("mesh config: PublicAddr 不能是私网地址: %s", c.PublicAddr)
		case addr.IP.IsLinkLocalUnicast():
			return fmt.Errorf("mesh config: PublicAddr 不能是链路本地地址: %s", c.PublicAddr)
		default:
			if v4 := addr.IP.To4(); v4 != nil && v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
				return fmt.Errorf("mesh config: PublicAddr 不能是运营商 CGNAT 地址（100.64.0.0/10）: %s", c.PublicAddr)
			}
		}
	}
	// STUN：nil 用默认池；显式空数组表示关闭探测。
	if c.StunServers == nil {
		c.StunServers = append([]string(nil), DefaultStunServers...)
	}
	if c.StunProbeTimeoutMS <= 0 {
		c.StunProbeTimeoutMS = DefaultStunProbeMS
	}
	if c.StunProbeTimeoutMS < MinStunProbeMS {
		c.StunProbeTimeoutMS = MinStunProbeMS
	}
	if c.StunProbeTimeoutMS > MaxStunProbeMS {
		c.StunProbeTimeoutMS = MaxStunProbeMS
	}
	if err := c.normalizeWSTimeouts(); err != nil {
		return err
	}

	// 云监测台上报间隔归一化（对齐 MobiHop：默认 30s、最低 5s）
	if c.MonitoringIntervalMS <= 0 {
		c.MonitoringIntervalMS = DefaultMonitorIntervalMS
	}
	if c.MonitoringIntervalMS < MinMonitorIntervalMS {
		c.MonitoringIntervalMS = MinMonitorIntervalMS
	}
	if len(c.TunnelPrivate) > 0 && len(c.TunnelPrivate) != 32 {
		return fmt.Errorf("mesh config: TunnelPrivate 必须 32 字节，实际 %d", len(c.TunnelPrivate))
	}
	if len(c.IdentitySeed) > 0 && len(c.IdentitySeed) != 32 {
		return fmt.Errorf("mesh config: IdentitySeed 必须 32 字节，实际 %d", len(c.IdentitySeed))
	}
	c.RelayDomain = strings.TrimSpace(c.RelayDomain)
	if c.RelayDomain != "" {
		if len(c.IdentitySeed) != 32 || len(c.TunnelPrivate) != 32 {
			return fmt.Errorf("mesh: 盲中继自动发现需要本机身份密钥")
		}
		room := ResolveRelayRoomHash(c.RelayRoom, DerivePSK(c.NetworkName, c.PSK))
		uri, err := RelayRoomURL(c.RelayDomain, room, c.NodeID.Hex())
		if err != nil {
			return fmt.Errorf("mesh: 盲中继房间无效: %w", err)
		}
		if strings.ContainsAny(c.RelayDomain, "/?#@") {
			return fmt.Errorf("mesh: 盲中继需填写域名，可附带端口")
		}
		if _, err := ParseWsUrl(uri); err != nil {
			return fmt.Errorf("mesh: 盲中继域名或端口无效")
		}
	}
	// 专用中继条目：NodeID 必须是 16 hex，Addr 必须是 host:port；token 可空（盲中继除外）
	for i, r := range c.RelayServers {
		if r.Addr == "" {
			return fmt.Errorf("mesh config: RelayServers[%d].Addr 为空", i)
		}
		if _, _, err := net.SplitHostPort(r.Addr); err != nil {
			return fmt.Errorf("mesh config: RelayServers[%d].Addr 非法: %w", i, err)
		}
		if r.NodeID != "" {
			if _, err := ParseNodeIDHex(r.NodeID); err != nil {
				return fmt.Errorf("mesh config: RelayServers[%d].NodeID 非法: %w", i, err)
			}
		}
		// 盲中继不需要令牌（按 room_tag 分房）；令牌中继必须给令牌，
		// 否则线上只发空摘要，中继会判 AuthReject 而用户看不出原因。
		if !r.Blind && r.Token == "" {
			return fmt.Errorf("mesh config: RelayServers[%d] 既非 blind 又缺 token", i)
		}
	}
	for i, p := range c.Peers {
		if p.Addr == "" {
			return fmt.Errorf("mesh config: Peers[%d].Addr 为空", i)
		}
		if _, _, err := net.SplitHostPort(p.Addr); err != nil {
			return fmt.Errorf("mesh config: Peers[%d].Addr 非法: %w", i, err)
		}
		if len(p.StaticPub) != 32 {
			return fmt.Errorf("mesh config: Peers[%d].StaticPub 必须 32 字节，实际 %d", i, len(p.StaticPub))
		}
		if net.ParseIP(p.VirtualIP) == nil {
			return fmt.Errorf("mesh config: Peers[%d].VirtualIP 非法: %s", i, p.VirtualIP)
		}
	}
	return nil
}

// tunnelKey 返回本节点的 X25519 静态密钥对。
func (c *Config) tunnelKey() (noise.DHKey, error) {
	cs := noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashBLAKE2s)
	if len(c.TunnelPrivate) == 32 {
		// 从私钥恢复公钥：用 x25519 标量乘（noise 不直接暴露，这里用 DHKey 的 Private
		// 配合首次 WriteMessage 生成——但响应方需要 Public，故用 x/crypto/curve25519 计算）
		pub, err := curve25519Public(c.TunnelPrivate)
		if err != nil {
			return noise.DHKey{}, err
		}
		return noise.DHKey{Private: append([]byte(nil), c.TunnelPrivate...), Public: pub}, nil
	}
	// 随机生成
	return cs.GenerateKeypair(nil)
}
