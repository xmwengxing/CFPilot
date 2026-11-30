package mesh

import (
	"encoding/base64"
	"encoding/json"
	"strings"
	"testing"
)

// 面板 / meshd 之间用 JSON 传配置：nodeId 与 peers.staticPub 都是**十六进制字符串**。
// 早前只实现了 MessagePack 编解码，JSON 解码直接报
// 「cannot unmarshal string into Go struct field Config.nodeId of type mesh.NodeID」。
func TestConfigJSONAcceptsHexNodeIDAndPub(t *testing.T) {
	hexPub := strings.Repeat("11", 32) // 32 字节 → 64 hex
	payload := `{
		"nodeId":"0100000000000001",
		"networkName":"n","psk":"s","virtualIp":"10.97.0.1",
		"listen":"0.0.0.0:51820",
		"peers":[{"nodeId":"0200000000000002","addr":"1.2.3.4:51820",
		          "staticPub":"` + hexPub + `","virtualIp":"10.97.0.2"}]
	}`
	var cfg Config
	if err := json.Unmarshal([]byte(payload), &cfg); err != nil {
		t.Fatalf("十六进制配置解码失败: %v", err)
	}
	if cfg.NodeID.Hex() != "0100000000000001" {
		t.Errorf("NodeID = %s", cfg.NodeID.Hex())
	}
	if len(cfg.Peers) != 1 {
		t.Fatalf("peers = %d", len(cfg.Peers))
	}
	if got := cfg.Peers[0].NodeID.Hex(); got != "0200000000000002" {
		t.Errorf("peer NodeID = %s", got)
	}
	if len(cfg.Peers[0].StaticPub) != 32 {
		t.Errorf("staticPub 长度 = %d，期望 32（hex 应被解码）", len(cfg.Peers[0].StaticPub))
	}
	if err := cfg.Validate(); err != nil {
		t.Errorf("解码后应通过校验: %v", err)
	}
}

func TestConfigJSONAcceptsBase64Pub(t *testing.T) {
	pub := make([]byte, 32)
	for i := range pub {
		pub[i] = 0x22
	}
	b64 := base64.StdEncoding.EncodeToString(pub)
	payload := `{"nodeId":"0100000000000001","networkName":"n","psk":"s",
		"virtualIp":"10.97.0.1",
		"peers":[{"nodeId":"0200000000000002","addr":"1.2.3.4:51820",
		          "staticPub":"` + b64 + `","virtualIp":"10.97.0.2"}]}`
	var cfg Config
	if err := json.Unmarshal([]byte(payload), &cfg); err != nil {
		t.Fatalf("base64 配置解码失败: %v", err)
	}
	if len(cfg.Peers[0].StaticPub) != 32 {
		t.Errorf("staticPub 长度 = %d", len(cfg.Peers[0].StaticPub))
	}
}

func TestConfigJSONRejectsBadNodeID(t *testing.T) {
	var cfg Config
	err := json.Unmarshal([]byte(`{"nodeId":"xyz","networkName":"n","psk":"s","virtualIp":"10.97.0.1"}`), &cfg)
	if err == nil {
		t.Fatal("非法 nodeId 应该报错")
	}
}

// NodeID 的输出侧也必须是 hex 字符串（meshd 的状态/日志与面板互通依赖它）
func TestNodeIDJSONRoundTrip(t *testing.T) {
	id := NodeID{1, 2, 3, 4, 5, 6, 7, 8}
	b, err := json.Marshal(id)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `"0102030405060708"` {
		t.Errorf("MarshalJSON = %s", b)
	}
	var got NodeID
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got != id {
		t.Errorf("往返不一致: %v != %v", got, id)
	}
}

