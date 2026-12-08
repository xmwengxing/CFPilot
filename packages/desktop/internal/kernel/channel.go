package kernel

// 内核热更新通道：固定滚动 Release（kernel-latest），与包版本解耦。
//
// ## 为什么需要独立通道
//
// 包 Release 的内核资产以 tag 的包版本号参与「最新」判定 ——
// 只改内核时不发新包，那条通道就永远看不到新内核。
// 固定 tag `kernel-latest` 由内核发布工作流单独维护（覆盖上传），
// 内核序号只随内核变动递增，与包版本完全无关。
//
// ## 版本序号
//
// BUILD_VERSION 是内容哈希、比不了先后；通道清单里另带一个
// 单调递增的纯数字序号（UTC yyyymmddHHMM）作为「谁更新」的判据。
// 内嵌内核的序号锚点在 `assets/cfpilot-kernel-VERSION`
// （构建时生成；包发布时间 ≥ 任何已有内核发布 → 内置序号天然不落后）。
//
// ## 与 CLI 版的对照
//
// 语义与 `packages/cli/src/deploy/kernel-remote.ts` 的内核通道一致：
// 清单只影响「要不要拉新」，最终产物仍要过官方 SHA256SUMS 校验
// （清单走 downloadAsset 的镜像回退是安全的 —— 被篡改的清单最多
// 引发一次注定失败的下载）。

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/proxy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/update"
)

const (
	// KernelChannelTag 固定滚动 tag：内核热更新通道。
	KernelChannelTag = "kernel-latest"
	// KernelVersionAssetName 通道版本清单的资产名。
	KernelVersionAssetName = "cfpilot-kernel-VERSION"
)

// kernelChannelBaseEnv 覆盖通道基址（测试用）。
const kernelChannelBaseEnv = "CFPILOT_KERNEL_CHANNEL_BASE"

// KernelVersionManifest 是通道版本清单。
type KernelVersionManifest struct {
	// Seq 内核序号（UTC yyyymmddHHMM，纯数字单调递增）
	Seq int64 `json:"seq"`
	// Build 构建指纹（BUILD_VERSION）；同序号时识别内容变化
	Build string `json:"build"`
	// MinToolVersion 最低工具版本（空串 = 未声明）
	MinToolVersion string `json:"minToolVersion"`
}

// parseKernelVersionManifest 解析通道清单；格式不对返回 nil。
func parseKernelVersionManifest(raw []byte) *KernelVersionManifest {
	var m KernelVersionManifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil
	}
	if m.Seq <= 0 {
		return nil
	}
	return &m
}

// channelAssetURL 构造通道资产地址（测试基址可覆盖）。
func channelAssetURL(asset string) string {
	if base := strings.TrimSpace(os.Getenv(kernelChannelBaseEnv)); base != "" {
		return strings.TrimRight(base, "/") + "/" + asset
	}
	return update.ReleasesWebBase + "/download/" + KernelChannelTag + "/" + asset
}

// fetchChannelVersion 查询通道最新内核清单。
//
// 失败（离线 / 通道尚未发布 / 清单格式不对）返回 nil —— 都是正常情况，
// 调用方按「通道不可用」继续走包 Release 通道。
func fetchChannelVersion(ctx context.Context) *KernelVersionManifest {
	qctx, cancel := context.WithTimeout(ctx, remoteQueryTimeout)
	defer cancel()
	raw, err := downloadAssetFrom(qctx, channelAssetURL(KernelVersionAssetName), KernelVersionAssetName)
	if err != nil {
		return nil
	}
	return parseKernelVersionManifest(raw)
}

// loadBuiltinKernelVersion 读取内嵌内核的序号锚点。
//
// 与 Load() 同序：环境变量目录 → 内嵌 assets。
// 读不到（旧版 exe 没有该文件）返回 seq=0 —— 任何通道内核都视为更新。
func loadBuiltinKernelVersion() *KernelVersionManifest {
	if dir := strings.TrimSpace(os.Getenv("CFPILOT_KERNEL_DIR")); dir != "" {
		if raw, err := os.ReadFile(filepath.Join(dir, KernelVersionAssetName)); err == nil {
			if m := parseKernelVersionManifest(raw); m != nil {
				return m
			}
		}
	}
	if raw, err := embedded.ReadFile("assets/" + KernelVersionAssetName); err == nil {
		if m := parseKernelVersionManifest(raw); m != nil {
			return m
		}
	}
	return &KernelVersionManifest{}
}

