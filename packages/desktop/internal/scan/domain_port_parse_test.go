package scan

// 优选 IP 解析器必须容错 AGENTS.md 铁律 6 的形态，
// 内置清单「域名·精选迷你版」等大量使用 `域名:端口#备注`：
//
//	www.decathlon.com:443#企业域名 | 迪卡侬
//
// 这些域名候选在「数据源页测试」里也应被计入，否则清单明明有十几条，
// 却只报出 2 条（仅 IP 行），优选候选池被无声砍掉一大半。

import "testing"

func TestParseCandidateListDomainWithPort(t *testing.T) {
	line := "www.decathlon.com:443#企业域名 | 迪卡侬"
	got := ParseCandidateList(line)
	if len(got) != 1 || got[0] != "www.decathlon.com" {
		t.Fatalf("域名:端口#备注 应解析出域名，实际 %v", got)
	}
}

func TestParseCandidateListMiniListRealShape(t *testing.T) {
	text := `162.159.198.1:8443#▼ 精选域名 迷你版 | 优选网BestCF.pages.dev
162.159.198.1:443#官方入口 | MASQUE
www.decathlon.com:443#企业域名 | 迪卡侬
www.asda.com:443#企业域名 | 阿斯达
serviceshub.samsclub.com:443#企业域名 | 山姆会员
skk.moe:443#大佬维护 | Sukka
cloudflare.182682.xyz:443#大佬维护 | WeTest
162.159.197.1:8443#▲ 精选域名 | 8-3
`
	got := ParseCandidateList(text)
	// 期望：2 个 IP + 5 个域名，去重后 IP 有 162.159.198.1 / 162.159.197.1
	if len(got) < 7 {
		t.Fatalf("迷你清单应至少解析出 7 个地址（2 IP + 5 域名），实际 %d：%v", len(got), got)
	}
}
