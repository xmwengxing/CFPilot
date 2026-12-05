package server

// 「修改已部署面板密码」接口的回归测试。
//
// 这个接口最容易退化成「只改本机记录」：界面提示已更新，云端环境变量却
// 没变。这里锁住三条边界：
//   1. 没有部署清单的 KV 必须拒绝，绝不能顺手新建资源；
//   2. 已有部署在跑时必须 409，避免两个部署同时改同一个项目；
//   3. 组装出的部署参数必须沿用凭据与功能开关，并强制关闭「同版本跳过」。

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/deploy"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/kernel"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/store"
)

// 没有清单的 KV 不能改密码：改密码不能让账号里多出一个实例。
func TestPanelPasswordRequiresExistingInstance(t *testing.T) {
	f := newFakeCF()
	f.kv["kv-empty"] = map[string]string{}
	cfSrv := httptest.NewServer(f.handler(t))
	t.Cleanup(cfSrv.Close)

	s, base := newTestServer(t)
	s.SetCFAPIBase(cfSrv.URL)
	st := newEmptyStore(t)
	if _, err := st.Create("a", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveActive(store.Patch{
		CfToken:       ptr("fake-token"),
		AccountID:     ptr("acc123"),
		KVNamespaceID: ptr("kv-empty"),
	}); err != nil {
		t.Fatal(err)
	}
	s.SetStore(st)
	cookie := loginCookie(t, s, base)

	code, body := postJSON(t, base+"/api/panel/password", cookie, map[string]any{
		"panelPassword": "NEW-PW",
		"kvNamespaceId": "kv-empty",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("没有清单应 400，实际 %d (%v)", code, body)
	}
	if msg, _ := body["error"].(string); !strings.Contains(msg, "没有 CFPilot") {
		t.Errorf("错误信息应说明缺少部署记录，实际 %q", msg)
	}
	if len(f.createdKvTitles) != 0 {
		t.Errorf("改密码绝不能新建 KV，实际新建了 %v", f.createdKvTitles)
	}
}

func TestPanelPasswordRejectsEmptyPassword(t *testing.T) {
	s, base := newTestServer(t)
	st := newEmptyStore(t)
	if _, err := st.Create("a", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveActive(store.Patch{
		CfToken:       ptr("fake-token"),
		AccountID:     ptr("acc123"),
		KVNamespaceID: ptr("kv1"),
	}); err != nil {
		t.Fatal(err)
	}
	s.SetStore(st)
	cookie := loginCookie(t, s, base)

	code, body := postJSON(t, base+"/api/panel/password", cookie, map[string]any{
		"panelPassword": "   ",
	})
	if code != http.StatusBadRequest {
		t.Fatalf("空密码应 400，实际 %d (%v)", code, body)
	}
	if msg, _ := body["error"].(string); !strings.Contains(msg, "密码") {
		t.Errorf("错误信息应提到密码，实际 %q", msg)
	}
}

func TestPanelPasswordConflictsWhileDeploying(t *testing.T) {
	s, base := newTestServer(t)
	st := newEmptyStore(t)
	if _, err := st.Create("a", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveActive(store.Patch{
		CfToken:       ptr("fake-token"),
		AccountID:     ptr("acc123"),
		KVNamespaceID: ptr("kv1"),
	}); err != nil {
		t.Fatal(err)
	}
	s.SetStore(st)
	cookie := loginCookie(t, s, base)

	s.deploy.mu.Lock()
	s.deploy.running = true
	s.deploy.mu.Unlock()
	defer func() {
		s.deploy.mu.Lock()
		s.deploy.running = false
		s.deploy.mu.Unlock()
	}()

	code, body := postJSON(t, base+"/api/panel/password", cookie, map[string]any{
		"panelPassword": "NEW-PW",
	})
	if code != http.StatusConflict {
		t.Fatalf("部署进行中应 409，实际 %d (%v)", code, body)
	}
}

// 部署参数必须保留凭据与功能开关，并强制关闭同版本跳过。
func TestPanelPasswordDeployOptions(t *testing.T) {
	s, _ := newTestServer(t)
	profile := &store.Profile{CfToken: "tok", AccountID: "acc"}
	a := &kernel.Artifacts{Control: []byte("c"), Data: []byte("d"), Build: "build-1", Version: "1.0.0"}

	pages := &deploy.Manifest{
		ControlProject: "ctl",
		DataProject:    "data",
	}
	opt := s.panelPasswordDeployOptions(profile, "kv1", pages, "NEW-PW", false, true, a)
	if opt.Mode != "update" {
		t.Errorf("Mode 应为 update，实际 %q", opt.Mode)
	}
	if opt.SkipSameVersion {
		t.Error("改密码必须关闭同版本跳过，否则版本没变时不会写环境变量")
	}
	if !opt.KeepCredentials {
		t.Error("改密码必须沿用 UUID / WS 路径 / 面板路径")
	}
	if opt.PanelPassword != "NEW-PW" {
		t.Errorf("面板密码应为新值，实际 %q", opt.PanelPassword)
	}
	if opt.EnableTrojan || !opt.EnableXHTTP {
		t.Errorf("功能开关应沿用 CONFIG（false/true），实际 trojan=%v xhttp=%v", opt.EnableTrojan, opt.EnableXHTTP)
	}
	if opt.DataPlaneMode != "pages" || opt.DataHost != "" {
		t.Errorf("Pages 形态不应带数据面域名，实际 %q / %q", opt.DataPlaneMode, opt.DataHost)
	}
	if opt.ControlProject != "ctl" || opt.DataProject != "data" {
		t.Errorf("项目名应取自清单，实际 %q / %q", opt.ControlProject, opt.DataProject)
	}

	workers := &deploy.Manifest{
		ControlProject:   "ctl",
		DataProject:      "data",
		DataPlaneMode:    "workers",
		DataCustomDomain: "node.example.com",
	}
	wopt := s.panelPasswordDeployOptions(profile, "kv1", workers, "NEW-PW", true, true, a)
	if wopt.DataPlaneMode != "workers" || wopt.DataHost != "node.example.com" {
		t.Errorf("Workers 形态必须从清单取域名，实际 %q / %q", wopt.DataPlaneMode, wopt.DataHost)
	}
}
