/**
 * 国家 / 地区 → Cloudflare 机房三字码映射。
 *
 * ## 数据来源与同步说明
 *
 * 这张表与 worker-core 的 `src/data/pools.ts` 保持同源（那里用于订阅侧国家筛选）。
 * 优选器已合并进单一 CLI 包（`cfpilot`，入口是 `cfpilot scan` 子命令），
 * 不能依赖 worker-core，因此这里复制一份。
 * 修改规则：**只允许在 worker-core 改，然后同步过来**，避免两边漂移。
 */

/** 国家代码 → 机房三字码列表 */
export const COUNTRY_COLOS: Record<string, readonly string[]> = {
  CN: [
    'ACX', 'AVA', 'CAN', 'CGD', 'CGO', 'CKG', 'CSX', 'CTU', 'CZX', 'DLC', 'FOC', 'FUO', 'HAK',
    'HGH', 'HYN', 'JXG', 'KHN', 'KMG', 'KWE', 'LHW', 'LYA', 'PKX', 'SHA', 'SJW', 'SZX', 'TAO',
    'TEN', 'TNA', 'TYN', 'WUH', 'XFN', 'XIY',
  ],
  HK: ['HKG'],
  MO: ['MFM'],
  TW: ['TPE', 'KHH'],
  JP: ['NRT', 'KIX', 'CTS', 'FUK', 'OKA'],
  KR: ['ICN', 'PUS'],
  SG: ['SIN'],
  MY: ['KUL', 'JHB', 'KCH'],
  TH: ['BKK', 'CNX', 'URT'],
  VN: ['SGN', 'HAN', 'DAD'],
  ID: ['CGK', 'DPS', 'JOG', 'MLG'],
  PH: ['MNL', 'CEB', 'CGY', 'CRK'],
  IN: [
    'BOM', 'MAA', 'DEL', 'BLR', 'HYD', 'CCU', 'AMD', 'COK', 'PNQ', 'AGR', 'AIP', 'BBI', 'BDQ',
    'CJB', 'CNN', 'IXC', 'JAI', 'JRG', 'KNU', 'LUH', 'NAG', 'PAT', 'TEZ', 'UDR',
  ],
  BD: ['DAC', 'CGP'],
  LK: ['CMB'],
  NP: ['KTM'],
  PK: ['ISB', 'KHI', 'LHE'],
  BT: ['PBH'],
  MV: ['MLE'],
  KH: ['PNH'],
  LA: ['VTE'],
  BN: ['BWN'],
  MN: ['ULN'],
  KZ: ['ALA', 'AKX', 'NQZ'],
  KG: ['FRU'],
  TJ: ['DYU'],
  AZ: ['GYD', 'LLK'],
  GE: ['TBS'],
  AM: ['EVN'],
  QA: ['DOH'],
  SA: ['RUH', 'JED', 'DMM'],
  KW: ['KWI'],
  BH: ['BAH'],
  OM: ['MCT'],
  JO: ['AMM'],
  LB: ['BEY'],
  IQ: ['BGW', 'BSR', 'EBL', 'ISU', 'NJF', 'XNH'],
  IL: ['TLV', 'HFA'],
  AE: ['DXB'],
  AU: ['SYD', 'MEL', 'BNE', 'PER'],
  NZ: ['AKL'],
  US: ['LAX', 'SJC', 'SEA', 'ORD', 'DFW', 'IAD', 'EWR', 'ATL', 'MIA', 'DEN', 'PHX', 'BOS'],
  CA: ['YYZ', 'YVR', 'YYC'],
  GB: ['LHR', 'MAN'],
  DE: ['FRA', 'MUC', 'BER'],
  FR: ['CDG', 'MRS'],
  NL: ['AMS'],
  IT: ['MXP', 'FCO'],
  ES: ['MAD', 'BCN'],
  SE: ['ARN'],
  CH: ['ZRH'],
  AT: ['VIE'],
  PL: ['WAW'],
  RU: ['DME', 'SVO'],
  TR: ['IST'],
  ZA: ['JNB'],
  BR: ['GRU', 'GIG'],
  AR: ['EZE'],
  CL: ['SCL'],
  MX: ['MEX'],
}

