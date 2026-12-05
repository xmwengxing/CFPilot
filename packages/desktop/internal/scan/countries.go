package scan

import "strings"

// countryColos 国家代码 → 该国的 Cloudflare 机房三字码。
//
// 与 CLI 版 packages/cli/src/scan/countries.ts 的 COUNTRY_COLOS 保持一致。
var countryColos = map[string][]string{
	"CN": {
		"ACX", "AVA", "CAN", "CGD", "CGO", "CKG", "CSX", "CTU", "CZX", "DLC", "FOC", "FUO",
		"HAK", "HGH", "HYN", "JXG", "KHN", "KMG", "KWE", "LHW", "LYA", "PKX", "SHA", "SJW",
		"SZX", "TAO", "TEN", "TNA", "TYN", "WUH", "XFN", "XIY",
	},
	"HK": {"HKG"},
	"MO": {"MFM"},
	"TW": {"TPE", "KHH"},
	"JP": {"NRT", "KIX", "CTS", "FUK", "OKA"},
	"KR": {"ICN", "PUS"},
	"SG": {"SIN"},
	"MY": {"KUL", "JHB", "KCH"},
	"TH": {"BKK", "CNX", "URT"},
	"VN": {"SGN", "HAN", "DAD"},
	"ID": {"CGK", "DPS", "JOG", "MLG"},
	"PH": {"MNL", "CEB", "CGY", "CRK"},
	"IN": {
		"BOM", "MAA", "DEL", "BLR", "HYD", "CCU", "AMD", "COK", "PNQ", "AGR", "AIP", "BBI",
		"BDQ", "CJB", "CNN", "IXC", "JAI", "JRG", "KNU", "LUH", "NAG", "PAT", "TEZ", "UDR",
	},
	"BD": {"DAC", "CGP"},
	"LK": {"CMB"},
	"NP": {"KTM"},
	"PK": {"ISB", "KHI", "LHE"},
	"BT": {"PBH"},
	"MV": {"MLE"},
	"KH": {"PNH"},
	"LA": {"VTE"},
	"BN": {"BWN"},
	"MN": {"ULN"},
	"KZ": {"ALA", "AKX", "NQZ"},
	"KG": {"FRU"},
	"TJ": {"DYU"},
	"AZ": {"GYD", "LLK"},
	"GE": {"TBS"},
	"AM": {"EVN"},
	"QA": {"DOH"},
	"SA": {"RUH", "JED", "DMM"},
	"KW": {"KWI"},
	"BH": {"BAH"},
	"OM": {"MCT"},
	"JO": {"AMM"},
	"LB": {"BEY"},
	"IQ": {"BGW", "BSR", "EBL", "ISU", "NJF", "XNH"},
	"IL": {"TLV", "HFA"},
	"AE": {"DXB"},
	"AU": {"SYD", "MEL", "BNE", "PER"},
	"NZ": {"AKL"},
	"US": {"LAX", "SJC", "SEA", "ORD", "DFW", "IAD", "EWR", "ATL", "MIA", "DEN", "PHX", "BOS"},
	"CA": {"YYZ", "YVR", "YYC"},
	"GB": {"LHR", "MAN"},
	"DE": {"FRA", "MUC", "BER"},
	"FR": {"CDG", "MRS"},
	"NL": {"AMS"},
	"IT": {"MXP", "FCO"},
	"ES": {"MAD", "BCN"},
	"SE": {"ARN"},
	"CH": {"ZRH"},
	"AT": {"VIE"},
	"PL": {"WAW"},
	"RU": {"DME", "SVO"},
	"TR": {"IST"},
	"ZA": {"JNB"},
	"BR": {"GRU", "GIG"},
	"AR": {"EZE"},
	"CL": {"SCL"},
	"MX": {"MEX"},
}

