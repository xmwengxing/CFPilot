package server

// 本文件实现「优选类」API。
//
// ## 与 Electron 版的对应关系
//
//	window.cfpilot.runScan(params)        → POST /api/scan/run
//	window.cfpilot.detectScanHost()       → POST /api/scan/detect-host
//	window.cfpilot.detectScanPath()       → POST /api/scan/detect-path
//	window.cfpilot.listScanCountries()    → GET  /api/scan/countries
//	window.cfpilot.checkEnvironment()     → POST /api/scan/env-check
//
// 扫描与部署一样是长任务（几十秒到几分钟），所以同样用：
//   1. POST /api/scan/run 立即返回 { started: true }
//   2. 进度通过 SSE 的 `log` 事件推送
//   3. 完成后推送 `scan-result` 事件（含 entries / copyable / stats）

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/safe"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/store"
)

// scanState 记录当前扫描任务状态（同一时刻只允许一个扫描）。
//
// 同时保留最近一次优选的进度快照，供界面切换页面、重新打开窗口或刷新后
// 立即恢复进度条状态（避免切页后进度条消失）。
type scanState struct {
	mu       sync.Mutex
	running  bool
	cancel   context.CancelFunc
	hasState bool
	host     string
	pct      int
	stage    string
	text     string
	done     int
	total    int
	message  string
	finished bool
	ok       bool
}

// calcScanProgress 按与前端一致的阶段权重把进度消息映射为阶段名与总进度百分比。
func calcScanProgress(message string, done, total int) (stage string, pct int, text string) {
	switch {
	case strings.Contains(message, "粗筛"):
		stage = "全量粗筛"
	case strings.Contains(message, "阶段一") || strings.Contains(message, "TCP"):
		stage = "连通性"
	case strings.Contains(message, "阶段二") || strings.Contains(message, "TLS") || strings.Contains(message, "101"):
		stage = "协议验证"
	case strings.Contains(message, "阶段三") || strings.Contains(message, "测速"):
		stage = "性能测速"
	default:
		stage = "处理中"
	}
	local := 0.05
	if total > 0 {
		local = float64(done) / float64(total)
		if local < 0 {
			local = 0
		}
		if local > 1 {
			local = 1
		}
	}
	base, span := 0.0, 5.0
	switch stage {
	case "连通性":
		base, span = 0, 25
	case "协议验证":
		base, span = 25, 20
	case "全量粗筛":
		base, span = 45, 10
	case "性能测速":
		base, span = 55, 40
	}
	pct = int(math.Round(base + local*span))
	if pct < 1 {
		pct = 1
	}
	if pct > 99 {
		pct = 99
	}
	if total > 0 {
		text = fmt.Sprintf("%s %d/%d", stage, done, total)
	} else {
		text = stage
	}
	return stage, pct, text
}

func (s *Server) setScanProgressStart(host string) {
	s.scan.mu.Lock()
	s.scan.hasState = true
	s.scan.host = host
	s.scan.pct = 1
	s.scan.stage = "处理中"
	s.scan.text = "处理中"
	s.scan.done = 0
	s.scan.total = 0
	s.scan.message = "扫描任务已启动"
	s.scan.finished = false
	s.scan.ok = false
	s.scan.mu.Unlock()
}

func (s *Server) updateScanProgressState(p scan.Progress, msg string) {
	stage, pct, text := calcScanProgress(msg, p.Done, p.Total)
	s.scan.mu.Lock()
	if s.scan.running {
		s.scan.hasState = true
		if pct > s.scan.pct {
			s.scan.pct = pct
		}
		s.scan.stage = stage
		s.scan.text = text
		s.scan.done = p.Done
		s.scan.total = p.Total
		s.scan.message = msg
		s.scan.finished = false
	}
	s.scan.mu.Unlock()
}

// setScanProgressNote 更新进度文案（阶段与百分比不动）。
// 用于「正在取回清单」这类没有候选计数的前置步骤。
func (s *Server) setScanProgressNote(text string) {
	s.scan.mu.Lock()
	if s.scan.running {
		s.scan.hasState = true
		s.scan.text = text
		s.scan.message = text
		s.scan.finished = false
	}
	s.scan.mu.Unlock()
}

// markScanCanceled 标明本轮是被用户停止的，而不是跑失败。
// 百分比停在取消时到达的位置：这让「停在哪一步」可读，也不会假装跑完了。
func (s *Server) markScanCanceled() {
	s.scan.mu.Lock()
	s.scan.hasState = true
	s.scan.finished = true
	s.scan.ok = false
	s.scan.stage = "已停止"
	s.scan.text = "已停止"
	s.scan.mu.Unlock()
}

func (s *Server) finishScanProgressState(ok bool) {
	s.scan.mu.Lock()
	s.scan.hasState = true
	s.scan.finished = true
	s.scan.ok = ok
	if ok {
		s.scan.pct = 100
		s.scan.stage = "优选完成"
		s.scan.text = "已完成"
	} else {
		s.scan.pct = 0
		s.scan.stage = "优选未完成"
		s.scan.text = "未完成"
	}
	s.scan.mu.Unlock()
}

// registerScanRoutes 挂载优选相关路由。
func (s *Server) registerScanRoutes(mux *http.ServeMux) {
	mux.HandleFunc("/api/scan/run", s.guard(s.handleScanRun))
	mux.HandleFunc("/api/scan/status", s.guard(s.handleScanStatus))
	mux.HandleFunc("/api/scan/cancel", s.guard(s.handleScanCancel))
	mux.HandleFunc("/api/scan/detect-host", s.guard(s.handleScanDetectHost))
	mux.HandleFunc("/api/scan/detect-path", s.guard(s.handleScanDetectPath))
	mux.HandleFunc("/api/scan/countries", s.guard(s.handleScanCountries))
	mux.HandleFunc("/api/scan/env-check", s.guard(s.handleScanEnvCheck))
	mux.HandleFunc("/api/scan/parse-candidates", s.guard(s.handleScanParseCandidates))
	mux.HandleFunc("/api/scan/scanner-token", s.guard(s.handleScanScannerToken))
	mux.HandleFunc("/api/scan/push-results", s.guard(s.handleScanPushResults))
	// 一键优选（托盘菜单与界面按钮共用）
	mux.HandleFunc("/api/scan/quick", s.guard(s.handleScanQuick))
	// 优选历史（读取 / 删除）与单 IP 复测
	mux.HandleFunc("/api/scan/history", s.guard(s.handleScanHistory))
	mux.HandleFunc("/api/scan/quality-report", s.guard(s.handleIPQualityReport))
	// 质量检测：把「未执行」的证据补齐并写回历史（纯净度 + 分层复测）
	mux.HandleFunc("/api/scan/quality-check", s.guard(s.handleQualityCheck))
	// 本机出口识别（实验性、显式触发；测的是本机网络出口，非候选 IP 出口）
	mux.HandleFunc("/api/scan/quality-egress", s.guard(s.handleQualityEgress))
	// 穿候选隧道的兼容性与候选出口识别（实验性、显式触发）
	mux.HandleFunc("/api/scan/quality-compat", s.guard(s.handleQualityCompat))
	mux.HandleFunc("/api/scan/quality-tunnel-egress", s.guard(s.handleQualityTunnelEgress))
	// 自适应效果 A/B 对照（同一档案、同一域名下的开/关对照）
	mux.HandleFunc("/api/scan/adaptive-effect", s.guard(s.handleAdaptiveEffect))
	mux.HandleFunc("/api/scan/re-test", s.guard(s.handleScanReTest))
}

