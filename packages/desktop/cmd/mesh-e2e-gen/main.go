// 真机 E2E 配置生成器（**仅测试用**，不随产品发布）。
//
// 用固定种子派生两端身份，输出可直接 POST 给 cfpilot-meshd 的 JSON：
//
//	mesh-A.json（节点 A，10.97.0.1，对端地址 <addr-b>:52018）
//	mesh-B.json（节点 B，10.97.0.2，对端地址 <addr-a>:52018）
//
// 用法：
//
//	go run ./cmd/mesh-e2e-gen -dir ../../e2e -addr-a <A 的可达 IP> -addr-b <B 的可达 IP>
//
// 跨 NAT 打洞验收再加两个参数（见 internal/mesh/E2E_TEST.md「真机打洞验收」）：
// go run ./cmd/mesh-e2e-gen -dir ../../e2e -relay-domain <中继域名> -relay-only
//
// 然后分别在两台机器上：
//
//	cfpilot-meshd --console          # Windows 调试模式（或安装为服务）
//	sudo ./cfpilot-meshd             # Linux
//	curl -X POST http://127.0.0.1:19727/api/mesh/start \
//	     -H 'Content-Type: application/json' --data-binary @mesh-A.json
//
// 详见 internal/mesh/E2E_TEST.md。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/mesh"
)

// endpoint 把 -addr-a / -addr-b 归一化成 host:port。
//
// ⚠️ 必须用 net.JoinHostPort，不能直接拼 ":" + 端口：IPv6 地址本身带冒号，
// 裸拼会得到 `240e:...:52018` 这种形式，SplitHostPort 解析失败（too many colons），
// 于是 IPv6 直连的配置根本生成不出来。
//
// 入参允许两种写法：裸地址（补默认端口）或已带端口的 host:port / [v6]:port。
func endpoint(host string) string {
	host = strings.TrimSpace(host)
	if h, port, err := net.SplitHostPort(host); err == nil && h != "" && port != "" {
		return net.JoinHostPort(strings.Trim(h, "[]"), port)
	}
	// 裸 IPv6 可能带方括号，也可能不带；JoinHostPort 会按需补上。
	return net.JoinHostPort(strings.Trim(host, "[]"), strconv.Itoa(mesh.DefaultListenPort))
}

func fill(v byte) (out [32]byte) {
	for i := range out {
		out[i] = v
	}
	return out
}

func main() {
	outDir := flag.String("dir", "e2e", "输出目录")
	addrA := flag.String("addr-a", "10.126.126.6", "A 的可达地址（对端 B 用它连 A）")
	addrB := flag.String("addr-b", "10.126.126.20", "B 的可达地址（对端 A 用它连 B）")
	vipA := flag.String("vip-a", "10.97.0.1", "A 的虚拟 IP")
	vipB := flag.String("vip-b", "10.97.0.2", "B 的虚拟 IP")
	network := flag.String("network", "e2e-net", "网络名")
	psk := flag.String("psk", "e2e-psk-1234567890", "PSK")
	// 跨 NAT 打洞验收：两端先进同一个盲中继房间，再靠 Punch 升级直连。
	// -relay-only 把静态对端地址换成 RFC 5737 文档段（不可达），
	// 强制「先中继、后打洞」这条路径，避免直连可达时打洞根本不触发。
	relayDomain := flag.String("relay-domain", "", "盲中继域名（留空 = 不用中继，只直连）")
	relayRoom := flag.String("relay-room", "c0ffee1234abcd", "盲中继房间名（8-64 位小写 hex）")
	relayOnly := flag.Bool("relay-only", false, "静态对端地址填不可达占位地址，强制走中继+打洞")
	v4Only := flag.Bool("v4-only", false, "关闭双栈监听并跳过 IPv6 候选（两端都有公网 IPv6 时必须开，否则握手直接走 IPv6，打洞逻辑不会执行）")
	flag.Parse()
	if *relayOnly && *relayDomain == "" {
		panic("-relay-only 需要同时给 -relay-domain")
	}

	idA, err := mesh.IdentityFromSeeds(fill(0x01), fill(0x11))
	if err != nil {
		panic(err)
	}
	idB, err := mesh.IdentityFromSeeds(fill(0x02), fill(0x22))
	if err != nil {
		panic(err)
	}

	base := func(self *mesh.Identity, vip string, peer *mesh.Identity, peerVIP, peerAddr string) mesh.Config {
		if *relayOnly {
			// 192.0.2.0/24 是 RFC 5737 文档段，只作「这里本来就不该连通」的占位。
			peerAddr = "192.0.2.1"
		}
		peerEP := endpoint(peerAddr)
		return mesh.Config{
			NodeID:        self.NodeID,
			NetworkName:   *network,
			PSK:           *psk,
			IdentitySeed:  self.IdentitySeed[:],
			TunnelPrivate: self.TunnelSeed[:],
			VirtualIP:     vip,
			Listen:        "0.0.0.0:" + strconv.Itoa(mesh.DefaultListenPort),
			// 强制 udp4：Go 在 Listen=0.0.0.0 时默认绑 [::]，IPv6 直连会绕过打洞。
			DisableListenDual: *v4Only,
			MTU:               1400,
			Verbose:           true,
			RelayDomain:       *relayDomain,
			RelayRoom:         *relayRoom,
			Peers: []mesh.PeerConfig{{
				NodeID:    peer.NodeID,
				Addr:      peerEP,
				StaticPub: peer.TunnelPub,
				VirtualIP: peerVIP,
			}},
		}
	}

	cfgA := base(idA, *vipA, idB, *vipB, *addrB)
	cfgB := base(idB, *vipB, idA, *vipA, *addrA)
	if err := cfgA.Validate(); err != nil {
		panic("A 配置非法: " + err.Error())
	}
	if err := cfgB.Validate(); err != nil {
		panic("B 配置非法: " + err.Error())
	}

	if err := os.MkdirAll(*outDir, 0o755); err != nil {
		panic(err)
	}
	for name, cfg := range map[string]mesh.Config{"mesh-A.json": cfgA, "mesh-B.json": cfgB} {
		raw, err := json.MarshalIndent(cfg, "", "  ")
		if err != nil {
			panic(err)
		}
		path := filepath.Join(*outDir, name)
		if err := os.WriteFile(path, raw, 0o600); err != nil {
			panic(err)
		}
		fmt.Printf("已写出 %s\n", path)
	}
	fmt.Printf("A nodeId=%s vip=%s peer=%s relay=%s\n", idA.NodeID.Hex(), *vipA, *addrB, *relayDomain)
	fmt.Printf("B nodeId=%s vip=%s peer=%s relay=%s\n", idB.NodeID.Hex(), *vipB, *addrA, *relayDomain)
}
