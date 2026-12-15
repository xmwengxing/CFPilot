//go:build mesh

package mesh

import (
	"bytes"
	"crypto/mlkem"
	"encoding/hex"
	"testing"

	"github.com/flynn/noise"
)

// RustCrypto ml-kem 由固定种子派生的封装公钥（seed = 0x00..0x3f），
// 用于钉死 Go stdlib 与 Rust 实现的 KeyGen 一致性（FIPS 203）。
const pqVectorSeedHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f"
const pqVectorEKHex = "298aa10d423c8dda069d02bc59e6cdf03a096b8b3da4cab9b80ca4a14907672ccef1ec4faf234a0bc5b7e9d473f2b3133b3b26a1d175cb67a7805919699c02f76531b99c5f89180704bb4ca4535c5b8972679c660a07c5e514b87009c862eb8f5157695efb3fc40a9def6b81c1cc02a249ae4f094ad0d9bd3485c1c1c68080520a7c8c632032cee738154e5c5176c07da56024776a430fe76eacf665a3f7b832102215bc82f10939c8355704336a8fac1d81e4bb0485aa5d7c74d6b59bbe5c5e972a0d8bac411b55b5d5557cd680a1a8f71b4eb86bc48c9a0509731a54bd9d7290b27963e4372dc9b199cfdca" +
	"c0b01acd28a62395112e4c43648d622c48c8234d01440e8cc376c927f23a5afc9ac0474c662274e424525c8552ece3b3fe26516de901bc7d515bde89558e626c95c80b93342f8010004f39e6c6c94871c5e344cab3966c835f9a96a59afd31c40286b38b1c1a78470bab947518934453ce86736a919f1f5a6d510a86f5454fc3980cb5c765bd2bd5f7b36b1410d6635c8ceb47c4dda0d76a28eac939c71c3024804866c71626658442163c2c22117e50acefce6378a985652302a4ef0c2ce0cc716b7796e2b6b2e3777dfa1ac3da259a31b5a9b530f8cb638a81a62ac301849abaf95a7301bda30068909bfdb7e67dbccbb38a5551a25b1a3a0f685748ad5753d8880f0016c627486166384c5571fe2365900364d038311e2d875db366686932b5ec602430a369e87a6ef5c338786657825bd4c057aceb923eb0935e6905e63b4ced7f80857a773dd64b150d26612ea9ac12052db2017bf1843ccb4b3281b690dc728adfa85c00281b8e3c09287335f856b4fc2892f69a2f57921ada01914c40988662d57769662a786351b9b66493dab79594d986de2100d65ba0ff4ea58b81538d24a4435a258fac25404aa7f41f658b1385065e158dcb60115732720f40459aaac15e406953a90ac52997d1ccd070060efc65db9e653354467fad56ec713c86e7540c423acf2669f52fa6f4ac6888d871ef3e847c029a8aafbb92e17b24aa079b1f419ba6175b442afb11909d4a56b70a0335b28739218aa7c9348e2c3c2f3eb3d15a41e6417c0dd94bfeb21419b311a7bb13a180bbe833218a9a6b17447cc85f225859587a73077049acbcfd44d0f025438e15d1538270d586e1bf83192a9459cf63c0e972f85297679831ecf121509851cb8340f6f107b0fa1a0efd1b36a8189bc085c4f5cb784e553f41b918f80397ce1956f785bee377ca9aa8be6998ada30c26b7c3d8c6b55254cc96203b20c42aee0ac4e1ebb408e49a9e3f879d0ab0785eb7025425d1305a2299c015e120d163b0e19494ce57253d0246d182745cb8197ab7438b3c1bb7972bec5a306eba3567855c014699fef65ae54c770a0d85c18400cf642aedc660777ba4b138502bd5a7812f621f84a48296b98dd4322b6f15828b8a8f0e00a8ba44a53c3a8b143571b0740abd567daf1cde9c79c204b6d5e259d1766a31bbbcb4e6a05cf4502176b301c1c2f41247750157bcec85e809b30a4d60d7747cdd0f5b99aa8c826987517793aaa8080a0b124a8558df72bbe37b75f4edbb6be8216d6c633fb2b2280e25113d8695e43481c3eeb397eb192505229b67a201ea893c3e2cb32da8bc342fa4dea0578"

func TestMLKEMSeedVectorMatchesRust(t *testing.T) {
	seed, err := hex.DecodeString(pqVectorSeedHex)
	if err != nil {
		t.Fatal(err)
	}
	wantEK, err := hex.DecodeString(pqVectorEKHex)
	if err != nil {
		t.Fatal(err)
	}
	if len(wantEK) != MLKEMEncapsulationKeyLen {
		t.Fatalf("向量 ek 长度 %d != %d（向量截断？）", len(wantEK), MLKEMEncapsulationKeyLen)
	}
	dk, err := mlkem.NewDecapsulationKey768(seed)
	if err != nil {
		t.Fatal(err)
	}
	if got := dk.EncapsulationKey().Bytes(); !bytes.Equal(got, wantEK) {
		t.Fatalf("Go 与 RustCrypto 的 ML-KEM KeyGen 不一致:\n got %x\nwant %x", got, wantEK)
	}
}

