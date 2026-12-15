// 校验内核源码哈希的稳定性与正确性。
//
// ## 为什么需要（2026-10-27 用户反馈）
//
// 用户点「检查状态」永远显示「已是最新」，即使我改了面板 UI。
//
// 根因：`buildVersion()` 计算源码哈希时**包含了 `ui/panel.generated.ts`**——
// 那是 `panel.html` 压缩后的构建中间产物，每次构建都会重新生成。
//
// 于是形成死循环：
//   1. 构建开始 → 算哈希（用的是**上一次**的 generated）→ 得到旧值 A
//   2. 构建过程 → 重新生成 generated
//   3. 下次构建 → 哈希纳入新的 generated → 得到新值 B
//   4. 再下次 → 又变回 A ...
//
// 结果：改了面板 HTML 后版本号不变（永远滞后一次），
// 用户点「检查状态」看不到可更新，订阅也拿不到新面板。
//
// 正确做法：源码哈希只覆盖**人手写的文件**，排除 `.generated.ts`。

import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { listSourceFiles, sourceHash, kernelFingerprint, BUILD_SCRIPT_FILES } from '../packages/worker-core/scripts/build-version.mjs'
import { CURRENT_FORMAT, extractBuild } from './kernel-build-id.mjs'

const SRC = resolve('packages/worker-core/src')
const REPO_ROOT = resolve('.')

/** 复算源码哈希；算法与 build.mjs 共用 build-version.mjs，避免两处漂移。 */
function computeHash(includeGenerated) {
  return { hash: sourceHash(SRC, { includeGenerated }), files: listSourceFiles(SRC, { includeGenerated }) }
}

let bad = 0
function check(name, ok, detail) {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —— ' + detail : ''}`)
  if (!ok) bad++
}

console.log('=== 内核源码哈希校验 ===\n')

// 1) 哈希实现必须排除 .generated.ts，并且构建与校验共用同一份
const buildSrc = readFileSync('packages/worker-core/scripts/build.mjs', 'utf8')
const hashImpl = readFileSync('packages/worker-core/scripts/build-version.mjs', 'utf8')
check(
  '哈希实现排除 .generated.ts',
  buildSrc.includes('build-version.mjs') && hashImpl.includes('.generated.ts'),
  '源码哈希不能包含构建中间产物'
)

// 2) 两个哈希必须不同（说明排除生效了）
const withGen = computeHash(true)
const withoutGen = computeHash(false)

check(
  '排除 generated 后哈希不同',
  withGen.hash !== withoutGen.hash,
  `含=${withGen.hash} 不含=${withoutGen.hash}`
)

// 3) 排除后不应残留 generated 文件
const genFiles = withoutGen.files.filter((f) => /\.generated\.ts$/.test(f))
check('排除后文件列表无 generated', genFiles.length === 0, `参与哈希 ${withoutGen.files.length} 个文件`)

// 4) 相同的两次计算必须一致（稳定性）
const again = computeHash(false)
check('重复计算哈希一致', withoutGen.hash === again.hash, '同一份源码应得到同一版本号')

// 5) 指纹必须与换行无关：同一份源码在 CRLF / LF 工作区要算出同一个值
//
// Windows 工作区常把个别文件存成 CRLF。按原始字节哈希会让同一份源码得到两个指纹：
// 本地构建的内置锚点与 CI 发布的内核永远对不上，用户每次升级应用都要先看一次「内核更新」。
const probe = mkdtempSync(join(tmpdir(), 'cfpilot-fp-'))
try {
  writeFileSync(join(probe, 'a.ts'), 'const x = 1\nconst y = 2\n')
  writeFileSync(join(probe, 'b.ts'), 'const z = 3\r\n')
  const crlfHash = sourceHash(probe)
  writeFileSync(join(probe, 'b.ts'), 'const z = 3\n')
  check('指纹与换行无关', crlfHash === sourceHash(probe), `CRLF=${crlfHash}`)
} finally {
  rmSync(probe, { recursive: true, force: true })
}

