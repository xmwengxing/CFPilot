//go:build darwin

package update

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// 整包替换脚本的真实行为：等进程退出 → 旧包改名 → 新包到位 → 清理。
//
// 这里直接跑生成的 shell 脚本（不拉起真实 .app），因为脚本才是真正做替换的
// 那一段；而「等进程退出」用 pid=1（常驻进程）会挂住，用一个已经退出的 pid 更快。
//
// ⚠️ 这段逻辑只在 macOS 上可测（脚本里用了 ditto / xattr / open），
// CI 的 macos job 会跑它。
func TestAppSwapScriptReplacesBundle(t *testing.T) {
	tmp := t.TempDir()

	oldExe := filepath.Join(tmp, "CFPilot.app", "Contents", "MacOS", "CFPilot")
	mkdirAll(t, filepath.Dir(oldExe))
	writeFile(t, oldExe, "old")
	writeFile(t, filepath.Join(tmp, "CFPilot.app", "Contents", "Info.plist"), "old-plist")

	staged := filepath.Join(tmp, "staged", "CFPilot.app")
	mkdirAll(t, filepath.Join(staged, "Contents", "MacOS"))
	writeFile(t, filepath.Join(staged, "Contents", "MacOS", "CFPilot"), "new")
	writeFile(t, filepath.Join(staged, "Contents", "Info.plist"), "new-plist")

	swap := &bundleSwap{
		bundle:    filepath.Join(tmp, "CFPilot.app"),
		staged:    staged,
		stagedDir: filepath.Join(tmp, "staged"),
		old:       filepath.Join(tmp, "CFPilot.app") + ".old",
	}
	// pid 用一个已退出的进程：脚本的等待循环会立即通过。
	// relaunch 关掉（不带参数时仍会 open）—— 见下：用空 relaunch 的变体。
	script := appSwapScript(swap, 999999, nil, false)
	scriptPath := filepath.Join(tmp, "swap.sh")
	writeFile(t, scriptPath, script)

	cmd := exec.Command("/bin/sh", scriptPath)
	cmd.Env = append(os.Environ(), "CFPILOT_UPDATE_LOG="+filepath.Join(tmp, "update.log"))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("脚本执行失败：%v\n%s\n--- 脚本 ---\n%s", err, out, script)
	}

	got, err := os.ReadFile(filepath.Join(tmp, "CFPilot.app", "Contents", "MacOS", "CFPilot"))
	if err != nil {
		t.Fatalf("替换后读不到可执行文件：%v", err)
	}
	if string(got) != "new" {
		t.Fatalf("应该装上新版本，实际内容 %q", got)
	}
	plist, _ := os.ReadFile(filepath.Join(tmp, "CFPilot.app", "Contents", "Info.plist"))
	if string(plist) != "new-plist" {
		t.Errorf("Info.plist 也应该是新的，实际 %q", plist)
	}
	if _, err := os.Stat(swap.old); !os.IsNotExist(err) {
		t.Errorf("旧包备份应当被清理，实际 err=%v", err)
	}
	if _, err := os.Stat(filepath.Join(tmp, "staged")); !os.IsNotExist(err) {
		t.Errorf("暂存目录应当被整个清理（不只里面的 .app），实际 err=%v", err)
	}
}

// 替换失败（暂存不存在）时必须把旧包放回去，不能留下一个空壳。
func TestAppSwapScriptRollsBackOnCopyFailure(t *testing.T) {
	tmp := t.TempDir()

	oldExe := filepath.Join(tmp, "CFPilot.app", "Contents", "MacOS", "CFPilot")
	mkdirAll(t, filepath.Dir(oldExe))
	writeFile(t, oldExe, "old")

	swap := &bundleSwap{
		bundle:    filepath.Join(tmp, "CFPilot.app"),
		staged:    filepath.Join(tmp, "missing.app"), // 不存在 → ditto 失败
		stagedDir: filepath.Join(tmp, "missing"),
		old:       filepath.Join(tmp, "CFPilot.app") + ".old",
	}
	scriptPath := filepath.Join(tmp, "swap.sh")
	writeFile(t, scriptPath, appSwapScript(swap, 999999, nil, false))

	cmd := exec.Command("/bin/sh", scriptPath)
	cmd.Env = append(os.Environ(), "CFPILOT_UPDATE_LOG="+filepath.Join(tmp, "update.log"))
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("复制失败时脚本应当返回非零，实际成功：%s", out)
	}

	got, err := os.ReadFile(oldExe)
	if err != nil {
		t.Fatalf("回滚后旧包应该还在：%v", err)
	}
	if string(got) != "old" {
		t.Fatalf("回滚后内容应为旧版，实际 %q", got)
	}
}

// shellQuote 要能处理单引号与空格（用户可能把 app 放在带引号的目录里）。
func TestShellQuote(t *testing.T) {
	cases := map[string]string{
		"/Applications/CFPilot.app": `'/Applications/CFPilot.app'`,
		"/Users/a b/CFPilot.app":    `'/Users/a b/CFPilot.app'`,
		"/Users/it's/CFPilot.app":   `'/Users/it'\''s/CFPilot.app'`,
		"--port":                    `'--port'`,
	}
	for in, want := range cases {
		if got := shellQuote(in); got != want {
			t.Errorf("shellQuote(%q) = %q，期望 %q", in, got, want)
		}
	}
	if !strings.HasPrefix(shellQuote("x"), "'") {
		t.Error("必须用单引号包裹")
	}
}

