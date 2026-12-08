//go:build mesh

package mesh

import (
	"encoding/json"
	"testing"
)

// TestConfigTCPListenJSONContract 验证 tcpListen 的 JSON 契约（面板读写同一字段）。
func TestConfigTCPListenJSONContract(t *testing.T) {
	cfg := Config{TCPListen: "0.0.0.0:51821"}
	b, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	if got, _ := raw["tcpListen"].(string); got != "0.0.0.0:51821" {
		t.Fatalf("tcpListen = %v，期望 0.0.0.0:51821", raw["tcpListen"])
	}

	// 留空时字段应被 omitempty 省略，老配置不受影响。
	empty, err := json.Marshal(Config{})
	if err != nil {
		t.Fatal(err)
	}
	var emptyRaw map[string]any
	if err := json.Unmarshal(empty, &emptyRaw); err != nil {
		t.Fatal(err)
	}
	if _, ok := emptyRaw["tcpListen"]; ok {
		t.Fatal("未配置时不应输出 tcpListen")
	}
}

// TestPeerConfigTCPJSONRoundTrip 验证对端 tcp 开关经 JSON 往返不丢。
func TestPeerConfigTCPJSONRoundTrip(t *testing.T) {
	orig := PeerConfig{Addr: "10.0.0.2:51820", VirtualIP: "10.99.0.2", TCP: true}
	b, err := json.Marshal(orig)
	if err != nil {
		t.Fatal(err)
	}
	var got PeerConfig
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if !got.TCP {
		t.Fatal("tcp 开关在 JSON 往返中丢失")
	}

	// 缺省（老配置没有该键）必须是 false，走 UDP。
	var legacy PeerConfig
	if err := json.Unmarshal([]byte(`{"addr":"10.0.0.2:51820","virtualIp":"10.99.0.2"}`), &legacy); err != nil {
		t.Fatal(err)
	}
	if legacy.TCP {
		t.Fatal("缺省应走 UDP，不应启用 TCP")
	}
}

// TestRelayServerConfigTCPJSON 验证中继 tcp 开关的 JSON 契约。
func TestRelayServerConfigTCPJSON(t *testing.T) {
	b, err := json.Marshal(RelayServerConfig{Addr: "1.2.3.4:51830", TCP: true})
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	if v, _ := raw["tcp"].(bool); !v {
		t.Fatal("中继 tcp 开关未输出")
	}
}

// TestConfigValidateTCPListen 验证 TCP 监听地址的 fail-closed 校验。
func TestConfigValidateTCPListen(t *testing.T) {
	base := func(addr string) Config {
		return Config{
			NodeID:      NodeID{1},
			NetworkName: "n", PSK: "p",
			Listen: "127.0.0.1:51820", TCPListen: addr,
			VirtualIP: "10.99.0.1",
		}
	}
	v := base("127.0.0.1:51821")
	if err := (&v).Validate(); err != nil {
		t.Fatalf("合法 TCP 监听被拒: %v", err)
	}
	bad := base("127.0.0.1")
	if err := (&bad).Validate(); err == nil {
		t.Fatal("缺少端口的 TCP 监听应被拒")
	}
	off := base("")
	if err := (&off).Validate(); err != nil {
		t.Fatalf("留空应表示关闭而不是报错: %v", err)
	}
}
