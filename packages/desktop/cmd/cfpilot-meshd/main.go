//go:build mesh

// cfpilot-meshd 是 +mesh 版的提权守护进程（Windows 服务 / Linux systemd service）。
//
// 它解决「浏览器面板 / 托盘是普通权限，建 TUN 需要管理员/root」的矛盾：
//   - 安装时把它注册为系统服务（LocalSystem / root），以提权身份常驻；
//   - 它监听本地 127.0.0.1:19727，提供 start/stop/status/peers API；
//   - 面板（普通进程）和托盘通过本地 HTTP 调用它，用户全程不碰命令行 / JSON 文件。
//
// 启动配置由面板通过本地 API 传入，保存网络档案时由守护进程写入档案库。
package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/xmwengxing/cfpilot/packages/desktop/internal/config"
	"github.com/xmwengxing/cfpilot/packages/desktop/internal/mesh"
)

const listenAddr = "127.0.0.1:19727"

var version = "dev"

func main() {
	install := flag.Bool("install", false, "注册为系统服务（Windows）")
	uninstall := flag.Bool("uninstall", false, "卸载系统服务（Windows）")
	// --version 用于排查「服务跑的是旧二进制」：面板/用户可直接请求
	// http://127.0.0.1:19727/api/mesh/version 对照本程序版本。
	showVersion := flag.Bool("version", false, "打印版本后退出")
	// --console：Windows 上以前台进程运行（不开服务），用于真机调试看日志。
	// 正常安装仍走服务模式（LocalSystem，才能建 TUN）。
	console := flag.Bool("console", false, "内部参数：前台运行（调试用，Windows 不注册服务）")
	// Windows SCM 启动服务时传入（见 service_windows.go 的 CreateService），
	// 这里接收但不做额外动作——服务生命周期由 Execute 管理。
	_ = flag.Bool("mesh-daemon", false, "内部参数：以服务模式运行")
	flag.Parse()

	if *showVersion {
		fmt.Println(version)
		return
	}

	if *install {
		installService()
		return
	}
	if *uninstall {
		uninstallService()
		return
	}

	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("[meshd] 启动（版本 %s，%s/%s）", version, runtime.GOOS, runtime.GOARCH)

	// 命名网络档案由本服务独占读写（面板通过本地 API 访问），权限 0600。
	// Windows 服务账号的 HOME 是 systemprofile，与用户目录不同；安装包把 meshd
	// 放在用户可写的 %LOCALAPPDATA%\CFPilot-Mesh，所以优先用 exe 所在目录，
	// 这样服务重启后仍能找到同一份档案。Linux deb 安装到 /usr/bin，用 config.Dir()。
	var profiles *mesh.ProfileStore
	dataDir, dirErr := profileDataDir()
	if dirErr != nil {
		log.Printf("[meshd] 警告：无法定位数据目录，网络档案与自动恢复不可用: %v", dirErr)
	} else if store, err := mesh.NewProfileStore(dataDir); err != nil {
		log.Printf("[meshd] 警告：加载网络档案失败: %v", err)
	} else {
		profiles = store
	}

	// Windows 下作为服务运行（SCM 管理生命周期）；Linux 下直接跑（systemd 管理）。
	if runtime.GOOS == "windows" && !*console {
		runAsService(func() { serve(profiles) })
		return
	}
	serve(profiles)
}

func serve(profiles *mesh.ProfileStore) {
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		log.Fatalf("[meshd] 监听失败: %v", err)
	}
	var invites *mesh.InviteStore
	if dataDir, err := profileDataDir(); err != nil {
		log.Printf("[meshd] 警告：邀请会话不可用: %v", err)
	} else if store, err := mesh.NewInviteStore(dataDir); err != nil {
		log.Printf("[meshd] 警告：加载邀请会话失败: %v", err)
	} else {
		invites = store
	}
	control := &meshControl{newLifecycle: mesh.NewLifecycleWithConfig, invites: invites}
	control.restore(profiles)
	log.Printf("[meshd] 本地 API 就绪: http://%s", listenAddr)
	if err := http.Serve(ln, control.handler(profiles)); err != nil {
		log.Fatalf("[meshd] 服务退出: %v", err)
	}
}