// regionGroups 分组关键字 → 该组包含的国家代码。
//
// 与 CLI 版 packages/cli/src/scan/countries.ts 的 REGION_GROUPS 同步：
// 分组存国家码，机房码由 countryColos 展开，避免两处各写一份机房表。
//
// 亚洲组按地理口径取「亚洲国家」（东亚 / 东南亚 / 南亚 / 中亚 / 西亚），
// 包括港澳台，以及 Cloudflare 当前有机房的所有亚洲国家。
// 不含中国大陆：本工具用于跨境访问，国内机房网络不能作为优选目标。
// 不含大洋洲（AU / NZ），也不含横跨欧亚、机房在欧洲一侧的 TR / RU。
var regionGroups = map[string][]string{
	"ASIA": {
		"HK", "MO", "TW", "JP", "KR", "SG", "MY", "TH", "VN", "ID", "PH", "IN",
		"BD", "LK", "NP", "PK", "BT", "MV", "KH", "LA", "BN", "MN", "KZ", "KG", "TJ",
		"AZ", "GE", "AM", "QA", "SA", "KW", "BH", "OM", "JO", "LB", "IQ", "IL", "AE",
	},
	"US": {"US"},
}

// regionGroupOrder 分组输出顺序（与界面按钮一致：亚洲组在前）。
var regionGroupOrder = []string{"ASIA", "US"}

// RegionGroupColos 返回分组名 → 该组的全部机房三字码（按 countryColos 定义顺序）。
//
// 界面的「亚洲组 / 美国组」按钮拿它选中对应的机房码；
// 分组名未知时返回空（界面据此把按钮置灰，而不是乱选）。
func RegionGroupColos(name string) []string {
	countries, ok := regionGroups[strings.ToUpper(strings.TrimSpace(name))]
	if !ok {
		return nil
	}
	out := make([]string, 0, 16)
	seen := make(map[string]bool, 16)
	for _, country := range countries {
		for _, colo := range countryColos[country] {
			if seen[colo] {
				continue
			}
			seen[colo] = true
			out = append(out, colo)
		}
	}
	return out
}

// RegionGroupNames 返回全部分组名（按界面按钮的顺序）。
func RegionGroupNames() []string {
	out := make([]string, len(regionGroupOrder))
	copy(out, regionGroupOrder)
	return out
}

// RegionGroupCountries 返回分组包含的国家代码（界面弹窗按国家勾选时用）。
//
// 分组内部只存国家码，机房码由 CountryColosOf 展开 ——
// 与 RegionGroupColos 是同一份数据的两个视图。
func RegionGroupCountries(name string) []string {
	countries, ok := regionGroups[strings.ToUpper(strings.TrimSpace(name))]
	if !ok {
		return nil
	}
	out := make([]string, len(countries))
	copy(out, countries)
	return out
}

// coloToCountry 机房三字码 → 国家代码（模块加载时构建一次）。
var coloToCountry = func() map[string]string {
	out := make(map[string]string)
	for country, colos := range countryColos {
		for _, c := range colos {
			out[c] = country
		}
	}
	return out
}()

// CountryOfColo 返回机房所属国家代码；未知返回空串。
func CountryOfColo(colo string) string {
	return coloToCountry[strings.ToUpper(strings.TrimSpace(colo))]
}

// IsKnownCountry 判断国家代码是否受支持。
func IsKnownCountry(code string) bool {
	_, ok := countryColos[strings.ToUpper(strings.TrimSpace(code))]
	return ok
}

// SupportedCountries 返回全部受支持的国家代码（按定义顺序）。
func SupportedCountries() []string {
	out := make([]string, 0, len(countryColos))
	for c := range countryColos {
		out = append(out, c)
	}
	// map 遍历顺序随机，按字典序输出保证稳定
	sortStrings(out)
	return out
}

// sortStrings 简单字符串排序（避免为一个排序引入 sort 包到本文件）。
func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

// ExpandCountryFilter 把用户输入的筛选条件展开成「要匹配的机房集合」。
//
// ## 为什么同时接受国家代码与机房代码
//
// CLI 版（权威实现）用**国家代码**（US、JP、HK…），
// 而 Go 版的图形界面一直用**机房代码**（LAX、NRT、HKG…）——
// 后者更细粒度（可以精确要「洛杉矶」而不是整个美国）。
//
// 两边语义不同会导致同一份脚本在 CLI 与桌面版上结果不一致，
// 违反 AGENTS.md §2.2「行为必须一致」的要求。
//
// 所以这里**三种都接受**：
//   - 分组关键字（ASIA / US）→ 展开成该组全部国家 → 再展开成机房
//   - 国家代码 → 展开成该国的全部机房
//   - 机房代码 → 直接匹配该机房
//
// 这样既不破坏界面现有的行为，也让 Go 版与 CLI 语义一致。
//
// 对应 CLI 版 packages/cli/src/scan/countries.ts 的 normalizeCountryFilter。
func ExpandCountryFilter(input []string) map[string]bool {
	out := make(map[string]bool, len(input))
	for _, raw := range input {
		code := strings.ToUpper(strings.TrimSpace(raw))
		if code == "" {
			continue
		}
		if members, ok := regionGroups[code]; ok {
			// 分组 → 组内国家 → 机房（组内只含国家码，不会递归）
			for _, country := range members {
				for _, c := range countryColos[country] {
					out[c] = true
				}
			}
			continue
		}
		if colos, ok := countryColos[code]; ok {
			// 国家代码 → 该国全部机房
			for _, c := range colos {
				out[c] = true
			}
			continue
		}
		// 机房代码 → 直接匹配
		out[code] = true
	}
	return out
}

