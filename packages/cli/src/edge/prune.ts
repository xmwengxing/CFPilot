/**
 * 盲中继 / 监测台资源清理（安全、可预演）。
 *
 * 只允许删除显式确认过的 mobihop-* 资源；D1 在任何 Worker 仍绑定它时拒绝删除。
 * 这是为了清理旧实例时不会误伤同账号里的其它项目（dymail / mailpage / vercel / vls）。
 */

import {
  CloudflareError,
  CloudflareClient,
  type D1Database,
  type PagesProject,
  type WorkerDomain,
} from '../deploy/cf-api'
import { isEdgeRelayBindings, readD1BindingID, settingsBindings } from './detect'

const DENY_NAMES = ['dymail', 'mailpage', 'vercel', 'vls']

export interface EdgePruneOptions {
  accountId: string
  workerName?: string
  domain?: string
  /** 显式指定 D1 名（默认取 Worker 的 DB 绑定） */
  d1Name?: string
  /** 显式指定 Pages 项目（旧实例的 dashboard 项目名可能不是 <worker>-dashboard） */
  pagesProject?: string
  deleteD1?: boolean
  deletePages?: boolean
  /** 只清理 D1/Pages，保留 Worker 与域名（用于清理已废弃的旧库/旧面板） */
  keepWorker?: boolean
  /** 必须等于最终 Worker 名；防止脚本误删 */
  confirm: string
  dryRun?: boolean
  onProgress?: (message: string) => void
}

export interface EdgePrunePlan {
  workerName: string
  domain: string
  workerUrl: string
  d1Name: string
  d1Uuid: string
  d1ReferencedBy: string[]
  pagesProject: string
  pagesExists: boolean
  domains: Array<{ id: string; hostname: string }>
  actions: string[]
  warnings: string[]
}

function report(opts: EdgePruneOptions, message: string): void {
  ;(opts.onProgress ?? (() => {}))(message)
}

function isSafeMobihopName(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.startsWith('mobihop-') && !DENY_NAMES.some((deny) => lower.includes(deny))
}

async function getPages(client: CloudflareClient, accountId: string, project: string): Promise<PagesProject | null> {
  try {
    return await client.getPagesProject(accountId, project)
  } catch (err) {
    if (err instanceof CloudflareError && err.status === 404) return null
    throw err
  }
}

async function resolveWorker(
  client: CloudflareClient,
  opts: EdgePruneOptions,
): Promise<{ workerName: string; bindings: ReturnType<typeof settingsBindings> }> {
  const scripts = await client.listScripts(opts.accountId)
  const explicit = (opts.workerName || '').trim()
  const domain = (opts.domain || '').trim().toLowerCase()
  let workers = explicit ? scripts.filter((name) => name === explicit) : scripts
  if (domain && !explicit) {
    const domains = await client.listWorkerDomains(opts.accountId).catch(() => [] as WorkerDomain[])
    const hit = domains.find((item) => item.hostname.toLowerCase() === domain)
    if (hit?.service) workers = scripts.filter((name) => name === hit.service)
  }
  if (workers.length === 0) {
    throw new Error(`找不到目标 Worker：${explicit || opts.domain || '（未指定）'}`)
  }
  if (workers.length > 1) {
    throw new Error(`匹配到多个 Worker，请用 --worker-name 收窄：${workers.slice(0, 10).join(', ')}`)
  }
  const workerName = workers[0]!
  const settings = await client.getScriptSettings(opts.accountId, workerName)
  const bindings = settingsBindings(settings)
  if (!isEdgeRelayBindings(bindings)) {
    throw new Error(`${workerName} 不是可识别的盲中继 Worker（缺少 MESH_ROOM / DB 特征），拒绝清理`)
  }
  return { workerName, bindings }
}

async function findD1(
  client: CloudflareClient,
  opts: EdgePruneOptions,
  bindings: ReturnType<typeof settingsBindings>,
): Promise<D1Database | null> {
  const all = await client.listD1Databases(opts.accountId)
  const wantedName = (opts.d1Name || '').trim()
  const bindingId = readD1BindingID(bindings)
  return all.find((db) => (wantedName && db.name === wantedName) || (!wantedName && bindingId && db.uuid === bindingId)) || null
}

async function d1References(
  client: CloudflareClient,
  opts: EdgePruneOptions,
  d1Uuid: string,
  targetWorker: string,
): Promise<string[]> {
  const scripts = await client.listScripts(opts.accountId)
  const refs: string[] = []
  for (const name of scripts.slice(0, 100)) {
    // 删 Worker 时它自己的绑定会随 Worker 一起消失，可以忽略；保留 Worker 时
    // 必须把它算进引用，避免 --keep-worker 把仍在使用的库删掉。
    if (name === targetWorker && !opts.keepWorker) continue
    try {
      const settings = await client.getScriptSettings(opts.accountId, name)
      if (readD1BindingID(settingsBindings(settings)) === d1Uuid) refs.push(name)
    } catch {
      // 读不到 settings 就不冒险删库。
      refs.push(`${name}（无法读取绑定）`)
    }
  }
  return refs
}

