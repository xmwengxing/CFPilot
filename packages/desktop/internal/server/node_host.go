package server

// 节点域名（数据面域名）的**权威解析**。
//
// ## 为什么不能信部署清单
//
// 真机事故（2026-11-02）：切换账户串写 DATA_HOST 时，
// 部署清单里的 `dataCustomDomain` 已经被写成了**另一个账号**的域名。
// 之后「检查部署状态」照着清单回填输入框 → 用户看不出填错了 → 又写一次。
//
// 所以这里的口径是：**以平台上的真实绑定为准，清单只作参考**。
//
// ## 解析顺序
//
// Workers 形态：
//  1. 该 Worker **实际绑定**的自定义域名（GET /workers/domains，按 service 匹配）
//  2. 没有 → 空串 + unbound 提示（workers.dev 生产域名会被平台阻断，绝不兜底）
//
// Pages 形态：
//  1. 项目的**实际绑定**里的自定义域名（GET /pages/projects/<name> 的 domains）
//  2. 没有 → 清单里的 pages.dev 子域名
//  3. 都没有 → 空串 + 提示

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
)

// nodeHostResolution 是节点域名的解析结果。
type nodeHostResolution struct {
	// Host 是解析出的节点域名（空串 = 读不到）。
	Host string `json:"host"`
	// Source 是来源说明（Worker 自定义域名 / workers.dev 兜底 / Pages 自定义域名 / pages.dev 子域名）。
	Source string `json:"source"`
	// Warning 是读不到时的提示（Host 为空才有）。
	Warning string `json:"warning,omitempty"`
	// ManifestValue 是清单里记的值（仅供参考，可能已被写脏）。
	ManifestValue string `json:"manifestValue,omitempty"`
	// Stale 为 true 表示清单里的值与平台实际不一致。
	Stale bool `json:"stale"`
	// State 是绑定状态：active / initializing / unbound / unknown。
	State string `json:"state,omitempty"`
}

// resolveNodeHost 解析当前账号下数据面的节点域名。
//
// ⚠️ 必须按**当前账号**查询（用的是本次请求的 token 与 accountID），
// 不能拿缓存或上一个账号的值。
func (s *Server) resolveNodeHost(
	ctx context.Context,
	client *cfapi.Client,
	accountID string,
	m *deploy.Manifest,
) nodeHostResolution {
	res := nodeHostResolution{}
	if m == nil {
		res.Warning = "没有部署清单，无法确定数据面域名"
		return res
	}
	res.ManifestValue = strings.TrimSpace(m.DataCustomDomain)

	if dataPlaneModeOf(m) == "workers" {
		name := strings.TrimSpace(m.DataProject)
		if name == "" {
			res.Warning = "清单里没有数据面 Worker 名，无法确定节点域名"
			return res
		}
		// 平台上的真实绑定（workers.dev 生产域名会被 Cloudflare 阻断，**绝不**兜底）。
		if domains, err := client.ListWorkerDomains(ctx, accountID); err != nil {
			res.State = "unknown"
			res.Warning = fmt.Sprintf("读不到 Worker 自定义域名绑定（%v）\n"+
				"  → 请检查 Token 是否有 Workers Routes / Read 权限；这不代表未绑定。", err)
			return res
		} else {
			for _, dm := range domains {
				if dm.Service == name && strings.TrimSpace(dm.Hostname) != "" {
					res.Host = strings.TrimSpace(dm.Hostname)
					res.Source = "Worker 自定义域名"
					res.State = "active"
					res.Stale = res.ManifestValue != "" && !strings.EqualFold(res.ManifestValue, res.Host)
					return res
				}
			}
		}
		res.State = "unbound"
		res.Warning = "数据面 Worker 尚未绑定自定义域名。\n" +
			"  → Workers 模式不能用 workers.dev 作为节点域名；请重新部署并填写自定义域名。"
		return res
	}

	// Pages 形态：先查项目**实际绑定**的自定义域名，再回落 pages.dev 子域名。
	//
	// 同样不盲信清单：清单里的域名可能早已随项目迁移/改名而过期。
	projectName := strings.TrimSpace(m.DataProject)
	projectRead := false
	if projectName != "" {
		// 优先 /domains：它能列出 initializing 状态的绑定，
		// 而 project.domains 只有 active 的，容易误判成「没绑」。
		host, pending, derr := pickPagesDomain(ctx, client, accountID, projectName)
		if derr == nil {
			projectRead = true
			if host != "" {
				res.Host = host
				res.Source = "Pages 自定义域名"
				res.State = "active"
				res.Stale = res.ManifestValue != "" && !strings.EqualFold(res.ManifestValue, host)
				return res
			}
			if pending != "" {
				res.State = "initializing"
				res.Warning = fmt.Sprintf("数据面自定义域名 %s 仍在签发/生效中，暂不显示为已生效。", pending)
			}
		} else {
			res.Warning = fmt.Sprintf(
				"读不到数据面项目 %s 的域名绑定（%v）。\n"+
					"  若已在 Cloudflare 控制台为该项目绑定自定义域名，请检查 Token 是否有 Pages 读权限。",
				projectName, derr)
		}
	}
	if host := strings.TrimSpace(m.DataSubdomain); host != "" {
		res.Host = host
		res.Source = "pages.dev 子域名"
		if projectRead && res.ManifestValue == "" && res.State == "" {
			res.State = "unbound"
			res.Warning = "数据面项目没有绑定自定义域名，回落到 pages.dev 生产域名。" +
				"（控制面绑定的域名不能用于优选/订阅 —— 两者是不同的项目）"
		}
		return res
	}
	res.Warning = "清单里没有可用的数据面域名，请手动填写"
	return res
}

