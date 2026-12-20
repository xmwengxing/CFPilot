// P4.2：Worker 路由与 Durable Object 转发语义的 Node 单测（用内存 fake 替代 workerd）。
//
// 不依赖 Cloudflare 运行时：Worker 用 plain object 模拟 Request；DO 用 FakeState /
// FakeWebSocket 模拟 Hibernation API（acceptWebSocket / getWebSockets / getTags）。
// 运行：node --test test/*.test.mjs

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".html")) {
      const source = `export default ${JSON.stringify(readFileSync(fileURLToPath(url), "utf8"))};`;
      return { format: "module", shortCircuit: true, source };
    }
    return nextLoad(url, context);
  },
});

const { default: worker, MeshRoom, resetRateLimits, runRetention } = await import("../src/index.ts");
import {
  BROADCAST_HEX,
  HEADER_LEN,
  MAGIC,
  VERSION,
} from "../src/proto.ts";

function writeHex(frame, offset, hex) {
  for (let i = 0; i < 8; i += 1) {
    frame[offset + i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
}

/** 构造一个 Data 帧（32B 头 + 载荷）。 */
function dataFrame({ src, dst, payload = new Uint8Array([0x53, 0x45, 0x43]), ttl = 8, msgType = 0x04 }) {
  const frame = new Uint8Array(HEADER_LEN + payload.length);
  frame[0] = MAGIC;
  frame[1] = VERSION;
  frame[2] = msgType;
  frame[3] = 0x01; // Encrypted
  frame[4] = ttl;
  frame[6] = 0;
  frame[7] = payload.length;
  writeHex(frame, 8, src);
  writeHex(frame, 16, dst);
  frame.set(payload, HEADER_LEN);
  return frame;
}

/** 模拟 DurableObjectState（Hibernation API 的最小内存版）。 */
class FakeState {
  constructor() {
    this.sockets = [];
    this.tags = new Map();
  }

  acceptWebSocket(ws, tags = []) {
    this.sockets.push(ws);
    this.tags.set(ws, tags);
  }

  getWebSockets(tag) {
    if (tag === undefined) {
      return [...this.sockets];
    }
    return this.sockets.filter((ws) => (this.tags.get(ws) ?? []).includes(tag));
  }

  getTags(ws) {
    return this.tags.get(ws) ?? [];
  }
}

class FakeWebSocket {
  constructor(tag) {
    this.tag = tag;
    this.sent = [];
    this.bufferedAmount = 0;
    this.closeInfo = null;
  }

  send(frame) {
    this.sent.push(frame);
  }

  close(code, reason) {
    this.closeInfo = { code, reason };
  }
}

function addPeer(state, tag) {
  const ws = new FakeWebSocket(tag);
  state.acceptWebSocket(ws, [tag]);
  return ws;
}

function makeRoom(state, env = {}) {
  return new MeshRoom(state, {
    WINDOW_MS: "1000",
    MAX_BYTES_PER_WINDOW: "4194304",
    MAX_PACKETS_PER_WINDOW: "8000",
    MAX_PEERS_PER_ROOM: "16",
    ...env,
  });
}

function makeOfficialRoom(state) {
  return new MeshRoom(state, { OFFICIAL_RELAY_ONLY: "1" });
}

function asArrayBuffer(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

test("Worker 路由：合法 upgrade → 按 network_hash 取同名 DO", async () => {
  const calls = [];
  const env = {
    MESH_ROOM: {
      idFromName: (name) => {
        calls.push(name);
        return `id:${name}`;
      },
      get: () => ({
        fetch: async () => new Response("upgraded", { status: 200 }),
      }),
    },
  };
  const hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const req = {
    method: "GET",
    url: `https://edge.example.com/mesh/${hash}?peer_id=0011223344556677`,
    headers: { get: (name) => (name.toLowerCase() === "upgrade" ? "websocket" : null) },
  };
  const resp = await worker.fetch(req, env);
  assert.equal(resp.status, 200);
  assert.deepEqual(calls, [hash], "必须按 network_hash 取 DO 实例（房间隔离）");
});

test("Worker 根路径返回监测台，默认 API 使用当前域名", async () => {
  const env = { MESH_ROOM: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("") }) } };
  const req = {
    method: "GET",
    url: "https://edge.example.com/",
    headers: { get: () => null },
  };

  const resp = await worker.fetch(req, env);
  const html = await resp.text();

  assert.equal(resp.status, 200);
  assert.match(resp.headers.get("Content-Type"), /text\/html/);
  assert.equal(resp.headers.get("Cache-Control"), "no-store");
  assert.match(html, /const DEFAULT_API = location\.origin/);
  const csp = resp.headers.get("Content-Security-Policy") || "";
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
  assert.ok(nonce, "CSP 必须带 script nonce");
  assert.equal(/script-src[^;]*unsafe-inline/.test(csp), false, "脚本不得允许 unsafe-inline");
  assert.ok(html.includes(`nonce="${nonce}"`), "HTML 脚本必须使用同一 nonce");
  assert.equal(html.includes("__CSP_NONCE__"), false, "CSP 占位符必须已替换");
});

