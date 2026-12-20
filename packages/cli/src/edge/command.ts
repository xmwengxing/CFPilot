/**
 * cfpilot edge —— 盲中继 / 云监测台部署命令。
 *
 * 与桌面版「部署 → 盲中继 / 云监测台」分类标签同源（Go 端 internal/edge）。
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { flagString, flagBool, flagNumber, type ParsedArgs } from '../shared/args'
import { CloudflareClient } from '../deploy/cf-api'
import { deployEdgeRelay, formatEdgeDeploySummary, type EdgeDeploySecrets } from './deploy'
import { detectEdgeRelay, formatEdgeDetectSummary } from './detect'
import { formatEdgePruneSummary, pruneEdgeRelay } from './prune'

const EDGE_HELP = `
cfpilot edge —— 盲中继 / 云监测台部署（MobiHop 边缘工程）

用法:
  cfpilot edge deploy [选项]    部署盲中继 Worker + 同源监测台（默认不建 Pages）
  cfpilot edge status [选项]    检测已部署的盲中继实例（只读，绝不部署）
  cfpilot edge prune [选项]     安全清理旧 Worker / D1 / Pages（默认只预演）
  cfpilot edge help             显示本帮助

status 选项:
  --token <token>        Cloudflare API Token（或 CLOUDFLARE_API_TOKEN）
  --account <id>         目标账号 ID（不传则取账号列表第一个）
  --domain <host>        只看这个域名对应的实例
  --worker-name <name>   只看这个 Worker
  --no-probe             跳过域名可达性探测（离线排查时用）
  --json                 以 JSON 输出（写脚本用）

deploy 选项:
  --token <token>        Cloudflare API Token（或 CLOUDFLARE_API_TOKEN）
  --account <id>         目标账号 ID（不传则取账号列表第一个）
  --domain <host>        盲中继自定义域名（必填；*.workers.dev 国内被污染）
  --worker-name <name>   Worker 名（默认 mobihop-edge-relay）
  --monitor-password <pw> 监测台密码（≥8 位；留空则随机生成）
  --monitor-password-file <path>  从文件读密码（避免 argv 泄露）
  --monitor-password-stdin       从 stdin 读密码（管道/交互）
  --monitor-token <t>    上报令牌（留空则随机生成）
  --monitor-token-file <path>     从文件读上报令牌
  --monitor-setup-token-file <path> 从文件读初始化令牌（--no-secrets-file 时必填）
  --d1-name <name>       指定 D1 名（默认 <worker-name>-monitor）
  --d1-uuid <uuid>       指定已有 D1 UUID（优先于按名查找）
  --reset-password       显式重置已有监测台密码（默认 409 只提示，不假装成功）
  --allow-no-backup      旧代码 API 不可读时仍覆盖（放弃自动回滚；高风险）
  --skip-probe           跳过部署后 /health 探测（离线排障用）
  --dry-run              只打印计划，不写 Cloudflare
  --pages-dashboard      额外部署 Pages 镜像（默认关闭；正式入口是 Worker /）
  --dashboard-project <n> Pages 项目名（仅 --pages-dashboard 时使用）
  --no-secrets-file      不写本地秘密文件（自动生成的凭据将不可找回）
  --secrets-file <path>  指定秘密文件路径（默认 ~/.cfpilot/edge-secrets/）
  --zone-id <id>         绑定自定义域名所需 zone ID（不传则按域名主域查）
  --window-ms <n>        滑动窗口 ms（默认 1000）
  --max-bytes <n>        窗口字节上限（默认 4194304 = 4 MiB/s）
  --max-packets <n>      窗口包数上限（默认 8000）
  --max-peers <n>        单房间连接上限（默认 512）
  --signaling-only       纯信令模式：只转发信令帧，不转发数据帧
  --json                 以 JSON 输出（秘密仍只写文件，不进入 JSON）

prune 选项:
  --token <token>        Cloudflare API Token（或 CLOUDFLARE_API_TOKEN）
  --account <id>         目标账号 ID
  --worker-name <name>   要删除的 Worker（必须以 mobihop- 开头）
  --domain <host>        用域名反查 Worker（与 --worker-name 二选一）
  --d1-name <name>       显式指定要删除的 D1（默认取 Worker 的 DB 绑定）
  --pages-project <n>    显式指定旧 Pages 项目（默认 <worker>-dashboard）
  --delete-pages         同时删除 Pages 项目
  --delete-d1            同时删除 D1（仍被其它 Worker 绑定时拒绝）
  --keep-worker          只清理 D1/Pages，保留 Worker 与域名
  --confirm <worker>     必填；必须与最终 Worker 名完全一致
  --dry-run              只输出计划（默认即预演；实际删除必须传 --confirm）
  --json                 以 JSON 输出

Token 权限（新增，基础代理部署不需要）:
  Workers Scripts / Edit · Durable Objects / Edit · D1 / Edit · Pages / Edit
  Zone & DNS / Edit（绑定自定义域时需要）

示例:
  cfpilot edge deploy --token <TOKEN> --domain relay.example.com --monitor-password-stdin
  cfpilot edge deploy --token <TOKEN> --domain relay.example.com --reset-password --dry-run
  cfpilot edge prune --token <TOKEN> --worker-name mobihop-edge-relay --confirm mobihop-edge-relay --dry-run
`

function randomPassword(bytes = 12): string {
  const arr = new Uint8Array(bytes)
  crypto.getRandomValues(arr)
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16)
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new Error('--monitor-password-stdin 需要管道输入，例如 printf %s "$PW" | cfpilot edge deploy ...')
  }
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
}

function readSecretArg(args: ParsedArgs, inlineFlag: string, fileFlag: string): string {
  const file = flagString(args, fileFlag).trim()
  if (file) {
    try {
      return readFileSync(file, 'utf8').replace(/\r?\n$/, '').trim()
    } catch (err) {
      throw new Error(`读取 --${fileFlag} 失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return flagString(args, inlineFlag).trim()
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'edge'
}

function writeSecretsFile(
  path: string,
  workerName: string,
  workerUrl: string,
  secrets: EdgeDeploySecrets,
): void {
  mkdirSync(dirname(path), { recursive: true })
  const body = [
    '# CFPilot 盲中继部署秘密（仅本机，勿提交）',
    `# generated_at=${new Date().toISOString()}`,
    `WORKER_NAME=${workerName}`,
    `WORKER_URL=${workerUrl}`,
    `MONITOR_TOKEN=${secrets.monitorToken}`,
    `MONITOR_PASSWORD=${secrets.monitorPassword}`,
    `MONITOR_SETUP_TOKEN=${secrets.monitorSetupToken}`,
    '',
  ].join('\n')
  writeFileSync(path, body, { encoding: 'utf8', mode: 0o600 })
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows 不强制 POSIX 权限；路径本身已限定在用户目录。
  }
}

function defaultSecretsPath(workerName: string, domain: string): string {
  const base = (process.env.CFPILOT_SECRETS_DIR || '').trim() || join(homedir(), '.cfpilot', 'edge-secrets')
  return join(base, `${safeFileName(workerName)}-${safeFileName(domain)}.env`)
}

async function resolveAccountId(client: CloudflareClient, args: ParsedArgs): Promise<string> {
  let accountId = flagString(args, 'account').trim()
  if (!accountId) {
    const accounts = await client.listAccounts()
    if (accounts.length === 0) throw new Error('账号列表为空，请用 --account 指定')
    accountId = accounts[0]!.id
    process.stderr.write(`使用账号：${accounts[0]!.name}（${accountId.slice(0, 8)}…）\n`)
  }
  return accountId
}

export async function runEdgeCommand(args: ParsedArgs): Promise<void> {
  const action = args.positionals[0] ?? (flagBool(args, 'h') || flagBool(args, 'help') ? 'help' : 'deploy')

  if (action === 'help' || flagBool(args, 'h') || flagBool(args, 'help')) {
    process.stdout.write(EDGE_HELP)
    return
  }
  if (action === 'status') {
    await runEdgeStatus(args)
    return
  }
  if (action === 'prune') {
    await runEdgePrune(args)
    return
  }
  if (action !== 'deploy') {
    process.stderr.write(`未知 edge 动作：${action}\n\n`)
    process.stderr.write(EDGE_HELP)
    process.exitCode = 1
    return
  }

  const token = flagString(args, 'token') || process.env.CLOUDFLARE_API_TOKEN || ''
  if (!token) {
    process.stderr.write('缺少 --token 参数（或设置 CLOUDFLARE_API_TOKEN）\n')
    process.exitCode = 1
    return
  }
  const domain = flagString(args, 'domain').trim()
  if (!domain) {
    process.stderr.write('缺少 --domain（盲中继必须自定义域名）\n')
    process.exitCode = 1
    return
  }

  const client = new CloudflareClient({ token })
  let accountId: string
  try {
    accountId = await resolveAccountId(client, args)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
    return
  }

  // zone：显式 zone-id 优先；否则按域名主域查，查不到则由用户手绑
  let zoneId = flagString(args, 'zone-id').trim()
  if (!zoneId) {
    const zones = await client.listZones()
    const normalizedDomain = domain.toLowerCase().replace(/\.$/, '')
    const match = zones
      .filter((z) => normalizedDomain === z.name.toLowerCase() || normalizedDomain.endsWith('.' + z.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)[0]
    if (match) {
      zoneId = match.id
      process.stderr.write(`找到 zone：${match.name}，将自动绑定域名\n`)
    } else {
      process.stderr.write(`未找到覆盖 ${domain} 的 zone，跳过自动绑定；请部署后在控制台手动绑定 ${domain}\n`)
    }
  }

  let password: string
  try {
    password = readSecretArg(args, 'monitor-password', 'monitor-password-file').trim()
    if (!password && flagBool(args, 'monitor-password-stdin')) password = (await readStdin()).trim()
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
    return
  }
  let generatedPw = false
  if (!password) {
    password = randomPassword()
    generatedPw = true
  }
  if (password.length < 8) {
    process.stderr.write('监测台密码至少 8 位\n')
    process.exitCode = 1
    return
  }

  const workerName = flagString(args, 'worker-name').trim() || 'mobihop-edge-relay'
  const secretsPath = flagString(args, 'secrets-file').trim() || defaultSecretsPath(workerName, domain)
  const writeSecrets = !flagBool(args, 'no-secrets-file')
  let writtenSecretsPath = ''
  let monitorToken = ''
  let monitorSetupToken = ''
  try {
    monitorToken = readSecretArg(args, 'monitor-token', 'monitor-token-file')
    monitorSetupToken = readSecretArg(args, 'monitor-setup-token', 'monitor-setup-token-file')
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
    return
  }
  if (!writeSecrets && (!monitorToken || !monitorSetupToken || generatedPw)) {
    process.stderr.write('--no-secrets-file 时必须提供 --monitor-password-file、--monitor-token-file 与 --monitor-setup-token-file，否则自动生成的值无法找回\n')
    process.exitCode = 1
    return
  }

  try {
    const result = await deployEdgeRelay(client, {
      accountId,
      domain,
      workerName,
      monitorPassword: password,
      monitorToken: monitorToken || undefined,
      monitorSetupToken: monitorSetupToken || undefined,
      d1Name: flagString(args, 'd1-name').trim() || undefined,
      d1Uuid: flagString(args, 'd1-uuid').trim() || undefined,
      dashboardProject: flagString(args, 'dashboard-project').trim() || undefined,
      withDashboard: flagBool(args, 'pages-dashboard'),
      resetPassword: flagBool(args, 'reset-password'),
      backupDir: join(homedir(), '.cfpilot', 'edge-backups'),
      allowNoBackup: flagBool(args, 'allow-no-backup'),
      skipProbe: flagBool(args, 'skip-probe'),
      dryRun: flagBool(args, 'dry-run'),
      signalingOnly: flagBool(args, 'signaling-only'),
      zoneId: zoneId || undefined,
      limits: {
        windowMs: flagNumber(args, 'window-ms', 1000).toString(),
        maxBytesPerWindow: flagNumber(args, 'max-bytes', 4194304).toString(),
        maxPacketsPerWindow: flagNumber(args, 'max-packets', 8000).toString(),
        maxPeersPerRoom: flagNumber(args, 'max-peers', 512).toString(),
      },
      onSecrets: writeSecrets
        ? (secrets) => {
            writeSecretsFile(secretsPath, workerName, `https://${domain}`, secrets)
            writtenSecretsPath = secretsPath
          }
        : undefined,
      onProgress: (m) => process.stdout.write(`[edge] ${m}\n`),
    })

    if (flagBool(args, 'json')) {
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    } else {
      process.stdout.write(formatEdgeDeploySummary(result))
      if (writtenSecretsPath) {
        process.stdout.write(`秘密文件：${writtenSecretsPath}（权限 600，请勿提交/上传）\n`)
      } else if (writeSecrets) {
        process.stdout.write('秘密文件未写入（dry-run 或部署未到达秘密交付阶段）\n')
      }
      if (generatedPw && result.warnings.some((w) => w.startsWith('dry-run'))) {
        process.stdout.write('dry-run：未生成/写入任何秘密。\n')
      } else if (generatedPw) {
        process.stdout.write('监测台密码为自动生成；已写入上述受限文件，终端不显示明文。\n')
      }
    }
  } catch (err) {
    process.stderr.write(`部署失败：${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}

/** `cfpilot edge status` —— 检测已部署的盲中继实例（只读）。 */
async function runEdgeStatus(args: ParsedArgs): Promise<void> {
  const token = flagString(args, 'token') || process.env.CLOUDFLARE_API_TOKEN || ''
  if (!token) {
    process.stderr.write('缺少 --token 参数（或设置 CLOUDFLARE_API_TOKEN）\n')
    process.exitCode = 1
    return
  }
  const client = new CloudflareClient({ token })
  let accountId: string
  try {
    accountId = await resolveAccountId(client, args)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
    return
  }

  const result = await detectEdgeRelay(client, {
    accountId,
    domain: flagString(args, 'domain').trim() || undefined,
    workerName: flagString(args, 'worker-name').trim() || undefined,
    probe: !flagBool(args, 'no-probe'),
  })

  if (flagBool(args, 'json')) {
    process.stdout.write(JSON.stringify({ ok: true, accountId, ...result }, null, 2) + '\n')
    return
  }
  process.stdout.write(formatEdgeDetectSummary(result))
}

