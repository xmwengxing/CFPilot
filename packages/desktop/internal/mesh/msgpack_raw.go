package mesh

import "fmt"

// MessagePack 原始字节工具：为 H1-4 `sig_version = 2` 的签名基线服务。
//
// ## 为什么不能靠本地结构体重编码
//
// v2 的签名基线是「**线上原始载荷** 去掉 signature / raw_signed_bytes 两个键后，
// 按 named 形式重编码」。它要求**保留原始 map 的键顺序**：
// 本地结构体（甚至同一份 Go struct）重新 Marshal 时，字段顺序、可选字段是否出现
// 都可能与发送方不同，验签必然失败。
//
// 所以这里只在字节层操作：解析顶层 map 的键值对，按原顺序拼接、原样拷贝值字节。

const (
	msgpackKeySignature     = "signature"
	msgpackKeyRawSigned     = "raw_signed_bytes"
	msgpackSignaturePadding = 64
)

// skipMsgpackValue 返回 `b[pos]` 起一个完整 MessagePack 值之后的偏移。
func skipMsgpackValue(b []byte, pos int) (int, error) {
	if pos < 0 || pos >= len(b) {
		return 0, fmt.Errorf("msgpack: 偏移越界 %d", pos)
	}
	m := b[pos]
	switch {
	case m <= 0x7f: // positive fixint
		return pos + 1, nil
	case m >= 0xe0: // negative fixint
		return pos + 1, nil
	case m >= 0x80 && m <= 0x8f: // fixmap
		return skipMapBody(b, pos+1, int(m&0x0f))
	case m >= 0x90 && m <= 0x9f: // fixarray
		return skipArrayBody(b, pos+1, int(m&0x0f))
	case m >= 0xa0 && m <= 0xbf: // fixstr
		return skipBytes(b, pos+1, int(m&0x1f))
	case m >= 0xc0:
		switch m {
		case 0xc0, 0xc2, 0xc3: // nil / false / true
			return pos + 1, nil
		case 0xc4, 0xd9: // bin8 / str8
			return skipSized(b, pos, 1)
		case 0xc5, 0xda: // bin16 / str16
			return skipSized(b, pos, 2)
		case 0xc6, 0xdb: // bin32 / str32
			return skipSized(b, pos, 4)
		case 0xc7: // ext8：长度 1B + 类型 1B + 数据
			return skipExt(b, pos, 1)
		case 0xc8: // ext16
			return skipExt(b, pos, 2)
		case 0xc9: // ext32
			return skipExt(b, pos, 4)
		case 0xca: // float32
			return pos + 5, nil
		case 0xcb: // float64
			return pos + 9, nil
		case 0xcc, 0xd0: // uint8 / int8
			return pos + 2, nil
		case 0xcd, 0xd1: // uint16 / int16
			return pos + 3, nil
		case 0xce, 0xd2: // uint32 / int32
			return pos + 5, nil
		case 0xcf, 0xd3: // uint64 / int64
			return pos + 9, nil
		case 0xd4: // fixext1
			return pos + 3, nil
		case 0xd5: // fixext2
			return pos + 4, nil
		case 0xd6: // fixext4
			return pos + 6, nil
		case 0xd7: // fixext8
			return pos + 10, nil
		case 0xd8: // fixext16
			return pos + 18, nil
		case 0xdc: // array16
			return skipArrayN(b, pos, 2)
		case 0xdd: // array32
			return skipArrayN(b, pos, 4)
		case 0xde: // map16
			return skipMapN(b, pos, 2)
		case 0xdf: // map32
			return skipMapN(b, pos, 4)
		default:
			return 0, fmt.Errorf("msgpack: 未知标记 %#x @%d", m, pos)
		}
	default:
		return 0, fmt.Errorf("msgpack: 未知标记 %#x @%d", m, pos)
	}
}

func readBE(b []byte, n int) (int, error) {
	if len(b) < n {
		return 0, fmt.Errorf("msgpack: 长度字段截断")
	}
	v := 0
	for i := 0; i < n; i++ {
		v = v<<8 | int(b[i])
	}
	return v, nil
}

func skipSized(b []byte, pos, sizeBytes int) (int, error) {
	hdr := 1 + sizeBytes
	n, err := readBE(b[pos+1:], sizeBytes)
	if err != nil {
		return 0, err
	}
	return skipBytes(b, pos+hdr, n)
}

func skipExt(b []byte, pos, sizeBytes int) (int, error) {
	hdr := 1 + sizeBytes
	n, err := readBE(b[pos+1:], sizeBytes)
	if err != nil {
		return 0, err
	}
	// 长度字段后还有 1 字节 ext type
	return skipBytes(b, pos+hdr+1, n)
}

