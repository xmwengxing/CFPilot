/**
 * 少量跨模块共享的配置归一化。
 *
 * 放在这里而不是 config.ts：config-validate 是纯校验入口，不应该为了
 * 一个枚举把 KV / Store 整条依赖链拖进来。
 */
import { isIpv6 } from './protocols/address'

/**
 * 客户端 TLS 指纹：mihomo `client-fingerprint` 与 sing-box
 * `tls.utls.fingerprint` 的**交集**。
 *
 * sing-box 还认 `randomized`，但 mihomo 不支持；这个字段同时下发给两种
 * 客户端，放进来会让其中一侧整份配置失败，所以只保留两边都认的值。
 */
export const CLIENT_FINGERPRINTS = [
  'chrome',
  'firefox',
  'safari',
  'ios',
  'android',
  'edge',
  '360',
  'qq',
  'random',
] as const

const CLIENT_FINGERPRINT_SET = new Set<string>(CLIENT_FINGERPRINTS)

/**
 * 归一化指纹名。
 *
 * - `undefined` / `null` → fallback
 * - 空串 → 空串（显式「不伪装」）
 * - 枚举外的值 → fallback（防御 KV / 环境变量里的历史脏值）
 */
export function normalizeClientFingerprint(value: unknown, fallback = ''): string {
  if (value === undefined || value === null) return fallback
  const text = String(value).trim().toLowerCase()
  if (text === '') return ''
  return CLIENT_FINGERPRINT_SET.has(text) ? text : fallback
}

/**
 * NAT64 前缀归一化。
 *
 * `nat64Address()` 的写法是 `<prefix>::<high>:<low>`，因此前缀必须
 * **以 `::` 结尾**；`/96` 后缀是用户从文档里抄来的常见写法，这里剥掉。
 * 其它形态（IPv4、完整 IPv6、非 /96）一律视为未配置 —— 宁可回退直连，
 * 也不要把一个拼接出来必然非法的地址交给 `connect()`。
 */
export function normalizeNat64(value: unknown): string {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return ''
  const base = text.replace(/\/96$/, '').trim()
  if (!isIpv6(base) || !base.endsWith('::') || base === '::') return ''
  return base
}