test("Worker /auth/status 匿名请求返回未认证且不触发 401", async () => {
  const env = { DB: fakeDb(), EDGE_VERSION: "test-version" };
  const resp = await worker.fetch(fakeRequest("https://e/auth/status", { method: "GET" }), env);
  const body = await jsonBody(resp);
  assert.equal(resp.status, 200);
  assert.equal(body.authenticated, false);
  assert.equal(body.setupRequired, true);
  assert.equal(body.dashboard, true);
  assert.equal(body.version, "test-version");
});

test("Worker 路由：同 IP 新建 WSS 超过 120/min 返回 429 + Retry-After", async () => {
  resetRateLimits();
  const env = { MESH_ROOM: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("upgraded", { status: 200 }) }) } };
  const hash = "0123456789abcdef".repeat(4);
  const req = (ip) => ({
    method: "GET",
    url: `https://e/mesh/${hash}?peer_id=0011223344556677`,
    headers: { get: (name) => name.toLowerCase() === "upgrade" ? "websocket" : name.toLowerCase() === "cf-connecting-ip" ? ip : null },
  });
  try {
    for (let i = 0; i < 120; i += 1) {
      assert.equal((await worker.fetch(req("203.0.113.7"), env)).status, 200, `第 ${i + 1} 次应放行`);
    }
    const blocked = await worker.fetch(req("203.0.113.7"), env);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("Retry-After"), "60");
    assert.equal((await worker.fetch(req("203.0.113.8"), env)).status, 200, "其他 IP 不受影响");
  } finally {
    resetRateLimits();
  }
});

test("Worker 路由：非法 peer_id / 路径 / 非 upgrade 一律拒绝", async () => {
  const env = { MESH_ROOM: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("") }) } };
  const upgrade = (url, upgrade = "websocket") => ({
    method: "GET",
    url,
    headers: { get: (name) => (name.toLowerCase() === "upgrade" ? upgrade : null) },
  });

  assert.equal((await worker.fetch(upgrade("https://e/mesh/01234567?peer_id=xyz"), env)).status, 400);
  assert.equal((await worker.fetch(upgrade("https://e/mesh/ABC?peer_id=0011223344556677"), env)).status, 400);
  assert.equal((await worker.fetch(upgrade("https://e/mesh/01234567/extra?peer_id=0011223344556677"), env)).status, 400);
  assert.equal((await worker.fetch(upgrade("https://e/mesh/01234567?peer_id=0011223344556677", ""), env)).status, 426);
});

test("DO 单播：按 dst peer_id 精确转发，且只改 ttl/flags、载荷不变", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const c = addPeer(state, "cccccccccccccccc");
  const payload = new Uint8Array([0x53, 0x45, 0x43, 0x52, 0x45, 0x54]);
  const frame = dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", payload });

  room.webSocketMessage(a, asArrayBuffer(frame));

  assert.equal(b.sent.length, 1);
  assert.equal(c.sent.length, 0, "单播不得发给其它房间成员");
  const out = b.sent[0];
  assert.equal(out[3], 0x03, "Relayed 位");
  assert.equal(out[4], 7, "TTL 递减");
  assert.deepEqual(out.subarray(HEADER_LEN), payload, "载荷逐字节原样转发");
  // 发送方不得收到自己的帧。
  assert.equal(a.sent.length, 0);
});

test("DO 广播：房间内除发送方外全部转发", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const c = addPeer(state, "cccccccccccccccc");
  const frame = dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: BROADCAST_HEX });

  room.webSocketMessage(a, asArrayBuffer(frame));
  assert.equal(a.sent.length, 0, "广播绝不反射回发送方");
  assert.equal(b.sent.length, 1);
  assert.equal(c.sent.length, 1);
});

test("ISS-P1-08 ①：DO 层拒绝头部 Src 与发送连接身份不符的帧（防伪造源）", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const c = addPeer(state, "cccccccccccccccc");
  // a 冒充 b 的 NodeId 广播 → 全房间丢弃；合法帧仍能转发。
  room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "bbbbbbbbbbbbbbbb", dst: BROADCAST_HEX })));
  room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "bbbbbbbbbbbbbbbb", dst: "cccccccccccccccc" })));
  assert.equal(b.sent.length, 0);
  assert.equal(c.sent.length, 0);
  room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "cccccccccccccccc" })));
  assert.equal(c.sent.length, 1, "合法 src 应正常转发");
});

test("ISS-P1-08 ②：0x08 UdpProbe 帧在 DO 内一律丢弃（不经中继）", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const probe = dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" });
  probe[2] = 0x08; // UdpProbe
  room.webSocketMessage(a, asArrayBuffer(probe));
  assert.equal(b.sent.length, 0, "UdpProbe 不得经中继转发");
  // 合法类型不受影响。
  room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })));
  assert.equal(b.sent.length, 1);
});

// ---------- 监测台鉴权（fake D1）----------