// 5b) 构建脚本必须进指纹：改了 obfuscate.mjs 这类脚本，build 必须跟着变。
//
// 2026-12-15 事故：脱敏脚本改了（修 mode 行丢失），产物变了，但 build 没变，
// 工具端比 build 认为线上已是最新，已部署实例永远不被提示更新。
const fpWithScripts = kernelFingerprint(REPO_ROOT, SRC)
check(
  '构建脚本纳入指纹',
  BUILD_SCRIPT_FILES.length > 0 && BUILD_SCRIPT_FILES.every((rel) => existsSync(join(REPO_ROOT, ...rel.split('/')))),
  `纳入 ${BUILD_SCRIPT_FILES.length} 个构建脚本`
)
// 指纹必须与「只哈希源码」不同 —— 证明构建脚本确实参与了哈希
check('构建脚本改变指纹', fpWithScripts !== sourceHash(SRC), `含脚本=${fpWithScripts} 仅源码=${sourceHash(SRC)}`)
// 指纹与换行无关（构建脚本同样按 LF 归一）：重复计算一致
check('指纹重复计算一致', fpWithScripts === kernelFingerprint(REPO_ROOT, SRC))

// 6) 关键源文件必须在哈希范围内
const mustInclude = ['api.ts', 'config.ts', 'ui/panel.html', 'routes/control.ts']
for (const rel of mustInclude) {
  const hit = withoutGen.files.some((f) => f.endsWith(rel.replace(/\//g, '\\')) || f.endsWith(rel))
  check(`哈希包含 ${rel}`, hit)
}

//
// 指纹解析口径必须与产物格式一致
//
// 2026-12-08 事故：指纹从 `<git短hash>-<内容哈希>` 改成 `src<内容哈希>` 后，
// 内核发布工作流与 CLI / 桌面服务端仍只认旧格式。工作流从 control.js 提取到空串，
// Release Kernel 直接失败 —— 而本地 verify 完全没拦住，因为三处解析点各写一份正则。
// 现在格式只在 scripts/kernel-build-id.mjs 定义，下面静态校验所有解析点都认它。
const EXTRACTORS = [
  ['scripts/kernel-build-id.mjs', '唯一口径'],
  ['packages/cli/scripts/sync-asset.mjs', 'CLI 资产同步'],
  ['packages/cli/src/deploy/kernel-remote.ts', 'CLI 远程内核'],
  ['packages/desktop/internal/server/build_version.go', '桌面部署清单'],
  ['packages/desktop/internal/kernel/kernel.go', '桌面内核比对'],
]
for (const [file, who] of EXTRACTORS) {
  const text = readFileSync(file, 'utf8')
  check(`${who} 认当前指纹格式`, text.includes('src[0-9a-z]{4,16}'), file)
}

// 发布工作流必须复用仓库脚本，不许再留第二份正则（漏改就是发布失败）
const wf = readFileSync('.github/workflows/release-kernel.yml', 'utf8')
check('发布工作流调用 kernel-manifest.mjs', wf.includes('scripts/kernel-manifest.mjs'))
check('发布工作流无内联旧正则', !/\[0-9a-f\]\{7,10\}/.test(wf), '指纹正则只留一份')

// 真实产物：提取结果必须等于内置锚点（verify 先跑 build，这里产物已就位）
const distControl = 'packages/worker-core/dist/control.js'
if (existsSync(distControl)) {
  const build = extractBuild(readFileSync(distControl, 'utf8'))
  check('产物指纹可提取', build.length > 0, build || '(空)')
  check('产物指纹是当前格式', CURRENT_FORMAT.test(build), `期望 src+内容哈希，实际 ${build || '(空)'}`)
  const anchorPath = 'packages/cli/assets/cfpilot-kernel-VERSION'
  if (existsSync(anchorPath)) {
    const anchor = JSON.parse(readFileSync(anchorPath, 'utf8'))
    check('内置锚点指纹与产物一致', anchor.build === build, `锚点=${anchor.build} 产物=${build}`)
  }
} else {
  console.log(`SKIP  产物指纹校验 —— ${distControl} 不存在（未构建）`)
}

console.log(
  bad === 0
    ? '\n全部通过：源码哈希稳定，内置锚点与产物指纹一致，所有解析点都认当前格式。'
    : `\n${bad} 项失败 —— 指纹口径不一致会让内核发布失败或反复提示更新。`
)
process.exit(bad ? 1 : 0)
