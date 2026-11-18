//go:build linux

package integration

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func startHTTPSProcess(t *testing.T, _ context.Context, cmd *exec.Cmd) *httpsProcess {
	t.Helper()
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Pdeathsig: syscall.SIGKILL}
	}
	require(t, cmd.Start())
	p := &httpsProcess{done: make(chan struct{})}
	go func() { p.err = cmd.Wait(); close(p.done) }()
	p.stop = func() {
		select {
		case <-p.done:
			return
		default:
		}
		cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-p.done:
		case <-time.After(5 * time.Second):
			syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			select {
			case <-p.done:
			case <-time.After(2 * time.Second):
				t.Error("HTTPS test process did not exit after forced cleanup")
			}
			t.Error("HTTPS test process required forced cleanup")
		}
	}
	t.Cleanup(p.stop)
	return p
}

// The browser owns a disposable NSS database. No system or real user roots are changed.
func startHTTPSBrowser(t *testing.T, ctx context.Context, executable string, ca []byte) string {
	t.Helper()
	base, err := filepath.Abs(os.TempDir())
	require(t, err)
	home, err := os.MkdirTemp(base, "remota-https-browser-")
	require(t, err)
	t.Cleanup(func() {
		if filepath.Dir(home) != base {
			t.Fatal("unexpected browser cleanup path")
		}
		require(t, os.RemoveAll(home))
	})
	nss := filepath.Join(home, ".pki", "nssdb")
	require(t, os.MkdirAll(nss, 0700))
	var credential *syscall.Credential
	if os.Geteuid() == 0 {
		credential = &syscall.Credential{Uid: 65534, Gid: 65534}
		for _, dir := range []string{home, filepath.Join(home, ".pki"), nss} {
			require(t, os.Chown(dir, 65534, 65534))
		}
	}
	cert := filepath.Join(home, "ca.pem")
	require(t, os.WriteFile(cert, ca, 0644))
	env := []string{"PATH=/usr/bin:/bin", "HOME=" + home, "XDG_DATA_HOME=" + filepath.Join(home, ".local", "share"), "TMPDIR=" + home}
	for _, args := range [][]string{{"-N", "-d", "sql:" + nss, "--empty-password"},
		{"-A", "-d", "sql:" + nss, "-n", "Remota test CA", "-t", "C,,", "-i", cert}} {
		cmd := exec.CommandContext(ctx, "certutil", args...)
		cmd.Env, cmd.SysProcAttr = env, &syscall.SysProcAttr{Credential: credential}
		require(t, cmd.Run())
	}
	profile := filepath.Join(home, "profile")
	cmd := exec.CommandContext(ctx, executable, "--headless=new", "--disable-setuid-sandbox", "--no-first-run", "--no-default-browser-check",
		"--disable-background-networking", "--remote-debugging-port=0", "--user-data-dir="+profile, "about:blank")
	cmd.Env, cmd.SysProcAttr = env, &syscall.SysProcAttr{Credential: credential, Setsid: true, Pdeathsig: syscall.SIGKILL}
	var output httpsText
	cmd.Stderr = &output
	p := startHTTPSProcess(t, ctx, cmd)
	var port string
	eventually(t, 15*time.Second, func() bool {
		select {
		case <-p.done:
			t.Fatalf("browser startup failed: %s", output.String())
		default:
		}
		b, err := os.ReadFile(filepath.Join(profile, "DevToolsActivePort"))
		if err != nil {
			return false
		}
		port = strings.Split(string(b), "\n")[0]
		return port != ""
	})
	return "http://127.0.0.1:" + port
}

type httpsAgent struct {
	process *httpsProcess
	master  *os.File
	text    httpsText
}