/** 最小 D1 fake：只覆盖 index.ts 实际用到的 SQL 模式。 */
function fakeDb(options = {}) {
  const tables = {
    auth: new Map(),
    authAttempts: new Map(),
    devices: [],
    sessions: new Map(),
  };
  const winnerHash = options.winnerHash ?? "winner-hash";
  const db = {
    tables,
    prepare(sql) {
      const applyInsert = (args) => {
        if (sql.includes("INSERT INTO auth (")) {
          if (options.raceLoss) {
            // 模拟并发败方：INSERT 被 winner 抢先（DO NOTHING 生效）。
            tables.auth.set(1, { password_hash: winnerHash, salt: "salt" });
          } else if (!tables.auth.has(1)) {
            tables.auth.set(1, { password_hash: args[0], salt: args[1] });
          }
          return;
        }
        if (sql.includes("INSERT INTO sessions")) {
          tables.sessions.set(args[0], {
            token_hash: args[0],
            csrf_hash: args[1],
            created_at_ms: args[2],
            expires_at_ms: args[3],
          });
          return;
        }
        if (sql.includes("INSERT INTO devices")) {
          tables.devices.push(args);
          return;
        }
        if (sql.includes("INSERT INTO auth_attempts")) {
          const previous = tables.authAttempts.get(args[0]);
          tables.authAttempts.set(args[0], { count: (previous?.count ?? 0) + 1 });
          return;
        }
        if (sql.includes("DELETE FROM sessions")) {
          if (sql.includes("token_hash<>")) {
            for (const key of [...tables.sessions.keys()]) {
              if (key !== args[0]) tables.sessions.delete(key);
            }
          } else if (sql.includes("expires_at_ms <")) {
            for (const [key, row] of [...tables.sessions.entries()]) {
              if (row.expires_at_ms < args[0]) tables.sessions.delete(key);
            }
          } else if (args.length > 0) {
            tables.sessions.delete(args[0]);
          } else {
            tables.sessions.clear();
          }
        }
      };
      return {
        bind(...args) {
          return {
            run: async () => applyInsert(args),
            first: async () => {
              if (sql.includes("INSERT INTO auth_attempts")) applyInsert(args);
              return db.__query(sql, args);
            },
            all: async () => ({
              results: tables.devices.map((d) => ({
                node_id: d[0], alias: d[1], virtual_ipv4: d[2], version: d[3],
                last_ip: d[4], online: d[5], last_seen_ms: d[6],
              })),
            }),
          };
        },
        run: async () => applyInsert([]),
        first: async () => db.__query(sql, []),
        all: async () => ({ results: tables.devices.map((d) => ({
          node_id: d[0], alias: d[1], virtual_ipv4: d[2], version: d[3],
          last_ip: d[4], online: d[5], last_seen_ms: d[6],
        })) }),
      };
    },
    __query(sql, _args) {
      if (sql.includes("FROM auth WHERE id=1") && sql.includes("salt")) {
        const row = tables.auth.get(1);
        return row ? { password_hash: row.password_hash, salt: row.salt } : null;
      }
      if (sql.includes("FROM auth WHERE id=1")) {
        const row = tables.auth.get(1);
        return row ? { password_hash: row.password_hash } : null;
      }
      if (sql.includes("FROM sessions WHERE token_hash")) {
        const row = tables.sessions.get(_args[0]);
        return row ?? null;
      }
      if (sql.includes("RETURNING count")) {
        return { count: tables.authAttempts.get(_args[0])?.count ?? 1 };
      }
      return null;
    },
  };
  return db;
}