async function runEdgePrune(args: ParsedArgs): Promise<void> {
  const token = flagString(args, 'token') || process.env.CLOUDFLARE_API_TOKEN || ''
  if (!token) {
    process.stderr.write('缺少 --token 参数（或设置 CLOUDFLARE_API_TOKEN）\n')
    process.exitCode = 1
    return
  }
  const client = new CloudflareClient({ token })
  let accountId: string
  try {
    accountId = await resolveAccountId(client, args)
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
    return
  }
  const dryRun = flagBool(args, 'dry-run') || !flagString(args, 'confirm').trim()
  try {
    const plan = await pruneEdgeRelay(client, {
      accountId,
      workerName: flagString(args, 'worker-name').trim() || undefined,
      domain: flagString(args, 'domain').trim() || undefined,
      d1Name: flagString(args, 'd1-name').trim() || undefined,
      pagesProject: flagString(args, 'pages-project').trim() || undefined,
      deleteD1: flagBool(args, 'delete-d1'),
      deletePages: flagBool(args, 'delete-pages'),
      keepWorker: flagBool(args, 'keep-worker'),
      confirm: flagString(args, 'confirm').trim(),
      dryRun,
      onProgress: (m) => process.stdout.write(`[edge] ${m}\n`),
    })
    if (flagBool(args, 'json')) {
      process.stdout.write(JSON.stringify({ dryRun, ...plan }, null, 2) + '\n')
    } else {
      process.stdout.write(formatEdgePruneSummary(plan, dryRun))
    }
  } catch (err) {
    process.stderr.write(`清理失败：${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  }
}
