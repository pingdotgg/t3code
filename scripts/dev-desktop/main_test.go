package main

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func createTestMonorepo(t *testing.T, root string) {
	t.Helper()
	writeTestFile(t, filepath.Join(root, "package.json"), `{
  "name": "@t3tools/monorepo",
  "engines": { "node": "26.14.0" },
  "packageManager": "pnpm@12.26.0"
}`)
	writeTestFile(t, filepath.Join(root, "scripts", "dev-runner.ts"), "// dev-runner stub\n")
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func TestFindRepoRoot(t *testing.T) {
	tmp := t.TempDir()
	repo := filepath.Join(tmp, "repo")
	createTestMonorepo(t, repo)

	nested := filepath.Join(repo, "apps", "desktop", "scripts")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}

	got, err := findRepoRoot(nested)
	if err != nil {
		t.Fatalf("findRepoRoot(nested) error: %v", err)
	}
	if got != repo {
		t.Fatalf("findRepoRoot(nested) = %q, want %q", got, repo)
	}

	outside := t.TempDir()
	if _, err := findRepoRoot(outside); err == nil {
		t.Fatal("findRepoRoot(outside) succeeded, want error")
	}
}

func TestParseRootManifest(t *testing.T) {
	repo := t.TempDir()
	createTestMonorepo(t, repo)

	m, err := parseRootManifest(repo)
	if err != nil {
		t.Fatalf("parseRootManifest error: %v", err)
	}
	if m.Name != "@t3tools/monorepo" {
		t.Fatalf("Name = %q, want @t3tools/monorepo", m.Name)
	}
	if m.Engines.Node != "26.14.0" {
		t.Fatalf("Engines.Node = %q, want 26.14.0", m.Engines.Node)
	}
	if m.PnpmVersion != "12.26.0" {
		t.Fatalf("PnpmVersion = %q, want 12.26.0", m.PnpmVersion)
	}
}

func TestValidateSafeT3Home(t *testing.T) {
	home := filepath.Join(t.TempDir(), "userhome")
	if err := os.MkdirAll(filepath.Join(home, ".t3", "userdata"), 0o755); err != nil {
		t.Fatalf("mkdir userdata: %v", err)
	}

	rejected := []string{
		"~/.t3/userdata",
		"~/.t3/userdata/",
		"~/.t3/userdata/nested",
		filepath.Join(home, ".t3", "userdata"),
		filepath.Join(home, ".t3", "userdata", "db"),
		"~/.t3",
		filepath.Join(home, ".t3"),
		filepath.Join(home, ".zero", "userdata"),
		filepath.Join(home, "nested", "..", ".t3"),
	}
	for _, candidate := range rejected {
		if err := validateSafeT3Home(candidate, home, ""); err == nil {
			t.Errorf("validateSafeT3Home(%q) = nil, want error", candidate)
		}
	}
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		if err := validateSafeT3Home("~/.ZERO", home, ""); err == nil {
			t.Errorf("validateSafeT3Home(\"~/.ZERO\") = nil, want error on case-insensitive OS")
		}
	}
	if err := validateSafeT3Home("../.t3", home, filepath.Join(home, "repo")); err == nil {
		t.Errorf("validateSafeT3Home(\"../.t3\") relative to repoRoot = nil, want error")
	}

	accepted := []string{
		"",
		"~/.t3/dev",
		"~/.zero",
		filepath.Join(home, "worktree", ".t3"),
		filepath.Join(t.TempDir(), "custom-home"),
	}
	for _, candidate := range accepted {
		if err := validateSafeT3Home(candidate, home, ""); err != nil {
			t.Errorf("validateSafeT3Home(%q) unexpected error: %v", candidate, err)
		}
	}
}

func TestValidateSafeT3HomeSymlink(t *testing.T) {
	root := t.TempDir()
	home := filepath.Join(root, "userhome")
	if err := os.MkdirAll(filepath.Join(home, ".t3", "userdata"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".zero", "userdata"), 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "alias")
	if err := os.Symlink(filepath.Join(home, ".t3"), link); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := validateSafeT3Home(link, home, ""); err == nil {
		t.Errorf("validateSafeT3Home(%q) = nil, want error", link)
	}
	zeroLink := filepath.Join(root, "zero-alias")
	if err := os.Symlink(filepath.Join(home, ".zero"), zeroLink); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if err := validateSafeT3Home(zeroLink, home, ""); err == nil {
		t.Errorf("validateSafeT3Home(%q) = nil, want error", zeroLink)
	}
}

