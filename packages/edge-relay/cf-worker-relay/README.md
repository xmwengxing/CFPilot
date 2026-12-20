# MobiHop CF 边缘盲中继（N6）

零知识、房间隔离的 WebSocket 边缘中继：**Cloudflare Workers + Durable Objects**。
让没有公网 IP、没有 VPS 的节点经 WSS/443 直连同一个房间，完成发现与低速兜底。

> **安全边界（与 ADR-0010 一致）**：TLS 只是传输伪装层，**不是身份认证层**。
> 端到端身份仍由 MobiHop Noise IKpsk2 握手 + E2E AEAD 保证；本中继只看 32B 明文头，
> 绝不解密载荷、不持有任何网络密钥。

## 目录

```
edge/cf-worker-relay/
├─ wrangler.toml          # 用户自建模板：Worker / DO 导出 / D1 绑定 / 限速变量
├─ wrangler.official.toml # 官方盲中继专用：无 D1 / 无 Cron / 纯信令 / 严格限速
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
- 消息类型：与 Rust `MessageType::try_from` 一致接受 `0x01..0x0A`
  （含 `0x09 DeviceCredential` / `0x0A Revocation`）。
- 转发：单播按 `dst` 的 peer_id 找目标连接；广播发给房间内**除发送方外**全部连接；
  未知目标 / 自我单播 / TTL 耗尽 / 超长 / 畸形 / `0x08 UdpProbe` 一律丢弃并计数。
- **官方纯信令模式**（`OFFICIAL_RELAY_ONLY=1`）：仅放行
  `Handshake(0x01)` / `Gossip(0x02)` / `Ping(0x03)` / `HolePunch(0x05)` /
  `DeviceCredential(0x09)` / `Revocation(0x0A)`；`Data(0x04)` / `RelayMgmt(0x06)` /
  `AgentRpcStream(0x07)` / `UdpProbe(0x08)` 一律丢弃（官方默认节点只做纯信令，禁止中转传输；
  用户自建/自定义边缘房间保持原转发能力）。
- **用户自建纯信令模式**（`SIGNALING_ONLY=1`，可叠加在标准模板上）：与官方模式同样只放行
  信令白名单，但**保留** D1 云监测台与面板（`/`、`/auth/*`、`/heartbeat`、`/devices`、
   `/api/v1/*` 照常开放），并沿用官方收紧的限速 / 房间容量。插件「中继部署」的
   「纯信令模式」复选框与 CLI `--signaling-only` 注入的就是这个开关；与 `OFFICIAL_RELAY_ONLY`
   互不影响。
- **源地址强制**：DO 要求帧头 `src` == 发送连接自身的 peer_id，否则整帧丢弃。
  因此边缘房间只承载**本机直接发出**的帧；多跳转发帧会被节点侧主动拒绝。
- 限速：**每发送方**滑动窗口（默认 1000ms / **4 MiB** / **8000 pkt**，可用变量覆盖），
  语义与 P2.2 中继一致；被拒帧不计入已准入流量。
  另有**房间级聚合滑动窗口**（`ROOM_MAX_BYTES_PER_WINDOW` /
  `ROOM_MAX_PACKETS_PER_WINDOW`）与**广播帧独立限速**
  （`BROADCAST_MAX_PACKETS_PER_WINDOW`），在逐连接限速与转发决策之后才计入
  （畸形/未授权帧不得挤占房间配额）。
  取值依据与 Cloudflare 免费额度边界见下方「限速与 Cloudflare 免费额度」。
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
| `MAX_BYTES_PER_WINDOW` | `4194304` | 每发送方窗口字节上限（4 MiB/s） |
| `MAX_PACKETS_PER_WINDOW` | `8000` | 每发送方窗口包数上限 |
| `ROOM_MAX_BYTES_PER_WINDOW` | `8388608` | 房间级聚合字节上限（8 MiB/s） |
| `ROOM_MAX_PACKETS_PER_WINDOW` | `16000` | 房间级聚合包数上限 |
| `BROADCAST_MAX_PACKETS_PER_WINDOW` | `40` | 广播帧房间级窗口包数上限 |
| `MAX_PEERS_PER_ROOM` | `512` | 单房间连接上限（硬上限 4096） |

> ⚠️ **三处必须一致**：`src/index.ts` 的 `DEFAULT_LIMITS`、本目录的 `wrangler.toml`
> `[vars]`、以及部署器（CFPilot `packages/cli/src/edge/deploy.ts`）注入的默认值。
> 部署器是**上传时注入 plain_text 绑定**，只改前两处而不改部署器，会把线上限速
> 覆盖回旧值（2026-12-10 之前三处都是 1 MiB / 2000 pkt）。

部署后验证：

```bash
curl -fsS "https://<domain>/health"       # {"ok":true}
curl -i "https://<domain>/mesh/0123456789abcdef0123456789abcdef?peer_id=0011223344556677" \
  -H 'Upgrade: websocket' -H 'Connection: Upgrade' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
# 期望 HTTP/1.1 101 Switching Protocols
```

> workers.dev 域名与自定义域行为可能不同；生产请用自定义域，并在节点配置里只填该域名。

## 官方盲中继部署（独立账号）

官方默认盲中继使用 `wrangler.official.toml`，必须部署在**独立的 Cloudflare 账号**（不与用户自建模板、监测台或其它业务共用账号额度）：

```bash
cd edge/cf-worker-relay
npx wrangler deploy -c wrangler.official.toml
```

官方模式行为：

- `OFFICIAL_RELAY_ONLY=1`：仅开放 `GET /health` 与 `GET /mesh/<hash>` WS 升级；
  `/` 面板、`/auth/*`、`/heartbeat`、`/devices`、`/api/v1/*` 全部 404；
- `GET /official-edge-ips.json`：返回 KV `OFFICIAL_MANIFEST` 中的签名优选清单（KV 绑定见
  `wrangler.official.toml`；未绑定或未发布时 404，客户端回退其他镜像源 / 本地缓存）；
- **不绑定 D1**、不配置 Cron（`scheduled` 在官方模式直接返回），不收集设备/心跳信息；
- 纯信令转发：只放行控制面帧，`Data` / `AgentRpcStream` / `RelayMgmt` / `UdpProbe` 丢弃；
- 关闭高频常规 `console.log`，仅保留 30s 至多一条的汇总异常 `console.warn`；
- 官方默认参数（`wrangler.official.toml` 与 `src/index.ts` 的 `OFFICIAL_DEFAULT_*` 必须一致）：

| 变量 | 官方默认 | 说明 |
|---|---|---|
| `OFFICIAL_RELAY_ONLY` | `1` | 开启官方盲中继模式 |
| `MAX_BYTES_PER_WINDOW` | `524288` | 每连接 512 KiB/s |
| `MAX_PACKETS_PER_WINDOW` | `1000` | 每连接 1000 pkt/s |
| `ROOM_MAX_BYTES_PER_WINDOW` | `1048576` | 单房间聚合 1 MiB/s |
| `ROOM_MAX_PACKETS_PER_WINDOW` | `2000` | 单房间聚合 2000 pkt/s |
| `BROADCAST_MAX_PACKETS_PER_WINDOW` | `20` | 广播帧房间级限速 |
| `MAX_PEERS_PER_ROOM` | `64` | 单房间连接上限 |

### Cloudflare WAF Rate Limiting（接入防刷）

在官方域名前配置边缘 WAF Rate Limiting 规则（独立于 Worker 内限速，防连接握手刷量）：

1. 规则条件：`http.host eq "<official-edge-domain>"` 且 `http.request.uri.path matches "^/mesh/"`；
2. 计数特征：按 `ip.src` 计数，周期 60 秒，阈值建议 **60–120 次/分钟**；
3. 动作：`Block`（或 `Managed Challenge`），响应状态 429；可在 Cloudflare Dashboard
   → Security → WAF → Rate limiting rules 创建；
4. 如使用付费 WAF 规则集，可对 `GET /health` 不设限（供优选探测），对非 `/health`、`/mesh/*`
   路径直接 404 由 Worker 自身完成，无需额外规则。

> 可选预留：如需时间窗 HMAC 接入票据，可在 WAF / 网关层校验并注入可信头，
> 当前版本默认不要求票据（客户端尚未携带），只依赖 WAF + 连接/房间限速。

### 预算与额度告警

- Cloudflare Dashboard → Billing → **Notifications**：为 Workers / Durable Objects
  设置每日请求量、CPU 时长与费用阈值告警（建议 50% / 80% / 100% 三档）；
- 官方模式建议关闭 `workers.dev` 子域（`wrangler.official.toml` 已设 `workers_dev = false`），
  仅绑定自定义域；
- 定期检查 Workers & Pages 的请求/错误监控，关注 `rate_limited_*` 汇总日志与 DO 429/5xx。

## 限速与 Cloudflare 免费额度

限速上限不是「随便挑一个大数」，它同时受 **Cloudflare 免费额度**与
**单房间 DO 的吞吐天花板**约束。下面是 2026-12-10 核对官方文档后的结论。

### 免费额度（Workers Free，2026-12-10 核对官方文档）

| 资源 | 免费额度 | 官方文档 |
|---|---|---|
| Worker 请求 | 100,000 / 天，10 ms CPU / 次 | [Workers Limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits) |
| Worker 请求里的 WebSocket | **只算握手那 1 次 Upgrade；后续 WS 消息不计 Worker 请求** | [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/)（脚注 2） |
| DO 请求 | 100,000 / 天（含 HTTP、RPC、**WS 消息**、alarm） | [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing) |
| DO 的入站 WS 消息 | 计入 DO 请求，按 **20:1** 折算（100 条入站消息 ≈ 5 个请求） | [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing)（脚注 2） |
| DO 时长（Duration） | 13,000 GB-s / 天；**用 Hibernation API 时空闲即冻结，不计时长** | [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/#compute-billing) |
| DO 存储 | SQLite 后端，账号级 5 GB（本实现只存内存状态，实际占用≈0） | [DO Limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| 单条 WS 消息 | **32 MiB**（仅收方向） | [DO Limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| DO CPU | 每次请求 30 s（可配到 5 min） | [DO Limits](https://developers.cloudflare.com/durable-objects/platform/limits/) |
| 单个 DO 吞吐 | **软上限约 1000 请求/s**（单线程，房间内所有 peer 共享） | [DO Limits](https://developers.cloudflare.com/durable-objects/platform/limits/#frequently-asked-questions) |
| 出网带宽 / 吞吐 | Workers **不按带宽（egress）计费** | [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/) |

> 免费额度是**账号级共享**的：超限后官方明确写「further operations of that type
> will fail with an error」，即 DO 请求超限会直接让中继转发**失败**，而不是降速。

### 取值推导（为什么是 4 MiB/s + 8000 pkt/s）

1. **帧长上限 1432 B**（32 B 头 + 1400 B 载荷），故 4 MiB/s ≈ **2930 pkt/s**，
   已高于单个 DO 的 ~1000 请求/s 软上限 ⇒ 再往上加（8 MiB/s）**不会**提高单发送方
   的实际可达速率，只会让它更快抢光同房间其他 peer 的 DO 时间片。
2. **字节/包比保持 524 B/包**（旧值 1 MiB ÷ 2000 pkt 完全一致）⇒ 只放大额度，
   不改变限速语义形状；满帧时字节上限先触发，小帧时包数上限先触发。
3. **免费额度换算**：DO 免费 100,000 请求/天 ÷ 20:1 ≈ **200 万条入站消息/天**
   （账号级共享）。单发送方满速灌 4 MiB/s（≈2930 pkt/s）约 **11 分钟**就能烧掉
   一天的 DO 请求额度；8 MiB/s 则只需 ~6 分钟 ⇒ 这是选 4× 而不是 8× 的主要理由。
4. **CPU 侧无压力**：前门 Worker 只做 WS 升级与每 IP 120 次/分钟的连接限流
   （10 ms CPU/次，Free 额度内）；限速判定在 DO 内，实测限速器 O(1) 约 0.73 ms/帧。

### 风险与边界

- **超限帧被静默丢弃**（只计数 + 节流日志，不回压给发送方）——这是既有行为，
  上调限速只是把丢弃点推后，节点侧仍看不到明确错误码。
- **房间内无公平性**：限速是「每发送方」的，单个 peer 灌满 4 MiB/s 会挤占同房间
  其他 peer 的 DO 时间片（DO 单线程）。根治需加房间级聚合限速（当前未做）。
- **额度是账号级共享**：测试账号若与其它 Worker 共用，DO 请求额度会被一起消耗；
  超限时 DO 操作直接失败（不是降速），表现为中继「突然不通」。
- 房间隔离（PSK 派生 hash）与每 IP 连接限流仍然生效，扫描 / 重连风暴不因本次
  上调而放大。

### 线上实测（2026-12-10，测试实例 `mh-edge.wxsina.kdns.fr`）

两 peer 同房间，A 连灌 3000 个满帧（4.10 MiB），B 实收 **2928 帧 = 4,192,896 B
≈ 4.00 MiB**，与 4 MiB 窗口上限精确吻合（旧 1 MiB 上限时只能收到 ~732 帧）。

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
- 建连立即广播一次 descriptor；拓扑/描述符变化 1s 防抖后立即重发；
  稳定无变化时按 10s → 20s → 60s 阶梯退避（节点空闲消息量降为约 1/6），对端靠它互相发现；
- 仅本机直发帧可经边缘发送；已存在直连/中继链路的对端不会被边缘链路抢占；
- WebUI「网络管理 → 网络配置档案 → 编辑档案 → WSS 边缘房间」可改地址（官方默认或手动填写），
  保存后立即重连；状态显示已连接 / 房间内设备数 / 最近错误 / 重连次数。

## 本地验证

```bash
npm test                              # 协议 + Worker/DO 语义（零依赖）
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
