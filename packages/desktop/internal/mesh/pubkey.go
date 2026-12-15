package mesh

import (
	"fmt"

	"github.com/vmihailenco/msgpack/v5"
)

// PubKey 是 32 字节公钥（wire 为 32 元素整数 array，对齐 Rust serde [u8;32]）。
//
// 与 NodeID 同理（punch.go）：msgpack/v5 对 [32]byte / []byte 走 bin 编码（0xc4/0xc5），
// 而 Rust serde 的 `[u8;32]` 走 fixarray/array 编码 —— 必须用 int 数组中转强制 array。
type PubKey [32]byte

func (p PubKey) MarshalMsgpack() ([]byte, error) {
	arr := make([]int, 32)
	for i, b := range p {
		arr[i] = int(b)
	}
	return msgpack.Marshal(arr)
}

func (p *PubKey) UnmarshalMsgpack(b []byte) error {
	var arr []int
	if err := msgpack.Unmarshal(b, &arr); err != nil {
		return err
	}
	if len(arr) != 32 {
		return &badPubKeyLenError{got: len(arr)}
	}
	for i, v := range arr {
		p[i] = byte(v)
	}
	return nil
}

type badPubKeyLenError struct{ got int }

func (e *badPubKeyLenError) Error() string {
	return fmt.Sprintf("mesh: 公钥 wire 长度应为 32，实际 %d", e.got)
}

// WireBytes 是 Rust `Vec<u8>` 的 wire 形态：uint 数组。
//
// rmp-serde 按 uint 数组编码 Vec<u8>（每个 >=128 的字节占 2 字节），Go 裸 []byte
// 走 bin 编码 —— Rust 能解 bin（any_inner 对 bin 走 visit_seq），但 Go 解不了
// Rust 的 uint 数组，跨语言 gossip 会整条解码失败。编码按 uint 数组对齐 Rust；
// 解码同时接受 uint 数组（Rust）与 bin（<= 0.83.x 的 CFPilot），保证混合版本可读。
type WireBytes []byte

// WireSignature 是 Ed25519 签名（64 字节）的 wire 形态，与 WireBytes 同一编码。
type WireSignature = WireBytes

func (s WireBytes) MarshalMsgpack() ([]byte, error) {
	arr := make([]int, len(s))
	for i, b := range s {
		arr[i] = int(b)
	}
	return msgpack.Marshal(arr)
}

func (s *WireBytes) UnmarshalMsgpack(b []byte) error {
	var arr []int
	if err := msgpack.Unmarshal(b, &arr); err == nil {
		out := make([]byte, len(arr))
		for i, v := range arr {
			if v < 0 || v > 0xff {
				return fmt.Errorf("mesh: 签名 wire 字节越界 %d", v)
			}
			out[i] = byte(v)
		}
		*s = out
		return nil
	}
	var raw []byte
	if err := msgpack.Unmarshal(b, &raw); err != nil {
		return err
	}
	*s = raw
	return nil
}