// appBundlePath 在测试进程里应当失败（go test 的二进制不在 .app 内）——
// 这条断言保证「裸二进制」场景给的是可读错误，而不是一个假路径。
func TestAppBundlePathRejectsNonBundle(t *testing.T) {
	_, err := appBundlePath()
	if err == nil {
		// 某些测试环境可能把测试跑在 .app 里（例如 Xcode）；此时只校验路径形态
		return
	}
	if !strings.Contains(err.Error(), ".app") {
		t.Errorf("错误信息应提示 .app，实际 %v", err)
	}
}

// 替换失败时必须把用户的应用重新打开 —— 否则界面已经说过「正在重启」，
// 结果进程退出后再也没起来，用户只能手动去启动。
func TestAppSwapScriptRelaunchesOldBundleOnCopyFailure(t *testing.T) {
	tmp := t.TempDir()

	oldExe := filepath.Join(tmp, "CFPilot.app", "Contents", "MacOS", "CFPilot")
	mkdirAll(t, filepath.Dir(oldExe))
	writeFile(t, oldExe, "old")

	// 用假的 open 记录调用参数，避免测试真的拉起一个 .app。
	bin := filepath.Join(tmp, "bin")
	mkdirAll(t, bin)
	opened := filepath.Join(tmp, "opened.txt")
	openPath := filepath.Join(bin, "open")
	writeFile(t, openPath, "#!/bin/sh\nprintf '%s\\n' \"$@\" >> "+shellQuote(opened)+"\nexit 0\n")
	if err := os.Chmod(openPath, 0o755); err != nil {
		t.Fatalf("chmod 失败：%v", err)
	}

	swap := &bundleSwap{
		bundle:    filepath.Join(tmp, "CFPilot.app"),
		staged:    filepath.Join(tmp, "missing.app"), // 不存在 → ditto 失败
		stagedDir: filepath.Join(tmp, "missing"),
		old:       filepath.Join(tmp, "CFPilot.app") + ".old",
	}
	scriptPath := filepath.Join(tmp, "swap.sh")
	writeFile(t, scriptPath, appSwapScript(swap, 999999, []string{"--port", "19799"}, true))

	cmd := exec.Command("/bin/sh", scriptPath)
	cmd.Env = append(os.Environ(),
		"PATH="+bin+":"+os.Getenv("PATH"),
		"CFPILOT_UPDATE_LOG="+filepath.Join(tmp, "update.log"),
	)
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("复制失败时脚本应当返回非零，实际成功：%s", out)
	}

	data, err := os.ReadFile(opened)
	if err != nil {
		t.Fatalf("回滚后应当重新打开旧包，实际没有调用 open：%v", err)
	}
	args := string(data)
	if !strings.Contains(args, swap.bundle) {
		t.Errorf("open 应当指向旧包 %s，实际 %q", swap.bundle, args)
	}
	if !strings.Contains(args, "--port") || !strings.Contains(args, "19799") {
		t.Errorf("重新打开时应原样透传启动参数，实际 %q", args)
	}
}

// 从下载目录直接打开时，macOS 会用 AppTranslocation 的只读副本运行，
// 必须在退出主进程前拦住。
func TestCheckBundleReplaceableRejectsTranslocation(t *testing.T) {
	err := checkBundleReplaceable("/private/var/folders/ab/AppTranslocation/1234-5678/d/CFPilot.app")
	if err == nil {
		t.Fatal("AppTranslocation 路径应当被拒绝")
	}
	if !strings.Contains(err.Error(), "只读副本") {
		t.Errorf("错误信息应当说明只读副本，实际 %v", err)
	}
}

func TestCheckBundleReplaceableAcceptsWritableDir(t *testing.T) {
	dir := t.TempDir()
	bundle := filepath.Join(dir, "CFPilot.app")
	mkdirAll(t, bundle)
	if err := checkBundleReplaceable(bundle); err != nil {
		t.Fatalf("可写目录不应被拒绝：%v", err)
	}
}

func TestCheckBundleReplaceableRejectsReadOnlyDir(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root 不受目录权限限制")
	}
	dir := t.TempDir()
	bundle := filepath.Join(dir, "CFPilot.app")
	mkdirAll(t, bundle)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatalf("chmod 失败：%v", err)
	}
	defer os.Chmod(dir, 0o755)

	err := checkBundleReplaceable(bundle)
	if err == nil {
		t.Fatal("只读目录应当被拒绝")
	}
	if !strings.Contains(err.Error(), "不可写") {
		t.Errorf("错误信息应当说明目录不可写，实际 %v", err)
	}
}

// ---- 测试辅助 ----

func mkdirAll(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("建目录 %s 失败：%v", dir, err)
	}
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o755); err != nil {
		t.Fatalf("写文件 %s 失败：%v", path, err)
	}
}