// isChannelNewer 判断通道内核是否比内置新：
// 序号更高；同序号但构建指纹不同也算新（同序号覆盖发布时，
// 内容哈希是唯一的内容变化证据）。
func isChannelNewer(channel, builtin *KernelVersionManifest) bool {
	if channel == nil || builtin == nil {
		return false
	}
	if channel.Seq > builtin.Seq {
		return true
	}
	return channel.Seq == builtin.Seq &&
		channel.Build != "" && builtin.Build != "" &&
		channel.Build != builtin.Build
}

// KernelPin 是「用户点名的内核版本」—— 回滚到指定版本，或钉在某一个版本。
//
// 与 CLI 的 `normalizeKernelPin` 同口径取值：
//
//   - 内核 tag：kernel-v<UTC>（如 kernel-v202612070814），带清单与 SHA256SUMS；
//   - 发行版版本号：0.73.1 / v0.73.1（包 Release 里的内核资产）。
//
// 与通道判据（isChannelNewer）的关键差别：点名版本时**不比较新旧** ——
// 回滚就是要退回旧版，按「比内置新」筛一遍等于把它又升回去。
type KernelPin struct {
	// Version 是规范化后的版本号（可安全拼进缓存目录）：k202612051139 / 0.73.0
	Version string
	// Label 是给人看的来源标签：k<seq> 或 semver
	Label string
	// Info 是下载描述（复用 FetchRemoteKernel 的下载 / 校验 / 缓存链路）
	Info *RemoteInfo
}

// kernelTagPrefix 是内核 tag 前缀。
const kernelTagPrefix = "kernel-v"

// ParseKernelPin 解析用户给出的内核版本；无法识别返回 nil（不猜）。
//
// ⚠️ 必须严格：版本号最终会拼进下载路径与缓存目录，
// 宽松解析等于放开路径穿越（与 CLI 的 normalizeKernelPin 同口径）。
//
// pinSemverRe 只认完整三段 semver（可带预发布 / 构建元数据），拒绝任何尾随垃圾。
var pinSemverRe = regexp.MustCompile(`^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$`)

func ParseKernelPin(input string) *KernelPin {
	text := strings.TrimSpace(input)
	if text == "" {
		return nil
	}
	// 内核 tag：kernel-v<UTC>；允许省略 kernel- / v 前缀直接写 12 位 UTC
	rest := strings.TrimPrefix(strings.TrimPrefix(strings.TrimPrefix(text, "kernel-"), "v"), "")
	seqText := ""
	if isDigits(rest) && len(rest) == 12 {
		seqText = rest
	}
	if seqText != "" {
		seq, err := strconv.ParseInt(seqText, 10, 64)
		if err != nil || seq <= 0 {
			return nil
		}
		tag := kernelTagPrefix + seqText
		return &KernelPin{
			Version: "k" + seqText,
			Label:   "k" + seqText,
			Info: &RemoteInfo{
				Version:      "k" + seqText,
				Tag:          tag,
				ControlURL:   officialAssetURL(tag, ControlAssetName),
				DataURL:      officialAssetURL(tag, DataAssetName),
				ChecksumsURL: officialAssetURL(tag, ChecksumsAssetName),
			},
		}
	}
	// 发行版版本号：0.73.1 / v0.73.1（必须整段是三段 semver）
	version := strings.TrimPrefix(text, "v")
	if !pinSemverRe.MatchString(version) {
		return nil
	}
	tag := "v" + version
	return &KernelPin{
		Version: version,
		Label:   version,
		Info: &RemoteInfo{
			Version:      version,
			Tag:          tag,
			ControlURL:   officialAssetURL(tag, ControlAssetName),
			DataURL:      officialAssetURL(tag, DataAssetName),
			ChecksumsURL: officialAssetURL(tag, ChecksumsAssetName),
		},
	}
}

