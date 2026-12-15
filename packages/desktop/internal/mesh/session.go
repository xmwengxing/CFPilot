package mesh

import (
	"bytes"
	"crypto/cipher"
	"crypto/mlkem"
	"crypto/rand"
	"fmt"
	"time"

	"github.com/flynn/noise"
)

// E2E 会话（契约 §2.2/§3，对齐 MobiHop session.rs）。
//
// 握手完成后：
//   - 发起方随机 data_key(32B)，epoch_id = BLAKE3(data_key)[0..4]
//   - material = data_key || epoch_id(4B BE)，用 Noise 传输态加密 → KeyMaterial 帧
//   - 双方从 data_key 派生方向密钥（i2r/r2i），按角色选 send/recv
//   - 数据帧：counter 填 32B 头，头编码作 AAD，nonce = epoch||counter
//   - 解密：先 AEAD 后防重放（2048 位窗口）
//   - rekey：counter >= 2^32 或 600s

// Role 是会话角色（决定方向密钥取向）。
type Role int

const (
	RoleInitiator Role = iota
	RoleResponder
)

// Session 是端到端加密会话。
type Session struct {
	epochID       uint32
	sendAEAD      cipher.AEAD
	recvAEAD      cipher.AEAD
	sendCounter   uint64
	recvWindow    *ReplayWindow
	establishedAt time.Time
	role          Role
	// confirm 是本端由 data_key 算出的密钥确认标签（H2-2）。
	// 发起方发 Reply2 用它；响应方拿对端的 Reply2 与它比对。
	confirm [32]byte
}

// NewSessionFromDataKey 由 data_key + epoch + 角色构造会话（session.rs:181-196）。
func NewSessionFromDataKey(dataKey [32]byte, epochID uint32, role Role) (*Session, error) {
	i2r := DeriveDirectionalKey(dataKey, DirKeyI2R)
	r2i := DeriveDirectionalKey(dataKey, DirKeyR2I)
	var sendKey, recvKey [32]byte
	if role == RoleInitiator {
		sendKey, recvKey = i2r, r2i
	} else {
		sendKey, recvKey = r2i, i2r
	}
	sendAEAD, err := NewAEAD(sendKey)
	if err != nil {
		return nil, fmt.Errorf("mesh session: send AEAD 失败: %w", err)
	}
	recvAEAD, err := NewAEAD(recvKey)
	if err != nil {
		return nil, fmt.Errorf("mesh session: recv AEAD 失败: %w", err)
	}
	return &Session{
		epochID:       epochID,
		sendAEAD:      sendAEAD,
		recvAEAD:      recvAEAD,
		recvWindow:    NewReplayWindow(),
		establishedAt: time.Now(),
		role:          role,
		confirm:       KeyConfirmation(dataKey),
	}, nil
}

// KeyConfirmation 返回本会话的密钥确认标签（H2-2）。
func (s *Session) KeyConfirmation() [32]byte { return s.confirm }

// InitiatorKeyMaterial 生成发起方 KeyMaterial wire（session.rs:240-253）。
// wire = Noise传输态.Encrypt(data_key || epoch_be)
func InitiatorKeyMaterial(noiseSend *noise.CipherState) (wire []byte, sess *Session, err error) {
	var dataKey [32]byte
	if _, err = rand.Read(dataKey[:]); err != nil {
		return nil, nil, fmt.Errorf("mesh session: 生成 data_key 失败: %w", err)
	}
	epoch := DeriveEpochID(dataKey)
	material := make([]byte, 0, 36)
	material = append(material, dataKey[:]...)
	material = append(material, byte(epoch>>24), byte(epoch>>16), byte(epoch>>8), byte(epoch))
	// Noise 传输态加密（aad=nil，与 MobiHop transport.encrypt 一致）
	wire, err = noiseSend.Encrypt(nil, nil, material)
	if err != nil {
		return nil, nil, fmt.Errorf("mesh session: 加密 KeyMaterial 失败: %w", err)
	}
	sess, err = NewSessionFromDataKey(dataKey, epoch, RoleInitiator)
	return wire, sess, err
}

// InitiatorHybridKeyMaterial 生成混合握手的 KeyMaterial（ADR-0024 §2.1）：
// 向 ek 封装得 (ct, ss)，随机 rand 与 data_key 的确认标签拼成 material，
// 用 Noise 传输态加密为 wire；data_key 由 deriveHybridDataKey 派生。
// 返回的 ct 须放进 hsMessage.PQCT，sess 即本端会话。
func InitiatorHybridKeyMaterial(noiseSend *noise.CipherState, ek []byte, networkID []byte, initiator, responder NodeID) (wire, ct []byte, sess *Session, err error) {
	ct, sharedSecret, err := pqEncapsulate(ek)
	if err != nil {
		return nil, nil, nil, err
	}
	var rand32 [32]byte
	if _, err := rand.Read(rand32[:]); err != nil {
		return nil, nil, nil, fmt.Errorf("mesh session: 生成混合 rand 失败: %w", err)
	}
	dataKey := deriveHybridDataKey(rand32, sharedSecret, ct, networkID, initiator, responder)
	epoch := DeriveEpochID(dataKey)
	confirm := KeyConfirmation(dataKey)
	material := make([]byte, 0, 64)
	material = append(material, rand32[:]...)
	material = append(material, confirm[:]...)
	wire, err = noiseSend.Encrypt(nil, nil, material)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("mesh session: 加密混合 KeyMaterial 失败: %w", err)
	}
	sess, err = NewSessionFromDataKey(dataKey, epoch, RoleInitiator)
	return wire, ct, sess, err
}

