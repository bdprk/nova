//go:build windows

package main

import (
	"syscall"
	"unsafe"
)

// alert shows a native message box when the window cannot open, typically
// because Node is missing or the bundled backend could not start. Without it
// a double-clicked app exits silently and the person has nothing to act on.
func alert(title, text string) {
	const mbIconError = 0x10
	titlePtr, _ := syscall.UTF16PtrFromString(title)
	textPtr, _ := syscall.UTF16PtrFromString(text)
	_, _, _ = syscall.NewLazyDLL("user32.dll").NewProc("MessageBoxW").Call(
		0,
		uintptr(unsafe.Pointer(textPtr)),
		uintptr(unsafe.Pointer(titlePtr)),
		mbIconError,
	)
}