func skipBytes(b []byte, pos, n int) (int, error) {
	if n < 0 || pos+n > len(b) {
		return 0, fmt.Errorf("msgpack: 数据截断 (pos=%d n=%d len=%d)", pos, n, len(b))
	}
	return pos + n, nil
}

func skipArrayBody(b []byte, pos, count int) (int, error) {
	for i := 0; i < count; i++ {
		next, err := skipMsgpackValue(b, pos)
		if err != nil {
			return 0, err
		}
		pos = next
	}
	return pos, nil
}

func skipMapBody(b []byte, pos, pairs int) (int, error) {
	for i := 0; i < pairs; i++ {
		next, err := skipMsgpackValue(b, pos) // key
		if err != nil {
			return 0, err
		}
		pos = next
		next, err = skipMsgpackValue(b, pos) // value
		if err != nil {
			return 0, err
		}
		pos = next
	}
	return pos, nil
}

func skipArrayN(b []byte, pos, sizeBytes int) (int, error) {
	n, err := readBE(b[pos+1:], sizeBytes)
	if err != nil {
		return 0, err
	}
	return skipArrayBody(b, pos+1+sizeBytes, n)
}

func skipMapN(b []byte, pos, sizeBytes int) (int, error) {
	n, err := readBE(b[pos+1:], sizeBytes)
	if err != nil {
		return 0, err
	}
	return skipMapBody(b, pos+1+sizeBytes, n)
}

// readMsgpackString 读取一个字符串键（只接受 str 族；其它类型视为非法键）。
func readMsgpackString(b []byte, pos int) (string, int, error) {
	if pos >= len(b) {
		return "", 0, fmt.Errorf("msgpack: 键越界")
	}
	m := b[pos]
	switch {
	case m >= 0xa0 && m <= 0xbf: // fixstr
		n := int(m & 0x1f)
		end, err := skipBytes(b, pos+1, n)
		if err != nil {
			return "", 0, err
		}
		return string(b[pos+1 : end]), end, nil
	case m == 0xd9 || m == 0xda || m == 0xdb: // str8/16/32
		sizeBytes := map[byte]int{0xd9: 1, 0xda: 2, 0xdb: 4}[m]
		n, err := readBE(b[pos+1:], sizeBytes)
		if err != nil {
			return "", 0, err
		}
		start := pos + 1 + sizeBytes
		end, err := skipBytes(b, start, n)
		if err != nil {
			return "", 0, err
		}
		return string(b[start:end]), end, nil
	default:
		return "", 0, fmt.Errorf("msgpack: map 键不是字符串（标记 %#x）", m)
	}
}

// mapHeader 返回顶层 map 的 (pairs, bodyOffset)。
func mapHeader(b []byte) (int, int, error) {
	if len(b) == 0 {
		return 0, 0, fmt.Errorf("msgpack: 空载荷")
	}
	m := b[0]
	switch {
	case m >= 0x80 && m <= 0x8f:
		return int(m & 0x0f), 1, nil
	case m == 0xde:
		n, err := readBE(b[1:], 2)
		return n, 3, err
	case m == 0xdf:
		n, err := readBE(b[1:], 4)
		return n, 5, err
	default:
		return 0, 0, fmt.Errorf("msgpack: 顶层不是 map（标记 %#x）", m)
	}
}

// uintArrayZeros64 是 Rust `vec![0u8; 64]` 的 rmp-serde 线上形态
// （array16 + 64 个零），sig_version=1 签名基线的 signature 值。
func uintArrayZeros64() []byte {
	out := make([]byte, 0, 3+msgpackSignaturePadding)
	out = append(out, 0xdc, 0x00, byte(msgpackSignaturePadding))
	for range msgpackSignaturePadding {
		out = append(out, 0x00)
	}
	return out
}

