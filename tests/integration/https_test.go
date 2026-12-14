//go:build linux || windows

package integration

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"remota.local/remota/internal/auth"
	"remota.local/remota/internal/protocol"
)

// A private controller for Playwright. All business traffic uses product binaries.
func TestHTTPSProducts(t *testing.T) {
	if os.Getenv("REMOTA_HTTPS_TEST") != "1" {
		t.Skip("private HTTPS product acceptance controller")
	}
	output := json.NewEncoder(os.Stdout)
	stage := "startup"
	// Emit a protocol failure before testing prints its diagnostic report.
	t.Cleanup(func() {
		if t.Failed() {
			output.Encode(object{"failure": stage})
		}
	})
	dir := t.TempDir()
	binaries, err := filepath.Abs(os.Getenv("REMOTA_HTTPS_BINARIES"))
	require(t, err)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	t.Cleanup(cancel)
	command := func(args ...string) *exec.Cmd {
		executable := "remota-server"
		if runtime.GOOS == "windows" {
			executable += ".exe"
		}
		cmd := exec.CommandContext(ctx, filepath.Join(binaries, executable), args...)
		cmd.Dir = dir
		if runtime.GOOS == "linux" {
			cmd.Env = []string{"PATH=/usr/bin:/bin"}
		}
		return cmd
	}
	state := filepath.Join(dir, "state")
	b, err := command("init", "--state-dir", state).Output()
	require(t, err)
	var bootstrap struct {
		Password string `json:"admin_password"`
	}
	require(t, json.Unmarshal(b, &bootstrap))
	clear(b)
	backend, err := net.Listen("tcp", "127.0.0.1:0")
	require(t, err)
	backendURL, err := url.Parse("http://" + backend.Addr().String())
	require(t, err)
	require(t, backend.Close())
	proxyHandler := httputil.NewSingleHostReverseProxy(backendURL)
	proxyHandler.FlushInterval = -1
	proxyHandler.ErrorLog = log.New(io.Discard, "", 0)
	var polls atomic.Uint64
	proxy := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/poll") {
			polls.Add(1)
		}
		proxyHandler.ServeHTTP(w, r)
	}))
	t.Cleanup(proxy.Close)
	origin := "https://" + proxy.Listener.Addr().String()
	certificate, ca := httpsCertificate(t)
	proxy.TLS = &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}
	proxy.Config.ErrorLog = log.New(io.Discard, "", 0)
	proxy.StartTLS()
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(ca) {
		t.Fatal("invalid test CA")
	}
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}}}
	startProduct := func() *httpsProcess {
		t.Helper()
		cmd := command("serve", "--state-dir", state, "--listen", backendURL.Host, "--public-url", origin)
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		started := startHTTPSProcess(t, ctx, cmd)
		ready, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		eventually(t, 10*time.Second, func() bool {
			select {
			case <-started.done:
				t.Fatalf("product server exited during startup: %v\n%s", started.err, stderr.String())
			default:
			}
			request, err := http.NewRequestWithContext(ready, "GET", origin+"/healthz", nil)
			require(t, err)
			r, err := client.Do(request)
			if err != nil {
				return false
			}
			r.Body.Close()
			return ready.Err() == nil && r.StatusCode == 200
		})
		return started
	}
	var product *httpsProcess
	t.Cleanup(func() {
		if product != nil {
			if err := product.exitError(); err != nil {
				t.Errorf("product server shutdown failed: %v", err)
			}
		}
	})
	product = startProduct()
	validator, err := protocol.NewValidator()
	require(t, err)
	peer := &httpPeer{client: client, validator: validator, url: origin}
	badTLS := httptest.NewUnstartedServer(http.NotFoundHandler())
	badTLS.Config.ErrorLog = log.New(io.Discard, "", 0)
	badTLS.StartTLS()
	t.Cleanup(badTLS.Close)
	certFile := filepath.Join(dir, "ca.pem")
	require(t, os.WriteFile(certFile, ca, 0600))
	emptyCert := filepath.Join(dir, "untrusted.pem")
	require(t, os.WriteFile(emptyCert, nil, 0600))
	input := bufio.NewScanner(os.Stdin)
	if runtime.GOOS == "windows" {
		require(t, output.Encode(object{"ca": string(ca)}))
		if !input.Scan() || input.Text() != "trusted" {
			t.Fatal("test CA trust was not acknowledged")
		}
	}
	cdp := startHTTPSBrowser(t, ctx, os.Getenv("REMOTA_HTTPS_CHROMIUM"), ca)
	require(t, output.Encode(object{"origin": origin, "password": bootstrap.Password, "cdp": cdp, "untrustedOrigin": badTLS.URL, "os": runtime.GOOS}))
	var agent *httpsAgent
	var mcp *mcpClient
	var active *httpsCommand
	for input.Scan() {
		var c struct {
			Action, Token, Input, Name, Session, Kind string
			Arguments                                 object
			Trusted                                   bool
		}
		require(t, json.Unmarshal(input.Bytes(), &c))
		stage = c.Action
		var reply any = object{"ok": true}
		switch c.Action {
		case "security":
			untrusted := &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: x509.NewCertPool()}}}
			_, err := untrusted.Get(origin + "/healthz")
			var unknown x509.UnknownAuthorityError
			if !errors.As(err, &unknown) {
				t.Fatal("MCP-side TLS client accepted an unknown CA")
			}
			r, err := http.NewRequest("GET", origin+"/healthz", nil)
			require(t, err)
			r.Host = "untrusted.example"
			r.Header.Set("X-Forwarded-Host", proxy.Listener.Addr().String())
			r.Header.Set("X-Forwarded-Proto", "https")
			response, err := client.Do(r)
			require(t, err)
			data, err := io.ReadAll(response.Body)
			response.Body.Close()
			require(t, err)
			if response.StatusCode != 403 || !bytes.Contains(data, []byte("HOST_DENIED")) {
				t.Fatal("proxy Host boundary failed")
			}
			denied, _ := peer.exchange(t, "POST", "/api/v1/admin/login", object{"password": bootstrap.Password}, http.Header{"Origin": {"https://untrusted.example"}}, 403)
			if denied["error"].(object)["code"] != "ORIGIN_DENIED" {
				t.Fatal("proxy Origin boundary failed")
			}
		case "connect":
			mcp = newMCPClient(t, peer, c.Token)
			v, _, err := mcp.rpc(t, ctx, "tools/list", object{}, "MCPToolsListResponse")
			require(t, err)
			if len(v["result"].(object)["tools"].([]any)) != 8 {
				t.Fatal("HTTPS MCP discovery did not return eight tools")
			}
		case "agent":
			cert := emptyCert
			if c.Trusted {
				cert = certFile
			}
			executable, agentOrigin := "remota-agent", origin
			if runtime.GOOS == "windows" {
				executable += ".exe"
				if !c.Trusted {
					agentOrigin = badTLS.URL
				}
			}
			agent = startHTTPSAgent(t, ctx, filepath.Join(binaries, executable), agentOrigin, c.Token, cert)
			if c.Trusted {
				agent.prompt(t, "Press Enter to accept")
			} else {
				var agentErr error
				eventually(t, 10*time.Second, func() bool {
					exited, err := agent.exited(t)
					agentErr = err
					return exited
				})
				if agentErr == nil {
					t.Fatal("product Agent accepted an unknown CA")
				}
				eventually(t, time.Second, func() bool {
					return strings.Contains(agent.text.String(), "x509: certificate signed by unknown authority")
				})
			}
		case "local":
			agent.send(t, c.Input)
			if c.Input == "f" {
				agent.prompt(t, "Type full to confirm")
			}
		case "tool":
			reply = mcp.ok(t, c.Name, c.Arguments)
		case "revoked":
			v, h := peer.exchange(t, "POST", "/mcp", object{"jsonrpc": "2.0", "id": "revoked-probe", "method": "tools/list", "params": object{}}, mcp.headers(), 401)
			if v["error"].(object)["code"] != "UNAUTHENTICATED" || h.Get("WWW-Authenticate") != "Bearer" {
				t.Fatal("rotated MCP credential remained usable")
			}
		case "command":
			var marker string
			seconds := 10
			if c.Kind == "long" {
				marker = filepath.Join(dir, auth.ID("processes"))
				seconds = 80
			} else if c.Kind != "limited" {
				t.Fatal("unknown HTTPS command kind")
			}
			active = newHTTPSCommand(t, marker)
			reply = mcp.ok(t, "request_command", object{"session_id": c.Session, "request_id": auth.ID(""), "command": active.text, "reason": "HTTPS acceptance", "shell": active.shell, "timeout_seconds": seconds})
			if marker != "" {
				tid := reply.(object)["task"].(object)["id"].(string)
				waitHTTPSCommandStart(t, ctx, mcp, c.Session, tid, active, &polls)
			}
		case "restart":
			product.stop()
			err := product.exitError()
			product = nil // The previous process has already been checked.
			if err != nil {
				t.Fatalf("product server could not stop before restart: %v", err)
			}
			product = startProduct()
		case "observe":
			exited, _ := agent.exited(t)
			reply = object{"polls": polls.Load(), "processes_stopped": active != nil && active.stopped(), "agent_exited": exited}
		default:
			t.Fatal("unknown HTTPS test action")
		}
		require(t, output.Encode(reply))
	}
	require(t, input.Err())
	stage = "shutdown"
}

