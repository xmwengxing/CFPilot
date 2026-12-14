package scan

// 家宽出口（链式代理）候选体检 —— 桌面版与 CLI `scan residential` 同语义。
//
// 与反代优选的分工：反代候选是 443 SNI 透传入口（写入自定义反代入口池）；
// 这里的候选是 SOCKS5/HTTP 落地代理，流量从代理出去，目标站看到的是
// 代理的出口 IP —— 只有出口 ASN 是住宅（isp）才算「家宽」。
//
// 探测三步（与 CLI 一致）：
//  1. 经代理拿到出口 IP；
//  2. 出口 IP 的 ASN 类型复核（严格模式下非 isp 直接淘汰）；
//  3. 经同代理下载 1 MiB 测速。
//
// 裸 `host:port` 先按 SOCKS5 试、失败再按 HTTP；写入行带实际通的协议。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// 数据源地址，做成变量以便测试替换为本地服务（与 purity.go 同做法）。
var (
	residentialExitURL  = "https://api.ipify.org/?format=json"
	residentialSpeedURL = "https://speed.cloudflare.com/__down?bytes=1048576"
	residentialAsnURL   = "https://api.ipapi.is/?q="
)

const residentialConcurrency = 4

// ResidentialEntry 是解析后的一条候选。
type ResidentialEntry struct {
	Raw      string
	Host     string
	Port     int
	Username string
	Password string
	// Declared 是行内声明的协议（socks5/http），裸 host:port 时为空。
	Declared string
}

// ResidentialOutcome 是一条候选的体检结论。
type ResidentialOutcome struct {
	Entry     string  `json:"entry"`
	Kind      string  `json:"kind,omitempty"`
	OK        bool    `json:"ok"`
	ExitIP    string  `json:"exitIp,omitempty"`
	ASNType   string  `json:"asnType,omitempty"`
	ASNOrg    string  `json:"asnOrg,omitempty"`
	Country   string  `json:"country,omitempty"`
	LatencyMs int64   `json:"latencyMs,omitempty"`
	SpeedMBps float64 `json:"speedMBps,omitempty"`
	Error     string  `json:"error,omitempty"`
}

// ParseResidentialEntry 解析一行候选：
// `socks5://[user:pass@]host:port` / `http://host:port` / 裸 `host:port`。
// https 前缀按不支持拒绝（代理本身走 TLS 的情形最小版不覆盖，明确报错优于假装）。
func ParseResidentialEntry(line string) (ResidentialEntry, bool) {
	text := strings.TrimSpace(line)
	if text == "" || strings.HasPrefix(text, "#") {
		return ResidentialEntry{}, false
	}
	m := schemeRE.FindStringSubmatch(text)
	declared := ""
	rest := text
	if m != nil {
		name := strings.ToLower(m[1])
		switch name {
		case "socks5", "socks", "socks5h":
			declared = "socks5"
		case "http":
			declared = "http"
		default:
			return ResidentialEntry{}, false
		}
		rest = text[len(m[0]):]
	}
	e := ResidentialEntry{Raw: text, Declared: declared}
	if at := strings.LastIndex(rest, "@"); at >= 0 {
		cred := rest[:at]
		rest = rest[at+1:]
		if i := strings.Index(cred, ":"); i >= 0 {
			e.Username, e.Password = cred[:i], cred[i+1:]
		} else {
			e.Username = cred
		}
	}
	host, portText, ok := splitResidentialHostPort(rest)
	if !ok {
		return ResidentialEntry{}, false
	}
	port, err := strconv.Atoi(portText)
	if err != nil || port < 1 || port > 65535 {
		return ResidentialEntry{}, false
	}
	e.Host, e.Port = host, port
	return e, true
}

func splitResidentialHostPort(rest string) (host, port string, ok bool) {
	if strings.HasPrefix(rest, "[") {
		end := strings.Index(rest, "]")
		if end < 0 || end+1 >= len(rest) || rest[end+1] != ':' {
			return "", "", false
		}
		return rest[1:end], rest[end+2:], true
	}
	i := strings.LastIndex(rest, ":")
	if i <= 0 {
		return "", "", false
	}
	return rest[:i], rest[i+1:], true
}

// FormatBackfillLine 生成回填面板的行：实际协议 + 转义凭据 + IPv6 方括号。
func FormatBackfillLine(e ResidentialEntry, kind string) string {
	auth := ""
	if e.Username != "" {
		auth = url.QueryEscape(e.Username)
		if e.Password != "" {
			auth += ":" + url.QueryEscape(e.Password)
		}
		auth += "@"
	}
	host := e.Host
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		host = "[" + host + "]"
	}
	return fmt.Sprintf("%s://%s%s:%d", kind, auth, host, e.Port)
}

func (e ResidentialEntry) proxyURL(kind string) *url.URL {
	u := &url.URL{Scheme: kind, Host: fmt.Sprintf("%s:%d", bracketHost(e.Host), e.Port)}
	if e.Username != "" {
		if e.Password != "" {
			u.User = url.UserPassword(e.Username, e.Password)
		} else {
			u.User = url.User(e.Username)
		}
	}
	return u
}

func bracketHost(host string) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		return "[" + host + "]"
	}
	return host
}

// AsnInfo 是出口 IP 的 ASN 画像（只取判定需要的字段）。
type AsnInfo struct {
	Type    string
	Org     string
	Country string
}

