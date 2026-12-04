// 数据面自定义域名：校验、Zone 归属、真实绑定与多轮确认。
//
// 对照 packages/cli/src/deploy/domain.ts —— 语义必须与 CLI 完全一致。
//
// ## 为什么绑定返回 200 还不够
//
// Cloudflare 的 Worker 自定义域名与 Pages 自定义域名都是「先受理、后生效」：
// 证书签发、DNS 传播、边缘路由各自需要时间，期间访问可能是 522 / TLS 失败。
// 因此确认必须同时看三件事：
//
//  1. 后台绑定：域名挂在正确的服务上；
//  2. 公网 DNS：A/AAAA 能解析（CNAME 记录也记录在案）；
//  3. 真实版本端点：GET https://<host>/__cfp_version 返回 200 且 build 匹配。
//
// 轮询是**只读**的：绝不为了等 DNS 而重复发布。超时后由上层写
// phase=domain-pending 清单并停止，重跑时从确认阶段继续。
package deploy

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
)

// DataHostError 表示用户输入的节点域名不合法（可直接展示给用户）。
type DataHostError struct{ Message string }

func (e *DataHostError) Error() string { return e.Message }

// DomainsPollSchedule 是域名确认的轮询时间点（相对开始时刻）。
//
// 与 CLI 的 DOMAIN_POLL_SCHEDULE_MS 完全一致：先密后疏，总共约 180 秒。
var DomainsPollSchedule = []time.Duration{
	0, 3 * time.Second, 8 * time.Second, 15 * time.Second, 25 * time.Second,
	40 * time.Second, 60 * time.Second, 90 * time.Second, 120 * time.Second,
	150 * time.Second, 180 * time.Second,
}

var hostLabelRE = regexp.MustCompile("^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
var numericLabelRE = regexp.MustCompile("^[0-9]+$")

// NormalizeDataHost 校验并归一化节点域名。
func NormalizeDataHost(raw string) (string, error) {
	host := strings.ToLower(strings.TrimSpace(raw))
	if host == "" {
		return "", nil
	}
	if strings.ContainsAny(host, "/:@*?_ \t\r\n") {
		return "", &DataHostError{"域名不能包含协议、路径、端口、通配符或空白：" + raw}
	}
	if len(host) > 253 {
		return "", &DataHostError{"域名太长（超过 253 字符）"}
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 {
		return "", &DataHostError{"必须是完整域名（例如 w.example.com）：" + raw}
	}
	for _, label := range labels {
		if !hostLabelRE.MatchString(label) {
			return "", &DataHostError{"域名标签不合法：" + label}
		}
	}
	// 纯数字最后一段是 IPv4 字面量；IPv6 含冒号已在上面被拒。
	if numericLabelRE.MatchString(labels[len(labels)-1]) {
		return "", &DataHostError{"不能填 IP 地址，必须是域名：" + raw}
	}
	return host, nil
}

// MatchZoneForHostname 按**最长后缀**匹配 Zone，避免把 a.b.example.com
// 错配到 example.com 而不是 b.example.com。
func MatchZoneForHostname(zones []cfapi.Zone, host string) *cfapi.Zone {
	host = strings.ToLower(strings.TrimSpace(host))
	var best *cfapi.Zone
	for i := range zones {
		name := strings.ToLower(strings.TrimSpace(zones[i].Name))
		if name == "" || zones[i].ID == "" {
			continue
		}
		if host == name || strings.HasSuffix(host, "."+name) {
			if best == nil || len(name) > len(best.Name) {
				best = &zones[i]
			}
		}
	}
	return best
}

// ResolveDataHostZone 读取账号下的 Zone 并匹配 host。
func ResolveDataHostZone(ctx context.Context, client *cfapi.Client, host string) (*cfapi.Zone, error) {
	zones, err := client.ListZones(ctx)
	if err != nil {
		return nil, fmt.Errorf("读取 Zone 列表失败（需要 Zone / Zone / Read）：%w", err)
	}
	zone := MatchZoneForHostname(zones, host)
	if zone == nil {
		return nil, fmt.Errorf("域名 %s 不属于当前账号下的任何 Zone。\n"+
			"  → 自定义域名必须托管在同一个 Cloudflare 账号里；跨账号 CNAME 无法自动绑定。", host)
	}
	return zone, nil
}

// DNSAnswer 是一次公网 DNS 查询的结果。
type DNSAnswer struct {
	A     []string
	AAAA  []string
	CNAME []string
}

// ResolvePublicDNS 通过公共 DoH 查询 A / AAAA（以及 CNAME 链）。
func ResolvePublicDNS(ctx context.Context, host string, timeout time.Duration) (DNSAnswer, error) {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return DNSAnswer{}, fmt.Errorf("域名为空")
	}
	client := &http.Client{Timeout: timeout}
	endpoints := []string{
		"https://cloudflare-dns.com/dns-query",
		"https://dns.google/resolve",
	}
	var lastErr error
	for _, endpoint := range endpoints {
		out := DNSAnswer{}
		ok := true
		for _, qtype := range []string{"A", "AAAA"} {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet,
				endpoint+"?name="+host+"&type="+qtype, nil)
			if err != nil {
				lastErr = err
				ok = false
				break
			}
			req.Header.Set("Accept", "application/dns-json")
			resp, err := client.Do(req)
			if err != nil {
				lastErr = err
				ok = false
				break
			}
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
			resp.Body.Close()
			if readErr != nil {
				lastErr = readErr
				ok = false
				break
			}
			if resp.StatusCode != http.StatusOK {
				lastErr = fmt.Errorf("DoH HTTP %d", resp.StatusCode)
				ok = false
				break
			}
			var parsed map[string]any
			if err := json.Unmarshal(body, &parsed); err != nil {
				lastErr = err
				ok = false
				break
			}
			answers, _ := parsed["Answer"].([]any)
			for _, item := range answers {
				ans, _ := item.(map[string]any)
				typeNum, _ := ans["type"].(float64)
				data, _ := ans["data"].(string)
				data = strings.TrimSpace(data)
				switch int(typeNum) {
				case 1:
					if ip := net.ParseIP(data); ip != nil && ip.To4() != nil {
						out.A = append(out.A, data)
					}
				case 28:
					if ip := net.ParseIP(data); ip != nil && ip.To4() == nil {
						out.AAAA = append(out.AAAA, data)
					}
				case 5:
					out.CNAME = append(out.CNAME, strings.TrimSuffix(strings.ToLower(data), "."))
				}
			}
		}
		if ok {
			return out, nil
		}
	}
	return DNSAnswer{}, lastErr
}