// scanRequest 是扫描请求体（字段与 Electron 版 ScanParams 对齐）。
type scanRequest struct {
	Host           string `json:"host"`
	WSPath         string `json:"wsPath"`
	ProbePath      string `json:"probePath"`
	ProbeTransport string `json:"probeTransport"`
	XHTTPPath      string `json:"xhttpPath"`
	Sample         int    `json:"sample"`
	// Family 是地址族：auto / v4 / v6 / both（空 = auto）。
	//
	// auto = 先做 IPv6 环境预检（本机公网地址 + 默认路由 + 活跃段金丝雀连通），
	// 通了才让 IPv6 参与采样；不通则退回纯 IPv4 并给出
	// 「当前网络环境不具备 IPv6 测速条件」与排查建议 —— 不会把一半预算
	// 烧在必然超时的候选上（对照 CLI 的 --family）。
	Family    string `json:"family"`
	Top       int    `json:"top"`
	SkipSpeed bool   `json:"skipSpeed"`
	// MinSpeedMBps 是下行速度下限（MB/s）：稳态吞吐低于它的候选淘汰。0 = 不过滤。
	// 与 skipSpeed 互斥（跳过测速时没有速度值可用）。
	// 对应 CLI 的 --min-speed。
	MinSpeedMBps float64  `json:"minSpeedMBps"`
	Countries    []string `json:"countries"`

	// NoCallback 为 true 表示「只输出列表，不回填面板」
	NoCallback bool `json:"noCallback"`
	// CallbackURL 自定义回填地址（留空由 host 推导）
	CallbackURL string `json:"callbackUrl"`
	// ScanToken 回填用的令牌（面板一次性令牌 / SCANNER_TOKEN）
	ScanToken string `json:"scanToken"`

	// 自定义候选（留空则自动从网段采样）
	Candidates string `json:"candidates"`
	// MergedSources 是选中参与本次优选的数据源清单 ID。
	//
	// 与 Candidates 可以同时存在：清单地址与手填地址合并去重后一起测，
	// 结果按来源分组，用户才能看到「清单比网段采样快多少」。
	MergedSources []string `json:"mergedSources"`
	// SampleSources 为 true 表示即使给了 Candidates 也要追加网段采样。
	SampleSources bool `json:"sampleSources"`
	// 端口，默认 443
	Port int `json:"port"`

	// 阶段参数（留 0 用默认值）
	Concurrency      int `json:"concurrency"`
	TCPTimeoutMs     int `json:"tcpTimeoutMs"`
	TLSConcurrency   int `json:"tlsConcurrency"`
	TLSTimeoutMs     int `json:"tlsTimeoutMs"`
	ProbeLimit       int `json:"probeLimit"`
	ProbeConcurrency int `json:"probeConcurrency"`
	SpeedLimit       int `json:"speedLimit"`
	// TwoStageSpeed 两轮测速开关：界面默认勾选，关闭则回到旧的「按延迟取前 N」。
	// 对照 CLI 的 --two-stage-speed（默认关闭）。
	TwoStageSpeed bool `json:"twoStageSpeed"`
	// CoarseSpeedLimit 粗筛候选上限，0 = 用内核默认 120。
	CoarseSpeedLimit int `json:"coarseSpeedLimit"`
	SpeedConcurrency int `json:"speedConcurrency"`
	// SpeedConnections 是每个候选的并发连接数（对照 CLI 的 --speed-conns，默认 3）。
	//
	// 界面早已在 runScan 里传这个字段（optSpeedConns），但后端此前没解，
	// 于是「测速并发连接数」输入框对桌面版完全无效。
	SpeedConnections int `json:"speedConnections"`
	// SpeedDurationMs 是单次测量时长（对照 CLI 的 --speed-duration，默认 6000）。
	// 同上：界面 optSpeedDur 一直有传，后端此前丢弃。
	SpeedDurationMs int `json:"speedDurationMs"`
	SpeedBytes      int `json:"speedBytes"`

	// VerifyPayload 开启阶段二的 PING/PONG 响应体内容校验（CLI 默认严格模式）。
	// 不传（旧客户端 / 0 值）保持「只看 101」行为；目标没有探针端点时
	// 扫描器会自动降级回纯 101。
	VerifyPayload bool `json:"verifyPayload"`
	// 给了 UUID 或 TrojanPassword 时才跑阶段二点五真实隧道校验。
	// 这些是本地桌面版接口的参数，不要写进日志。
	UUID             string `json:"uuid"`
	TrojanPassword   string `json:"trojanPassword"`
	VerifyTargetHost string `json:"verifyTargetHost"`
	VerifyTargetPort int    `json:"verifyTargetPort"`
}

