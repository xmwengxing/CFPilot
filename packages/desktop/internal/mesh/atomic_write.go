package mesh

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"
)

var atomicTmpSeq atomic.Uint64

// atomicWriteFile 以「同目录唯一临时文件 + fsync + 原子替换」写文件。
//
// 旧实现固定写 `<path>.tmp` 再 os.Rename；Windows 上 Rename 不覆盖已存在文件，
// 失败后会先删除目标再改名 —— 删除与改名之间进程崩溃/断电会留下配置丢失的空窗。
// 这里改为唯一临时文件（pid+纳秒+序号，O_EXCL 防并发覆盖），sync 后：
//   - Unix：rename + 目录 fsync
//   - Windows：MoveFileExW(REPLACE_EXISTING|WRITE_THROUGH)
//
// 任意一步失败都会清理临时文件，不触碰原文件。
func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(path)
	base := filepath.Base(path)
	tmp := filepath.Join(dir, fmt.Sprintf(".%s.tmp-%d-%d-%d", base, os.Getpid(), time.Now().UnixNano(), atomicTmpSeq.Add(1)))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, perm)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := replaceFileAtomic(tmp, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}
