package mesh

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"strings"
	"time"
)

// 邀请链接（对齐 MobiHop mobihop://join/v1/<base64url(JSON)>，invite.rs:24-55）。
// 用 CFPilot 自己的 scheme 以便区分。
const InviteURIPrefix = "cfpilot-mesh://join/v1/"

// InviteRelayServer 是邀请链接里携带的专用中继接入参数。
// 只有发起方配置了服务器中继时才出现；token 与 PSK 同属敏感信息，链接只 base64 编码。
type InviteRelayServer struct {
	NodeID string `json:"nodeId"`
	Addr   string `json:"addr"`
	Token  string `json:"token,omitempty"`
	Blind  bool   `json:"blind,omitempty"`
}

// InvitePayload 是邀请链接载荷：发起方把「网络参数 + 自己作为一个 peer」编码进去，
// 对端 join 后自动填入，无需手抄 16hex ID / 64hex 公钥。
type InvitePayload struct {
	V         uint8  `json:"v"`
	Network   string `json:"network"`
	PSK       string `json:"psk"`
	Addr      string `json:"addr"`                // 发起方可达的 IP:端口
	NodeID    string `json:"node_id"`             // 发起方 NodeId（16 hex）
	TunnelPub string `json:"tunnel_pub"`          // 发起方 X25519 静态公钥（64 hex）
	VirtualIP string `json:"virtual_ip"`          // 发起方虚拟 IP
	Suggested string `json:"suggested,omitempty"` // 建议对端虚拟 IP
	Exp       int64  `json:"exp,omitempty"`       // 过期时间 Unix 秒，0=永久
	// SID 是 meshd 的邀请会话 ID（非密钥材料）。加入方不需要理解它；
	// 发起方用它把「这条链接」与「后来出现的设备」对应起来，便于记录与移除。
	SID string `json:"sid,omitempty"`
	// Alias 是发起方设备名（监测台 alias / 主机名），让加入方节点列表能显示对端设备名。
	Alias string `json:"alias,omitempty"`

	// 云监测台上报参数（可选）：让被邀请方入网后**自动上报**，
	// 不必再手工抄 Worker 地址与令牌。
	// 注意：这与 PSK 同属敏感信息（令牌泄露 = 他人可伪造上报），
	// 所以和 PSK 一样只 base64、明文警示勿公开分享。
	MonitorEndpoint   string `json:"monitoring_endpoint,omitempty"`
	MonitorToken      string `json:"monitoring_token,omitempty"`
	MonitorIntervalMS int64  `json:"monitoring_interval_ms,omitempty"`
	MonitorAlias      string `json:"monitor_alias,omitempty"`

	// 盲中继配置（可选）：跨 NAT 时对端需要知道同一条中继与房间，
	// 否则只能直连。邀请链接一并带上，B 无需手抄。
	RelayDomain    string `json:"relay_domain,omitempty"`
	RelayRoom      string `json:"relay_room,omitempty"`
	RelayConnectIP string `json:"relay_connect_ip,omitempty"`
	// RelayServers 是专用 UDP 中继（云服务器 mobihop-relay）接入参数。
	// 不带上它，被邀请方就只能直连 —— 发起方用云服务器中继时组网会断在半路。
	RelayServers []InviteRelayServer `json:"relay_servers,omitempty"`
}

// ReachableListenAddr 把「监听地址」换成对端**可直连**的地址。
//
// 邀请链接里的 addr 如果照抄面板默认的 `0.0.0.0:51820`，对端根本连不上
// 0.0.0.0（UDP 发往通配地址会被丢弃），表现为「握手一直不成功」。
// 这里在生链接时换成本机真实网卡地址：优先全球 IPv6（免 NAT），再选物理
// 网卡的私网 IPv4；EasyTier / TUN / 虚拟网卡必须排除，否则会把虚拟 IP
// 当对端地址发出去，形成隧道自环。
//
// 返回原值时说明没有做替换（要么本来就可直连，要么找不到可用网卡）。
func ReachableListenAddr(listen string) string {
	trimmed := strings.TrimSpace(listen)
	if trimmed == "" {
		trimmed = "0.0.0.0:51820"
	}
	host, port, err := net.SplitHostPort(trimmed)
	if err != nil {
		return listen
	}
	if host != "" && net.ParseIP(host) != nil && !isWildcardHost(host) {
		return trimmed // 已是具体地址，尊重用户填写
	}
	if port == "" {
		port = "51820"
	}
	return inviteListenAddr(trimmed, port, reachableInterfaceAddrs())
}