type asnResponse struct {
	Company struct {
		Type string `json:"type"`
		Name string `json:"name"`
	} `json:"company"`
	ASN struct {
		Org string `json:"org"`
	} `json:"asn"`
	Location struct {
		Country     string `json:"country"`
		CountryCode string `json:"country_code"`
	} `json:"location"`
}

// ParseAsnResponse 解析 ipapi.is 响应；读不出的形态一律归 unknown。
func ParseAsnResponse(payload []byte) AsnInfo {
	var r asnResponse
	if err := json.Unmarshal(payload, &r); err != nil {
		return AsnInfo{Type: "unknown"}
	}
	typ := strings.ToLower(strings.TrimSpace(r.Company.Type))
	if typ == "" {
		typ = "unknown"
	}
	country := r.Location.CountryCode
	if country == "" {
		country = r.Location.Country
	}
	org := r.ASN.Org
	if org == "" {
		org = r.Company.Name
	}
	return AsnInfo{Type: typ, Org: org, Country: country}
}

// IsResidentialAsn 严格口径：只有 isp 算住宅。
func IsResidentialAsn(a AsnInfo) bool { return a.Type == "isp" }

func lookupResidentialAsn(ctx context.Context, client *http.Client, exitIP string) AsnInfo {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, residentialAsnURL+url.QueryEscape(exitIP), nil)
	if err != nil {
		return AsnInfo{Type: "unknown"}
	}
	resp, err := client.Do(req)
	if err != nil {
		return AsnInfo{Type: "unknown"}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return AsnInfo{Type: "unknown"}
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return AsnInfo{Type: "unknown"}
	}
	return ParseAsnResponse(raw)
}

// ProbeResidential 对候选逐条体检。
//
// timeoutMs 为单条总预算（单步）。allowAny=true 时跳过 ASN 住宅判定，
// 只留握手+测速通过的（结果里仍标注 ASN 类型）。
func ProbeResidential(ctx context.Context, entries []ResidentialEntry, allowAny bool, timeoutMs int) []ResidentialOutcome {
	outcomes := make([]ResidentialOutcome, len(entries))
	sem := make(chan struct{}, residentialConcurrency)
	var wg sync.WaitGroup
	for i, e := range entries {
		wg.Add(1)
		go func(idx int, entry ResidentialEntry) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			outcomes[idx] = probeResidentialOne(ctx, entry, allowAny, time.Duration(timeoutMs)*time.Millisecond)
		}(i, e)
	}
	wg.Wait()
	return outcomes
}

func probeResidentialOne(ctx context.Context, entry ResidentialEntry, allowAny bool, timeout time.Duration) ResidentialOutcome {
	kinds := []string{entry.Declared}
	if entry.Declared == "" {
		kinds = []string{"socks5", "http"}
	}
	lastErr := ""
	for _, kind := range kinds {
		if kind == "" {
			continue
		}
		out, err := tryResidentialKind(ctx, entry, kind, timeout, allowAny)
		if err == nil {
			return out
		}
		lastErr = err.Error()
	}
	return ResidentialOutcome{Entry: entry.Raw, Error: firstNonEmpty(lastErr, "握手失败")}
}

func tryResidentialKind(ctx context.Context, entry ResidentialEntry, kind string, timeout time.Duration, allowAny bool) (ResidentialOutcome, error) {
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	transport := &http.Transport{Proxy: http.ProxyURL(entry.proxyURL(kind))}
	client := &http.Client{Transport: transport, Timeout: timeout}

	started := time.Now()
	exitIP, err := fetchResidentialExitIP(ctx, client)
	if err != nil {
		return ResidentialOutcome{}, err
	}
	latency := time.Since(started).Milliseconds()
	asn := lookupResidentialAsn(ctx, &http.Client{Timeout: 8 * time.Second}, exitIP)
	out := ResidentialOutcome{
		Entry: formatResidentialEntry(entry, kind), Kind: kind, ExitIP: exitIP,
		ASNType: asn.Type, ASNOrg: asn.Org, Country: asn.Country, LatencyMs: latency,
	}
	if !allowAny && !IsResidentialAsn(asn) {
		out.Error = fmt.Sprintf("出口 ASN 类型为 %s，不是住宅（isp）", firstNonEmpty(asn.Type, "unknown"))
		return out, nil
	}
	out.SpeedMBps = residentialSpeedOf(ctx, client, timeout)
	out.OK = true
	return out, nil
}

func formatResidentialEntry(e ResidentialEntry, kind string) string {
	return FormatBackfillLine(e, kind)
}

func fetchResidentialExitIP(ctx context.Context, client *http.Client) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, residentialExitURL, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("出口查询返回 HTTP %d", resp.StatusCode)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	if err != nil {
		return "", err
	}
	var payload struct {
		IP string `json:"ip"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil || payload.IP == "" {
		return "", fmt.Errorf("出口查询没有返回可识别的 IP")
	}
	return payload.IP, nil
}

func residentialSpeedOf(ctx context.Context, client *http.Client, _ time.Duration) float64 {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, residentialSpeedURL, nil)
	if err != nil {
		return 0
	}
	started := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		return 0
	}
	defer func() { _ = resp.Body.Close() }()
	n, err := io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<20))
	if err != nil || n == 0 {
		return 0
	}
	ms := time.Since(started).Milliseconds()
	if ms <= 0 {
		return 0
	}
	return float64(n) / (float64(ms) / 1000) / 1048576
}

// schemeRE 与 CLI 的 scheme 判据同口径。
var schemeRE = regexp.MustCompile(`^([a-z][a-z0-9+.-]*):\/\/`)
