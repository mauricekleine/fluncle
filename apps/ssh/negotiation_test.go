package main

import (
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestHybridKeyExchange(t *testing.T) {
	app := &app{cfg: config{dataDir: t.TempDir()}}
	server, err := app.newSSHServer()
	if err != nil {
		t.Fatal(err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	hostKey := server.HostSigners[0].PublicKey()
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	defer func() {
		server.Close()
		<-done
	}()

	// A successful login alone can hide a fallback to classical key exchange.
	client, err := ssh.Dial("tcp", listener.Addr().String(), &ssh.ClientConfig{
		User:            "guest",
		HostKeyCallback: ssh.FixedHostKey(hostKey),
		Timeout:         5 * time.Second,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	got := client.Conn.(ssh.AlgorithmsConnMetadata).Algorithms()
	if got.KeyExchange != ssh.KeyExchangeMLKEM768X25519 {
		t.Errorf("negotiated %s, want %s", got.KeyExchange, ssh.KeyExchangeMLKEM768X25519)
	}
}