func startHTTPSAgent(t *testing.T, ctx context.Context, executable, origin, token, certificate string) *httpsAgent {
	t.Helper()
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC, 0)
	require(t, err)
	master := os.NewFile(uintptr(fd), "https-agent-pty")
	require(t, unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0))
	number, err := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	require(t, err)
	slave, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", number), os.O_RDWR, 0)
	require(t, err)
	defer slave.Close()
	a := &httpsAgent{master: master}
	readDone := make(chan struct{})
	go func() { io.Copy(&a.text, master); close(readDone) }()
	t.Cleanup(func() {
		master.Close()
		<-readDone
		if strings.Contains(a.text.String(), token) {
			t.Error("access credential was echoed by the product Agent")
		}
	})
	cmd := exec.CommandContext(ctx, executable, "--server", origin)
	emptyRoots := filepath.Join(filepath.Dir(certificate), "empty-roots")
	require(t, os.MkdirAll(emptyRoots, 0700))
	cmd.Env = []string{"PATH=/usr/bin:/bin", "SSL_CERT_FILE=" + certificate, "SSL_CERT_DIR=" + emptyRoots}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = slave, slave, slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0, Pdeathsig: syscall.SIGKILL}
	a.process = startHTTPSProcess(t, ctx, cmd)
	a.prompt(t, "Access credential:")
	eventually(t, 5*time.Second, func() bool {
		settings, err := unix.IoctlGetTermios(fd, unix.TCGETS)
		return err == nil && settings.Lflag&unix.ECHO == 0
	})
	a.send(t, token)
	return a
}

func (a *httpsAgent) send(t *testing.T, text string) {
	t.Helper()
	_, err := fmt.Fprintln(a.master, text)
	require(t, err)
}
func (a *httpsAgent) prompt(t *testing.T, prompt string) {
	t.Helper()
	eventually(t, 10*time.Second, func() bool {
		select {
		case <-a.process.done:
			t.Fatal("product Agent exited before the expected prompt")
		default:
		}
		return strings.Contains(a.text.String(), prompt)
	})
}

func (a *httpsAgent) exited(_ *testing.T) (bool, error) {
	select {
	case <-a.process.done:
		return true, a.process.err
	default:
		return false, nil
	}
}

type httpsCommand struct{ text, shell, marker string }

func newHTTPSCommand(t *testing.T, marker string) *httpsCommand {
	c := &httpsCommand{shell: "sh", marker: marker}
	if marker == "" {
		c.text = "printf 'tls-out'; head -c 9000 /dev/zero | tr '\\000' x; { printf 'tls-err'; head -c 9000 /dev/zero | tr '\\000' e; } >&2"
	} else {
		t.Cleanup(func() { cleanupHTTPSCommand(marker) })
		q := "'" + strings.ReplaceAll(marker, "'", "'\\''") + "'"
		c.text = "echo $$ > " + q + "; bash -c 'exec -a \"$0\" sleep 70' " + q + " & echo $! >> " + q + "; wait"
	}
	return c
}
func (c *httpsCommand) observeStart(_ *testing.T) int {
	b, err := os.ReadFile(c.marker)
	if err != nil {
		return 0
	}
	return len(strings.Fields(string(b)))
}
func (c *httpsCommand) stopped() bool { return httpsCommandStopped(c.marker) }
func httpsCommandStopped(marker string) bool {
	b, err := os.ReadFile(marker)
	if err != nil || len(strings.Fields(string(b))) != 2 {
		return false
	}
	for _, text := range strings.Fields(string(b)) {
		pid, err := strconv.Atoi(text)
		if err != nil {
			return false
		}
		stat, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || !strings.HasPrefix(string(stat[strings.LastIndex(string(stat), ")")+1:]), " Z") {
			return false
		}
	}
	return true
}

func cleanupHTTPSCommand(marker string) {
	b, _ := os.ReadFile(marker)
	ids := strings.Fields(string(b))
	if len(ids) != 2 {
		return
	}
	parent, err := strconv.Atoi(ids[0])
	if err != nil || parent <= 1 {
		return
	}
	for _, text := range ids {
		pid, err := strconv.Atoi(text)
		if err != nil {
			continue
		}
		args, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
		group, groupErr := syscall.Getpgid(pid)
		if err == nil && groupErr == nil && group == parent && bytes.Contains(args, []byte(marker)) {
			syscall.Kill(-group, syscall.SIGKILL)
			return
		}
	}
}

type httpsText struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *httpsText) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}
func (b *httpsText) String() string { b.mu.Lock(); defer b.mu.Unlock(); return b.b.String() }