// pickPagesDomain 读取 Pages 项目的自定义域名，并区分 active 与 initializing。
//
// 返回 (activeHost, pendingName, err)：
//   - activeHost 非空 → 已生效，可直接展示；
//   - pendingName 非空 → 已绑定但还在签发证书 / 生效中；
//   - 两者都空 → 确实没有自定义域名。
//
// 优先用 /domains 子接口（含未生效状态），失败才回落 project.domains。
func pickPagesDomain(
	ctx context.Context, client *cfapi.Client, accountID, project string,
) (string, string, error) {
	if domains, err := client.ListPagesDomains(ctx, accountID, project); err == nil {
		pending := ""
		for _, dm := range domains {
			name := strings.TrimSpace(dm.Name)
			if name == "" || strings.HasSuffix(strings.ToLower(name), ".pages.dev") {
				continue
			}
			status := strings.ToLower(strings.TrimSpace(dm.Status))
			// 只有明确的 active 才算生效。空状态 / initializing / pending 都是
			// 「已受理但还没生效」—— 把空状态当 active 会让面板地址提前切到
			// 一个打不开的域名，正是本计划要修的假生效。
			if status == "active" {
				return name, "", nil
			}
			if pending == "" {
				label := status
				if label == "" {
					label = "initializing"
				}
				pending = fmt.Sprintf("%s（%s）", name, label)
			}
		}
		if pending != "" {
			return "", pending, nil
		}
		return "", "", nil
	}
	p, err := client.GetPagesProject(ctx, accountID, project)
	if err != nil {
		return "", "", err
	}
	if p == nil {
		return "", "", fmt.Errorf("项目不存在")
	}
	return firstCustomPagesDomain(p.Domains), "", nil
}

// firstCustomPagesDomain 从 Pages 项目的 domains 里挑出第一个自定义域名（跳过 pages.dev）。
func firstCustomPagesDomain(domains []string) string {
	for _, dm := range domains {
		host := strings.TrimSpace(dm)
		if host == "" || strings.HasSuffix(strings.ToLower(host), ".pages.dev") {
			continue
		}
		return host
	}
	return ""
}

// controlHostResolution 是控制面域名（面板 API 所在）的解析结果。
type controlHostResolution struct {
	Host    string `json:"host"`
	Source  string `json:"source"`
	Warning string `json:"warning,omitempty"`
}

// resolveControlHost 解析控制面域名。
//
// ## 为什么必须查平台绑定（2026-11-25 真机）
//
// 回填（`POST /api/v1/preferred-ips`）与取令牌（`/api/v1/scanner-token`）
// 都只能打**控制面**。早前这里直接用清单里的 `controlSubdomain`（pages.dev），
// 于是「用户给控制面绑了自定义域名、pages.dev 在本机网络下 TLS 握手超时」时：
//
//	覆盖回填失败：Post "https://xxxx.pages.dev/api/v1/preferred-ips":
//	  net/http: TLS handshake timeout
//
// 与 resolveNodeHost 同一条纪律：**以平台真实绑定为准，清单只做兜底**。
// 控制面固定是 Pages（数据面才可能是 Worker）。
func (s *Server) resolveControlHost(
	ctx context.Context,
	client *cfapi.Client,
	accountID string,
	m *deploy.Manifest,
) controlHostResolution {
	res := controlHostResolution{}
	if m == nil {
		res.Warning = "没有部署清单，无法确定控制面域名"
		return res
	}
	projectName := strings.TrimSpace(m.ControlProject)
	if projectName != "" {
		host, pending, err := pickPagesDomain(ctx, client, accountID, projectName)
		switch {
		case err != nil:
			res.Warning = fmt.Sprintf("读不到控制面项目 %s 的域名绑定（%v），已回落到清单里的 pages.dev", projectName, err)
		case host != "":
			res.Host = host
			res.Source = "控制面自定义域名"
			return res
		case pending != "":
			res.Warning = fmt.Sprintf("控制面自定义域名 %s 仍在签发/生效中，暂不显示为已生效。", pending)
		}
	}
	if host := normalizePagesHost(m.ControlSubdomain); host != "" {
		res.Host = host
		res.Source = "控制面 pages.dev"
		return res
	}
	res.Warning = "清单里没有可用的控制面域名，请先完成一次部署"
	return res
}

// repairManifestNodeHost 在清单记的域名与平台实际不一致时**修正清单**。
//
// 只在不一致时写（一次 KV 写），正常情况零写入。
// 目的是让被写脏的清单自愈：否则「检查部署状态」还会继续回填错域名。
func (s *Server) repairManifestNodeHost(
	ctx context.Context,
	client *cfapi.Client,
	accountID, kvID string,
	m *deploy.Manifest,
	res nodeHostResolution,
) {
	if !res.Stale || res.Host == "" || kvID == "" {
		return
	}
	old := m.DataCustomDomain
	m.DataCustomDomain = res.Host
	if raw, err := json.MarshalIndent(m, "", "  "); err == nil {
		if client.SetKVValue(ctx, accountID, kvID, deploy.ManifestKey, string(raw)) == nil {
			s.logLevel("已修正部署清单里的数据面域名："+old+" → "+res.Host, "ok")
		}
	}
}

// nodeHostContext 给节点域名解析配一个**独立**超时（避免拖慢界面）。
//
// 不能直接继承请求 ctx：状态检查会先做远程内核查询等慢操作，外层 20 秒预算
// 可能已经被耗尽，导致后面的 /domains 读取必然 DeadlineExceeded，又回落到
// pages.dev —— 这正是「明明绑了自定义域名却只显示生产域名」的偶发原因。
// 用 WithoutCancel 保留值但脱离外层 deadline，域名读取仍受 12 秒硬上限约束。
func nodeHostContext(parent context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(parent), 12*time.Second)
}
