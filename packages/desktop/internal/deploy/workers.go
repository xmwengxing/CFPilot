// Workers 数据面部署原语（Go 版，**托管自定义域名**）。
//
// 对应 packages/cli/src/deploy/workers-deploy.ts —— 语义必须与 CLI 完全一致。
//
// ## 为什么必须真绑定
//
// Cloudflare 会阻断 workers.dev 的生产域名：节点只走自定义域名。
// 早前「工具只上传脚本、让用户自己去控制台绑域名」的做法会让部署
// 在控制面 DATA_HOST 已写好的情况下留下一个不可达的节点入口。
//
// 现在的顺序：
//  1. 上传脚本（resume 时跳过）；
//  2. 幂等绑定自定义域名（同服务换域名不自动解绑）；
//  3. 多轮确认 DNS / 后台绑定 / HTTPS 版本端点；
//  4. 确认通过后才关闭 workers.dev 路由。
//
// 失败时**绝不回落到 workers.dev**：调用方停在 `domain-pending`，
// 保留已上传的脚本与绑定，重跑同一 KV 只做只读确认。
package deploy

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
)

// workersCompatDate 是 Worker 的 compatibility_date。
//
// 固定值而不是取当天：产物必须可复现，同一份代码在任意机器上行为一致。
const workersCompatDate = "2026-10-01"

// workersPermHint 是 Workers 模式额外需要的权限。
var workersPermHint = struct {
	scripts string
	domains string
	zone    string
}{
	scripts: "Token 中添加 Account / Workers Scripts / Edit",
	domains: "Token 中添加 Account / Workers Routes / Edit（自定义域名）",
	zone:    "Token 中添加 Zone / Zone / Read（确认域名归属 Zone）",
}

// isPermissionErr 判断是否是 401/403 类权限错误。
func isPermissionErr(err error) bool {
	var apiErr *cfapi.APIError
	if errors.As(err, &apiErr) {
		return apiErr.Status == 401 || apiErr.Status == 403
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "403") || strings.Contains(msg, "401") ||
		strings.Contains(msg, "authentication error") || strings.Contains(msg, "permission")
}

// workersDevHost 计算 Worker 的生产域名。
// WorkersDevHost 拼出 Worker 的 workers.dev 生产域名。
//
// 账号没注册 workers.dev 子域时退回 `<name>.workers.dev` ——
// 否则会出现 `name..workers.dev` 这种畸形域名。
//
// 导出给服务端的「检查部署状态 / 自动识别」用：
// 那里也要能算出同一个兜底域名（两端必须一致）。
func WorkersDevHost(name, subdomain string) string {
	return workersDevHost(name, subdomain)
}

func workersDevHost(name, subdomain string) string {
	sub := strings.TrimSpace(subdomain)
	if sub == "" {
		return name + ".workers.dev"
	}
	return name + "." + sub + ".workers.dev"
}

// workersBindings 构造脚本绑定（KV + 明文变量）。
//
// 与 CLI 的 workersBindings 一一对应：少一个变量，数据面就会回落到默认值
// （UUID / WS 路径不匹配 → 客户端全连不上）。
func (d *Deployer) workersBindings(eff effective) []cfapi.WorkerBinding {
	out := []cfapi.WorkerBinding{
		{"type": "kv_namespace", "name": "KV", "namespace_id": d.opt.KVNamespaceID},
		{"type": "plain_text", "name": "UUID", "text": eff.uuid},
		{"type": "plain_text", "name": "TROJAN_PASSWORD", "text": eff.trojanPassword},
		{"type": "plain_text", "name": "WS_PATH", "text": eff.wsPath},
		{"type": "plain_text", "name": "PATH", "text": eff.wsPath},
		{"type": "plain_text", "name": "ENABLE_TROJAN", "text": boolStr(d.opt.EnableTrojan)},
		{"type": "plain_text", "name": "ENABLE_XHTTP", "text": boolStr(d.opt.EnableXHTTP)},
	}
	if d.opt.ResolvePreferred != nil {
		out = append(out, cfapi.WorkerBinding{
			"type": "plain_text", "name": "RESOLVE_PREFERRED", "text": boolStr(*d.opt.ResolvePreferred),
		})
	}
	return out
}

// preflightWorkersDataPlane 部署前权限预检（只读，不创建任何资源）。
//
// 除了 Workers 脚本，还要能读写账号级自定义域名绑定（Workers Routes）。
// 预检发生在建 KV / 上传脚本之前。
func (d *Deployer) preflightWorkersDataPlane(ctx context.Context) error {
	d.log("· 预检 Workers 数据面所需权限…")

	if _, err := d.client.ListScripts(ctx, d.opt.AccountID); err != nil {
		if isPermissionErr(err) {
			return fmt.Errorf("Token 缺少「Workers 脚本」权限（%v）。\n"+
				"  → %s\n"+
				"  → Workers 模式比 Pages 模式多这一项权限；不想加就把数据面部署模式改回 Pages。",
				err, workersPermHint.scripts)
		}
		d.warn(fmt.Sprintf("无法读取 Workers 脚本列表：%v", err))
	} else {
		d.log("  · Workers 脚本权限正常")
	}

	if _, err := d.client.ListWorkerDomains(ctx, d.opt.AccountID); err != nil {
		if isPermissionErr(err) {
			return fmt.Errorf("Token 缺少「Workers 自定义域名」权限（%v）。\n"+
				"  → %s\n"+
				"  → Workers 模式必须绑定自定义域名；不想加权限就把数据面部署模式改回 Pages。",
				err, workersPermHint.domains)
		}
		d.warn(fmt.Sprintf("无法读取 Worker 自定义域名列表：%v", err))
	} else {
		d.log("  · Workers 自定义域名权限正常")
	}

	return nil
}