// isDigits 判断整段是否都是十进制数字。
func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, c := range s {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

// channelRemoteInfo 把通道清单包装成 RemoteInfo，
// 复用 FetchRemoteKernel 的下载 / 校验 / 缓存链路。
func channelRemoteInfo(channel *KernelVersionManifest) *RemoteInfo {
	version := fmt.Sprintf("k%d", channel.Seq)
	return &RemoteInfo{
		Version: version,
		Tag:     KernelChannelTag,
		// Build 不用下载产物即可获得 —— 「检查部署状态」用它直接比对
		// 线上 build，判定「线上是否已是官方最新内核」。
		Build:        channel.Build,
		ControlURL:   channelAssetURL(ControlAssetName),
		DataURL:      channelAssetURL(DataAssetName),
		ChecksumsURL: channelAssetURL(ChecksumsAssetName),
	}
}

// CheckChannelUpdate 轻量检查内核热更新通道是否有比内置锚点更新的内核。
//
// 供托盘后台检查使用：只拉版本清单（几 KB），不下载内核产物。
// currentVersion 是当前工具版本（兼容护栏用；空串 = 跳过护栏判断）。
// 返回值 hasUpdate 为 false 的两种情况语义不同：
//   - 通道不可用（离线 / kernel-latest 还没发布）→ info 为 nil；
//     调用方按「通道没消息」继续走包 Release 通道的检查。
//   - 通道可用但没有比内置新的内核 → info 非 nil（版本号形如 k202611141800）。
func CheckChannelUpdate(ctx context.Context, currentVersion string) (info *RemoteInfo, hasUpdate bool) {
	channel := fetchChannelVersion(ctx)
	if channel == nil {
		return nil, false
	}
	if channel.MinToolVersion != "" &&
		strings.TrimSpace(currentVersion) != "" &&
		CompareSemver(currentVersion, channel.MinToolVersion) < 0 {
		// 兼容护栏：通道内核要求更新的工具版本。不当作「有更新」提示，
		// 否则用户点开部署页只会看到一句「先升级工具」。
		return channelRemoteInfo(channel), false
	}
	if !isChannelNewer(channel, loadBuiltinKernelVersion()) {
		return channelRemoteInfo(channel), false
	}
	return channelRemoteInfo(channel), true
}

// ListPinnedVersions 列出可指定 / 回滚的内核版本（新的在前）。
//
// 两个来源合并：内核 tag（kernel-v<UTC>，按序号降序）与带内核资产的发行版。
// 任一来源查询失败只少一批结果，**不报错**（离线是正常情况）。
// 返回值可直接作为 ParseKernelPin 的入参。
func ListPinnedVersions(ctx context.Context) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, tag := range fetchKernelTags(ctx) {
		pin := ParseKernelPin(tag)
		if pin == nil || seen[pin.Label] {
			continue
		}
		seen[pin.Label] = true
		out = append(out, pin.Label)
	}
	releases, err := update.FetchReleases(ctx)
	if err == nil {
		for _, release := range releases {
			version := strings.TrimPrefix(strings.TrimSpace(release.Tag), "desktop-v")
			version = strings.TrimPrefix(version, "v")
			if version == "" || seen[version] || !hasBothKernelAssets(release.Assets) {
				continue
			}
			if pin := ParseKernelPin(version); pin != nil {
				seen[pin.Label] = true
				out = append(out, pin.Label)
			}
		}
	}
	if len(out) > kernelPinListLimit {
		out = out[:kernelPinListLimit]
	}
	return out
}

// kernelPinListLimit 是列出版本的上限（界面下拉框不需要更多）。
const kernelPinListLimit = 12

// hasBothKernelAssets 判断发行版是否带了完整的内核产物。
func hasBothKernelAssets(assets []update.Asset) bool {
	control, data := false, false
	for _, a := range assets {
		if a.Name == ControlAssetName {
			control = true
		} else if a.Name == DataAssetName {
			data = true
		}
	}
	return control && data
}

// fetchKernelTags 列出内核 tag，新的在前；查询失败返回空切片。
//
// 走 GitHub tags 接口并带镜像回退（与发行版列表同一套镜像前缀）。
func fetchKernelTags(ctx context.Context) []string {
	qctx, cancel := context.WithTimeout(ctx, remoteQueryTimeout)
	defer cancel()
	tagsURL := strings.TrimSuffix(update.APIBase, "/releases") + "/tags?per_page=100"
	sources := []string{tagsURL}
	for _, m := range update.Mirrors {
		sources = append(sources, m.Prefix+tagsURL)
	}
	for _, url := range sources {
		raw, err := fetchURL(qctx, url)
		if err != nil {
			continue
		}
		var items []struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(raw, &items); err != nil {
			continue
		}
		tags := []string{}
		for _, item := range items {
			if strings.HasPrefix(item.Name, kernelTagPrefix) {
				tags = append(tags, item.Name)
			}
		}
		if len(tags) == 0 {
			continue
		}
		sort.Sort(sort.Reverse(sort.StringSlice(tags)))
		return tags
	}
	return nil
}