// handleScanRun 启动扫描（异步）。
func (s *Server) handleScanRun(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	var req scanRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体不是合法 JSON"})
		return
	}

	host := strings.TrimSpace(req.Host)
	if host == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": "缺少域名：优选必须知道用哪个域名做 TLS SNI / HTTP Host。" +
				"可以点「自动识别域名」从已部署实例读取。",
		})
		return
	}
	// 去掉协议前缀，只留主机名
	host = strings.TrimPrefix(host, "https://")
	host = strings.TrimPrefix(host, "http://")
	host = strings.TrimSuffix(host, "/")

	// 候选来源：网段采样 / 手填列表 / 数据源清单三者可同时生效。
	//
	// 「补采网段」判据：**三种来源一个都没给**时才补默认采样，
	// 或者界面明确要求合并采样（SampleSources=true）。
	//
	// ⚠️ 不能只看 customRaw == ""：用户只勾数据源清单（没勾自定义列表）时，
	// customRaw 也是空的，旧判据会误判成「没给候选」而追加 6556 个网段采样，
	// 结果候选里混进大量未勾选来源的地址（界面却显示网段采样已置灰）。
	customRaw := strings.TrimSpace(req.Candidates)
	sourceIDs := normalizeSourceIDs(req.MergedSources)
	wantSample := shouldSampleCandidates(customRaw, sourceIDs, req.SampleSources)
	if customRaw != "" {
		// ⚠️ 手填清单是「有多少就试多少」，没有采样预算兜着。
		// 一次几万个候选 = 对几万个边缘 IP 逐个握手：
		// 本机扛不住，也会成为平台风控的典型特征。
		if got := len(scan.ParseCandidateList(customRaw)); got > maxCustomCandidates {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": fmt.Sprintf(
					"手填候选 %d 个，超过上限 %d —— 请分批；清单来源请用「数据源清单」选择，不占这条上限",
					got, maxCustomCandidates),
			})
			return
		}
	}
	// 实验性：开启自适应采样时按本机网络档案调整网段权重。
	// 上下文要在生成候选与结束保存之间保持同一份（观测是在扫描过程中写入的）。
	adaptive := s.prepareAdaptive()

	// ⚠️ 运行态从这里就开始登记，而不是等建连阶段。
	//
	// 地址族预检与拉清单都是网络操作，最长可以拖到几十秒；
	// 这期间界面已经显示「正在优选」，用户点「停止优选」必须能真的中断。
	// 原先 running 要等候选建完才置位，那段时间里取消接口只会回
	// 「当前没有进行中的扫描」，按钮看起来毫无反应。
	s.scan.mu.Lock()
	if s.scan.running {
		s.scan.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]any{"error": "已有扫描正在进行，请等待完成或先取消"})
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.scan.running = true
	s.scan.cancel = cancel
	s.scan.mu.Unlock()

	// 还没走到后台扫描就返回（参数错误 / 取消 / 拉清单失败）时释放运行态，
	// 否则下一次点「开始优选」会一直撞「已有扫描正在进行」。
	started := false
	defer func() {
		if started {
			return
		}
		stopped := ctx.Err() != nil
		s.scan.mu.Lock()
		s.scan.running = false
		s.scan.cancel = nil
		// 没进入建连就退出（参数被拒 / 拉清单失败 / 被取消）时，
		// 状态不能一直停在「处理中、未结束」——/api/scan/status 会一直报 running=false、finished=false。
		if s.scan.hasState && !s.scan.finished {
			s.scan.finished = true
			s.scan.ok = false
			if stopped {
				s.scan.stage = "已停止"
				s.scan.text = "已停止"
			} else {
				s.scan.stage = "未启动"
				s.scan.text = "未启动"
			}
		}
		s.scan.mu.Unlock()
		cancel()
	}()
	s.setScanProgressStart(host)

	// ---- 地址族解析（auto → v4 / both）----
	//
	// 顺序与 CLI 的 resolveCandidatePlan 一致：先查 AAAA 拿活跃前缀，
	// 再做金丝雀预检，最后按结论决定 v6 参不参与。
	// ⚠️ 预检**只读**：失败时既不生成 v6 候选，也不写任何负向观测。
	family, ipv6Env, extraIPv6 := s.resolveFamily(req.Family, host)

	// 选了机房地区时，若所选机房不可能落在任何 IPv6 活跃段上，就跳过 v6。
	//
	// 根因：IPv6 活跃段表实测只覆盖 AMS/FRA/SIN/SJC（见 scan.ipv6ActiveColos），
	// 选 TW/JP/KR/HK 这类东亚机房时，v6 候选 100% 不可能命中筛选 —— 它们
	// 只会挤占阶段二名额，并在「东亚 v4 全失败」时借放宽逻辑混进结果，
	// 表现为「选了日本却出现法兰克福」。让它们从源头不进入采样即可。
	//
	// 判据用机房交集而非硬编码「东亚」，所以将来权重表加了 NRT 段会自动生效。
	if len(req.Countries) > 0 && family != "v4" {
		want := scan.ExpandCountryFilter(req.Countries)
		if !scan.ColosCanUseIPv6(want) {
			family = "v4"
			extraIPv6 = nil
			s.logLevel("所选地区在 IPv6 活跃段没有对应机房，已跳过 IPv6 采样（避免其它地区节点混入）", "info")
		}
	}

	var sample []string
	if wantSample {
		sampleNum := req.Sample
		if sampleNum <= 0 {
			sampleNum = 500
		}
		sample = s.sampleCandidates(adaptive, sampleNum, len(req.Countries) > 0, family, extraIPv6)
	}
	// 拉清单放在建连之前：慢来源只推迟开始，不改变校验阶段的计时口径。
	// 用扫描上下文派生：这一步也在「停止优选」的管辖范围内。
	if len(sourceIDs) > 0 {
		s.setScanProgressNote(fmt.Sprintf("正在取回 %d 份清单…", len(sourceIDs)))
	}
	fetchCtx, fetchCancel := context.WithTimeout(ctx, candidateSourceTimeout)
	batch := s.buildSourceBatch(fetchCtx, sample, customRaw, sourceIDs)
	fetchCancel()
	if ctx.Err() != nil {
		// 200 + canceled：适配层据此立刻结束等待，不必再等 scan-result
		// （此时后台还没启动，根本不会有结果事件）。
		writeJSON(w, http.StatusOK, map[string]any{
			"started": false, "canceled": true, "error": "已停止本次优选",
		})
		return
	}
	// 清单解析出的候选数（不是取回的清单份数）：取回 1 份并解析出 14 个地址时是 14。
	sourceParsed := 0
	for _, c := range batch.Counts {
		sourceParsed += c.Count
	}
	if err := candidateSourcePlanError(len(sample), len(scan.ParseCandidateList(customRaw)), sourceIDs, sourceParsed); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	candidates := batch.List
	if len(candidates) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "未能生成候选 IP"})
		return
	}
	s.logLevel(fmt.Sprintf("候选 %d 个，来源：%s", len(candidates), strings.Join(batch.Labels, " / ")), "info")

	// 进度节流器（见 scan.ProgressThrottle）
	throttle := scan.NewProgressThrottle()

	opt := scan.Options{
		Host:       host,
		Port:       req.Port,
		Candidates: candidates,
		// ⚠️ WSPath 与 ProbePath 必须**分别赋值**，不能互相回落
		//
		//
		// 早期写成 firstNonEmpty(req.WSPath, req.ProbePath, default)，
		// 于是只传 wsPath 时 ProbePath 也变成了代理路径，
		// 测速阶段 GET 一个 WebSocket 端点，只拿到 17 字节，
		// 算出来 0.000004 MB/s。
		WSPath:           firstNonEmpty(req.WSPath, scan.ProbeDefaultPath),
		ProbePath:        firstNonEmpty(req.ProbePath, scan.ProbeDefaultPath),
		ProbeTransport:   strings.TrimSpace(req.ProbeTransport),
		XHTTPPath:        strings.TrimSpace(req.XHTTPPath),
		Countries:        req.Countries,
		Concurrency:      req.Concurrency,
		TCPTimeoutMs:     req.TCPTimeoutMs,
		TLSConcurrency:   req.TLSConcurrency,
		TLSTimeoutMs:     req.TLSTimeoutMs,
		ProbeLimit:       req.ProbeLimit,
		ProbeConcurrency: req.ProbeConcurrency,
		SpeedLimit:       req.SpeedLimit,
		// 跳过测速：界面「测速 = 关」传的就是它。
		//
		// ⚠️ 早前这里漏了这个字段（req.SkipSpeed 只进了历史记录），
		// 于是界面选「关」也照样跑阶段三测速 —— 与 CLI 的 --speed-mode off 不一致，
		// 用户以为跳过测速会更快，实际还要等完整的测速窗口。
		SkipSpeed: req.SkipSpeed,
		// 两轮测速：界面开关直接透传，不传（旧客户端 / 0 值）保持旧行为。
		TwoStageSpeed:    req.TwoStageSpeed,
		CoarseSpeedLimit: req.CoarseSpeedLimit,
		SpeedConcurrency: req.SpeedConcurrency,
		SpeedConnections: req.SpeedConnections,
		SpeedDurationMs:  req.SpeedDurationMs,
		SpeedBytes:       req.SpeedBytes,
		Top:              req.Top,
		// 下行速度下限（0 = 不过滤），与 CLI 的 --min-speed 同口径。
		MinSpeedMBps: req.MinSpeedMBps,
		// 阶段二严格校验与阶段二点五真实隧道校验（可选，默认保持旧行为）。
		VerifyPayload:    req.VerifyPayload,
		UUID:             strings.TrimSpace(req.UUID),
		TrojanPassword:   strings.TrimSpace(req.TrojanPassword),
		VerifyTargetHost: strings.TrimSpace(req.VerifyTargetHost),
		VerifyTargetPort: req.VerifyTargetPort,
		// 实验性：把每个候选的真实成败喂给网络档案（未开启时为 nil）。
		ProbeObserver: s.observer(adaptive),
		Progress: func(p scan.Progress) {
			// ⚠️ **必须节流**。
			//
			// 三个阶段都是**逐候选**回调的，默认采样 6556 时
			// 单次扫描会产生 7000+ 条日志（真机实测 15349 条 / 1 MB），
			// 把运行日志窗口完全冲垮 —— 关键信息（阶段切换 / 结果）全被淹没。
			//
			// 节流后单次扫描约 150~200 条（见 scan.ProgressThrottle）。
			if !throttle.ShouldReport(p) {
				return
			}
			msg := p.Message
			if p.Total > 0 {
				msg = fmt.Sprintf("%s（%d/%d）", p.Message, p.Done, p.Total)
			}
			s.updateScanProgressState(p, msg)
			s.logf(msg)
		},
	}

	s.logf(fmt.Sprintf("开始优选：域名 %s，候选 %d 个（地址族 %s）", host, len(candidates), family))
	if ipv6Env != nil && ipv6Env.Status != scan.IPv6EnvOK {
		s.logLevel(ipv6Env.Message, "warn")
		for _, advice := range ipv6Env.Advice {
			s.logLevel("   · "+advice, "info")
		}
	}

	started = true
	go func() {
		defer func() {
			s.scan.mu.Lock()
			s.scan.running = false
			s.scan.cancel = nil
			s.scan.mu.Unlock()
			cancel()
		}()

		// ⚠️ **panic 兜底**：扫描跑在后台 goroutine 里，
		// 这里 panic 会让**整个进程**退出（托盘 + 服务 + 日志一起消失），
		// 而 panic 信息在托盘模式下的 stderr 里用户看不见 ——
		// 表现就是「服务莫名被强制退出」。
		//
		// 接住 → 记日志（含堆栈）→ 报给界面，进程继续跑。
		defer func() {
			if r := safe.Recover("优选扫描"); r != nil {
				s.finishScanProgressState(false)
				s.logLevel("优选过程发生内部错误，详情已记入日志（服务继续运行）", "err")
				s.events.publish("scan-result", map[string]any{
					"ok":    false,
					"error": "优选过程发生内部错误，详情已记入日志",
				})
			}
		}()

		sum, err := scan.Run(ctx, opt)
		// 取消优先于一切结果处理：阶段一是逐候选并行探针，
		// 取消后 scan.Run 可能带着部分结果正常返回，
		// 不放行的话用户按了「停止」仍会看到一批「少而快」的假结果并写进历史。
		if ctx.Err() != nil {
			s.markScanCanceled()
			s.logLevel("已停止本次优选，结果未保存", "warn")
			s.events.publish("scan-result", map[string]any{
				"ok": false, "canceled": true, "error": "已停止本次优选",
			})
			return
		}
		if err != nil {
			s.finishScanProgressState(false)
			s.logLevel("优选失败："+err.Error(), "err")
			s.events.publish("scan-result", map[string]any{
				"ok":    false,
				"error": err.Error(),
			})
			return
		}

		// 转成界面期望的形态。
		//
		// source 是该候选的来路标签（网段采样 / 自定义列表 / 清单名）：
		// 结果表用它分组，界面据此算出「哪种来源更快」——
		// 这是把清单价值讲清楚的唯一依据，不写死任何形容词。
		entries := make([]map[string]any, 0, len(sum.Entries))
		for _, e := range sum.Entries {
			entries = append(entries, map[string]any{
				"ip":      e.IP,
				"port":    e.Port,
				"colo":    e.Colo,
				"city":    scan.ColoNameOf(e.Colo),
				"latency": e.Latency,
				"tlsMs":   e.TLSMs,
				"speed":   e.Speed,
				"source":  batch.Input[e.IP],
				// TCP 建连耗时与测速峰值：界面「TCP(ms)」列与质量报告要用。
				"tcpMs":     e.TCPMs,
				"peakSpeed": e.PeakSpeed,
			})
		}

		// 回填与可复制列表**包含 IPv6**：备注里带 `IPv4_` / `IPv6_` 族标记，
		// 订阅节点名因此自动分成 `优选IPv4_…` / `优选IPv6_…`，Clash 侧再按族分组，
		// 客户端没开 IPv6 时选 IPv4 组即可 —— 不需要在回填这一层拦。
		payload := map[string]any{
			"ok":       true,
			"entries":  entries,
			"copyable": formatCopyable(sum.Entries),
			"stats":    sum.Stats,
			"host":     host,
			// 地址族与 IPv6 环境预检结论：界面据此提示「为什么这次没有 v6 节点」
			"family":  family,
			"ipv6Env": ipv6Env,
			// 按来源分组的候选数与实测均速：界面「用清单再跑一次」的对比行用它
			"sourceSummaries": summarizeSources(batch, sum.Entries),
		}

		// ---- 结果明细分条打到日志----
		//
		// 早期只在日志里打一行「优选完成：N 个可用节点，最快 X MB/s」，
		// 具体每个 IP 的机房 / TLS / TCP / 下行全都不显示 ——
		// 用户无法在日志里核对结果，也看不到测速是否真的在跑。
		if len(sum.Entries) > 0 {
			s.logLevel(fmt.Sprintf("优选完成：%d 个可用节点", len(sum.Entries)), "ok")
			s.logLevel("排名  地址                     机房  TLS(ms)  TCP(ms)  稳态(MB/s)", "info")
			for i, e := range sum.Entries {
				if i >= 30 {
					s.logLevel(fmt.Sprintf("  …（其余 %d 条见页面表格）", len(sum.Entries)-30), "info")
					break
				}
				s.logLevel(fmt.Sprintf("%4d  %-23s  %-4s  %6d  %7d  %9.3f",
					i+1,
					fmt.Sprintf("%s:%d", scan.FormatHost(e.IP), e.Port),
					orDash(e.Colo),
					e.TLSMs,
					e.Latency,
					e.Speed,
				), "info")
			}
			s.logLevel("可复制格式（粘贴到面板「手动优选 IP」框）：", "info")
			s.logLevel(formatCopyable(sum.Entries), "info")
		} else {
			s.logLevel("优选完成，但没有可用节点（检查域名 / WS 路径 / 采样数）", "warn")
		}

		// ---- 回填面板（对应界面「不回填面板，只输出列表」勾选框）----
		//
		// 勾选「不回填」时界面会传 noCallback=true，这里就跳过。
		// 之前这个开关完全没接线，无论勾不勾行为都一样。
		if req.NoCallback {
			s.logLevel("· 已跳过回填（按「不回填面板，只输出列表」的要求）", "info")
		} else if len(sum.Entries) > 0 {
			s.doPanelCallback(ctx, host, sum.Entries, req.ScanToken)
		}

		// ---- 写入优选历史（成功即留底，前端只读不写）----
		//
		// 放在 publish 之前：界面收到 scan-result 后刷新历史列表时，
		// 本次会议已经在文件里了。
		stats := historyStats(sum)
		sessionID := s.saveScanHistory("local", host, opt.WSPath, opt.ProbePath, req.SkipSpeed, sum.Entries, adaptive.profileID, stats, adaptive.enabled, s.exploreRateOf())
		payload["sessionId"] = sessionID
		// 标注本轮是否用了自适应采样（界面据此提示，样本也据此做 A/B 对照）。
		payload["adaptive"] = map[string]any{
			"enabled":      adaptive.enabled,
			"profileId":    adaptive.profileID,
			"profileLabel": adaptive.profileLabel,
			"exploreRate":  s.exploreRateOf(),
		}

		// 实验性：把本轮观测写回网络档案（未开启时不做任何事）。
		s.saveAdaptive(adaptive)

		s.finishScanProgressState(len(sum.Entries) > 0)
		s.events.publish("scan-result", payload)
	}()

	writeJSON(w, http.StatusOK, map[string]any{
		"started":    true,
		"candidates": len(candidates),
		"note":       "扫描已开始，进度会通过 SSE 实时推送",
	})
}

