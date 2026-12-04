package deploy

// Workers 数据面的域名绑定与确认（真机事故 2026-11-02 的回归测试）。
//
// ## 事故经过
//
// 账号 86577212@qq.com 用 Workers 形态部署。更新部署时，
// 桌面版把**上一个账号**残留的「数据面域名」写进了控制面 DATA_HOST
// → 订阅节点的 sni/host 指向别的域名 → 节点全部 -1。
//
// 同时确认：数据面绑了自定义域名后，workers.dev 的生产与预览链接必须都关掉。
//
// 现在工具会**真实绑定**（不再让用户去控制台手动加），因此测试同时覆盖：
//   - 绑定成功后关 workers.dev；
//   - 绑定冲突（另一个 Worker 已占用）拒绝；
//   - phase=domain-pending 重跑不重复上传脚本；
//   - 域名未确认时保持 workers.dev 打开，返回 pending 而不是假装成功。

import (
	"context"
	"strings"
	"testing"
	"time"
)

// withReadyDomain 把公网 DNS / 版本端点替换成「已生效」。
func withReadyDomain(t *testing.T) {
	t.Helper()
	oldDNS, oldProbe := resolveDNSHook, probeVersionHook
	resolveDNSHook = func(context.Context, string, time.Duration) (DNSAnswer, error) {
		return DNSAnswer{A: []string{"104.16.1.1"}}, nil
	}
	probeVersionHook = func(context.Context, string, string, time.Duration) VersionProbe {
		return VersionProbe{OK: true, Build: "test-build", Detail: "HTTP 200，build=test-build"}
	}
	t.Cleanup(func() {
		resolveDNSHook = oldDNS
		probeVersionHook = oldProbe
	})
}

// withUnreachableDomain 模拟「后台绑定 + DNS 正常，但本机直连版本端点被阻断」。
func withUnreachableDomain(t *testing.T) {
	t.Helper()
	oldDNS, oldProbe := resolveDNSHook, probeVersionHook
	resolveDNSHook = func(context.Context, string, time.Duration) (DNSAnswer, error) {
		return DNSAnswer{A: []string{"104.16.1.1"}}, nil
	}
	probeVersionHook = func(context.Context, string, string, time.Duration) VersionProbe {
		return VersionProbe{
			Unreachable: true,
			Detail:      "请求失败：read tcp 192.168.5.2:14859->104.21.51.224:443: wsarecv: An existing connection was forcibly closed by the remote host.",
		}
	}
	t.Cleanup(func() {
		resolveDNSHook = oldDNS
		probeVersionHook = oldProbe
	})
}

func withPendingDomain(t *testing.T) {
	t.Helper()
	oldProbe := probeVersionHook
	oldSchedule := DomainsPollSchedule
	DomainsPollSchedule = []time.Duration{0}
	probeVersionHook = func(context.Context, string, string, time.Duration) VersionProbe {
		return VersionProbe{Detail: "HTTP 522（域名可能尚未生效）"}
	}
	t.Cleanup(func() {
		probeVersionHook = oldProbe
		DomainsPollSchedule = oldSchedule
	})
}

// newWorkersDeployer 造一个跑 Workers 数据面部署的部署器。
func newWorkersDeployer(t *testing.T, f *fakeCF, dataHost string) *Deployer {
	t.Helper()
	d, _ := newTestDeployer(t, f, func(o *Options) {
		o.ControlProject = "cpmanager"
		o.DataProject = "aytwi20y"
		o.DataHost = dataHost
		o.DataPlaneMode = "workers"
		o.LocalBuild = "test-build"
	})
	return d
}

// Workers 模式没有域名 → 在建任何资源之前就拒绝。
func TestWorkersDataPlaneRequiresCustomDomain(t *testing.T) {
	f := newFakeCF()
	d := newWorkersDeployer(t, f, "")
	_, _, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err == nil || !strings.Contains(err.Error(), "必须填写") {
		t.Fatalf("应要求填写自定义域名，实际：%v", err)
	}
	if f.workerUploads != 0 {
		t.Errorf("校验失败时不应上传脚本，实际上传 %d 次", f.workerUploads)
	}
}

// 用户填了自定义域名 → 真实绑定 → 确认可用后关掉 workers.dev。
func TestWorkersDataPlaneBindsAndClosesWorkersDev(t *testing.T) {
	withReadyDomain(t)
	f := newFakeCF()
	d := newWorkersDeployer(t, f, "data.example.com")
	host, readiness, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err != nil {
		t.Fatal(err)
	}
	if host != "data.example.com" {
		t.Errorf("节点域名应为用户填的值，实际 %q", host)
	}
	if readiness == nil || !readiness.OK {
		t.Fatalf("域名应确认成功，实际：%+v", readiness)
	}
	if len(f.workerDomains) != 1 || f.workerDomains[0].hostname != "data.example.com" {
		t.Errorf("应真实绑定自定义域名，实际：%+v", f.workerDomains)
	}
	sw := f.subdomainSwitches["aytwi20y"]
	if sw == nil || sw["enabled"] || sw["previews_enabled"] {
		t.Errorf("绑了自定义域名后应关掉 workers.dev 链接，实际：%v", sw)
	}
}

