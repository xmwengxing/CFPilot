/**
 * 盲中继 / 云监测台部署编排（CLI 权威实现）。
 *
 * 产物全部是独立资源，不碰 CFPilot 代理内核：
 *   1. D1 数据库（按名复用，版本化 migration）
 *   2. Worker 脚本（中继 + 同源监测台；DO exports + D1 + secret）
 *   3. 可选自定义域名绑定
 *   4. /auth/setup 或 /auth/reset 设置监测台密码
 *   5. 可选 Pages 静态镜像（默认关闭；Worker 根路径才是正式入口）
 *
 * 秘密纪律：令牌/密码只在进程内使用；结果只含掩码，真正值通过 onSecrets
 * 回调交给调用方写入受限文件（或由调用方预先传入）。
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  CloudflareError,
  CloudflareClient,
  type D1Database,
  type ScriptBinding,
} from '../deploy/cf-api'
import { EDGE_RELAY_SCHEMAS, splitSchemaSql } from '../deploy/edge-relay-schema'

const EDGE_RELAY_COMPAT_DATE = '2026-01-01'
const EDGE_VERSION = '2026.12.3'
/**
 * 保留策略的 Cron 触发器（UTC）。
 *
 * 必须与 `MobiHop edge/cf-worker-relay/wrangler.toml` 的 `[triggers] crons` 一致：
 * Worker 的 `scheduled()` 入口负责清理过期会话、历史样本与长期离线设备。
 */
const EDGE_RELAY_CRONS = ['17 3 * * *'] as const
const DEFAULT_DO_CLASS = 'MeshRoom'
const D1_READY_TIMEOUT_MS = 90_000
const D1_RETRY_INITIAL_DELAY_MS = 500
const D1_RETRY_MAX_DELAY_MS = 5_000
const MONITOR_SETUP_TIMEOUT_MS = 90_000

export interface EdgeDeploySecrets {
  monitorToken: string
  monitorPassword: string
  monitorSetupToken: string
}

export interface EdgeDeployOptions {
  accountId: string
  /** 盲中继 Worker 名 */
  workerName?: string
  /** 盲中继自定义域名（必填：*.workers.dev 国内被污染） */
  domain: string
  /** 监测台初始密码（≥8 位） */
  monitorPassword: string
  /** 监测上报令牌（MONITOR_TOKEN secret）；留空则自动生成 */
  monitorToken?: string
  /** 初始化/重置密码令牌（MONITOR_SETUP_TOKEN secret）；留空则自动生成 */
  monitorSetupToken?: string
  /** 指定已有 D1 UUID（不传则按名复用/创建） */
  d1Uuid?: string
  /** 指定 D1 名称（默认 <worker>-monitor） */
  d1Name?: string
  /** 监测面板 Pages 项目名（仅 withDashboard=true 时使用） */
  dashboardProject?: string
  /** 是否额外部署 Pages 镜像（默认 false；正式入口是 Worker /） */
  withDashboard?: boolean
  /** 显式重置已有密码；否则 409 时只提示、不假装成功 */
  resetPassword?: boolean
  /** 旧 Worker 代码备份目录；不传则只保留内存备份（测试/一次性部署） */
  backupDir?: string
  /** API 无法读取旧代码时仍继续（明确放弃自动回滚；默认拒绝覆盖） */
  allowNoBackup?: boolean
  /** 跳过部署后的 HTTP 探测（离线排障用；默认 false） */
  skipProbe?: boolean
  /** 只打印计划，不写 Cloudflare（默认 false） */
  dryRun?: boolean
  /** 纯信令模式（SIGNALING_ONLY=1）：仅转发信令帧，保留监测台与 D1 */
  signalingOnly?: boolean
  /** 限速/容量 vars（字符串值） */
  limits?: {
    windowMs?: string
    maxBytesPerWindow?: string
    maxPacketsPerWindow?: string
    maxPeersPerRoom?: string
  }
  /** zone ID（绑自定义域名时用；不传则按域名主域查） */
  zoneId?: string
  /** 进度回调 */
  onProgress?: (message: string) => void
  /** 只在进程内交付一次明文秘密；调用方负责写受限文件，禁止打印 */
  onSecrets?: (secrets: EdgeDeploySecrets) => void
}

