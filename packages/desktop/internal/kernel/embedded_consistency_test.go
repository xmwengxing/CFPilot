package kernel

import (
	"context"
	"testing"
)

// TestEmbeddedKernelVersionConsistent 校验真实内嵌资产的指纹一致性。
//
// 这是「更新完还提示更新」的核心不变量：
//  1. 清单里的 build 与产物里的 BUILD_VERSION 必须同源一致；
//  2. build 必须是当前格式（只由内核内容决定，不含 git 提交标识）。
//
// 两者任一不成立，线上与本地就永远比对不上，提示消不掉。
func TestEmbeddedKernelVersionConsistent(t *testing.T) {
	manifest := loadBuiltinKernelVersion()
	if manifest.Seq <= 0 {
		t.Fatal("内嵌内核清单缺少 seq（版本锚点读不到）")
	}
	if manifest.Build == "" {
		t.Fatal("内嵌内核清单缺少 build（判定会退化成「版本未知」）")
	}
	if !reBuildSrc.MatchString(`"` + manifest.Build + `"`) {
		t.Fatalf("清单里的 build %q 不是当前格式 src<内容哈希>：", manifest.Build)
	}

	// 产物里的 BUILD_VERSION 必须与清单同值。
	art, err := loadEmbedded()
	if err != nil {
		t.Fatalf("读取内嵌产物失败：%v", err)
	}
	if art.Build != manifest.Build {
		t.Fatalf("清单 build=%q 与产物 BUILD_VERSION=%q 不一致：版本清单没跟随产物同步",
			manifest.Build, art.Build)
	}
}

// TestEmbeddedKernelTargetSettles 确认「线上就是内置内核」时判定为已最新。
//
// 这是用户点完「更新部署」之后必须得到的结论。
func TestEmbeddedKernelTargetSettles(t *testing.T) {
	manifest := loadBuiltinKernelVersion()
	// 通道不可达 → 目标内核就是内置内核。
	t.Setenv(kernelChannelBaseEnv, "http://127.0.0.1:1")
	target := ResolveTarget(context.Background(), "0.0.0")
	if target.Info != nil {
		t.Fatal("通道不可达时 Info 应为 nil")
	}
	if target.HasUpdateAgainstDeployed(manifest.Build) {
		t.Fatalf("线上 build 与内置内核一致（%s）时不应提示有更新", manifest.Build)
	}
}
