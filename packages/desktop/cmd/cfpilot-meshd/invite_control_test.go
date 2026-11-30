//go:build mesh

package main

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/mesh"
)

const (
	testSelfID = "aaaaaaaaaaaaaaaa"
	testPeerID = "bbbbbbbbbbbbbbbb"
)

type inviteTestLifecycle struct {
	mu      sync.Mutex
	status  mesh.Status
	blocked map[mesh.NodeID]bool
}

func (lifecycle *inviteTestLifecycle) Start(context.Context) error {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	lifecycle.status.Running = true
	return nil
}

func (lifecycle *inviteTestLifecycle) Stop() error {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	lifecycle.status.Running = false
	return nil
}

func (lifecycle *inviteTestLifecycle) Status() mesh.Status {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	status := lifecycle.status
	status.Peers = append([]mesh.Peer(nil), lifecycle.status.Peers...)
	for i := range status.Peers {
		id, err := mesh.ParseNodeIDHex(status.Peers[i].NodeID)
		if err != nil || !lifecycle.blocked[id] {
			continue
		}
		status.Peers[i].Blocked = true
		status.Peers[i].Online = false
		status.Peers[i].State = "已断开（本机）"
	}
	return status
}

func (lifecycle *inviteTestLifecycle) DisconnectPeer(id mesh.NodeID) error {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	if !lifecycle.knowsLocked(id) {
		return context.Canceled
	}
	lifecycle.blocked[id] = true
	return nil
}

func (lifecycle *inviteTestLifecycle) ReconnectPeer(id mesh.NodeID) error {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	if !lifecycle.blocked[id] {
		return context.Canceled
	}
	delete(lifecycle.blocked, id)
	return nil
}

func (lifecycle *inviteTestLifecycle) BlockedPeer(id mesh.NodeID) bool {
	lifecycle.mu.Lock()
	defer lifecycle.mu.Unlock()
	return lifecycle.blocked[id]
}

func (lifecycle *inviteTestLifecycle) knowsLocked(id mesh.NodeID) bool {
	for _, peer := range lifecycle.status.Peers {
		if peer.NodeID == id.Hex() {
			return true
		}
	}
	return false
}

func TestMeshProfileDeleteCleansNetworkInvites(t *testing.T) {
	profiles, err := mesh.NewProfileStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cfg := mesh.Config{NetworkName: "test", PSK: "secret", VirtualIP: "10.97.0.2"}
	if err := profiles.Save("test", cfg); err != nil {
		t.Fatal(err)
	}
	invites, err := mesh.NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := invites.Create(mesh.InvitePayload{
		Network: "test", PSK: "secret", NodeID: testSelfID, VirtualIP: "10.97.0.2",
	}, 7200, nil); err != nil {
		t.Fatal(err)
	}
	control := &meshControl{invites: invites}
	handler := control.handler(profiles)

	result := meshRequest(handler, http.MethodPost, "/api/mesh/profiles", `{"action":"delete","name":"test"}`)
	if result.Code != http.StatusOK {
		t.Fatalf("删除档案响应 = %d，响应 = %s", result.Code, result.Body)
	}
	if got := profiles.State().Profiles; len(got) != 0 {
		t.Fatalf("档案未删除: %+v", got)
	}
	if got := invites.List("test"); len(got) != 0 {
		t.Fatalf("删除档案后邀请未清理: %+v", got)
	}
}

