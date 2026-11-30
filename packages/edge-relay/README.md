# edge-relay —— 盲中继 / 云监测台 受校验副本

本目录是 CFPilot 侧的**受校验参照副本**，供 `scripts/check-edge-relay.mjs` 与
`FILELIST.json` 做漂移检测。**内容上游是 MobiHop**，见
`E:\Projects\MobiHop\docs\reports\CROSS_PROJECT_SYNC.md §1`。

## 权威关系（2026-11-18 起）

```
MobiHop/edge/cf-worker-relay/     ← 上游源（协议与监测台演进的唯一发生地）
      │  scripts/sync-edge-relay.mjs（只做「上游 → 下游」单向分发）
      ├──> packages/edge-relay/   发布/受校验副本（必须与上游逐字节一致）
      └──> CFPilot/edge/          历史兼容副本（禁止手改）
```

- **协议演进只发生在 MobiHop**（ADR-0016 v2 就是这么来的）；CFPilot 拉取后刷新
  `FILELIST.json`，**禁止反向推送**改动给 MobiHop。
- CF 平台部署脚本的维护仍可由 CFPilot 发起，但涉及 `cf-worker-relay/` 协议字节的
  改动必须先落到 MobiHop 上游，再由本目录拉取。
- 品牌保留 MobiHop（用户决策），协议魔数 / Noise 模式 / 日志前缀均为协议身份，不改。

## 文件清单与漂移校验

`FILELIST.json` 记录 17 个源文件的 SHA256。`scripts/check-edge-relay.mjs` 已挂进
`npm run verify`，校验下游两处（packages/edge-relay、CFPilot/edge）并与
MobiHop/edge（存在时）逐字节比对。

```bash
node scripts/check-edge-relay.mjs             # 校验（verify 自动跑）
node scripts/check-edge-relay.mjs --write     # 从 MobiHop/edge 刷新哈希清单

node scripts/sync-edge-relay.mjs              # 从 MobiHop/edge 同步到两处副本
node scripts/sync-edge-relay.mjs --dry-run    # 预览同步动作
```

⚠️ 改源码的正确顺序：**先改 MobiHop/edge → 跑 sync → 跑 `--write` → `npm run verify`**。
直接在下游副本里改会被 verify 判为漂移而失败；sync 绝不反向覆盖上游。

## 参数化

见 [ADAPTERS.md](./ADAPTERS.md)：Phase 0 只文档化适配点（不改协议源码），
实际参数注入在 Phase 1（CF API 的 D1/DO 原语）与 Phase 2（CLI/GUI 部署命令）实现。

## 工程内容（原样来自 edge/）

- `deploy-cf.ps1` / `deploy-cf-monitor-dashboard.ps1` / `deploy-cloud-console.ps1`：**已弃用**，
  仅打印迁移到 `cfpilot edge deploy` 的提示并退出，不再维护第二套 wrangler 逻辑。
- `cf-worker-relay/`：Worker + Durable Objects + 同源监测台（`index.ts`、`proto.ts`、`cf.d.ts`），
  migrations `0001_init.sql`（devices）、`0002_auth.sql`（auth/sessions）、`0003_monitor_v2.sql`
  （遥测样本/metrics v2），`dashboard.html` 面板源。
- `test/`：proto 与 DO/路由语义单测（node --test，零依赖）。

> D1 由 `cfpilot edge deploy` 动态创建/复用，并写入部署生成的 `wrangler.toml`；不再依赖硬编码 ID。