// shouldSampleCandidates 决定本次优选是否追加默认网段采样。
//
// 三种来源（网段采样 / 自定义列表 / 数据源清单）一个都没有时补采样，
// 保证「什么都没勾」也能跑出结果；用户显式给了任一来源时只尊重所选，
// 除非界面明确要求把网段采样也合并进来。
func shouldSampleCandidates(customRaw string, sourceIDs []string, sampleSources bool) bool {
	if sampleSources {
		return true
	}
	return strings.TrimSpace(customRaw) == "" && len(sourceIDs) == 0
}

// resolveFamily 解析地址族（auto → v4 / both），并给出 IPv6 环境预检结论。
//
// 返回值：解析后的族、预检结论（未涉及 v6 时为 nil）、运行期发现的活跃 48 位前缀。
//
// ## auto 的解析规则（与 CLI 的 resolveCandidatePlan 一致）
//
//	显式 v4        → 直接纯 v4，零预检开销
//	显式 v6 / both → 照做，预检只用来提示，不阻断（用户明确要求了）
//	auto + 预检通过 → both
//	auto + 预检不通过 / 没有活跃前缀 → 纯 v4，且**不写任何负向观测**
func (s *Server) resolveFamily(familyRaw, host string) (string, *scan.IPv6EnvResult, []string) {
	family := strings.ToLower(strings.TrimSpace(familyRaw))
	switch family {
	case "":
		family = "auto"
	case "auto", "v4", "v6", "both":
	default:
		// 界面只会传这四种；异常值按 auto 处理，不该让整个扫描失败
		family = "auto"
	}
	if family == "v4" {
		return family, nil, nil
	}

	extra := scan.DiscoverIPv6Prefixes([]string{host}, 6*time.Second)
	pool := append(scan.IPv6ActivePrefixes(), extra...)
	if len(pool) == 0 {
		// 一个已知可用的活跃段都没有（静态表被清空 + AAAA 也查不到）
		if family == "auto" {
			return "v4", nil, nil
		}
		return family, nil, nil
	}
	env := scan.DetectIPv6Env(scan.CanaryAddresses(pool, 3), 1500*time.Millisecond)
	if family == "auto" && env.Status != scan.IPv6EnvOK {
		return "v4", &env, extra
	}
	return family, &env, extra
}