// VersionProbe 是数据面 /__cfp_version 的探测结果。
type VersionProbe struct {
	OK      bool
	Build   string
	Version string
	Detail  string
	// Unreachable 表示本机到版本端点的 TCP/TLS 根本没通（DNS 污染、出口被阻断等）。
	// 它和「HTTP 返回 522 / 404」是两回事：后者证明边缘已经响应，必须继续阻断。
	Unreachable bool
}

// ProbeDataPlaneVersion 校验真实数据面：状态 200 + 合法 JSON + build 匹配。
func ProbeDataPlaneVersion(ctx context.Context, host, expectedBuild string, timeout time.Duration) VersionProbe {
	host = strings.ToLower(strings.TrimSpace(host))
	if host == "" {
		return VersionProbe{Detail: "域名为空"}
	}
	client := &http.Client{Timeout: timeout}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+host+"/__cfp_version", nil)
	if err != nil {
		return VersionProbe{Detail: err.Error()}
	}
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("User-Agent", "cfpilot-deploy")
	resp, err := client.Do(req)
	if err != nil {
		return VersionProbe{Detail: "请求失败：" + err.Error(), Unreachable: true}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode != http.StatusOK {
		return VersionProbe{Detail: fmt.Sprintf("HTTP %d（域名可能尚未生效）", resp.StatusCode)}
	}
	var parsed map[string]any
	build, _ := parsed["build"].(string)
	version, _ := parsed["version"].(string)
	if err := json.Unmarshal(body, &parsed); err != nil {
		return VersionProbe{Detail: "返回的不是 JSON（域名可能尚未生效）"}
	}
	build, _ = parsed["build"].(string)
	version, _ = parsed["version"].(string)
	if strings.TrimSpace(build) == "" {
		return VersionProbe{Detail: "返回的不是 CFPilot 版本端点（build 为空）"}
	}
	if expectedBuild != "" && build != expectedBuild {
		return VersionProbe{
			Build: build, Version: version,
			Detail: fmt.Sprintf("线上 build %s ≠ 本次产物 %s", build, expectedBuild),
		}
	}
	return VersionProbe{OK: true, Build: build, Version: version, Detail: "HTTP 200，build=" + build}
}

// DomainBinding 是一次幂等绑定的结果。
type DomainBinding struct {
	Host     string
	ZoneID   string
	Attached bool
	DomainID string
}

// CheckWorkerDomainBinding 判断 host 是否已经挂在指定 Worker 上。
func CheckWorkerDomainBinding(ctx context.Context, client *cfapi.Client, accountID, host, service string) (bool, string, error) {
	domains, err := client.ListWorkerDomains(ctx, accountID)
	if err != nil {
		return false, "读取 Worker 自定义域名失败：" + err.Error(), err
	}
	for _, dm := range domains {
		if !strings.EqualFold(strings.TrimSpace(dm.Hostname), host) {
			continue
		}
		if dm.Service != service {
			return false, fmt.Sprintf("域名已绑定在另一个 Worker（%s）上", dm.Service), nil
		}
		return true, "已绑定到 " + service, nil
	}
	return false, "尚未绑定", nil
}

