//go:build windows

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

const (
	processQueryLimitedInformation = 0x1000
	processStillActive             = 259
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	handle, err := syscall.OpenProcess(processQueryLimitedInformation, false, uint32(pid))
	if err != nil {
		return errors.Is(err, syscall.ERROR_ACCESS_DENIED)
	}
	defer syscall.CloseHandle(handle)

	var exitCode uint32
	if err := syscall.GetExitCodeProcess(handle, &exitCode); err != nil {
		return false
	}
	return exitCode == processStillActive
}

func execDevRunner(ctx context.Context, nodePath string, args []string, repoRoot string, env []string) error {
	cmd := exec.Command(nodePath, args...)
	cmd.Dir = repoRoot
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start %s: %w", nodePath, err)
	}

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- cmd.Wait()
	}()

	select {
	case err := <-waitCh:
		return err
	case <-ctx.Done():
		pid := cmd.Process.Pid
		_ = exec.Command("taskkill", "/T", "/PID", strconv.Itoa(pid)).Run()
		select {
		case err := <-waitCh:
			if err != nil {
				return err
			}
			return ctx.Err()
		case <-time.After(5 * time.Second):
			_ = exec.Command("taskkill", "/F", "/T", "/PID", strconv.Itoa(pid)).Run()
			_ = cmd.Process.Kill()
			err := <-waitCh
			if err != nil {
				return err
			}
			return ctx.Err()
		}
	}
}

func installVitePlus(ctx context.Context, env []string) error {
	if _, err := exec.LookPath("powershell"); err != nil {
		return fmt.Errorf("powershell is required to install Vite+ automatically: %w", err)
	}
	cmd := exec.CommandContext(
		ctx,
		"powershell",
		"-NoProfile",
		"-ExecutionPolicy",
		"Bypass",
		"-Command",
		"irm https://vite.plus/ps1 | iex",
	)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func shutdownSignals() []os.Signal {
	return []os.Signal{os.Interrupt, syscall.SIGTERM}
}