// handleScanStatus 返回当前或最近一次优选任务的进度状态。
//
// 界面切换页面、切换子页签或刷新后调用此接口恢复进度条，
// 避免任务仍在后台运行但页面上进度条消失。
func (s *Server) handleScanStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 GET/POST"})
		return
	}
	s.scan.mu.Lock()
	resp := map[string]any{
		"running":  s.scan.running,
		"hasState": s.scan.hasState,
		"host":     s.scan.host,
		"pct":      s.scan.pct,
		"stage":    s.scan.stage,
		"text":     s.scan.text,
		"done":     s.scan.done,
		"total":    s.scan.total,
		"message":  s.scan.message,
		"finished": s.scan.finished,
		"ok":       s.scan.ok,
	}
	s.scan.mu.Unlock()
	writeJSON(w, http.StatusOK, resp)
}

// handleScanCancel 取消正在进行的扫描。
func (s *Server) handleScanCancel(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}
	s.scan.mu.Lock()
	cancel := s.scan.cancel
	running := s.scan.running
	s.scan.mu.Unlock()

	if !running || cancel == nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "note": "当前没有进行中的扫描"})
		return
	}
	cancel()
	s.logLevel("已请求取消扫描", "warn")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "note": "取消请求已发出"})
}

// handleScanDetectHost 自动识别数据面域名。
//
// 优先用自定义域名，没有则用 pages.dev 子域名。
// 数据来自 KV 里的部署清单 —— 用户不用记域名。
func (s *Server) handleScanDetectHost(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	profile, err := s.store.Active()
	if err != nil || profile == nil || strings.TrimSpace(profile.CfToken) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "尚未保存 API Token"})
		return
	}
	if strings.TrimSpace(profile.AccountID) == "" || strings.TrimSpace(profile.KVNamespaceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请先检测账号并选择 KV"})
		return
	}

	client := cfapi.New(cfapi.Options{Token: profile.CfToken, APIBase: s.cfBase})
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	raw, ok := client.GetKVValue(ctx, profile.AccountID, profile.KVNamespaceID, deploy.ManifestKey)
	if !ok || strings.TrimSpace(raw) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": "没有找到部署清单。请先在「部署」页完成一次部署。",
		})
		return
	}
	var m deploy.Manifest
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "部署清单格式损坏"})
		return
	}

	// 节点域名：**以平台上的真实绑定为准**（清单可能已被写脏）。
	//
	// 真机事故（2026-11-02）：清单里的 dataCustomDomain 是另一个账号的域名，
	// 照着它回填 → 用户看不出填错 → 更新部署再次写坏 DATA_HOST。
	hostCtx, cancelHost := nodeHostContext(ctx)
	nodeHost := s.resolveNodeHost(hostCtx, client, profile.AccountID, &m)
	cancelHost()

	if nodeHost.Host == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"error": nodeHost.Warning,
		})
		return
	}

	s.logf(fmt.Sprintf("识别到数据面域名：%s（来源：%s）", nodeHost.Host, nodeHost.Source))
	if nodeHost.Stale {
		s.logf("⚠ 部署清单里记的数据面域名（" + nodeHost.ManifestValue + "）与平台实际绑定的不一致，已按平台实际值为准")
	}
	// warning 一并返回：项目读不到 / 确实没绑自定义域名时，界面要能说明原因，
	// 否则用户「明明绑了域名却识别成 pages.dev」时完全无从判断。
	warning := nodeHost.Warning

	// 数据面有自定义域名、控制面却还是 pages.dev → 几乎一定是「只绑了一个项目」。
	//
	// 这是最容易踩的坑：两个 Pages 项目要**各自**绑域名，
	// 而面板登录与回填只能打控制面。用户在数据面上绑好域名后，
	// 会以为回填也会走它 —— 结果打到 pages.dev，在部分网络下直接 TLS 握手超时。
	if strings.Contains(nodeHost.Source, "自定义") {
		ctrlCtx, cancelCtrl := nodeHostContext(ctx)
		ctrl := s.resolveControlHost(ctrlCtx, client, profile.AccountID, &m)
		cancelCtrl()
		if strings.HasSuffix(strings.ToLower(ctrl.Host), ".pages.dev") {
			extra := "回填与面板登录走的是控制面（" + ctrl.Host + "），那边的自定义域名还没绑。" +
				"两个 Pages 项目需要各自绑定域名。"
			if warning == "" {
				warning = extra
			} else {
				warning += "\n" + extra
			}
		}
	}

	if warning != "" {
		s.logLevel(warning, "warn")
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"host":    nodeHost.Host,
		"source":  nodeHost.Source,
		"stale":   nodeHost.Stale,
		"warning": warning,
	})
}