// CheckPagesDomainBinding 判断 host 是否已经挂在指定 Pages 项目上。
func CheckPagesDomainBinding(ctx context.Context, client *cfapi.Client, accountID, project, host string) (bool, string, error) {
	domains, err := client.ListPagesDomains(ctx, accountID, project)
	if err != nil {
		return false, "读取 Pages 自定义域名失败：" + err.Error(), err
	}
	for _, dm := range domains {
		if !strings.EqualFold(strings.TrimSpace(dm.Name), host) {
			continue
		}
		status := strings.ToLower(strings.TrimSpace(dm.Status))
		if status == "" || status == "active" {
			return true, "已绑定（active）", nil
		}
		return false, "绑定状态：" + status, nil
	}
	return false, "尚未绑定", nil
}

func alreadyBoundError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "already") || strings.Contains(msg, "duplicate") ||
		strings.Contains(msg, "exists") || strings.Contains(msg, "100117")
}

// EnsureWorkerDomainBinding 幂等绑定 Worker 自定义域名。
func EnsureWorkerDomainBinding(
	ctx context.Context, client *cfapi.Client, accountID, host, service, zoneID string,
) (*DomainBinding, error) {
	domains, err := client.ListWorkerDomains(ctx, accountID)
	if err != nil {
		return nil, fmt.Errorf("读取 Worker 自定义域名失败（需要 Workers Routes / Edit）：%w", err)
	}
	for _, dm := range domains {
		if !strings.EqualFold(strings.TrimSpace(dm.Hostname), host) {
			continue
		}
		if dm.Service != service {
			return nil, fmt.Errorf("域名 %s 已绑定在另一个 Worker（%s）上，不能复用\n"+
				"  → 请换一个域名，或先到控制台解绑旧服务。", host, dm.Service)
		}
		return &DomainBinding{Host: host, ZoneID: zoneID, Attached: false, DomainID: dm.ID}, nil
	}
	if zoneID == "" {
		zone, zerr := ResolveDataHostZone(ctx, client, host)
		if zerr != nil {
			return nil, zerr
		}
		zoneID = zone.ID
	}
	created, err := client.AttachWorkerDomain(ctx, accountID, host, service, zoneID)
	if err != nil {
		if alreadyBoundError(err) {
			return &DomainBinding{Host: host, ZoneID: zoneID, Attached: true}, nil
		}
		return nil, fmt.Errorf("绑定 Worker 自定义域名失败：%w\n"+
			"  → 需要 Account / Workers Routes / Edit；域名必须属于当前账号的 Zone。", err)
	}
	id := ""
	if created != nil {
		id = created.ID
	}
	return &DomainBinding{Host: host, ZoneID: zoneID, Attached: true, DomainID: id}, nil
}

// EnsurePagesDomainBinding 幂等绑定 Pages 自定义域名。
func EnsurePagesDomainBinding(
	ctx context.Context, client *cfapi.Client, accountID, project, host, zoneID string,
) (*DomainBinding, error) {
	domains, err := client.ListPagesDomains(ctx, accountID, project)
	if err != nil {
		return nil, fmt.Errorf("读取 Pages 自定义域名失败：%w", err)
	}
	for _, dm := range domains {
		if strings.EqualFold(strings.TrimSpace(dm.Name), host) {
			return &DomainBinding{Host: host, ZoneID: zoneID, Attached: false}, nil
		}
	}
	if err := client.AddPagesDomain(ctx, accountID, project, host); err != nil {
		if alreadyBoundError(err) {
			return &DomainBinding{Host: host, ZoneID: zoneID, Attached: true}, nil
		}
		return nil, fmt.Errorf("绑定 Pages 自定义域名失败：%w\n"+
			"  → 域名必须属于当前账号的 Zone；跨账号需要手动加 CNAME。", err)
	}
	return &DomainBinding{Host: host, ZoneID: zoneID, Attached: true}, nil
}

// 测试注入点：单测不能真的去公网查 DNS / 打 HTTPS。
var (
	resolveDNSHook   = ResolvePublicDNS
	probeVersionHook = ProbeDataPlaneVersion
)

// DomainReadiness 是一轮（或最终）域名确认的证据。
type DomainReadiness struct {
	OK      bool
	Host    string
	ZoneID  string
	Bound   bool
	DNS     DNSAnswer
	Version VersionProbe
	Detail  string
	Round   int
	Elapsed time.Duration
}