func (control *meshControl) handler(profiles *mesh.ProfileStore) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(mesh.APIMeshStatus, func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, control.status())
	})
	// 版本自报：面板可据此发现「装的是新包，服务跑的是旧二进制」。
	mux.HandleFunc("/api/mesh/version", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"version": version})
	})
	// 指标（W3）：Prometheus 文本格式。与 /status 同源（都从 control.status() 渲染），
	// 不另立计数器，避免面板与监控两份数据漂移。
	mux.HandleFunc(mesh.APIMeshMetrics, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write([]byte(mesh.MetricsText(control.status())))
	})
	// 命名网络档案：面板负责编辑与选择，meshd 负责持久化和服务重启后的自动恢复。
	mux.HandleFunc("/api/mesh/profiles", func(w http.ResponseWriter, r *http.Request) {
		if profiles == nil {
			writeErr(w, "网络档案不可用：无法访问数据目录")
			return
		}
		if r.Method == http.MethodGet {
			writeJSON(w, http.StatusOK, profiles.State())
			return
		}
		if r.Method != http.MethodPost {
			writeErr(w, "仅支持 GET/POST")
			return
		}
		var req struct {
			Action string       `json:"action"`
			Name   string       `json:"name"`
			Config *mesh.Config `json:"config"`
		}
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
			writeErr(w, "参数非法: "+err.Error())
			return
		}
		switch req.Action {
		case "save":
			if req.Config == nil {
				writeErr(w, "缺少 config")
				return
			}
			if err := profiles.Save(req.Name, *req.Config); err != nil {
				writeErr(w, err.Error())
				return
			}
		case "select":
			if err := profiles.Select(req.Name); err != nil {
				writeErr(w, err.Error())
				return
			}
		case "delete":
			network := ""
			for _, saved := range profiles.State().Profiles {
				if saved.Name == req.Name {
					network = saved.Config.NetworkName
					break
				}
			}
			if err := profiles.Delete(req.Name); err != nil {
				writeErr(w, err.Error())
				return
			}
			// 删除网络时一并清掉该网络的邀请会话与断开名单，避免同名重建后
			// 又看到旧邀请或继承旧阻断。
			if control.invites != nil && network != "" {
				if err := control.invites.DeleteNetwork(network); err != nil {
					log.Printf("[meshd] 清理网络邀请记录失败: %v", err)
				}
			}
		default:
			writeErr(w, "未知 action: "+req.Action)
			return
		}
		writeJSON(w, http.StatusOK, profiles.State())
	})
	mux.HandleFunc(mesh.APIMeshStart, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, "仅支持 POST")
			return
		}
		var cfg mesh.Config
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&cfg); err != nil {
			writeErr(w, "配置非法: "+err.Error())
			return
		}
		previous, ok := control.begin(transitionStarting)
		if !ok {
			writeMeshConflict(w)
			return
		}
		started, err := control.start(cfg, previous)
		if err != nil {
			writeErr(w, "启动失败: "+err.Error())
			return
		}
		log.Printf("[meshd] 组网已启动 node=%s vip=%s", started.NodeID, started.VirtualIP)
		writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "已启动"})
	})
	mux.HandleFunc(mesh.APIMeshPeers, func(w http.ResponseWriter, r *http.Request) {
		peers := control.status().Peers
		if peers == nil {
			peers = []mesh.Peer{}
		}
		writeJSON(w, http.StatusOK, peers)
	})
	mux.HandleFunc("/api/mesh/invites", control.handleInvites)
	mux.HandleFunc("/api/mesh/invites/", control.handleInviteByID)
	mux.HandleFunc("/api/mesh/peers/", control.handlePeerAction)
	mux.HandleFunc(mesh.APIMeshStop, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, "仅支持 POST")
			return
		}
		previous, ok := control.begin(transitionStopping)
		if !ok {
			writeMeshConflict(w)
			return
		}
		if err := control.stop(previous); err != nil {
			writeErr(w, err.Error())
			return
		}
		if previous == nil {
			writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "未运行"})
			return
		}
		log.Printf("[meshd] 组网已停止")
		writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "已停止"})
	})
	return mux
}