// countryNames 国家代码 → 中文名（与 CLI 版 countries.ts 的 COUNTRY_NAMES 一致）。
var countryNames = map[string]string{
	"HK": "香港", "TW": "台湾", "JP": "日本", "KR": "韩国", "SG": "新加坡",
	"MY": "马来西亚", "TH": "泰国", "VN": "越南", "ID": "印尼", "PH": "菲律宾",
	"IN": "印度", "AU": "澳大利亚", "NZ": "新西兰", "US": "美国", "CA": "加拿大",
	"GB": "英国", "DE": "德国", "FR": "法国", "NL": "荷兰", "IT": "意大利",
	"ES": "西班牙", "SE": "瑞典", "CH": "瑞士", "AT": "奥地利", "PL": "波兰",
	"RU": "俄罗斯", "TR": "土耳其", "AE": "阿联酋", "IL": "以色列", "ZA": "南非",
	"BR": "巴西", "AR": "阿根廷", "CL": "智利", "MX": "墨西哥",
}

// CountryColosOf 返回该国家的机房三字码列表。
func CountryColosOf(country string) []string {
	colos, ok := countryColos[strings.ToUpper(strings.TrimSpace(country))]
	if !ok {
		return nil
	}
	out := make([]string, len(colos))
	copy(out, colos)
	return out
}

// CountryNameOf 返回国家中文名；未知返回空串。
func CountryNameOf(country string) string {
	return countryNames[strings.ToUpper(strings.TrimSpace(country))]
}

// ipv6ActiveColos 是 IPv6 活跃段表（ipranges.go 的 ipv6PrefixWeights）里权重 > 0 的段
// **实测能落到的机房**。截至 2026-11-16，这份表只有：
//
//	2606:4700:3035/3037/3030 → AMS
//	2606:4700:10 / 20        → FRA
//	2a06:98c1:3100           → SIN
//	2606:4700:: / 1          → SJC
//
// 即 IPv6 候选只会落在 AMS / FRA / SIN / SJC 四个机房 —— 一个东亚机房都没有。
//
// ⚠️ 这是「选了 TW/JP 却扫出一堆 FRA」的根因之一：选东亚国家时，IPv6 段
// 从物理上就不可能命中 TPE/NRT，却被当成候选送进阶段二；一旦东亚 v4 候选
// 一个都没通过，放宽逻辑就会把这些 FRA/AMS 的 IPv6 节点当成结果返回。
//
// 维护约定：改 ipv6PrefixWeights 的权重 > 0 段时，**必须同步这里**。
// 判据宁可保守：多列一个机房只会少跳一次 v6，漏列一个才可能把噪音放进来。
var ipv6ActiveColos = map[string]bool{
	"AMS": true, "FRA": true, "SIN": true, "SJC": true,
}

// IPv6ActiveColos 返回 IPv6 活跃段的实测机房集合（副本，避免调用方改动全局表）。
func IPv6ActiveColos() map[string]bool {
	out := make(map[string]bool, len(ipv6ActiveColos))
	for colo := range ipv6ActiveColos {
		out[colo] = true
	}
	return out
}