function fakeRequest(url, { method = "POST", headers = {}, body = null } = {}) {
  const lower = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    method,
    url,
    headers: { get: (name) => lower[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

const jsonBody = async (resp) => JSON.parse(await resp.text());

function setCookies(resp) {
  const headers = resp.headers;
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const raw = headers.get("set-cookie");
  return raw ? [raw] : [];
}

async function setupMonitor(env, password = "longpassword") {
  const resp = await worker.fetch(
    fakeRequest("https://e/auth/setup", {
      body: { password },
      headers: { "X-Setup-Token": env.MONITOR_SETUP_TOKEN ?? "setup-token-123" },
    }),
    env,
  );
  assert.equal(resp.status, 200);
}

function cookieHeaderFrom(resp) {
  return setCookies(resp)
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function cookieValue(resp, name) {
  const found = setCookies(resp).find((cookie) => cookie.startsWith(name + "="));
  return found ? decodeURIComponent(found.slice(name.length + 1).split(";")[0]) : "";
}

test("监测台：setup 必须带初始化令牌，未配置时明确 503", async () => {
  const noToken = { DB: fakeDb() };
  const missing = await worker.fetch(
    fakeRequest("https://e/auth/setup", { body: { password: "longpassword" } }),
    noToken,
  );
  assert.equal(missing.status, 503);
  assert.equal((await jsonBody(missing)).code, "setup_token_missing");

  const env = { DB: fakeDb(), MONITOR_SETUP_TOKEN: "setup-token-123" };
  const wrong = await worker.fetch(
    fakeRequest("https://e/auth/setup", {
      body: { password: "longpassword" },
      headers: { "X-Setup-Token": "wrong-token" },
    }),
    env,
  );
  assert.equal(wrong.status, 401);
  await setupMonitor(env);
  assert.equal(env.DB.tables.auth.size, 1);
});

test("监测台：HttpOnly 会话 + CSRF 双提交，D1 只存 token 哈希", async () => {
  const env = { DB: fakeDb(), MONITOR_SETUP_TOKEN: "setup-token-123" };
  await setupMonitor(env);
  const resp = await worker.fetch(
    fakeRequest("https://e/auth/login", {
      body: { password: "longpassword" },
      headers: { "CF-Connecting-IP": "203.0.113.10" },
    }),
    env,
  );
  assert.equal(resp.status, 200, JSON.stringify(await resp.clone().json()));
  const cookies = setCookies(resp);
  assert.equal(cookies.length, 2);
  const sessionCookie = cookies.find((cookie) => cookie.startsWith("__Host-mh_session="));
  assert.ok(sessionCookie, "必须设置 __Host 会话 cookie");
  assert.match(sessionCookie, /HttpOnly/i);
  assert.match(sessionCookie, /Secure/i);
  assert.match(sessionCookie, /SameSite=Strict/i);
  const token = cookieValue(resp, "__Host-mh_session");
  assert.equal(token.length, 64);
  assert.equal(env.DB.tables.sessions.has(token), false, "D1 不得存明文 token");
  assert.equal(env.DB.tables.sessions.has(await sha256HexForTest(token)), true);

  const cookie = cookieHeaderFrom(resp);
  const devices = await worker.fetch(
    fakeRequest("https://e/devices", { method: "GET", headers: { Cookie: cookie } }),
    env,
  );
  assert.equal(devices.status, 200);

  const blocked = await worker.fetch(
    fakeRequest("https://e/auth/change-password", {
      body: { oldPassword: "longpassword", newPassword: "longpassword2" },
      headers: { Cookie: cookie },
    }),
    env,
  );
  assert.equal(blocked.status, 403);
  assert.equal((await jsonBody(blocked)).code, "csrf");
});

test("监测台：Bearer 自动化令牌可读设备，且登录 429 不伪造 Set-Cookie", async () => {
  const env = { DB: fakeDb(), MONITOR_SETUP_TOKEN: "setup-token-123" };
  await setupMonitor(env);
  const issued = await worker.fetch(
    fakeRequest("https://e/auth/token", {
      body: { password: "longpassword" },
      headers: { "CF-Connecting-IP": "203.0.113.11" },
    }),
    env,
  );
  assert.equal(issued.status, 200);
  const token = (await jsonBody(issued)).token;
  assert.equal(setCookies(issued).length, 0, "Bearer 签发不得设置浏览器 cookie");

  const devices = await worker.fetch(
    fakeRequest("https://e/devices", {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    }),
    env,
  );
  assert.equal(devices.status, 200);

  let limited = null;
  for (let i = 0; i < 12; i += 1) {
    limited = await worker.fetch(
      fakeRequest("https://e/auth/login", {
        body: { password: "wrong-password" },
        headers: { "CF-Connecting-IP": "203.0.113.12" },
      }),
      env,
    );
    if (limited.status === 429) break;
  }
  assert.equal(limited.status, 429);
  assert.equal(setCookies(limited).length, 0, "429 只能带 Retry-After，不能带 Set-Cookie");
  assert.equal(limited.headers.get("retry-after"), "60");
});

test("监测台：根路径 CSP nonce 与安全头生效", async () => {
  const env = { MESH_ROOM: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("") }) } };
  const resp = await worker.fetch(fakeRequest("https://edge.example.com/", { method: "GET" }), env);
  assert.equal(resp.status, 200);
  const csp = resp.headers.get("content-security-policy") ?? "";
  assert.match(csp, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(resp.headers.get("x-frame-options"), "DENY");
  const html = await resp.text();
  assert.equal(html.includes("__CSP_NONCE__"), false, "nonce 占位符必须被替换");
  assert.match(html, new RegExp("nonce=\"" + csp.match(/nonce-([^']+)/)[1] + "\""));
});

async function sha256HexForTest(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}


test("ISS-P1-08 ③：auth setup 并发败方返回 409 而非伪 ok", async () => {
  // 正常首初始化：200。
  const env1 = { DB: fakeDb(), MONITOR_SETUP_TOKEN: "setup-token-123" };
  const ok = await worker.fetch(
    fakeRequest("https://e/auth/setup", {
      body: { password: "longpassword" },
      headers: { "X-Setup-Token": "setup-token-123" },
    }),
    env1,
  );
  assert.equal(ok.status, 200);
  assert.equal((await jsonBody(ok)).ok, true);

  // 并发败方：INSERT 被 winner 抢先 ⇒ 库里的哈希不是本次请求的哈希 ⇒ 409。
  const env2 = { DB: fakeDb({ raceLoss: true }), MONITOR_SETUP_TOKEN: "setup-token-123" };
  const conflict = await worker.fetch(
    fakeRequest("https://e/auth/setup", {
      body: { password: "anotherpassword" },
      headers: { "X-Setup-Token": "setup-token-123" },
    }),
    env2,
  );
  assert.equal(conflict.status, 409, "败方不得返回 200 ok");
  assert.equal((await jsonBody(conflict)).code, "conflict");
});

test("ISS-P1-08 ④：X-Monitor-Token 错误 → 401，正确 → 入库成功", async () => {
  const env = { DB: fakeDb(), MONITOR_TOKEN: "secret-token-123" };
  const bad = await worker.fetch(
    fakeRequest("https://e/heartbeat", {
      headers: { "X-Monitor-Token": "secret-token-124" },
      body: { node_id: "0123456789abcdef" },
    }),
    env,
  );
  assert.equal(bad.status, 401);
  assert.equal(env.DB.tables.devices.length, 0);

  const good = await worker.fetch(
    fakeRequest("https://e/heartbeat", {
      headers: { "X-Monitor-Token": "secret-token-123" },
      body: { node_id: "0123456789abcdef", alias: "dev", online: true },
    }),
    env,
  );
  assert.equal(good.status, 200);
  assert.equal(env.DB.tables.devices.length, 1);

  const missing = await worker.fetch(
    fakeRequest("https://e/heartbeat", { body: { node_id: "0123456789abcdef" } }),
    env,
  );
  assert.equal(missing.status, 401, "未带令牌也必须拒绝");
});

test("DO 丢弃未知目标 / 自我单播 / 畸形帧", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "dddddddddddddddd" })));
    assert.equal(b.sent.length, 0);
    room.webSocketMessage(a, asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "aaaaaaaaaaaaaaaa" })));
    assert.equal(b.sent.length, 0);
    // 坏 magic。
    const bad = dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" });
    bad[0] = 0x00;
    room.webSocketMessage(a, asArrayBuffer(bad));
    assert.equal(b.sent.length, 0);
    // 文本消息（协议只接受二进制）。
    room.webSocketMessage(a, "hello");
    assert.equal(b.sent.length, 0);
  } finally {
    console.log = orig;
  }
  // 日志只含元数据，不得出现载荷内容（这里 payload 含 SECRET）。
  for (const line of logs) {
    assert.equal(line.includes("SECRET"), false, `日志泄露载荷: ${line}`);
    assert.equal(line.includes("53 45 43"), false);
  }
});

