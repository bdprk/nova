//go:build !windows

package main

import "os/exec"

// configureBackendCmd is a no-op off Windows; console windows are a Windows
// concern and the child inherits the parent's terminal elsewhere.
func configureBackendCmd(cmd *exec.Cmd) {}
