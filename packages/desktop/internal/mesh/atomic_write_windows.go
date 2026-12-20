//go:build windows

package mesh

import "golang.org/x/sys/windows"

// replaceFileAtomic 在 Windows 上用 MoveFileExW 原子覆盖目标文件，
// 避免「先删除旧文件再改名」之间配置短暂消失。
func replaceFileAtomic(src, dst string) error {
	from, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}