/** 国家中文显示名 */
export const COUNTRY_NAMES: Record<string, string> = {
  CN: '中国',
  HK: '香港',
  MO: '澳门',
  TW: '台湾',
  JP: '日本',
  KR: '韩国',
  SG: '新加坡',
  MY: '马来西亚',
  TH: '泰国',
  VN: '越南',
  ID: '印尼',
  PH: '菲律宾',
  IN: '印度',
  BD: '孟加拉国',
  LK: '斯里兰卡',
  NP: '尼泊尔',
  PK: '巴基斯坦',
  BT: '不丹',
  MV: '马尔代夫',
  KH: '柬埔寨',
  LA: '老挝',
  BN: '文莱',
  MN: '蒙古',
  KZ: '哈萨克斯坦',
  KG: '吉尔吉斯斯坦',
  TJ: '塔吉克斯坦',
  AZ: '阿塞拜疆',
  GE: '格鲁吉亚',
  AM: '亚美尼亚',
  QA: '卡塔尔',
  SA: '沙特阿拉伯',
  KW: '科威特',
  BH: '巴林',
  OM: '阿曼',
  JO: '约旦',
  LB: '黎巴嫩',
  IQ: '伊拉克',
  IL: '以色列',
  AE: '阿联酋',
  AU: '澳大利亚',
  NZ: '新西兰',
  US: '美国',
  CA: '加拿大',
  GB: '英国',
  DE: '德国',
  FR: '法国',
  NL: '荷兰',
  IT: '意大利',
  ES: '西班牙',
  SE: '瑞典',
  CH: '瑞士',
  AT: '奥地利',
  PL: '波兰',
  RU: '俄罗斯',
  TR: '土耳其',
  ZA: '南非',
  BR: '巴西',
  AR: '阿根廷',
  CL: '智利',
  MX: '墨西哥',
}

/**
 * 区域分组：界面上的「亚洲组 / 美国组」按钮与 CLI 菜单、`--countries` 分组关键字共用。
 *
 * 分组是**国家代码的集合**，不是机房码集合 —— 机房码由 COUNTRY_COLOS 展开，
 * 避免两处各写一份机房表。
 *
 * 与 Go 版 `packages/desktop/internal/scan/countries.go` 的 `regionGroups` 保持同源，
 * 修改规则同 COUNTRY_COLOS：**两边必须同时改**。
 *
 * ## 亚洲组包含哪些国家
 *
 * 按地理口径取「亚洲国家」：东亚 / 东南亚 / 南亚 / 中亚 / 西亚，
 * 包括港澳台，以及 Cloudflare 当前有机房的所有亚洲国家。
 * 不含中国大陆：本工具用于跨境访问，国内机房网络不能作为优选目标。
 * 不含大洋洲（AU / NZ），也不含横跨欧亚、机房落在欧洲一侧的
 * TR（伊斯坦布尔）与 RU（莫斯科）。
 */
export const REGION_GROUPS: Record<string, readonly string[]> = {
  ASIA: ['HK', 'MO', 'TW', 'JP', 'KR', 'SG', 'MY', 'TH', 'VN', 'ID', 'PH', 'IN', 'BD', 'LK', 'NP', 'PK', 'BT', 'MV', 'KH', 'LA', 'BN', 'MN', 'KZ', 'KG', 'TJ', 'AZ', 'GE', 'AM', 'QA', 'SA', 'KW', 'BH', 'OM', 'JO', 'LB', 'IQ', 'IL', 'AE'],
  US: ['US'],
}

/** 分组关键字 → 中文名（菜单与界面文案共用） */
export const REGION_GROUP_NAMES: Record<string, string> = {
  ASIA: '亚洲组',
  US: '美国组',
}

/** 是否是分组关键字（不是国家代码） */
export function isRegionGroup(code: string): boolean {
  const key = String(code ?? '').trim().toUpperCase()
  if (!Object.prototype.hasOwnProperty.call(REGION_GROUPS, key)) return false
  // US 既是分组名也是国家码：展开结果与它自身一致，仍按分组处理
  return true
}

/** 机房三字码 → 国家代码（模块加载时构建一次） */
const coloToCountry = new Map<string, string>()
for (const [country, colos] of Object.entries(COUNTRY_COLOS)) {
  for (const colo of colos) coloToCountry.set(colo, country)
}

/** 查询机房所属国家；未知返回空串 */
export function countryOfColo(colo: string): string {
  return coloToCountry.get(colo.toUpperCase()) ?? ''
}

/**
 * IPv6 活跃段表（ip-ranges.ts 的 IPV6_PREFIX_WEIGHTS）里权重 > 0 的段
 * **实测能落到的机房**。截至 2026-11-16 只有 AMS / FRA / SIN / SJC 四个，
 * 一个东亚机房都没有。与 Go 版 `scan/ipv6ActiveColos` 保持同源，改表必须同步。
 *
 * 这是「选了 TW/JP 却扫出 FRA」的根因之一：选东亚机房时 v6 候选 100% 不可能
 * 命中筛选，只会挤占阶段二名额，并在放宽时借机混入结果。
 */
