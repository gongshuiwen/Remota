package integration

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Recognize termination by the fixture without hiding a prior nonzero exit.
const httpsJobStopCode = 0xe0000001

// Assign the job at creation so browser subprocesses cannot escape cleanup.
func startHTTPSProcess(t *testing.T, ctx context.Context, cmd *exec.Cmd) *httpsProcess {
	t.Helper()
	if cmd.Env != nil || cmd.Stdin != nil || cmd.Stdout != nil || cmd.SysProcAttr != nil {
		t.Fatal("unsupported Windows HTTPS process configuration")
	}
	require(t, cmd.Err)
	job := newTestJob(t)
	var read, write windows.Handle
	require(t, windows.CreatePipe(&read, &write, nil, 0))
	output := os.NewFile(uintptr(read), "https-output")
	t.Cleanup(func() { output.Close() })
	defer windows.CloseHandle(write)
	require(t, windows.SetHandleInformation(write, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT))
	input, err := os.Open(os.DevNull)
	require(t, err)
	defer input.Close()
	require(t, windows.SetHandleInformation(windows.Handle(input.Fd()), windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT))
	attrs, err := windows.NewProcThreadAttributeList(2)
	require(t, err)
	defer attrs.Delete()
	require(t, attrs.Update(procThreadAttributeJobList, unsafe.Pointer(&job), unsafe.Sizeof(job)))
	handles := []windows.Handle{windows.Handle(input.Fd()), write}
	require(t, attrs.Update(windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST, unsafe.Pointer(&handles[0]), uintptr(len(handles))*unsafe.Sizeof(write)))
	si := windows.StartupInfoEx{ProcThreadAttributeList: attrs.List()}
	si.Cb, si.Flags = uint32(unsafe.Sizeof(si)), windows.STARTF_USESTDHANDLES
	si.StdInput, si.StdOutput, si.StdErr = handles[0], write, write
	app, err := windows.UTF16PtrFromString(cmd.Path)
	require(t, err)
	args := make([]string, len(cmd.Args))
	for i, arg := range cmd.Args {
		args[i] = syscall.EscapeArg(arg)
	}
	line, err := windows.UTF16PtrFromString(strings.Join(args, " "))
	require(t, err)
	var directory *uint16
	if cmd.Dir != "" {
		directory, err = windows.UTF16PtrFromString(cmd.Dir)
		require(t, err)
	}
	var process windows.ProcessInformation
	require(t, windows.CreateProcess(app, line, nil, nil, true, windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW, nil, directory, &si.StartupInfo, &process))
	windows.CloseHandle(process.Thread)
	p := &httpsProcess{done: make(chan struct{})}
	terminate := sync.OnceValue(func() error { return windows.TerminateJobObject(job, httpsJobStopCode) })
	cancel := context.AfterFunc(ctx, func() { terminate() })
	writer := cmd.Stderr
	if writer == nil {
		writer = io.Discard
	}
	drained := make(chan struct{})
	go func() { io.Copy(writer, output); close(drained) }()
	go func() {
		_, p.err = windows.WaitForSingleObject(process.Process, windows.INFINITE)
		if p.err == nil {
			var code uint32
			p.err = windows.GetExitCodeProcess(process.Process, &code)
			if p.err == nil && code != 0 && code != httpsJobStopCode {
				p.err = fmt.Errorf("exit code %#x", code)
			}
		}
		p.err = errors.Join(p.err, ctx.Err(), windows.CloseHandle(process.Process))
		<-drained
		close(p.done)
	}()
	p.stop = func() {
		cancel()
		if err := terminate(); err != nil {
			t.Errorf("Windows HTTPS cleanup: %v", err)
		}
		select {
		case <-p.done:
		case <-time.After(8 * time.Second):
			t.Error("Windows HTTPS process did not exit after cleanup")
		}
	}
	t.Cleanup(p.stop)
	return p
}

func startHTTPSBrowser(t *testing.T, ctx context.Context, executable string, ca []byte) string {
	t.Helper()
	profile := t.TempDir()
	cmd := exec.CommandContext(ctx, executable, "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--remote-debugging-port=0", "--user-data-dir="+profile, "about:blank")
	var output terminalText
	cmd.Stderr = &output
	p := startHTTPSProcess(t, ctx, cmd)
	var port string
	eventually(t, 15*time.Second, func() bool {
		select {
		case <-p.done:
			t.Fatalf("Windows browser exited: %v\n%s", p.err, output.String())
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

type httpsAgent = agentTerminal

func startHTTPSAgent(t *testing.T, _ context.Context, executable, origin, token, _ string) *httpsAgent {
	return openTerminal(t, executable, origin, token)
}

type httpsCommand struct {
	text, shell, marker string
	handles             []windows.Handle
}

func newHTTPSCommand(_ *testing.T, marker string) *httpsCommand {
	c := &httpsCommand{shell: "powershell", marker: marker}
	if marker == "" {
		c.text = "[Console]::Out.Write('tls-out' + ('x' * 9000)); [Console]::Error.Write('tls-err' + ('e' * 9000))"
	} else {
		// The product Job owns the child and parent; retain native handles to avoid PID reuse.
		c.text = "$p = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 70' -PassThru -WindowStyle Hidden; " +
			"[IO.File]::WriteAllText(" + quotePowerShell(marker) + ", [string]$PID + ',' + [string]$p.Id + [Environment]::NewLine); Wait-Process -Id $p.Id"
	}
	return c
}
func (c *httpsCommand) observeStart(t *testing.T) int {
	if len(c.handles) != 0 {
		return len(c.handles)
	}
	var count int
	c.handles, count = observeProcesses(t, c.marker)
	return count
}
func (c *httpsCommand) stopped() bool {
	if len(c.handles) != 2 {
		return false
	}
	for _, h := range c.handles {
		status, err := windows.WaitForSingleObject(h, 0)
		if err != nil || status != windows.WAIT_OBJECT_0 {
			return false
		}
	}
	return true
}
