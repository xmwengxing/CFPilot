// Package deploy 实现 Pages 双项目部署。
//
// ## 端口来源
//
// 对应 packages/deploy-wizard/src/pages-deploy.ts（约 1100 行 TS）。
// 这里的每一条规则都是真机踩出来的，**改动前必须先读 TS 版的注释**，
// 否则会重新踩同一个坑。
//
// ## 必须守住的五条
//
//  1. **写入任何 KV 键之前先校验归属**（assertKvOwnership）。
//     越界写入会改坏别人的线上项目：订阅指向错误 UUID、面板路径被覆盖、
//     会话可跨实例复用，事后极难清理。判断归属**只能靠清单键
//     CFP_DEPLOY_MANIFEST** —— 标题、UUID、路径都不唯一。
//
//  2. **顺序必须是「建项目 → 设变量/绑 KV → 部署」**。
//     Pages 的绑定与变量只对**之后的**部署生效；先部署再配置等于白配。
//     且 PATCH 会自动触发一次部署，之后再 POST /deployments 就是二次部署 →
//     触发 8000119。
//
//  3. **先部署数据面，再部署控制面**。控制面的 DATA_HOST 要填数据面域名。
//     且数据面因 8000119 换名后**必须重配控制面的 DATA_HOST**，
//     否则订阅里的 sni/host 全指向已删除的旧域名，所有节点失效。
//
//  4. **写 KV 的是大写 `CONFIG` 键，绝不是小写 `config`**。
//     小写键是旧版第三方实现的，往里写会整体覆盖共栖项目的配置。
//
//  5. **清单里的 build 读不到就写空串，绝不写 "unknown"**。
//     假值会让「检查状态」显示「线上内核 unknown ≠ 本地 xxx」，用户看不懂。
package deploy

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/cfapi"
)

// 常量：KV 里用到的键名。
const (
	// ManifestKey 是部署清单键，判断 KV 归属**只能**靠它。
	ManifestKey = "CFP_DEPLOY_MANIFEST"
	// ConfigKey 是内核配置键（大写！小写 config 是旧版第三方实现的，绝不能写）。
	ConfigKey = "CONFIG"
	// LocalIpsKey 是面板「本地真连接池」的键名（内核 config.ts 的 LOCAL_IPS_KEY）。
	//
	// 值是**换行分隔**的 `IP:Port#备注` 行 —— 与 /api/v1/preferred-ips 收的格式一致。
	//
	// 定时优选的「竞速回填」会先读它把 IP 拉进候选队列，跑完再整池覆盖写回，
	// 所以这里的键名与格式都不能改（改了就变成「读出 0 条 / 写进去面板不认」）。
	LocalIpsKey = "LOCAL_PREFERRED_IPS"
)

// Options 是部署参数。
type Options struct {
	// ---- 必填 ----
	Token         string
	AccountID     string
	KVNamespaceID string

	// ---- 产物 ----
	// ControlScript 是控制面 _worker.js 内容
	ControlScript []byte
	// DataScript 是数据面 _worker.js 内容
	DataScript []byte

	// ---- 模式 ----
	// Mode: "auto"（有清单就更新）/ "fresh"（强制首次）
	Mode string
	// DataHost 是数据面节点域名（两种形态都支持）。
	//
	//   - workers：首次必填；工具会真实绑定并轮询确认。
	//   - pages：可选；留空沿用项目已有自定义域名 / pages.dev。
	//
	// 绑定成功后写进控制面 DATA_HOST。
	DataHost string
	// DataPlaneMode 是数据面部署形态："pages"（默认）/ "workers"。
	//
	// 空串 = **沿用清单里记录的形态**（没有清单则 pages）。
	// 与「显式传 pages」不同：后者对 Workers 实例来说是一次形态切换。
	DataPlaneMode string
	// KeepCredentials 更新时沿用清单里的 UUID / WS 路径（默认 true）
	KeepCredentials bool
	// SkipSameVersion 本地版本与线上一致时跳过部署（默认 true）
	SkipSameVersion bool
	// Force 忽略归属校验（危险，仅用户显式确认时用）
	Force bool

	// ---- 可选覆盖（留空则自动生成或沿用清单）----
	ControlProject string
	DataProject    string
	PanelPath      string
	PanelPassword  string
	UUID           string
	TrojanPassword string
	WSPath         string
	ScannerToken   string

	// ClaimWrites 是「KV 写配额」的本地日风控闸门（可选）。
	//
	// 部署一次会写 KV 两次（部署清单 + CONFIG）。
	// Cloudflare 免费版每个账号每天只有 1000 次 KV 写，
	// 本地闸门按官方上限的**十分之一**（100 次/天）封顶，
	// 避免程序出 bug 时把当天配额写光（写配额用光后，回填与面板保存会直接 500）。
	//
	// 约定：返回 ok=false 时**不写**，并把原因原样返回给用户。
	ClaimWrites func(n int) (ok bool, used int, limit int)

	// ---- 功能开关 ----
	//
	// ⚠️ 默认值必须与 CLI 一致（AGENTS.md §2.2：CLI 是部署语义的权威实现）。
	//
	// CLI 的 deploy/command.ts 固定传 enableTrojan: true / enableXhttp: true，
	// 并据此写 KV 的 CONFIG 与 Pages 的 ENABLE_TROJAN / ENABLE_XHTTP 环境变量。
	// Go 侧之前用零值 false，而 HTTP 层从不设置这两个字段
	// → GUI 部署出来的实例 Trojan 被强制关闭，与 CLI 部署出来的不一致。
	//
	// 要覆盖时由调用方显式赋值（DefaultOptions 之后再改）。
	EnableTrojan bool
	EnableXHTTP  bool
	// ResolvePreferred 用 nil 表示「不注入」，true/false 表示显式指定
	ResolvePreferred *bool

	// ---- 版本号（用于同版本跳过与写清单）----
	// LocalBuild 是**构建指纹**（`<hash>-<hash>`），精确但没有大小顺序
	LocalBuild string
	// LocalKernelVersion 是**本次要部署的内核的语义化版本**（如 "0.7.6"）。
	//
	// 与 LocalBuild 的分工：
	//   - LocalBuild  → 写进清单的 build 字段，用于判断「是不是同一份产物」
	//   - LocalKernelVersion → 写进清单的 kernelVersion 字段，用于判断「谁更新」
	//
	// 远程内核的版本号就是 Release 的版本号；内嵌内核的是应用版本。
	LocalKernelVersion string

	// ---- 高级 ----
	// APIBase 覆盖 Cloudflare API 地址（测试用，生产留空）
	APIBase string

	// ---- 回调 ----
	Log func(string)

	// ---- 等待部署完成 ----
	WaitTimeout  time.Duration
	WaitInterval time.Duration
}

// Result 是部署结果。
type Result struct {
	Control  Slot     `json:"control"`
	Data     Slot     `json:"data"`
	Warnings []string `json:"warnings"`

	// 生效的凭据（界面需要展示给用户）
	PanelPath     string `json:"panelPath"`
	PanelPassword string `json:"panelPassword"`
	UUID          string `json:"uuid"`
	WSPath        string `json:"wsPath"`

	// Skipped 为 true 表示因同版本而跳过
	Skipped bool `json:"skipped"`

	// DataPlaneMode 是本次生效的数据面形态（pages / workers）
	DataPlaneMode string `json:"dataPlaneMode"`
	// Phase 是部署阶段：ready / domain-pending。
	Phase string `json:"phase,omitempty"`
	// DataHost 是本次生效的节点域名（未使用自定义域名时为空）。
	DataHost string `json:"dataHost,omitempty"`
	// ControlCustomDomain 是控制面当前生效的自定义域名（只读展示）。
	ControlCustomDomain string `json:"controlCustomDomain,omitempty"`
	// Success=false 表示部署未完成（例如域名 180 秒内未确认）。
	Success bool `json:"success"`
}

// Slot 是一个项目的部署状态。
type Slot struct {
	Name         string `json:"name"`
	Subdomain    string `json:"subdomain"`
	DeploymentID string `json:"deploymentId"`
}

// Manifest 是部署清单（存在 KV 里）。
type Manifest struct {
	V                int    `json:"v"`
	KVNamespaceID    string `json:"kvNamespaceId"`
	ControlProject   string `json:"controlProject"`
	DataProject      string `json:"dataProject"`
	ControlSubdomain string `json:"controlSubdomain"`
	DataSubdomain    string `json:"dataSubdomain"`
	DataCustomDomain string `json:"dataCustomDomain"`
	// Phase 是部署阶段："ready" / "domain-pending"。
	//
	// domain-pending 表示数据面已发布、域名还没确认；重跑时只做只读确认，
	// 不重复上传脚本或部署，避免把 KV 留成没有清单的空实例。
	Phase string `json:"phase,omitempty"`
	// ControlCustomDomain 是控制面自定义域名（只读展示，便于状态检查）。
	ControlCustomDomain string `json:"controlCustomDomain,omitempty"`
	// DataPlaneMode 是数据面部署形态；旧清单没有这个字段 = "pages"。
	//
	// 记它是为了更新时识别「用户是否改过形态」—— 改过就要在新数据面上线后
	// 删掉旧的，否则账号里同时留着一个 Pages 项目和一个 Worker。
	DataPlaneMode string `json:"dataPlaneMode,omitempty"`
	// Build 是内核**构建指纹**（`<hash>-<hash>`），读不到为空串
	Build string `json:"build"`
	// KernelVersion 是内核**语义化版本**（如 "0.7.6"）。
	//
	// ⚠️ 旧清单没有这个字段 → 读出来是空串 → 视为「版本未知」。
	// 空串**绝不**写成 "unknown"（假值会让用户看不懂）。
	KernelVersion string      `json:"kernelVersion"`
	At            string      `json:"at"`
	Credentials   Credentials `json:"credentials"`
}