func TestMeshInviteAndPeerHandlers(t *testing.T) {
	peerID, err := mesh.ParseNodeIDHex(testPeerID)
	if err != nil {
		t.Fatal(err)
	}
	lifecycle := &inviteTestLifecycle{
		status: mesh.Status{
			Network:   "test",
			NodeID:    testSelfID,
			VirtualIP: "10.97.0.2",
			Listen:    "0.0.0.0:51820",
			Peers:     []mesh.Peer{{NodeID: testPeerID, VirtualIP: "10.97.0.3", State: "已连接", Online: true}},
		},
		blocked: make(map[mesh.NodeID]bool),
	}
	invites, err := mesh.NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	control := &meshControl{
		newLifecycle: func(mesh.Config) mesh.Lifecycle { return lifecycle },
		invites:      invites,
	}
	handler := control.handler(nil)

	assertMeshAction(t, meshRequest(handler, http.MethodPost, "/api/mesh/invites", `{"payload":{"psk":"secret"},"ttlSeconds":7200}`), http.StatusBadRequest)
	assertMeshAction(t, meshRequest(handler, http.MethodPost, mesh.APIMeshStart, meshConfigJSON), http.StatusOK)

	created := meshRequest(handler, http.MethodPost, "/api/mesh/invites", `{"payload":{"psk":"secret"},"ttlSeconds":7200}`)
	if created.Code != http.StatusOK {
		t.Fatalf("生成邀请响应 = %d，响应 = %s", created.Code, created.Body)
	}
	var response inviteCreateResponse
	if err := json.Unmarshal(created.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if !response.OK || response.Session.ID == "" || response.URI == "" {
		t.Fatalf("生成邀请响应不完整: %+v", response)
	}
	payload, err := mesh.ParseInvite(response.URI)
	if err != nil {
		t.Fatal(err)
	}
	if payload.SID != response.Session.ID || payload.Network != "test" || payload.NodeID != testSelfID || payload.PSK != "test" {
		t.Fatalf("邀请载荷未使用运行中节点: %+v", payload)
	}
	if payload.Exp <= time.Now().Unix() {
		t.Fatalf("邀请过期时间未生效: %d", payload.Exp)
	}
	if payload.Suggested != "10.97.0.4" || response.Session.SuggestedIP != "10.97.0.4" {
		t.Fatalf("建议地址应避开本机与在线对端: payload=%q session=%q", payload.Suggested, response.Session.SuggestedIP)
	}

	// 第二条邀请必须换一个地址，不能把同一个建议 IP 发给两台新设备。
	second := meshRequest(handler, http.MethodPost, "/api/mesh/invites", "{\"payload\":{\"psk\":\"secret\"},\"ttlSeconds\":7200}")
	if second.Code != http.StatusOK {
		t.Fatalf("第二条邀请响应 = %d，响应 = %s", second.Code, second.Body)
	}
	var secondResponse inviteCreateResponse
	if err := json.Unmarshal(second.Body.Bytes(), &secondResponse); err != nil {
		t.Fatal(err)
	}
	secondPayload, err := mesh.ParseInvite(secondResponse.URI)
	if err != nil {
		t.Fatal(err)
	}
	if secondPayload.Suggested != "10.97.0.5" {
		t.Fatalf("第二条邀请建议地址 = %q，期望 10.97.0.5", secondPayload.Suggested)
	}

	list := meshRequest(handler, http.MethodGet, "/api/mesh/invites", "")
	if list.Code != http.StatusOK {
		t.Fatalf("邀请列表响应 = %d，响应 = %s", list.Code, list.Body)
	}
	var sessions []mesh.InviteSession
	if err := json.Unmarshal(list.Body.Bytes(), &sessions); err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 2 || sessions[0].ID != secondResponse.Session.ID || sessions[1].ID != response.Session.ID {
		t.Fatalf("邀请列表 = %+v", sessions)
	}

	assertMeshAction(t, meshRequest(handler, http.MethodPost, "/api/mesh/peers/"+testPeerID+"/disconnect", ""), http.StatusOK)
	if got := invites.BlockedIDs("test"); len(got) != 1 || got[0] != peerID {
		t.Fatalf("断开名单 = %v", got)
	}
	if peer := control.status().Peers[0]; !peer.Blocked || peer.Online {
		t.Fatalf("断开后状态 = %+v", peer)
	}

	assertMeshAction(t, meshRequest(handler, http.MethodPost, "/api/mesh/peers/"+testPeerID+"/unblock", ""), http.StatusOK)
	if got := invites.BlockedIDs("test"); len(got) != 0 {
		t.Fatalf("恢复后断开名单 = %v", got)
	}
	if peer := control.status().Peers[0]; peer.Blocked || !peer.Online {
		t.Fatalf("恢复后状态 = %+v", peer)
	}

	assertMeshAction(t, meshRequest(handler, http.MethodDelete, "/api/mesh/invites/"+response.Session.ID, ""), http.StatusOK)
	list = meshRequest(handler, http.MethodGet, "/api/mesh/invites", "")
	if err := json.Unmarshal(list.Body.Bytes(), &sessions); err != nil {
		t.Fatal(err)
	}
	if len(sessions) != 2 || !sessions[1].Revoked || sessions[0].Revoked {
		t.Fatalf("撤销后邀请列表 = %+v", sessions)
	}
}