// deployWorkersDataPlane 上传脚本 → 真实绑定域名 → 多轮确认。
//
// resume=true 时跳过上传，只做幂等绑定与只读确认（phase=domain-pending 重跑）。
//
// 返回 readiness；readiness.OK=false 表示域名还没生效（调用方写 pending 清单）。
// 绑定冲突 / 权限不足是终局错误，直接返回 error。
func (d *Deployer) deployWorkersDataPlane(
	ctx context.Context, name string, eff effective, resume bool,
) (string, *DomainReadiness, error) {
	host, err := NormalizeDataHost(d.opt.DataHost)
	if err != nil {
		return "", nil, err
	}
	if host == "" {
		return "", nil, fmt.Errorf("Workers 模式必须填写数据面自定义域名。\n" +
			"  → workers.dev 生产域名会被 Cloudflare 阻断，不能作为节点域名。")
	}

	// 写之前先校验域名没有「串号」（控制面 / 别的 Worker）。
	if err := d.checkNodeHostOwnership(ctx, name, host); err != nil {
		return "", nil, err
	}

	if !resume {
		d.log("· 上传 Workers 数据面脚本 " + name)
		if err := d.client.UploadWorkerScript(
			ctx, d.opt.AccountID, name, d.opt.DataScript, d.workersBindings(eff), workersCompatDate,
		); err != nil {
			return "", nil, err
		}
	} else {
		d.log("· 复用已上传的 Workers 脚本，只做域名确认")
	}

	// 绑定前先匹配 Zone：失败要在写绑定之前给出可读原因。
	zoneID := ""
	if zone, zerr := ResolveDataHostZone(ctx, d.client, host); zerr != nil {
		return "", nil, zerr
	} else {
		zoneID = zone.ID
	}

	binding, err := EnsureWorkerDomainBinding(ctx, d.client, d.opt.AccountID, host, name, zoneID)
	if err != nil {
		return "", nil, err
	}
	if binding.Attached {
		d.log("✅ 已提交 Worker 自定义域名绑定：" + host)
	} else {
		d.log("· 复用已有 Worker 自定义域名绑定：" + host)
	}

	readiness := PollDataDomainReady(ctx, PollDomainOptions{
		Client:        d.client,
		AccountID:     d.opt.AccountID,
		Host:          host,
		ZoneID:        zoneID,
		Mode:          "workers",
		Service:       name,
		ExpectedBuild: strings.TrimSpace(d.opt.LocalBuild),
		Timeout:       d.opt.WaitTimeout + 120*time.Second,
		Log:           d.log,
		Warn:          d.warn,
	})
	if readiness == nil {
		readiness = &DomainReadiness{Host: host, ZoneID: zoneID, Detail: "未完成确认"}
	}
	if !readiness.OK {
		return host, readiness, nil
	}

	// 只有自定义域名确认可用后才关闭 workers.dev 生产路由。
	if err := d.client.PutScriptSubdomain(ctx, d.opt.AccountID, name, false, false); err != nil {
		d.warn(fmt.Sprintf("自定义域名已生效，但关闭 workers.dev 路由失败：%v", err))
	} else {
		d.log("· 已关闭 workers.dev 生产与预览路由（节点只走 " + host + "）")
	}
	d.log("✅ 数据面自定义域名已生效：https://" + host)
	return host, readiness, nil
}