// ReplaceSignatureZeros 生成 sig_version=1 的签名基线（descriptor.rs:375）：
// 从原始 map 中把 `signature` 的值换成 64 字节零（uint 数组形态），
// 其余键值对（含未知键）原样保留、顺序不变。
// 本地结构体重编码会丢掉 Rust 独有字段（virtual_ipv6/subnet_cidrs/lease_secs…），
// 字节必然对不齐 ⇒ 必须在原始字节上替换，这与 v2 的 StripSignedKeys 同一纪律。
func ReplaceSignatureZeros(raw []byte) ([]byte, error) {
	pairs, off, err := mapHeader(raw)
	if err != nil {
		return nil, err
	}
	var out []byte
	pos := off
	replaced := false
	for i := 0; i < pairs; i++ {
		pairStart := pos
		key, next, err := readMsgpackString(raw, pos)
		if err != nil {
			return nil, err
		}
		pos = next
		valEnd, err := skipMsgpackValue(raw, pos)
		if err != nil {
			return nil, err
		}
		if key == msgpackKeySignature {
			if !replaced {
				out = append(out, raw[:pairStart]...)
				replaced = true
			}
			out = append(out, raw[pairStart:pos]...)
			out = append(out, uintArrayZeros64()...)
		} else if replaced {
			out = append(out, raw[pairStart:valEnd]...)
		}
		pos = valEnd
	}
	if !replaced {
		return nil, fmt.Errorf("msgpack: 原始载荷无 signature 键")
	}
	// replaced 之后的所有对都已追加；尾部若有 map 外字节（不应有）一律丢弃。
	return out, nil
}

// NormalizeMsgpackInts 把载荷里所有整数值重写为最小宽度标记，
// 其余值（浮点/字符串/bin/头长度按元素数最小化）原样或等价重编码。
//
// 为什么需要：Rust v1 基线是类型化结构体编码（整数按值选最小标记），
// 而 Go 线上编码对 uint32/uint64 字段总是写固定宽度（ce/cf）。
// 验签时把原始字节的整数归一到最小宽度，才能与签名基线对齐 ——
// 这与 Rust「解码成结构体再重编码验签」在整数维度等价，同时保留
// 未知字段与键顺序（结构体路径会丢字段）。
func NormalizeMsgpackInts(raw []byte) ([]byte, error) {
	out, next, err := normalizeValue(raw, 0)
	if err != nil {
		return nil, err
	}
	if next != len(raw) {
		return nil, fmt.Errorf("msgpack: 归一化后有尾随字节")
	}
	return out, nil
}

func normalizeValue(b []byte, pos int) ([]byte, int, error) {
	if pos >= len(b) {
		return nil, 0, fmt.Errorf("msgpack: 归一化越界")
	}
	m := b[pos]
	switch {
	case m <= 0x7f || m >= 0xe0: // fixint（已是最小）
		return append([]byte{}, b[pos]), pos + 1, nil
	case m >= 0x80 && m <= 0x8f: // fixmap
		return normalizeMap(b, pos+1, int(m&0x0f))
	case m >= 0x90 && m <= 0x9f: // fixarray
		return normalizeArray(b, pos+1, int(m&0x0f))
	case m >= 0xa0 && m <= 0xbf: // fixstr 原样
		end, err := skipBytes(b, pos+1, int(m&0x1f))
		if err != nil {
			return nil, 0, err
		}
		return append([]byte{}, b[pos:end]...), end, nil
	case m == 0xc0 || m == 0xc2 || m == 0xc3: // nil/bool
		return append([]byte{}, b[pos]), pos + 1, nil
	case m == 0xca: // float32 原样
		if pos+5 > len(b) {
			return nil, 0, fmt.Errorf("msgpack: float32 截断")
		}
		return append([]byte{}, b[pos:pos+5]...), pos + 5, nil
	case m == 0xcb: // float64 原样（基线比较的是精确位模式）
		if pos+9 > len(b) {
			return nil, 0, fmt.Errorf("msgpack: float64 截断")
		}
		return append([]byte{}, b[pos:pos+9]...), pos + 9, nil
	case m == 0xcc || m == 0xcd || m == 0xce || m == 0xcf: // 无符号整数族 → 最小宽度
		var v uint64
		var n int
		switch m {
		case 0xcc:
			if pos+2 > len(b) {
				return nil, 0, fmt.Errorf("msgpack: uint8 截断")
			}
			v = uint64(b[pos+1])
			n = 2
		case 0xcd:
			if pos+3 > len(b) {
				return nil, 0, fmt.Errorf("msgpack: uint16 截断")
			}
			v = uint64(b[pos+1])<<8 | uint64(b[pos+2])
			n = 3
		case 0xce:
			if pos+5 > len(b) {
				return nil, 0, fmt.Errorf("msgpack: uint32 截断")
			}
			v = uint64(b[pos+1])<<24 | uint64(b[pos+2])<<16 | uint64(b[pos+3])<<8 | uint64(b[pos+4])
			n = 5
		case 0xcf:
			if pos+9 > len(b) {
				return nil, 0, fmt.Errorf("msgpack: uint64 截断")
			}
			v = uint64(b[pos+1])<<56 | uint64(b[pos+2])<<48 | uint64(b[pos+3])<<40 | uint64(b[pos+4])<<32 | uint64(b[pos+5])<<24 | uint64(b[pos+6])<<16 | uint64(b[pos+7])<<8 | uint64(b[pos+8])
			n = 9
		}
		return appendMinUint(nil, v), pos + n, nil
	case m == 0xd0 || m == 0xd1 || m == 0xd2 || m == 0xd3: // 有符号整数族：原样保留（基线目录无负数路径）
		end, err := skipMsgpackValue(b, pos)
		if err != nil {
			return nil, 0, err
		}
		return append([]byte{}, b[pos:end]...), end, nil
	case m == 0xdc: // array16
		n, err := readBE(b[pos+1:], 2)
		if err != nil {
			return nil, 0, err
		}
		return normalizeArray(b, pos+3, n)
	case m == 0xdd: // array32
		n, err := readBE(b[pos+1:], 4)
		if err != nil {
			return nil, 0, err
		}
		return normalizeArray(b, pos+5, n)
	case m == 0xde: // map16
		n, err := readBE(b[pos+1:], 2)
		if err != nil {
			return nil, 0, err
		}
		return normalizeMap(b, pos+3, n)
	case m == 0xdf: // map32
		n, err := readBE(b[pos+1:], 4)
		if err != nil {
			return nil, 0, err
		}
		return normalizeMap(b, pos+5, n)
	default: // str/bin/ext 等原样拷贝
		end, err := skipMsgpackValue(b, pos)
		if err != nil {
			return nil, 0, err
		}
		return append([]byte{}, b[pos:end]...), end, nil
	}
}