test("DO 慢消费者：bufferedAmount 超阈值时关闭 1013，不继续堆积", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  b.bufferedAmount = 600 * 1024;

  room.webSocketMessage(a, asArrayBuffer(dataFrame({
    src: "aaaaaaaaaaaaaaaa",
    dst: "bbbbbbbbbbbbbbbb",
  })));

  assert.equal(b.sent.length, 0);
  assert.deepEqual(b.closeInfo, { code: 1013, reason: "slow peer" });
  assert.equal(room.dropped, 1);

  // 关闭后从索引移除，后续单播直接 target_gone，不会重复计数为成功。
  room.webSocketMessage(a, asArrayBuffer(dataFrame({
    src: "aaaaaaaaaaaaaaaa",
    dst: "bbbbbbbbbbbbbbbb",
  })));
  assert.equal(room.forwarded, 0);
});

test("DO 限速：每连接包数上限触发后丢弃并计数（不再转发）", () => {
  const state = new FakeState();
  const room = makeRoom(state, { MAX_PACKETS_PER_WINDOW: "2" });
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const logs = [];
  const orig = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    for (let i = 0; i < 3; i += 1) {
      const frame = dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" });
      frame[24 + 7] = i; // 变换 counter，避免去重（本实现无去重，仅示意）
      room.webSocketMessage(a, asArrayBuffer(frame));
    }
  } finally {
    console.log = orig;
  }
  assert.equal(b.sent.length, 2, "第 3 帧必须被限速丢弃");
  assert.ok(logs.some((line) => line.includes("rate_limited")), "限速必须计数并有节流日志");
});

test("DO 重复 peer 替换后，旧连接迟到的 close 不得删除新连接", async () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const old = addPeer(state, "aaaaaaaaaaaaaaaa");
  addPeer(state, "bbbbbbbbbbbbbbbb");
  globalThis.WebSocketPair = class {
    constructor() {
      this[0] = new FakeWebSocket("client");
      this[1] = new FakeWebSocket("server");
    }
  };
  const req = {
    method: "GET",
    url: "https://edge.example.com/mesh/01234567?peer_id=aaaaaaaaaaaaaaaa",
    headers: { get: (name) => (name.toLowerCase() === "upgrade" ? "websocket" : null) },
  };
  const NativeResponse = globalThis.Response;
  globalThis.Response = class extends NativeResponse {
    constructor(body, init) {
      super(body, init && init.status === 101 ? { ...init, status: 200 } : init);
    }
  };
  let resp;
  try {
    resp = await room.fetch(req);
  } finally {
    globalThis.Response = NativeResponse;
  }
  assert.equal(resp.status, 200);
  const fresh = state.getWebSockets("aaaaaaaaaaaaaaaa").find((ws) => ws !== old);
  assert.ok(fresh, "新连接必须已注册");
  room.webSocketClose(old, 1000, "late close", true);
  assert.ok(room.peers.has("aaaaaaaaaaaaaaaa"), "旧 close 不得移除新 peer");
  assert.equal(room.sockets.get("aaaaaaaaaaaaaaaa"), fresh);

  // 旧连接迟到的业务帧也不得再代表该 peer 转发（否则被替换的旧连接还能继续发言）。
  const bWs = state.getWebSockets("bbbbbbbbbbbbbbbb")[0];
  const before = bWs.sent.length;
  room.webSocketMessage(
    old,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", payload: new Uint8Array([1, 2, 3]) })),
  );
  assert.equal(bWs.sent.length, before, "旧连接的迟到消息不得被转发给房间成员");
});

test("DO 单房间连接上限由 env 控制（fetch 路径）", async () => {
  // 用 fake Request + fake WebSocketPair 验证容量拒绝（不依赖 workerd）。
  const state = new FakeState();
  const room = makeRoom(state, { MAX_PEERS_PER_ROOM: "1" });
  addPeer(state, "aaaaaaaaaaaaaaaa");
  globalThis.WebSocketPair = class {
    constructor() {
      this[0] = new FakeWebSocket("client");
      this[1] = new FakeWebSocket("server");
    }
  };
  const req = {
    method: "GET",
    url: "https://edge.example.com/mesh/01234567?peer_id=bbbbbbbbbbbbbbbb",
    headers: { get: (name) => (name.toLowerCase() === "upgrade" ? "websocket" : null) },
  };
  const resp = await room.fetch(req);
  assert.equal(resp.status, 503, "超过单房间连接上限必须拒绝");
});

