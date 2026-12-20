// P4.2：MobiHop Cloudflare Workers + Durable Objects 边缘盲中继。
//
// 拓扑：
//   node A ──wss──▶ Worker (/mesh/<network_hash>?peer_id=...) ──▶ 同名 DO 实例（房间）
//   node B ──wss──▶                        同一 DO（房间）──▶ 转发 32B 头 + 密文载荷
//
// 隔离：`idFromName(network_hash)` 保证**一个房间 = 一个 DO 单例**；
//       不同 network_hash 的 DO 之间没有任何共享状态。
// 零知识：本 Worker/DO 只读 32B 头；载荷只做长度校验并透传，绝不解密；
//       日志只允许 room 前 4 字符 + peer_id + 包长，绝不打印载荷。
//
// 监测台是 Worker 同源页面：会话 cookie（HttpOnly/Secure/SameSite=Strict）
// + CSRF double-submit；D1 只存 SHA-256(token)，不再存可直接使用的 Bearer。
// Bearer 保留给自动化（/auth/token 显式签发），浏览器默认拿不到持久 token。

import dashboardHtml from "../dashboard.html";
import {
  MAX_WIRE_FRAME,
  SlidingWindow,
  decideForward,
  networkHashFromPath,
  parseFrame,
  prepareForwardFrame,
  roomLogPrefix,
  validateNetworkHash,
  validatePeerId,
  type RateLimits,
} from "./proto.ts";

export interface Env {
  /** wrangler.toml 中的 Durable Object 绑定：一个房间一个实例。 */
  MESH_ROOM: DurableObjectNamespace;
  /** D1 监测数据库绑定（官方盲中继模式不绑定、路径上不访问）。 */
  DB: D1Database;
  /** 监测上报令牌（secret）；未设置时监测端点返回 503。 */
  MONITOR_TOKEN?: string;
  /** 首次设置 / 显式重置监测台密码的令牌（secret）。 */
  MONITOR_SETUP_TOKEN?: string;
  /** 版本号（plain_text）；缺省用内置常量。 */
  EDGE_VERSION?: string;
  /** 官方盲中继专用模式（"1"/"true"）：剥离监测台与 D1，仅开放 /health 与 /mesh/*。 */
  OFFICIAL_RELAY_ONLY?: string;
  /** 纯信令模式（"1"/"true"）：仅转发信令帧，保留监测台与 D1。 */
  SIGNALING_ONLY?: string;
  /** 官方优选清单 KV（可选）：绑定后 `GET /official-edge-ips.json` 返回签名清单。 */
  OFFICIAL_MANIFEST?: KVNamespace;
  /** 每连接滑动窗口（字符串形式的整数；缺省见 DEFAULT_LIMITS / OFFICIAL_DEFAULT_LIMITS）。 */
  WINDOW_MS?: string;
  MAX_BYTES_PER_WINDOW?: string;
  MAX_PACKETS_PER_WINDOW?: string;
  /** 房间级聚合滑动窗口（跨全部发送方）。 */
  ROOM_MAX_BYTES_PER_WINDOW?: string;
  ROOM_MAX_PACKETS_PER_WINDOW?: string;
  /** 广播帧独立限速（房间级）。 */
  BROADCAST_MAX_PACKETS_PER_WINDOW?: string;
  /** 单房间 WebSocket 连接上限。 */
  MAX_PEERS_PER_ROOM?: string;
}

/**
 * 每发送方默认限速（2026.12.3 起整体 4× 上调：1 MiB/s → 4 MiB/s、2000 → 8000 pkt/s）。
 *
 * 取值依据（Cloudflare 免费额度，完整推导见 `edge/cf-worker-relay/README.md`）：
 * - DO 单实例是**单线程**的，官方软上限约 1000 请求/s（入站 WS 消息按 1 请求计）——
 *   4 MiB/s ≈ 2930 pkt/s（满帧 1432 B）已经高于单房间的 DO 吞吐天花板，
 *   再往上调不会提升单发送方的实际可达速率，只会放大对同房间其他 peer 的挤占；
 * - Workers Free 额度：Worker 10 万请求/天（**WS 消息不计 Worker 请求**），
 *   DO 10 万请求/天且入站 WS 消息按 **20:1** 折算（≈ 200 万条消息/天，账号级共享）；
 * - 字节/包比保持 **524 B/包**（旧值 1 MiB ÷ 2000 pkt 完全一致），
 *   只放大额度、不改变限速语义形状；
 * - 单条 WS 消息上限 32 MiB（DO 收方向），帧长 ≤ 1432 B，余量 5 万倍。
 *
 * ⚠️ 与 `wrangler.toml` 的 `[vars]` 必须保持一致（env 仍可覆盖）。
 */
const DEFAULT_LIMITS: RateLimits = {
  windowMs: 1000,
  maxBytes: 4 * 1024 * 1024,
  maxPackets: 8000,
};
/** 官方盲中继默认每连接限速：512 KiB/s、1000 pkt/s。 */
const OFFICIAL_DEFAULT_LIMITS: RateLimits = {
  windowMs: 1000,
  maxBytes: 512 * 1024,
  maxPackets: 1000,
};
/** 用户自建模板默认房间级聚合限速：8 MiB/s、16000 pkt/s（2× 单连接上限 × 合理并发）。 */
const DEFAULT_ROOM_LIMITS: RateLimits = {
  windowMs: 1000,
  maxBytes: 8 * 1024 * 1024,
  maxPackets: 16_000,
};
/** 官方盲中继房间级聚合限速：1 MiB/s、2000 pkt/s。 */
const OFFICIAL_DEFAULT_ROOM_LIMITS: RateLimits = {
  windowMs: 1000,
  maxBytes: 1024 * 1024,
  maxPackets: 2000,
};
const DEFAULT_BROADCAST_MAX_PACKETS = 40;
const OFFICIAL_DEFAULT_BROADCAST_MAX_PACKETS = 20;
const DEFAULT_MAX_PEERS = 512;
const OFFICIAL_DEFAULT_MAX_PEERS = 64;
const MAX_PEERS_HARD_CAP = 4096;
const EDGE_VERSION = "2026.12.3";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = "__Host-mh_session";
const CSRF_COOKIE = "mh_csrf";
const MAX_JSON_BYTES = 16 * 1024;
const STALE_MS = 90_000;
const SLOW_PEER_BUFFERED_BYTES = 512 * 1024;
const MAX_SAMPLE_ROWS = 288;

// ---------- 保留策略（Cron 定时任务） ----------
/** 历史样本保留天数。 */
const SAMPLE_RETENTION_DAYS = 7;
/** 长期离线设备清理天数；0 = 不清理设备行。 */
const OFFLINE_DEVICE_RETENTION_DAYS = 90;
/** 过期会话清理阈值（毫秒）；会话 TTL 是 7 天，这里留 1 天冗余。 */
const SESSION_RETENTION_MS = 8 * 24 * 60 * 60 * 1000;
/** 会话过期后保留的冗余时间（毫秒）：TTL 7 天，过期满 1 天后才清理行。 */
const SESSION_EXPIRED_GRACE_MS = SESSION_RETENTION_MS - SESSION_TTL_MS;

function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

/** 官方盲中继模式（OFFICIAL_RELAY_ONLY=1/true）：解除 D1 / 监测台依赖。 */
export function isOfficialOnly(env: Env): boolean {
  const raw = (env.OFFICIAL_RELAY_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** 纯信令模式（SIGNALING_ONLY=1/true）：仅转发信令帧，保留监测台 / D1。 */
export function isSignalingOnly(env: Env): boolean {
  const raw = (env.SIGNALING_ONLY ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** 官方模式与纯信令模式都使用更小的默认限速 / 房间容量。 */
function usesTightLimits(env: Env): boolean {
  return isOfficialOnly(env) || isSignalingOnly(env);
}

/** 是否只转发信令帧：官方模式始终为纯信令；用户自建可用 SIGNALING_ONLY 单独开启。 */
function signalingOnlyEnabled(env: Env): boolean {
  return isOfficialOnly(env) || isSignalingOnly(env);
}

function limitsFromEnv(env: Env): RateLimits {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_LIMITS : DEFAULT_LIMITS;
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 60_000),
    maxBytes: envInt(env.MAX_BYTES_PER_WINDOW, base.maxBytes, 32, 1 << 30),
    maxPackets: envInt(env.MAX_PACKETS_PER_WINDOW, base.maxPackets, 1, 1_000_000),
  };
}

function roomLimitsFromEnv(env: Env): RateLimits {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_ROOM_LIMITS : DEFAULT_ROOM_LIMITS;
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 60_000),
    maxBytes: envInt(env.ROOM_MAX_BYTES_PER_WINDOW, base.maxBytes, 32, 1 << 30),
    maxPackets: envInt(env.ROOM_MAX_PACKETS_PER_WINDOW, base.maxPackets, 1, 1_000_000),
  };
}

