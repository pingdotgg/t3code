//go:build unix

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"syscall"
)

func isProcessAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

func execDevRunner(_ context.Context, nodePath string, args []string, repoRoot string, env []string) error {
	if err := os.Chdir(repoRoot); err != nil {
		return fmt.Errorf("chdir to %s: %w", repoRoot, err)
	}
	// Preserve nodePath as argv[0] without resolving symlinks so Vite+'s shim
	// dispatches to the pinned Node runtime instead of acting as `vp`.
	argv := append([]string{nodePath}, args...)
	if err := syscall.Exec(nodePath, argv, env); err != nil {
		return fmt.Errorf("exec %s: %w", nodePath, err)
	}
	return nil
}

func installVitePlus(ctx context.Context, env []string) error {
	if _, err := exec.LookPath("curl"); err != nil {
		return fmt.Errorf("curl is required to install Vite+ automatically: %w", err)
	}
	if _, err := exec.LookPath("bash"); err != nil {
		return fmt.Errorf("bash is required to install Vite+ automatically: %w", err)
	}
	cmd := exec.CommandContext(ctx, "bash", "-c", "curl -fsSL https://vite.plus | bash")
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func shutdownSignals() []os.Signal {
	return []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP}
}
