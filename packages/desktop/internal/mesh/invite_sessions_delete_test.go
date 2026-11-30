//go:build mesh

package mesh

import (
	"path/filepath"
	"testing"
)

func TestInviteStoreDeleteNetworkCleansSessionsAndBlocks(t *testing.T) {
	store, err := NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	payload := InvitePayload{Network: "n", PSK: "s", NodeID: "0100000000000001", VirtualIP: "10.97.0.1"}
	if _, _, err := store.Create(payload, 7200, nil); err != nil {
		t.Fatal(err)
	}
	other := payload
	other.Network = "other"
	if _, _, err := store.Create(other, 7200, nil); err != nil {
		t.Fatal(err)
	}
	if err := store.SetBlocked("0200000000000002", "n", true); err != nil {
		t.Fatal(err)
	}
	if err := store.DeleteNetwork("n"); err != nil {
		t.Fatal(err)
	}
	if got := store.List("n"); len(got) != 0 {
		t.Fatalf("删除网络后仍有邀请: %+v", got)
	}
	if got := store.BlockedIDs("n"); len(got) != 0 {
		t.Fatalf("删除网络后仍保留阻断: %+v", got)
	}
	if got := store.List("other"); len(got) != 1 {
		t.Fatalf("其它网络被误删: %+v", got)
	}
	reopened, err := NewInviteStore(filepath.Dir(store.path))
	if err != nil {
		t.Fatal(err)
	}
	if got := reopened.List("n"); len(got) != 0 {
		t.Fatalf("重启后旧网络邀请又出现: %+v", got)
	}
}
