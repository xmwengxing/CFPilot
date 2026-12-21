//go:build !linux || (!amd64 && !arm64)

package mesh

import "net"

// sendGSOBatch 在非 Linux / 非 64 位 Linux 上回退为普通逐帧发送。
func sendGSOBatch(*net.UDPConn, bool, [][]byte, *net.UDPAddr) (int, bool, error) {
	return 0, false, nil
}

// setUDPDontFragment 在非 Linux 平台不做套接字 PMTUDISC 设置。
func setUDPDontFragment(*net.UDPConn) error { return nil }