func appendArrayHeader(out []byte, n int) []byte {
	switch {
	case n < 16:
		return append(out, byte(0x90|n))
	case n < 0x10000:
		return append(out, 0xdc, byte(n>>8), byte(n))
	default:
		return append(out, 0xdd, byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
	}
}

func appendMapHeader(out []byte, n int) []byte {
	switch {
	case n < 16:
		return append(out, byte(0x80|n))
	case n < 0x10000:
		return append(out, 0xde, byte(n>>8), byte(n))
	default:
		return append(out, 0xdf, byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
	}
}

func normalizeArray(b []byte, pos, n int) ([]byte, int, error) {
	out := appendArrayHeader(nil, n)
	for i := 0; i < n; i++ {
		var v []byte
		var err error
		v, pos, err = normalizeValue(b, pos)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, v...)
	}
	return out, pos, nil
}

func normalizeMap(b []byte, pos, n int) ([]byte, int, error) {
	out := appendMapHeader(nil, n)
	for i := 0; i < n; i++ {
		for range 2 {
			var v []byte
			var err error
			v, pos, err = normalizeValue(b, pos)
			if err != nil {
				return nil, 0, err
			}
			out = append(out, v...)
		}
	}
	return out, pos, nil
}

// StripSignedKeys 生成 sig_version=2 的签名基线：
// 从原始 map 中删除 `signature` 与 `raw_signed_bytes`，**保持其余键值对的原始顺序**。
func StripSignedKeys(raw []byte) ([]byte, error) {
	pairs, off, err := mapHeader(raw)
	if err != nil {
		return nil, err
	}
	type kv struct{ raw []byte }
	kept := make([]kv, 0, pairs)
	pos := off
	for i := 0; i < pairs; i++ {
		pairStart := pos
		key, next, err := readMsgpackString(raw, pos)
		if err != nil {
			return nil, err
		}
		pos = next
		// 值整体原样保留
		valEnd, err := skipMsgpackValue(raw, pos)
		if err != nil {
			return nil, err
		}
		pos = valEnd
		if key == msgpackKeySignature || key == msgpackKeyRawSigned {
			continue
		}
		kept = append(kept, kv{raw: raw[pairStart:valEnd]})
	}
	if pos > len(raw) {
		return nil, fmt.Errorf("msgpack: map 越界")
	}

	// 按剩余对数重新写 map 头，再按原顺序拼接键值对字节
	out := make([]byte, 0, len(raw))
	n := len(kept)
	switch {
	case n <= 15:
		out = append(out, byte(0x80|n))
	case n <= 0xffff:
		out = append(out, 0xde, byte(n>>8), byte(n))
	default:
		out = append(out, 0xdf, byte(n>>24), byte(n>>16), byte(n>>8), byte(n))
	}
	for _, item := range kept {
		out = append(out, item.raw...)
	}
	return out, nil
}
