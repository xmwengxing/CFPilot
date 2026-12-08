// 生成内核热更新通道的版本清单（cfpilot-kernel-VERSION）。
//
// 由 .github/workflows/release-kernel.yml 调用。指纹解析与 CLI / 桌面版
// 共用 scripts/kernel-build-id.mjs，工作流里不再自己写正则 ——
// 指纹格式一变，解析点只改一处，发布不会再因为正则漏改而失败。
//
// 用法：
//   node scripts/kernel-manifest.mjs --write <输出路径> [--control <产物>]
//   node scripts/kernel-manifest.mjs --print [--control <产物>]

import { readFileSync, writeFileSync } from 'node:fs'
import { extractBuild } from './kernel-build-id.mjs'

function arg(name, fallback) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback
}

const controlPath = arg('--control', 'packages/worker-core/dist/control.js')
const outPath = arg('--write', '')

let control
try {
  control = readFileSync(controlPath, 'utf8')
} catch {
  console.error(`::error::读不到内核产物 ${controlPath}，先执行 npm run build -w @cfpilot/worker-core`)
  process.exit(1)
}

const build = extractBuild(control)
if (!build) {
  console.error('::error::无法从 control.js 提取 BUILD_VERSION —— 产物格式变了？')
  process.exit(1)
}

if (!outPath) {
  console.log(`BUILD_VERSION: ${build}`)
  process.exit(0)
}

// seq 用 UTC yyyymmddHHMM（纯数字、分钟级单调递增）；
// 构建指纹精确到内容，用来识别「同序号但内容变了」的覆盖发布。
const seq = Number(new Date().toISOString().slice(0, 16).replace(/[-T:]/g, ''))
const payload = { seq, build, minToolVersion: process.env.MIN_TOOL_VERSION || '' }
writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n')
console.log('VERSION:', JSON.stringify(payload))