// ResponderFromHybridKeyMaterial 从混合 KeyMaterial 恢复会话（ADR-0024）：
// 解密 wire 得 rand‖confirm，解封装 ct 得 ss，派生 data_key 并校验 confirm，
// 任一不符都拒绝安装会话（fail-closed）。
func ResponderFromHybridKeyMaterial(noiseRecv *noise.CipherState, wire, ct []byte, dk *mlkem.DecapsulationKey768, networkID []byte, initiator, responder NodeID) (*Session, error) {
	material, err := noiseRecv.Decrypt(nil, nil, wire)
	if err != nil {
		return nil, fmt.Errorf("mesh session: 解密混合 KeyMaterial 失败: %w", err)
	}
	if len(material) != 64 {
		return nil, fmt.Errorf("mesh session: 混合 KeyMaterial 长度 %d != 64", len(material))
	}
	var rand32 [32]byte
	copy(rand32[:], material[:32])
	sharedSecret, err := pqDecapsulate(dk, ct)
	if err != nil {
		return nil, err
	}
	dataKey := deriveHybridDataKey(rand32, sharedSecret, ct, networkID, initiator, responder)
	confirm := KeyConfirmation(dataKey)
	if !bytes.Equal(confirm[:], material[32:64]) {
		return nil, fmt.Errorf("mesh session: 混合密钥确认不匹配")
	}
	epoch := DeriveEpochID(dataKey)
	return NewSessionFromDataKey(dataKey, epoch, RoleResponder)
}

// ResponderFromKeyMaterial 从 KeyMaterial wire 恢复会话（session.rs:256-267）。
func ResponderFromKeyMaterial(noiseRecv *noise.CipherState, wire []byte) (*Session, error) {
	material, err := noiseRecv.Decrypt(nil, nil, wire)
	if err != nil {
		return nil, fmt.Errorf("mesh session: 解密 KeyMaterial 失败: %w", err)
	}
	if len(material) != 36 {
		return nil, fmt.Errorf("mesh session: KeyMaterial 长度 %d != 36", len(material))
	}
	var dataKey [32]byte
	copy(dataKey[:], material[:32])
	epoch := uint32(material[32])<<24 | uint32(material[33])<<16 | uint32(material[34])<<8 | uint32(material[35])
	return NewSessionFromDataKey(dataKey, epoch, RoleResponder)
}

// EpochID 返回当前 epoch（nonce 高 32 位）。
func (s *Session) EpochID() uint32 { return s.epochID }

// SendCounter 返回下一个发送 counter（供调用方填 32B 头）。
func (s *Session) SendCounter() uint64 { return s.sendCounter }

// Encrypt 加密载荷，返回 (counter, ciphertext‖tag)。
// 调用方应把 counter 填入帧头，并用该头的 AADBytes() 作为 aad 传入。
func (s *Session) Encrypt(aad, plaintext []byte) (uint64, []byte, error) {
	counter := s.sendCounter
	nonce := BuildNonce(s.epochID, counter)
	ct := Seal(s.sendAEAD, nonce, aad, plaintext)
	s.sendCounter++
	return counter, ct, nil
}

// Decrypt 解密并防重放：先 AEAD 校验，后窗口判定（session.rs:220-230）。
func (s *Session) Decrypt(counter uint64, aad, ciphertext []byte) ([]byte, error) {
	nonce := BuildNonce(s.epochID, counter)
	pt, err := Open(s.recvAEAD, nonce, aad, ciphertext)
	if err != nil {
		return nil, err // AEAD 失败不污染窗口
	}
	if !s.recvWindow.CheckAndUpdate(counter) {
		return nil, fmt.Errorf("mesh session: 重放/过旧 counter=%d", counter)
	}
	return pt, nil
}

// NeedsRekey 是否触发重握手（session.rs:233-236：min(2^32 包, 600s)）。
func (s *Session) NeedsRekey() bool {
	return s.sendCounter >= RekeyCounterThreshold || time.Since(s.establishedAt) >= RekeyAgeSec*time.Second
}

// ReplayHighest 返回已接受的最高 counter（诊断用）。
func (s *Session) ReplayHighest() uint64 { return s.recvWindow.Highest() }