// 更新时已有绑定不在当前账号的 Zone 列表里，也应直接复用。
func TestWorkersDataPlaneReusesExistingDomainOutsideZone(t *testing.T) {
	withReadyDomain(t)
	f := newFakeCF()
	f.workerDomains = append(f.workerDomains, struct {
		service  string
		hostname string
	}{"aytwi20y", "data.insidew.ccwu.cc"})
	d := newWorkersDeployer(t, f, "data.insidew.ccwu.cc")

	host, readiness, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err != nil {
		t.Fatal(err)
	}
	if host != "data.insidew.ccwu.cc" || readiness == nil || !readiness.OK {
		t.Fatalf("应复用已有绑定并确认成功，host=%q readiness=%+v", host, readiness)
	}
	for _, op := range f.workerDomainOps {
		if strings.HasPrefix(op, "attach:") {
			t.Errorf("复用已有绑定不应重新绑定，实际操作：%v", f.workerDomainOps)
			break
		}
	}
}

// 本机直连版本端点失败但绑定与 DNS 已确认 → 不能阻断部署。
func TestWorkersDataPlaneDefersLocallyUnreachableVersionProbe(t *testing.T) {
	withUnreachableDomain(t)
	f := newFakeCF()
	d := newWorkersDeployer(t, f, "data.example.com")
	host, readiness, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err != nil {
		t.Fatal(err)
	}
	if host != "data.example.com" || readiness == nil || !readiness.OK {
		t.Fatalf("绑定与 DNS 已确认时应放行，host=%q readiness=%+v", host, readiness)
	}
	if !readiness.Version.Unreachable {
		t.Errorf("应保留本机不可达的证据，实际：%+v", readiness.Version)
	}
}

// 域名与数据面已绑定的对不上 → 必须拒绝（真机事故的根因）。
func TestWorkersDataPlaneRejectsMismatchedHost(t *testing.T) {
	f := newFakeCF()
	f.workerDomains = append(f.workerDomains, struct {
		service  string
		hostname string
	}{"aytwi20y", "data.shijingtian.dpdns.org"})
	d := newWorkersDeployer(t, f, "cp.dongyao.dpdns.org")
	_, _, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err == nil {
		t.Fatal("域名与已绑定的域名不一致时必须报错")
	}
	if !strings.Contains(err.Error(), "data.shijingtian.dpdns.org") {
		t.Errorf("错误信息应说明实际绑定的域名，实际：%v", err)
	}
}

// phase=domain-pending 重跑：复用脚本与绑定，只做只读确认。
func TestWorkersDataPlaneResumeSkipsUpload(t *testing.T) {
	withReadyDomain(t)
	f := newFakeCF()
	f.workerDomains = append(f.workerDomains, struct {
		service  string
		hostname string
	}{"aytwi20y", "data.example.com"})
	d := newWorkersDeployer(t, f, "data.example.com")
	host, readiness, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, true)
	if err != nil {
		t.Fatal(err)
	}
	if host != "data.example.com" || readiness == nil || !readiness.OK {
		t.Fatalf("应确认成功，实际 host=%q readiness=%+v", host, readiness)
	}
	if f.workerUploads != 0 {
		t.Errorf("resume 不应重复上传脚本，实际 %d 次", f.workerUploads)
	}
	if len(f.workerDomainOps) != 0 {
		t.Errorf("resume 不应重复绑定，实际：%v", f.workerDomainOps)
	}
}

// 域名未确认 → 返回 pending，且**不关** workers.dev（否则连入口都没有）。
func TestWorkersDataPlanePendingKeepsWorkersDev(t *testing.T) {
	withPendingDomain(t)
	f := newFakeCF()
	d := newWorkersDeployer(t, f, "data.example.com")
	host, readiness, err := d.deployWorkersDataPlane(context.Background(), "aytwi20y", effective{}, false)
	if err != nil {
		t.Fatal(err)
	}
	if host != "data.example.com" {
		t.Errorf("pending 也应返回已绑定的域名，实际 %q", host)
	}
	if readiness == nil || readiness.OK {
		t.Fatalf("域名未就绪时应返回 OK=false，实际：%+v", readiness)
	}
	if sw, ok := f.subdomainSwitches["aytwi20y"]; ok && !sw["enabled"] {
		t.Errorf("域名未确认时不应关闭 workers.dev，实际：%v", sw)
	}
}