func TestConfigJSONAllowsEmptyNodeID(t *testing.T) {
	// 身份接口还没返回时 UI 会传空 nodeId；内核会用 identitySeed 重新派生，
	// 这里不能报 400（否则用户看到的是「点了启动就失败」）。
	var cfg Config
	payload := `{"nodeId":"","networkName":"n","psk":"s","virtualIp":"10.97.0.1"}`
	if err := json.Unmarshal([]byte(payload), &cfg); err != nil {
		t.Fatalf("空 nodeId 应被容忍: %v", err)
	}
	if cfg.NodeID != (NodeID{}) {
		t.Errorf("空 nodeId 应解成零值，实际 %v", cfg.NodeID)
	}
}

// 面板/档案层按 camelCase 读取配置。Go 默认编码是字段名（NetworkName/Psk…），
// 曾导致 meshd 重启后档案回填为空、点「重启组网」报 NetworkName 不能为空。
func TestConfigJSONMarshalUsesPanelFieldNames(t *testing.T) {
	cfg := Config{
		NodeID:               NodeID{1, 2, 3, 4, 5, 6, 7, 8},
		NetworkName:          "n",
		PSK:                  "s",
		VirtualIP:            "10.97.0.1",
		RelayServers:         []RelayServerConfig{{NodeID: "0100000000000002", Addr: "1.2.3.4:51830", Token: "t"}},
		Peers:                []PeerConfig{{NodeID: NodeID{2, 0, 0, 0, 0, 0, 0, 2}, Addr: "1.2.3.4:51820", VirtualIP: "10.97.0.2", Name: "peer"}},
		MonitoringEndpoint:   "https://monitor.example/api",
		MonitoringIntervalMS: 30000,
		StunServers:          []string{},
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"nodeId", "networkName", "psk", "virtualIp", "relayServers", "monitoringEndpoint", "monitoringIntervalMs", "stunServers", "enableDegrade"} {
		if _, ok := fields[key]; !ok {
			t.Errorf("缺少面板字段 %q: %s", key, raw)
		}
	}
	if _, ok := fields["NetworkName"]; ok {
		t.Errorf("不应再输出 Go 字段名 NetworkName: %s", raw)
	}
	if string(fields["stunServers"]) != "[]" {
		t.Errorf("显式空 STUN 必须保留为 []，实际 %s", fields["stunServers"])
	}
	var relays []map[string]json.RawMessage
	if err := json.Unmarshal(fields["relayServers"], &relays); err != nil || len(relays) != 1 {
		t.Fatalf("relayServers 解析失败: %v (%s)", err, fields["relayServers"])
	}
	for _, key := range []string{"nodeId", "addr", "token"} {
		if _, ok := relays[0][key]; !ok {
			t.Errorf("relayServers[0] 缺少 %q: %s", key, fields["relayServers"])
		}
	}
	var peers []map[string]json.RawMessage
	if err := json.Unmarshal(fields["peers"], &peers); err != nil || len(peers) != 1 {
		t.Fatalf("peers 解析失败: %v (%s)", err, fields["peers"])
	}
	for _, key := range []string{"nodeId", "addr", "virtualIp", "name"} {
		if _, ok := peers[0][key]; !ok {
			t.Errorf("peers[0] 缺少 %q: %s", key, fields["peers"])
		}
	}
	if _, ok := peers[0]["NodeID"]; ok {
		t.Errorf("peer 不应输出 Go 字段名 NodeID: %s", fields["peers"])
	}
}

// 显式 false 不能被 omitempty 丢掉：否则「关闭降级/打洞」保存后会变回默认 true。
func TestConfigJSONRoundTripPreservesExplicitFalse(t *testing.T) {
	in := Config{
		NetworkName: "n", PSK: "s", VirtualIP: "10.97.0.1",
		EnableDegrade: false, DisablePunch: true, EnablePortMap: false,
		StunServers: []string{},
	}
	raw, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var out Config
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	if out.EnableDegrade || !out.DisablePunch || out.EnablePortMap {
		t.Errorf("布尔开关往返丢失: %+v", out)
	}
	if out.StunServers == nil {
		t.Error("显式空 STUN 往返后不能变成 nil（会重新启用默认池）")
	}
}
