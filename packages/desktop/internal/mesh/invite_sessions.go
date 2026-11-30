package mesh

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	inviteStoreVersion = 1
	// InviteDefaultTTL 是生成邀请链接的默认有效期：2 小时。
	// ttlSeconds=0 表示永久（ExpiresAtMS=0）；-1 留给调用方表示「用默认值」。
	InviteDefaultTTL = 2 * 60 * 60
	InviteMinTTL     = 5 * 60
	InviteMaxTTL     = 24 * 60 * 60
	inviteKeep       = 50
)

// InviteGuest 是通过某条邀请链接加入的设备。
// 这里只存节点 ID / 名称 / 虚拟 IP 等非密钥元数据，绝不保存 PSK 或邀请链接。
type InviteGuest struct {
	NodeID      string `json:"nodeId"`
	Name        string `json:"name,omitempty"`
	VirtualIP   string `json:"virtualIp,omitempty"`
	FirstSeenMS int64  `json:"firstSeenMs"`
	LastSeenMS  int64  `json:"lastSeenMs"`
	Online      bool   `json:"online"`
	Blocked     bool   `json:"blocked"`
}

// InviteSession 是一条邀请链接的本地账本。
// KnownPeers 是生成链接时已经在线的节点；此后新出现的节点才会被归到这条会话。
type InviteSession struct {
	ID          string        `json:"id"`
	CreatedAtMS int64         `json:"createdAtMs"`
	ExpiresAtMS int64         `json:"expiresAtMs"`
	Revoked     bool          `json:"revoked"`
	Network     string        `json:"network"`
	SeedAddr    string        `json:"seedAddr,omitempty"`
	SuggestedIP string        `json:"suggestedIp,omitempty"`
	KnownPeers  []string      `json:"knownPeers,omitempty"`
	Guests      []InviteGuest `json:"guests"`
}

// InviteBlock 是持久化的拉黑记录；断开的设备在 meshd 重启后仍然保持阻断。
type InviteBlock struct {
	NodeID  string `json:"nodeId"`
	Network string `json:"network,omitempty"`
	AtMS    int64  `json:"atMs"`
}

type InviteState struct {
	Version  int             `json:"version"`
	Sessions []InviteSession `json:"sessions"`
	Blocked  []InviteBlock   `json:"blocked"`
}

// InviteStore 管理邀请会话与断开名单。
// 与 ProfileStore 一样由 meshd 独占读写，文件权限 0600。
type InviteStore struct {
	mu    sync.Mutex
	path  string
	state InviteState
	now   func() time.Time
}

func NewInviteStore(dataDir string) (*InviteStore, error) {
	if err := os.MkdirAll(dataDir, 0o700); err != nil {
		return nil, fmt.Errorf("mesh invites: 建目录失败: %w", err)
	}
	s := &InviteStore{
		path: filepath.Join(dataDir, "mesh-invite-sessions.json"),
		now:  time.Now,
	}
	raw, err := os.ReadFile(s.path)
	if os.IsNotExist(err) {
		s.state = InviteState{Version: inviteStoreVersion}
		return s, nil
	}
	if err != nil {
		return nil, fmt.Errorf("mesh invites: 读取失败: %w", err)
	}
	if err := json.Unmarshal(raw, &s.state); err != nil {
		return nil, fmt.Errorf("mesh invites: 解析失败: %w", err)
	}
	if s.state.Version == 0 {
		s.state.Version = inviteStoreVersion
	}
	return s, nil
}

// Create 生成邀请链接并登记一条会话。
// ttlSeconds=0 表示永久有效（ExpiresAtMS=0）；小于 0 用默认 2 小时，其余夹在
// [InviteMinTTL, InviteMaxTTL] 内。永久链接只能靠更换网络密钥/重建网络失效，
// 删除本地会话记录不会让已经发出的链接失效 —— 界面必须把这个边界说清楚。
func (s *InviteStore) Create(p InvitePayload, ttlSeconds int64, knownPeers []NodeID) (InviteSession, string, error) {
	if ttlSeconds < 0 {
		ttlSeconds = InviteDefaultTTL
	}
	if ttlSeconds > 0 && ttlSeconds < InviteMinTTL {
		ttlSeconds = InviteMinTTL
	}
	if ttlSeconds > InviteMaxTTL {
		ttlSeconds = InviteMaxTTL
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sid, err := s.newIDLocked()
	if err != nil {
		return InviteSession{}, "", err
	}
	p.SID = sid
	uri, err := BuildInvite(p, ttlSeconds)
	if err != nil {
		return InviteSession{}, "", err
	}
	now := s.now().UnixMilli()
	known := make([]string, 0, len(knownPeers))
	for _, id := range knownPeers {
		if id == (NodeID{}) || id.Hex() == p.NodeID {
			continue
		}
		known = append(known, id.Hex())
	}
	expiresAt := int64(0) // 0 = 永久
	if ttlSeconds > 0 {
		expiresAt = now + ttlSeconds*1000
	}
	session := InviteSession{
		ID:          sid,
		CreatedAtMS: now,
		ExpiresAtMS: expiresAt,
		Network:     strings.TrimSpace(p.Network),
		SeedAddr:    ReachableListenAddr(p.Addr),
		SuggestedIP: strings.TrimSpace(p.Suggested),
		KnownPeers:  uniqueStrings(known),
		Guests:      []InviteGuest{},
	}
	s.state.Sessions = append(s.state.Sessions, session)
	s.pruneLocked(now)
	if err := s.saveLocked(); err != nil {
		return InviteSession{}, "", err
	}
	return session, uri, nil
}

// List 返回某网络的邀请会话（新的在前）。
func (s *InviteStore) List(network string) []InviteSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.listLocked(network)
}