// handleScanDetectPath 自动识别数据面 WS 路径。
//
// 从 KV 的 CONFIG 里读 wsPath，读不到就回落默认 /__edge_probe。
func (s *Server) handleScanDetectPath(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	profile, err := s.store.Active()
	if err != nil || profile == nil || strings.TrimSpace(profile.CfToken) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "尚未保存 API Token"})
		return
	}
	if strings.TrimSpace(profile.AccountID) == "" || strings.TrimSpace(profile.KVNamespaceID) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请先检测账号并选择 KV"})
		return
	}

	client := cfapi.New(cfapi.Options{Token: profile.CfToken, APIBase: s.cfBase})
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()

	path := scan.ProbeDefaultPath
	xhttpPath := "/xhttp"
	source := "默认值"

	if raw, ok := client.GetKVValue(ctx, profile.AccountID, profile.KVNamespaceID, deploy.ConfigKey); ok && raw != "" {
		var cfg struct {
			WsPath    string `json:"wsPath"`
			XhttpPath string `json:"xhttpPath"`
		}
		if err := json.Unmarshal([]byte(raw), &cfg); err == nil {
			if strings.TrimSpace(cfg.WsPath) != "" {
				path = strings.TrimSpace(cfg.WsPath)
				source = "KV 配置"
			}
			if strings.TrimSpace(cfg.XhttpPath) != "" {
				xhttpPath = strings.TrimSpace(cfg.XhttpPath)
			}
		}
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	if !strings.HasPrefix(xhttpPath, "/") {
		xhttpPath = "/" + xhttpPath
	}

	s.logf(fmt.Sprintf("识别到 WS 路径：%s，XHTTP 路径：%s（来源：%s）", path, xhttpPath, source))
	writeJSON(w, http.StatusOK, map[string]any{
		"path":      path,
		"xhttpPath": xhttpPath,
		"source":    source,
	})
}

// handleScanPushResults 把优选结果回填到面板。
//
// ## 与「优选时自动回填」的区别
//
// 早期是优选过程中顺带回填，但那需要提前申请令牌（10 分钟有效），
// 而优选本身要跑几分钟，令牌很容易在回填前过期。
//
// 现在改为：优选只出结果，用户看完后手动点「回填面板」，
// 服务端在那一刻才申请令牌并回填，一气呵成，不会超时。
func (s *Server) handleScanPushResults(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	var req struct {
		// Lines 是可复制格式的行（IP:Port#IPv4_SJC圣何塞_12_35.5）
		Lines []string `json:"lines"`
		// Mode 是写入方式：`replace`（默认）/ `append`（增量回填）
		Mode string `json:"mode"`
		// Target 是目标池：`local`（默认，订阅的本地优选池）/ `relay`（自定义反代入口池）
		Target string `json:"target"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)

	if len(req.Lines) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "没有可回填的 IP"})
		return
	}

	profile, err := s.store.Active()
	if err != nil || profile == nil || strings.TrimSpace(profile.CfToken) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "请先保存 API Token"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 40*time.Second)
	defer cancel()

	// ---- 1. 找控制面 + 面板密码 ----
	manifest, host, password := s.resolvePanelAccess(ctx, profile)
	if host == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": "清单里没有控制面域名，请先在「部署」页完成一次部署",
		})
		return
	}
	if password == "" && manifest != nil {
		password = strings.TrimSpace(manifest.Credentials.PanelPassword)
	}
	if password == "" {
		password = strings.TrimSpace(profile.PanelPassword)
	}
	if password == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": "找不到面板密码，请先在部署页填写面板密码并保存",
		})
		return
	}

	// ---- 2. 现取临时令牌 ----
	tok := scan.FetchScannerToken(ctx, host, password, 25*time.Second)
	if !tok.OK {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": tok.Error})
		return
	}

	// ---- 3. 回填 ----
	//
	// target 决定写进哪个池子：
	//   local —— 本地优选池（订阅的 L1 来源）
	//   relay —— 自定义反代入口池（反代优选的产出；**不进订阅**）
	target := scan.TargetLocal
	if req.Target == string(scan.TargetRelay) {
		target = scan.TargetRelay
	}
	url := scan.DefaultCallbackURL(host)
	res := scan.PostResultsTo(ctx, url, tok.Token, req.Lines, req.Mode, target, 20*time.Second)
	if res.Proxy != "" {
		s.logf("回填经代理：" + res.Proxy)
	}
	if !res.OK {
		msg := "回填失败：" + res.Error
		// pages.dev 在部分网络不可达（真机：TLS handshake timeout）。
		// 这种情况下唯一的解法是给控制面绑自定义域名，所以直接说出来。
		if strings.Contains(host, ".pages.dev") {
			msg += "（回填目标是控制面的 pages.dev 生产域名，部分网络会被阻断；请给控制面项目绑定自定义域名后重试，数据面域名不能用于面板接口）"
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": msg,
		})
		return
	}

	s.logLevel(fmt.Sprintf("✅ 已回填 %d 条到面板的「手动优选 IP」", len(req.Lines)), "ok")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"count": len(req.Lines),
		"host":  host,
	})
}

// resolvePanelAccess 从清单里解析控制面地址与面板密码。
//
// 控制面一定是 `ControlSubdomain` —— 数据面没有面板接口
// （真机实测数据面返回 Pages Welcome 页）。
func (s *Server) resolvePanelAccess(ctx context.Context, profile *store.Profile) (*deploy.Manifest, string, string) {
	if profile == nil || strings.TrimSpace(profile.KVNamespaceID) == "" {
		return nil, "", ""
	}
	client := cfapi.New(cfapi.Options{Token: profile.CfToken, APIBase: s.cfBase})
	raw, ok := client.GetKVValue(ctx, profile.AccountID, profile.KVNamespaceID, deploy.ManifestKey)
	if !ok || strings.TrimSpace(raw) == "" {
		return nil, "", ""
	}
	var m deploy.Manifest
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return nil, "", ""
	}
	// 控制面域名：平台绑定优先（自定义域名），清单里的 pages.dev 只作兜底。
	// pages.dev 在部分网络下 TLS 握手超时，绑了自定义域名却回填到 pages.dev 必然失败。
	hostCtx, cancelHost := nodeHostContext(ctx)
	controlHost := s.resolveControlHost(hostCtx, client, profile.AccountID, &m)
	cancelHost()
	if controlHost.Warning != "" {
		s.logLevel(controlHost.Warning, "warn")
	}
	if controlHost.Host != "" {
		s.logf(fmt.Sprintf("回填目标（控制面）：%s（来源：%s）", controlHost.Host, controlHost.Source))
	}
	host := controlHost.Host
	pw := strings.TrimSpace(m.Credentials.PanelPassword)
	return &m, host, pw
}

// handleScanScannerToken 自动获取面板的一次性扫描令牌。
//
// ## 为什么需要
//
// 「回填优选结果」需要 Bearer 令牌，令牌来自面板的
// `POST /api/v1/scanner-token`，而那个接口要求面板会话。
//
// 桌面版本来就存着面板密码（部署清单 / 账户里都有），
// 所以可以自动「登录 → 取令牌」，用户不用手动去面板点。
//
// ## 密码从哪来（三级查找）
//
//  1. 请求体显式传入（用户在界面上填的）
//  2. 部署清单里保存的 `credentials.panelPassword`
//  3. 当前账户的 PanelPassword
func (s *Server) handleScanScannerToken(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	var req struct {
		// Host 是控制面地址（如 cpmanager.pages.dev）
		Host string `json:"host"`
		// Password 可选，留空则从清单 / 账户里找
		Password string `json:"password"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)

	profile, err := s.store.Active()
	if err != nil || profile == nil || strings.TrimSpace(profile.CfToken) == "" {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "请先保存 API Token"})
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	// ---- 确定控制面地址 ----
	//
	// ⚠️ 必须用**清单里的 ControlSubdomain**，不能用界面传的 host
	//
	//
	// 原因：界面「目标域名」填的是**数据面**（cpdata.pages.dev），
	// 因为优选要用数据面做 SNI/Host。但面板登录接口 /api/v1/login
	// 只存在于**控制面**（cpmanager.pages.dev）。
	//
	// 真机实测：
	//   控制面登录 → {"ok":true} + 令牌     ✅
	//   数据面登录 → <!DOCTYPE html>...<title>Welcome</title>  ❌
	//
	// 早期实现直接用了 req.Host（数据面），于是拿数据面去登录，
	// 拿到 Welcome 页，报「令牌响应解析失败：<!DOCTYPE html>...」。
	client := cfapi.New(cfapi.Options{Token: profile.CfToken, APIBase: s.cfBase})
	var manifest *deploy.Manifest
	if strings.TrimSpace(profile.KVNamespaceID) != "" {
		if raw, ok := client.GetKVValue(ctx, profile.AccountID, profile.KVNamespaceID, deploy.ManifestKey); ok && strings.TrimSpace(raw) != "" {
			var m deploy.Manifest
			if json.Unmarshal([]byte(raw), &m) == nil {
				manifest = &m
			}
		}
	}
	if manifest == nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": "没有找到部署清单，请先在「部署」页完成一次部署",
		})
		return
	}

	// 控制面域名同样「平台绑定优先」：绑了自定义域名的用户不该被 TLS 握手超时挡住。
	hostCtx, cancelHost := nodeHostContext(ctx)
	controlHost := s.resolveControlHost(hostCtx, client, profile.AccountID, manifest)
	cancelHost()
	if controlHost.Warning != "" {
		s.logLevel(controlHost.Warning, "warn")
	}
	host := controlHost.Host
	// 兼容：如果清单里控制面空着但用户传了个看起来像控制面的域名
	if host == "" {
		candidate := strings.TrimSpace(req.Host)
		if candidate != "" && !strings.Contains(candidate, "cpdata") {
			host = candidate
		}
	}
	if host == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": "清单里没有控制面域名，无法登录面板",
		})
		return
	}

	// 防御：如果传进来的是数据面域名，明确告知（而不是让它静默失败）
	if req.Host != "" && normalizePagesHost(req.Host) == normalizePagesHost(manifest.DataSubdomain) {
		s.logLevel("提示：面板登录走控制面 "+host+"（数据面 "+req.Host+" 没有面板接口）", "info")
	}

	// ---- 确定面板密码 ----
	password := strings.TrimSpace(req.Password)
	if password == "" && manifest != nil {
		password = manifest.Credentials.PanelPassword
	}
	if password == "" {
		password = strings.TrimSpace(profile.PanelPassword)
	}
	if password == "" {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":    false,
			"error": "找不到面板密码，请先在部署页填写面板密码并保存",
		})
		return
	}

	// ---- 登录并取令牌 ----
	res := scan.FetchScannerToken(ctx, host, password, 25*time.Second)
	if res.Proxy != "" {
		s.logf("面板登录经代理：" + res.Proxy)
	}
	if !res.OK {
		s.logLevel("获取扫描令牌失败："+res.Error, "warn")
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": res.Error})
		return
	}

	s.logLevel("✅ 已自动获取扫描令牌（有效期 10 分钟）", "ok")
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"token":     res.Token,
		"host":      host,
		"expiresIn": 600,
	})
}

