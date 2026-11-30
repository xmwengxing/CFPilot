#!/usr/bin/env node
/**
 * 从上游 MobiHop/edge 同步到 CFPilot 的两个副本：
 *   - packages/edge-relay（发布/受校验副本）
 *   - CFPilot/edge（历史兼容副本）
 *
 * 只覆盖 FILELIST.json 里列出的文件，不碰 node_modules、.wrangler 等运行期产物。
 * MobiHop 是唯一上游；下游副本禁止手改。同步后再跑 check --write 刷新清单。
 *
 * 用法：
 *   node scripts/sync-edge-relay.mjs             # 从 MobiHop/edge 同步到两个副本
 *   node scripts/sync-edge-relay.mjs --dry-run   # 只打印将要做的动作
 *   MOBIHOP_EDGE_DIR=<path> node scripts/sync-edge-relay.mjs
 *
 * ⚠️ 同步是**覆盖写**。执行前确认 MobiHop/edge 没有未提交的在途改动
 *    （git -C <MobiHop> status --short -- edge/）。本脚本不会自动 stash 或备份。
 */
import { existsSync, copyFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const authoritative = resolve(
  process.env.MOBIHOP_EDGE_DIR || join(repoRoot, '..', 'MobiHop', 'edge')
)
const listPath = join(repoRoot, 'packages', 'edge-relay', 'FILELIST.json')
const targets = [
  join(repoRoot, 'packages', 'edge-relay'),
  join(repoRoot, 'edge'),
]

if (!existsSync(authoritative)) {
  process.stderr.write(`[edge-relay] 找不到上游 MobiHop/edge（${authoritative}），拒绝同步\n`)
  process.exit(1)
}
const manifest = JSON.parse(readFileSync(listPath, 'utf8'))
const files = manifest.files
const dryRun = process.argv.includes('--dry-run')

const activeTargets = targets.filter((t) => existsSync(t))
for (const t of targets) {
  if (!existsSync(t)) {
    process.stdout.write(`[edge-relay] 目标不存在，跳过：${t}\n`)
  }
}

for (const target of activeTargets) {
  for (const rel of files) {
    const src = join(authoritative, ...rel.split('/'))
    const dst = join(target, ...rel.split('/'))
    mkdirSync(dirname(dst), { recursive: true })
    if (dryRun) {
      process.stdout.write(`[dry-run] ${src} -> ${dst}\n`)
      continue
    }
    copyFileSync(src, dst)
  }
  process.stdout.write(`[edge-relay] 已同步 ${files.length} 文件 → ${target}\n`)
}

if (!dryRun) {
  process.stdout.write('[edge-relay] 请运行 `node scripts/check-edge-relay.mjs --write` 刷新清单，再运行 check 确认三处一致\n')
}