// ---------- 保留策略（Cron） ----------

/** 记录 DELETE 语句的假 D1：按 SQL 前缀匹配并返回删除行数。 */
function makeFakeDb(deleteCounts) {
  const executed = [];
  const db = {
    prepare(sql) {
      const stmt = {
        bind: () => stmt,
        first: async () => null,
        all: async () => ({ results: [], success: true, meta: {} }),
        run: async () => {
          executed.push(sql);
          for (const [prefix, changes] of Object.entries(deleteCounts)) {
            if (sql.startsWith(prefix)) {
              return { success: true, results: [], meta: { changes } };
            }
          }
          return { success: true, results: [], meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };
  return { db, executed };
}

test("保留策略：过期会话 / 历史样本 / 离线设备 / 登录计数都被清理", async () => {
  const { db, executed } = makeFakeDb({
    "DELETE FROM sessions": 3,
    "DELETE FROM device_samples": 17,
    "DELETE FROM devices": 2,
    "DELETE FROM auth_attempts": 5,
  });
  const deleted = await runRetention({ DB: db }, 1_800_000_000_000);
  assert.equal(deleted.sessions, 3);
  assert.equal(deleted.samples, 17);
  assert.equal(deleted.devices, 2);
  assert.equal(deleted.authAttempts, 5);
  assert.equal(executed.length, 4, "四条保留语句都执行了");
});

test("保留策略：过期会话只留 1 天冗余（清理阈值 = now - 1 天）", async () => {
  const now = 1_800_000_000_000;
  let boundCutoff = null;
  const db = {
    prepare(sql) {
      const stmt = {
        bind: (value) => {
          if (sql.startsWith("DELETE FROM sessions")) boundCutoff = value;
          return stmt;
        },
        first: async () => null,
        all: async () => ({ results: [], success: true, meta: {} }),
        run: async () => ({ success: true, results: [], meta: { changes: 0 } }),
      };
      return stmt;
    },
  };
  await runRetention({ DB: db }, now);
  assert.equal(boundCutoff, now - 24 * 60 * 60 * 1000, "过期 1 天以上才删除，不是过期后 8 天");
});

test("保留策略：旧表缺失时不抛错，逐条降级", async () => {
  // 所有 DELETE 都失败（模拟未迁移的旧库），仍然要返回计数而不是抛异常。
  const db = {
    prepare() {
      const stmt = {
        bind: () => stmt,
        first: async () => null,
        all: async () => ({ results: [], success: true, meta: {} }),
        run: async () => {
          throw new Error("no such table");
        },
      };
      return stmt;
    },
  };
  const deleted = await runRetention({ DB: db }, Date.now());
  assert.deepEqual(deleted, { sessions: 0, samples: 0, devices: 0, authAttempts: 0 });
});

// ---------- 官方盲中继安全硬化 ----------

test("官方盲中继：仅开放 /health 与 /mesh/*，监测路由全 404 且不依赖 D1", async () => {
  const calls = [];
  const env = {
    OFFICIAL_RELAY_ONLY: "1",
    MESH_ROOM: {
      idFromName: (name) => {
        calls.push(name);
        return `id:${name}`;
      },
      get: () => ({ fetch: async () => new Response("upgraded", { status: 200 }) }),
    },
  };
  const hash = "0123456789abcdef0123456789abcdef";

  const health = await worker.fetch(fakeRequest("https://e/health", { method: "GET" }), env);
  assert.equal(health.status, 200);
  const body = await jsonBody(health);
  assert.equal(body.ok, true);
  assert.equal(body.service, "mobihop-edge-relay");
  assert.equal(body.mode, "official");
  assert.equal(body.features.dashboard, false);
  assert.equal(body.features.signalingOnly, true);
  assert.equal(body.limits.maxPeers, 64);
  assert.equal(body.limits.maxBytes, 524288);
  assert.equal(body.limits.maxPackets, 1000);
  assert.equal(body.limits.roomMaxBytes, 1048576);
  assert.equal(body.limits.roomMaxPackets, 2000);
  assert.equal(body.limits.broadcastMaxPackets, 20);

  for (const [path, method] of [
    ["/", "GET"],
    ["/auth/status", "GET"],
    ["/auth/login", "POST"],
    ["/heartbeat", "POST"],
    ["/devices", "GET"],
    ["/api/v1/overview", "GET"],
    ["/api/v1/devices", "GET"],
    ["/api/v1/devices/0123456789abcdef", "GET"],
  ]) {
    const resp = await worker.fetch(fakeRequest(`https://e${path}`, { method }), env);
    assert.equal(resp.status, 404, `${method} ${path} 在官方模式必须 404`);
  }
  // 非 upgrade 的 /mesh 请求在官方模式也返回 404。
  const plainMesh = await worker.fetch(
    fakeRequest(`https://e/mesh/${hash}?peer_id=0011223344556677`, { method: "GET" }),
    env,
  );
  assert.equal(plainMesh.status, 404);

  // 合法 WS 升级仍按 network_hash 路由到 DO，且无需 D1。
  const upgrade = await worker.fetch(
    {
      method: "GET",
      url: `https://e/mesh/${hash}?peer_id=0011223344556677`,
      headers: { get: (name) => (name.toLowerCase() === "upgrade" ? "websocket" : null) },
    },
    env,
  );
  assert.equal(upgrade.status, 200);
  assert.deepEqual(calls, [hash]);

  // scheduled 在官方模式直接返回，不碰 DB。
  const waited = [];
  await worker.scheduled(
    { cron: "17 3 * * *", scheduledTime: Date.now(), noRetry: () => {} },
    env,
    { waitUntil: (p) => waited.push(p) },
  );
  assert.equal(waited.length, 0, "官方模式不得执行保留策略或访问 D1");
});

test("官方盲中继 DO：纯信令白名单，丢弃 Data/AgentRpcStream/RelayMgmt 但保留信令", () => {
  const state = new FakeState();
  const room = makeOfficialRoom(state);
  assert.equal(room.signalingOnly, true);
  assert.equal(room.maxPeers, 64);
  assert.equal(room.limits.maxBytes, 524288);
  assert.equal(room.limits.maxPackets, 1000);
  assert.equal(room.broadcastWindow.limits.maxPackets, 20);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");

  // 非信令：Data(0x04) / RelayMgmt(0x06) / AgentRpcStream(0x07) 全部丢弃。
  for (const msgType of [0x04, 0x06, 0x07]) {
    room.webSocketMessage(
      a,
      asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", msgType })),
    );
  }
  assert.equal(b.sent.length, 0, "官方模式不得转发业务数据/管理帧");
  assert.equal(room.dropped, 3);

  // 信令白名单：Handshake/Gossip/Ping/HolePunch/DeviceCredential/Revocation 正常转发。
  for (const msgType of [0x01, 0x02, 0x03, 0x05, 0x09, 0x0a]) {
    room.webSocketMessage(
      a,
      asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", msgType })),
    );
  }
  assert.equal(b.sent.length, 6, "信令白名单必须全部放行");
  assert.equal(room.dropped, 3);
});

test("用户自建模板（无 OFFICIAL_RELAY_ONLY）仍然允许 Data 转发", () => {
  const state = new FakeState();
  const room = makeRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })),
  );
  assert.equal(b.sent.length, 1);
});

