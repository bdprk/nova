//go:build windows

package main

import (
	"os/exec"
	"syscall"
)

// CREATE_NO_WINDOW keeps the backend's console from appearing on Windows.
// The desktop app owns a WebView window; a second console window for the Node
// child serves no purpose and gets closed by the person, which the exit
// watcher then mistakes for a crash and restarts in a loop.
const createNoWindow = 0x08000000

func configureBackendCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindow}
}