// ColosCanUseIPv6 判断一组机房码是否**可能**落在某个 IPv6 活跃段上。
//
// 只要所选机房与 ipv6ActiveColos 有交集，就保留 IPv6 采样（用户可能真的
// 要 AMS/FRA/SIN/SJC 的节点）；完全没有交集（如只选 TPE/NRT/ICN/HKG），
// IPv6 就是纯噪音 —— 它永远不可能命中筛选，只会在放宽时混进来。
//
// 入参是**机房码集合**（来自 ExpandCountryFilter），空集合视为「未筛选」，
// 返回 true（不过滤，保持默认行为）。
func ColosCanUseIPv6(want map[string]bool) bool {
	if len(want) == 0 {
		return true
	}
	for colo := range want {
		if ipv6ActiveColos[strings.ToUpper(colo)] {
			return true
		}
	}
	return false
}

// countryContinent 国家代码 → 大洲分组（界面国家弹窗的分节标题）。
//
// 与 regionGroups 的分工：
//   - regionGroups 只有「亚洲组 / 美国组」两个**筛选快捷方式**；
//   - countryContinent 覆盖**全部**受支持国家，只用于展示分组。
//
// 两者不能合并：筛选组的「美国组」只含 US，而展示分组里 US 与 CA/BR 同属美洲。
var countryContinent = map[string]string{
	"CN": "ASIA", "HK": "ASIA", "MO": "ASIA", "TW": "ASIA", "JP": "ASIA",
	"KR": "ASIA", "SG": "ASIA", "MY": "ASIA", "TH": "ASIA", "VN": "ASIA",
	"ID": "ASIA", "PH": "ASIA", "IN": "ASIA", "BD": "ASIA", "LK": "ASIA",
	"NP": "ASIA", "PK": "ASIA", "BT": "ASIA", "MV": "ASIA", "KH": "ASIA",
	"LA": "ASIA", "BN": "ASIA", "MN": "ASIA", "KZ": "ASIA", "KG": "ASIA",
	"TJ": "ASIA", "AZ": "ASIA", "GE": "ASIA", "AM": "ASIA", "QA": "ASIA",
	"SA": "ASIA", "KW": "ASIA", "BH": "ASIA", "OM": "ASIA", "JO": "ASIA",
	"LB": "ASIA", "IQ": "ASIA", "IL": "ASIA", "AE": "ASIA",
	"US": "AMERICAS", "CA": "AMERICAS", "BR": "AMERICAS", "AR": "AMERICAS",
	"CL": "AMERICAS", "MX": "AMERICAS",
	"GB": "EUROPE", "DE": "EUROPE", "FR": "EUROPE", "NL": "EUROPE",
	"IT": "EUROPE", "ES": "EUROPE", "SE": "EUROPE", "CH": "EUROPE",
	"AT": "EUROPE", "PL": "EUROPE", "RU": "EUROPE", "TR": "EUROPE",
	"AU": "OCEANIA", "NZ": "OCEANIA",
	"ZA": "AFRICA",
}

// ContinentOf 返回国家所属大洲分组；未知返回 OTHER。
func ContinentOf(country string) string {
	if group, ok := countryContinent[strings.ToUpper(strings.TrimSpace(country))]; ok {
		return group
	}
	return "OTHER"
}