// Credentials 是清单里保存的凭据。
type Credentials struct {
	PanelPath      string `json:"panelPath"`
	PanelPassword  string `json:"panelPassword"`
	UUID           string `json:"uuid"`
	TrojanPassword string `json:"trojanPassword"`
	WSPath         string `json:"wsPath"`
}

// effective 是本次生效的凭据。
type effective struct {
	panelPath      string
	panelPassword  string
	uuid           string
	trojanPassword string
	wsPath         string
}

// Deployer 是部署执行器。
type Deployer struct {
	client *cfapi.Client
	opt    Options
	// result 持续累积（换名重试时也要写进去）
	result Result
}

// New 创建部署器。
func New(opt Options) *Deployer {
	if opt.Mode == "" {
		opt.Mode = "auto"
	}
	if opt.WaitTimeout == 0 {
		opt.WaitTimeout = 90 * time.Second
	}
	if opt.WaitInterval == 0 {
		opt.WaitInterval = 3 * time.Second
	}
	if opt.Log == nil {
		opt.Log = func(string) {}
	}
	// KeepCredentials / SkipSameVersion 默认 true。
	// 用指针才能区分「没传」与「显式 false」，这里由调用方保证默认值，
	// 见 DefaultOptions()。
	return &Deployer{
		client: cfapi.New(cfapi.Options{Token: opt.Token, APIBase: opt.APIBase}),
		opt:    opt,
		result: Result{Warnings: []string{}},
	}
}

// DefaultOptions 返回带默认值的 Options（调用方在此基础上填必填项）。
func DefaultOptions() Options {
	return Options{
		Mode:            "auto",
		KeepCredentials: true,
		SkipSameVersion: true,
		WaitTimeout:     90 * time.Second,
		WaitInterval:    3 * time.Second,
		Log:             func(string) {},
		// 与 CLI 对齐（packages/cli/src/deploy/command.ts）：
		// enableTrojan: true / enableXhttp: true。
		// XHTTP 自 2026-10-28 起默认开启：数据面上它只是多一条需要合法 VLESS 头的
		// POST 路由，用户想关在面板「入站配置」里关即可（面板写 KV，优先级高于环境变量）。
		//
		// ⚠️ 之前这里是 Go 零值 false —— Trojan 被强制关闭，
		// GUI 部署出来的实例与 CLI 部署出来的行为不一致。
		EnableTrojan: true,
		EnableXHTTP:  true,
	}
}

func (d *Deployer) log(msg string) { d.opt.Log(msg) }

func (d *Deployer) warn(msg string) { d.result.Warnings = append(d.result.Warnings, msg) }