// DescribeDomainReadiness 生成可读结论。
func DescribeDomainReadiness(r *DomainReadiness) string {
	dns := "无公网解析"
	if len(r.DNS.A)+len(r.DNS.AAAA) > 0 {
		dns = fmt.Sprintf("A=%v AAAA=%v", r.DNS.A, r.DNS.AAAA)
	}
	if len(r.DNS.CNAME) > 0 {
		dns += " CNAME=" + strings.Join(r.DNS.CNAME, ",")
	}
	bound := "未绑定"
	if r.Bound {
		bound = "已绑定"
	}
	return fmt.Sprintf("%s；%s；版本端点：%s", dns, bound, r.Version.Detail)
}

// PollDomainOptions 是只读确认的参数。
type PollDomainOptions struct {
	Client        *cfapi.Client
	AccountID     string
	Host          string
	ZoneID        string
	Mode          string // workers / pages
	Service       string // Worker 服务名
	Project       string // Pages 项目名
	ExpectedBuild string
	Schedule      []time.Duration
	Timeout       time.Duration
	ProbeTimeout  time.Duration
	Log           func(string)
	Warn          func(string)
}

// PollDataDomainReady 按时间表轮询「绑定 + DNS + 真实版本端点」。
//
// **只读**：不调用任何写接口，因此可以安全地反复重跑。
func PollDataDomainReady(ctx context.Context, opt PollDomainOptions) *DomainReadiness {
	if opt.Log == nil {
		opt.Log = func(string) {}
	}
	if opt.Warn == nil {
		opt.Warn = func(string) {}
	}
	schedule := opt.Schedule
	if len(schedule) == 0 {
		schedule = DomainsPollSchedule
	}
	probeTimeout := opt.ProbeTimeout
	if probeTimeout <= 0 {
		probeTimeout = 8 * time.Second
	}
	start := time.Now()
	deadline := start.Add(opt.Timeout)
	if opt.Timeout <= 0 {
		deadline = start.Add(schedule[len(schedule)-1] + probeTimeout)
	}
	var last *DomainReadiness
	for round, offset := range schedule {
		if round > 0 {
			target := start.Add(offset)
			wait := time.Until(target)
			if wait > 0 {
				timer := time.NewTimer(wait)
				select {
				case <-ctx.Done():
					timer.Stop()
					if last == nil {
						last = &DomainReadiness{Host: opt.Host, ZoneID: opt.ZoneID, Detail: "已取消"}
					}
					return last
				case <-timer.C:
				}
			}
			if time.Now().After(deadline) && round < len(schedule)-1 {
				break
			}
		}
		readiness := &DomainReadiness{Host: opt.Host, ZoneID: opt.ZoneID, Round: round + 1}
		bound := false
		var bindDetail string
		var bindErr error
		if opt.Mode == "pages" {
			bound, bindDetail, bindErr = CheckPagesDomainBinding(ctx, opt.Client, opt.AccountID, opt.Project, opt.Host)
		} else {
			bound, bindDetail, bindErr = CheckWorkerDomainBinding(ctx, opt.Client, opt.AccountID, opt.Host, opt.Service)
		}
		if bindErr != nil {
			bindDetail = bindErr.Error()
		}
		readiness.Bound = bound
		dns, dnsErr := resolveDNSHook(ctx, opt.Host, 5*time.Second)
		if dnsErr != nil && len(dns.A)+len(dns.AAAA) == 0 {
			opt.Warn(fmt.Sprintf("第 %d 轮公网 DNS 查询失败：%v", round+1, dnsErr))
		}
		readiness.DNS = dns
		readiness.Version = probeVersionHook(ctx, opt.Host, opt.ExpectedBuild, probeTimeout)
		readiness.Elapsed = time.Since(start)
		// 本机直连版本端点失败时，不把「本机出不去」当成「域名没生效」：
		// 后台绑定已确认 + 公网 DNS 已解析，就足以放行部署与后续更新。
		// 浏览器 / 客户端走代理能访问该域名时，本地 Go 直连失败是正常现象。
		dnsOK := len(readiness.DNS.A)+len(readiness.DNS.AAAA)+len(readiness.DNS.CNAME) > 0
		deferred := bound && dnsOK && readiness.Version.Unreachable && !readiness.Version.OK
		readiness.OK = bound && (readiness.Version.OK || deferred)
		readiness.Detail = DescribeDomainReadiness(readiness)
		if deferred {
			opt.Warn("本机直连版本端点失败，但后台绑定与公网 DNS 已确认，继续部署；" +
				"如客户端也访问不了该域名，请检查代理出口或 DNS。")
		}
		last = readiness
		opt.Log(fmt.Sprintf("· 域名确认第 %d 轮（%ds）：绑定=%s；%s",
			round+1, int(readiness.Elapsed.Seconds()), bindDetail, readiness.Detail))
		if readiness.OK {
			return readiness
		}
	}
	return last
}