// doPanelCallback 把优选结果回填到面板的「手动优选 IP」。
//
// 对应界面上的「不回填面板，只输出列表」勾选框。
//
// ## 为什么之前是空壳
//
// 界面有那个勾选框，但 Go 版**从未实现回填** ——
// 勾选状态在渲染层被读取的地方压根不存在，
// 所以取消勾选后点开始优选，界面重渲染又把默认值勾了回去，
// 用户完全无法测试回填是否工作。
//
// ## 令牌从哪来
//
// 面板的 `/api/v1/preferred-ips` 需要 Bearer 令牌，有两条路：
//   - 内核环境变量 `SCANNER_TOKEN`（部署时注入的长期令牌）
//   - 一次性扫描令牌：`POST /api/v1/scanner-token`（10 分钟有效、用后即焚）
//
// 桌面版存着面板密码，所以能自动「登录 → 取令牌」（见 scan.FetchScannerToken）；
// 用户手填的 scanToken 优先，没有再自动取，都没有才跳过回填。
func (s *Server) doPanelCallback(ctx context.Context, host string, entries []scan.Entry, scanToken string) {
	url := scan.DefaultCallbackURL(host)
	if url == "" {
		s.logLevel("· 跳过回填：无法确定回填地址", "warn")
		return
	}

	token := strings.TrimSpace(scanToken)
	if token == "" {
		s.logLevel("· 跳过回填：没有扫描令牌", "warn")
		s.logLevel("  → 请设置扫描令牌（环境变量 SCANNER_TOKEN），或调用面板的 POST /api/v1/scanner-token 自行签发", "warn")
		return
	}

	lines := make([]string, 0, len(entries))
	for _, e := range entries {
		lines = append(lines, fmt.Sprintf("%s:%d#%s", scan.FormatHost(e.IP), e.Port, preferredRemark(e)))
	}

	// KV 写配额日风控：回填会写一次面板的 KV（本地优选池）。
	// 本地按官方上限的十分之一封顶（100 次/天）。
	if ok, used, limit := s.claimDailyWrite(1); !ok {
		s.logLevel("· 跳过回填：已达本地 KV 写配额上限（"+strconv.Itoa(used)+"/"+strconv.Itoa(limit)+" 次/天）", "warn")
		return
	}

	s.logLevel("正在回填到面板："+url, "info")
	// 自动回填保持历史行为（覆盖）；界面手动回填走 handleScanPushResults，可选增量
	res := scan.PostResults(ctx, url, token, lines, "replace", 15*time.Second)
	if res.OK {
		s.logLevel(fmt.Sprintf("✅ 已回填 %d 条到面板", len(lines)), "ok")
		return
	}
	s.logLevel("✗ 回填失败："+res.Error, "err")
}

// orDash 空字符串返回 "—"。
func orDash(s string) string {
	if strings.TrimSpace(s) == "" {
		return "—"
	}
	return s
}

// handleScanCountries 返回支持的国家目录与分组。
//
// 统一用**国家码**（HK / JP / US）作为界面与接口的选择单位：
// 机房码（HKG / NRT）是实现细节，一个国家可以有多个机房。
// `colos` 只用于界面上的辅助显示与搜索。
//
// groups 是「亚洲组 / 美国组」的国家集合；界面把分组当关键字传给扫描器，
// 后端负责展开成国家码 → 机房码，界面不维护第二份表。
func (s *Server) handleScanCountries(w http.ResponseWriter, r *http.Request) {
	groups := make(map[string][]string, 4)
	for _, name := range scan.RegionGroupNames() {
		groups[name] = scan.RegionGroupCountries(name)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"countries": supportedCountries,
		"groups":    groups,
	})
}

