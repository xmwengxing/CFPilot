// 内核构建指纹（BUILD_VERSION）的唯一解析口径。
//
// 产物里的形式：`var BUILD_VERSION = "src3002d279"`。
// 当前格式由 packages/worker-core/scripts/build.mjs 的 buildVersion() 决定：
//   `src` + 内核源码内容 SHA256 的前 8 位（只覆盖人写的 .ts / .html）。
// 早期格式是 `<git短hash>-<内容哈希>`，更早是 12 位纯数字时间戳；两者保留兼容，
// 因为线上可能还跑着旧产物 —— 读不到指纹会被当成「未知」，判定就会反复提示更新。
//
// ⚠️ 所有解析点必须与此处同口径：
//   packages/cli/scripts/sync-asset.mjs
//   packages/cli/src/deploy/kernel-remote.ts
//   packages/desktop/internal/server/build_version.go
//   packages/desktop/internal/kernel/kernel.go
//   scripts/kernel-manifest.mjs（内核发布工作流调用）
// scripts/check-build-version.mjs 会静态校验它们都认当前格式。

/** 当前格式：src + 4~16 位 [0-9a-z]。 */
export const CURRENT_FORMAT = /^src[0-9a-z]{4,16}$/

/** 解析顺序：当前格式优先，再回退旧格式。 */
export const BUILD_PATTERNS = [
  /["'](src[0-9a-z]{4,16})["']/,
  /["']([0-9a-f]{7,10}-(?:[0-9a-f]{4,16}|[0-9]{12}))["']/,
  /["'](\d{10,14})["']/,
]

/** 从产物源码里提取构建指纹；读不到返回空串。 */
export function extractBuild(source) {
  for (const re of BUILD_PATTERNS) {
    const m = re.exec(source)
    if (m?.[1]) return m[1]
  }
  return ''
}
