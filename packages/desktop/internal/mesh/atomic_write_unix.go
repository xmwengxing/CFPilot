//go:build !windows

package mesh

import (
	"os"
	"path/filepath"
)

// replaceFileAtomic 在 Unix 上用 rename 原子替换，并对目录做 fsync 保证持久化。
func replaceFileAtomic(src, dst string) error {
	if err := os.Rename(src, dst); err != nil {
		return err
	}
	if dir, err := os.Open(filepath.Dir(dst)); err == nil {
		_ = dir.Sync()
		_ = dir.Close()
	}
	return nil
}
