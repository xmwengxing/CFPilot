// 内核源码指纹（`BUILD_VERSION` 的因子部分）。
//
// ⚠️ 必须按 LF 归一后再哈希：同一份源码在任何平台都要得到同一个指纹。
// Windows 工作区很容易把个别文件存成 CRLF，直接对原始字节求哈希会算出另一个值 ——
// 内置锚点（本地构建）与 CI 发布的内核指纹就对不上，用户每次升级应用后都要先看一次
// 「内核需要更新」，点完更新下次发版又出现。
//
// ⚠️ 必须排除 `*.generated.ts`：那是面板 HTML 压缩后的构建中间产物，
// 纳入会让指纹在两次构建之间来回横跳。
//
// 解析与使用方：`build.mjs` 注入产物；`scripts/check-build-version.mjs` 复算并校验。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, sep } from 'node:path'

/** 路径归一成 POSIX 形式，只用于排序，保证跨平台顺序一致。 */
function sortKey(p) {
  return p.split(sep).join('/')
}

/**
 * 参与指纹的源文件，按 POSIX 路径排序。
 *
 * @param {string} srcDir 源码目录
 * @param {{ includeGenerated?: boolean }} [opts]
 */
export function listSourceFiles(srcDir, { includeGenerated = false } = {}) {
  const files = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name)
      if (statSync(p).isDirectory()) {
        walk(p)
        continue
      }
      if (!/\.(ts|html)$/.test(name)) continue
      if (!includeGenerated && /\.generated\.ts$/.test(name)) continue
      files.push(p)
    }
  }
  walk(srcDir)
  return files.sort((a, b) => {
    const ka = sortKey(a)
    const kb = sortKey(b)
    return ka < kb ? -1 : ka > kb ? 1 : 0
  })
}

/** 文件内容按 LF 归一后的字节。 */
export function normalizedBytes(file) {
  return Buffer.from(readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), 'utf8')
}

/**
 * 源码内容指纹（sha256 前 8 位十六进制）。
 *
 * @param {string} srcDir 源码目录
 * @param {{ includeGenerated?: boolean }} [opts]
 */
export function sourceHash(srcDir, opts) {
  const digest = createHash('sha256')
  for (const file of listSourceFiles(srcDir, opts)) digest.update(normalizedBytes(file))
  return digest.digest('hex').slice(0, 8)
}
