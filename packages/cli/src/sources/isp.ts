/**
 * 数据源的运营商标签。
 *
 * ## 为什么要标
 *
 * 同一个入口 IP 对电信、联通、移动的路由完全不同：某条源在联通线路上
 * 命中率高，不代表电信线路也能用。内置清单里本来就有按运营商分的源
 * （MJZ 联通 / MJZ 电信 / SS 移动、按运营商随机的 API），但清单只有
 * id / 名称 / URL 三个字段，取样时无从得知哪条是给谁测的。
 *
 * 这里把标签做成**静态常量**（由 scripts/gen-builtin-sources.mjs 生成），
 * 不写进 external-sources.json：那份文件有 schema，且 CLI 与 Go 桌面版
 * 逐字节对齐，加字段要连带迁移；而标签不随用户改动，随版本走就够了。
 *
 * 标签只影响「从本地池取样时先取谁」，不改变候选的可用性判断 ——
 * 其它运营商的源照样能补足名额，只是排在后面。
 */
import { BUILTIN_SOURCE_ISP_JSON } from './builtin.generated'

/** 具体运营商；`all` = 中性（三网通用 / 来源未标注） */
export type SourceIspPreference = 'ct' | 'cu' | 'cm' | 'all'

let builtinCache: Record<string, string> | null = null

function builtinMap(): Record<string, string> {
  if (builtinCache === null) {
    try {
      builtinCache = JSON.parse(BUILTIN_SOURCE_ISP_JSON) as Record<string, string>
    } catch {
      // 生成物损坏不该让取样崩掉：退化成「所有源都是中性」
      builtinCache = {}
    }
  }
  return builtinCache
}

/** 内置来源的运营商标签；未标注返回 `all`。 */
export function builtinSourceIsp(id: string): SourceIspPreference {
  const raw = builtinMap()[id]
  return raw === 'ct' || raw === 'cu' || raw === 'cm' ? raw : 'all'
}

/**
 * 用户自建来源的启发式标签。
 *
 * 只认**独立词元**：`my-ct-ips`、`联通优选` 能认出来，
 * `bestcf-cmliu` 这种人名里的 `cm` 不会被误判成移动。
 */
const TOKENS: ReadonlyArray<[SourceIspPreference, RegExp]> = [
  ['ct', /(^|[-_\s])ct([-_\s]|$)|ctcc|telecom|电信/],
  ['cu', /(^|[-_\s])cu([-_\s]|$)|cucc|unicom|联通/],
  ['cm', /(^|[-_\s])cm([-_\s]|$)|cmcc|移动/],
]

/** 来源的运营商标签：先查内置表，再用 id / 名称的启发式兜底。 */
export function sourceIsp(id: string, name = ''): SourceIspPreference {
  const builtin = builtinSourceIsp(id)
  if (builtin !== 'all') return builtin
  const haystack = `${id} ${name}`.toLowerCase()
  for (const [isp, pattern] of TOKENS) {
    if (pattern.test(haystack)) return isp
  }
  return 'all'
}

/** `--isp` 取值归一化：ct / cu / cm 之外一律视为不偏好。 */
export function ispFromFlag(raw: string | undefined): SourceIspPreference {
  const value = (raw ?? '').trim().toLowerCase()
  return value === 'ct' || value === 'cu' || value === 'cm' ? value : 'all'
}