// Run 执行部署。
func (d *Deployer) Run(ctx context.Context) (*Result, error) {
	if err := d.validate(); err != nil {
		return nil, err
	}

	// 域名先归一化：后续的同版本跳过、绑定、状态回显都用同一个值。
	host, herr := NormalizeDataHost(d.opt.DataHost)
	if herr != nil {
		return nil, herr
	}
	d.opt.DataHost = host
	d.result.Success = true

	// ---------------- 0. 读清单，判断首次还是更新 ----------------
	manifest, err := d.readManifest(ctx)
	if err != nil {
		return nil, err
	}

	eff := effective{
		panelPath:      d.opt.PanelPath,
		panelPassword:  d.opt.PanelPassword,
		uuid:           d.opt.UUID,
		trojanPassword: d.opt.TrojanPassword,
		wsPath:         d.opt.WSPath,
	}

	// controlName / dataName 是**本次实际要用的**项目名。
	//
	// 更新模式下会被清单覆盖（同一实例原地更新）；
	// 全新模式下保持调用方给的值，为空则在归属校验**之前**补随机名。
	controlName := strings.TrimSpace(d.opt.ControlProject)
	dataName := strings.TrimSpace(d.opt.DataProject)
	// previousDataProject 必须在被 manifest 覆盖**之前**捕获，
	// 否则两边相等就判断不出「换过名」。
	previousDataProject := ""

	if manifest != nil && d.opt.Mode != "fresh" {
		d.log(fmt.Sprintf("· 检测到已有部署（%s），进入更新模式", manifest.At))
		controlName = manifest.ControlProject
		dataName = manifest.DataProject
		previousDataProject = manifest.DataProject
		d.result.Control.Name = controlName
		d.result.Data.Name = dataName
		d.result.Control.Subdomain = manifest.ControlSubdomain
		d.result.Data.Subdomain = manifest.DataSubdomain

		if d.opt.KeepCredentials {
			d.log("· 沿用已有 UUID / WS 路径 / 面板凭据（客户端订阅地址不变）")
			eff = mergeCredentials(eff, manifest.Credentials)
			d.log("  · UUID：" + eff.uuid)
			d.log("  · WS 路径：" + eff.wsPath)
		}

		// 同版本跳过：避免无谓触发平台审核
		//
		// ⚠️ 但**换数据面形态必须绕过它**：版本没变而形态变了（Pages ↔ Workers）
		// 本身就是实质变更。真机踩过：点「更新部署」选 Workers，日志只打印
		// 「线上已是最新版本，跳过部署」，用户完全不知道模式根本没生效。
		prevModeForSkip := "pages"
		if manifest.DataPlaneMode == "workers" {
			prevModeForSkip = "workers"
		}
		modeSwitchRequested := strings.TrimSpace(d.opt.DataPlaneMode) != "" &&
			strings.TrimSpace(d.opt.DataPlaneMode) != prevModeForSkip
		if modeSwitchRequested && d.opt.SkipSameVersion && manifest.Build == d.opt.LocalBuild {
			d.log("· 本次要求切换数据面形态，忽略「同版本跳过」")
		}
		// phase=domain-pending 或用户改了节点域名时绝不能跳过：
		// 前者还没确认域名，后者需要重新绑定 / 轮询。
		hostMatches := d.opt.DataHost == "" || strings.EqualFold(manifest.DataCustomDomain, d.opt.DataHost)
		if d.opt.SkipSameVersion && !modeSwitchRequested &&
			manifest.Phase != "domain-pending" && hostMatches &&
			d.opt.LocalBuild != "" && manifest.Build == d.opt.LocalBuild {
			d.log("✅ 线上已是最新版本（" + d.opt.LocalBuild + "），跳过部署")
			d.result.PanelPath = eff.panelPath
			d.result.UUID = eff.uuid
			d.result.WSPath = eff.wsPath
			d.result.PanelPassword = eff.panelPassword
			d.result.Skipped = true
			return &d.result, nil
		}
		if manifest.Build != "" && d.opt.LocalBuild != "" && manifest.Build != d.opt.LocalBuild {
			d.log(fmt.Sprintf("· 版本变化：%s → %s", manifest.Build, d.opt.LocalBuild))
		}
		// 内核的 semver 变化也要说一声 —— 用户能据此判断「线上是不是比我旧」
		if manifest.KernelVersion != "" && d.opt.LocalKernelVersion != "" &&
			manifest.KernelVersion != d.opt.LocalKernelVersion {
			d.log(fmt.Sprintf("· 内核版本变化：%s → %s", manifest.KernelVersion, d.opt.LocalKernelVersion))
		}
	} else if manifest != nil && d.opt.Mode == "fresh" {
		d.log("· 指定了首次部署模式，忽略已有清单")
	} else {
		d.log("· 未检测到已有部署，进入首次部署模式")
	}

	// ---------------- 0b. 项目名兜底（必须在归属校验之前） ----------------
	//
	// 与 CLI 的 deployPagesSplit（packages/cli/src/deploy/pages-deploy.ts）
	// **顺序完全一致**：更新模式已在上面按清单填好；走到这里仍为空的
	// （首次部署 + 调用方留空，如 GUI 的可选项目名输入框）生成随机名。
	//
	// ⚠️ 顺序不能颠倒 —— 归属校验比对的是**即将实际使用的项目名**。
	//
	// 若「先校验后随机」，校验用的就是用户原始输入（可能为空串），
	// 空串会被误判成 owned → 「全新部署」复用同一个 KV 时，
	// 会把另一个现役实例的清单认成自己的 → 用新凭据覆盖 CONFIG
	// → 老实例的客户端节点全部失效（跨账户串号）。
	if controlName == "" {
		controlName = RandomWorkerName()
	}
	if dataName == "" {
		dataName = RandomWorkerName()
	}
	d.result.Control.Name = controlName
	d.result.Data.Name = dataName

	// ---------------- 0c. 归属校验（写入任何键之前） ----------------
	//
	// ⚠️ 必须在「创建项目 / 写 KV / 部署」之前。
	// 越界写入会直接改坏别人的线上项目（订阅指向错误 UUID、
	// 面板路径与密码被覆盖、会话可跨实例复用），事后极难清理。
	//
	// 校验用的是**解析后的** controlName（对照 CLI）：
	//   - 更新模式 → 来自清单 → 同一个实例的原地更新判为 owned，不被误拒
	//   - 全新模式 → 随机名 → 与清单里的名字必不相等 → 判为 occupied
	//     （必须换 KV，或用户显式勾选「强制」接管）
	if err := d.assertKvOwnership(ctx, manifest, controlName); err != nil {
		return nil, err
	}

	// 首次部署：缺项的凭据生成随机值
	if eff.panelPath == "" {
		eff.panelPath = RandomPanelPath()
	}
	if eff.panelPassword == "" {
		eff.panelPassword = RandomPassword()
	}
	if eff.uuid == "" {
		eff.uuid = RandomUUID()
	}
	if eff.trojanPassword == "" {
		eff.trojanPassword = RandomPassword()
	}
	if eff.wsPath == "" {
		eff.wsPath = RandomWSPath()
	}
	d.result.PanelPath = eff.panelPath
	d.result.UUID = eff.uuid
	d.result.WSPath = eff.wsPath
	d.result.PanelPassword = eff.panelPassword

	// ---------------- 0d. 数据面部署形态 ----------------
	//
	// 未显式指定时**沿用清单里的形态**（而不是无脑回落到 pages）：
	// 否则「一个 Workers 实例被顺手更新一次」就会被悄悄改成 Pages。
	prevDataMode := "pages"
	if manifest != nil && manifest.DataPlaneMode == "workers" {
		prevDataMode = "workers"
	}
	dataMode := strings.TrimSpace(d.opt.DataPlaneMode)
	if dataMode != "pages" && dataMode != "workers" {
		dataMode = prevDataMode
	}
	modeSwitched := manifest != nil && dataMode != prevDataMode
	if modeSwitched {
		from, to := "Pages", "Workers"
		if dataMode == "pages" {
			from, to = "Workers", "Pages"
		}
		d.log(fmt.Sprintf("⚠ 数据面部署形态变更：%s → %s", from, to))
		d.log("  → 新数据面确认可用后，会自动清理旧的数据面")
		d.log("  → 自定义域名会尽量迁移；同域名切换需要先解绑旧服务")
	}
	d.result.DataPlaneMode = dataMode

	// Pages 形态的节点域名可以留空（自动用项目自己的 pages.dev）。
	//
	// 真机事故（2026-12-04）：检查状态把 pages.dev 回填进「节点域名」输入框，
	// 更新部署时又被当成自定义域名做 Zone 预检 → 报「不属于当前账号下的任何 Zone」。
	// pages.dev 永远不可能作为自定义域名，必须在预检前按留空处理。
	if dataMode == "pages" {
		if host := strings.TrimSpace(d.opt.DataHost); host != "" && strings.HasSuffix(strings.ToLower(host), ".pages.dev") {
			d.log("· 节点域名填的是 Pages 生产域名 " + host + "，不能作为自定义域名，已按留空处理")
			d.opt.DataHost = ""
		}
	}

	// Workers 模式的权限预检必须发生在**创建任何资源之前**。
	// 只读检查脚本、自定义域名、workers.dev 子域。
	if dataMode == "workers" {
		if d.opt.DataHost == "" {
			d.result.Success = false
			return nil, fmt.Errorf("Workers 模式必须填写数据面自定义域名：workers.dev 生产域名会被 Cloudflare 阻断")
		}
		if perr := d.preflightWorkersDataPlane(ctx); perr != nil {
			d.result.Success = false
			return nil, perr
		}
	}

	// 域名归属 / Zone 预检也在创建任何资源之前。
	//
	// 已经绑定到当前数据面的域名必须直接复用：Pages 支持跨账号 CNAME，
	// 这类域名不在当前账号的 Zone 列表里，但更新部署不需要重新绑定。
	dataZoneID := ""
	if d.opt.DataHost != "" {
		if d.dataHostAlreadyBound(ctx, dataMode, dataName, d.opt.DataHost) {
			d.log("· 节点域名已绑定到当前数据面，复用现有绑定")
		} else {
			zone, zerr := ResolveDataHostZone(ctx, d.client, d.opt.DataHost)
			if zerr != nil {
				d.result.Success = false
				return nil, zerr
			}
			dataZoneID = zone.ID
		}
		if oerr := d.checkNodeHostOwnership(ctx, dataName, d.opt.DataHost); oerr != nil {
			d.result.Success = false
			return nil, oerr
		}
	}

	// ---------------- 1. 创建 Pages 项目（数据面按形态决定） ----------------
	//
	// 控制面**永远**在 Pages：面板 + 订阅 + 探针不含出站 TCP，Pages 上最稳。
	ensurePagesProject := func(label, name string) {
		proj, err := d.client.CreatePagesProject(ctx, d.opt.AccountID, name, "main")
		if err != nil {
			// 「项目已存在」的错误码不固定（实测是无 code 的 800 型错误），
			// 因此按消息内容判断，覆盖原地更新场景。
			if isAlreadyExists(err) {
				if p2, e2 := d.client.GetPagesProject(ctx, d.opt.AccountID, name); e2 == nil && p2 != nil {
					d.log(fmt.Sprintf("· %s项目 %s 已存在，复用它（%s）", label, name, p2.Subdomain))
					d.setSlotSubdomain(label, p2.Subdomain)
				} else {
					d.warn("无法读取已存在的" + label + "项目 " + name)
				}
			} else {
				d.warn(fmt.Sprintf("创建%s项目 %s 失败：%v", label, name, err))
			}
			return
		}
		d.log(fmt.Sprintf("✅ 已创建%s项目 %s（%s）", label, name, proj.Subdomain))
		d.setSlotSubdomain(label, proj.Subdomain)
	}

	ensurePagesProject("控制面", controlName)
	if dataMode == "pages" {
		ensurePagesProject("数据面", dataName)
	} else {
		d.log("· 数据面部署形态：Workers（不创建 Pages 数据面项目）")
	}
	// ---------------- 2. 配置环境变量与 KV（必须在部署前） ----------------
	//
	// ⚠️ 控制面必须等数据面域名**确认之后**再配置：
	// DATA_HOST 就是在这一步写进去的，提前写只会写进一个未生效的域名。
	if dataMode == "pages" && d.result.Data.Subdomain != "" {
		d.configureProject(ctx, dataName, "数据面", eff)
	}

	// ---------------- 2b. 把本次凭据写入 KV 的 CONFIG 键 ----------------
	//
	// 内核优先级是 KV(CONFIG) > 环境变量 > 默认值，
	// 不写 KV 的话环境变量会被旧值压过（用户拿新密码登不进去）。
	if err := d.writeEffectiveConfig(ctx, eff); err != nil {
		d.warn("写入 KV 配置失败：" + err.Error() + "（会导致面板密码/WS 路径不生效）")
	}

	// ---------------- 3. 部署：先数据面 ----------------
	// 优先使用用户本次填写的域名；留空才沿用旧数据面的自定义域名。
	dataCustomDomain := strings.TrimSpace(d.opt.DataHost)
	if dataCustomDomain == "" && dataMode == "pages" && previousDataProject != "" {
		dataCustomDomain = d.findCustomDomain(ctx, previousDataProject)
		if dataCustomDomain != "" {
			d.log(fmt.Sprintf("· 旧数据面项目 %s 绑定了自定义域名 %s，将自动迁移",
				previousDataProject, dataCustomDomain))
		}
	}
	// 从 Workers 换回 Pages 时沿用清单里记录的域名。
	if dataCustomDomain == "" && dataMode == "pages" && prevDataMode == "workers" && manifest != nil {
		dataCustomDomain = strings.TrimSpace(manifest.DataCustomDomain)
	}

	if dataMode == "workers" {
		/* ---------- 数据面：Workers（真实绑定 + 多轮确认） ---------- */

		// 同域名从 Pages 切到 Workers：Pages 的域名绑定必须先释放，
		// 否则 Worker 绑定会因域名已被占用而失败。
		if modeSwitched && prevDataMode == "pages" && previousDataProject != "" && dataCustomDomain != "" {
			if err := d.client.RemovePagesDomain(ctx, d.opt.AccountID, previousDataProject, dataCustomDomain); err != nil {
				d.warn(fmt.Sprintf("释放旧 Pages 域名绑定失败（%s）：%v；若 Worker 绑定报域名占用，请到控制台先解绑", dataCustomDomain, err))
			} else {
				d.log("· 已释放旧 Pages 数据面的域名绑定：" + dataCustomDomain)
			}
		}

		resume := manifest != nil && manifest.Phase == "domain-pending"
		host, readiness, werr := d.deployWorkersDataPlane(ctx, dataName, eff, resume)
		if werr != nil {
			d.result.Success = false
			return nil, fmt.Errorf("Workers 数据面部署失败：%w", werr)
		}
		d.result.Data.Name = dataName
		d.result.Data.Subdomain = host
		d.result.DataHost = host
		dataCustomDomain = host

		if readiness == nil || !readiness.OK {
			// 域名尚未确认：保留脚本与绑定，写 pending 清单后停止。
			// 重跑同一 KV 只做只读确认，不重复上传脚本。
			d.result.Phase = "domain-pending"
			d.result.Success = false
			d.log("⏳ 数据面已发布，但自定义域名还未确认生效")
			d.warn(fmt.Sprintf(
				"数据面域名 %s 在等待期内未确认（%s）。\n"+
					"  → 已保留已上传的脚本与域名绑定；稍后重跑同一 KV 会从确认阶段继续，不会重复上传。",
				host, readiness.Detail))
			if err := d.writeManifest(ctx, manifest, eff, dataCustomDomain, "domain-pending"); err != nil {
				d.warn("写入 pending 清单失败：" + err.Error())
			}
			return &d.result, nil
		}

		// 换形态：域名确认后再删旧 Pages 数据面。
		if modeSwitched && prevDataMode == "pages" && previousDataProject != "" {
			removedHosts := d.detachAllPagesDomains(ctx, previousDataProject)
			if err := d.client.DeletePagesProject(ctx, d.opt.AccountID, previousDataProject); err != nil {
				d.warn(fmt.Sprintf("删除旧 Pages 数据面失败（%s）：%v\n"+
					"  → 它已经不再接收流量，可到控制台手动删除。", previousDataProject, err))
			} else {
				d.log("✅ 已删除旧 Pages 数据面项目：" + previousDataProject)
			}
			_ = removedHosts
		}
	} else {
		/* ---------- 数据面：Pages ---------- */

		// 从 Workers 换回 Pages：Pages 的变量必须在部署前配好
		if modeSwitched && prevDataMode == "workers" {
			ensurePagesProject("数据面", dataName)
			if d.result.Data.Subdomain != "" {
				d.configureProject(ctx, dataName, "数据面", eff)
			}
		}

		dataAttempt := d.deployOnce(ctx, deployAttemptParams{
			preferredName: dataName,
			code:          d.opt.DataScript,
			label:         "数据面",
			eff:           eff,
			oldProject:    previousDataProject,
			customDomain:  dataCustomDomain,
		})
		if dataAttempt == nil {
			// ⚠️ 数据面部署失败 → **整个部署中止**。
			//
			// 每一次部署请求都是一次「发布事件」，账号级风控画像按它累积。
			// 数据面都没部署成功，继续部署控制面只会再多一次事件；
			// 而且没有可用数据面的控制面本来也没有意义。
			d.warn("数据面部署失败，已中止本次部署（控制面不再部署）。")
			return &d.result, nil
		}
		d.result.Data.Name = dataAttempt.project
		d.result.Data.Subdomain = dataAttempt.subdomain

		if dataCustomDomain != "" {
			// 同域名从 Workers 切回 Pages：先释放旧 Worker 的绑定。
			if modeSwitched && prevDataMode == "workers" && previousDataProject != "" {
				if err := d.releaseWorkerDomain(ctx, previousDataProject, dataCustomDomain); err != nil {
					d.warn(fmt.Sprintf("释放旧 Worker 域名绑定失败（%s）：%v", dataCustomDomain, err))
				} else {
					d.log("· 已释放旧 Worker 数据面的域名绑定：" + dataCustomDomain)
				}
			}

			if _, berr := EnsurePagesDomainBinding(ctx, d.client, d.opt.AccountID,
				dataAttempt.project, dataCustomDomain, dataZoneID); berr != nil {
				d.result.Success = false
				return nil, berr
			}
			readiness := PollDataDomainReady(ctx, PollDomainOptions{
				Client:        d.client,
				AccountID:     d.opt.AccountID,
				Host:          dataCustomDomain,
				ZoneID:        dataZoneID,
				Mode:          "pages",
				Project:       dataAttempt.project,
				ExpectedBuild: strings.TrimSpace(d.opt.LocalBuild),
				Timeout:       d.opt.WaitTimeout + 120*time.Second,
				Log:           d.log,
				Warn:          d.warn,
			})
			if readiness == nil || !readiness.OK {
				d.result.Phase = "domain-pending"
				d.result.Success = false
				d.result.DataHost = dataCustomDomain
				d.log("⏳ 数据面已发布，但自定义域名还未确认生效")
				d.warn(fmt.Sprintf("数据面域名 %s 在等待期内未确认。稍后重跑同一 KV 会从确认阶段继续。", dataCustomDomain))
				if err := d.writeManifest(ctx, manifest, eff, dataCustomDomain, "domain-pending"); err != nil {
					d.warn("写入 pending 清单失败：" + err.Error())
				}
				return &d.result, nil
			}
			d.result.DataHost = dataCustomDomain
		}

		// 域名确认后再清理旧 Worker（避免两个入口同时消失）。
		if modeSwitched && prevDataMode == "workers" && previousDataProject != "" {
			if err := d.deleteWorkersDataPlane(ctx, previousDataProject); err != nil {
				d.warn(fmt.Sprintf("删除旧 Workers 数据面失败（%s）：%v\n"+
					"  → 它已经不再接收流量，可到控制台手动删除。", previousDataProject, err))
			} else {
				d.log("✅ 已删除旧 Workers 数据面：" + previousDataProject)
			}
		}
	}

	// ---------------- 3b. 配置并部署控制面 ----------------
	//
	// 数据面域名确认之后才写 DATA_HOST：
	// 提前写只会写进一个尚未生效的域名，订阅节点会全部指向不可达入口。
	if d.result.Control.Subdomain != "" {
		d.configureProject(ctx, controlName, "控制面", eff)
	}
	controlAttempt := d.deployOnce(ctx, deployAttemptParams{
		preferredName: controlName,
		code:          d.opt.ControlScript,
		label:         "控制面",
		eff:           eff,
	})
	if controlAttempt != nil {
		d.result.Control.Name = controlAttempt.project
		d.result.Control.Subdomain = controlAttempt.subdomain
	}
	d.result.ControlCustomDomain = d.findCustomDomain(ctx, controlName)
	d.result.Phase = "ready"

	// ---------------- 4. 写回部署清单 ----------------
	if d.result.Control.Subdomain != "" && d.result.Data.Subdomain != "" {
		if err := d.writeManifest(ctx, manifest, eff, dataCustomDomain, "ready"); err != nil {
			d.warn("写入部署清单失败：" + err.Error())
		} else {
			d.log("· 已记录部署清单，下次更新会自动识别同源项目")
		}
	}

	return &d.result, nil
}