// coloNames 机房三字码 → 中文名。
//
// 界面地区下拉用这个（比「LAX（美国）」可读）。
// 只覆盖常见机房，未列出的按国家名兜底。
var coloNames = map[string]string{
	"ACX": "兴义", "AVA": "安顺", "CAN": "广州", "CGD": "常德",
	"CGO": "郑州", "CKG": "重庆", "CSX": "长沙", "CTU": "成都",
	"CZX": "常州", "DLC": "大连", "FOC": "福州", "FUO": "佛山",
	"HAK": "澄迈", "HGH": "绍兴", "HYN": "台州", "JXG": "嘉兴",
	"KHN": "南昌", "KMG": "昆明", "KWE": "贵阳", "LHW": "兰州",
	"LYA": "洛阳", "PKX": "北京", "SHA": "上海", "SJW": "衡水",
	"SZX": "深圳", "TAO": "青岛", "TEN": "铜仁", "TNA": "济南",
	"TYN": "阳泉", "WUH": "武汉", "XFN": "襄阳", "XIY": "宝鸡",
	"HKG": "香港", "MFM": "澳门", "TPE": "台北", "KHH": "高雄",
	"NRT": "东京", "KIX": "大阪", "CTS": "札幌", "FUK": "福冈", "OKA": "冲绳",
	"ICN": "首尔", "PUS": "釜山", "SIN": "新加坡",
	"KUL": "吉隆坡", "JHB": "新山", "KCH": "古晋",
	"BKK": "曼谷", "CNX": "清迈", "URT": "素叻他尼",
	"SGN": "胡志明", "HAN": "河内", "DAD": "岘港",
	"CGK": "雅加达", "DPS": "巴厘", "JOG": "日惹", "MLG": "玛琅",
	"MNL": "马尼拉", "CEB": "宿务", "CGY": "卡加延德奥罗", "CRK": "克拉克",
	"BOM": "孟买", "MAA": "钦奈", "DEL": "德里", "BLR": "班加罗尔",
	"HYD": "海得拉巴", "CCU": "加尔各答", "AMD": "艾哈迈达巴德", "COK": "科钦",
	"PNQ": "浦那", "AGR": "阿格拉", "AIP": "贾朗达尔", "BBI": "布巴内斯瓦尔",
	"BDQ": "贾姆讷格尔", "CJB": "哥印拜陀", "CNN": "坎努尔",
	"IXC": "昌迪加尔", "JAI": "斋浦尔", "JRG": "杰伊根格", "KNU": "坎普尔",
	"LUH": "卢迪亚纳", "NAG": "那格浦尔", "PAT": "巴特那", "TEZ": "纳加奥恩",
	"UDR": "乌代布尔",
	"DAC": "达卡", "CGP": "吉大港", "CMB": "科伦坡", "KTM": "加德满都",
	"ISB": "伊斯兰堡", "KHI": "卡拉奇", "LHE": "拉合尔", "PBH": "廷布",
	"MLE": "马累", "PNH": "金边", "VTE": "万象", "BWN": "斯里巴加湾",
	"ULN": "乌兰巴托", "ALA": "阿拉木图", "AKX": "阿克托别", "NQZ": "阿斯塔纳",
	"FRU": "比什凯克", "DYU": "杜尚别", "GYD": "巴库", "LLK": "连科兰",
	"TBS": "第比利斯", "EVN": "埃里温",
	"DOH": "多哈", "RUH": "利雅得", "JED": "吉达", "DMM": "达曼",
	"KWI": "科威特城", "BAH": "麦纳麦", "MCT": "马斯喀特", "AMM": "安曼",
	"BEY": "贝鲁特", "BGW": "巴格达", "BSR": "巴士拉", "EBL": "埃尔比勒",
	"ISU": "苏莱曼尼亚", "NJF": "纳杰夫", "XNH": "纳西里耶",
	"TLV": "特拉维夫", "HFA": "海法", "DXB": "迪拜",
	"SYD": "悉尼", "MEL": "墨尔本", "BNE": "布里斯班", "PER": "珀斯",
	"AKL": "奥克兰",
	"LAX": "洛杉矶", "SJC": "圣何塞", "SEA": "西雅图", "ORD": "芝加哥",
	"DFW": "达拉斯", "IAD": "华盛顿", "EWR": "纽瓦克", "ATL": "亚特兰大",
	"MIA": "迈阿密", "DEN": "丹佛", "PHX": "凤凰城", "BOS": "波士顿",
	"YYZ": "多伦多", "YVR": "温哥华", "YYC": "卡尔加里",
	"LHR": "伦敦", "MAN": "曼彻斯特",
	"AMS": "阿姆斯特丹", "FRA": "法兰克福", "MUC": "慕尼黑", "BER": "柏林",
	"CDG": "巴黎", "MRS": "马赛", "MAD": "马德里", "BCN": "巴塞罗那",
	"MXP": "米兰", "FCO": "罗马", "ARN": "斯德哥尔摩", "ZRH": "苏黎世",
	"VIE": "维也纳", "WAW": "华沙", "DME": "莫斯科", "SVO": "莫斯科",
	"IST": "伊斯坦布尔",
	"JNB": "约翰内斯堡", "GRU": "圣保罗", "GIG": "里约热内卢",
	"EZE": "布宜诺斯艾利斯", "SCL": "圣地亚哥", "MEX": "墨西哥城",
}

// ColoNameOf 返回机房中文名；未知则回落到国家名。
func ColoNameOf(colo string) string {
	code := strings.ToUpper(strings.TrimSpace(colo))
	if n, ok := coloNames[code]; ok {
		return n
	}
	return CountryNameOf(CountryOfColo(code))
}