func inviteListenAddr(fallback, port string, addrs []inviteAddr) string {
	var bestV6 *inviteAddr
	var physicalV4 string
	for i := range addrs {
		c := addrs[i]
		if !reachableInterface(c.IP) {
			continue
		}
		if c.IP.To4() == nil {
			if bestV6 == nil || stableIPv6(c, *bestV6) {
				bestV6 = &addrs[i]
			}
			continue
		}
		if physicalV4 == "" {
			physicalV4 = c.IP.String()
		}
	}
	if bestV6 != nil {
		return net.JoinHostPort(bestV6.IP.String(), port)
	}
	if physicalV4 != "" {
		return net.JoinHostPort(physicalV4, port)
	}
	return fallback
}

// stableIPv6 判断 a 是否比 b 更值得写进邀请链接：
// 非 /128 前缀（SLAAC 的 /64）优先于 /128（DHCPv6 IA_NA 租约）。
func stableIPv6(a, b inviteAddr) bool {
	aLease := a.Prefix >= 128 || a.Prefix <= 0
	bLease := b.Prefix >= 128 || b.Prefix <= 0
	return bLease && !aLease
}

func isWildcardHost(host string) bool {
	ip := net.ParseIP(host)
	return ip == nil || ip.IsUnspecified()
}

// reachableInterface 排除不能作为 UDP 对端地址的地址类型。
func reachableInterface(ip net.IP) bool {
	if ip == nil || !ip.IsGlobalUnicast() {
		return false
	}
	if v4 := ip.To4(); v4 != nil {
		// 100.64.0.0/10 是运营商 CGNAT，不可作为对端地址。
		if v4[0] == 100 && v4[1] >= 64 && v4[1] <= 127 {
			return false
		}
		return true
	}
	return !ip.IsPrivate()
}

// reachableInterfaceName 排除常见虚拟网卡 / TUN / VPN 接口（Windows / Linux / macOS）。
func reachableInterfaceName(name string) bool {
	lower := strings.ToLower(name)
	for _, prefix := range []string{
		"cfpilot", "mobihop", "easytier", "et_", "tap", "tun", "wintun", "wsl", "veth",
		"vmnet", "virtualbox", "vmware", "hyper-v", "vswitch", "docker", "lo", "utun",
	} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	return true
}

// inviteAddr 是邀请链接的一个候选地址。
//
// Prefix 是网卡上的前缀长度（/64 的 SLAAC 地址 vs /128 的 DHCPv6 IA_NA 租约）：
// Windows 上 DHCPv6 常发 /128 且租约只有几小时，重启/续租就换地址 ——
// 写进邀请链接等于给对端一个会过期的地址。SLAAC 的 /64 由 RA 前缀 +
// 稳定接口标识派生，跨重启不变，因此优先。
type inviteAddr struct {
	IP     net.IP
	Prefix int
}

// reachableInterfaceAddrs 按接口逐个收集可用地址（含前缀长度），排除虚拟 NIC。
func reachableInterfaceAddrs() []inviteAddr {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil
	}
	out := make([]inviteAddr, 0, len(ifs))
	for _, iface := range ifs {
		if iface.Flags&net.FlagUp == 0 || !reachableInterfaceName(iface.Name) {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok || !reachableInterface(ipnet.IP) {
				continue
			}
			bits, _ := ipnet.Mask.Size()
			out = append(out, inviteAddr{IP: ipnet.IP, Prefix: bits})
		}
	}
	return out
}

// reachableInterfaceIPs 只取地址部分（打洞候选 / 冒烟用途）。
func reachableInterfaceIPs() []net.IP {
	addrs := reachableInterfaceAddrs()
	out := make([]net.IP, 0, len(addrs))
	for _, a := range addrs {
		out = append(out, a.IP)
	}
	return out
}

// localIPv4s 收集本机所有非回环 IPv4（冒烟环境可能为空）。
func localIPv4s() []string {
	out := make([]string, 0, 4)
	for _, ip := range reachableInterfaceIPs() {
		if v4 := ip.To4(); v4 != nil {
			out = append(out, v4.String())
		}
	}
	return out
}