// dataHostAlreadyBound 判断 host 是否已经绑定到当前数据面。
//
// 更新部署时，Pages 的跨账号 CNAME 与历史 Worker 绑定都可能不在当前账号的
// Zone 列表里；这时应复用绑定，而不是在预检阶段要求重新解析 Zone。
func (d *Deployer) dataHostAlreadyBound(ctx context.Context, dataMode, dataName, host string) bool {
	host = strings.ToLower(strings.TrimSpace(host))
	name := strings.TrimSpace(dataName)
	if host == "" || name == "" {
		return false
	}
	switch dataMode {
	case "pages":
		domains, err := d.client.ListPagesDomains(ctx, d.opt.AccountID, name)
		if err != nil {
			return false
		}
		for _, dm := range domains {
			if strings.EqualFold(strings.TrimSpace(dm.Name), host) {
				return true
			}
		}
	case "workers":
		domains, err := d.client.ListWorkerDomains(ctx, d.opt.AccountID)
		if err != nil {
			return false
		}
		for _, dm := range domains {
			if dm.Service == name && strings.EqualFold(strings.TrimSpace(dm.Hostname), host) {
				return true
			}
		}
	}
	return false
}

// ---------- 内部实现 ----------

func (d *Deployer) validate() error {
	var problems []string
	if strings.TrimSpace(d.opt.Token) == "" {
		problems = append(problems, "缺少 API Token")
	}
	if strings.TrimSpace(d.opt.AccountID) == "" {
		problems = append(problems, "缺少账号 ID")
	}
	if strings.TrimSpace(d.opt.KVNamespaceID) == "" {
		problems = append(problems, "缺少 KV 命名空间 ID")
	}
	if len(d.opt.ControlScript) == 0 {
		problems = append(problems, "控制面产物为空（control.js）")
	}
	if len(d.opt.DataScript) == 0 {
		problems = append(problems, "数据面产物为空（dataplane.js）")
	}
	if len(problems) > 0 {
		return fmt.Errorf("部署参数不合法：\n  - %s", strings.Join(problems, "\n  - "))
	}
	return nil
}

func mergeCredentials(cur effective, m Credentials) effective {
	if cur.panelPath == "" {
		cur.panelPath = m.PanelPath
	}
	if cur.panelPassword == "" {
		cur.panelPassword = m.PanelPassword
	}
	if cur.uuid == "" {
		cur.uuid = m.UUID
	}
	if cur.trojanPassword == "" {
		cur.trojanPassword = m.TrojanPassword
	}
	if cur.wsPath == "" {
		cur.wsPath = m.WSPath
	}
	return cur
}

func (d *Deployer) setSlotSubdomain(label, subdomain string) {
	if label == "控制面" {
		d.result.Control.Subdomain = subdomain
	} else {
		d.result.Data.Subdomain = subdomain
	}
}

func isAlreadyExists(err error) bool {
	return err != nil && strings.Contains(strings.ToLower(err.Error()), "already exists")
}

// Ownership 是 KV 命名空间的归属判定。
type Ownership string

const (
	// OwnEmpty 空命名空间，可用
	OwnEmpty Ownership = "empty"
	// OwnOwned 清单属于本实例，可原地更新
	OwnOwned Ownership = "owned"
	// OwnOccupied 清单属于另一个 CFPilot 实例，必须拒绝
	OwnOccupied Ownership = "occupied"
	// OwnForeign 被其它项目占用（含本项目之外的键名）—— **必须拒绝**
	OwnForeign Ownership = "foreign"
	// OwnStale 含 CFPilot 的 CONFIG 但无清单（残留配置），必须拒绝
	OwnStale Ownership = "stale"
)

