package server

import (
	"net/http"
	"testing"
	"time"
)

// 挂机超过会话有效期后，浏览器仍持有长期 BootCookie（首页下发），
// /__session 必须能重新换取会话；适配层据此在 401 后自动恢复。
func TestSessionCanBeRebuiltFromLongLivedBootCookie(t *testing.T) {
	srv, base := newTestServer(t)
	client := &http.Client{}
	res, err := client.Get(base + "/")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	var bootCookie *http.Cookie
	for _, c := range res.Cookies() {
		if c.Name == BootCookie {
			bootCookie = c
		}
	}
	if bootCookie == nil {
		t.Fatal("首页应下发引导 Cookie")
	}
	if bootCookie.MaxAge < int(sessionTTL.Seconds()) {
		t.Fatalf("引导 Cookie 有效期应覆盖会话周期：%d", bootCookie.MaxAge)
	}

	// 首次换取会话后人为令其过期（模拟挂机 12h+）。
	loginReq, _ := http.NewRequest(http.MethodGet, base+"/__session", nil)
	loginReq.AddCookie(bootCookie)
	loginRes, err := client.Do(loginReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = loginRes.Body.Close()
	var sessionCookie *http.Cookie
	for _, c := range loginRes.Cookies() {
		if c.Name == SessionCookie {
			sessionCookie = c
		}
	}
	if sessionCookie == nil {
		t.Fatal("应返回会话 Cookie")
	}
	if sessionCookie.MaxAge < int(sessionTTL.Seconds()) {
		t.Fatalf("会话 Cookie 有效期过短：%d", sessionCookie.MaxAge)
	}
	srv.mu.Lock()
	srv.sessions[sessionCookie.Value] = time.Now().Add(-time.Second)
	srv.mu.Unlock()

	// 旧会话 401。
	req, _ := http.NewRequest(http.MethodGet, base+"/api/service/status", nil)
	req.AddCookie(sessionCookie)
	stale, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = stale.Body.Close()
	if stale.StatusCode != http.StatusUnauthorized {
		t.Fatalf("过期会话应 401，实际 %d", stale.StatusCode)
	}

	// 用首页下发的 BootCookie 重新换取新会话，之后 API 应恢复。
	renewReq, _ := http.NewRequest(http.MethodGet, base+"/__session", nil)
	renewReq.AddCookie(&http.Cookie{Name: BootCookie, Value: bootCookie.Value})
	renewRes, err := client.Do(renewReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = renewRes.Body.Close()
	if renewRes.StatusCode != http.StatusOK {
		t.Fatalf("BootCookie 续期应 200，实际 %d", renewRes.StatusCode)
	}
	var renewed *http.Cookie
	for _, c := range renewRes.Cookies() {
		if c.Name == SessionCookie {
			renewed = c
		}
	}
	if renewed == nil || renewed.Value == sessionCookie.Value {
		t.Fatal("续期应签发新的独立会话 Cookie")
	}
	if code := doGet(t, base+"/api/service/status", map[string]string{"Cookie": renewed.String()}); code != http.StatusOK {
		t.Fatalf("续期后 API 应恢复 200，实际 %d", code)
	}
}

// 活跃界面每次通过鉴权都会消耗会话活动；剩余不足一半时应滑动续满，
// 避免 2 秒轮询的页面在 12h 后被统一 401。
func TestActiveSessionRenewsSlidingExpiry(t *testing.T) {
	srv, base := newTestServer(t)
	token := "sliding-session-token"
	soon := time.Now().Add(time.Hour)
	srv.mu.Lock()
	srv.sessions[token] = soon
	srv.mu.Unlock()
	if code := doGet(t, base+"/api/service/status", map[string]string{"Cookie": SessionCookie + "=" + token}); code != http.StatusOK {
		t.Fatalf("活跃会话应可用，实际 %d", code)
	}
	srv.mu.RLock()
	got := srv.sessions[token]
	srv.mu.RUnlock()
	if !got.After(soon.Add(6 * time.Hour)) {
		t.Fatalf("会话应被滑动续期，到期时间仍为 %v", got.Sub(soon))
	}
}
