//go:build mesh

package mesh

import "testing"

func TestNextPeerIPSkipsSelfPeersAndOtherSubnets(t *testing.T) {
	got, ok := NextPeerIP("10.97.0.2", []string{"10.97.0.3", "10.97.0.5", "10.98.0.4"})
	if !ok || got != "10.97.0.4" {
		t.Fatalf("下一个地址 = %q, %v，期望 10.97.0.4", got, ok)
	}
	if _, ok := NextPeerIP("not-an-ip", nil); ok {
		t.Fatal("非法本机地址不应分配")
	}
}

func TestInviteStoreReservesSuggestedIP(t *testing.T) {
	store, err := NewInviteStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	session, _, err := store.Create(InvitePayload{
		Network: "n", PSK: "s", NodeID: "0100000000000001",
		VirtualIP: "10.97.0.2", Suggested: "10.97.0.4",
	}, 7200, nil)
	if err != nil {
		t.Fatal(err)
	}
	if session.SuggestedIP != "10.97.0.4" {
		t.Fatalf("会话未记录建议地址: %+v", session)
	}
	reserved := store.ReservedIPs("n")
	if len(reserved) != 1 || reserved[0] != "10.97.0.4" {
		t.Fatalf("预留地址 = %+v", reserved)
	}
	if err := store.Revoke(session.ID); err != nil {
		t.Fatal(err)
	}
	if got := store.ReservedIPs("n"); len(got) != 0 {
		t.Fatalf("撤销后仍占用建议地址: %+v", got)
	}
}