type inviteCreateRequest struct {
	Payload mesh.InvitePayload `json:"payload"`
	// 指针用于区分「字段没传」与「显式传 0」：前者用默认 2 小时，后者是永久链接。
	TTLSeconds *int64 `json:"ttlSeconds"`
}

type inviteCreateResponse struct {
	OK      bool               `json:"ok"`
	URI     string             `json:"uri"`
	Session mesh.InviteSession `json:"session"`
	Warning string             `json:"warning,omitempty"`
}

func (control *meshControl) handleInvites(w http.ResponseWriter, r *http.Request) {
	if control.invites == nil {
		writeErr(w, "邀请会话不可用：无法访问数据目录")
		return
	}
	status := control.status()
	if r.Method == http.MethodGet {
		sessions := []mesh.InviteSession{}
		if status.Running && status.Network != "" {
			sessions = control.invites.Attribute(status.Network, status.Peers)
		}
		writeJSON(w, http.StatusOK, sessions)
		return
	}
	if r.Method != http.MethodPost {
		writeErr(w, "仅支持 GET/POST")
		return
	}
	if !status.Running || status.Network == "" {
		writeErr(w, "组网未运行，无法生成邀请")
		return
	}
	var req inviteCreateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req); err != nil {
		writeErr(w, "参数非法: "+err.Error())
		return
	}
	payload := req.Payload
	// 运行中的节点状态是权威值：不让请求把邀请伪造成别的节点/网络。
	// PSK 不在 Status 里，必须从当前运行参数取，避免表单草稿或旧档案生成
	// 一条 PSK 不匹配的邀请（对方会一直握手失败）。
	cfg, ok := control.runningConfig()
	if !ok {
		writeErr(w, "组网未运行，无法生成邀请")
		return
	}
	payload.Network = status.Network
	if payload.Network == "" {
		payload.Network = cfg.NetworkName
	}
	payload.PSK = cfg.PSK
	// 中继与监测同样以「正在运行的配置」为准：界面草稿、旧档案或漏传字段
	// 都不能让邀请链接里的中继和本机实际使用的不一致，否则对方加入后无法互通。
	payload.RelayDomain = cfg.RelayDomain
	payload.RelayRoom = cfg.RelayRoom
	payload.RelayConnectIP = cfg.RelayConnectIP
	payload.RelayServers = make([]mesh.InviteRelayServer, 0, len(cfg.RelayServers))
	for _, relay := range cfg.RelayServers {
		if strings.TrimSpace(relay.NodeID) == "" || strings.TrimSpace(relay.Addr) == "" {
			continue
		}
		payload.RelayServers = append(payload.RelayServers, mesh.InviteRelayServer{
			NodeID: relay.NodeID,
			Addr:   relay.Addr,
			Token:  relay.Token,
			Blind:  relay.Blind,
		})
	}
	payload.MonitorEndpoint = cfg.MonitoringEndpoint
	payload.MonitorToken = cfg.MonitoringToken
	payload.MonitorIntervalMS = cfg.MonitoringIntervalMS
	payload.MonitorAlias = cfg.MonitoringAlias
	if strings.TrimSpace(cfg.MonitoringAlias) != "" {
		payload.Alias = cfg.MonitoringAlias
	}
	if status.NodeID != "" {
		payload.NodeID = status.NodeID
	}
	if status.VirtualIP != "" {
		payload.VirtualIP = status.VirtualIP
	}
	if status.Listen != "" {
		payload.Addr = status.Listen
	}
	// 建议地址由 meshd 统一分配：界面传来的 .2 只是默认值，连续生成多条邀请
	// 时不能都指向同一个 IP。已在线设备和未使用邀请的预留地址都要避开。
	usedIPs := []string{status.VirtualIP}
	for _, peer := range status.Peers {
		usedIPs = append(usedIPs, peer.VirtualIP)
	}
	usedIPs = append(usedIPs, control.invites.ReservedIPs(status.Network)...)
	nextIP, ok := mesh.NextPeerIP(status.VirtualIP, usedIPs)
	if !ok {
		writeErr(w, "当前 /24 网段已没有可用虚拟 IP")
		return
	}
	payload.Suggested = nextIP
	peers := make([]mesh.NodeID, 0, len(status.Peers))
	for _, p := range status.Peers {
		if id, err := mesh.ParseNodeIDHex(p.NodeID); err == nil {
			peers = append(peers, id)
		}
	}
	ttl := int64(mesh.InviteDefaultTTL)
	if req.TTLSeconds != nil {
		ttl = *req.TTLSeconds
	}
	session, uri, err := control.invites.Create(payload, ttl, peers)
	if err != nil {
		writeErr(w, "生成邀请失败: "+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, inviteCreateResponse{OK: true, URI: uri, Session: session})
}