export const IPV6_ACTIVE_COLOS: ReadonlySet<string> = new Set(['AMS', 'FRA', 'SIN', 'SJC'])

/**
 * 一组机房码是否**可能**落在某个 IPv6 活跃段上。
 *
 * 与 Go 版 `scan.ColosCanUseIPv6` 逐字节对齐：空集合（未筛选）返回 true；
 * 与活跃机房无交集（如只选 TPE/NRT/ICN/HKG）返回 false，调用方据此跳过 v6。
 */
export function colosCanUseIPv6(want: ReadonlySet<string>): boolean {
  if (want.size === 0) return true
  for (const colo of want) {
    if (IPV6_ACTIVE_COLOS.has(colo.toUpperCase())) return true
  }
  return false
}

/** 把国家筛选展开成机房码集合（供 colosCanUseIPv6 使用） */
export function colosOfCountryFilter(countries: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const code of normalizeCountryFilter(countries)) {
    for (const colo of COUNTRY_COLOS[code] ?? []) out.add(colo)
  }
  // 直接传进来的机房码（normalizeCountryFilter 会归一成国家码，这里再兜底收一次）
  for (const raw of countries) {
    const code = String(raw ?? '').trim().toUpperCase()
    if (!isKnownCountry(code) && !isRegionGroup(code) && code.length === 3 && countryOfColo(code) === '') {
      out.add(code)
    }
  }
  return out
}

/** 国家代码是否受支持 */
export function isKnownCountry(code: string): boolean {
  return Object.prototype.hasOwnProperty.call(COUNTRY_COLOS, code.toUpperCase())
}

/** 全部受支持的国家代码（按定义顺序） */
export const SUPPORTED_COUNTRIES: readonly string[] = Object.keys(COUNTRY_COLOS)

/**
 * 把用户输入的国家列表规范化：大写、去重、只保留受支持的代码。
 *
 * 分组关键字（`ASIA` / `US`）在这里展开成该组的全部国家代码，
 * 所以下游拿到的永远是国家码，不需要再认识分组。
 * 同时写分组和组内国家（如 `ASIA,HK`）会自动去重。
 *
 * **兼容机房三字码**：`HKG` 会被归一到它的国家 `HK`。
 * 早前 CLI 只认国家码，`--countries HKG` 会被静默丢弃（直接跑全量），
 * 而 Go 界面用的是机房码 —— 同一个参数在两端行为不一致。
 * 现在两端都以**国家码为准**，机房码作别名兼容（Go 侧早已支持）。
 */
export function normalizeCountryFilter(input: readonly string[] | undefined): string[] {
  if (!Array.isArray(input)) return []
  const out: string[] = []
  const push = (code: string): void => {
    if (code && !out.includes(code)) out.push(code)
  }
  for (const raw of input) {
    const code = String(raw ?? '').trim().toUpperCase()
    if (!code) continue
    // 分组关键字 → 展开成组内国家（组内只含国家码，不会递归）
    if (isRegionGroup(code)) {
      for (const member of REGION_GROUPS[code] ?? []) push(String(member).toUpperCase())
      continue
    }
    if (isKnownCountry(code)) {
      push(code)
      continue
    }
    // 机房码 → 所属国家；未知码仍然丢弃（不当成「全量」以外的意外行为）
    const country = countryOfColo(code)
    if (country) push(country)
  }
  return out
}

/**
 * 机房三字码 → 城市中文名（**只用于展示**）。
 *
 * 与 worker-core 的 `src/data/pools.ts` 同源，修改规则同 `COUNTRY_COLOS`：
 * 只在 worker-core 改，然后同步到这里。
 *
 * 为什么不用离线 IP 库：Cloudflare anycast IP 的注册地与真实机房没有稳定关系，
 * 而 101 握手已经能拿到真实 colo —— 一张静态表足够，且不引入任何依赖。
 */