// Attribute 把会话创建后新出现的节点归到最新一条有效会话，并更新在线状态。
// 归属是启发式的：协议里没有「设备使用哪条邀请」的字段，不能伪造精确归属。
func (s *InviteStore) Attribute(network string, peers []Peer) []InviteSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().UnixMilli()
	for i := range s.state.Sessions {
		for j := range s.state.Sessions[i].Guests {
			s.state.Sessions[i].Guests[j].Online = false
		}
	}
	var latest *InviteSession
	for i := range s.state.Sessions {
		sess := &s.state.Sessions[i]
		if sess.Network != network || sess.Revoked || inviteExpired(*sess, now) {
			continue
		}
		if latest == nil || sess.CreatedAtMS > latest.CreatedAtMS {
			latest = sess
		}
	}
	changed := false
	for _, peer := range peers {
		if peer.NodeID == "" {
			continue
		}
		attributed := false
		for i := range s.state.Sessions {
			sess := &s.state.Sessions[i]
			if sess.Network != network {
				continue
			}
			for j := range sess.Guests {
				guest := &sess.Guests[j]
				if guest.NodeID != peer.NodeID {
					continue
				}
				attributed = true
				guest.Name = firstNonEmpty(peer.Name, guest.Name)
				guest.VirtualIP = firstNonEmpty(peer.VirtualIP, guest.VirtualIP)
				guest.LastSeenMS = now
				guest.Online = peer.Online
				guest.Blocked = s.blockedLocked(peer.NodeID, network)
			}
		}
		if !attributed && peer.Blocked {
			// 手动对端被本机断开时不应被误记成邀请进来的设备。
			continue
		}
		if attributed || latest == nil || sessionKnows(latest, peer.NodeID) {
			continue
		}
		latest.Guests = append(latest.Guests, InviteGuest{
			NodeID:      peer.NodeID,
			Name:        peer.Name,
			VirtualIP:   peer.VirtualIP,
			FirstSeenMS: now,
			LastSeenMS:  now,
			Online:      peer.Online,
			Blocked:     s.blockedLocked(peer.NodeID, network),
		})
		changed = true
	}
	if changed {
		_ = s.saveLocked()
	}
	return s.listLocked(network)
}

func (s *InviteStore) Revoke(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.state.Sessions {
		if s.state.Sessions[i].ID == id {
			s.state.Sessions[i].Revoked = true
			return s.saveLocked()
		}
	}
	return fmt.Errorf("邀请会话不存在: %s", id)
}

// DeleteNetwork 删除某网络的邀请会话与本机断开记录，供删除网络档案时清理。
// 其它网络与全局（Network 为空）的断开记录不受影响。
func (s *InviteStore) DeleteNetwork(network string) error {
	network = strings.TrimSpace(network)
	if network == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sessions := s.state.Sessions[:0]
	for _, sess := range s.state.Sessions {
		if sess.Network != network {
			sessions = append(sessions, sess)
		}
	}
	s.state.Sessions = sessions
	blocked := s.state.Blocked[:0]
	for _, block := range s.state.Blocked {
		if block.Network != network {
			blocked = append(blocked, block)
		}
	}
	s.state.Blocked = blocked
	return s.saveLocked()
}

// SetBlocked 把设备加入或移出断开名单。blocked=true 时同时标记会话里的该设备。
func (s *InviteStore) SetBlocked(nodeID, network string, blocked bool) error {
	if _, err := ParseNodeIDHex(nodeID); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().UnixMilli()
	for i := range s.state.Sessions {
		sess := &s.state.Sessions[i]
		if network != "" && sess.Network != network {
			continue
		}
		for j := range sess.Guests {
			if sess.Guests[j].NodeID == nodeID {
				sess.Guests[j].Blocked = blocked
			}
		}
	}
	if blocked {
		if !s.blockedLocked(nodeID, network) {
			s.state.Blocked = append(s.state.Blocked, InviteBlock{NodeID: nodeID, Network: network, AtMS: now})
		}
	} else {
		kept := s.state.Blocked[:0]
		for _, b := range s.state.Blocked {
			if b.NodeID == nodeID && (network == "" || b.Network == "" || b.Network == network) {
				continue
			}
			kept = append(kept, b)
		}
		s.state.Blocked = kept
	}
	return s.saveLocked()
}