func TestPQEncapsulateDecapsulate(t *testing.T) {
	dk, err := mlkem.GenerateKey768()
	if err != nil {
		t.Fatal(err)
	}
	ct, ss1, err := pqEncapsulate(dk.EncapsulationKey().Bytes())
	if err != nil {
		t.Fatal(err)
	}
	if len(ct) != MLKEMCiphertextLen {
		t.Fatalf("ct 长度 %d", len(ct))
	}
	ss2, err := pqDecapsulate(dk, ct)
	if err != nil {
		t.Fatal(err)
	}
	if ss1 != ss2 {
		t.Fatal("封装/解封装共享密钥不一致")
	}
	// 篡改密文：隐式拒绝 → 不同共享密钥（随后确认标签必不符）。
	bad := append([]byte(nil), ct...)
	bad[0] ^= 1
	ss3, err := pqDecapsulate(dk, bad)
	if err != nil {
		t.Fatal(err)
	}
	if ss3 == ss1 {
		t.Fatal("篡改密文不应解出同一共享密钥")
	}
	// 长度守卫。
	if _, _, err := pqEncapsulate([]byte{1, 2, 3}); err == nil {
		t.Fatal("短 ek 应被拒绝")
	}
	if _, err := pqDecapsulate(dk, []byte{1}); err == nil {
		t.Fatal("短 ct 应被拒绝")
	}
}

func TestHybridDeriveBindsEveryInput(t *testing.T) {
	rand32 := [32]byte{1}
	ss := [32]byte{2}
	ct := bytes.Repeat([]byte{3}, MLKEMCiphertextLen)
	netID := []byte("net")
	init := NodeID{4}
	resp := NodeID{5}
	base := deriveHybridDataKey(rand32, ss, ct, netID, init, resp)
	r2 := rand32
	r2[0] ^= 1
	if deriveHybridDataKey(r2, ss, ct, netID, init, resp) == base {
		t.Fatal("rand 未绑定")
	}
	s2 := ss
	s2[0] ^= 1
	if deriveHybridDataKey(rand32, s2, ct, netID, init, resp) == base {
		t.Fatal("ss 未绑定")
	}
	c2 := append([]byte(nil), ct...)
	c2[0] ^= 1
	if deriveHybridDataKey(rand32, ss, c2, netID, init, resp) == base {
		t.Fatal("ct 未绑定")
	}
	if deriveHybridDataKey(rand32, ss, ct, []byte("net2"), init, resp) == base {
		t.Fatal("network 未绑定")
	}
	if deriveHybridDataKey(rand32, ss, ct, netID, NodeID{9}, resp) == base {
		t.Fatal("initiator 未绑定")
	}
	if deriveHybridDataKey(rand32, ss, ct, netID, init, NodeID{9}) == base {
		t.Fatal("responder 未绑定")
	}
}

func TestPQWireRoundTrip(t *testing.T) {
	// PqReply：bin 编码，单帧可装。
	m := hsMessage{Kind: hsKindPqReply, Body: bytes.Repeat([]byte{0xcc}, 1240)}
	enc := encodeHandshakeMsg(m)
	if len(enc) >= MaxPayload {
		t.Fatalf("PqReply 编码 %dB 超单帧上限", len(enc))
	}
	got, ok := decodeHandshakeMsg(enc)
	if !ok || got.Kind != hsKindPqReply || !bytes.Equal(got.Body, m.Body) {
		t.Fatalf("PqReply 往返不符: ok=%v kind=%s", ok, got.Kind)
	}
	// 混合 KeyMaterial：wire + pq_ciphertext(bin)。
	km := hsMessage{Kind: hsKindKeyMaterial, Body: bytes.Repeat([]byte{0xaa}, 80), PQCT: bytes.Repeat([]byte{0x55}, MLKEMCiphertextLen)}
	enc = encodeHandshakeMsg(km)
	if len(enc) >= MaxPayload {
		t.Fatalf("混合 KeyMaterial %dB 超单帧上限", len(enc))
	}
	got, ok = decodeHandshakeMsg(enc)
	if !ok || !bytes.Equal(got.Body, km.Body) || !bytes.Equal(got.PQCT, km.PQCT) {
		t.Fatalf("混合 KeyMaterial 往返不符: ok=%v pqct=%d", ok, len(got.PQCT))
	}
	// 旧形态 KeyMaterial（无 pq 字段）仍可解，PQCT 为 nil。
	legacy := encodeHandshakeMsg(hsMessage{Kind: hsKindKeyMaterial, Body: []byte{1, 2, 3}})
	got, ok = decodeHandshakeMsg(legacy)
	if !ok || got.PQCT != nil {
		t.Fatalf("旧 KeyMaterial 解码不符: ok=%v pqct=%v", ok, got.PQCT)
	}
}

