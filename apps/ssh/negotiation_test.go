package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestHybridKeyExchange(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/findings":
			io.WriteString(w, `{"tracks":[{"title":"fixture-latest"}]}`)
		case "/api/v1/status":
			io.WriteString(w, `{}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer api.Close()
	app := &app{
		cfg:        config{dataDir: t.TempDir(), apiURL: api.URL},
		client:     api.Client(),
		raverCodes: make(map[int64]string),
	}
	first, err := app.newSSHServer()
	if err != nil {
		t.Fatal(err)
	}
	hostKey := first.HostSigners[0].PublicKey()

	server, err := app.newSSHServer()
	if err != nil {
		t.Fatal(err)
	}
	failures := make(chan struct{}, 4)
	recordFailure := server.ConnectionFailedCallback
	if recordFailure == nil {
		t.Fatal("missing connection failure handler")
	}
	server.ConnectionFailedCallback = func(conn net.Conn, err error) {
		recordFailure(conn, err)
		failures <- struct{}{}
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	defer func() {
		server.Close()
		<-done
	}()

	dial := func(exchanges, hostKeys []string) (*ssh.Client, error) {
		addr := listener.Addr().String()
		conn, err := net.DialTimeout("tcp", addr, 5*time.Second)
		if err != nil {
			return nil, err
		}
		if err := conn.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
			conn.Close()
			return nil, err
		}
		client, channels, requests, err := ssh.NewClientConn(conn, addr, &ssh.ClientConfig{
			Config:            ssh.Config{KeyExchanges: exchanges},
			User:              "guest",
			HostKeyAlgorithms: hostKeys,
			HostKeyCallback:   ssh.FixedHostKey(hostKey),
		})
		if err != nil {
			return nil, err
		}
		return ssh.NewClient(client, channels, requests), nil
	}

	const hybrid = ssh.KeyExchangeMLKEM768X25519
	for _, tc := range []struct {
		name      string
		exchanges []string
	}{
		{"default", nil},
		{"hybrid only", []string{hybrid}},
		{"classical preferred", []string{ssh.KeyExchangeCurve25519, hybrid}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client, err := dial(tc.exchanges, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			got := client.Conn.(ssh.AlgorithmsConnMetadata).Algorithms()
			if got.KeyExchange != hybrid {
				t.Errorf("negotiated %s, want %s", got.KeyExchange, hybrid)
			}
		})
	}

	t.Run("count only key exchange mismatches", func(t *testing.T) {
		conn, err := net.DialTimeout("tcp", listener.Addr().String(), 5*time.Second)
		if err != nil {
			t.Fatal(err)
		}
		conn.Close()
		for _, tc := range []struct {
			exchange string
			hostKeys []string
			want     string
		}{
			{hybrid, []string{ssh.KeyAlgoRSASHA512}, "host key"},
			{ssh.KeyExchangeCurve25519, nil, "key exchange"},
			{ssh.KeyExchangeECDHP256, nil, "key exchange"},
		} {
			client, err := dial([]string{tc.exchange}, tc.hostKeys)
			if err == nil {
				client.Close()
				t.Fatalf("unexpected success for %s with host keys %v", tc.exchange, tc.hostKeys)
			}
			var negotiation *ssh.AlgorithmNegotiationError
			if !errors.As(err, &negotiation) || negotiation.What != tc.want {
				t.Fatalf("expected a %s mismatch, got %v", tc.want, err)
			}
			if tc.want == "key exchange" {
				for _, name := range negotiation.RequestedAlgorithms {
					if name != hybrid && name != "kex-strict-s-v00@openssh.com" {
						t.Errorf("server also offers %s", name)
					}
				}
			}
		}
		for range 4 {
			select {
			case <-failures:
			case <-time.After(5 * time.Second):
				t.Fatal("missing server failure callback")
			}
		}
		var report bytes.Buffer
		app.reportKEXRefusals(&report)
		app.reportKEXRefusals(&report)
		if got := report.String(); got != "fluncle-ssh kex_mismatches=2\n" {
			t.Errorf("unexpected aggregate %q", got)
		}
	})

	openSession := func(t *testing.T) *ssh.Session {
		t.Helper()
		client, err := dial([]string{hybrid}, nil)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { client.Close() })
		session, err := client.NewSession()
		if err != nil {
			t.Fatal(err)
		}
		return session
	}

	t.Run("unknown command", func(t *testing.T) {
		body, err := openSession(t).Output("unknown-command")
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Contains(body, []byte("unknown-command")) {
			t.Errorf("missing unknown command in %q", body)
		}
	})

	t.Run("interactive", func(t *testing.T) {
		session := openSession(t)
		if err := session.RequestPty("xterm", 32, 96, nil); err != nil {
			t.Fatal(err)
		}
		var menu bytes.Buffer
		session.Stdout = &menu
		session.Stdin = strings.NewReader("q")
		if err := session.Shell(); err != nil {
			t.Fatal(err)
		}
		if err := session.Wait(); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(menu.String(), "RAVE TERMINAL") {
			t.Errorf("missing menu in %q", menu.String())
		}
	})
}
