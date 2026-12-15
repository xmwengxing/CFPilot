package mesh

import (
	"crypto/mlkem"
	"encoding/binary"
	"fmt"

	"github.com/zeebo/blake3"
)

// 后量子混合握手（X25519 + ML-KEM-768，对齐 MobiHop ADR-0024 /
// mobihop-crypto pq.rs + session.rs 的 PQ 路径）。
//
// 流程（4 消息，协商在 Noise 认证载荷内，旧节点显式回退）：
//  1. 发起方首条消息载荷 = [0x01]（套件号）；
//  2. 响应方同意则生成一次性密钥对，载荷 = [0x01] ‖ ek(1184B)，
//     并以 PqReply 变体发送第二条消息；
//  3. 发起方封装得 (ct, ss)，KeyMaterial 携带 pq_ciphertext=ct，
//     wire 内是 rand(32) ‖ key_confirm(32)；
//  4. 双方用 deriveHybridDataKey 派生 data_key，Reply2 照常确认。
//
// 降级保护（fail-closed）：已协商 PQ 却缺 ct ⇒ 拒绝；未协商却收到 ct ⇒ 拒绝；
// ek 长度/套件非法 ⇒ 拒绝。旧响应方回空载荷 ⇒ 发起方回退纯 X25519
// （计数 pqFallback，不伪装混合成功）。
const (
	// PQSuiteMLKEM768 是唯一定义的套件号（ADR-0024 §2.1）。
	PQSuiteMLKEM768 byte = 0x01
	// MLKEMEncapsulationKeyLen / CiphertextLen / SharedSecretLen（FIPS 203）。
	MLKEMEncapsulationKeyLen = 1184
	MLKEMCiphertextLen       = 1088
	MLKEMSharedSecretLen     = 32
	// HybridDataKeyContext 是混合派生 BLAKE3 context（pq.rs derive_hybrid_data_key）。
	HybridDataKeyContext = "mobihop/data-key/pq-hybrid/v1"
)

// deriveHybridDataKey 混合派生会话主密钥（pq.rs）：
// BLAKE3_derive(ctx, rand ‖ ss ‖ len_be(ct) ‖ ct ‖ len_be(network) ‖ network ‖ initID ‖ respID)。
func deriveHybridDataKey(rand32, sharedSecret [32]byte, ciphertext, networkID []byte, initiator, responder NodeID) [32]byte {
	h := blake3.NewDeriveKey(HybridDataKeyContext)
	_, _ = h.Write(rand32[:])
	_, _ = h.Write(sharedSecret[:])
	var lenBuf [4]byte
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(ciphertext)))
	_, _ = h.Write(lenBuf[:])
	_, _ = h.Write(ciphertext)
	binary.BigEndian.PutUint32(lenBuf[:], uint32(len(networkID)))
	_, _ = h.Write(lenBuf[:])
	_, _ = h.Write(networkID)
	_, _ = h.Write(initiator[:])
	_, _ = h.Write(responder[:])
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

// parsePQPayload 解析响应方第二条消息认证载荷。
// 空载荷 → (nil, nil) 未协商；[0x01]‖ek → ek；其它一律错误（fail-closed）。
func parsePQPayload(payload []byte) ([]byte, error) {
	if len(payload) == 0 {
		return nil, nil
	}
	if payload[0] != PQSuiteMLKEM768 {
		return nil, fmt.Errorf("mesh pq: 不支持的套件 0x%02x", payload[0])
	}
	if len(payload)-1 != MLKEMEncapsulationKeyLen {
		return nil, fmt.Errorf("mesh pq: ML-KEM-768 封装公钥长度 %d != %d", len(payload)-1, MLKEMEncapsulationKeyLen)
	}
	return payload[1:], nil
}

// pqEncapsulate 向一次性封装公钥封装共享密钥，返回 (密文, 共享密钥)。
// 公钥必须先通过 mlkem 解析与规范重编码校验（与 Rust MlKemEk::new 同口径）。
func pqEncapsulate(ekBytes []byte) (ciphertext []byte, sharedSecret [32]byte, err error) {
	if len(ekBytes) != MLKEMEncapsulationKeyLen {
		return nil, sharedSecret, fmt.Errorf("mesh pq: 封装公钥长度 %d", len(ekBytes))
	}
	ek, err := mlkem.NewEncapsulationKey768(ekBytes)
	if err != nil {
		return nil, sharedSecret, fmt.Errorf("mesh pq: 封装公钥解析失败: %w", err)
	}
	if string(ek.Bytes()) != string(ekBytes) {
		return nil, sharedSecret, fmt.Errorf("mesh pq: 封装公钥非规范编码")
	}
	ss, ct := ek.Encapsulate()
	copy(sharedSecret[:], ss)
	return ct, sharedSecret, nil
}

// pqDecapsulate 用一次性解封装密钥解出共享密钥（隐式拒绝由 stdlib 保证：
// 篡改密文得到伪共享密钥，随后 key_confirm 比对失败而拒绝）。
func pqDecapsulate(dk *mlkem.DecapsulationKey768, ciphertext []byte) ([32]byte, error) {
	var out [32]byte
	if len(ciphertext) != MLKEMCiphertextLen {
		return out, fmt.Errorf("mesh pq: 密文长度 %d != %d", len(ciphertext), MLKEMCiphertextLen)
	}
	ss, err := dk.Decapsulate(ciphertext)
	if err != nil {
		return out, fmt.Errorf("mesh pq: 解封装失败: %w", err)
	}
	copy(out[:], ss)
	return out, nil
}