// NextPeerIP 在 self 所在的 /24 里找一个尚未占用的虚拟 IP。
// used 可以包含本机、在线对端以及未使用邀请的预留地址；其它网段会被忽略。
// .0 / .1 / .255 保留给网络号、网关与广播地址。
func NextPeerIP(self string, used []string) (string, bool) {
	ip := net.ParseIP(strings.TrimSpace(self)).To4()
	if ip == nil {
		return "", false
	}
	var taken [256]bool
	taken[0], taken[1], taken[255] = true, true, true
	taken[ip[3]] = true
	for _, raw := range used {
		other := net.ParseIP(strings.TrimSpace(raw)).To4()
		if other == nil || other[0] != ip[0] || other[1] != ip[1] || other[2] != ip[2] {
			continue
		}
		taken[other[3]] = true
	}
	for last := 2; last <= 254; last++ {
		if taken[last] {
			continue
		}
		return fmt.Sprintf("%d.%d.%d.%d", ip[0], ip[1], ip[2], last), true
	}
	return "", false
}

// BuildInvite 生成邀请链接。
// ttlSeconds=0 表示永久；>0 则设置过期时间。
func BuildInvite(p InvitePayload, ttlSeconds int64) (string, error) {
	if strings.TrimSpace(p.Network) == "" || p.PSK == "" {
		return "", fmt.Errorf("生成邀请链接需要网络名与 PSK")
	}
	if strings.TrimSpace(p.Alias) == "" {
		if host, err := os.Hostname(); err == nil {
			p.Alias = strings.TrimSpace(host)
		}
	}
	p.Alias = printableAlias(p.Alias)
	p.V = 1
	// 监听地址若是通配（0.0.0.0 / ::），换成对端能直连的本机 IPv4。
	p.Addr = ReachableListenAddr(p.Addr)
	// 建议对端虚拟 IP：**同一 /24 内顺延最后一段**。
	// 组网要求同网段（TUN 固定 /24 且不给对端加主机路由），
	// 让对端自己填很容易写成另一个网段（如 10.98.0.2），那是最常见的连不上原因。
	if strings.TrimSpace(p.Suggested) == "" {
		if ip := net.ParseIP(strings.TrimSpace(p.VirtualIP)); ip != nil {
			if v4 := ip.To4(); v4 != nil {
				last := int(v4[3]) + 1
				if last > 254 {
					last = 2 // .255 是广播地址，回绕到一个安全值
				}
				p.Suggested = fmt.Sprintf("%d.%d.%d.%d", v4[0], v4[1], v4[2], last)
			}
		}
	}
	if ttlSeconds > 0 {
		p.Exp = time.Now().Unix() + ttlSeconds
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	return InviteURIPrefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

func printableAlias(raw string) string {
	var out strings.Builder
	for _, r := range raw {
		if r < 32 || r == 127 || r == 0xfffd {
			continue
		}
		out.WriteRune(r)
	}
	return strings.TrimSpace(out.String())
}

// ParseInvite 解析并校验邀请链接。
func ParseInvite(uri string) (*InvitePayload, error) {
	if !strings.HasPrefix(uri, InviteURIPrefix) {
		return nil, fmt.Errorf("不是有效的 CFPilot mesh 邀请链接（前缀应为 %s）", InviteURIPrefix)
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(uri, InviteURIPrefix))
	if err != nil {
		return nil, fmt.Errorf("邀请链接编码非法: %w", err)
	}
	if len(raw) > 8192 {
		return nil, fmt.Errorf("邀请链接过长")
	}
	var p InvitePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("邀请链接内容非法: %w", err)
	}
	if p.V != 1 {
		return nil, fmt.Errorf("不支持的邀请链接版本 %d", p.V)
	}
	if strings.TrimSpace(p.Network) == "" || p.PSK == "" {
		return nil, fmt.Errorf("邀请链接缺少网络名或 PSK")
	}
	if p.Exp > 0 && time.Now().Unix() >= p.Exp {
		return nil, fmt.Errorf("邀请链接已过期")
	}
	// 校验编码字段
	if p.NodeID != "" {
		if _, err := ParseNodeIDHex(p.NodeID); err != nil {
			return nil, fmt.Errorf("邀请链接里的节点 ID 非法: %w", err)
		}
	}
	return &p, nil
}

// SensitiveWarning 返回邀请链接的敏感提示（PSK 明文在链接里，base64 非加密）。
func SensitiveWarning() string {
	return "邀请链接里包含网络密钥、专用中继令牌（仅 base64 编码，非加密）。" +
		"泄露=他人可加入你的网络；永久链接没有到期时间，只能全网轮换 PSK 或重建网络。请勿发到公开群/日志/issue。"
}