// BlockedIDs 返回某网络要阻断的节点（network=空表示全部）。
func (s *InviteStore) BlockedIDs(network string) []NodeID {
	s.mu.Lock()
	defer s.mu.Unlock()
	seen := make(map[NodeID]struct{})
	var out []NodeID
	for _, b := range s.state.Blocked {
		if b.Network != "" && network != "" && b.Network != network {
			continue
		}
		id, err := ParseNodeIDHex(b.NodeID)
		if err != nil {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

// ReservedIPs 返回某网络已经分配或预留的虚拟 IP：未过期邀请的建议地址、
// 以及历史会话里出现过的设备地址。生成新邀请时据此避免把同一个 IP 发给两台设备。
func (s *InviteStore) ReservedIPs(network string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now().UnixMilli()
	seen := make(map[string]struct{})
	var out []string
	add := func(ip string) {
		ip = strings.TrimSpace(ip)
		if ip == "" {
			return
		}
		if _, ok := seen[ip]; ok {
			return
		}
		seen[ip] = struct{}{}
		out = append(out, ip)
	}
	for _, sess := range s.state.Sessions {
		if network != "" && sess.Network != network {
			continue
		}
		if !sess.Revoked && !inviteExpired(sess, now) {
			add(sess.SuggestedIP)
		}
		for _, guest := range sess.Guests {
			add(guest.VirtualIP)
		}
	}
	return out
}

func (s *InviteStore) listLocked(network string) []InviteSession {
	out := make([]InviteSession, 0, len(s.state.Sessions))
	for _, sess := range s.state.Sessions {
		if network != "" && sess.Network != network {
			continue
		}
		copySess := sess
		copySess.Guests = append([]InviteGuest(nil), sess.Guests...)
		copySess.KnownPeers = append([]string(nil), sess.KnownPeers...)
		out = append(out, copySess)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAtMS > out[j].CreatedAtMS })
	return out
}

func (s *InviteStore) blockedLocked(nodeID, network string) bool {
	for _, b := range s.state.Blocked {
		if b.NodeID != nodeID {
			continue
		}
		if b.Network == "" || network == "" || b.Network == network {
			return true
		}
	}
	return false
}

func (s *InviteStore) newIDLocked() (string, error) {
	for i := 0; i < 8; i++ {
		var raw [4]byte
		if _, err := rand.Read(raw[:]); err != nil {
			return "", fmt.Errorf("mesh invites: 生成会话 ID 失败: %w", err)
		}
		id := hex.EncodeToString(raw[:])
		used := false
		for _, sess := range s.state.Sessions {
			if sess.ID == id {
				used = true
				break
			}
		}
		if !used {
			return id, nil
		}
	}
	return "", fmt.Errorf("mesh invites: 无法生成唯一会话 ID")
}

// inviteExpired 把 ExpiresAtMS=0 视为永久有效（旧档案没有 0 的语义，不受影响）。
func inviteExpired(sess InviteSession, now int64) bool {
	return sess.ExpiresAtMS > 0 && sess.ExpiresAtMS <= now
}

func (s *InviteStore) pruneLocked(now int64) {
	cutoff := now - 30*24*60*60*1000
	kept := s.state.Sessions[:0]
	for _, sess := range s.state.Sessions {
		// 0 = 永久，不能参与「过期 30 天清理」。
		if sess.ExpiresAtMS > 0 && sess.ExpiresAtMS < cutoff {
			continue
		}
		kept = append(kept, sess)
	}
	s.state.Sessions = kept
	if len(s.state.Sessions) > inviteKeep {
		sort.Slice(s.state.Sessions, func(i, j int) bool { return s.state.Sessions[i].CreatedAtMS > s.state.Sessions[j].CreatedAtMS })
		s.state.Sessions = s.state.Sessions[:inviteKeep]
	}
}

func (s *InviteStore) saveLocked() error {
	s.state.Version = inviteStoreVersion
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return fmt.Errorf("mesh invites: 编码失败: %w", err)
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return fmt.Errorf("mesh invites: 写临时文件失败: %w", err)
	}
	if err := os.Rename(tmp, s.path); err != nil {
		if removeErr := os.Remove(s.path); removeErr == nil {
			if retryErr := os.Rename(tmp, s.path); retryErr != nil {
				return fmt.Errorf("mesh invites: 替换失败: %w", retryErr)
			}
		} else if !os.IsNotExist(removeErr) {
			return fmt.Errorf("mesh invites: 替换失败: %w", removeErr)
		} else {
			return fmt.Errorf("mesh invites: 替换失败: %w", err)
		}
	}
	return nil
}

func uniqueStrings(in []string) []string {
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" {
			continue
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func sessionKnows(sess *InviteSession, nodeID string) bool {
	for _, known := range sess.KnownPeers {
		if known == nodeID {
			return true
		}
	}
	return false
}
