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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"
)

// The backend prefers the historical port, but Windows (Hyper-V/WSL) can
// reserve 4317 in a dynamic-port exclusion range: binding then fails with
// EACCES even though nothing is listening. In that case the app falls back to
// an OS-assigned loopback port instead of refusing to open.
var (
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
	// A generation ticket makes a deliberate stop older than the watcher that
	// would otherwise treat the exit as a crash and start the backend again.
	backendGen atomic.Int64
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

// canBind reports whether this process may actually listen on the port. A
// plain dial cannot tell an EACCES reservation apart from "nothing there yet".
func canBind(port string) bool {
	ln, err := net.Listen("tcp", "127.0.0.1:"+port)
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

// chooseBackendPort keeps 4317 when it is either already serving a backend
// (so a second launch reuses it) or free to bind. When Windows has excluded
// it, ask the OS for a free loopback port so the app still opens.
func chooseBackendPort() string {
	if portOpen("4317") || canBind("4317") {
		return "4317"
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "4317"
	}
	defer ln.Close()
	if addr, ok := ln.Addr().(*net.TCPAddr); ok {
		port := strconv.Itoa(addr.Port)
		log.Printf("port 4317 is unavailable; using %s", port)
		return port
	}
	return "4317"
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
	// Node's MSI and the official zip both land in one of these; the app does
	// not bundle a runtime, so a machine without Node needs the documented
	// install or NOVA_NODE. No developer-machine path is special-cased.
	var candidates []string
	for _, dir := range []string{os.Getenv("ProgramFiles"), os.Getenv("ProgramFiles(x86)")} {
		if dir != "" {
			candidates = append(candidates, filepath.Join(dir, "nodejs", "node.exe"))
		}
	}
	if local := os.Getenv("LOCALAPPDATA"); local != "" {
		candidates = append(candidates, filepath.Join(local, "Programs", "nodejs", "node.exe"))
	}
	for _, candidate := range candidates {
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
	cmd.Env = append(os.Environ(), "NODE_ENV=production", "NOVA_PORT="+backendPort)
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
	configureBackendCmd(cmd)
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	// Watch this child for its whole life: the Settings restart button exits
	// the backend on purpose, and a crash should not leave the window without
	// a server until the person restarts the app by hand.
	gen := backendGen.Add(1)
	go watchBackendExit(cmd, gen)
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
	// Invalidate the exit watcher before the kill: this exit is deliberate and
	// must not be "recovered" into a restart race.
	backendGen.Add(1)
	if backendCmd == nil || backendCmd.Process == nil {
		return
	}
	_ = backendCmd.Process.Kill()
	_, _ = backendCmd.Process.Wait()
	backendCmd = nil
}

/**
 * Brings the backend back after an unexpected exit.
 *
 * A normal stop or quit bumped the generation, so this returns silently. A
 * crash or the Settings restart is recovered with a short backoff; a broken
 * start is retried a few times instead of spinning.
 */
func watchBackendExit(cmd *exec.Cmd, gen int64) {
	_, _ = cmd.Process.Wait()
	if quitting || backendGen.Load() != gen {
		return
	}
	log.Printf("backend exited; restarting")
	time.Sleep(1 * time.Second)
	for attempt := 0; attempt < 5; attempt += 1 {
		if quitting {
			return
		}
		backendMu.Lock()
		next, err := startBackendLocked(backendRoot, nodeEntry)
		backendCmd = next
		backendMu.Unlock()
		if err == nil {
			log.Printf("backend restarted")
			if win != nil {
				_ = win.Page().LoadURL(backendURL)
			}
			return
		}
		log.Printf("backend restart failed: %v", err)
		time.Sleep(5 * time.Second)
	}
}

// watchConfig applies settings written outside the backend without asking the
// user to restart by hand: a model picked by Magpie (~/.nova/config.env) or a
// data directory saved in Settings (~/.nova/runtime.json). Both are read at
// boot, so the backend is restarted and the webview reloaded when either moves.
func watchConfig() {
	home, _ := os.UserHomeDir()
	paths := []string{
		filepath.Join(home, ".nova", "config.env"),
		filepath.Join(home, ".nova", "runtime.json"),
	}
	last := map[string]time.Time{}
	for _, path := range paths {
		if info, err := os.Stat(path); err == nil {
			last[path] = info.ModTime()
		}
	}
	for {
		time.Sleep(2 * time.Second)
		changed := ""
		for _, path := range paths {
			info, err := os.Stat(path)
			if err != nil {
				continue
			}
			if info.ModTime().After(last[path]) {
				changed = path
				break
			}
		}
		if changed == "" {
			continue
		}
		// Give the writer a moment to finish all keys before restarting.
		time.Sleep(1200 * time.Millisecond)
		if settled, statErr := os.Stat(changed); statErr == nil {
			last[changed] = settled.ModTime()
		}
		log.Printf("config changed (%s); restarting backend", changed)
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
		_ = Status.Broadcast("config applied")
	}
}

func trayIcon() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{R: 17, G: 19, B: 23, A: 255}), image.Point{}, draw.Src)
	// A tiny robot face: white head, blue eyes, antenna.
	draw.Draw(img, image.Rect(3, 5, 13, 13), image.NewUniform(color.RGBA{R: 247, G: 249, B: 252, A: 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(7, 2, 9, 5), image.NewUniform(color.RGBA{R: 107, G: 140, B: 255, A: 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(5, 8, 7, 11), image.NewUniform(color.RGBA{R: 16, G: 132, B: 254, A: 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(9, 8, 11, 11), image.NewUniform(color.RGBA{R: 16, G: 132, B: 254, A: 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(6, 11, 10, 12), image.NewUniform(color.RGBA{R: 17, G: 19, B: 23, A: 255}), image.Point{}, draw.Src)
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// fitWindowBounds keeps a restored window inside the primary display's work
// area. StateKey remembers a position that may no longer exist (a smaller
// screen, or a monitor that is gone), and the default size can exceed a
// high-DPI laptop, leaving the title strip or the composer off-screen.
func fitWindowBounds(b mygo.Rectangle) mygo.Rectangle {
	display := mygo.Screen.PrimaryDisplay()
	area := display.WorkArea
	if area.Width <= 0 || area.Height <= 0 {
		return b
	}
	// MyGo's Windows display query reports physical pixels while Bounds is in
	// DIPs. Convert the work area so a 125% laptop is not compared in two
	// units. Other platforms already report DIPs.
	if runtime.GOOS == "windows" && display.ScaleFactor > 1 {
		area.X = int(float64(area.X) / display.ScaleFactor)
		area.Y = int(float64(area.Y) / display.ScaleFactor)
		area.Width = int(float64(area.Width) / display.ScaleFactor)
		area.Height = int(float64(area.Height) / display.ScaleFactor)
	}
	const margin = 16
	maxW := max(area.Width-margin*2, 640)
	maxH := max(area.Height-margin*2, 560)
	if b.Width > maxW {
		b.Width = maxW
	}
	if b.Height > maxH {
		b.Height = maxH
	}
	// A restored window can sit mostly on screen with its left edge under the
	// bezel, as the old 1280x820 default did on this 125% laptop. If any edge
	// falls outside the work area, put the whole window back in the middle.
	if b.X < area.X || b.Y < area.Y ||
		b.X+b.Width > area.X+area.Width || b.Y+b.Height > area.Y+area.Height {
		b.X = area.X + (area.Width-b.Width)/2
		b.Y = area.Y + (area.Height-b.Height)/2
	}
	return b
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

	backendPort = chooseBackendPort()
	backendURL = "http://127.0.0.1:" + backendPort

	var err error
	backendRoot, nodeEntry, err = appPaths()
	if err != nil {
		alert("nova 无法启动", "找不到随应用安装的后端资源。\n\n"+err.Error())
		log.Fatal(err)
	}
	backendMu.Lock()
	backendCmd, err = startBackendLocked(backendRoot, nodeEntry)
	backendMu.Unlock()
	if err != nil {
		alert("nova 后端未能启动", "nova 需要 Node.js 24 或更新版本。\n\n"+
			"请安装 Node.js 后重新打开 nova；如果已安装，可以用 NOVA_NODE 指向 node.exe。\n\n"+err.Error())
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
			Page:      mygo.PageOptions{TrustedOrigins: []string{backendURL}, PreloadScript: "window.__novaDesktop = true;"},
			Width:     1280,
			Height:    820,
			MinWidth:  860,
			MinHeight: 600,
			StateKey:  "nova-main",
			// The page draws the single brand row and its own window buttons; the
			// native strip would repeat "nova" above it and waste a row.
			TitleBarStyle:     mygo.TitleBarHidden,
			TitleBarHeight:    44,
			HideWindowButtons: true,
			BackgroundColor:   "#fcfcfc",
		})

		if !win.IsMaximized() && !win.IsFullScreen() {
			current := win.Bounds()
			if fitted := fitWindowBounds(current); fitted != current {
				win.SetBounds(fitted)
			}
		}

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
		go watchConfig()
		_ = Status.Broadcast("nova desktop ready")
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