// CfPilotKVKeys 是本项目内核 / 工具会在 KV 里写的键名集合。
//
// 用于归属判定：不在集合里的键名 = 别的项目留下的痕迹。
// 与 CLI 的 `pages-deploy.ts` 的 `CFPILOT_KV_KEYS` **必须逐项一致**。
var CfPilotKVKeys = map[string]bool{
	"CONFIG":              true,
	LocalIpsKey:           true,
	"SCANNER_TOKEN":       true,
	"POOL_DOMAIN_LIBRARY": true,
	"ROUTE_PROFILE":       true,
	"PANEL_PATH":          true,
	"ADMIN_PW_HASH":       true,
	"ADMIN_PW_PLAIN":      true,
	"SUB_TOKEN_SECRET":    true,
	ManifestKey:           true,
}

// CfPilotKVKeyPrefixes 是带前缀的本项目键（会话 / 一次性令牌）。
var CfPilotKVKeyPrefixes = []string{"SESSION:", "ONETIME:"}

// IsCfPilotKVKey 判断键名是否属于本项目。
func IsCfPilotKVKey(key string) bool {
	if CfPilotKVKeys[key] {
		return true
	}
	for _, p := range CfPilotKVKeyPrefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

// inspectKvOwnership 探测 KV 归属。
//
// 与 CLI 的 packages/cli/src/deploy/pages-deploy.ts 的 inspectKvOwnership
// **一一对应**，五种判定完全一致（AGENTS.md §1.3）：
//
//	empty    空命名空间
//	owned    清单属于本实例
//	occupied 清单属于另一个 CFPilot 实例
//	foreign  含小写 config 键（旧版第三方实现）
//	stale    含大写 CONFIG 但无清单（残留配置）
//
// ## 为什么不能只看清单
//
// KV 里的键是**全局平铺**的，没有实例前缀。判断「这个 KV 属于谁」
// 唯一可靠依据是清单键；但清单可能被删、被手工改写，
// 也可能是旧版第三方实现早就占着的命名空间（那种情况根本没有清单）。
// 所以还要探测两个配置键：
//   - 小写 `config`   → 旧版第三方实现在用 → foreign
//   - 大写 `CONFIG`   → CFPilot 残留 → stale
//
// ## ⚠️ foreign 为什么是硬阻断
//
// CFPilot 已是纯自研数据面（vendor 移除），
// 不与旧版第三方实现共用 KV：会共享配额、混淆 schema、让排查变难。
// 因此 foreign **连 Force 都不放行** —— 要部署就换一个干净的 KV。
//
// ## ⚠️ controlProject 必须是「即将实际使用的项目名」
//
// 比对是**严格相等**（CLI 同款）。绝不能有「请求里的项目名为空 ⇒ 认领」
// 这条规则：GUI 的项目名框是可选的（默认空串），
// 空串一旦被当成 owned，「全新部署」复用同一个 KV 时就会
// 用新凭据覆盖另一个现役实例的 CONFIG（跨账户串号）。
func (d *Deployer) inspectKvOwnership(ctx context.Context, manifest *Manifest, controlProject string) (Ownership, string) {
	if manifest != nil {
		// 严格相等：清单里的控制面项目名必须与本次实际使用的项目名一致。
		if manifest.ControlProject == controlProject {
			return OwnOwned, fmt.Sprintf("已由 CFPilot 部署（控制面 %s / 数据面 %s）",
				manifest.ControlProject, manifest.DataProject)
		}
		return OwnOccupied, fmt.Sprintf("已被另一个 CFPilot 实例占用（控制面 %s / 数据面 %s，部署于 %s）",
			manifest.ControlProject, manifest.DataProject, manifest.At)
	}

	// 没有清单：按键名集合判断这个命名空间是谁的。
	//
	// ⚠️ **「读不到」不能当成「不存在」**。
	//
	// 旧实现用 `GetKVValue`（不存在与失败都返回 false），
	// 于是「KV 属于别的账号」「Token 没权限」「网络断了」时
	// 两个判据全为 false → 落到 `OwnEmpty`（**不阻断**）
	// → 继续建项目、写 KV → 孤儿 Pages 项目 + 半成品实例。
	//
	// 现在列键名，失败就按 `OwnOccupied` 处理（**不可放行**）。
	keystrs, kerr := d.client.ListKVKeys(ctx, d.opt.AccountID, d.opt.KVNamespaceID)
	if kerr != nil {
		return OwnOccupied, fmt.Sprintf("无法确认 KV 归属（%v）—— 请检查 Token 权限与网络后重试", kerr)
	}
	if len(keystrs) == 0 {
		return OwnEmpty, "空命名空间"
	}

	cfpilotTouched := false
	for _, key := range keystrs {
		if IsCfPilotKVKey(key) {
			cfpilotTouched = true
			break
		}
	}
	if cfpilotTouched {
		return OwnStale, "含 CFPilot 的配置键但没有部署清单（残留配置，可能是清单被删或手工写入）"
	}

	// 有键但一个都不是本项目的 —— 被其它项目占着。
	//
	// ⚠️ 不能再只看 `config` 键：别的实现可能用 `c` / `wk` / `rm` 之类的键名，
	// 那种命名空间早前会被判成「空」，一部署就把对方配置覆盖掉。
	sample := keystrs
	if len(sample) > 4 {
		sample = sample[:4]
	}
	return OwnForeign, fmt.Sprintf("含其它项目的键（%s），该命名空间正被别的项目使用", strings.Join(sample, ", "))
}

// assertKvOwnership 校验 KV 归属，不通过则中止部署。
//
// 越界写入会**直接改坏别人的线上项目**：订阅指向错误 UUID、
// 面板路径与密码被覆盖、会话可跨实例复用，事后极难清理。
// 因此这里一律返回 error（不是 warnings）。
//
// Force 只对 occupied / stale 生效；foreign 是硬约束，Force 也不放行。
//
// controlProject 是**本次实际使用的**控制面项目名（对照 CLI 的
// assertKvOwnership：传空串会被误判成 occupied）。
func (d *Deployer) assertKvOwnership(ctx context.Context, manifest *Manifest, controlProject string) error {
	verdict, detail := d.inspectKvOwnership(ctx, manifest, controlProject)

	switch verdict {
	case OwnEmpty, OwnOwned:
		d.log("· KV 归属校验通过：" + detail)
		return nil

	case OwnForeign:
		// 硬阻断：连 Force 都不放行
		return fmt.Errorf(
			"该 KV 命名空间%s。\n"+
				"  CFPilot 的数据面已完全自研，不再与旧版第三方实现共用同一命名空间。\n"+
				"  → 请为 CFPilot 新建一个独立的 KV。\n"+
				"  → 此判定不可用「强制」绕过。", detail)

	case OwnOccupied:
		if d.opt.Force {
			d.log("⚠ KV 被另一实例占用，但已指定强制覆盖：" + detail)
			return nil
		}
		return fmt.Errorf(
			"该 KV 命名空间%s。\n"+
				"  一个 KV 命名空间只能承载一个 CFPilot 部署实例（内核的 KV 键全局平铺，无实例前缀）。\n"+
				"  → 请改用其他 KV 命名空间，或新建一个。\n"+
				"  → 确认要接管时勾选「强制」。", detail)

	case OwnStale:
		if d.opt.Force {
			d.log("⚠ KV 含残留配置，但已指定强制覆盖：" + detail)
			return nil
		}
		return fmt.Errorf(
			"该 KV 命名空间%s。\n"+
				"  → 继续部署会覆盖其中的既有配置。\n"+
				"  → 如需本次部署独占，请新建独立 KV。\n"+
				"  → 确认要接管时勾选「强制」。", detail)
	}

	return nil
}

// readManifest 读部署清单；不存在时返回 (nil, nil)。
func (d *Deployer) readManifest(ctx context.Context) (*Manifest, error) {
	raw, ok := d.client.GetKVValue(ctx, d.opt.AccountID, d.opt.KVNamespaceID, ManifestKey)
	if !ok || strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var m Manifest
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		// 清单损坏不该阻断部署，当作没有清单处理
		d.warn("部署清单格式损坏，按首次部署处理")
		return nil, nil
	}
	return &m, nil
}

