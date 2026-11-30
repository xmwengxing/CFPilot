#!/usr/bin/env node
/**
 * CFPilot edge-relay 权威源码漂移校验。
 *
 * 背景（见 docs/mesh-integration-plan.md Phase 0）：
 *   MobiHop/edge 是盲中继 / 云监测台的**上游权威源码**；
 *   packages/edge-relay 是 CFPilot 的发布副本，CFPilot/edge 是历史兼容副本。
 *   下游禁止手改；本脚本用 FILELIST.json 的 SHA256 清单校验逐字节一致。
 *
 * 用法：
 *   node scripts/check-edge-relay.mjs --write     # 从 MobiHop/edge 刷新哈希清单（正式改动后执行）
 *   node scripts/check-edge-relay.mjs             # 校验（默认，已挂进 npm run verify）
 *   MOBIHOP_EDGE_DIR=<path> node scripts/check-edge-relay.mjs   # 指定 MobiHop 侧 edge 路径
 *
 * CI 只 checkout CFPilot 时没有上游目录：仍用清单校验 packages / CFPilot/edge；
 * 不把下游漂移放行。MobiHop 侧 CI 应另跑本脚本（或带 MOBIHOP_EDGE_DIR）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '..')
const packageDir = join(repoRoot, 'packages', 'edge-relay')
const cfEdgeDir = join(repoRoot, 'edge')
const mobihopEdgeDir = resolve(
  process.env.MOBIHOP_EDGE_DIR || join(repoRoot, '..', 'MobiHop', 'edge')
)
const hasUpstream = existsSync(mobihopEdgeDir)
const authorityDir = hasUpstream ? mobihopEdgeDir : packageDir
const listPath = join(packageDir, 'FILELIST.json')

function sha256(file) {
  // Git 会按 core.autocrlf 把同一份文本检出成 CRLF 或 LF（本仓库 .gitattributes
  // 要求 eol=lf，但旧工作区可能仍是 CRLF）。先归一为 LF 再算哈希，
  // 否则清单在 Windows 上生成后，Linux CI 必然报“漂移”。
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  return createHash('sha256').update(text, 'utf8').digest('hex').toUpperCase()
}

function hashDir(base, files) {
  const out = {}
  for (const rel of files) {
    const f = join(base, ...rel.split('/'))
    out[rel] = existsSync(f) ? sha256(f) : null
  }
  return out
}

const write = process.argv.includes('--write')
const manifest = JSON.parse(readFileSync(listPath, 'utf8'))
const files = manifest.files

if (write) {
  if (!hasUpstream) {
    process.stderr.write(`[edge-relay] 找不到上游 MobiHop/edge（${mobihopEdgeDir}），拒绝刷新清单\n`)
    process.exit(1)
  }
  manifest.hashes = hashDir(mobihopEdgeDir, files)
  writeFileSync(listPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  process.stdout.write(`[edge-relay] 已从 MobiHop/edge 刷新 ${files.length} 个文件的哈希清单\n`)
  process.exit(0)
}

let failed = false
function compare(label, base, expected) {
  if (!existsSync(base)) {
    process.stdout.write(`[edge-relay] ${label} 不存在（${base}），跳过\n`)
    return
  }
  const actual = hashDir(base, files)
  const diffs = files.filter((rel) => actual[rel] !== expected[rel])
  if (diffs.length === 0) {
    process.stdout.write(`[edge-relay] ${label} 与清单一致（${files.length} 文件）\n`)
  } else {
    failed = true
    for (const rel of diffs) {
      process.stderr.write(
        `[edge-relay] ${label} 漂移: ${rel} — 期望 ${expected[rel] ?? '缺失'}，实际 ${actual[rel] ?? '缺失'}\n`
      )
    }
  }
}

// 1) CFPilot 发布副本（清单由上游生成，副本必须逐字节一致）
compare('packages/edge-relay', packageDir, manifest.hashes)
// 2) CFPilot 历史兼容副本
compare('CFPilot/edge', cfEdgeDir, manifest.hashes)
// 3) MobiHop 上游权威目录
if (hasUpstream) compare('MobiHop/edge', mobihopEdgeDir, manifest.hashes)
else process.stdout.write(`[edge-relay] 未 checkout MobiHop/edge（${mobihopEdgeDir}），本轮只校验下游副本\n`)

if (failed) {
  process.stderr.write(
    '[edge-relay] 检测到漂移。请从 packages/edge-relay 重新同步（见 packages/edge-relay/README.md），' +
    '或在正式改动源码后运行 `node scripts/check-edge-relay.mjs --write` 刷新清单。\n'
  )
  process.exit(1)
}