func TestValidateAllT3Homes(t *testing.T) {
	home := filepath.Join(t.TempDir(), "userhome")
	live := filepath.Join(home, ".t3")
	cases := map[string]struct {
		opts cliOptions
		env  string
	}{
		"flag":        {opts: cliOptions{homeDir: live}},
		"passthrough": {opts: cliOptions{passthroughArgs: []string{"--home-dir=" + live}}},
		"ZERO_HOME":   {env: live},
	}
	for name, tc := range cases {
		if err := validateAllT3Homes(tc.opts, tc.env, home, ""); err == nil {
			t.Errorf("%s: want error for %q", name, live)
		}
	}
}

func TestBuildChildEnv(t *testing.T) {
	tmp := t.TempDir()
	vpBin := filepath.Join(tmp, "vp-bin")
	vpFallback := filepath.Join(tmp, "vp-fallback")
	cargoBin := filepath.Join(tmp, "cargo-bin")
	missingDir := filepath.Join(tmp, "does-not-exist")
	for _, dir := range []string{vpBin, vpFallback, cargoBin} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	sep := string(os.PathListSeparator)
	baseEnv := []string{
		"KEEP_ME=hello=world",
		"ELECTRON_RUN_AS_NODE=1",
		"VITE_HTTP_URL=http://127.0.0.1:9999",
		"VITE_WS_URL=ws://127.0.0.1:9999",
		"PATH=" + strings.Join([]string{"/usr/bin", vpBin, "/bin", "/usr/bin"}, sep),
	}

	got := buildChildEnv(baseEnv, vpBin, vpFallback, cargoBin)
	gotMap := make(map[string]string)
	for _, entry := range got {
		k, v, ok := strings.Cut(entry, "=")
		if ok {
			gotMap[k] = v
		}
	}

	for _, forbidden := range []string{"ELECTRON_RUN_AS_NODE", "VITE_HTTP_URL", "VITE_WS_URL"} {
		if _, exists := gotMap[forbidden]; exists {
			t.Errorf("buildChildEnv left %s in environment", forbidden)
		}
	}
	if gotMap["KEEP_ME"] != "hello=world" {
		t.Errorf("KEEP_ME = %q, want %q", gotMap["KEEP_ME"], "hello=world")
	}

	wantPath := strings.Join([]string{vpBin, "/usr/bin", "/bin", vpFallback, cargoBin}, sep)
	if runtime.GOOS == "windows" {
		wantPath = strings.Join([]string{vpBin, filepath.Clean("/usr/bin"), filepath.Clean("/bin"), vpFallback, cargoBin}, sep)
	}
	if gotMap["PATH"] != wantPath {
		t.Errorf("PATH = %q, want %q", gotMap["PATH"], wantPath)
	}

	gotMissing := buildChildEnv(baseEnv, vpBin, missingDir, missingDir)
	for _, entry := range gotMissing {
		if k, v, ok := strings.Cut(entry, "="); ok && k == "PATH" {
			if strings.Contains(v, missingDir) {
				t.Errorf("PATH unexpectedly included non-existent dir %q: %q", missingDir, v)
			}
		}
	}
}