func (d *Deployer) writeManifest(ctx context.Context, old *Manifest, eff effective, customDomain, phase string) error {
	// ⚠️ 读不到版本号就写空串，绝不写 "unknown"。
	// 假值会让「检查状态」显示「线上内核 unknown ≠ 本地 xxx」，用户看不懂。
	build := strings.TrimSpace(d.opt.LocalBuild)

	// 内核的语义化版本（semver）。同样读不到就写空串。
	kernelVersion := strings.TrimSpace(d.opt.LocalKernelVersion)

	// 自定义域名：本次迁过来的，或旧项目上原有的（下次更新还要靠它迁移）
	if customDomain == "" && old != nil {
		customDomain = old.DataCustomDomain
	}
	if phase == "" {
		phase = "ready"
	}

	m := Manifest{
		V:                   1,
		KVNamespaceID:       d.opt.KVNamespaceID,
		ControlProject:      d.result.Control.Name,
		DataProject:         d.result.Data.Name,
		ControlSubdomain:    d.result.Control.Subdomain,
		DataSubdomain:       d.result.Data.Subdomain,
		DataCustomDomain:    customDomain,
		Phase:               phase,
		ControlCustomDomain: d.result.ControlCustomDomain,
		// 部署形态：更新时靠它识别「用户是否改过数据面形态」
		DataPlaneMode: d.result.DataPlaneMode,
		Build:         build,
		KernelVersion: kernelVersion,
		At:            time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		Credentials: Credentials{
			PanelPath:      eff.panelPath,
			PanelPassword:  eff.panelPassword,
			UUID:           eff.uuid,
			TrojanPassword: eff.trojanPassword,
			WSPath:         eff.wsPath,
		},
	}
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	// KV 写配额日风控（官方上限的十分之一）。
	if d.opt.ClaimWrites != nil {
		if ok, used, limit := d.opt.ClaimWrites(1); !ok {
			return fmt.Errorf("已达本地 KV 写配额上限（%d/%d 次/天），已停止写入；官方上限的十分之一，留些余量给面板日常保存", used, limit)
		}
	}
	return d.client.SetKVValue(ctx, d.opt.AccountID, d.opt.KVNamespaceID, ManifestKey, string(raw))
}

// legacyResourceDefaults 是「旧默认 → 新默认」的资源项迁移表。
//
// 对照 CLI 的 LEGACY_RESOURCE_DEFAULTS（packages/cli/src/deploy/pages-deploy.ts），
// 两处语义必须完全一致（AGENTS §2.2：先 CLI 定语义，Go 按同一份实现）。
//
// 为什么需要：配置优先级是 KV > 环境变量 > 默认值，老部署的 KV 里已经显式
// 存了旧默认（dataBudgetMB 0 / relayRedialMax 4），改成新默认后老用户读到的
// 仍是旧值。迁移放在部署里（本来就读一次写一次 CONFIG），不额外消耗 KV 写配额；
// 放进内核读路径会变成「读到旧值就写回」，陈旧读反复触发写（AGENTS §2.2.F）。
var legacyResourceDefaults = []struct {
	Field  string
	Legacy float64
	Next   float64
}{
	{Field: "dataBudgetMB", Legacy: 0, Next: 512},
	{Field: "relayRedialMax", Legacy: 4, Next: 2},
}

// migrateLegacyResourceDefaults 把恰好等于旧默认值的项升级为新默认值。
//
// 只改「恰等于旧默认」的项：用户改成别的值（如 1024）一律尊重；
// 键不存在时不动（内核新默认值会自然生效，写进去反而把默认钉死）。
// 返回升级后的配置与「已升级」的可读描述（供日志），纯函数便于单测。
func migrateLegacyResourceDefaults(existing map[string]any) (map[string]any, []string) {
	cfg := make(map[string]any, len(existing)+2)
	for k, v := range existing {
		cfg[k] = v
	}
	var applied []string
	for _, rule := range legacyResourceDefaults {
		raw, ok := cfg[rule.Field]
		if !ok || raw == nil {
			continue
		}
		var value float64
		switch t := raw.(type) {
		case float64:
			value = t
		case int:
			value = float64(t)
		case int64:
			value = float64(t)
		case json.Number:
			f, err := t.Float64()
			if err != nil {
				continue
			}
			value = f
		case string:
			f, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
			if err != nil {
				continue
			}
			value = f
		default:
			continue
		}
		if value != rule.Legacy {
			continue
		}
		cfg[rule.Field] = rule.Next
		applied = append(applied, fmt.Sprintf("%s %v→%v", rule.Field, rule.Legacy, rule.Next))
	}
	return cfg, applied
}

// writeEffectiveConfig 把生效的凭据写进 KV 的 CONFIG 键。
//
// ⚠️ 写的是**大写** `CONFIG`（CFPilot 数据面读它），
// 绝不是小写 `config`（那是旧版第三方实现的键，往里写会整体覆盖共栖项目配置）。
//
// ## ⚠️ 必须**合并**而不是整体覆盖
//
// 对照 CLI 的 writeEffectiveConfig
// （packages/cli/src/deploy/pages-deploy.ts：`{ ...existing, uuid, ... }`）：
//
// 整体覆盖会把用户在面板里配过的 40+ 个配置项
// （poolOfficial / poolManual / proxyIp / socks5 / httpProxy / relayPool /
// subDomain / resolvePreferred …）**全部抹掉** —— 面板保存一次就丢一次，
// 用户以为保存了，其实下次部署就被覆盖。
//
// 旧值读不到或解析失败时按空 map 处理（下面会写全凭据字段）。
func (d *Deployer) writeEffectiveConfig(ctx context.Context, eff effective) error {
	// 读旧值，保留用户手动配置的字段（优选池 / 代理池 / 订阅域名等）
	cfg := map[string]any{}
	if raw, ok := d.client.GetKVValue(ctx, d.opt.AccountID, d.opt.KVNamespaceID, ConfigKey); ok {
		if trimmed := strings.TrimSpace(raw); trimmed != "" {
			var existing map[string]any
			// ⚠️ 必须判 nil：JSON 文本 "null" 能解析成功但结果是 nil map，
			// 直接赋值会让后面的写入 panic（assignment to entry in nil map）。
			if err := json.Unmarshal([]byte(trimmed), &existing); err == nil && existing != nil {
				cfg = existing
			} else {
				d.warn("已有 KV 配置解析失败，本次只写入凭据字段（面板里配过的设置会丢失）")
			}
		}
	}

	// 旧默认资源值升级（见 migrateLegacyResourceDefaults 注释）。
	cfg, migrated := migrateLegacyResourceDefaults(cfg)
	if len(migrated) > 0 {
		d.log("· 已升级旧默认资源值：" + strings.Join(migrated, "、") + "（如需关闭或调整，可在面板改回）")
	}

	// 覆盖本次部署的凭据类字段；其余字段保持旧值不动。
	cfg["uuid"] = eff.uuid
	cfg["trojanPassword"] = eff.trojanPassword
	cfg["wsPath"] = eff.wsPath
	cfg["enableTrojan"] = d.opt.EnableTrojan
	cfg["enableXhttp"] = d.opt.EnableXHTTP
	if d.opt.ResolvePreferred != nil {
		cfg["resolvePreferred"] = *d.opt.ResolvePreferred
	}
	raw, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	d.log("· 正在写入 KV 配置（CONFIG 键）…")
	// KV 写配额日风控（官方上限的十分之一）。
	if d.opt.ClaimWrites != nil {
		if ok, used, limit := d.opt.ClaimWrites(1); !ok {
			return fmt.Errorf("已达本地 KV 写配额上限（%d/%d 次/天），已停止写入；官方上限的十分之一，留些余量给面板日常保存", used, limit)
		}
	}
	if err := d.client.SetKVValue(ctx, d.opt.AccountID, d.opt.KVNamespaceID, ConfigKey, string(raw)); err != nil {
		return err
	}
	d.log("✅ 已写入 KV 配置")
	return nil
}

// configureProject 配 KV 绑定与环境变量。
//
// KV 绑定两个名字：
//   - `KV`：CFPilot 内核读的名字
//   - `K` ：兼容旧版实现的名字
//
// 少绑一个就会有一侧读不到配置。
func (d *Deployer) configureProject(ctx context.Context, project, label string, eff effective) {
	var envVars map[string]cfapi.PageVar

	if label == "控制面" {
		v := map[string]cfapi.PageVar{
			"PANEL_PATH":     {Value: eff.panelPath, Type: "plain_text"},
			"PANEL_PASSWORD": {Value: eff.panelPassword, Type: "secret_text"},
			// 拆分部署：控制面用 DATA_HOST 指定节点域名
			"DATA_HOST": {Value: d.result.Data.Subdomain, Type: "plain_text"},
		}
		if d.opt.ScannerToken != "" {
			v["SCANNER_TOKEN"] = cfapi.PageVar{Value: d.opt.ScannerToken, Type: "secret_text"}
		}
		envVars = v
	} else {
		envVars = map[string]cfapi.PageVar{
			"UUID":            {Value: eff.uuid, Type: "secret_text"},
			"TROJAN_PASSWORD": {Value: eff.trojanPassword, Type: "secret_text"},
			// WS 路径：内核读 WS_PATH 或 PATH，两个都注入
			"WS_PATH":       {Value: eff.wsPath, Type: "plain_text"},
			"PATH":          {Value: eff.wsPath, Type: "plain_text"},
			"ENABLE_TROJAN": {Value: boolStr(d.opt.EnableTrojan), Type: "plain_text"},
			"ENABLE_XHTTP":  {Value: boolStr(d.opt.EnableXHTTP), Type: "plain_text"},
		}
		if d.opt.ResolvePreferred != nil {
			envVars["RESOLVE_PREFERRED"] = cfapi.PageVar{
				Value: boolStr(*d.opt.ResolvePreferred), Type: "plain_text",
			}
		}
	}

	// ⚠️ **一次 PATCH 同时设环境变量与 KV 绑定**。
	//
	// `PATCH /pages/projects/{name}` 会**自动触发一次部署**。
	// 分两次 PATCH（＝两次隐式部署）会让发布次数直接翻倍，
	// 而发布次数越多，账号级风控画像累积得越快（命中 8000119 时更甚）。
	// 合并成一次 ⇒ 一次部署动作只有「1 次隐式 + 1 次显式」两次发布事件。
	//
	// ⚠️ 顺序仍然是「建项目 → 设变量/绑 KV → 部署」：
	// Pages 的绑定与变量只对**之后的**部署生效。
	if err := d.client.ConfigurePages(ctx, d.opt.AccountID, project, envVars,
		map[string]string{"KV": d.opt.KVNamespaceID, "K": d.opt.KVNamespaceID}); err != nil {
		d.warn(fmt.Sprintf("%s 配置失败：%v（会导致部署后变量不生效，或读不到配置）", label, err))
		return
	}
	d.log("✅ " + label + "已配置 KV 与环境变量")
}

