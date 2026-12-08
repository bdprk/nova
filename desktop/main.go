package main

import (
	"bytes"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

const (
	backendPort = "4317"
	backendURL  = "http://127.0.0.1:4317"
)

var (
	Status      = mygo.NewEvent[string]("status")
	backendMu   sync.Mutex
	backendCmd  *exec.Cmd
	win         *mygo.Window
	tray        *mygo.Tray
	quitting    bool
	autoStart   = true
	backendRoot string
	nodeEntry   string
)

// Control exposes app actions to the web UI when the page is trusted.
type Control struct{}

// Status returns the current desktop app state.
func (Control) Status() string {
	backendMu.Lock()
	defer backendMu.Unlock()
	running := false
	if backendCmd != nil && backendCmd.Process != nil {
		running = true
	}
	return fmt.Sprintf("backend_running=%v", running)
}

// RestartBackend stops and starts the local nova Node host.
func (Control) RestartBackend() string {
	backendMu.Lock()
	stopBackendLocked()
	cmd, err := startBackendLocked(backendRoot, nodeEntry)
	backendCmd = cmd
	backendMu.Unlock()
	if err != nil {
		_ = Status.Broadcast("backend error: " + err.Error())
		return "error: " + err.Error()
	}
	_ = Status.Broadcast("backend restarted")
	return "ok"
}

// Quit closes the desktop app and its backend.
func (Control) Quit() string {
	go mygo.App.Quit()
	return "ok"
}

// TunnelStatus reports the remote-tunnel state.
func (Control) TunnelStatus() string { return RemoteStatus() }

// StartTunnel enables the Magpie reverse tunnel to the VPS.
func (Control) StartTunnel() string {
	tunnel.enabled = true
	tunnel.Start()
	return RemoteStatus()
}

// StopTunnel disables the remote tunnel.
func (Control) StopTunnel() string {
	tunnel.Stop()
	tunnel.enabled = false
	return RemoteStatus()
}

func appPaths() (root string, node string, err error) {
	exe, execErr := os.Executable()
	if execErr != nil {
		// os.Args[0] is the fallback when the platform cannot report it.
		exe = os.Args[0]
	}
	if resolved, evalErr := filepath.EvalSymlinks(exe); evalErr == nil {
		exe = resolved
	}
	abs, absErr := filepath.Abs(exe)
	if absErr == nil {
		exe = abs
	}
	dir := filepath.Dir(exe)

	// A packaged build puts the backend in an `app/` resource folder; a dev
	// build runs it from the repository. Which one is in play is decided by
	// where tsx actually is, not by the shape of the path, so a launcher that
	// changes the working directory or the argv[0] cannot pick the wrong one.
	candidates := []string{
		dir,
		filepath.Join(dir, "app"),
		filepath.Join(dir, ".."),
		filepath.Join(dir, "..", ".."),
	}
	for _, candidate := range candidates {
		root, rootErr := filepath.Abs(candidate)
		if rootErr != nil {
			continue
		}
		entry := filepath.Join(root, "node_modules", "tsx", "dist", "cli.mjs")
		if _, statErr := os.Stat(entry); statErr == nil {
			if _, statErr := os.Stat(filepath.Join(root, "src", "server.ts")); statErr == nil {
				return root, entry, nil
			}
		}
	}
	return "", "", fmt.Errorf("nova backend resources not found near %s", exe)
}

func backendDataDir(root string) string {
	// Packaged installs keep user data outside the versioned app folder so
	// updates do not replace the SQLite database or workspace.
	if filepath.Base(root) == "app" {
		if local := os.Getenv("LOCALAPPDATA"); local != "" {
			return filepath.Join(local, "nova", "data")
		}
	}
	return filepath.Join(root, "data")
}

func portOpen(port string) bool {
	conn, err := net.DialTimeout("tcp", "127.0.0.1:"+port, 600*time.Millisecond)
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

func waitForBackend(timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 700 * time.Millisecond}
	for time.Now().Before(deadline) {
		resp, err := client.Get(backendURL + "/api/health")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return true
			}
		}
		time.Sleep(250 * time.Millisecond)
	}
	return false
}

func findNode() string {
	if explicit := os.Getenv("NOVA_NODE"); explicit != "" {
		return explicit
	}
	if path, err := exec.LookPath("node"); err == nil {
		return path
	}
	for _, candidate := range []string{
		"D:\\安装\\node.exe",
		"C:\\Program Files\\nodejs\\node.exe",
	} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "node"
}

func startBackendLocked(root, nodeEntry string) (*exec.Cmd, error) {
	if portOpen(backendPort) {
		log.Printf("backend already listening on %s", backendPort)
		return nil, nil
	}
	if _, err := os.Stat(nodeEntry); err != nil {
		return nil, fmt.Errorf("backend entry missing: %w", err)
	}
	cmd := exec.Command(findNode(), nodeEntry, "src/server.ts")
	cmd.Dir = root
	cmd.Env = append(os.Environ(), "NODE_ENV=production")
	if runtime.GOOS == "windows" {
		dataDir := backendDataDir(root)
		cmd.Env = append(cmd.Env, "NOVA_DATA_DIR="+dataDir)
		cmd.Env = append(cmd.Env, "NOVA_WORKSPACE="+filepath.Join(dataDir, "workspace"))
		// The desktop app runs on the same machine as Magpie; use the real
		// local pi config so every model in Magpie's picker is available.
		home, _ := os.UserHomeDir()
		cmd.Env = append(cmd.Env, "PI_AGENT_DIR="+filepath.Join(home, ".pi", "agent"))
	}
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	// A cold first launch opens SQLite, runs migrations and starts the
	// scheduler; on this machine that has taken over 25s with a cold file
	// cache. Wait long enough that a slow disk is not reported as a broken
	// backend, but still fail instead of hanging forever.
	if !waitForBackend(75 * time.Second) {
		_ = cmd.Process.Kill()
		return nil, fmt.Errorf("backend did not become healthy on %s within 75s", backendURL)
	}
	log.Printf("backend started pid=%d", cmd.Process.Pid)
	return cmd, nil
}