export const COLO_CITIES: Record<string, string> = {
  HKG: '香港', MFM: '澳门', TPE: '台北', KHH: '高雄', NRT: '东京', KIX: '大阪', CTS: '札幌',
  FUK: '福冈', OKA: '冲绳', ICN: '首尔', PUS: '釜山', SIN: '新加坡', KUL: '吉隆坡', JHB: '新山',
  KCH: '古晋', BKK: '曼谷', CNX: '清迈', URT: '素叻他尼', SGN: '胡志明市', HAN: '河内',
  DAD: '岘港', CGK: '雅加达', DPS: '登巴萨', JOG: '日惹', MLG: '玛琅', MNL: '马尼拉',
  CEB: '宿务', CGY: '卡加延德奥罗', CRK: '克拉克', BOM: '孟买', MAA: '金奈', DEL: '新德里',
  BLR: '班加罗尔', HYD: '海得拉巴', CCU: '加尔各答', AMD: '艾哈迈达巴德', COK: '科钦', PNQ: '浦那',
  AGR: '阿格拉', AIP: '贾朗达尔', BBI: '布巴内斯瓦尔', BDQ: '贾姆讷格尔', CJB: '哥印拜陀',
  CNN: '坎努尔', IXC: '昌迪加尔', JAI: '斋浦尔', JRG: '杰伊根格', KNU: '坎普尔',
  LUH: '卢迪亚纳', NAG: '那格浦尔', PAT: '巴特那', TEZ: '纳加奥恩', UDR: '乌代布尔',
  DAC: '达卡', CGP: '吉大港', CMB: '科伦坡', KTM: '加德满都', ISB: '伊斯兰堡', KHI: '卡拉奇',
  LHE: '拉合尔', PBH: '廷布', MLE: '马累', PNH: '金边', VTE: '万象', BWN: '斯里巴加湾',
  ULN: '乌兰巴托', ALA: '阿拉木图', AKX: '阿克托别', NQZ: '阿斯塔纳', FRU: '比什凯克',
  DYU: '杜尚别', GYD: '巴库', LLK: '连科兰', TBS: '第比利斯', EVN: '埃里温',
  DOH: '多哈', RUH: '利雅得', JED: '吉达', DMM: '达曼', KWI: '科威特城', BAH: '麦纳麦',
  MCT: '马斯喀特', AMM: '安曼', BEY: '贝鲁特', BGW: '巴格达', BSR: '巴士拉', EBL: '埃尔比勒',
  ISU: '苏莱曼尼亚', NJF: '纳杰夫', XNH: '纳西里耶', TLV: '特拉维夫', HFA: '海法',
  ACX: '兴义', AVA: '安顺', CAN: '广州', CGD: '常德', CGO: '郑州', CKG: '重庆', CSX: '长沙',
  CTU: '成都', CZX: '常州', DLC: '大连', FOC: '福州', FUO: '佛山', HAK: '澄迈', HGH: '绍兴',
  HYN: '台州', JXG: '嘉兴', KHN: '南昌', KMG: '昆明', KWE: '贵阳', LHW: '兰州', LYA: '洛阳',
  PKX: '北京', SHA: '上海', SJW: '衡水', SZX: '深圳', TAO: '青岛', TEN: '铜仁', TNA: '济南',
  TYN: '阳泉', WUH: '武汉', XFN: '襄阳', XIY: '宝鸡',
  SYD: '悉尼', MEL: '墨尔本', BNE: '布里斯班', PER: '珀斯', AKL: '奥克兰',
  LAX: '洛杉矶', SJC: '圣何塞', SEA: '西雅图', ORD: '芝加哥', DFW: '达拉斯', IAD: '华盛顿',
  EWR: '纽瓦克', ATL: '亚特兰大', MIA: '迈阿密', DEN: '丹佛', PHX: '凤凰城', BOS: '波士顿',
  YYZ: '多伦多', YVR: '温哥华', YYC: '卡尔加里', LHR: '伦敦', MAN: '曼彻斯特', FRA: '法兰克福',
  MUC: '慕尼黑', BER: '柏林', CDG: '巴黎', MRS: '马赛', AMS: '阿姆斯特丹', MXP: '米兰',
  FCO: '罗马', MAD: '马德里', BCN: '巴塞罗那', ARN: '斯德哥尔摩', ZRH: '苏黎世',
  VIE: '维也纳', WAW: '华沙', DME: '莫斯科', SVO: '莫斯科', IST: '伊斯坦布尔', DXB: '迪拜',
  JNB: '约翰内斯堡', GRU: '圣保罗', GIG: '里约热内卢', EZE: '布宜诺斯艾利斯',
  SCL: '圣地亚哥', MEX: '墨西哥城',
}

/** 机房城市名；未知返回空串 */
export function coloCity(colo: string): string {
  return COLO_CITIES[colo.toUpperCase()] ?? ''
}