func (control *meshControl) handleInviteByID(w http.ResponseWriter, r *http.Request) {
	if control.invites == nil {
		writeErr(w, "邀请会话不可用：无法访问数据目录")
		return
	}
	if r.Method != http.MethodDelete {
		writeErr(w, "仅支持 DELETE")
		return
	}
	id := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/mesh/invites/"), "/")
	if id == "" || strings.Contains(id, "/") {
		writeErr(w, "邀请会话 ID 非法")
		return
	}
	if err := control.invites.Revoke(id); err != nil {
		writeErr(w, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "邀请记录已移除"})
}

func (control *meshControl) handlePeerAction(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, "仅支持 POST")
		return
	}
	rest := strings.Trim(strings.TrimPrefix(r.URL.Path, "/api/mesh/peers/"), "/")
	parts := strings.Split(rest, "/")
	if len(parts) != 2 {
		writeErr(w, "设备操作路径非法")
		return
	}
	id, err := mesh.ParseNodeIDHex(parts[0])
	if err != nil {
		writeErr(w, "设备 ID 非法: "+err.Error())
		return
	}
	status := control.status()
	if !status.Running {
		writeErr(w, "组网未运行")
		return
	}
	nodeID := id.Hex()
	known := false
	for _, p := range status.Peers {
		if p.NodeID == nodeID {
			known = true
			break
		}
	}
	blocked := false
	if control.invites != nil {
		for _, blockedID := range control.invites.BlockedIDs(status.Network) {
			if blockedID == id {
				blocked = true
				break
			}
		}
	}
	switch parts[1] {
	case "disconnect":
		if !known {
			writeErr(w, "设备不在当前网络的在线列表中")
			return
		}
		if err := control.disconnectPeer(id); err != nil {
			writeErr(w, err.Error())
			return
		}
		if control.invites != nil {
			if err := control.invites.SetBlocked(nodeID, status.Network, true); err != nil {
				_ = control.reconnectPeer(id)
				writeErr(w, "设备已在本机断开，但断开名单保存失败: "+err.Error())
				return
			}
		}
		writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "已断开该设备（仅本机）"})
	case "unblock":
		if !blocked {
			writeErr(w, "该设备不在断开名单中")
			return
		}
		if err := control.reconnectPeer(id); err != nil {
			writeErr(w, err.Error())
			return
		}
		if control.invites != nil {
			if err := control.invites.SetBlocked(nodeID, status.Network, false); err != nil {
				writeErr(w, "设备已恢复，但断开名单保存失败: "+err.Error())
				return
			}
		}
		writeJSON(w, http.StatusOK, mesh.ActionResult{OK: true, Message: "已恢复该设备"})
	default:
		writeErr(w, "未知设备操作: "+parts[1])
	}
}

func profileDataDir() (string, error) {
	if runtime.GOOS == "windows" {
		exe, err := os.Executable()
		if err == nil {
			return filepath.Dir(exe), nil
		}
	}
	return config.Dir()
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
func writeErr(w http.ResponseWriter, msg string) {
	writeJSON(w, http.StatusBadRequest, mesh.ActionResult{OK: false, Error: msg})
}

func writeMeshConflict(w http.ResponseWriter) {
	writeJSON(w, http.StatusConflict, mesh.ActionResult{Error: "正在启动或停止组网，请等待当前操作完成"})
}