func waitHTTPSCommandStart(t *testing.T, ctx context.Context, mcp *mcpClient, session, taskID string, command *httpsCommand, polls *atomic.Uint64) {
	t.Helper()
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	args := object{"session_id": session, "task_id": taskID}
	var task object
	var pids int
	for ctx.Err() == nil {
		pids = command.observeStart(t)
		value, err := mcp.call(t, ctx, "get_task", args)
		if ctx.Err() != nil {
			break
		}
		require(t, err)
		task = value["task"].(object)
		if pids == 2 && task["execution"].(object)["state"] == "started" {
			return
		}
		select {
		case <-ctx.Done():
		case <-tick.C:
		}
	}
	t.Fatalf("command start observation: %v, phase=%v execution=%v outcome=%v error_code=%v stop=%v marker_pids=%d polls=%d",
		ctx.Err(), task["phase"], task["execution"], task["outcome"], task["error_code"], task["stop"], pids, polls.Load())
}

type httpsProcess struct {
	done chan struct{}
	err  error
	stop func()
}

func (p *httpsProcess) exitError() error {
	select {
	case <-p.done:
		return p.err
	default:
		return errors.New("process exit could not be confirmed")
	}
}

func httpsCertificate(t *testing.T) (tls.Certificate, []byte) {
	t.Helper()
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require(t, err)
	root := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Remota test CA"},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	rootDER, err := x509.CreateCertificate(rand.Reader, root, root, &rootKey.PublicKey, rootKey)
	require(t, err)
	parent, err := x509.ParseCertificate(rootDER)
	require(t, err)
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require(t, err)
	leaf := &x509.Certificate{SerialNumber: big.NewInt(2), NotBefore: root.NotBefore, NotAfter: root.NotAfter,
		IPAddresses: []net.IP{net.ParseIP("127.0.0.1")}, KeyUsage: x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	leafDER, err := x509.CreateCertificate(rand.Reader, leaf, parent, &leafKey.PublicKey, rootKey)
	require(t, err)
	return tls.Certificate{Certificate: [][]byte{leafDER, rootDER}, PrivateKey: leafKey}, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rootDER})
}