// findCustomDomain 找旧项目上的自定义域名。
//
// ⚠️ **必须用 /domains 子接口，不能用 project.domains**（真机实测）：
// 刚绑定的域名在 initializing 期间不会出现在 project.domains 里，
// 只有 active 的才列出。若此时恰好触发 8000119 换名，就会漏掉该域名
// → 新项目没继承它 → 用户订阅地址失效。
func (d *Deployer) findCustomDomain(ctx context.Context, project string) string {
	isCustom := func(s string) bool {
		return s != "" && !strings.HasSuffix(s, ".pages.dev")
	}

	// 1) 优先 /domains（含未生效状态）
	if domains, err := d.client.ListPagesDomains(ctx, d.opt.AccountID, project); err == nil {
		for _, dm := range domains {
			if isCustom(dm.Name) {
				return dm.Name
			}
		}
	}
	// 2) 回落 project.domains
	if p, err := d.client.GetPagesProject(ctx, d.opt.AccountID, project); err == nil && p != nil {
		for _, dm := range p.Domains {
			if isCustom(dm) {
				return dm
			}
		}
	}
	return ""
}

// syncControlDataHost 数据面域名变化后，把控制面的 DATA_HOST 同步过去。
func (d *Deployer) syncControlDataHost(ctx context.Context, eff effective) {
	expected := d.result.Data.Subdomain
	p, err := d.client.GetPagesProject(ctx, d.opt.AccountID, d.result.Control.Name)
	if err != nil || p == nil {
		d.warn(fmt.Sprintf("同步控制面 DATA_HOST 失败：%v", err))
		return
	}
	current := ""
	if p.DeploymentConfigs.Production.EnvVars != nil {
		if v, ok := p.DeploymentConfigs.Production.EnvVars["DATA_HOST"]; ok {
			current = v.Value
		}
	}
	// ⚠️ 这里**不能加 `current != ""`** 兜底：首次部署 Workers 数据面时，
	// 控制面的 DATA_HOST 在部署前是空串（那一步还不知道数据面域名），
	// 用「非空才比对」会直接跳过同步 → 订阅里的节点域名是空的。
	if current != expected {
		d.log(fmt.Sprintf("⚠ 控制面 DATA_HOST 仍指向旧域名 %s，正在同步为 %s", current, expected))
		d.configureProject(ctx, d.result.Control.Name, "控制面", eff)
		d.log("✅ 控制面 DATA_HOST 已同步为 " + expected)
	}
}

// deployAttemptParams 是 deployWithBlockRetry 的参数。
type deployAttemptParams struct {
	preferredName string
	code          []byte
	label         string
	eff           effective
	// oldProject 是被替换掉的旧项目名（更新部署时才有）
	oldProject string
	// customDomain 是需要迁移的自定义域名
	customDomain string
}

// deployAttemptResult 是一次部署尝试的结果。
type deployAttemptResult struct {
	project      string
	subdomain    string
	deploymentID string
}

// sameProjectAttempts 是同一个项目重试的次数。
//
// deployOnce 部署一个项目；**失败就停**。
//
// ## ⚠️ 为什么不再重试、不再换名
//
// 旧实现是「同名重试 3 次 → 换随机项目名再来 → 换名后再 3 次」，
// 一次部署最坏能打出 **9 次部署请求 + 6 个新项目**（AGENTS.md §2.2 D.1）。
//
// 而 Cloudflare 的账号级风控画像，正是按**发布事件的累积量**算的。
// 用户反馈：连续部署导致账号被封（8000119 命中后继续重试，
// 写的还是同一份被标记的代码，等于把风控画像坐实）。
//
// 所以这里的原则改成：**一次失败就停**。
//
//   - 不换项目名重建 —— 新项目同样是那份代码，风控判定不会因此改变；
//   - 不同名重试     —— 平台已经明确拒绝了，再写一次只是累积风险；
//   - 网络抖动也停   —— 让人手动重试，比机器替他多打几次更安全。
//
// 真要重试，请用户等一段时间后自己再点（间隔够长，风控画像不会继续累积）。
func (d *Deployer) deployOnce(ctx context.Context, p deployAttemptParams) *deployAttemptResult {
	if len(p.code) == 0 {
		d.warn(p.label + "产物为空，跳过部署")
		return nil
	}

	name := p.preferredName
	dep, err := d.client.DeployPagesWorker(ctx, cfapi.PagesDeployOptions{
		AccountID:     d.opt.AccountID,
		Project:       name,
		Script:        p.code,
		CommitMessage: "CFPilot desktop deploy",
	})
	if err != nil {
		msg := err.Error()
		if isBlocked(err) {
			msg += "（平台已拒绝这次部署）"
		} else if isNetworkError(err) {
			msg += "（网络无法连接 Cloudflare API）"
		}
		d.warn(fmt.Sprintf("%s部署失败：%s\n"+
			"  → 已停止，不再重试，也不再换项目名重建。\n"+
			"  → 连续重试会累积账号的风控画像，可能导致账号被封。\n"+
			"  → 请到 Cloudflare 控制台查看该项目状态；若是风控拦截，等一段时间后手动再试。",
			p.label, msg))
		return nil
	}

	// 部署请求已受理
	if p.label == "数据面" {
		d.result.Data.Name = name
		d.result.Data.DeploymentID = dep.ID
	} else {
		d.result.Control.Name = name
		d.result.Control.DeploymentID = dep.ID
	}
	d.log(fmt.Sprintf("✅ %s已触发部署：%s（%s）", p.label, name, dep.ID))

	final := d.waitForDeployment(ctx, name, p.label)
	subdomain := ""
	if proj, e := d.client.GetPagesProject(ctx, d.opt.AccountID, name); e == nil && proj != nil {
		subdomain = proj.Subdomain
	}

	if final == "success" {
		d.log(fmt.Sprintf("✅ %s部署完成：%s", p.label, name))
	} else {
		d.warn(fmt.Sprintf("%s部署未确认成功（项目 %s，状态：%s）",
			p.label, name, orUnknown(final)))
	}

	// 收尾：迁移清单里记录的旧实例项目的域名并删掉它
	// （更新部署时新旧项目名不同 → 用户的自定义域名要迁过去）。
	d.migrateAndCleanup(ctx, p, name)

	return &deployAttemptResult{project: name, subdomain: subdomain, deploymentID: dep.ID}
}

func orUnknown(s string) string {
	if s == "" {
		return "未知"
	}
	return s
}

// isNetworkError 判断是否是「网络层面」的错误（而非平台业务拒绝）。
//
// ## 为什么必须区分
//
// 真机部署时出现过：
//
//	Post ".../pages/projects": EOF
//	请求超时：Cloudflare API 无响应（检查网络或代理）
//
// 这些是**网络问题**，但早期实现与 8000119 共用同一个重试分支，
// 日志里报出「连续 3 次被平台拒绝部署（8000119）」——
// 用户会误以为账号被风控，实际只是网络抖动。
//
// 区分依据：cfapi 把网络错误包装成普通 error（不是 *cfapi.APIError），
// 且消息里含特定网络关键词。
func isNetworkError(err error) bool {
	if err == nil {
		return false
	}
	// 业务错误（*APIError）一律不算网络错误
	var apiErr *cfapi.APIError
	if errors.As(err, &apiErr) {
		return false
	}
	msg := strings.ToLower(err.Error())
	for _, kw := range []string{
		"eof", "timeout", "timed out", "deadline exceeded",
		"connection reset", "connection refused", "broken pipe",
		"no such host", "network is unreachable", "tls handshake",
		"\u7f51\u7edc\u8bf7\u6c42\u5931\u8d25", "\u8bf7\u6c42\u8d85\u65f6",
	} {
		if strings.Contains(msg, kw) {
			return true
		}
	}
	return false
}

func isBlocked(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *cfapi.APIError
	if errors.As(err, &apiErr) && apiErr.IsProjectLimit() {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "8000119") || strings.Contains(msg, "has been blocked")
}