func stopBackendLocked() {
	if backendCmd == nil || backendCmd.Process == nil {
		return
	}
	_ = backendCmd.Process.Kill()
	_, _ = backendCmd.Process.Wait()
	backendCmd = nil
}

// watchModelConfig applies a model picked in Magpie without asking the user to
// restart: when ~/.nova/config.env changes, the local backend is restarted
// and the webview reloads, which re-reads the new default model.
func watchModelConfig() {
	home, _ := os.UserHomeDir()
	configPath := filepath.Join(home, ".nova", "config.env")
	var last time.Time
	if info, err := os.Stat(configPath); err == nil {
		last = info.ModTime()
	}
	for {
		time.Sleep(2 * time.Second)
		info, err := os.Stat(configPath)
		if err != nil {
			continue
		}
		if !info.ModTime().After(last) {
			continue
		}
		// Give Magpie a moment to finish writing all keys.
		time.Sleep(1200 * time.Millisecond)
		if settled, statErr := os.Stat(configPath); statErr == nil {
			last = settled.ModTime()
		} else {
			last = info.ModTime()
		}
		log.Printf("model config changed; restarting backend")
		backendMu.Lock()
		stopBackendLocked()
		cmd, startErr := startBackendLocked(backendRoot, nodeEntry)
		backendCmd = cmd
		backendMu.Unlock()
		if startErr != nil {
			log.Printf("backend restart failed: %v", startErr)
			continue
		}
		if win != nil {
			_ = win.Page().LoadURL(backendURL)
		}
		_ = Status.Broadcast("model config applied")
	}
}

func trayIcon() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{R: 24, G: 24, B: 24, A: 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(4, 4, 12, 12), image.NewUniform(color.RGBA{R: 126, G: 224, B: 195, A: 255}), image.Point{}, draw.Src)
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func toggleWindow() {
	if win == nil {
		return
	}
	if win.IsVisible() {
		win.Hide()
	} else {
		win.Show()
		win.Focus()
	}
}

func main() {
	if len(os.Args) > 1 && strings.HasPrefix(os.Args[1], "--mygo-opened-at-login") {
		// handled by MyGo
	}
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	var err error
	backendRoot, nodeEntry, err = appPaths()
	if err != nil {
		log.Fatal(err)
	}
	backendMu.Lock()
	backendCmd, err = startBackendLocked(backendRoot, nodeEntry)
	backendMu.Unlock()
	if err != nil {
		log.Fatal(err)
	}
	tunnel.Start()
	defer func() {
		tunnel.Stop()
		backendMu.Lock()
		stopBackendLocked()
		backendMu.Unlock()
	}()

	mygo.Bind(Control{})

	mygo.App.WhenReady(func() {
		var trayErr error
		tray, trayErr = mygo.NewTray(mygo.TrayOptions{
			Icon:           trayIcon(),
			IconIsTemplate: true,
			ToolTip:        "nova",
		})
		if trayErr != nil {
			log.Printf("tray: %v", trayErr)
		} else {
			menu := mygo.NewMenu([]*mygo.MenuItem{
				{Label: "显示 / 隐藏", Click: func(*mygo.MenuItem, *mygo.Window) { toggleWindow() }},
				mygo.Separator(),
				{Label: "退出", Role: mygo.RoleQuit},
			})
			tray.OnClick(toggleWindow)
			tray.OnRightClick(func() {
				tray.SetMenu(menu)
				defer tray.SetMenu(nil)
				tray.PopUpMenu()
			})
		}

		win = mygo.NewWindow(mygo.WindowOptions{
			Title:     "nova",
			URL:       backendURL,
			Page:      mygo.PageOptions{TrustedOrigins: []string{backendURL}},
			Width:     1280,
			Height:    820,
			MinWidth:  860,
			MinHeight: 600,
			StateKey:  "nova-main",
		})

		win.OnClose(func(e *mygo.CloseEvent) {
			if !quitting {
				e.PreventDefault()
				win.Hide()
			}
		})
		mygo.App.OnBeforeQuit(func(*mygo.QuitEvent) { quitting = true })
		mygo.App.OnQuitCanceled(func() { quitting = false })
		mygo.App.OnWillQuit(func(*mygo.QuitEvent) {
			if tray != nil {
				tray.Destroy()
			}
		})

		if autoStart {
			if err := mygo.App.SetOpenAtLogin(true); err != nil {
				log.Printf("autostart: %v", err)
			}
		}
		go watchModelConfig()
		_ = Status.Broadcast("nova desktop ready")
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
