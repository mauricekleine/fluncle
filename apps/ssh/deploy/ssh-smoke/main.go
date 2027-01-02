package main

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: ssh-smoke PORT HOST_KEY.pub")
		os.Exit(2)
	}
	if err := check(os.Args[1], os.Args[2], 8*time.Second); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func check(port, path string, timeout time.Duration) error {
	number, err := strconv.ParseUint(port, 10, 16)
	if err != nil || number == 0 {
		return errors.New("invalid loopback port")
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !strings.HasSuffix(path, ".pub") {
		return errors.New("expected a regular host public key file")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return errors.New("could not read the host public key")
	}
	data = bytes.TrimSpace(data)
	key, _, options, _, err := ssh.ParseAuthorizedKey(data)
	if err != nil || len(options) != 0 || bytes.ContainsAny(data, "\r\n") {
		return errors.New("expected a single host public key")
	}

	addr := net.JoinHostPort("127.0.0.1", port)
	deadline := time.Now().Add(timeout)
	conn, err := net.DialTimeout("tcp", addr, timeout)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := conn.SetDeadline(deadline); err != nil {
		return err
	}
	client, _, _, err := ssh.NewClientConn(conn, addr, &ssh.ClientConfig{
		Config:          ssh.Config{KeyExchanges: []string{ssh.KeyExchangeMLKEM768X25519}},
		User:            "guest",
		HostKeyCallback: ssh.FixedHostKey(key),
	})
	if err != nil {
		return err
	}
	client.Close()
	return nil
}