// cleanupSupersededProjects 清理被换名淘汰的项目。
//
// ## 为什么需要
//
// 网络抖动（如开启了 TUN 模式的代理）会让部署反复失败并换名重试。
// 早期实现只在「8000119 换名成功后」清理旧项目，**网络错误路径不清理**，
// 结果账号下快速堆积孤儿项目：
//
//	cpdata-ux7t-li8f-9vlk     ← 第 1 次重试建的
//	cpdata-ux7t-li8f-i2t5     ← 第 2 次
//	cpdata-ux7t-li8f-f69z     ← 第 3 次
//	cpdata-ux7t-li8f-6ngd     ← 第 4 次
//	（控制面同样 4 个）
//
// 用户看到的就是「账户里凭空多了很多 Pages 项目」。
//
// ## 清理策略
//
// 只删**本次尝试链里**的项目（candidates[0..finalIndex-1]），
// 绝不碰：
//   - 最终选定的项目（finalIndex 及以后）
//   - 清单里记录的旧实例项目（那是用户正在用的，走 migrateAndCleanup）
//
// 删除前先把自定义域名迁到最终项目（否则用户订阅地址失效）。
func (d *Deployer) cleanupSupersededProjects(
	ctx context.Context,
	p deployAttemptParams,
	finalName string,
) {
	if finalName == "" {
		return
	}

	// 候选链：原始名 + 两个随机后缀名
	// 只清理「以原始名为前缀」且「不等于最终名」的项目
	base := p.preferredName
	if base == "" {
		return
	}

	projects, err := d.client.ListPagesProjects(ctx, d.opt.AccountID)
	if err != nil {
		d.warn("列举项目失败，跳过清理：" + err.Error())
		return
	}

	// ⚠️ 活跃项目保护名单
	//
	// 真机事故：更新部署时 p.preferredName 恰好**等于清单里活跃的数据面项目名**
	// （如 cpdata-ux7t-li8f）。一旦发生换名重试，finalName 变成
	// cpdata-ux7t-li8f-xxxx，下面 `name == base` 就把**活跃项目**命中了，
	// 而它 != finalName，于是被当成「被淘汰的旧项目」删掉。
	//
	// 用户的真实感受是「绑定的数据面项目莫名其妙没了，部署工具又重建了一个」，
	// 而旧项目里的 KV 绑定、域名配置全丢。
	//
	// 所以这里必须显式排除活跃项目：清单里记录的控制面 / 数据面项目，
	// 即使名字匹配前缀也绝不删除。
	activeNames := map[string]bool{}
	if m, err := d.readManifest(ctx); err == nil && m != nil {
		if m.ControlProject != "" {
			activeNames[m.ControlProject] = true
		}
		if m.DataProject != "" {
			activeNames[m.DataProject] = true
		}
	}
	// 本次部署的结果也算活跃（防止顺序问题）
	if d.result.Control.Name != "" {
		activeNames[d.result.Control.Name] = true
	}
	if d.result.Data.Name != "" {
		activeNames[d.result.Data.Name] = true
	}

	for _, proj := range projects {
		name := proj.Name
		if name == finalName {
			continue // 最终项目，绝不动
		}
		// 活跃项目（清单里正在用的）绝不动
		if activeNames[name] {
			d.log(fmt.Sprintf("· 跳过活跃项目 %s（清单正在使用）", name))
			continue
		}
		// 只碰「本次尝试链」里的项目：
		//   等于原始名，或以「原始名-」开头
		if name != base && !strings.HasPrefix(name, base+"-") {
			continue
		}

		// 这个项目可能压根没建成功（网络失败在创建阶段就挂了），
		// 先确认存在再删，避免无意义的 404 日志
		proj, err := d.client.GetPagesProject(ctx, d.opt.AccountID, name)
		if err != nil || proj == nil {
			continue
		}

		// 迁移自定义域名（如果有）
		if domain := d.findCustomDomain(ctx, name); domain != "" {
			_ = d.client.RemovePagesDomain(ctx, d.opt.AccountID, name, domain)
			if addErr := d.client.AddPagesDomain(ctx, d.opt.AccountID, finalName, domain); addErr != nil {
				d.warn(fmt.Sprintf(
					"清理旧项目 %s 前迁移域名失败（%s → %s）：%v\n"+
						"  → 请手动改绑，否则订阅地址会失效", name, domain, finalName, addErr))
				// 域名没迁成功就不删这个项目
				continue
			}
			d.log(fmt.Sprintf("· 已把域名 %s 从 %s 迁到 %s", domain, name, finalName))
		}

		if delErr := d.client.DeletePagesProject(ctx, d.opt.AccountID, name); delErr != nil {
			d.warn(fmt.Sprintf("清理被淘汰的项目 %s 失败：%v", name, delErr))
			continue
		}
		d.log(fmt.Sprintf("✅ 已清理被淘汰的项目：%s", name))
	}
}

// migrateAndCleanup 迁移自定义域名 + 删除旧项目。
//
// ## 顺序（真机实测得出，不能改）
//
//  1. 旧项目解绑域名   ← 必须！Pages 的同一域名同时只能挂一个项目
//  2. 新项目绑定域名
//  3. 删除旧项目
//
// 跳过第 1 步会报 `You have already added this custom domain`。
// 第 3 步必须在第 2 步之后，否则域名会在一段时间内指向不存在的项目。
func (d *Deployer) migrateAndCleanup(ctx context.Context, p deployAttemptParams, newName string) {
	oldName := p.oldProject
	// 只在确实换了项目时执行
	if oldName == "" || oldName == newName {
		return
	}

	// 1) 迁移自定义域名
	if p.customDomain != "" {
		domain := p.customDomain

		// 1a) 旧项目解绑（失败不阻断：可能本来就没绑在这上面）
		if err := d.client.RemovePagesDomain(ctx, d.opt.AccountID, oldName, domain); err == nil {
			d.log(fmt.Sprintf("· 已从旧项目 %s 解绑域名 %s", oldName, domain))
		}

		// 1b) 新项目绑定
		if err := d.client.AddPagesDomain(ctx, d.opt.AccountID, newName, domain); err != nil {
			d.warn(fmt.Sprintf(
				"自定义域名迁移失败（%s → %s）：%v\n"+
					"  → 请手动到 Cloudflare 控制台把该域名改绑到 %s，否则订阅地址会失效。",
				domain, newName, err, newName))
			// 迁移失败就别删旧项目 —— 旧项目还挂着用户唯一的访问入口
			return
		}
		d.log("✅ " + p.label + "自定义域名已迁移到新项目：" + domain)
	}

	// 2) 删除旧项目
	if err := d.client.DeletePagesProject(ctx, d.opt.AccountID, oldName); err != nil {
		d.warn(fmt.Sprintf("删除旧%s项目失败（%s）：%v", p.label, oldName, err))
		return
	}
	d.log(fmt.Sprintf("✅ 已删除被替换的旧%s项目：%s", p.label, oldName))
}

// waitForDeployment 轮询部署状态。
func (d *Deployer) waitForDeployment(ctx context.Context, project, label string) string {
	deadline := time.Now().Add(d.opt.WaitTimeout)
	for {
		if time.Now().After(deadline) {
			d.warn(label + "部署等待超时（" + project + "）")
			return ""
		}
		deps, err := d.client.ListPagesDeployments(ctx, d.opt.AccountID, project)
		if err == nil && len(deps) > 0 {
			// LatestStage 是对象，状态在 .status 里
			status := deps[0].LatestStage.Status
			switch status {
			case "success":
				return "success"
			case "failure", "canceled":
				return status
			}
		}
		time.Sleep(d.opt.WaitInterval)
	}
}

// randomSuffix 生成换名重试用的随机后缀（小写字母 + 数字）。
func randomSuffix(n int) string {
	return randomString(n, nameAlphabet)
}

func boolStr(v bool) string {
	if v {
		return "true"
	}
	return "false"
}

// ---------- 随机生成 ----------

const nameAlphabet = "abcdefghijklmnopqrstuvwxyz0123456789"

func randomString(n int, alphabet string) string {
	out := make([]byte, 0, n)
	for i := 0; i < n; i++ {
		idx, err := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		if err != nil {
			// crypto/rand 失败极罕见，退化用时间戳字节
			out = append(out, alphabet[time.Now().UnixNano()%int64(len(alphabet))])
			continue
		}
		out = append(out, alphabet[idx.Int64()])
	}
	return string(out)
}

// RandomWorkerName 生成无特征字符的项目名（防风控）。
func RandomWorkerName() string {
	return randomString(8, nameAlphabet)
}

// RandomPanelPath 生成面板路径（**带前导斜杠**）。
//
// ## 为什么必须带斜杠
//
// 早期返回的是裸串（如 `g8ih0p7amfsh`），而 WS 路径是带斜杠的
// （`/fthiqeowoe`）。两者不一致带来三个问题：
//
//  1. 清单里存的值不规范，下次更新部署复用时会把裸串写进
//     `PANEL_PATH` 环境变量
//  2. 界面上显示「面板路径：g8ih0p7amfsh」，用户手动拼 URL 时
//     少打一个斜杠就打不开，容易误以为路径错了
//  3. 内核的 normalizePath() 虽然会自动补斜杠所以「碰巧能用」，
//     但那是内核对脏数据的容错，不该依赖它
//
// 现在统一带斜杠，与 RandomWSPath 保持一致。
func RandomPanelPath() string {
	return "/" + randomString(12, "abcdefghijklmnopqrstuvwxyz0123456789")
}

// RandomWSPath 生成 WS 路径（带前导斜杠）。
func RandomWSPath() string {
	return "/" + randomString(10, "abcdefghijklmnopqrstuvwxyz")
}

// RandomPassword 生成面板 / Trojan 密码。
func RandomPassword() string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	return randomString(24, chars)
}

// RandomUUID 生成 v4 UUID。
func RandomUUID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		for i := range b {
			b[i] = byte(time.Now().UnixNano() >> uint(i))
		}
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