test("纯信令 WSS + 云监测台（SIGNALING_ONLY=1）：DO 只转信令、监测路由仍开放", async () => {
  // /health 必须同时报告官方纯信令与常规监测台能力：模式是「纯信令 + 监测台」。
  const env = {
    SIGNALING_ONLY: "1",
    MESH_ROOM: { idFromName: (name) => `id:${name}`, get: () => ({ fetch: async () => new Response("ok") }) },
  };
  const health = await worker.fetch(fakeRequest("https://e/health", { method: "GET" }), env);
  assert.equal(health.status, 200);
  const body = await jsonBody(health);
  assert.equal(body.ok, true);
  assert.equal(body.mode, undefined, "纯信令 + 监测台不是官方无监测模式");
  assert.equal(body.features.dashboard, true, "监测台仍开放");
  assert.equal(body.features.signalingOnly, true, "纯信令标志必须为真");
  assert.equal(body.features.deviceSamples, true);
  assert.equal(body.limits.maxPeers, 64, "纯信令使用更小的默认容量");
  assert.equal(body.limits.maxBytes, 524288);

  // 监测路由仍可访问（不因纯信令被裁掉）；非 /mesh 请求也不会 404。
  const root = await worker.fetch(fakeRequest("https://e/", { method: "GET" }), env);
  assert.equal(root.status, 200, "面板根路径仍开放");

  // DO：Data / RelayMgmt / AgentRpcStream 丢弃，信令白名单放行。
  const state = new FakeState();
  const room = new MeshRoom(state, { SIGNALING_ONLY: "1" });
  assert.equal(room.signalingOnly, true);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  for (const msgType of [0x04, 0x06, 0x07]) {
    room.webSocketMessage(
      a,
      asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", msgType })),
    );
  }
  assert.equal(b.sent.length, 0, "纯信令模式不得转发业务数据/管理帧");
  assert.equal(room.dropped, 3);
  for (const msgType of [0x01, 0x02, 0x03, 0x05, 0x09, 0x0a]) {
    room.webSocketMessage(
      a,
      asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", msgType })),
    );
  }
  assert.equal(b.sent.length, 6, "信令白名单必须全部放行");
});

test("官方优选清单端点：KV 有内容时返回签名清单，未绑定 / 未发布返回 404", async () => {
  const manifest = JSON.stringify({ schemaVersion: 1, seq: 1, entries: [] });
  const kv = {
    get: async (key) => (key === "official-edge-ips.json" ? manifest : null),
  };
  const env = { OFFICIAL_MANIFEST: kv };
  const resp = await worker.fetch(
    fakeRequest("https://e/official-edge-ips.json", { method: "GET" }),
    env,
  );
  assert.equal(resp.status, 200);
  assert.equal(await resp.text(), manifest);
  assert.equal(resp.headers.get("Cache-Control"), "public, max-age=300");

  // 未绑定 KV：404（客户端回退其他镜像 / 缓存）。
  const missing = await worker.fetch(
    fakeRequest("https://e/official-edge-ips.json", { method: "GET" }),
    {},
  );
  assert.equal(missing.status, 404);

  // 已绑定但未发布：404。
  const empty = await worker.fetch(
    fakeRequest("https://e/official-edge-ips.json", { method: "GET" }),
    { OFFICIAL_MANIFEST: { get: async () => null } },
  );
  assert.equal(empty.status, 404);
});

