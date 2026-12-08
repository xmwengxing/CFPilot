/**
 * 把 worker-core 的构建产物同步为 cfpilot 的内置资产。
 *
 * 发布到 npm 后，用户不需要本地编译内核就能直接部署。
 *
 * ## ⚠️ 必须同步**三个**文件，不只是合并版
 *
 * Pages 双项目部署需要**分别**上传控制面与数据面：
 *   control.js    → 控制面（面板 / 订阅）
 *   dataplane.js  → 数据面（代理入站）
 *
 * 早期这里只复制合并版 `worker.js`（单项目时代的产物），
 * 于是发布到 npm 的包**缺少 control.js / dataplane.js**，
 * `loadBundle()` 找不到文件 → 部署直接报「产物为空，跳过部署」。
 *
 * 即：npx cfpilot deploy 在 npm 上是坏的。
 * 合并版 worker.js 仍然保留（兼容旧调用方），但不再是部署所需。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = resolve(here, '..')
const monorepo = resolve(pkgRoot, '../..')
const distDir = resolve(monorepo, 'packages/worker-core/dist')
const targetDir = resolve(pkgRoot, 'assets')

/** 要同步的产物：文件名 → 说明。 */
const ASSETS = [
  { file: 'control.js', desc: '控制面（面板 / 订阅）' },
  { file: 'dataplane.js', desc: '数据面（代理入站）' },
  { file: 'worker.js', desc: '合并版（兼容保留）' },
]

// 产物缺失时自动构建 worker-core
//
// ⚠️ npm workspaces 按字母序执行：cli < worker-core，
// 所以 `npm run build --workspaces` 时 cli 会先跑，
// 那时 worker-core/dist 还不存在。这里自动补构建。
const needBuild = ASSETS.some((a) => !existsSync(resolve(distDir, a.file)))
if (needBuild) {
  console.log('[cfpilot] worker-core 产物缺失，正在构建…')
  const { execSync } = await import('node:child_process')
  try {
    execSync('npm run build -w @cfpilot/worker-core', {
      cwd: monorepo,
      stdio: 'inherit',
    })
  } catch {
    console.error('[cfpilot] 自动构建 worker-core 失败')
    console.error('[cfpilot] 请手动执行：npm run build -w @cfpilot/worker-core')
    process.exit(1)
  }
}

mkdirSync(targetDir, { recursive: true })

let total = 0
for (const asset of ASSETS) {
  const source = resolve(distDir, asset.file)
  if (!existsSync(source)) {
    console.error(`[cfpilot] 缺少 worker-core/dist/${asset.file}，构建未产出？`)
    process.exit(1)
  }
  const target = resolve(targetDir, asset.file)
  copyFileSync(source, target)
  const kb = statSync(target).size / 1024
  total += kb
  console.log(`[cfpilot] 已同步 ${asset.file} (${kb.toFixed(1)} KB) — ${asset.desc}`)
}

// VPS 落地代理脚本：`cfpilot vps` 要把它喂给远端 ssh。
// 与内核产物不同，它是纯文本、体积几 KB，不计入内核产物体积统计。
const vpsScript = resolve(monorepo, 'scripts/vps/deploy-socks5.sh')
if (existsSync(vpsScript)) {
  const target = resolve(targetDir, 'vps-socks5.sh')
  copyFileSync(vpsScript, target)
  console.log(`[cfpilot] 已同步 vps-socks5.sh (${(statSync(target).size / 1024).toFixed(1)} KB) — VPS 落地代理脚本`)
} else {
  console.warn('[cfpilot] 未找到 scripts/vps/deploy-socks5.sh，cfpilot vps 将不可用')
}

console.log(`[cfpilot] 内核资产合计 ${total.toFixed(1)} KB → assets/`)

// 生成内核版本清单（内核热更新通道的「内置序号」锚点）。
//
// CLI/桌面版部署前会比对 kernel-latest 通道的序号与本文件：
// 只改内核、不发新包时，通道序号会超过这里 → 正确拉新内核；
// 包发布时构建时间 ≥ 任何已有内核发布 → 内置序号天然 ≥ 最新内核，
// 不会误判「有新版」。
// seq 用 UTC `yyyymmddHHMM`（分钟级，纯数字单调）；
// build 与 control.js 产物里的 BUILD_VERSION 同源（同一正则提取）。
//
// ⚠️ build 解析必须覆盖当前格式 `src<内容哈希>`。只认旧格式会让新产物的
// build 读成空串 —— 空串被当成「版本未知」，判定就会反复提示更新。
// 三个正则与 internal/kernel/kernel.go 的 extractBuild 保持同口径。
const buildRes = [
  /["'](src[0-9a-z]{4,16})["']/,
  /["']([0-9a-f]{7,10}-(?:[0-9a-f]{4,16}|[0-9]{12}))["']/,
  /["'](\d{10,14})["']/,
]
const controlSource = readFileSync(resolve(targetDir, 'control.js'), 'utf8')
let buildMatch = null
for (const re of buildRes) {
  const m = re.exec(controlSource)
  if (m) {
    buildMatch = m
    break
  }
}
const build = buildMatch ? buildMatch[1] : ''
//
// seq 只在**内核内容变化**时前移。
//
// ⚠️ 早期无条件用「当前时间」，于是同一个内核每次构建都换一个新序号：
// 清单在每次 verify / 发版后都会 diff 一次，CLI 与桌面版两份清单也常常对不上；
// 而序号是「内置锚点」，凭空前移还会让更新的内核通道被判成「不比内置新」。
// 内容没变就沿用旧序号，构建才是可复现的。
const nowSeq = Number(new Date().toISOString().slice(0, 16).replace(/[-T:]/g, ''))
const versionPath = resolve(targetDir, 'cfpilot-kernel-VERSION')
let prevSeq = 0
let prevBuild = ''
try {
  const prev = JSON.parse(readFileSync(versionPath, 'utf8'))
  prevSeq = Number(prev.seq) || 0
  prevBuild = typeof prev.build === 'string' ? prev.build : ''
} catch {
  /* 首次构建或文件损坏：按全新处理 */
}
const seq = build !== '' && build === prevBuild && prevSeq > 0 ? prevSeq : nowSeq
const versionManifest = {
  seq,
  build,
  minToolVersion: '',
}
writeFileSync(versionPath, `${JSON.stringify(versionManifest, null, 2)}\n`)
console.log(
  `[cfpilot] 已同步 cfpilot-kernel-VERSION (seq=${versionManifest.seq}, build=${versionManifest.build || '未知'})`
)
