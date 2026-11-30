//go:build mesh

package mesh

import (
	"path/filepath"
	"testing"
	"time"
)

func TestInviteStoreTracksGuestsAndBlocks(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	store, err := NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store.now = func() time.Time { return now }
	payload := InvitePayload{
		Network: "n", PSK: "s", NodeID: "0100000000000001",
		VirtualIP: "10.97.0.1", Addr: "0.0.0.0:51820",
	}
	session, uri, err := store.Create(payload, 7200, nil)
	if err != nil {
		t.Fatal(err)
	}
	if session.ID == "" || session.ExpiresAtMS != now.Add(2*time.Hour).UnixMilli() {
		t.Fatalf("会话元数据不正确: %+v", session)
	}
	parsed, err := ParseInvite(uri)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.SID != session.ID {
		t.Fatalf("邀请链接会话 ID = %q，期望 %q", parsed.SID, session.ID)
	}

	peer := Peer{NodeID: "0200000000000002", Name: "手机", VirtualIP: "10.97.0.2", Online: true}
	sessions := store.Attribute("n", []Peer{peer})
	if len(sessions) != 1 || len(sessions[0].Guests) != 1 {
		t.Fatalf("新设备应归入会话: %+v", sessions)
	}
	if !sessions[0].Guests[0].Online || sessions[0].Guests[0].Name != "手机" {
		t.Fatalf("设备字段不正确: %+v", sessions[0].Guests[0])
	}

	if err := store.SetBlocked(peer.NodeID, "n", true); err != nil {
		t.Fatal(err)
	}
	if got := store.BlockedIDs("n"); len(got) != 1 || got[0].Hex() != peer.NodeID {
		t.Fatalf("断开名单 = %+v", got)
	}
	if got := store.Attribute("n", []Peer{peer}); !got[0].Guests[0].Blocked {
		t.Fatalf("会话里的设备应标记为已断开: %+v", got[0].Guests[0])
	}

	// 重启后仍保持阻断。
	reopened, err := NewInviteStore(filepath.Dir(store.path))
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.BlockedIDs("n"); len(got) != 1 {
		t.Fatalf("重启后断开名单丢失: %+v", got)
	}
	if err := reopened.SetBlocked(peer.NodeID, "n", false); err != nil {
		t.Fatal(err)
	}
	if got := reopened.BlockedIDs("n"); len(got) != 0 {
		t.Fatalf("解除后仍被阻断: %+v", got)
	}
}

func TestInviteStorePermanentSurvivesExpiryAndPrune(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	store, err := NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store.now = func() time.Time { return now }
	payload := InvitePayload{Network: "n", PSK: "s", NodeID: "0100000000000001", VirtualIP: "10.97.0.1"}
	session, uri, err := store.Create(payload, 0, nil)
	if err != nil {
		t.Fatal(err)
	}
	if session.ExpiresAtMS != 0 {
		t.Fatalf("永久会话不应有到期时间: %+v", session)
	}
	parsed, err := ParseInvite(uri)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Exp != 0 {
		t.Fatalf("永久链接 exp = %d，期望 0", parsed.Exp)
	}
	now = now.Add(365 * 24 * time.Hour)
	peers := []Peer{{NodeID: "0200000000000002", Online: true}}
	sessions := store.Attribute("n", peers)
	if len(sessions) != 1 || len(sessions[0].Guests) != 1 {
		t.Fatalf("永久会话一年后仍应吸收设备: %+v", sessions)
	}
	// 新会话触发 prune，永久会话不能被「过期 30 天清理」删掉。
	if _, _, err := store.Create(InvitePayload{Network: "n", PSK: "s", NodeID: "0300000000000003"}, 3600, nil); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, got := range store.List("n") {
		if got.ID == session.ID {
			found = true
		}
	}
	if !found {
		t.Fatal("永久邀请会话被 prune 删除")
	}
}

func TestInviteStoreExpiresAndRevokes(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	store, err := NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	store.now = func() time.Time { return now }
	session, _, err := store.Create(InvitePayload{Network: "n", PSK: "s", NodeID: "0100000000000001"}, 300, nil)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(301 * time.Second)
	peers := []Peer{{NodeID: "0200000000000002", Online: true}}
	sessions := store.Attribute("n", peers)
	if len(sessions[0].Guests) != 0 {
		t.Fatalf("过期会话不应再吸收新设备: %+v", sessions[0].Guests)
	}
	if err := store.Revoke(session.ID); err != nil {
		t.Fatal(err)
	}
	if got := store.List("n"); len(got) != 1 || !got[0].Revoked {
		t.Fatalf("撤销状态未保存: %+v", got)
	}
}
