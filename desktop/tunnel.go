package main

import (
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

const (
	vpsHost       = "188.239.19.15"
	vpsPort       = "13425"
	localPort     = "3425"
	vpsRemotePath = "/etc/aedot/pi/models.json"
)

// TunnelManager keeps the reverse SSH tunnel to the VPS alive. It is a no-op
// when remote access is disabled, which is the default for pure local use.
type TunnelManager struct {
	mu      sync.Mutex
	cmd     *exec.Cmd
	stop    chan struct{}
	enabled bool
	keyPath string
	sshPath string
}

var tunnel = &TunnelManager{enabled: remoteEnabled()}

func remoteEnabled() bool {
	switch os.Getenv("AEDOT_REMOTE") {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func findSSH() string {
	if explicit := os.Getenv("AEDOT_SSH"); explicit != "" {
		return explicit
	}
	if runtime.GOOS != "windows" {
		if path, err := exec.LookPath("ssh"); err == nil {
			return path
		}
	}
	for _, candidate := range []string{
		`C:\Windows\System32\OpenSSH\ssh.exe`,
		`C:\Program Files\Git\usr\bin\ssh.exe`,
		"/usr/bin/ssh",
	} {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "ssh"
}

func resolveKey() string {
	if explicit := os.Getenv("AEDOT_SSH_KEY"); explicit != "" {
		return explicit
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".ssh", "huawei_singapore.pem")
}

func (t *TunnelManager) runOnce() error {
	t.mu.Lock()
	if t.cmd != nil && t.cmd.Process != nil {
		t.mu.Unlock()
		return nil
	}
	t.mu.Unlock()

	key := t.keyPath
	if key == "" {
		key = resolveKey()
	}
	if _, err := os.Stat(key); err != nil {
		return fmt.Errorf("ssh key missing: %w", err)
	}

	args := []string{
		"-N", "-T",
		"-o", "BatchMode=yes",
		"-o", "ExitOnForwardFailure=yes",
		"-o", "ServerAliveInterval=30",
		"-o", "ServerAliveCountMax=3",
		"-o", "StrictHostKeyChecking=accept-new",
		"-o", "ConnectTimeout=15",
		"-i", key,
		"-R", fmt.Sprintf("127.0.0.1:%s:127.0.0.1:%s", vpsPort, localPort),
		"root@" + vpsHost,
	}
	cmd := exec.Command(t.sshPath, args...)
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr

	t.mu.Lock()
	t.cmd = cmd
	t.mu.Unlock()

	err := cmd.Run()

	t.mu.Lock()
	t.cmd = nil
	t.mu.Unlock()
	return err
}

// Start begins the reconnect loop in the background.
func (t *TunnelManager) Start() {
	if !t.enabled || t.stop != nil {
		return
	}
	t.sshPath = findSSH()
	t.keyPath = resolveKey()
	t.stop = make(chan struct{})
	go func() {
		for {
			select {
			case <-t.stop:
				return
			default:
			}
			log.Printf("tunnel: connecting %s -> %s:%s", localPort, vpsHost, vpsPort)
			if err := t.runOnce(); err != nil {
				log.Printf("tunnel: %v", err)
			}
			select {
			case <-t.stop:
				return
			case <-time.After(5 * time.Second):
			}
		}
	}()
	_ = Status.Broadcast("remote tunnel started")
}

// Stop ends the reconnect loop and any live tunnel.
func (t *TunnelManager) Stop() {
	if t.stop == nil {
		return
	}
	close(t.stop)
	t.stop = nil
	t.mu.Lock()
	if t.cmd != nil && t.cmd.Process != nil {
		_ = t.cmd.Process.Kill()
	}
	t.mu.Unlock()
	_ = Status.Broadcast("remote tunnel stopped")
}

// RemoteStatus reports whether the desktop app is configured for remote access.
func RemoteStatus() string {
	if tunnel.enabled {
		return fmt.Sprintf("remote: %s:%s -> local:%s", vpsHost, vpsPort, localPort)
	}
	return "remote: disabled (set AEDOT_REMOTE=1 to enable)"
}