export interface EdgeDeployResult {
  workerName: string
  workerUrl: string
  wssEndpoint: string
  d1Name: string
  d1Uuid: string
  d1Reused: boolean
  doClass: string
  dashboardUrl: string | null
  monitorTokenMasked: string
  monitorPasswordMasked: string
  monitorSetupTokenMasked: string
  passwordChanged: boolean
  secretsDelivered: boolean
  warnings: string[]
}

/** 兼容旧调用方的字段名；值永远是掩码，不是秘密。 */
export interface EdgeDeploySummaryResult extends EdgeDeployResult {
  monitorToken: string
  monitorPassword: string
}

function mask(): string {
  return '（已隐藏）'
}

function loadAsset(name: string): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const envDir = process.env.CFPILOT_ASSETS?.trim()
  const candidates = [
    envDir ? resolve(envDir, 'edge-relay', name) : '',
    // dist/cli.js → ../assets/edge-relay；src/edge/deploy.ts → ../../assets/edge-relay
    resolve(here, '..', 'assets', 'edge-relay', name),
    resolve(here, '..', '..', 'assets', 'edge-relay', name),
    resolve(process.cwd(), 'assets', 'edge-relay', name),
    resolve(process.cwd(), 'packages', 'cli', 'assets', 'edge-relay', name),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try { return readFileSync(candidate, 'utf8') } catch { /* 试下一个 */ }
  }
  throw new Error(
    `缺少内置资产 assets/edge-relay/${name}；请运行 node scripts/build-edge-relay.mjs，` +
      `或设置 CFPILOT_ASSETS 指向包含 edge-relay/${name} 的目录`
  )
}

