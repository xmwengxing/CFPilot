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
//
// ## 构建脚本也必须纳入指纹（2026-12-15 事故）
//
// 本次修了一个 bug：`obfuscate.mjs` 把 `` `mode: ${cond?a:b}` `` 拆成 `+` 拼接时
// 丢了括号，生成的 Clash 订阅少了 `xhttp-opts.mode`，用户无法导入。
// 但改完 `obfuscate.mjs` 后内核指纹**没变**（它只哈希 src/ 下的 .ts/.html），
// 于是工具端比 build 时认为「线上已是最新」，已部署实例永远不会被提示更新，
// 只能靠人工公告让大批量用户重新部署 —— 触达失败，损失惨重。
//
// 结论：**凡是能改变产物内容的脚本都必须进指纹**，否则「改了脚本 → 产物变了 →
// 指纹没变 → 工具检测不到更新」这条链路会让每次构建期修复都无法自动触达用户。
// 格式保持 `src<8位hex>` 不变（避免动 CLI/桌面/工作流四处解析点），
// 只是把构建脚本的内容也喂进同一个 sha256。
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

/**
 * 影响内核产物的构建脚本（相对仓库根，POSIX 路径）。
 *
 * 只列**真正改变 dist/ 内容**的脚本：
 *   - build.mjs        esbuild 配置 / define 值
 *   - build-version.mjs 指纹算法本身（改了它，所有产物的 build 都该变）
 *   - obfuscate.mjs    静态脱敏改写产物（本次事故源头）
 *   - sentinel.mjs     产物里的哨兵值
 *   - gen-panel.mjs    生成面板 HTML（进而被打包进控制面）
 *
 * 不列 scripts/kernel-manifest.mjs / sync-asset.mjs：它们只读取 / 分发已有产物，
 * 不改变产物内容，纳入只会造成「没改内核却提示更新」。
 */
export const BUILD_SCRIPT_FILES = [
  'packages/worker-core/scripts/build.mjs',
  'packages/worker-core/scripts/build-version.mjs',
  'packages/worker-core/scripts/obfuscate.mjs',
  'packages/worker-core/scripts/sentinel.mjs',
  'packages/worker-core/scripts/gen-panel.mjs',
]

/**
 * 内核内容指纹：源码 + 构建脚本一起哈希，按 LF 归一。
 *
 * 与 sourceHash 的区别：sourceHash 只看 src/（保留给稳定性自测），
 * 本函数才是 build.mjs 真正使用的指纹 —— 构建脚本改动也必须让 build 变化。
 *
 * @param {string} repoRoot 仓库根目录
 * @param {string} srcDir 源码目录（packages/worker-core/src）
 */
export function kernelFingerprint(repoRoot, srcDir) {
  const digest = createHash('sha256')
  for (const file of listSourceFiles(srcDir)) digest.update(normalizedBytes(file))
  for (const rel of BUILD_SCRIPT_FILES) digest.update(normalizedBytes(join(repoRoot, ...rel.split('/'))))
  return digest.digest('hex').slice(0, 8)
}
