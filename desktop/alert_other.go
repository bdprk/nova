//go:build !windows

package main

import "log"

// alert falls back to the log where a native message box is not available.
func alert(title, text string) {
	log.Printf("%s: %s", title, text)
}