test("DO 房间级聚合限速：跨发送方共享字节 / 包数窗口", () => {
  const state = new FakeState();
  const room = makeRoom(state, {
    MAX_BYTES_PER_WINDOW: "1000000",
    MAX_PACKETS_PER_WINDOW: "1000",
    ROOM_MAX_PACKETS_PER_WINDOW: "2",
  });
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const c = addPeer(state, "cccccccccccccccc");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");

  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })),
  );
  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })),
  );
  // 房间已用满 2 包：其他发送方也被拒。
  room.webSocketMessage(
    c,
    asArrayBuffer(dataFrame({ src: "cccccccccccccccc", dst: "bbbbbbbbbbbbbbbb" })),
  );
  assert.equal(b.sent.length, 2, "第三帧必须被房间聚合限速拒绝");
  assert.equal(room.roomRateLimited, 1);

  // 字节维：窗口上限 100B，92B 帧只允许 1 帧。
  const state2 = new FakeState();
  const byteRoom = makeRoom(state2, {
    MAX_BYTES_PER_WINDOW: "1000000",
    MAX_PACKETS_PER_WINDOW: "1000",
    ROOM_MAX_BYTES_PER_WINDOW: "100",
    ROOM_MAX_PACKETS_PER_WINDOW: "1000",
  });
  const p = addPeer(state2, "aaaaaaaaaaaaaaaa");
  const q = addPeer(state2, "bbbbbbbbbbbbbbbb");
  const payload = new Uint8Array(60);
  byteRoom.webSocketMessage(
    p,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", payload })),
  );
  byteRoom.webSocketMessage(
    p,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", payload })),
  );
  assert.equal(q.sent.length, 1, "第二帧超过房间字节窗口必须被拒");
  assert.equal(byteRoom.roomRateLimited, 1);
});

test("DO 广播独立限速：超过 BROADCAST_MAX_PACKETS_PER_WINDOW 丢弃广播但保留单播", () => {
  const state = new FakeState();
  const room = makeRoom(state, {
    BROADCAST_MAX_PACKETS_PER_WINDOW: "1",
  });
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const c = addPeer(state, "cccccccccccccccc");

  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: BROADCAST_HEX })),
  );
  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: BROADCAST_HEX })),
  );
  assert.equal(b.sent.length, 1, "第二条广播必须被限速丢弃");
  assert.equal(c.sent.length, 1);
  assert.equal(room.broadcastRateLimited, 1);

  // 单播不受广播窗口影响。
  room.webSocketMessage(
    a,
    asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })),
  );
  assert.equal(b.sent.length, 2, "单播仍应放行");
});

test("官方盲中继 DO：关闭高频常规日志（仅允许汇总异常 warn）", () => {
  const state = new FakeState();
  const room = makeOfficialRoom(state);
  const a = addPeer(state, "aaaaaaaaaaaaaaaa");
  const b = addPeer(state, "bbbbbbbbbbbbbbbb");
  const logs = [];
  const warns = [];
  const origLog = console.log;
  const origWarn = console.warn;
  console.log = (...args) => logs.push(args.join(" "));
  console.warn = (...args) => warns.push(args.join(" "));
  try {
    for (let i = 0; i < 5; i += 1) {
      room.webSocketMessage(
        a,
        asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb" })),
      );
    }
    room.webSocketMessage(
      a,
      asArrayBuffer(dataFrame({ src: "aaaaaaaaaaaaaaaa", dst: "bbbbbbbbbbbbbbbb", msgType: 0x02 })),
    );
    room.webSocketClose(a, 1000, "bye", true);
  } finally {
    console.log = origLog;
    console.warn = origWarn;
  }
  assert.equal(logs.length, 0, `官方模式不得输出常规 console.log: ${logs.join(" | ")}`);
  assert.equal(b.sent.length, 1, "信令仍正常转发，业务 Data 被丢弃");
  assert.ok(warns.length <= 1, "汇总异常日志必须节流");
});

test("保留策略：Worker scheduled 入口会触发清理并写日志", async () => {
  const { db, executed } = makeFakeDb({ "DELETE FROM sessions": 1 });
  const waited = [];
  const ctx = { waitUntil: (p) => waited.push(p) };
  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await worker.scheduled(
      { cron: "17 3 * * *", scheduledTime: Date.now(), noRetry: () => {} },
      { DB: db },
      ctx,
    );
    assert.equal(waited.length, 1, "清理必须在 waitUntil 里执行");
    // 必须等后台任务真正结束，否则日志还没打出来就恢复了 console.log。
    await Promise.all(waited);
  } finally {
    console.log = originalLog;
  }
  assert.ok(executed.some((sql) => sql.startsWith("DELETE FROM sessions")), "确实执行了清理");
  assert.ok(logs.some((line) => line.includes("[mh-edge] retention")), "记录了保留策略日志");
});
