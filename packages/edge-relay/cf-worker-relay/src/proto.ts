// P4.2：MobiHop 32B 线速头的**纯函数**协议逻辑。
//
// 本文件刻意不含任何 I/O / Cloudflare 绑定：帧头解析、转发决策、TTL 改写、
// 限速窗口都是可单测的纯函数（node --test 直接引用本 .ts）。
//
// 零知识纪律：
// - 只读 32B 头；载荷（`frame[32..]`）**只做长度校验与透传**，绝不解密 / 不解析；
// - 不把载荷内容传给日志（调用方只应记录 peer_id / 包长 / room 前 4 字符）。

export const MAGIC = 0x4d;
/** ADR-0016：v2 线速协议；v1 帧（0x01）仍接受一个发布周期。 */
export const VERSION = 0x02;
export const LEGACY_VERSION = 0x01;
export const HEADER_LEN = 32;
export const MAX_FRAME = 1400;
export const MAX_WIRE_FRAME = HEADER_LEN + MAX_FRAME; // 1432，与 Rust MAX_WIRE_FRAME 一致
export const BROADCAST_HEX = "ffffffffffffffff";

/** 32B 头偏移（与 `mobihop-proto/src/header.rs` 逐字节一致）。 */
export const OFF = {
  magic: 0,
  version: 1,
  msgType: 2,
  flags: 3,
  ttl: 4,
  /** ADR-0016：v2 中为 `key_meta`（高 4 位 key_slot / 低 4 位 qos_class），v1 必须为 0。 */
  keyMeta: 5,
  payloadLen: 6,
  src: 8,
  dst: 16,
  counter: 24,
} as const;

/**
 * MobiHop 消息类型白名单（0x01..0x0A；未知类型按 Rust `MessageType::try_from` 拒绝）。
 *
 * ISS-P1-08 ②：`0x08 UdpProbe` 是合法注册类型（mobihop-proto/src/header.rs），
 * 解析必须与 Rust 侧一致接受；但它**不经中继/多跳**（仅对端直连 UDP），
 * 转发决策里一律丢弃（见 `decideForward`）。
 *
 * ADR-0022：`0x09 DeviceCredential` / `0x0A Revocation` 也是合法注册类型。
 */
export const MESSAGE_TYPES = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a] as const;

/** `MessageType::Handshake`（0x01）。 */
export const MSG_TYPE_HANDSHAKE = 0x01;
/** `MessageType::Gossip`（0x02）。 */
export const MSG_TYPE_GOSSIP = 0x02;
/** `MessageType::Ping`（0x03）。 */
export const MSG_TYPE_PING = 0x03;
/** `MessageType::Data`（0x04）。 */
export const MSG_TYPE_DATA = 0x04;
/** `MessageType::HolePunch`（0x05）。 */
export const MSG_TYPE_HOLE_PUNCH = 0x05;
/** `MessageType::RelayMgmt`（0x06）。 */
export const MSG_TYPE_RELAY_MGMT = 0x06;
/** `MessageType::AgentRpcStream`（0x07）。 */
export const MSG_TYPE_AGENT_RPC_STREAM = 0x07;
/** `MessageType::UdpProbe`（0x08）：仅对端直连 UDP，中继收到必须丢弃。 */
export const MSG_TYPE_UDP_PROBE = 0x08;
/** `MessageType::DeviceCredential`（0x09）。 */
export const MSG_TYPE_DEVICE_CREDENTIAL = 0x09;
/** `MessageType::Revocation`（0x0A）。 */
export const MSG_TYPE_REVOCATION = 0x0a;

/**
 * 官方盲中继（`OFFICIAL_RELAY_ONLY=1`）纯信令白名单：
 * 仅允许发现/保活/握手/入网凭据/吊销控制帧经过；业务数据与 Agent RPC 等一律丢弃。
 */
export const SIGNALING_MESSAGE_TYPES = [
  MSG_TYPE_HANDSHAKE,
  MSG_TYPE_GOSSIP,
  MSG_TYPE_PING,
  MSG_TYPE_HOLE_PUNCH,
  MSG_TYPE_DEVICE_CREDENTIAL,
  MSG_TYPE_REVOCATION,
] as const;

export function isSignalingMessageType(msgType: number): boolean {
  return (SIGNALING_MESSAGE_TYPES as readonly number[]).includes(msgType);
}

/** FLAG_RELAYED（bit1）：本帧经过中继。 */
export const FLAG_RELAYED = 0x02;