function broadcastLimitsFromEnv(env: Env): RateLimits {
  const base = usesTightLimits(env) ? OFFICIAL_DEFAULT_ROOM_LIMITS : DEFAULT_ROOM_LIMITS;
  const maxPackets = envInt(
    env.BROADCAST_MAX_PACKETS_PER_WINDOW,
    usesTightLimits(env)
      ? OFFICIAL_DEFAULT_BROADCAST_MAX_PACKETS
      : DEFAULT_BROADCAST_MAX_PACKETS,
    1,
    100_000,
  );
  return {
    windowMs: envInt(env.WINDOW_MS, base.windowMs, 1, 60_000),
    // 广播帧只按包数限速；字节上限设得足够高，仅用于满足 SlidingWindow 的双限结构。
    maxBytes: 1 << 30,
    maxPackets,
  };
}

function maxPeersFromEnv(env: Env): number {
  const fallback = usesTightLimits(env) ? OFFICIAL_DEFAULT_MAX_PEERS : DEFAULT_MAX_PEERS;
  return envInt(env.MAX_PEERS_PER_ROOM, fallback, 1, MAX_PEERS_HARD_CAP);
}

function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

function validatedTarget(request: Request): { hash: string; peerId: string } | null {
  const url = new URL(request.url);
  const hash = networkHashFromPath(url.pathname);
  const peerId = url.searchParams.get("peer_id");
  if (!hash || typeof peerId !== "string" || !validatePeerId(peerId)) {
    return null;
  }
  return { hash, peerId };
}

// ---------- HTTP 基础设施 ----------

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

function json(
  data: unknown,
  status = 200,
  cookies: string[] = [],
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(data), { status, headers });
}

function html(body: string, nonce: string): Response {
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    // 面板用少量内联样式/进度条宽度；脚本仍严格 nonce，不接受内联事件。
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...SECURITY_HEADERS,
      "Content-Security-Policy": csp,
    },
  });
}

function requestTooLarge(request: Request): boolean {
  const raw = request.headers.get("Content-Length");
  if (!raw) return false;
  const length = Number(raw);
  return Number.isFinite(length) && length > MAX_JSON_BYTES;
}