// checkNodeHostOwnership 校验填写的节点域名没有"串号"。
//
// ## 为什么需要这道防线
//
// 真机事故（2026-11-02）：切换账户后「数据面域名」输入框残留了上一个账号的值，
// 更新部署时把它写进了控制面 DATA_HOST → 订阅节点的 sni/host 指向别的域名
// → **节点全部 -1**。
//
// 界面侧已经修好（切账户清空输入框），但**部署是写操作**，
// 这里再加一道服务端校验：写之前先确认这个域名确实是"给数据面用的"。
//
// ## 拦哪些、放行哪些
//
//   - 是**控制面**的域名 → 拦（控制面不转发代理流量，节点必然连不上）
//   - 是账号里**别的 Worker** 的域名 → 拦（串到别的服务上去了）
//   - 还没绑（用户准备部署完再去控制台绑） → **放行**（首次部署的正常流程）
func (d *Deployer) checkNodeHostOwnership(ctx context.Context, dataPlaneName, host string) error {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return nil
	}
	// 0) 与数据面**已绑定**的域名必须一致（这条正好拦下真机事故）。
	//
	// 真机事故里：数据面早就绑了 data.shijingtian.dpdns.org，
	// 而输入框里残留的是另一个域名 → 写进 DATA_HOST → 节点全部 -1。
	//
	// 数据面**还没绑过**任何域名时放行 —— 那是首次部署的正常流程
	// （工具不绑域名，用户部署完自己去控制台绑）。
	if bound, err := d.boundCustomDomain(ctx, dataPlaneName); err == nil && bound != "" && bound != host {
		return fmt.Errorf(
			"节点域名填的是 %s，但数据面 Worker 已绑定的自定义域名是 %s —— 两者必须一致\n"+
				"  → 填错的域名会被写进控制面 DATA_HOST，订阅节点会全部连不上；\n"+
				"  → 若要换域名，请先到控制台解绑旧的、再绑定新的，然后填新的。", host, bound)
	}
	// 1) 控制面的自定义域名
	if d.result.Control.Name != "" {
		if p, err := d.client.GetPagesProject(ctx, d.opt.AccountID, d.result.Control.Name); err == nil && p != nil {
			for _, dm := range p.Domains {
				if strings.EqualFold(strings.TrimSpace(dm), host) {
					return fmt.Errorf(
						"节点域名 %s 是**控制面**的域名，不能用作数据面节点域名（控制面不转发代理流量，节点会全部连不上）"+
							"\n  → 请改成数据面 Worker 的域名；确认是否切换过账户导致输入框残留。", host)
				}
			}
		}
	}
	// 2) 账号里别的 Worker 的域名
	if domains, err := d.client.ListWorkerDomains(ctx, d.opt.AccountID); err == nil {
		for _, dm := range domains {
			if dm.Service != dataPlaneName && strings.EqualFold(strings.TrimSpace(dm.Hostname), host) {
				return fmt.Errorf(
					"节点域名 %s 已绑定在账号里的另一个 Worker（%s）上，不能同时用作数据面节点域名"+
						"\n  → 请改成数据面 Worker 自己的域名；确认是否切换过账户导致输入框残留。", host, dm.Service)
			}
		}
	}
	return nil
}

// boundCustomDomain 返回某个 Worker 已绑定的自定义域名（没绑过则空串）。
func (d *Deployer) boundCustomDomain(ctx context.Context, service string) (string, error) {
	domains, err := d.client.ListWorkerDomains(ctx, d.opt.AccountID)
	if err != nil {
		return "", err
	}
	for _, dm := range domains {
		if dm.Service == service && dm.Hostname != "" {
			return strings.ToLower(strings.TrimSpace(dm.Hostname)), nil
		}
	}
	return "", nil
}

// releaseWorkerDomain 只解绑**指定服务上的指定域名**。
//
// 换形态时不能直接删脚本了事：同域名要先释放才能绑到新数据面，
// 而解绑必须限定 service，避免误伤账号里别的 Worker。
func (d *Deployer) releaseWorkerDomain(ctx context.Context, service, host string) error {
	domains, err := d.client.ListWorkerDomains(ctx, d.opt.AccountID)
	if err != nil {
		return err
	}
	for _, dm := range domains {
		if dm.Service == service && strings.EqualFold(dm.Hostname, host) {
			return d.client.DeleteWorkerDomain(ctx, d.opt.AccountID, dm.ID)
		}
	}
	return nil
}

// deleteWorkersDataPlane 删除 Workers 数据面（脚本一删，它上面的自定义域名绑定也随之释放）。
func (d *Deployer) deleteWorkersDataPlane(ctx context.Context, name string) error {
	if err := d.client.DeleteWorkerScript(ctx, d.opt.AccountID, name); err != nil {
		return err
	}
	d.log("✅ 已删除旧 Workers 数据面：" + name)
	return nil
}

// detachAllPagesDomains 解绑 Pages 项目上的全部自定义域名。
//
// ⚠️ **删除项目前必须做**（真机 8000028）：
//
//	To delete your project, you must first delete all custom domains
//	associated with your project.（HTTP 400，code 8000028）
//
// 原来的 8000119 换名流程里本来就有这一步（先解绑再删旧项目），换形态时漏了。
func (d *Deployer) detachAllPagesDomains(ctx context.Context, project string) []string {
	domains, err := d.client.ListPagesDomains(ctx, d.opt.AccountID, project)
	if err != nil {
		return nil
	}
	var removed []string
	for _, item := range domains {
		name := item.Name
		if name == "" || strings.HasSuffix(name, ".pages.dev") {
			continue
		}
		if rerr := d.client.RemovePagesDomain(ctx, d.opt.AccountID, project, name); rerr != nil {
			d.warn(fmt.Sprintf("解绑 %s 的域名 %s 失败：%v\n"+
				"  → 需要先到 Cloudflare 控制台手动删除该项目的自定义域名，否则项目删不掉。",
				project, name, rerr))
			continue
		}
		removed = append(removed, name)
		d.log(fmt.Sprintf("· 已从旧 Pages 数据面 %s 解绑域名 %s", project, name))
	}
	return removed
}