// handleScanEnvCheck 检查本机网络环境（是否有代理干扰）。
func (s *Server) handleScanEnvCheck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}

	findings := []map[string]string{}

	// 检查常见代理端口是否在监听。
	// 有代理接管流量时，扫描结果会失真（测到的是代理的延迟，不是本地到 CF 的）。
	for _, item := range scanProxyPorts {
		if isPortOpen("127.0.0.1", item.Port, 200*time.Millisecond) {
			findings = append(findings, map[string]string{
				"kind":    "proxy",
				"message": fmt.Sprintf("检测到本机 %d 端口有服务（常见于 %s），可能正在接管流量", item.Port, item.Name),
				"level":   "warn",
			})
		}
	}

	if len(findings) == 0 {
		findings = append(findings, map[string]string{
			"kind":    "ok",
			"message": "未检测到本机代理干扰，优选结果可信",
			"level":   "ok",
		})
	}

	// IPv6 环境预检：与优选时用的是**同一套逻辑**（只读，不写任何网络档案）。
	//
	// 界面把两段结果一起塞进「检测网络环境」弹窗 ——
	// 代理环境解释「结果为什么会失真」，IPv6 环境解释「为什么一个 v6 节点都没有」。
	// 域名留空也能跑：金丝雀会退回静态活跃前缀。
	var req struct {
		Host string `json:"host"`
	}
	_ = json.NewDecoder(r.Body).Decode(&req)
	_, env, _ := s.resolveFamily("auto", req.Host)
	var ipv6 any
	if env != nil {
		ipv6 = env
	}

	writeJSON(w, http.StatusOK, map[string]any{"findings": findings, "ipv6": ipv6})
}

// maxCustomCandidates 自定义候选的数量上限。
//
// ## 为什么限
//
// 默认模式是**网段采样**（有预算、有上限）；自定义清单则是「有多少就试多少」。
// 清单塞进几万条时，一次优选就是对几万个边缘 IP 逐个做 TLS 握手 ——
// 既把本机撑爆，也正是平台风控认定的扫描器特征。
//
// 上限取 5000：与默认网段采样同一量级。
// 真连接优选本来也要按可用率筛掉绝大多数候选，多给并不会多出好结果。
const maxCustomCandidates = 5000

// handleScanParseCandidates 清洗用户粘贴的候选列表。
//
// 界面上「自定义候选」输入框在提交前先调这个，
// 让用户能立刻看到「实际会被测多少个」——避免粘了 1000 行结果只认了 3 个。
func (s *Server) handleScanParseCandidates(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}
	var req struct {
		Raw string `json:"raw"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体不是合法 JSON"})
		return
	}

	list := scan.ParseCandidateList(req.Raw)
	// ⚠️ 不回传候选数组：界面只用得着「个数」，
	// 回传几万个字符串等于把请求体再放大一遍。
	writeJSON(w, http.StatusOK, map[string]any{
		"count": len(list),
		"limit": maxCustomCandidates,
		"over":  len(list) > maxCustomCandidates,
	})
}

// ---------- 辅助 ----------

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// coloTag 生成可复制结果的备注：`SIN新加坡`（机房码 + 城市中文名）。
//
// 备注会原样进订阅节点名（客户端显示 `SIN新加坡`），比裸三字码直观。
// 未知机房回落国家名；都识别不到时只留机房码；空机房用 CF 兜底。
func coloTag(colo string) string {
	code := strings.ToUpper(strings.TrimSpace(colo))
	if code == "" {
		return "CF"
	}
	if city := scan.ColoNameOf(code); city != "" && city != code {
		return code + city
	}
	return code
}

// preferredRemark 生成回填 / 可复制列表用的备注：`IPv4_SJC圣何塞_12_35.5`。
//
// 三段各有用途（对照 CLI 的 preferredRemark）：
//   - 族标记 → 订阅节点名前缀（`优选IPv4_` / `优选IPv6_`）
//   - 机房 + 城市 → 面板机房列与国家筛选（parseScannerRemark 会剥出三字码）
//   - 延迟 + 速度 → 面板的两列指标
//
// ⚠️ 尾部那对数字不能省：面板的 parseScannerRemark 靠它判断
// 「这是扫描器写的备注」，没有数字会直接返回空 → 机房/延迟/速度三列全空、
// 国家筛选也失效（这正是桌面版回填长期丢这三列的原因）。
func preferredRemark(e scan.Entry) string {
	tag := "IPv4"
	if scan.FamilyOf(e.IP) == "v6" {
		tag = "IPv6"
	}
	return fmt.Sprintf("%s_%s_%d_%s", tag, coloTag(e.Colo), e.Latency, formatSpeed(e.Speed))
}

// formatSpeed 把速度格式化成最多两位小数（与 CLI 侧 JS 的数字转字符串一致）。
func formatSpeed(v float64) string {
	return strconv.FormatFloat(math.Round(v*100)/100, 'f', -1, 64)
}

// formatCopyable 生成可直接粘贴进客户端的节点列表。
//
// 格式：`IP:Port#IPv4_SJC圣何塞_12_35.5`，每行一个。
// 与 CLI 的 formatCopyable 输出一致 —— 用户会在两个版本间复制粘贴。
func formatCopyable(entries []scan.Entry) string {
	var sb strings.Builder
	for _, e := range entries {
		fmt.Fprintf(&sb, "%s:%d#%s\n", scan.FormatHost(e.IP), e.Port, preferredRemark(e))
	}
	return sb.String()
}

// scanProxyPorts 是常见的本地代理端口。
var scanProxyPorts = []struct {
	Name string
	Port int
}{
	{"Clash", 7890},
	{"Clash Verge", 7897},
	{"V2Ray / Xray", 10808},
	{"V2Ray HTTP", 10809},
	{"Sing-box", 1080},
	{"Shadowsocks", 1080},
}

// isPortOpen 快速检查端口是否可连（带超时）。
func isPortOpen(host string, port int, timeout time.Duration) bool {
	addr := fmt.Sprintf("%s:%d", host, port)
	conn, err := netDialTimeout(addr, timeout)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// supportedCountries 是支持的国家列表（国家码 → 中文名 + 大洲 + 机房码）。
//
// ⚠️ 数据来源必须是 scan 包里的映射（与 CLI 版 countries.ts 同源），
// 不要在这里另写一份 —— 两份表会漂移。
var supportedCountries = buildSupportedCountries()

// buildSupportedCountries 从 scan 包的映射生成界面列表。
//
// 输出顺序按国家代码字典序（scan.SupportedCountries 保证稳定），
// 每个国家带上大洲分组与机房码：界面按大洲分节展示，搜索命中机房码。
func buildSupportedCountries() []map[string]any {
	out := make([]map[string]any, 0, 40)
	for _, country := range scan.SupportedCountries() {
		out = append(out, map[string]any{
			"code":  country,
			"name":  scan.CountryNameOf(country),
			"group": scan.ContinentOf(country),
			"colos": scan.CountryColosOf(country),
		})
	}
	return out
}