// apiQueryTimeout 是列版本接口的超时（与发行版列表同量级）。
const apiQueryTimeout = 20 * time.Second

// fetchURL 取一个 JSON 接口的原始响应体。
func fetchURL(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "CFPilot-Desktop")
	req.Header.Set("Accept", "application/vnd.github+json")
	res, err := proxy.Resolve().Client(apiQueryTimeout).Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return io.ReadAll(res.Body)
}

// Target 描述「现在部署会用哪一份内核」。
//
// ## 为什么需要它
//
// 「有没有内核更新」这个问题，早前各处的口径不一致：
//
//   - 托盘的后台检查、面板的「检查状态」都拿**通道序号**去比**本程序内置的锚点**；
//   - 而「更新内核」实际更新的是**线上部署**，内置锚点并不会变。
//
// 于是用户更新完内核、线上已经是通道最新，托盘照样隔一段时间就提示
// 「有内核更新」，再点一次还是同一个提示 —— 提示永远消不掉。
//
// 正确口径只有一个：**线上正在跑的内核 build 与「现在部署会用的那份」是否一致**。
// 一致 = 没有更新；不一致 = 有更新（点一次就能收敛）。
type Target struct {
	// Build 是本次部署会用的内核 build（通道比内置新时用通道的，否则用内置的）
	Build string
	// Version 是给人看的版本号（通道为 k<seq>，否则就是本程序版本）
	Version string
	// Info 是通道信息；通道不可用（离线 / 未发布）时为 nil
	Info *RemoteInfo
	// FromChannel 表示这次用的是内核热更新通道里的内核（比内置新）
	FromChannel bool
	// Blocked 表示通道内核要求更高的工具版本，本次**不能**升级内核
	Blocked bool
}

// ResolveTarget 解析「现在部署会用的内核」，并返回通道信息。
//
// 语义与 LoadPreferred 的选源顺序完全一致（通道 → 包 Release → 内置），
// 只是**不下载**，因此可以在托盘后台检查里几十毫秒跑完。
// currentVersion 是当前工具版本（兼容护栏用；空串 = 跳过护栏）。
func ResolveTarget(ctx context.Context, currentVersion string) Target {
	builtin := loadBuiltinKernelVersion()
	target := Target{Build: builtin.Build, Version: builtin.Build}

	channel := fetchChannelVersion(ctx)
	if channel == nil {
		return target
	}
	target.Info = channelRemoteInfo(channel)

	// 兼容护栏：通道内核要求更新的工具版本 → 本次不升级（也不提示可升级）
	if channel.MinToolVersion != "" &&
		strings.TrimSpace(currentVersion) != "" &&
		CompareSemver(currentVersion, channel.MinToolVersion) < 0 {
		target.Blocked = true
		return target
	}

	// 通道只有比内置**新**时才参与（否则用内置，避免把线上降级）。
	// ⚠️ 版本号也只在此时换成 k<序号>：通道更旧时部署仍用内置，
	// 展示通道序号会让人以为目标内核来自通道。
	if isChannelNewer(channel, builtin) {
		target.Build = channel.Build
		target.Version = target.Info.Version
		target.FromChannel = true
	}
	return target
}

// HasUpdateAgainstDeployed 判断「现在部署用的内核」与线上已部署的 build 是否不同。
//
// `deployedBuild` 为空表示**线上版本未知**。这时返回 `deployedBuild == ""` 的
// 调用方要能区分「未知」与「不同」：本函数只回答「是否不同」。
// 未知时返回 true 是**既有产品语义**（提示用户去部署页确认一次）。
//
// ⚠️ 但「未知」不能被反复触发成无限提示：调用方必须保证「去部署页确认」
// 这个动作能改变结论。线上 build 读不到时部署会重写清单与快照，下一次检查
// 就会拿到确定的 build。真正需要避免的是把**探测偶发失败**也当成未知 ——
// 那由调用方用清单里的 build 兜底（见 handleDeployCheck）。
func (t Target) HasUpdateAgainstDeployed(deployedBuild string) bool {
	deployedBuild = strings.TrimSpace(deployedBuild)
	if t.Blocked {
		return false
	}
	want := strings.TrimSpace(t.Build)
	if want == "" {
		// 目标内核都读不到：不凭「不知道」催用户更新
		return false
	}
	if deployedBuild == "" {
		return true
	}
	return !strings.EqualFold(want, deployedBuild)
}
