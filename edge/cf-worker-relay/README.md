# MobiHop CF 边缘盲中继（N6）

零知识、房间隔离的 WebSocket 边缘中继：**Cloudflare Workers + Durable Objects**。
让没有公网 IP、没有 VPS 的节点经 WSS/443 直连同一个房间，完成发现与低速兜底。

> **安全边界（与 ADR-0010 一致）**：TLS 只是传输伪装层，**不是身份认证层**。
> 端到端身份仍由 MobiHop Noise IKpsk2 握手 + E2E AEAD 保证；本中继只看 32B 明文头，
> 绝不解密载荷、不持有任何网络密钥。

## 目录

```
edge/cf-worker-relay/
├─ wrangler.toml          # Worker / DO 导出 / D1 绑定 / 限速变量
├─ migrations/            # D1：监测台账号与设备表（0001 / 0002）
├─ src/
│  ├─ index.ts            # Worker 路由 + MeshRoom Durable Object（Hibernation API）
│  ├─ proto.ts            # 纯函数：帧头解析 / 转发决策 / TTL 改写 / 滑动窗口
│  └─ cf.d.ts             # 离线可用的最小 CF 类型声明
├─ test/proto.test.mjs    # node --test：协议纯函数覆盖（零依赖）
└─ test/do.test.mjs       # node --test：Worker 路由 / DO 转发语义（内存 fake）
```

## 协议

- 路由：`wss://<domain>/mesh/<room_hash>?peer_id=<16 hex>`
  - `room_hash`：8–64 位小写 hex，推荐 **32 hex**＝
    `BLAKE3_keyed(derived_psk, "mobihop/edge-room/v1")[0..16]`（节点自动派生，
    不随网络名 / PSK 明文出现在 URL；同名 = 同一个 DO 实例 = 一个房间）；
  - `peer_id`：16 位小写 hex（MobiHop NodeId）；
  - 只支持 `wss://`；CF 自动签发证书，节点默认用 **操作系统根证书**校验。
- 帧：一个 WS 二进制消息 = 一个完整 MobiHop 帧（32B 头 + 载荷，≤ 1432 字节）。
  `magic=0x4D`；接受 v2（`0x02`）与过渡期 v1（`0x01`），新实现写 v2；
  `dst@16..24`（全 `0xFF` = 广播）。
- 转发：单播按 `dst` 的 peer_id 找目标连接；广播发给房间内**除发送方外**全部连接；
  未知目标 / 自我单播 / TTL 耗尽 / 超长 / 畸形 / `0x08 UdpProbe` 一律丢弃并计数。
- **源地址强制**：DO 要求帧头 `src` == 发送连接自身的 peer_id，否则整帧丢弃。
  因此边缘房间只承载**本机直接发出**的帧；多跳转发帧会被节点侧主动拒绝。
- 限速：**每连接**滑动窗口（默认 1000ms / 1 MiB / 2000 pkt，可用变量覆盖），
  语义与 P2.2 中继一致；被拒帧不计入已准入流量。
- 零知识：日志只有 `room` **前 4 字符** + `peer_id` + 包长；绝不打印载荷；
  DO 不落盘任何载荷（仅内存限速窗口 / 计数，Hibernation 唤醒后重置）。
- 同一 `peer_id` 重连：新连接踢掉旧连接（close code 4001），避免同一 NodeId 双链路。

## 部署

```bash
cd edge/cf-worker-relay
npm install
npx wrangler login
npx wrangler d1 migrations apply mobihop-edge-relay-monitor --remote
npx wrangler deploy
```

自定义域名（推荐，WSS 直连 443、不需要端口）：

```toml
# wrangler.toml
routes = [{ pattern = "edge.example.com", custom_domain = true }]
```

限速 / 容量变量（dashboard 或 `wrangler deploy --var`）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WINDOW_MS` | `1000` | 滑动窗口长度 |
| `MAX_BYTES_PER_WINDOW` | `1048576` | 每连接窗口字节上限 |
| `MAX_PACKETS_PER_WINDOW` | `2000` | 每连接窗口包数上限 |
| `MAX_PEERS_PER_ROOM` | `512` | 单房间连接上限（硬上限 4096） |

部署后验证：

```bash
curl -fsS "https://<domain>/health"       # {"ok":true}
curl -i "https://<domain>/mesh/0123456789abcdef0123456789abcdef?peer_id=0011223344556677" \
  -H 'Upgrade: websocket' -H 'Connection: Upgrade' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
# 期望 HTTP/1.1 101 Switching Protocols
```

> workers.dev 域名与自定义域行为可能不同；生产请用自定义域，并在节点配置里只填该域名。

## 客户端配置（Rust 节点）

只需要域名（可带端口），房间与 peer_id 由节点自动派生：

```toml
[edge]
url = "edge.example.com"          # 也可写 https:// 或 wss://；不要带 /mesh/ 或查询串
connect_ip = "198.51.100.7"       # 可选：CF 优选 IP；TLS SNI / Host 仍用域名
# insecure_skip_verify = true     # 仅自签/实验室；生产必须省略（系统根证书校验）
```

节点行为：

- 同一条 WSS 复用给房间内所有对端，按帧头 `src` 拆成虚拟 PeerLink、按 `dst` 发帧；
- 立即广播一次 descriptor，随后每 10s 一次；对端靠它互相发现；
- 仅本机直发帧可经边缘发送；已存在直连/中继链路的对端不会被边缘链路抢占；
- WebUI「网络管理 → 高级连接设置 → Cloudflare 边缘房间（专业）」可改地址，
  保存后立即重连；状态显示已连接 / 房间内设备数 / 最近错误 / 重连次数。

## 本地验证

```bash
npm test                              # 协议 + Worker/DO 语义（24 项，零依赖）
npx tsc --noEmit -p tsconfig.json     # 类型检查
```

真实 CF 双节点验收（需要已部署域名）：

```bash
MH_EDGE_TEST_URL=edge.example.com \
  cargo test -p mobihop-node --test edge_room_cf -- --ignored --nocapture
```

## 运维要点

- 升级：`npx wrangler deploy`；DO 类用 `[exports.MeshRoom]` 声明，不再使用旧 `[[migrations]]`。
- 观测：`npx wrangler tail` 看 `[mh-edge]` 日志（只有 room 前 4 字符 / peer / 包长）。
- 容量：单房间受 `MAX_PEERS_PER_ROOM` 限制；跨房间天然分片（每 room 一个 DO 实例）。
- 滥用：每连接限速 + PSK 派生房间名；若遭扫描，轮换 PSK 即换房。