export interface ParsedFrame {
  /** 原始完整帧（32B 头 + 载荷）；本函数不复制、不修改它。 */
  readonly frame: Uint8Array;
  readonly msgType: number;
  readonly flags: number;
  readonly ttl: number;
  /** ADR-0016：原始 `key_meta` 字节（v1 恒为 0）。 */
  readonly keyMeta: number;
  /** 高 4 位 key_slot（0–15）。 */
  readonly keySlot: number;
  /** 低 4 位 qos_class（H2 只写 0）。 */
  readonly qosClass: number;
  readonly payloadLen: number;
  /** 源 / 目的 NodeId（小写 16 hex）。 */
  readonly src: string;
  readonly dst: string;
  readonly broadcast: boolean;
}

export type ParseResult =
  | { ok: true; frame: ParsedFrame }
  | { ok: false; reason: string };

/** 8 字节大端 NodeId → 16 位小写 hex。 */
function nodeIdHex(bytes: Uint8Array, offset: number): string {
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    const byte = bytes[offset + i] ?? 0;
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function fail(reason: string): ParseResult {
  return { ok: false, reason };
}

/**
 * 解析并严格校验一个完整 MobiHop 帧（一个 WS 二进制消息 = 一个完整帧）。
 *
 * 拒绝：超长、短于 32B、magic/version 不符（仅接受 v1 `0x01` 与 v2 `0x02`）、
 * v1 的保留字节非零、TTL 越界、未知消息类型、帧长与头部 `payload_len` 不符。
 */
export function parseFrame(input: Uint8Array): ParseResult {
  if (input.length > MAX_WIRE_FRAME) {
    return fail("oversize");
  }
  if (input.length < HEADER_LEN) {
    return fail("short");
  }
  if (input[OFF.magic] !== MAGIC) {
    return fail("bad_magic");
  }
  const version = input[OFF.version];
  if (version !== VERSION && version !== LEGACY_VERSION) {
    return fail("bad_version");
  }
  const isLegacy = version === LEGACY_VERSION;
  const msgType = input[OFF.msgType] ?? 0;
  if (!(MESSAGE_TYPES as readonly number[]).includes(msgType)) {
    return fail("unknown_type");
  }
  const keyMeta = input[OFF.keyMeta] ?? 1;
  // v1：保留字节必须为 0；v2：任意 key_meta（中继不解密，只需透传）。
  if (isLegacy && keyMeta !== 0) {
    return fail("reserved_nonzero");
  }
  const ttl = input[OFF.ttl] ?? 0;
  if (ttl > 64) {
    return fail("ttl_out_of_range");
  }
  const payloadLen = ((input[OFF.payloadLen] ?? 0) << 8) | (input[OFF.payloadLen + 1] ?? 0);
  if (HEADER_LEN + payloadLen !== input.length) {
    return fail("length_mismatch");
  }
  const src = nodeIdHex(input, OFF.src);
  const dst = nodeIdHex(input, OFF.dst);
  return {
    ok: true,
    frame: {
      frame: input,
      msgType,
      flags: input[OFF.flags] ?? 0,
      ttl,
      keyMeta,
      keySlot: keyMeta >> 4,
      qosClass: keyMeta & 0x0f,
      payloadLen,
      src,
      dst,
      broadcast: dst === BROADCAST_HEX,
    },
  };
}

export type DropReason =
  | "ttl_exhausted"
  | "src_mismatch"
  | "udp_probe_not_relayed"
  | "signaling_only"
  | "self_unicast"
  | "unknown_target"
  | "no_members"
  | "invalid_target";

export interface ForwardOptions {
  /** 官方纯信令模式：仅放行 {@link SIGNALING_MESSAGE_TYPES}，丢弃 Data / AgentRpcStream / RelayMgmt。 */
  readonly signalingOnly?: boolean;
}

export type ForwardDecision =
  | { kind: "unicast"; target: string }
  | { kind: "broadcast" }
  | { kind: "drop"; reason: DropReason };

/**
 * 房间内转发决策（纯函数）：
 * - 单播：`Dst` 必须是房间内**其他** peer 的 peer_id；命中才转发；
 * - 广播（`Dst = 0xFF…`）：交给调用方发给房间内**除发送方外**全部成员；
 *   这里只判断“是否还有其他人”，不在热路径分配目标数组 / 排序；
 * - 自我单播 / 未知目标 / 空房间 / TTL 耗尽 → 丢弃并计数。
 *
 * ISS-P1-08 ①：源 `NodeId` 绑定 —— 头部 `Src` 必须等于发送连接的 peer_id，
 * 否则同一房间内的任何成员都可以伪造别人的源地址（对端按 Src 回包会送达
 * 被伪造者，或污染其邻居表）。在此处统一校验（单播/广播都覆盖）。
 */
export function decideForward(
  parsed: ParsedFrame,
  senderPeerId: string,
  peerIds: ReadonlySet<string> | readonly string[],
  options: ForwardOptions = {},
): ForwardDecision {
  if (parsed.ttl <= 1) {
    return { kind: "drop", reason: "ttl_exhausted" };
  }
  if (parsed.src !== senderPeerId) {
    // 盲中继无法验证 NodeId 归属，但至少能保证「帧头 Src = 发送连接身份」。
    return { kind: "drop", reason: "src_mismatch" };
  }
  if (parsed.msgType === MSG_TYPE_UDP_PROBE) {
    // 0x08 UdpProbe 仅对端直连 UDP（mobihop-proto header.rs：中继收到应直接丢弃）。
    return { kind: "drop", reason: "udp_probe_not_relayed" };
  }
  if (options.signalingOnly && !isSignalingMessageType(parsed.msgType)) {
    // 官方默认盲中继只做纯信令：Data / AgentRpcStream / RelayMgmt 等一律丢弃。
    return { kind: "drop", reason: "signaling_only" };
  }
  const list = Array.isArray(peerIds) ? (peerIds as readonly string[]) : null;
  const set = list ? null : (peerIds as ReadonlySet<string>);
  const count = list ? list.length : set!.size;
  const has = (peer: string): boolean => (list ? list.includes(peer) : set!.has(peer));
  if (parsed.broadcast) {
    if (count <= 1) {
      return { kind: "drop", reason: "no_members" };
    }
    return { kind: "broadcast" };
  }
  if (parsed.dst === senderPeerId) {
    // 绝不反射回源地址（与 P2.2 盲中继「只向已登记成员发包 / 不反射」一致）。
    return { kind: "drop", reason: "self_unicast" };
  }
  if (!has(parsed.dst)) {
    return { kind: "drop", reason: "unknown_target" };
  }
  return { kind: "unicast", target: parsed.dst };
}

/**
 * 生成转发用帧：TTL 递减、置 `Relayed` 标志。
 *
 * **只改 32B 头中的逐跳可变字段**（ttl@4、flags@3）；载荷逐字节保持原样。
 * 这两个字段不参与 E2E AEAD 的 AAD（见 `Header::aad_bytes`），因此端到端解密不受影响。
 */
export function prepareForwardFrame(parsed: ParsedFrame): Uint8Array {
  const out = parsed.frame.slice();
  out[OFF.ttl] = parsed.ttl - 1;
  out[OFF.flags] = parsed.flags | FLAG_RELAYED;
  return out;
}

export interface RateLimits {
  /** 滑动窗口长度（毫秒）。 */
  readonly windowMs: number;
  /** 窗口内最大字节数。 */
  readonly maxBytes: number;
  /** 窗口内最大包数。 */
  readonly maxPackets: number;
}

export type RateResult =
  | { allowed: true }
  | { allowed: false; reason: "bytes" | "packets"; retryAfterMs: number };

/**
 * 每连接滑动窗口限速（字节 / 包数双限；语义同 P2.2 `QuotaWindow`）。
 *
 * 被拒绝的帧**不写入窗口**（与 Rust 中继一致：超限帧不计入已准入流量）。
 */
export class SlidingWindow {
  private readonly limits: RateLimits;
  private readonly bucketMs: number;
  private readonly bucketCount: number;
  private readonly buckets: Array<{ start: number; bytes: number; packets: number }>;
  private totalBytes = 0;
  private totalPackets = 0;
  private current: { start: number; bytes: number; packets: number } | null = null;
  private nextExpireAt = 0;

  constructor(limits: RateLimits) {
    if (limits.windowMs <= 0 || limits.maxBytes <= 0 || limits.maxPackets <= 0) {
      throw new Error("invalid rate limits");
    }
    this.limits = limits;
    // 固定时间桶：窗口切成约 10 个桶，维护总量而不是每次遍历所有条目。
    // 复杂度 O(bucketCount) 且 bucketCount 是常数（默认 11），不会随包数增长。
    this.bucketMs = Math.max(1, Math.ceil(limits.windowMs / 10));
    this.bucketCount = Math.ceil(limits.windowMs / this.bucketMs) + 1;
    this.buckets = Array.from({ length: this.bucketCount }, () => ({ start: 0, bytes: 0, packets: 0 }));
  }

  private expire(nowMs: number): void {
    // 同一 100ms 桶内的调用不必重复扫桶：最多多计一个桶，限速只会更保守。
    if (nowMs < this.nextExpireAt) return;
    this.nextExpireAt = nowMs + this.bucketMs;
    const cutoff = nowMs - this.limits.windowMs;
    for (const bucket of this.buckets) {
      if (bucket.packets !== 0 && bucket.start <= cutoff) {
        this.totalBytes -= bucket.bytes;
        this.totalPackets -= bucket.packets;
        if (this.current === bucket) this.current = null;
        bucket.start = 0;
        bucket.bytes = 0;
        bucket.packets = 0;
      }
    }
  }

  private bucketFor(nowMs: number): { start: number; bytes: number; packets: number } {
    const start = Math.floor(nowMs / this.bucketMs) * this.bucketMs;
    if (this.current && this.current.start === start) return this.current;
    for (const bucket of this.buckets) {
      if (bucket.start === start) {
        this.current = bucket;
        return bucket;
      }
    }
    for (const bucket of this.buckets) {
      if (bucket.packets === 0) {
        bucket.start = start;
        this.current = bucket;
        return bucket;
      }
    }
    // 所有槽都在窗口内（理论上不会发生，bucketCount 已多留一格）：淘汰最早槽。
    let oldest = this.buckets[0]!;
    for (const bucket of this.buckets) {
      if (bucket.start < oldest.start) oldest = bucket;
    }
    this.totalBytes -= oldest.bytes;
    this.totalPackets -= oldest.packets;
    oldest.start = start;
    oldest.bytes = 0;
    oldest.packets = 0;
    this.current = oldest;
    return oldest;
  }

  allow(nowMs: number, bytes: number): RateResult {
    if (!Number.isFinite(nowMs) || !Number.isFinite(bytes) || bytes < 0) {
      return { allowed: false, reason: "bytes", retryAfterMs: this.limits.windowMs };
    }
    this.expire(nowMs);
    if (this.totalBytes + bytes > this.limits.maxBytes) {
      return { allowed: false, reason: "bytes", retryAfterMs: this.retryAfter(nowMs) };
    }
    if (this.totalPackets + 1 > this.limits.maxPackets) {
      return { allowed: false, reason: "packets", retryAfterMs: this.retryAfter(nowMs) };
    }
    const bucket = this.bucketFor(nowMs);
    bucket.bytes += bytes;
    bucket.packets += 1;
    this.totalBytes += bytes;
    this.totalPackets += 1;
    return { allowed: true };
  }

  private retryAfter(nowMs: number): number {
    let earliest = Number.POSITIVE_INFINITY;
    for (const bucket of this.buckets) {
      if (bucket.packets !== 0 && bucket.start < earliest) earliest = bucket.start;
    }
    if (!Number.isFinite(earliest)) return this.limits.windowMs;
    return Math.max(0, earliest + this.limits.windowMs - nowMs);
  }

  /** 窗口内当前用量（观测 / 单测）。 */
  usage(nowMs: number): { bytes: number; packets: number } {
    this.expire(nowMs);
    return { bytes: this.totalBytes, packets: this.totalPackets };
  }
}

/** `peer_id` 必须是 16 位小写 hex（8 字节 NodeId）。 */
export function validatePeerId(raw: string | null | undefined): boolean {
  return typeof raw === "string" && /^[0-9a-f]{16}$/.test(raw);
}

/** `network_hash` 白名单：8..64 位小写 hex（房间名由 PSK 派生，不含 '/' 等路径字符）。 */
export function validateNetworkHash(raw: string | null | undefined): boolean {
  return typeof raw === "string" && /^[0-9a-f]{8,64}$/.test(raw);
}

/** 从 `/mesh/<network_hash>` 中提取房间名；非法返回 null。 */
export function networkHashFromPath(pathname: string): string | null {
  const match = /^\/mesh\/([^/]+)$/.exec(pathname);
  if (!match) {
    return null;
  }
  const hash = match[1] ?? null;
  return validateNetworkHash(hash) ? hash : null;
}

/** 日志用的房间名前缀（**只允许前 4 字符**，不得输出完整 hash / 载荷）。 */
export function roomLogPrefix(networkHash: string): string {
  return networkHash.slice(0, 4);
}