export async function planEdgePrune(
  client: CloudflareClient,
  opts: EdgePruneOptions,
): Promise<EdgePrunePlan> {
  const { workerName, bindings } = await resolveWorker(client, opts)
  if (!isSafeMobihopName(workerName)) {
    throw new Error(`拒绝清理非 mobihop-* 名称：${workerName}`)
  }
  const domains = (await client.listWorkerDomains(opts.accountId).catch(() => [] as WorkerDomain[]))
    .filter((item) => item.service === workerName)
    .map((item) => ({ id: item.id, hostname: item.hostname }))
  const db = await findD1(client, opts, bindings)
  const pagesProject = (opts.pagesProject || `${workerName}-dashboard`).trim()
  if (!isSafeMobihopName(pagesProject)) {
    throw new Error(`拒绝清理非 mobihop-* Pages 项目：${pagesProject}`)
  }
  const pages = await getPages(client, opts.accountId, pagesProject)
  const refs = db && opts.deleteD1 ? await d1References(client, opts, db.uuid, workerName) : []
  const actions: string[] = []
  const warnings: string[] = []
  if (opts.keepWorker) warnings.push(`--keep-worker：保留 Worker ${workerName} 及其域名，只清理显式指定的 D1/Pages`)
  if (pages && opts.deletePages) actions.push(`删除 Pages 项目 ${pages.name}`)
  if (pages && !opts.deletePages) warnings.push(`Pages 项目 ${pages.name} 存在；未加 --delete-pages，跳过`)
  if (db && opts.deleteD1 && refs.length === 0) actions.push(`删除 D1 ${db.name} (${db.uuid.slice(0, 8)}…)`)
  if (db && opts.deleteD1 && refs.length > 0) warnings.push(`D1 ${db.name} 仍被引用，拒绝删除：${refs.join(', ')}`)
  if (db && !opts.deleteD1) warnings.push(`D1 ${db.name} 存在；未加 --delete-d1，跳过`)
  if (!opts.keepWorker) {
    if (domains.length > 0) actions.push(`解绑域名 ${domains.map((d) => d.hostname).join(', ')}`)
    actions.push(`删除 Worker ${workerName}`)
  }

  return {
    workerName,
    domain: domains[0]?.hostname || (opts.domain || ''),
    workerUrl: domains[0]?.hostname ? `https://${domains[0].hostname}` : '',
    d1Name: db?.name || '',
    d1Uuid: db?.uuid || '',
    d1ReferencedBy: refs,
    pagesProject,
    pagesExists: !!pages,
    domains,
    actions,
    warnings,
  }
}

export async function pruneEdgeRelay(
  client: CloudflareClient,
  opts: EdgePruneOptions,
): Promise<EdgePrunePlan> {
  const plan = await planEdgePrune(client, opts)
  if (opts.dryRun) {
    report(opts, '[dry-run] 以下操作不会执行：')
    for (const action of plan.actions) report(opts, `  - ${action}`)
    return plan
  }
  if (opts.confirm !== plan.workerName) {
    throw new Error(`确认名不匹配：--confirm 必须是 ${plan.workerName}`)
  }
  if (plan.pagesExists && opts.deletePages) {
    report(opts, `删除 Pages 项目 ${plan.pagesProject}`)
    await client.deletePagesProject(opts.accountId, plan.pagesProject)
  }
  if (!opts.keepWorker) {
    for (const domain of plan.domains) {
      report(opts, `解绑域名 ${domain.hostname}`)
      try {
        await client.deleteWorkerDomain(opts.accountId, domain.id)
      } catch (err) {
        plan.warnings.push(`解绑 ${domain.hostname} 失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    report(opts, `删除 Worker ${plan.workerName}`)
    await client.deleteScript(opts.accountId, plan.workerName)
  }
  if (plan.d1Uuid && opts.deleteD1 && plan.d1ReferencedBy.length === 0) {
    report(opts, `删除 D1 ${plan.d1Name}`)
    await client.deleteD1Database(opts.accountId, plan.d1Uuid)
  }
  return plan
}

export function formatEdgePruneSummary(plan: EdgePrunePlan, dryRun: boolean): string {
  const lines = [
    '',
    dryRun ? '========== 盲中继清理预演（未执行）==========' : '========== 盲中继清理完成 ==========',
    `Worker:   ${plan.workerName}`,
    `域名:     ${plan.domain || '（无）'}`,
    `D1:       ${plan.d1Name || '（无）'}${plan.d1Uuid ? ` (${plan.d1Uuid.slice(0, 8)}…)` : ''}`,
    `Pages:    ${plan.pagesExists ? plan.pagesProject : '（不存在）'}`,
    '',
    '动作:',
    ...plan.actions.map((action) => `  - ${action}`),
  ]
  if (plan.warnings.length > 0) {
    lines.push('', '提示:')
    for (const warning of plan.warnings) lines.push(`  - ${warning}`)
  }
  lines.push('====================================', '')
  return lines.join('\n')
}
