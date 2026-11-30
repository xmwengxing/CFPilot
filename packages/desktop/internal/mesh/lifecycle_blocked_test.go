//go:build mesh

package mesh

import "testing"

func TestStatusListsPersistedBlockedPeerWithoutLink(t *testing.T) {
	blocked := NodeID{2}
	lifecycle := &meshLifecycle{
		running: true,
		cfg:     Config{NodeID: NodeID{1}},
		blocked: map[NodeID]struct{}{blocked: {}},
	}
	status := lifecycle.Status()
	if len(status.Peers) != 1 {
		t.Fatalf("持久化断开名单应对应一个节点: %+v", status.Peers)
	}
	peer := status.Peers[0]
	if peer.NodeID != blocked.Hex() || !peer.Blocked || peer.Online || peer.State != "已断开（本机）" {
		t.Fatalf("断开节点状态不正确: %+v", peer)
	}
}