function randomToken(bytes = 24): string {
  const arr = new Uint8Array(bytes)
  crypto.getRandomValues(arr)
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * 从已构建的 Worker 产物里读出源码里的版本常量。
 *
 * 版本号必须与 `MobiHop edge/cf-worker-relay/src/index.ts` 的 `EDGE_VERSION`
 * **保持一致**：Worker 的 `/health` 会优先用环境变量 `EDGE_VERSION`，如果 CLI
 * 写死一个旧值，面板显示的版本就会和实际部署的代码对不上。
 * 从产物里正则提取可保证「唯一真源在 MobiHop 源码」，CLI 只是搬运。
 *
 * 注意：esbuild 会把 `const` 折叠成 `var`，所以两种声明都要匹配。
 */
export function extractEdgeVersion(workerCode: string): string | null {
  const match = /\b(?:const|var|let)\s+EDGE_VERSION\s*=\s*["']([^"']+)["']/.exec(workerCode)
  return match?.[1] ?? null
}

/** 监测台是否已完成初始化（setupRequired=false 表示已有密码） */
export async function isMonitorSetupDone(workerUrl: string): Promise<boolean> {
  const r = await fetch(`${workerUrl}/auth/status`, { signal: AbortSignal.timeout(10000) })
  if (!r.ok) return false
  const body = (await r.json()) as { setupRequired?: boolean }
  return body.setupRequired === false
}

/**
 * 从完整域名推断 zone（主域）：a.b.example.com → example.com。
 * 只作提示；真正的 zoneId 由调用方用 client.listZones 确认。
 */
export function zoneNameFromDomain(domain: string): string {
  const parts = domain.trim().toLowerCase().split('.').filter(Boolean)
  return parts.length >= 2 ? parts.slice(-2).join('.') : domain
}

function isTransientD1Error(err: unknown): boolean {
  if (err instanceof CloudflareError) {
    if (err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500) return true
    return /(?:d1|database).*(?:not found|not ready|not available|unavailable|provision)/i.test(err.message)
  }
  if (err instanceof TypeError) return true
  return err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

async function setMonitorPassword(
  workerUrl: string,
  password: string,
  setupToken: string,
  reset: boolean,
  report: (message: string) => void,
): Promise<boolean> {
  const deadline = Date.now() + MONITOR_SETUP_TIMEOUT_MS
  let delayMs = D1_RETRY_INITIAL_DELAY_MS
  let attempts = 0
  let lastError = ''
  const endpoint = reset ? '/auth/reset' : '/auth/setup'
  while (Date.now() < deadline) {
    attempts += 1
    try {
      const resp = await fetch(`${workerUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Setup-Token': setupToken },
        body: JSON.stringify({ password }),
        signal: AbortSignal.timeout(Math.min(15_000, Math.max(1, deadline - Date.now()))),
      })
      if (resp.ok) return true
      if (resp.status === 409 && !reset) return false
      const text = await resp.text().catch(() => '')
      lastError = `HTTP ${resp.status}: ${text.slice(0, 300)}`
      if (!isTransientHttpStatus(resp.status)) {
        throw new Error(`设置监测台密码失败（${lastError}）`)
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('设置监测台密码失败（')) throw err
      lastError = errorMessage(err)
    }
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) break
    const waitMs = Math.min(delayMs, remainingMs)
    report(`Worker/D1 尚未就绪，${(waitMs / 1000).toFixed(waitMs % 1000 === 0 ? 0 : 1)} 秒后重试监测台初始化（第 ${attempts + 1} 次）`)
    await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
    delayMs = Math.min(delayMs * 2, D1_RETRY_MAX_DELAY_MS)
  }
  throw new Error(`设置监测台密码在 ${MONITOR_SETUP_TIMEOUT_MS / 1000} 秒内未完成（已尝试 ${attempts} 次）：${lastError}`)
}

async function probeWorkerReachable(workerUrl: string, report: (message: string) => void): Promise<boolean> {
  try {
    const resp = await fetch(`${workerUrl}/health`, {
      signal: AbortSignal.timeout(5_000),
      headers: { 'cache-control': 'no-cache' },
    })
    const text = await resp.text().catch(() => '')
    if (resp.ok && text.includes('"ok"')) return true
    report(
      `提示：${workerUrl}/health 返回 HTTP ${resp.status}（${text.slice(0, 120)}），` +
        '域名可能还没指向本 Worker；继续后续步骤'
    )
  } catch (err) {
    report(`提示：暂时连不上 ${workerUrl}/health（${errorMessage(err)}）；继续后续步骤`)
  }
  return false
}

async function queryD1WithRetry(
  client: CloudflareClient,
  accountId: string,
  databaseId: string,
  sql: string,
  deadline: number,
  operation: string,
  report: (message: string) => void,
): Promise<void> {
  let delayMs = D1_RETRY_INITIAL_DELAY_MS
  let attempts = 0
  while (true) {
    attempts += 1
    try {
      await client.queryD1(accountId, databaseId, sql)
      return
    } catch (err) {
      if (!isTransientD1Error(err)) {
        throw new Error(`${operation}失败：${errorMessage(err)}`)
      }
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        throw new Error(`${operation}在 ${D1_READY_TIMEOUT_MS / 1000} 秒内未完成（已重试 ${attempts - 1} 次）：${errorMessage(err)}`)
      }
      const waitMs = Math.min(delayMs, remainingMs)
      report(`D1 暂不可用，${(waitMs / 1000).toFixed(waitMs % 1000 === 0 ? 0 : 1)} 秒后重试${operation}（第 ${attempts + 1} 次）`)
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      delayMs = Math.min(delayMs * 2, D1_RETRY_MAX_DELAY_MS)
    }
  }
}

async function queryD1Rows(
  client: CloudflareClient,
  accountId: string,
  databaseId: string,
  sql: string,
  deadline: number,
  operation: string,
  report: (message: string) => void,
): Promise<unknown[]> {
  let delayMs = D1_RETRY_INITIAL_DELAY_MS
  let attempts = 0
  while (true) {
    attempts += 1
    try {
      const result = await client.queryD1(accountId, databaseId, sql)
      return Array.isArray(result?.[0]?.results) ? result[0].results : []
    } catch (err) {
      if (!isTransientD1Error(err)) throw new Error(`${operation}失败：${errorMessage(err)}`)
      const remainingMs = deadline - Date.now()
      if (remainingMs <= 0) {
        throw new Error(`${operation}在 ${D1_READY_TIMEOUT_MS / 1000} 秒内未完成：${errorMessage(err)}`)
      }
      const waitMs = Math.min(delayMs, remainingMs)
      report(`D1 暂不可用，${(waitMs / 1000).toFixed(waitMs % 1000 === 0 ? 0 : 1)} 秒后重试${operation}（第 ${attempts + 1} 次）`)
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs))
      delayMs = Math.min(delayMs * 2, D1_RETRY_MAX_DELAY_MS)
    }
  }
}

async function ensureMigrations(
  client: CloudflareClient,
  accountId: string,
  databaseId: string,
  report: (message: string) => void,
): Promise<void> {
  const deadline = Date.now() + D1_READY_TIMEOUT_MS
  report('D1 已就绪，检查 schema_migrations')
  await queryD1WithRetry(
    client,
    accountId,
    databaseId,
    'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at_ms INTEGER NOT NULL)',
    deadline,
    '创建 schema_migrations',
    report,
  )
  for (let i = 0; i < EDGE_RELAY_SCHEMAS.length; i += 1) {
    const version = i + 1
    const rows = await queryD1Rows(
      client,
      accountId,
      databaseId,
      `SELECT version FROM schema_migrations WHERE version=${version}`,
      deadline,
      `检查 migration ${version}`,
      report,
    )
    if (rows.length > 0) {
      report(`migration ${version}/${EDGE_RELAY_SCHEMAS.length} 已应用，跳过`)
      continue
    }
    report(`应用 migration ${version}/${EDGE_RELAY_SCHEMAS.length}`)
    for (const sql of splitSchemaSql(EDGE_RELAY_SCHEMAS[i]!)) {
      await queryD1WithRetry(
        client,
        accountId,
        databaseId,
        sql,
        deadline,
        `migration ${version} 失败（${sql.slice(0, 40)}…）`,
        report,
      )
    }
    await queryD1WithRetry(
      client,
      accountId,
      databaseId,
      `INSERT INTO schema_migrations (version, applied_at_ms) VALUES (${version}, ${Date.now()})`,
      deadline,
      `记录 migration ${version}`,
      report,
    )
  }
}

interface WorkerBackup {
  code: string | null
  missing: boolean
  error: string
}

async function backupWorkerCode(
  client: CloudflareClient,
  accountId: string,
  workerName: string,
): Promise<WorkerBackup> {
  try {
    const code = await client.getScriptContent(accountId, workerName)
    return { code: code && code.trim().length > 0 ? code : null, missing: false, error: code ? '' : '返回内容为空' }
  } catch (err) {
    const status = err instanceof CloudflareError ? err.status : 0
    return { code: null, missing: status === 404, error: errorMessage(err) }
  }
}

export async function deployEdgeRelay(
  client: CloudflareClient,
  opts: EdgeDeployOptions,
): Promise<EdgeDeployResult> {
  const report = opts.onProgress ?? (() => {})
  const accountId = opts.accountId
  const workerName = (opts.workerName || 'mobihop-edge-relay').trim()
  const domain = opts.domain.trim()
  if (!domain) throw new Error('盲中继必须提供自定义域名（*.workers.dev 国内被污染）')
  if (opts.monitorPassword.length < 8) throw new Error('监测台密码至少 8 位')

  const workerCode = loadAsset('worker.js')
  // 版本号以 Worker 产物里的源码常量为唯一真源（MobiHop edge 上游）；
  // 提取失败才回退到内置默认值，并在报告里显式提示版本可能不准。
  const edgeVersion = extractEdgeVersion(workerCode) ?? EDGE_VERSION
  if (!extractEdgeVersion(workerCode)) {
    report(`[warn] 未能从 Worker 产物提取 EDGE_VERSION，回退到内置值 ${EDGE_VERSION}`)
  }
  const monitorToken = opts.monitorToken || randomToken()
  const monitorSetupToken = opts.monitorSetupToken || randomToken()
  const warnings: string[] = []
  let secretsDelivered = false
  const d1Name = (opts.d1Name || `${workerName}-monitor`).trim()

  if (opts.dryRun) {
    report(`[dry-run] Worker: ${workerName}；域名: ${domain}；D1: ${d1Name}`)
    report(`[dry-run] migrations: ${EDGE_RELAY_SCHEMAS.length}；同源面板: 是；Pages: ${opts.withDashboard ? '是' : '否'}`)
    if (opts.resetPassword) report('[dry-run] 将显式重置监测台密码')
    return {
      workerName,
      workerUrl: `https://${domain}`,
      wssEndpoint: `wss://${domain}/mesh/<network_hash>?peer_id=<16hex>`,
      d1Name,
      d1Uuid: opts.d1Uuid || '',
      d1Reused: false,
      doClass: DEFAULT_DO_CLASS,
      dashboardUrl: null,
      monitorTokenMasked: mask(),
      monitorPasswordMasked: mask(),
      monitorSetupTokenMasked: mask(),
      passwordChanged: false,
      secretsDelivered,
      warnings: ['dry-run：未写入任何 Cloudflare 资源'],
    }
  }

  // 秘密只在真正开始写资源后交付；dry-run 不落任何明文。
  if (opts.onSecrets) {
    opts.onSecrets({ monitorToken, monitorPassword: opts.monitorPassword, monitorSetupToken })
    secretsDelivered = true
  }

  // ---- 1. 解析/创建 D1 + 版本化 migration ----
  report('步骤 1/5：解析监测数据库（D1）')
  let db: D1Database | undefined
  let d1Reused = false
  if (opts.d1Uuid) {
    const all = await client.listD1Databases(accountId)
    db = all.find((candidate) => candidate.uuid === opts.d1Uuid)
    if (!db) throw new Error(`指定的 D1 不存在：${opts.d1Uuid}`)
    d1Reused = true
    report(`使用指定 D1：${db.name} (${db.uuid.slice(0, 8)}…)`)
  } else {
    const existing = await client.listD1Databases(accountId, d1Name).catch(() => [])
    db = existing.find((candidate) => candidate.name === d1Name)
    if (db) {
      d1Reused = true
      report(`D1 已存在，复用：${db.name} (${db.uuid.slice(0, 8)}…)`)
    } else {
      try {
        db = await client.createD1Database(accountId, d1Name)
        report(`D1 已创建：${db.name} (${db.uuid.slice(0, 8)}…)`)
      } catch (createError) {
        const after = await client.listD1Databases(accountId, d1Name).catch(() => [])
        db = after.find((candidate) => candidate.name === d1Name)
        if (!db) throw createError
        d1Reused = true
        report(`D1 并发已存在，复用：${db.name} (${db.uuid.slice(0, 8)}…)`)
      }
    }
  }
  if (!db) throw new Error(`创建或复用 D1 失败：${d1Name}`)

  const d1Deadline = Date.now() + D1_READY_TIMEOUT_MS
  report('等待 D1 就绪')
  await queryD1WithRetry(client, accountId, db.uuid, 'SELECT 1', d1Deadline, 'D1 就绪检查', report)
  await ensureMigrations(client, accountId, db.uuid, report)

  // ---- 2. 备份旧 Worker 代码（同名原地更新） ----
  report('步骤 2/5：备份旧 Worker 代码（用于失败回滚）')
  const backup = await backupWorkerCode(client, accountId, workerName)
  const backupCode = backup.code
  if (!backupCode && !backup.missing && !opts.allowNoBackup) {
    throw new Error(
      `无法读取旧 Worker 代码，已停止覆盖以避免不可回滚：${backup.error}；` +
        '确认接受不可自动回滚后加 --allow-no-backup',
    )
  }
  if (!backupCode && !backup.missing) {
    warnings.push(`旧 Worker 代码无法读取，本次没有自动回滚备份：${backup.error}`)
    report(warnings[warnings.length - 1]!)
  }
  if (backupCode) {
    if (opts.backupDir) {
      try {
        mkdirSync(opts.backupDir, { recursive: true })
        const file = join(opts.backupDir, `${workerName}-${new Date().toISOString().replace(/[:.]/g, '-')}.js`)
        writeFileSync(file, backupCode, { encoding: 'utf8', mode: 0o600 })
        report(`旧 Worker 代码已备份：${file}`)
      } catch (err) {
        warnings.push(`旧 Worker 代码磁盘备份失败（仍保留内存备份）：${errorMessage(err)}`)
        report(warnings[warnings.length - 1]!)
      }
    } else {
      report('旧 Worker 代码已备份（仅内存，部署结束后丢弃）')
    }
  } else if (backup.missing) {
    report('旧 Worker 不存在；本次为首次部署')
  } else {
    report('旧 Worker 代码不可读；按 --allow-no-backup 继续部署（本次无自动回滚）')
  }

  // ---- 3. 上传 Worker ----
  report('步骤 3/5：部署盲中继 Worker（含 Durable Objects 房间）')
  const bindings: ScriptBinding[] = [
    { name: 'DB', type: 'd1', id: db.uuid },
    { name: 'MESH_ROOM', type: 'durable_object_namespace', class_name: DEFAULT_DO_CLASS },
    { name: 'MONITOR_TOKEN', type: 'secret_text', text: monitorToken },
    { name: 'MONITOR_SETUP_TOKEN', type: 'secret_text', text: monitorSetupToken },
    { name: 'EDGE_VERSION', type: 'plain_text', text: edgeVersion },
    // ⚠️ 默认限速必须与上游 `MobiHop/edge/cf-worker-relay/wrangler.toml` 的 `[vars]`
    // 和 `src/index.ts` 的 `DEFAULT_LIMITS` 三处一致（2026.12.3：4 MiB/s、8000 pkt/s）。
    // 这里是**上传时注入**的 plain_text 绑定：不改就会把部署值覆盖回旧的 1 MiB/s。
    { name: 'WINDOW_MS', type: 'plain_text', text: opts.limits?.windowMs ?? '1000' },
    { name: 'MAX_BYTES_PER_WINDOW', type: 'plain_text', text: opts.limits?.maxBytesPerWindow ?? '4194304' },
    { name: 'MAX_PACKETS_PER_WINDOW', type: 'plain_text', text: opts.limits?.maxPacketsPerWindow ?? '8000' },
    { name: 'MAX_PEERS_PER_ROOM', type: 'plain_text', text: opts.limits?.maxPeersPerRoom ?? '512' },
    // 纯信令模式：每次部署都显式写入 "1"/"0"，避免上次开启后无法关闭。
    { name: 'SIGNALING_ONLY', type: 'plain_text', text: opts.signalingOnly ? '1' : '0' },
  ]
  const doExports = {
    [DEFAULT_DO_CLASS]: { type: 'durable-object' as const, state: 'created' as const, storage: 'sqlite' as const },
  }
  try {
    await client.uploadScript(accountId, workerName, {
      mainModule: 'worker.js',
      code: workerCode,
      compatibilityDate: EDGE_RELAY_COMPAT_DATE,
      bindings,
      doExports,
    })
  } catch (err) {
    throw new Error(`盲中继 Worker 上传失败：${errorMessage(err)}`)
  }
  report('Worker 已上传（Durable Objects 房间已就绪）')

  // Cron 触发器：保留策略（过期会话 / 历史样本 / 离线设备）由 Cloudflare Cron 驱动。
  // PUT 是覆盖语义，所以每次部署都写成同一份清单，避免残留旧触发器。
  report('设置 Cron 触发器（保留策略）')
  try {
    await client.putScriptSchedules(accountId, workerName, EDGE_RELAY_CRONS)
    report(`Cron 触发器已设置：${EDGE_RELAY_CRONS.join(', ')}`)
  } catch (err) {
    warnings.push(`设置 Cron 触发器失败（保留策略不会自动执行）：${errorMessage(err)}`)
    report(warnings[warnings.length - 1]!)
  }

  const workerUrl = `https://${domain}`
  const wssEndpoint = `wss://${domain}/mesh/<network_hash>?peer_id=<16hex>`

  // ---- 4. 绑域名 + 后置探测 + 密码 ----
  if (opts.zoneId) {
    report(`步骤 4/5：绑定自定义域名 ${domain}`)
    try {
      await client.attachCustomDomain(accountId, {
        hostname: domain,
        service: workerName,
        zoneId: opts.zoneId,
      })
      report('域名绑定已受理')
    } catch (err) {
      warnings.push(`域名绑定失败（可能已存在）：${errorMessage(err)}`)
      report(warnings[warnings.length - 1]!)
    }
  } else {
    report('步骤 4/5：跳过域名绑定（请在 Cloudflare 控制台手动绑定，或提供 --zone-id）')
  }

  const reachable = opts.skipProbe ? false : await probeWorkerReachable(workerUrl, report)
  if (!opts.skipProbe && !reachable) {
    warnings.push('部署后 /health 不可达；密码设置可能失败，请检查域名绑定')
  }

  report('设置监测台初始密码')
  let passwordChanged = false
  try {
    passwordChanged = await setMonitorPassword(
      workerUrl,
      opts.monitorPassword,
      monitorSetupToken,
      opts.resetPassword === true,
      report,
    )
    if (!passwordChanged) {
      warnings.push('监测台已有密码，本次未修改；需要重置请加 --reset-password')
      report(warnings[warnings.length - 1]!)
    } else {
      report(opts.resetPassword ? '监测台密码已重置（旧会话已失效）' : '监测台密码已设置')
    }
  } catch (err) {
    warnings.push(`密码设置失败：${errorMessage(err)}`)
    if (backupCode) {
      report('尝试回滚 Worker 代码')
      try {
        await client.uploadScript(accountId, workerName, {
          mainModule: 'worker.js',
          code: backupCode,
          compatibilityDate: EDGE_RELAY_COMPAT_DATE,
          bindings,
          doExports,
        })
        report('Worker 代码已回滚')
      } catch (rollbackErr) {
        warnings.push(`回滚失败：${errorMessage(rollbackErr)}`)
      }
    }
    throw new Error(`部署未完成：${warnings.join('；')}`)
  }

  // ---- 5. 可选 Pages 镜像（默认关闭） ----
  let dashboardUrl: string | null = null
  if (opts.withDashboard) {
    const project = (opts.dashboardProject || `${workerName}-dashboard`).trim()
    report(`步骤 5/5：部署可选 Pages 镜像（${project}）`)
    let dashWorkerCode = loadAsset('dashboard-worker.js')
    if (!dashWorkerCode.includes('__MONITOR_API__')) {
      warnings.push('dashboard-worker.js 缺少 __MONITOR_API__ 占位符，Pages 镜像可能仍指向旧 API')
    }
    dashWorkerCode = dashWorkerCode
      .replaceAll('__MONITOR_API__', workerUrl)
      .replace(/const DEFAULT_API = (?:'[^']*'|location\.origin)/, `const DEFAULT_API = '${workerUrl}'`)
    await deployDashboard(client, accountId, project, dashWorkerCode, report)
    dashboardUrl = `https://${project}.pages.dev`
    warnings.push('Pages 镜像使用 Bearer/localStorage 兼容模式，安全性低于 Worker 同源面板')
    report(`监测面板镜像已部署：${dashboardUrl}`)
  } else {
    report('步骤 5/5：跳过 Pages 镜像（使用 Worker 同源面板 /）')
  }

  return {
    workerName,
    workerUrl,
    wssEndpoint,
    d1Name: db.name,
    d1Uuid: db.uuid,
    d1Reused,
    doClass: DEFAULT_DO_CLASS,
    dashboardUrl,
    monitorTokenMasked: mask(),
    monitorPasswordMasked: mask(),
    monitorSetupTokenMasked: mask(),
    passwordChanged,
    secretsDelivered,
    warnings,
  }
}

/** 部署可选 Pages 镜像（面板 = 返回 HTML 的 ES module Worker） */
async function deployDashboard(
  client: CloudflareClient,
  accountId: string,
  project: string,
  workerCode: string,
  report: (m: string) => void,
): Promise<void> {
  try {
    await client.getPagesProject(accountId, project)
  } catch (err) {
    const status = typeof err === 'object' && err !== null && 'status' in err ? (err as { status?: number }).status : undefined
    if (status === 404) {
      await client.createPagesProject(accountId, { name: project })
    } else {
      throw err
    }
  }
  await client.deployPagesWorker(accountId, project, { code: workerCode })
  report('面板镜像已上传')
}

/** 把部署结果渲染成用户可读汇总（永不打印秘密）。 */
export function formatEdgeDeploySummary(r: EdgeDeployResult): string {
  const dryRun = r.warnings.some((w) => w.startsWith('dry-run'))
  const lines = [
    '',
    dryRun ? '================ 盲中继 / 云监测台部署计划（dry-run） ================' : '================ 盲中继 / 云监测台部署完成 ================',
    `Worker 名称:      ${r.workerName}`,
    `监测台:           ${r.workerUrl}/`,
    `WSS 端点:         ${r.wssEndpoint}`,
    `D1 数据库:        ${r.d1Name} (${r.d1Uuid ? r.d1Uuid.slice(0, 8) + '…' : '未解析'}) ${dryRun ? '（dry-run 未查询）' : r.d1Reused ? '复用' : '新建'}`,
    `Durable Object:   ${r.doClass}`,
    r.dashboardUrl ? `Pages 镜像:       ${r.dashboardUrl}` : 'Pages 镜像:       （未部署，使用 Worker 同源面板）',
    `上报令牌:         ${r.monitorTokenMasked}`,
    `监测台密码:       ${r.monitorPasswordMasked}`,
    `初始化令牌:       ${r.monitorSetupTokenMasked}`,
    `密码状态:         ${dryRun ? '未执行（dry-run）' : r.passwordChanged ? '本次已设置/重置' : '未修改（已存在）'}`,
  ]
  if (r.warnings.length > 0) {
    lines.push('', '提示：')
    for (const w of r.warnings) lines.push(`  - ${w}`)
  }
  lines.push(
    '',
    '秘密只写入本次部署的受限文件（如已启用），不会再次显示。',
    '监测台入口是 Worker 根路径；Pages 仅作可选镜像。',
    '========================================================',
  )
  return lines.join('\n')
}
