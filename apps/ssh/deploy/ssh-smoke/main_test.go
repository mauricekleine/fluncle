package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func signer(t *testing.T) ssh.Signer {
	t.Helper()
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func loopback(t *testing.T) (net.Listener, string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	return listener, strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
}

func TestSmoke(t *testing.T) {
	expected := signer(t)
	path := filepath.Join(t.TempDir(), "host.pub")
	if err := os.WriteFile(path, ssh.MarshalAuthorizedKey(expected.PublicKey()), 0600); err != nil {
		t.Fatal(err)
	}
	run := func(t *testing.T, host ssh.Signer, kex ...string) error {
		listener, port := loopback(t)
		config := &ssh.ServerConfig{NoClientAuth: true, Config: ssh.Config{KeyExchanges: kex}}
		config.AddHostKey(host)
		go func() {
			if conn, err := listener.Accept(); err == nil {
				defer conn.Close()
				ssh.NewServerConn(conn, config)
			}
		}()
		return check(port, path, 5*time.Second)
	}

	t.Run("default server", func(t *testing.T) {
		if err := run(t, expected); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("pinned hybrid", func(t *testing.T) {
		if err := run(t, expected, ssh.KeyExchangeMLKEM768X25519); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("changed identity", func(t *testing.T) {
		err := run(t, signer(t), ssh.KeyExchangeMLKEM768X25519)
		if err == nil || !strings.Contains(err.Error(), "host key mismatch") {
			t.Fatalf("expected a host key mismatch, got %v", err)
		}
	})
	t.Run("classical server", func(t *testing.T) {
		err := run(t, expected, ssh.KeyExchangeCurve25519)
		var mismatch *ssh.AlgorithmNegotiationError
		if !errors.As(err, &mismatch) || mismatch.What != "key exchange" {
			t.Fatalf("expected a key exchange mismatch, got %v", err)
		}
	})
	t.Run("ambiguous host pin", func(t *testing.T) {
		pins := filepath.Join(t.TempDir(), "host.pub")
		data := append(ssh.MarshalAuthorizedKey(expected.PublicKey()), ssh.MarshalAuthorizedKey(signer(t).PublicKey())...)
		if err := os.WriteFile(pins, data, 0600); err != nil {
			t.Fatal(err)
		}
		_, port := loopback(t)
		err := check(port, pins, 100*time.Millisecond)
		if err == nil || !strings.Contains(err.Error(), "single host public key") {
			t.Fatalf("expected rejection before dialing, got %v", err)
		}
	})
	t.Run("silent listener", func(t *testing.T) {
		_, port := loopback(t)
		err := check(port, path, 100*time.Millisecond)
		if !errors.Is(err, os.ErrDeadlineExceeded) {
			t.Fatalf("expected a handshake timeout, got %v", err)
		}
	})
}