// pqPair 建一对 FSM（A/B 身份由种子派生），返回 (initiatorFSM, responderFSM, initID, respID)。
func pqPair(t *testing.T) (*HandshakeFSM, *HandshakeFSM, *Identity, *Identity) {
	t.Helper()
	network := DeriveNetworkID("pq-test-net")
	psk := DerivePSK("pq-test-net", "pq-secret")
	mk := func(seedI, seedT byte) *Identity {
		id, err := IdentityFromSeeds([32]byte{seedI}, [32]byte{seedT})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	idA, idB := mk(0x21, 0x31), mk(0x22, 0x32)
	// 确保 A 是发起方（小 NodeId），否则交换。
	if lessNodeID(idB.NodeID, idA.NodeID) {
		idA, idB = idB, idA
	}
	newFSM := func(self, peer *Identity) *HandshakeFSM {
		static := noise.DHKey{Private: self.TunnelSeed[:], Public: self.TunnelPub}
		return NewHandshakeFSM(self.NodeID, network, psk, static)
	}
	return newFSM(idA, idB), newFSM(idB, idA), idA, idB
}

func loopback(a, b *HandshakeFSM) {
	a.SetSendFn(func(dst NodeID, frame []byte) error { _, err := b.OnFrame(frame); return err })
	b.SetSendFn(func(dst NodeID, frame []byte) error { _, err := a.OnFrame(frame); return err })
}

func sessionRoundTrip(t *testing.T, from, to *Session, msg string) {
	t.Helper()
	aad := []byte("aad-for-test")
	counter, ct, err := from.Encrypt(aad, []byte(msg))
	if err != nil {
		t.Fatal(err)
	}
	pt, err := to.Decrypt(counter, aad, ct)
	if err != nil {
		t.Fatalf("解密失败: %v", err)
	}
	if string(pt) != msg {
		t.Fatalf("明文不符: %q", pt)
	}
}

func TestPQHybridFSMEndToEnd(t *testing.T) {
	initFSM, respFSM, idI, idR := pqPair(t)
	loopback(initFSM, respFSM)
	if err := initFSM.StartOutbound(idR.NodeID, idR.TunnelPub); err != nil {
		t.Fatal(err)
	}
	sessI, okI := initFSM.Session(idR.NodeID)
	sessR, okR := respFSM.Session(idI.NodeID)
	if !okI || !okR {
		t.Fatalf("会话未建立 init=%v resp=%v", okI, okR)
	}
	sessionRoundTrip(t, sessI, sessR, "hybrid-i2r")
	sessionRoundTrip(t, sessR, sessI, "hybrid-r2i")
	if ok, fb, fail := initFSM.PqCounters(); ok != 1 || fb != 0 || fail != 0 {
		t.Fatalf("发起方 PQ 计数 ok=%d fallback=%d fail=%d，期望 1/0/0", ok, fb, fail)
	}
	if ok, fb, fail := respFSM.PqCounters(); ok != 1 || fb != 0 || fail != 0 {
		t.Fatalf("响应方 PQ 计数 ok=%d fallback=%d fail=%d，期望 1/0/0", ok, fb, fail)
	}
	if conf, mis := respFSM.KeyConfirmCounters(); conf != 1 || mis != 0 {
		t.Fatalf("密钥确认 conf=%d mismatch=%d", conf, mis)
	}
}

// 旧响应方（手写：回复第一条忽略载荷、回空载荷 Reply）：发起方显式回退纯 X25519。
func TestPQFallbackToPlainResponder(t *testing.T) {
	initFSM, _, idI, idR := pqPair(t)
	var captured [][]byte
	initFSM.SetSendFn(func(dst NodeID, frame []byte) error {
		captured = append(captured, append([]byte(nil), frame...))
		return nil
	})
	if err := initFSM.StartOutbound(idR.NodeID, idR.TunnelPub); err != nil {
		t.Fatal(err)
	}
	if len(captured) != 1 {
		t.Fatalf("应只发 Init，实际 %d 帧", len(captured))
	}
	f, err := Decode(captured[0])
	if err != nil {
		t.Fatal(err)
	}
	m, ok := decodeHandshakeMsg(f.Payload)
	if !ok || m.Kind != hsKindInit {
		t.Fatalf("Init 解码失败 ok=%v", ok)
	}
	// 手写旧响应方：忽略载荷（含套件字节），回空载荷 Reply。
	network := DeriveNetworkID("pq-test-net")
	psk := DerivePSK("pq-test-net", "pq-secret")
	hsOld, err := NewResponderHandshake(psk, network[:], noise.DHKey{Private: idR.TunnelSeed[:], Public: idR.TunnelPub})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := hsOld.ReadMessage(m.Body); err != nil {
		t.Fatal(err)
	}
	msg2, err := hsOld.WriteMessage(nil)
	if err != nil {
		t.Fatal(err)
	}
	replyFrame, err := EncodeHandshakeFrame(idR.NodeID, idI.NodeID, encodeHandshakeMsg(hsMessage{Kind: hsKindReply, Body: msg2}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := initFSM.OnFrame(replyFrame); err != nil {
		t.Fatal(err)
	}
	sessI, ok := initFSM.Session(idR.NodeID)
	if !ok {
		t.Fatal("回退后会话未建立")
	}
	if okc, fb, fail := initFSM.PqCounters(); okc != 0 || fb != 1 || fail != 0 {
		t.Fatalf("回退计数 ok=%d fallback=%d fail=%d，期望 0/1/0", okc, fb, fail)
	}
	// 旧响应方按纯 X25519 收 KeyMaterial 并解密数据。
	kmFrame, err := Decode(captured[1])
	if err != nil {
		t.Fatal(err)
	}
	km, ok := decodeHandshakeMsg(kmFrame.Payload)
	if !ok || km.Kind != hsKindKeyMaterial || len(km.PQCT) != 0 {
		t.Fatalf("纯 KeyMaterial 不符 ok=%v kind=%s pqct=%d", ok, km.Kind, len(km.PQCT))
	}
	sessR, err := ResponderFromKeyMaterial(hsOld.RecvState(), km.Body)
	if err != nil {
		t.Fatal(err)
	}
	sessionRoundTrip(t, sessI, sessR, "fallback-data")
}

// 已协商 PQ 的响应方收到无 ct 的 KeyMaterial：必须拒绝（fail-closed）。
func TestPQResponderRejectsPlainKeyMaterialAfterNegotiation(t *testing.T) {
	_, respFSM, idI, idR := pqPair(t)
	var fsmOut [][]byte
	respFSM.SetSendFn(func(dst NodeID, frame []byte) error {
		fsmOut = append(fsmOut, append([]byte(nil), frame...))
		return nil
	})
	network := DeriveNetworkID("pq-test-net")
	psk := DerivePSK("pq-test-net", "pq-secret")
	hsInit, err := NewInitiatorHandshake(psk, network[:],
		noise.DHKey{Private: idI.TunnelSeed[:], Public: idI.TunnelPub},
		noise.DHKey{Public: idR.TunnelPub})
	if err != nil {
		t.Fatal(err)
	}
	msg1, err := hsInit.WriteMessage([]byte{PQSuiteMLKEM768})
	if err != nil {
		t.Fatal(err)
	}
	initFrame, err := EncodeHandshakeFrame(idI.NodeID, idR.NodeID, encodeHandshakeMsg(hsMessage{Kind: hsKindInit, Body: msg1}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := respFSM.OnFrame(initFrame); err != nil {
		t.Fatal(err)
	}
	if len(fsmOut) != 1 {
		t.Fatalf("响应方应回 PqReply，实际 %d 帧", len(fsmOut))
	}
	rf, err := Decode(fsmOut[0])
	if err != nil {
		t.Fatal(err)
	}
	rm, ok := decodeHandshakeMsg(rf.Payload)
	if !ok || rm.Kind != hsKindPqReply {
		t.Fatalf("期望 PqReply，ok=%v kind=%s", ok, rm.Kind)
	}
	// 手写发起方无视 PQ：发纯 KeyMaterial（剥离 ct）。
	if _, err := hsInit.Complete(rm.Body); err != nil {
		t.Fatal(err)
	}
	wire, _, err := InitiatorKeyMaterial(hsInit.SendState())
	if err != nil {
		t.Fatal(err)
	}
	kmFrame, err := EncodeHandshakeFrame(idI.NodeID, idR.NodeID, encodeHandshakeMsg(hsMessage{Kind: hsKindKeyMaterial, Body: wire}))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := respFSM.OnFrame(kmFrame); err == nil {
		t.Fatal("已协商 PQ 却缺 ct 的 KeyMaterial 应被拒绝")
	}
	if _, ok := respFSM.Session(idI.NodeID); ok {
		t.Fatal("拒绝后不应安装会话")
	}
	if _, _, fail := respFSM.PqCounters(); fail != 1 {
		t.Fatalf("pqFailed=%d，期望 1", fail)
	}
}