func TestCheckDependencyState(t *testing.T) {
	setupHealthyRepo := func(t *testing.T) string {
		t.Helper()
		repo := t.TempDir()
		createTestMonorepo(t, repo)
		writeTestFile(t, filepath.Join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
		writeTestFile(t, filepath.Join(repo, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n")
		writeTestFile(t, filepath.Join(repo, "node_modules", ".modules.yaml"), "storeDir: /tmp/store\n")
		writeTestFile(t, filepath.Join(repo, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: '9.0'\n")
		for _, pkgDir := range []string{
			filepath.Join(repo, "apps", "desktop", "node_modules"),
			filepath.Join(repo, "apps", "web", "node_modules"),
			filepath.Join(repo, "apps", "server", "node_modules"),
			filepath.Join(repo, "scripts", "node_modules"),
		} {
			if err := os.MkdirAll(pkgDir, 0o755); err != nil {
				t.Fatalf("mkdir %s: %v", pkgDir, err)
			}
		}
		return repo
	}

	t.Run("missing required directory", func(t *testing.T) {
		repo := setupHealthyRepo(t)
		if err := os.RemoveAll(filepath.Join(repo, "apps", "desktop", "node_modules")); err != nil {
			t.Fatalf("remove desktop node_modules: %v", err)
		}
		needs, reason, _, err := checkDependencyState(repo)
		if err != nil {
			t.Fatalf("checkDependencyState error: %v", err)
		}
		if !needs {
			t.Fatal("needsInstall = false, want true")
		}
		if !strings.Contains(reason, "apps/desktop/node_modules") {
			t.Fatalf("reason = %q, want mention of apps/desktop/node_modules", reason)
		}
	})

	t.Run("fresh without stamp via mtime", func(t *testing.T) {
		repo := setupHealthyRepo(t)
		older := time.Now().Add(-2 * time.Hour)
		newer := time.Now().Add(-1 * time.Hour)
		_ = os.Chtimes(filepath.Join(repo, "pnpm-lock.yaml"), older, older)
		_ = os.Chtimes(filepath.Join(repo, "pnpm-workspace.yaml"), older, older)
		_ = os.Chtimes(filepath.Join(repo, "node_modules", ".modules.yaml"), newer, newer)

		needs, _, fp, err := checkDependencyState(repo)
		if err != nil {
			t.Fatalf("checkDependencyState error: %v", err)
		}
		if needs {
			t.Fatal("needsInstall = true, want false when .modules.yaml is newer")
		}
		if fp == "" {
			t.Fatal("fingerprint is empty")
		}
	})

	t.Run("stale without stamp via mtime", func(t *testing.T) {
		repo := setupHealthyRepo(t)
		older := time.Now().Add(-2 * time.Hour)
		newer := time.Now().Add(-1 * time.Hour)
		_ = os.Chtimes(filepath.Join(repo, "node_modules", ".modules.yaml"), older, older)
		_ = os.Chtimes(filepath.Join(repo, "pnpm-lock.yaml"), newer, newer)

		needs, reason, _, err := checkDependencyState(repo)
		if err != nil {
			t.Fatalf("checkDependencyState error: %v", err)
		}
		if !needs {
			t.Fatal("needsInstall = false, want true when lockfile is newer")
		}
		if reason == "" {
			t.Fatal("reason is empty")
		}
	})

	t.Run("matching and mismatched stamp hash", func(t *testing.T) {
		repo := setupHealthyRepo(t)
		fp, err := computeDepsFingerprint(repo)
		if err != nil {
			t.Fatalf("computeDepsFingerprint error: %v", err)
		}
		stampPath := filepath.Join(repo, ".zero", "caches", "dev-desktop-deps.sha256")
		if err := writeStamp(stampPath, fp); err != nil {
			t.Fatalf("writeStamp error: %v", err)
		}

		needs, _, _, err := checkDependencyState(repo)
		if err != nil {
			t.Fatalf("checkDependencyState error: %v", err)
		}
		if needs {
			t.Fatal("needsInstall = true with matching stamp, want false")
		}

		writeTestFile(t, filepath.Join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.1'\n")
		needs, reason, _, err := checkDependencyState(repo)
		if err != nil {
			t.Fatalf("checkDependencyState after change error: %v", err)
		}
		if !needs {
			t.Fatal("needsInstall = false after lockfile change, want true")
		}
		if !strings.Contains(reason, "changed") {
			t.Fatalf("reason = %q, want mention of change", reason)
		}
	})
}

func TestWaitForWorktreeSetup(t *testing.T) {
	noopLog := func(string, ...any) {}

	t.Run("no marker", func(t *testing.T) {
		repo := t.TempDir()
		err := waitForWorktreeSetup(context.Background(), repo, false, time.Millisecond, func(int) bool {
			return true
		}, noopLog)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("stale dead PID marker", func(t *testing.T) {
		repo := t.TempDir()
		writeTestFile(t, filepath.Join(repo, ".zero", "setup-running"), "999999\n")
		err := waitForWorktreeSetup(context.Background(), repo, false, time.Millisecond, func(int) bool {
			return false
		}, noopLog)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
	})

	t.Run("checkOnly fails when PID is alive", func(t *testing.T) {
		repo := t.TempDir()
		writeTestFile(t, filepath.Join(repo, ".zero", "setup-running"), "12345\n")
		err := waitForWorktreeSetup(context.Background(), repo, true, time.Millisecond, func(pid int) bool {
			return pid == 12345
		}, noopLog)
		if err == nil {
			t.Fatal("expected error in checkOnly mode when setup is running")
		}
	})

	t.Run("waits until marker disappears", func(t *testing.T) {
		repo := t.TempDir()
		marker := filepath.Join(repo, ".zero", "setup-running")
		writeTestFile(t, marker, "12345\n")

		var checks atomic.Int32
		aliveFn := func(pid int) bool {
			if pid != 12345 {
				return false
			}
			if checks.Add(1) >= 3 {
				_ = os.Remove(marker)
				return false
			}
			return true
		}

		err := waitForWorktreeSetup(context.Background(), repo, false, 2*time.Millisecond, aliveFn, noopLog)
		if err != nil {
			t.Fatalf("unexpected error waiting for setup: %v", err)
		}
	})

	t.Run("returns context error on cancellation", func(t *testing.T) {
		repo := t.TempDir()
		writeTestFile(t, filepath.Join(repo, ".zero", "setup-running"), "12345\n")
		ctx, cancel := context.WithCancel(context.Background())
		var checks atomic.Int32
		err := waitForWorktreeSetup(ctx, repo, false, 2*time.Millisecond, func(int) bool {
			if checks.Add(1) >= 2 {
				cancel()
			}
			return true
		}, noopLog)
		if err == nil {
			t.Fatal("expected context cancellation error, got nil")
		}
	})
}

func TestParseCLIArgs(t *testing.T) {
	opts, err := parseCLIArgs([]string{
		"--dry-run",
		"--init-env",
		"--home-dir", "/tmp/t3-dev",
		"--no-seed",
		"--",
		"--port", "14773",
		"--home-dir=/tmp/override",
	})
	if err != nil {
		t.Fatalf("parseCLIArgs error: %v", err)
	}
	if !opts.dryRun || !opts.initEnv || !opts.noSeed {
		t.Fatalf("unexpected bool options: %+v", opts)
	}
	if opts.homeDir != "/tmp/t3-dev" {
		t.Fatalf("homeDir = %q, want /tmp/t3-dev", opts.homeDir)
	}
	wantPass := []string{"--port", "14773", "--home-dir=/tmp/override"}
	if !reflect.DeepEqual(opts.passthroughArgs, wantPass) {
		t.Fatalf("passthroughArgs = %#v, want %#v", opts.passthroughArgs, wantPass)
	}

	gotHomes := extractHomeDirArgs([]string{"--port", "14773", "--home-dir=/tmp/a", "--home-dir", "/tmp/b"})
	wantHomes := []string{"/tmp/a", "/tmp/b"}
	if !reflect.DeepEqual(gotHomes, wantHomes) {
		t.Fatalf("extractHomeDirArgs = %#v, want %#v", gotHomes, wantHomes)
	}

	helpOpts, err := parseCLIArgs([]string{"--help"})
	if err != nil || !helpOpts.help {
		t.Fatalf("expected help=true without error, got opts=%+v err=%v", helpOpts, err)
	}

	if _, err := parseCLIArgs([]string{"--check-only", "--setup-only"}); err == nil {
		t.Fatal("expected error combining --check-only and --setup-only")
	}
	if _, err := parseCLIArgs([]string{"--skip-install", "--force-install"}); err == nil {
		t.Fatal("expected error combining --skip-install and --force-install")
	}
}
