package server

// 家宽出口优选的桌面端点（与 CLI `scan residential` 同口径）。
//
//	POST /api/residential/probe         候选体检（同步返回，单批上限 50 条）
//	POST /api/residential/push-results  入选行写入面板链式代理（proxyIp，上限 20）
//
// 体检在本地做：经候选代理拿到出口 IP，再按 ASN 类型判定住宅与否。
// 候选必须由用户自备，本端点不内置任何 IP 源。

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/scan"
)

const residentialProbeMaxLines = 50

// handleResidentialProbe 同步体检一批候选代理端点。
//
// 同步是刻意的：单批 50 条、并发 4、单条约 10 秒，最坏约两分钟量级，
// 且结果要立刻展示给用户勾选回填。超过 50 条请分批。
func (s *Server) handleResidentialProbe(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "仅支持 POST"})
		return
	}
	var req struct {
		Lines     []string `json:"lines"`
		AllowAny  bool     `json:"allowAny"`
		TimeoutMs int      `json:"timeoutMs"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "请求体不是合法 JSON"})
		return
	}
	if len(req.Lines) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "没有候选（每行一条 SOCKS5/HTTP 代理端点）"})
		return
	}
	if len(req.Lines) > residentialProbeMaxLines {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "error": "单批最多 50 条，请分批体检",
		})
		return
	}

	entries := make([]scan.ResidentialEntry, 0, len(req.Lines))
	skipped := 0
	for _, line := range req.Lines {
		if e, ok := scan.ParseResidentialEntry(line); ok {
			entries = append(entries, e)
		} else if strings.TrimSpace(line) != "" {
			skipped++
		}
	}
	if len(entries) == 0 {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": "没有可识别的代理端点（需要 host:port 或 socks5:// / http:// 前缀）"})
		return
	}

	timeoutMs := req.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = 10000
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Duration(timeoutMs)*time.Millisecond*time.Duration(len(entries))+30*time.Second)
	defer cancel()

	outcomes := scan.ProbeResidential(ctx, entries, req.AllowAny, timeoutMs)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"entries": outcomes,
		"skipped": skipped,
	})
}