function clientIp(request: Request): string {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

const rateBuckets = new Map<string, { windowStart: number; count: number }>();

/** 进程内固定窗口限流；用于登录/心跳的暴力破解与放大防护（best-effort）。 */
function allowRate(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  // 避免被大量随机 IP 撑爆 map：仅在增长到阈值时做一次过期清理。
  if (rateBuckets.size > 2000) {
    for (const [entryKey, bucket] of rateBuckets) {
      if (now - bucket.windowStart >= windowMs) rateBuckets.delete(entryKey);
    }
  }
  const existing = rateBuckets.get(key);
  if (!existing || now - existing.windowStart >= windowMs) {
    rateBuckets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  if (existing.count >= limit) return false;
  existing.count += 1;
  return true;
}

/** 单测用：清空进程内限流状态。 */
export function resetRateLimits(): void {
  rateBuckets.clear();
}

function parseCookies(request: Request): Record<string, string> {
  const header = request.headers.get("Cookie") || "";
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

function csrfCookie(token: string, maxAgeSeconds: number): string {
  // JS 必须能读 CSRF token（double-submit）；它不是会话凭据。
  return `${CSRF_COOKIE}=${encodeURIComponent(token)}; Path=/; Secure; SameSite=Strict; Max-Age=${maxAgeSeconds}`;
}

function clearCookie(name: string): string {
  return `${name}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

function clearCsrfCookie(): string {
  return `${CSRF_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`;
}

// ---------- 鉴权原语 ----------

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function deriveHash(password: string, salt: Uint8Array): Promise<string> {
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: 100000, hash: "SHA-256" },
    km,
    256,
  );
  return b64(new Uint8Array(bits));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hasPassword(env: Env): Promise<boolean> {
  const row = await env.DB.prepare("SELECT password_hash FROM auth WHERE id=1").first<{
    password_hash: string | null;
  }>();
  return !!row?.password_hash;
}

interface Session {
  tokenHash: string;
  csrfHash: string;
  expiresAtMs: number;
  viaCookie: boolean;
}

async function getSession(request: Request, env: Env): Promise<Session | null> {
  const cookies = parseCookies(request);
  const authorization = request.headers.get("Authorization") || "";
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization)?.[1]?.trim() || "";
  const headerToken = request.headers.get("X-Monitor-Session") || "";
  const token = bearer || headerToken || cookies[SESSION_COOKIE] || "";
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    "SELECT token_hash, csrf_hash, expires_at_ms FROM sessions WHERE token_hash=?1",
  )
    .bind(tokenHash)
    .first<{ token_hash: string; csrf_hash: string; expires_at_ms: number }>();
  if (!row) return null;
  if (Date.now() > row.expires_at_ms) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?1").bind(tokenHash).run();
    return null;
  }
  return {
    tokenHash: row.token_hash,
    csrfHash: row.csrf_hash,
    expiresAtMs: row.expires_at_ms,
    viaCookie: !bearer && !headerToken,
  };
}

async function requireCsrf(request: Request, session: Session): Promise<Response | null> {
  if (!session.viaCookie) return null; // Bearer 自动化不需要 CSRF。
  const cookies = parseCookies(request);
  const cookieToken = cookies[CSRF_COOKIE] || "";
  const headerToken = request.headers.get("X-CSRF-Token") || "";
  if (!cookieToken || !headerToken || !timingSafeEqual(cookieToken, headerToken)) {
    return json({ code: "csrf", message: "invalid csrf token" }, 403);
  }
  const hash = await sha256Hex(headerToken);
  if (!timingSafeEqual(hash, session.csrfHash)) {
    return json({ code: "csrf", message: "invalid csrf token" }, 403);
  }
  return null;
}

function setupTokenFrom(request: Request, body: Record<string, unknown>): string {
  return (
    request.headers.get("X-Setup-Token") ||
    (typeof body.setupToken === "string" ? body.setupToken : "")
  );
}

function validSetupToken(env: Env, provided: string): boolean {
  return !!env.MONITOR_SETUP_TOKEN && timingSafeEqual(provided, env.MONITOR_SETUP_TOKEN);
}

function passwordFromBody(body: Record<string, unknown>, key = "password"): string {
  return typeof body[key] === "string" ? (body[key] as string) : "";
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  if (requestTooLarge(request)) return null;
  try {
    const body = (await request.json()) as unknown;
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// ---------- 监测台鉴权 ----------

async function handleAuthStatus(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  return json({
    setupRequired: !(await hasPassword(env)),
    authenticated: !!session,
    dashboard: true,
    apiVersion: 1,
    version: env.EDGE_VERSION || EDGE_VERSION,
  });
}

async function handleAuthSetup(request: Request, env: Env): Promise<Response> {
  if (!(await allowAuthAttempt(request, env, "setup", 20))) {
    return json({ code: "rate_limited", message: "too many setup attempts" }, 429, [], {
      "Retry-After": "60",
    });
  }
  if (await hasPassword(env)) {
    return json({ code: "conflict", message: "password already set; use /auth/reset" }, 409);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  if (!env.MONITOR_SETUP_TOKEN) {
    return json({ code: "setup_token_missing", message: "MONITOR_SETUP_TOKEN is not configured" }, 503);
  }
  if (!validSetupToken(env, setupTokenFrom(request, body))) {
    return json({ code: "unauthorized", message: "invalid setup token" }, 401);
  }
  const password = passwordFromBody(body);
  if (password.length < 8 || password.length > 256) {
    return json({ code: "bad_request", message: "password must be 8..256 chars" }, 400);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO auth (id, password_hash, salt, updated_at_ms) VALUES (1, ?1, ?2, ?3) ON CONFLICT(id) DO NOTHING",
  )
    .bind(hash, b64(salt), now)
    .run();
  const check = await env.DB.prepare("SELECT password_hash FROM auth WHERE id=1").first<{
    password_hash: string | null;
  }>();
  if (check?.password_hash !== hash) {
    return json({ code: "conflict", message: "password already set by another request" }, 409);
  }
  return json({ ok: true });
}

async function handleAuthReset(request: Request, env: Env): Promise<Response> {
  if (!(await allowAuthAttempt(request, env, "reset", 10))) {
    return json({ code: "rate_limited", message: "too many reset attempts" }, 429, [], {
      "Retry-After": "60",
    });
  }
  if (!env.MONITOR_SETUP_TOKEN) {
    return json({ code: "setup_token_missing", message: "MONITOR_SETUP_TOKEN is not configured" }, 503);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  if (!validSetupToken(env, setupTokenFrom(request, body))) {
    return json({ code: "unauthorized", message: "invalid setup token" }, 401);
  }
  const password = passwordFromBody(body);
  if (password.length < 8 || password.length > 256) {
    return json({ code: "bad_request", message: "password must be 8..256 chars" }, 400);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await deriveHash(password, salt);
  await env.DB.prepare(
    "INSERT INTO auth (id, password_hash, salt, updated_at_ms) VALUES (1, ?1, ?2, ?3) " +
      "ON CONFLICT(id) DO UPDATE SET password_hash=excluded.password_hash, salt=excluded.salt, updated_at_ms=excluded.updated_at_ms",
  )
    .bind(hash, b64(salt), Date.now())
    .run();
  await env.DB.prepare("DELETE FROM sessions").run();
  return json({ ok: true, reset: true });
}

interface IssuedSession {
  token: string;
  csrfToken: string;
  expiresAtMs: number;
}

/**
 * 登录/令牌签发的 D1 固定窗口限流（跨 isolate 生效）。
 *
 * key 带 60 秒时间桶，避免依赖 UPDATE 的窗口重置逻辑；D1 不可用时退回进程内
 * best-effort 限流，绝不因为限流表故障把登录整个打挂。
 */
async function allowAuthAttempt(
  request: Request,
  env: Env,
  kind: "login" | "token" | "setup" | "reset",
  limit = 10,
): Promise<boolean> {
  const now = Date.now();
  const bucket = Math.floor(now / 60_000);
  const ip = clientIp(request);
  const key = `${kind}:${ip}:${bucket}`;
  // 先过进程内闸门，避免限流后仍持续写 D1（跨 isolate 的 D1 计数仍保留）。
  if (!allowRate(`auth-gate:${kind}:${ip}`, limit * 3, 60_000)) return false;
  try {
    const row = await env.DB.prepare(
      "INSERT INTO auth_attempts (key, window_start_ms, count) VALUES (?1, ?2, 1) " +
        "ON CONFLICT(key) DO UPDATE SET count=auth_attempts.count+1 RETURNING count",
    )
      .bind(key, now)
      .first<{ count: number }>();
    const count = Number(row?.count ?? 1);
    if (count === 1) {
      await env.DB.prepare("DELETE FROM auth_attempts WHERE window_start_ms < ?1")
        .bind(now - 3_600_000)
        .run()
        .catch(() => {});
    }
    return count <= limit;
  } catch {
    return allowRate(`${kind}:${clientIp(request)}`, limit, 60_000);
  }
}

async function authenticatePassword(env: Env, password: string): Promise<IssuedSession | null> {
  const row = await env.DB.prepare("SELECT password_hash, salt FROM auth WHERE id=1").first<{
    password_hash: string;
    salt: string;
  }>();
  if (!row) return null;
  const hash = await deriveHash(password, unb64(row.salt));
  if (!timingSafeEqual(hash, row.password_hash)) return null;
  const token = randomHex(32);
  const csrfToken = randomHex(24);
  const tokenHash = await sha256Hex(token);
  const csrfHash = await sha256Hex(csrfToken);
  const now = Date.now();
  const expiresAtMs = now + SESSION_TTL_MS;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, csrf_hash, created_at_ms, expires_at_ms) VALUES (?1, ?2, ?3, ?4)",
  )
    .bind(tokenHash, csrfHash, now, expiresAtMs)
    .run();
  // 顺手清理过期会话；失败不影响登录。
  await env.DB.prepare("DELETE FROM sessions WHERE expires_at_ms < ?1").bind(now).run().catch(() => {});
  return { token, csrfToken, expiresAtMs };
}

async function handleAuthLogin(request: Request, env: Env): Promise<Response> {
  if (!(await allowAuthAttempt(request, env, "login", 10))) {
    return json({ code: "rate_limited", message: "too many login attempts" }, 429, [], {
      "Retry-After": "60",
    });
  }
  if (!(await hasPassword(env))) {
    return json({ code: "setup_required", message: "password not set" }, 412);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const password = passwordFromBody(body);
  if (password.length < 1 || password.length > 256) {
    return json({ code: "unauthorized", message: "invalid password" }, 401);
  }
  const issued = await authenticatePassword(env, password);
  if (!issued) return json({ code: "unauthorized", message: "invalid password" }, 401);
  const maxAge = Math.floor(SESSION_TTL_MS / 1000);
  return json(
    { ok: true, csrfToken: issued.csrfToken, expiresAtMs: issued.expiresAtMs },
    200,
    [sessionCookie(issued.token, maxAge), csrfCookie(issued.csrfToken, maxAge)],
  );
}

/** 显式 Bearer 签发（自动化 / CLI 用；不设置浏览器 cookie）。 */
async function handleAuthToken(request: Request, env: Env): Promise<Response> {
  if (!(await allowAuthAttempt(request, env, "token", 10))) {
    return json({ code: "rate_limited", message: "too many token attempts" }, 429, [], {
      "Retry-After": "60",
    });
  }
  if (!(await hasPassword(env))) {
    return json({ code: "setup_required", message: "password not set" }, 412);
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const issued = await authenticatePassword(env, passwordFromBody(body));
  if (!issued) return json({ code: "unauthorized", message: "invalid password" }, 401);
  return json({
    ok: true,
    token: issued.token,
    csrfToken: issued.csrfToken,
    expiresAtMs: issued.expiresAtMs,
  });
}

async function handleAuthLogout(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (session) {
    const csrfError = await requireCsrf(request, session);
    if (csrfError) return csrfError;
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?1").bind(session.tokenHash).run();
  }
  return json({ ok: true }, 200, [clearCookie(SESSION_COOKIE), clearCsrfCookie()]);
}

async function handleAuthChangePassword(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const csrfError = await requireCsrf(request, session);
  if (csrfError) return csrfError;
  if (!allowRate(`password-change:${session.tokenHash}`, 5, 60_000)) {
    return json({ code: "rate_limited", message: "too many password changes" }, 429, [], {
      "Retry-After": "60",
    });
  }
  const body = await readBody(request);
  if (!body) return json({ code: "bad_request", message: "invalid json" }, 400);
  const oldPassword = passwordFromBody(body, "oldPassword");
  const newPassword = passwordFromBody(body, "newPassword");
  if (newPassword.length < 8 || newPassword.length > 256) {
    return json({ code: "bad_request", message: "new password must be 8..256 chars" }, 400);
  }
  const row = await env.DB.prepare("SELECT password_hash, salt FROM auth WHERE id=1").first<{
    password_hash: string;
    salt: string;
  }>();
  if (!row) return json({ code: "internal", message: "auth not configured" }, 500);
  const oldHash = await deriveHash(oldPassword, unb64(row.salt));
  if (!timingSafeEqual(oldHash, row.password_hash)) {
    return json({ code: "unauthorized", message: "invalid old password" }, 401);
  }
  const newSalt = crypto.getRandomValues(new Uint8Array(16));
  const newHash = await deriveHash(newPassword, newSalt);
  await env.DB.prepare("UPDATE auth SET password_hash=?1, salt=?2, updated_at_ms=?3 WHERE id=1")
    .bind(newHash, b64(newSalt), Date.now())
    .run();
  await env.DB.prepare("DELETE FROM sessions WHERE token_hash<>?1").bind(session.tokenHash).run();
  // 轮换 CSRF，防止旧页面继续写入。
  const nextCsrf = randomHex(24);
  await env.DB.prepare("UPDATE sessions SET csrf_hash=?1 WHERE token_hash=?2")
    .bind(await sha256Hex(nextCsrf), session.tokenHash)
    .run();
  return json({ ok: true, csrfToken: nextCsrf }, 200, [
    csrfCookie(nextCsrf, Math.floor(SESSION_TTL_MS / 1000)),
  ]);
}

// ---------- 心跳 / 查询 API ----------

function textField(body: Record<string, unknown>, key: string, max: number): string | null {
  const value = body[key];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function intField(body: Record<string, unknown>, key: string, min: number, max: number): number | null {
  const value = body[key];
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

async function handleHeartbeat(request: Request, env: Env): Promise<Response> {
  if (!env.MONITOR_TOKEN) {
    return json({ code: "monitor_disabled", message: "MONITOR_TOKEN is not configured" }, 503);
  }
  if (!allowRate(`heartbeat:${clientIp(request)}`, 120, 60_000)) {
    return json({ code: "rate_limited", message: "too many heartbeats" }, 429, [], {
      "Retry-After": "60",
    });
  }
  const token = request.headers.get("X-Monitor-Token") || "";
  if (!timingSafeEqual(token, env.MONITOR_TOKEN)) {
    return json({ code: "unauthorized", message: "invalid monitor token" }, 401);
  }
  if (requestTooLarge(request)) return json({ code: "payload_too_large", message: "body too large" }, 413);
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object");
    body = parsed as Record<string, unknown>;
  } catch {
    return json({ code: "bad_request", message: "invalid json" }, 400);
  }
  const nodeId = String(body.node_id ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(nodeId)) {
    return json({ code: "bad_request", message: "node_id must be 16 hex" }, 400);
  }

  const now = Date.now();
  const alias = textField(body, "alias", 64);
  const vip = textField(body, "virtual_ipv4", 48);
  const version = textField(body, "version", 32);
  const pathTierRaw = textField(body, "path_tier", 16);
  const pathTier = pathTierRaw && ["direct", "relay", "mixed", "unknown"].includes(pathTierRaw)
    ? pathTierRaw
    : null;
  const relayConnected = body.relay_connected === true ? 1 : body.relay_connected === false ? 0 : null;
  const directPeers = intField(body, "direct_peers", 0, 4096);
  const relayPeers = intField(body, "relay_peers", 0, 4096);
  const totalPeers = intField(body, "total_peers", 0, 4096);
  const avgRtt = intField(body, "avg_rtt_ms", 0, 600_000);
  const p95Rtt = intField(body, "p95_rtt_ms", 0, 600_000);
  const txBytes = intField(body, "tx_bytes", 0, Number.MAX_SAFE_INTEGER);
  const rxBytes = intField(body, "rx_bytes", 0, Number.MAX_SAFE_INTEGER);
  const uptime = intField(body, "uptime_s", 0, 2_147_483_647);
  const online = body.online === false ? 0 : 1;
  const ip = request.headers.get("CF-Connecting-IP") || null;

  await env.DB.prepare(
    `INSERT INTO devices (
       node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, updated_at_ms,
       first_seen_ms, path_tier, relay_connected, direct_peers, relay_peers, total_peers,
       avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes, uptime_s, last_sample_bucket
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7,
       ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
     ON CONFLICT(node_id) DO UPDATE SET
       alias=excluded.alias, virtual_ipv4=excluded.virtual_ipv4, version=excluded.version,
       last_ip=excluded.last_ip, online=excluded.online, last_seen_ms=excluded.last_seen_ms,
       updated_at_ms=excluded.updated_at_ms, path_tier=excluded.path_tier,
       relay_connected=excluded.relay_connected, direct_peers=excluded.direct_peers,
       relay_peers=excluded.relay_peers, total_peers=excluded.total_peers,
       avg_rtt_ms=excluded.avg_rtt_ms, p95_rtt_ms=excluded.p95_rtt_ms,
       tx_bytes=excluded.tx_bytes, rx_bytes=excluded.rx_bytes, uptime_s=excluded.uptime_s,
       last_sample_bucket=excluded.last_sample_bucket`,
  )
    .bind(
      nodeId,
      alias,
      vip,
      version,
      ip,
      online,
      now,
      pathTier,
      relayConnected,
      directPeers,
      relayPeers,
      totalPeers,
      avgRtt,
      p95Rtt,
      txBytes,
      rxBytes,
      uptime,
      Math.floor(now / 300_000) * 300_000,
    )
    .run();

  // 5 分钟样本：同一 bucket 只写一次；不阻塞心跳结果。
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO device_samples
       (node_id, bucket_ms, online, path_tier, relay_connected, direct_peers, relay_peers,
        avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
    )
      .bind(
        nodeId,
        Math.floor(now / 300_000) * 300_000,
        online,
        pathTier,
        relayConnected,
        directPeers,
        relayPeers,
        avgRtt,
        p95Rtt,
        txBytes,
        rxBytes,
      )
      .run();
  } catch {
    // 旧库未迁移时不影响心跳主写；部署命令会执行 0003。
  }

  return json({
    ok: true,
    node_id: nodeId,
    ts: now,
    nextHeartbeatMs: 30_000,
    staleAfterMs: STALE_MS,
    limits: {
      maxPeers: maxPeersFromEnv(env),
      windowMs: limitsFromEnv(env).windowMs,
    },
  });
}

interface DeviceRow {
  node_id: string;
  alias: string | null;
  virtual_ipv4: string | null;
  version: string | null;
  last_ip: string | null;
  online: number | null;
  last_seen_ms: number | null;
  first_seen_ms?: number | null;
  path_tier?: string | null;
  relay_connected?: number | null;
  direct_peers?: number | null;
  relay_peers?: number | null;
  total_peers?: number | null;
  avg_rtt_ms?: number | null;
  p95_rtt_ms?: number | null;
  tx_bytes?: number | null;
  rx_bytes?: number | null;
  uptime_s?: number | null;
}

function publicDevice(row: DeviceRow, now: number) {
  const lastSeenMs = Number(row.last_seen_ms || 0);
  return {
    nodeId: row.node_id,
    alias: row.alias,
    virtualIpv4: row.virtual_ipv4,
    version: row.version,
    lastIp: row.last_ip,
    online: row.online === 1 && now - lastSeenMs < STALE_MS,
    lastSeenMs,
    firstSeenMs: row.first_seen_ms ?? lastSeenMs,
    pathTier: row.path_tier ?? "unknown",
    relayConnected: row.relay_connected === 1,
    directPeers: Number(row.direct_peers ?? 0),
    relayPeers: Number(row.relay_peers ?? 0),
    totalPeers: Number(row.total_peers ?? 0),
    avgRttMs: row.avg_rtt_ms == null ? null : Number(row.avg_rtt_ms),
    p95RttMs: row.p95_rtt_ms == null ? null : Number(row.p95_rtt_ms),
    txBytes: Number(row.tx_bytes ?? 0),
    rxBytes: Number(row.rx_bytes ?? 0),
    uptimeS: Number(row.uptime_s ?? 0),
  };
}

async function handleDevices(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const limit = Math.min(500, Math.max(1, Number(url.searchParams.get("limit")) || 200));
  const { results } = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices ORDER BY last_seen_ms DESC LIMIT ?1`,
  )
    .bind(limit)
    .all<DeviceRow>();
  const now = Date.now();
  return json({
    devices: (results || []).map((row) => publicDevice(row, now)),
    total: (results || []).length,
    generatedAtMs: now,
  });
}

function rangeMs(raw: string | null): number {
  switch (raw) {
    case "1h": return 60 * 60 * 1000;
    case "6h": return 6 * 60 * 60 * 1000;
    case "30d": return 30 * 24 * 60 * 60 * 1000;
    case "7d": return 7 * 24 * 60 * 60 * 1000;
    case "24h":
    default: return 24 * 60 * 60 * 1000;
  }
}

async function handleOverview(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const range = ["1h", "6h", "24h", "7d", "30d"].includes(url.searchParams.get("range") || "")
    ? (url.searchParams.get("range") as string)
    : "24h";
  const since = Date.now() - rangeMs(range);
  // 30d 全量 5 分钟点有 8640 个，直接画会拖垮 SVG；按范围降采样到 ≤1000 点。
  const seriesBucketMs = range === "30d" ? 3_600_000 : range === "7d" ? 1_800_000 : 300_000;
  const now = Date.now();
  const totals = await env.DB.prepare(
    `SELECT
       COUNT(*) AS total,
       SUM(CASE WHEN online=1 AND last_seen_ms>=?1 THEN 1 ELSE 0 END) AS online,
       SUM(CASE WHEN last_seen_ms<?1 THEN 1 ELSE 0 END) AS stale,
       SUM(CASE WHEN path_tier='relay' OR relay_connected=1 THEN 1 ELSE 0 END) AS relay,
       SUM(CASE WHEN path_tier='direct' THEN 1 ELSE 0 END) AS direct,
       AVG(avg_rtt_ms) AS avg_rtt,
       MAX(p95_rtt_ms) AS p95_rtt,
       SUM(tx_bytes) AS tx_bytes,
       SUM(rx_bytes) AS rx_bytes
     FROM devices`,
  )
    .bind(now - STALE_MS)
    .first<Record<string, number | null>>();

  let series: Array<{ ts: number; online: number; samples: number; avgRttMs: number | null; p95RttMs: number | null }> = [];
  let paths: Array<{ path: string; count: number }> = [];
  let versions: Array<{ version: string; count: number }> = [];
  try {
    const samples = await env.DB.prepare(
      `SELECT CAST(bucket_ms / ?1 AS INTEGER) * ?1 AS bucket_ms,
              COUNT(*) AS samples,
              SUM(online) AS online,
              AVG(avg_rtt_ms) AS avg_rtt,
              MAX(p95_rtt_ms) AS p95_rtt
       FROM device_samples WHERE bucket_ms>=?2
       GROUP BY CAST(bucket_ms / ?1 AS INTEGER)
       ORDER BY bucket_ms ASC LIMIT 1000`,
    )
      .bind(seriesBucketMs, since)
      .all<Record<string, number | null>>();
    series = (samples.results || []).map((row) => ({
      ts: Number(row.bucket_ms || 0),
      online: Number(row.online || 0),
      samples: Number(row.samples || 0),
      avgRttMs: row.avg_rtt == null ? null : Math.round(Number(row.avg_rtt)),
      p95RttMs: row.p95_rtt == null ? null : Number(row.p95_rtt),
    }));
    const pathRows = await env.DB.prepare(
      "SELECT COALESCE(path_tier, 'unknown') AS path, COUNT(*) AS count FROM devices GROUP BY path ORDER BY count DESC LIMIT 8",
    ).all<{ path: string; count: number }>();
    paths = (pathRows.results || []).map((row) => ({ path: row.path, count: Number(row.count) }));
    const versionRows = await env.DB.prepare(
      "SELECT COALESCE(version, 'unknown') AS version, COUNT(*) AS count FROM devices GROUP BY version ORDER BY count DESC LIMIT 8",
    ).all<{ version: string; count: number }>();
    versions = (versionRows.results || []).map((row) => ({ version: row.version, count: Number(row.count) }));
  } catch {
    // 兼容未迁移旧库：统计仍返回设备总量，图表为空而不是 500。
  }

  return json({
    generatedAtMs: now,
    range,
    totals: {
      total: Number(totals?.total || 0),
      online: Number(totals?.online || 0),
      stale: Number(totals?.stale || 0),
      relay: Number(totals?.relay || 0),
      direct: Number(totals?.direct || 0),
      avgRttMs: totals?.avg_rtt == null ? null : Math.round(Number(totals.avg_rtt)),
      p95RttMs: totals?.p95_rtt == null ? null : Number(totals.p95_rtt),
      txBytes: Number(totals?.tx_bytes || 0),
      rxBytes: Number(totals?.rx_bytes || 0),
    },
    series,
    paths,
    versions,
    relay: {
      maxPeers: maxPeersFromEnv(env),
      limits: limitsFromEnv(env),
      staleAfterMs: STALE_MS,
    },
  });
}

async function handleDevicesApi(request: Request, env: Env): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  const url = new URL(request.url);
  const page = Math.min(10_000, Math.max(1, Number(url.searchParams.get("page")) || 1));
  const pageSize = Math.min(100, Math.max(1, Number(url.searchParams.get("pageSize")) || 25));
  const q = (url.searchParams.get("q") || "").trim().slice(0, 64);
  const status = (url.searchParams.get("status") || "").trim();
  const path = (url.searchParams.get("path") || "").trim();
  const sortKey = (url.searchParams.get("sort") || "lastSeen").trim();
  const order = (url.searchParams.get("order") || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
  const sortMap: Record<string, string> = {
    alias: "alias",
    lastSeen: "last_seen_ms",
    firstSeen: "first_seen_ms",
    path: "path_tier",
    rtt: "avg_rtt_ms",
    peers: "total_peers",
    version: "version",
  };
  const sort = sortMap[sortKey] || "last_seen_ms";
  const where: string[] = ["1=1"];
  const params: Array<string | number> = [];
  if (q) {
    where.push("(node_id LIKE ? OR alias LIKE ? OR virtual_ipv4 LIKE ? OR version LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like);
  }
  if (status === "online") where.push("online=1 AND last_seen_ms>=?");
  if (status === "stale") where.push("last_seen_ms<?");
  if (status === "relay") where.push("(path_tier='relay' OR relay_connected=1)");
  if (status === "direct") where.push("path_tier='direct'");
  if (status === "online" || status === "stale") params.push(status === "online" ? Date.now() - STALE_MS : Date.now() - STALE_MS);
  if (path && ["direct", "relay", "mixed", "unknown"].includes(path)) {
    where.push("COALESCE(path_tier,'unknown')=?");
    params.push(path);
  }
  const whereSql = where.join(" AND ");
  const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS total FROM devices WHERE ${whereSql}`)
    .bind(...params)
    .first<{ total: number }>();
  const offset = (page - 1) * pageSize;
  const rows = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices WHERE ${whereSql} ORDER BY ${sort} ${order} LIMIT ? OFFSET ?`,
  )
    .bind(...params, pageSize, offset)
    .all<DeviceRow>();
  const now = Date.now();
  return json({
    devices: (rows.results || []).map((row) => publicDevice(row, now)),
    total: Number(totalRow?.total || 0),
    page,
    pageSize,
    generatedAtMs: now,
  });
}

async function handleDeviceSamples(request: Request, env: Env, nodeId: string): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  if (!/^[0-9a-f]{16}$/i.test(nodeId)) return json({ code: "bad_request", message: "invalid node_id" }, 400);
  const url = new URL(request.url);
  const since = Date.now() - rangeMs(url.searchParams.get("range"));
  const rows = await env.DB.prepare(
    `SELECT bucket_ms, online, path_tier, relay_connected, direct_peers, relay_peers,
            avg_rtt_ms, p95_rtt_ms, tx_bytes, rx_bytes
     FROM device_samples WHERE node_id=?1 AND bucket_ms>=?2
     ORDER BY bucket_ms DESC LIMIT ${MAX_SAMPLE_ROWS}`,
  )
    .bind(nodeId, since)
    .all<Record<string, number | string | null>>();
  return json({
    nodeId,
    samples: (rows.results || []).reverse().map((row) => ({
      ts: Number(row.bucket_ms || 0),
      online: Number(row.online || 0) === 1,
      pathTier: row.path_tier ?? "unknown",
      relayConnected: Number(row.relay_connected || 0) === 1,
      directPeers: Number(row.direct_peers || 0),
      relayPeers: Number(row.relay_peers || 0),
      avgRttMs: row.avg_rtt_ms == null ? null : Number(row.avg_rtt_ms),
      p95RttMs: row.p95_rtt_ms == null ? null : Number(row.p95_rtt_ms),
      txBytes: Number(row.tx_bytes || 0),
      rxBytes: Number(row.rx_bytes || 0),
    })),
    generatedAtMs: Date.now(),
  });
}

async function handleDeviceDetail(request: Request, env: Env, nodeId: string): Promise<Response> {
  const session = await getSession(request, env);
  if (!session) return json({ code: "unauthorized", message: "session required" }, 401);
  if (!/^[0-9a-f]{16}$/i.test(nodeId)) return json({ code: "bad_request", message: "invalid node_id" }, 400);
  const row = await env.DB.prepare(
    `SELECT node_id, alias, virtual_ipv4, version, last_ip, online, last_seen_ms, first_seen_ms,
            path_tier, relay_connected, direct_peers, relay_peers, total_peers, avg_rtt_ms,
            p95_rtt_ms, tx_bytes, rx_bytes, uptime_s
     FROM devices WHERE node_id=?1`,
  )
    .bind(nodeId)
    .first<DeviceRow>();
  if (!row) return json({ code: "not_found", message: "device not found" }, 404);
  return json({ device: publicDevice(row, Date.now()) });
}

function handleHealth(env: Env): Response {
  const official = isOfficialOnly(env);
  if (official) {
    const perConnection = limitsFromEnv(env);
    const room = roomLimitsFromEnv(env);
    const broadcast = broadcastLimitsFromEnv(env);
    return json({
      ok: true,
      service: "mobihop-edge-relay",
      mode: "official",
      version: env.EDGE_VERSION || EDGE_VERSION,
      apiVersion: 1,
      timeMs: Date.now(),
      features: {
        dashboard: false,
        cookieAuth: false,
        csrf: false,
        deviceSamples: false,
        retention: false,
        signalingOnly: true,
      },
      limits: {
        maxPeers: maxPeersFromEnv(env),
        ...perConnection,
        roomMaxBytes: room.maxBytes,
        roomMaxPackets: room.maxPackets,
        broadcastMaxPackets: broadcast.maxPackets,
      },
    });
  }
  return json({
    ok: true,
    service: "mobihop-edge-relay",
    version: env.EDGE_VERSION || EDGE_VERSION,
    apiVersion: 1,
    timeMs: Date.now(),
    features: {
      dashboard: true,
      cookieAuth: true,
      csrf: true,
      deviceSamples: true,
      retention: true,
      signalingOnly: isSignalingOnly(env),
    },
    limits: {
      maxPeers: maxPeersFromEnv(env),
      ...limitsFromEnv(env),
      staleAfterMs: STALE_MS,
    },
    retention: {
      sampleDays: SAMPLE_RETENTION_DAYS,
      offlineDeviceDays: OFFLINE_DEVICE_RETENTION_DAYS,
      sessionMs: SESSION_RETENTION_MS,
    },
  });
}

/**
 * 官方优选清单端点：`GET /official-edge-ips.json`。
 *
 * 清单由 `scripts/build-official-edge-ips.mjs` 生成并经 Ed25519 签名后写入 KV；
 * Worker 只做静态转发，不校验内容（客户端自行验签 / 校验 CIDR / seq / 过期）。
 * 未绑定 KV 或未发布时返回 404，客户端会回退到其他镜像源或本地缓存。
 */
async function handleOfficialManifest(env: Env): Promise<Response> {
  const kv = env.OFFICIAL_MANIFEST;
  if (!kv) {
    return json({ code: "not_found", message: "official manifest not configured" }, 404);
  }
  try {
    const text = await kv.get("official-edge-ips.json", "text");
    if (typeof text !== "string" || text.trim() === "") {
      return json({ code: "not_found", message: "official manifest not published" }, 404);
    }
    return new Response(text, {
      status: 200,
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
      },
    });
  } catch {
    return json({ code: "internal", message: "official manifest unavailable" }, 503);
  }
}

/**
 * 保留策略清理（Cron 触发）。
 *
 * - 过期会话：过期超过 1 天（`SESSION_RETENTION_MS - SESSION_TTL_MS`）的行直接删除；
 * - 历史样本：删除 SAMPLE_RETENTION_DAYS 天前的 5 分钟桶；
 * - 长期离线设备：删除 OFFLINE_DEVICE_RETENTION_DAYS 天未上报的行（0 = 关闭）；
 * - 登录失败计数：删除 1 小时前的窗口。
 *
 * 任一语句失败都不阻断其它清理（逐条 catch）；最终汇总删除行数写日志。
 * 绝不在日志里打印节点 ID 明文之外的敏感信息。
 */
export async function runRetention(env: Env, now: number = Date.now()): Promise<{
  sessions: number;
  samples: number;
  devices: number;
  authAttempts: number;
}> {
  const deleted = { sessions: 0, samples: 0, devices: 0, authAttempts: 0 };

  // 保留 1 天冗余：删除「已过期超过 1 天」的会话行（expires_at_ms < now - grace），
  // 而不是把过期行再留满 8 天（那等于总计 15 天）。
  const sessionCutoff = now - SESSION_EXPIRED_GRACE_MS;
  try {
    const res = await env.DB.prepare("DELETE FROM sessions WHERE expires_at_ms < ?1")
      .bind(sessionCutoff)
      .run();
    deleted.sessions = Number(res?.meta?.changes ?? 0);
  } catch {
    // 表结构可能是旧版（token 列），忽略即可。
  }

  const sampleCutoff = now - SAMPLE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  try {
    const res = await env.DB.prepare("DELETE FROM device_samples WHERE bucket_ms < ?1")
      .bind(sampleCutoff)
      .run();
    deleted.samples = Number(res?.meta?.changes ?? 0);
  } catch {
    // 0003 未迁移时无此表。
  }

  if (OFFLINE_DEVICE_RETENTION_DAYS > 0) {
    const deviceCutoff = now - OFFLINE_DEVICE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    try {
      const res = await env.DB.prepare(
        "DELETE FROM devices WHERE last_seen_ms < ?1 AND online=0",
      )
        .bind(deviceCutoff)
        .run();
      deleted.devices = Number(res?.meta?.changes ?? 0);
    } catch {
      // 忽略。
    }
  }

  try {
    const res = await env.DB.prepare("DELETE FROM auth_attempts WHERE window_start_ms < ?1")
      .bind(now - 3_600_000)
      .run();
    deleted.authAttempts = Number(res?.meta?.changes ?? 0);
  } catch {
    // 忽略。
  }

  return deleted;
}

/** 盲中继 WebSocket 入口（/mesh/<hash>?peer_id=...）。 */
async function handleMeshFetch(request: Request, env: Env): Promise<Response> {
  const target = validatedTarget(request);
  if (!target || !validateNetworkHash(target.hash)) {
    return new Response("MobiHop edge relay: invalid /mesh/<network_hash> or peer_id", { status: 400 });
  }
  // 每 IP 每分钟新建连接上限：best-effort 防重连风暴/连接放大；
  // 正常节点 30s 心跳、指数退避重连，120/min 足够。
  if (!allowRate(`mesh-connect:${clientIp(request)}`, 120, 60_000)) {
    return new Response("too many connection attempts", {
      status: 429,
      headers: { "Retry-After": "60", "Cache-Control": "no-store" },
    });
  }
  const stub = env.MESH_ROOM.get(env.MESH_ROOM.idFromName(target.hash));
  return stub.fetch(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();
    const official = isOfficialOnly(env);

    try {
      if (official) {
        // 官方盲中继：仅开放 GET /health 与 /mesh/<hash> WS 升级；不访问 env.DB。
        if (path === "/health" && method === "GET") {
          return handleHealth(env);
        }
        if (path === "/official-edge-ips.json" && method === "GET") {
          return await handleOfficialManifest(env);
        }
        if (
          path.startsWith("/mesh/") &&
          method === "GET" &&
          isWebSocketUpgrade(request)
        ) {
          return await handleMeshFetch(request, env);
        }
        return new Response("Not Found", {
          status: 404,
          headers: { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      if (method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: { Allow: "GET, POST, OPTIONS", ...SECURITY_HEADERS },
        });
      }
      if (path === "/health" && method === "GET") {
        return handleHealth(env);
      }
      if (path === "/official-edge-ips.json" && method === "GET") {
        return await handleOfficialManifest(env);
      }
      if (path === "/" && method === "GET" && !isWebSocketUpgrade(request)) {
        const nonce = randomHex(16);
        return html(dashboardHtml.replaceAll("__CSP_NONCE__", nonce), nonce);
      }
      if (path === "/auth/status" && method === "GET") return await handleAuthStatus(request, env);
      if (path === "/auth/setup" && method === "POST") return await handleAuthSetup(request, env);
      if (path === "/auth/reset" && method === "POST") return await handleAuthReset(request, env);
      if (path === "/auth/login" && method === "POST") return await handleAuthLogin(request, env);
      if (path === "/auth/token" && method === "POST") return await handleAuthToken(request, env);
      if (path === "/auth/logout" && method === "POST") return await handleAuthLogout(request, env);
      if (path === "/auth/change-password" && method === "POST") {
        return await handleAuthChangePassword(request, env);
      }
      if (path === "/heartbeat" && method === "POST") return await handleHeartbeat(request, env);
      if (path === "/devices" && method === "GET") return await handleDevices(request, env);
      if (path === "/api/v1/overview" && method === "GET") return await handleOverview(request, env);
      if (path === "/api/v1/devices" && method === "GET") return await handleDevicesApi(request, env);
      if (path.startsWith("/api/v1/devices/") && method === "GET") {
        const rest = path.slice("/api/v1/devices/".length);
        if (rest.endsWith("/samples")) {
          return await handleDeviceSamples(request, env, rest.slice(0, -"/samples".length));
        }
        return await handleDeviceDetail(request, env, rest);
      }

      // 其余：盲中继 WebSocket 路径（只有 /mesh/ 允许升级）。
      if (!path.startsWith("/mesh/") || method !== "GET" || !isWebSocketUpgrade(request)) {
        return new Response("MobiHop edge relay: WebSocket upgrade required", { status: 426 });
      }
      return await handleMeshFetch(request, env);
    } catch (error) {
      // 绝不把内部异常文本（可能含 SQL / 路径）返回给客户端。
      const requestId = randomHex(6);
      console.error(
        `[mh-edge] http_error id=${requestId} method=${method} path=${path} type=${error instanceof Error ? error.name : "unknown"}`,
      );
      return json({ code: "internal", message: "internal server error", requestId }, 500);
    }
  },

  /**
   * Cron 定时触发：执行保留策略清理。
   *
   * 由 wrangler.toml 的 `[triggers] crons = ["17 3 * * *"]` 驱动（UTC 每日 03:17）。
   * 清理失败只记日志，绝不影响 Worker 其他请求。
   */
  async scheduled(
    _event: ScheduledEvent,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    if (isOfficialOnly(env)) return;
    ctx.waitUntil(
      (async () => {
        try {
          const deleted = await runRetention(env);
          console.log(
            `[mh-edge] retention sessions=${deleted.sessions} samples=${deleted.samples} ` +
              `devices=${deleted.devices} auth_attempts=${deleted.authAttempts}`,
          );
        } catch (error) {
          console.error(
            `[mh-edge] retention_failed type=${error instanceof Error ? error.name : "unknown"}`,
          );
        }
      })(),
    );
  },
};

/** 单房间 Durable Object：WebSocket Hibernation API + 房间内盲转发。 */
export class MeshRoom {
  private readonly state: DurableObjectState;
  private readonly limits: RateLimits;
  private readonly maxPeers: number;
  /** 官方盲中继纯信令模式：丢弃 Data / AgentRpcStream / RelayMgmt。 */
  private readonly signalingOnly: boolean;
  /** 官方模式关闭高频常规日志，仅保留汇总异常。 */
  private readonly quiet: boolean;
  /** 房间级聚合滑动窗口（所有发送方共享）。 */
  private readonly roomWindow: SlidingWindow;
  /** 广播帧独立限速（房间级）。 */
  private readonly broadcastWindow: SlidingWindow;
  /** peer_id → 滑动窗口（Hibernation 后重置）。 */
  private readonly windows = new Map<string, SlidingWindow>();
  /** 内存索引：peer_id → 唯一活跃 socket（Hibernation 唤醒后按 tags 重建）。 */
  private readonly sockets = new Map<string, WebSocket>();
  private readonly socketPeers = new Map<WebSocket, string>();
  private readonly peers = new Set<string>();
  private indexed = false;
  private roomHash = "";

  private forwarded = 0;
  private dropped = 0;
  private rateLimited = 0;
  private roomRateLimited = 0;
  private broadcastRateLimited = 0;
  private invalid = 0;
  private oversize = 0;
  private kicked = 0;
  private lastLogAt = 0;
  private lastDropLogAt = 0;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.limits = limitsFromEnv(env);
    this.maxPeers = maxPeersFromEnv(env);
    this.signalingOnly = signalingOnlyEnabled(env);
    this.quiet = this.signalingOnly;
    this.roomWindow = new SlidingWindow(roomLimitsFromEnv(env));
    this.broadcastWindow = new SlidingWindow(broadcastLimitsFromEnv(env));
  }

  async fetch(request: Request): Promise<Response> {
    if (!isWebSocketUpgrade(request)) {
      return new Response("upgrade required", { status: 426 });
    }
    const target = validatedTarget(request);
    if (!target) {
      return new Response("invalid room / peer_id", { status: 400 });
    }
    if (this.roomHash === "") {
      this.roomHash = target.hash;
    } else if (this.roomHash !== target.hash) {
      return new Response("room mismatch", { status: 400 });
    }
    this.ensureIndex();
    const peerId = target.peerId;

    // 同一 peer_id 重复连接：新连踢旧连（避免同一 NodeId 双链路导致帧乱序）。
    const existing = this.sockets.get(peerId);
    if (existing) {
      try {
        existing.close(4001, "replaced by newer connection");
      } catch {
        // 已关闭则忽略。
      }
      this.remove(existing, peerId);
      this.kicked += 1;
    }

    if (this.peers.size >= this.maxPeers) {
      this.log("room_full", peerId, 0);
      return new Response("room full", { status: 503 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server, [peerId]);
    this.sockets.set(peerId, server);
    this.socketPeers.set(server, peerId);
    this.peers.add(peerId);
    // 重连后重置该 peer 的限速窗口（旧窗口属于旧连接）。
    this.windows.set(peerId, new SlidingWindow(this.limits));

    this.log("join", peerId, 0);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Hibernation 唤醒后，内存索引为空；按 tags 重建一次。 */
  private ensureIndex(): void {
    if (this.indexed) return;
    this.indexed = true;
    for (const ws of this.state.getWebSockets()) {
      const tags = this.state.getTags(ws);
      const peer = tags.find((tag) => validatePeerId(tag));
      if (!peer || this.sockets.has(peer)) continue;
      this.sockets.set(peer, ws);
      this.socketPeers.set(ws, peer);
      this.peers.add(peer);
    }
  }

  /** 一条 WS 二进制消息 = 一个完整 MobiHop 帧（32B 头 + 载荷）。 */
  webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): void {
    this.ensureIndex();
    const sender = this.senderPeerId(ws);
    if (!sender) {
      this.invalid += 1;
      return;
    }
    const currentSocket = this.sockets.get(sender);
    if (currentSocket && currentSocket !== ws) {
      // 该 connection 已被新连接替换：旧连接迟到的消息不得再代表此 peer 发言。
      this.invalid += 1;
      return;
    }
    if (!currentSocket) {
      this.sockets.set(sender, ws);
      this.socketPeers.set(ws, sender);
      this.peers.add(sender);
    }
    if (typeof message === "string") {
      this.invalid += 1;
      this.log("drop_invalid", sender, message.length);
      return;
    }
    const bytes = normalizeBinary(message);
    if (bytes === null) {
      this.invalid += 1;
      return;
    }
    const byteLen = bytes.byteLength;
    const nowMs = Date.now();

    const window = this.windows.get(sender) ?? new SlidingWindow(this.limits);
    this.windows.set(sender, window);
    const rate = window.allow(nowMs, byteLen);
    if (!rate.allowed) {
      this.rateLimited += 1;
      this.log(`rate_limited_${rate.reason}`, sender, byteLen);
      return;
    }

    const parsed = parseFrame(bytes);
    if (!parsed.ok) {
      if (parsed.reason === "oversize") {
        this.oversize += 1;
      } else {
        this.invalid += 1;
      }
      this.log(`drop_${parsed.reason}`, sender, byteLen);
      return;
    }

    const decision = decideForward(parsed.frame, sender, this.peers, {
      signalingOnly: this.signalingOnly,
    });
    switch (decision.kind) {
      case "drop":
        this.dropped += 1;
        this.log(`drop_${decision.reason}`, sender, byteLen);
        return;
      case "unicast": {
        // 房间级聚合限速：在逐连接限速与转发决策之后才计入，恶意畸形帧不得挤占房间配额。
        const roomRate = this.roomWindow.allow(nowMs, byteLen);
        if (!roomRate.allowed) {
          this.roomRateLimited += 1;
          this.log(`rate_limited_room_${roomRate.reason}`, sender, byteLen);
          return;
        }
        const out = prepareForwardFrame(parsed.frame);
        if (this.deliver(decision.target, out)) {
          this.forwarded += 1;
          this.maybeLogStats(sender, byteLen);
        } else {
          this.dropped += 1;
          this.log("drop_target_gone", sender, byteLen);
        }
        return;
      }
      case "broadcast": {
        // 广播帧独立限速（房间级），防止单点广播风暴放大到全房间出站。
        const broadcastRate = this.broadcastWindow.allow(nowMs, byteLen);
        if (!broadcastRate.allowed) {
          this.broadcastRateLimited += 1;
          this.log(`rate_limited_broadcast_${broadcastRate.reason}`, sender, byteLen);
          return;
        }
        const roomRate = this.roomWindow.allow(nowMs, byteLen);
        if (!roomRate.allowed) {
          this.roomRateLimited += 1;
          this.log(`rate_limited_room_${roomRate.reason}`, sender, byteLen);
          return;
        }
        // 只改 32B 头（TTL / Relayed），载荷逐字节原样转发；除发送方外全部成员。
        const out = prepareForwardFrame(parsed.frame);
        let sent = 0;
        for (const [target, targetWs] of this.sockets) {
          if (target === sender) continue;
          if (this.deliverSocket(target, targetWs, out)) sent += 1;
        }
        this.forwarded += sent;
        if (sent === 0) this.dropped += 1;
        this.maybeLogStats(sender, byteLen);
        return;
      }
    }
  }

  webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): void {
    const peer = this.senderPeerId(ws);
    if (peer) {
      this.remove(ws, peer);
      this.log("close", peer, reason.length);
      try {
        ws.close(code === 4001 ? 4001 : 1000, code === 4001 ? "replaced" : "closed");
      } catch {
        // 已关闭。
      }
    }
  }

  webSocketError(ws: WebSocket, error: unknown): void {
    const peer = this.senderPeerId(ws);
    if (peer) this.remove(ws, peer);
    this.invalid += 1;
    this.log("error", peer ?? "unknown", 0);
    void error;
    try {
      ws.close(1011, "websocket error");
    } catch {
      // 已关闭。
    }
  }

  private senderPeerId(ws: WebSocket): string | null {
    const indexed = this.socketPeers.get(ws);
    if (indexed) return indexed;
    const tags = this.state.getTags(ws);
    const tag = tags.find((candidate) => validatePeerId(candidate));
    if (tag) this.socketPeers.set(ws, tag);
    return tag ?? null;
  }

  private remove(ws: WebSocket, peer: string): void {
    this.socketPeers.delete(ws);
    // 旧连接被新连接替换后，迟到的 close/error 事件不能把新连接从房间索引里删掉。
    if (this.sockets.get(peer) !== ws) return;
    this.sockets.delete(peer);
    this.peers.delete(peer);
    this.windows.delete(peer);
  }

  private deliver(target: string, frame: Uint8Array): boolean {
    const ws = this.sockets.get(target);
    return ws ? this.deliverSocket(target, ws, frame) : false;
  }

  private deliverSocket(target: string, ws: WebSocket, frame: Uint8Array): boolean {
    const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
    if (buffered > SLOW_PEER_BUFFERED_BYTES) {
      // 慢消费者：关闭而不是无限堆积内存（盲中继不承担可靠传输）。
      try {
        ws.close(1013, "slow peer");
      } catch {
        // 已关闭。
      }
      this.remove(ws, target);
      this.log("drop_slow_peer", target, 0);
      return false;
    }
    try {
      ws.send(frame);
      return true;
    } catch {
      this.remove(ws, target);
      return false;
    }
  }

  /** 日志只允许 room 前 4 字符 + peer_id + 包长（绝不打印载荷 / 完整 hash）。 */
  private log(event: string, peerId: string, byteLen: number): void {
    if (this.quiet) return;
    const now = Date.now();
    if (event.startsWith("drop_") || event.startsWith("rate_limited")) {
      if (now - this.lastDropLogAt < 1000) {
        return;
      }
      this.lastDropLogAt = now;
    }
    console.log(
      `[mh-edge] evt=${event} room=${roomLogPrefix(this.roomHash)} peer=${peerId} bytes=${byteLen}`,
    );
  }

  /** 每 500 个转发包输出一次计数（避免逐包日志造成费用与噪音）。 */
  private maybeLogStats(peerId: string, byteLen: number): void {
    const now = Date.now();
    if (this.quiet) {
      // 官方模式：关闭常规高频日志，仅保留汇总异常 / 熔断日志（30s 至多一条）。
      const anomalies =
        this.dropped +
        this.rateLimited +
        this.roomRateLimited +
        this.broadcastRateLimited +
        this.invalid +
        this.oversize;
      if (anomalies === 0 || now - this.lastLogAt < 30_000) return;
      this.lastLogAt = now;
      console.warn(
        `[mh-edge] summary room=${roomLogPrefix(this.roomHash)} forwarded=${this.forwarded} ` +
          `dropped=${this.dropped} rate_limited=${this.rateLimited} ` +
          `room_limited=${this.roomRateLimited} broadcast_limited=${this.broadcastRateLimited} ` +
          `invalid=${this.invalid} oversize=${this.oversize} kicked=${this.kicked}`,
      );
      return;
    }
    if (this.forwarded % 500 !== 0 || now - this.lastLogAt < 1000) {
      return;
    }
    this.lastLogAt = now;
    console.log(
      `[mh-edge] stats room=${roomLogPrefix(this.roomHash)} peer=${peerId} bytes=${byteLen} ` +
        `forwarded=${this.forwarded} dropped=${this.dropped} rate_limited=${this.rateLimited} ` +
        `invalid=${this.invalid} oversize=${this.oversize} kicked=${this.kicked}`,
    );
  }
}

function normalizeBinary(message: ArrayBuffer | ArrayBufferView): Uint8Array | null {
  if (message instanceof ArrayBuffer) {
    return new Uint8Array(message);
  }
  if (ArrayBuffer.isView(message)) {
    const view = message;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}

/** 供编译期确认：帧尺寸常量与 Rust 侧一致（1432 = 32 + 1400）。 */
export const WIRE_FRAME_LIMIT = MAX_WIRE_FRAME;
