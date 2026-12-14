package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"
)

const (
	monorepoPackageName = "@t3tools/monorepo"
	worktreePollDelay   = 500 * time.Millisecond
)

type cliOptions struct {
	repo                string
	checkOnly           bool
	setupOnly           bool
	dryRun              bool
	skipInstall         bool
	forceInstall        bool
	allowLockfileUpdate bool
	noAutoInstallVp     bool
	skipElectronCheck   bool
	initEnv             bool
	homeDir             string
	noSeed              bool
	help                bool
	passthroughArgs     []string
}

type rootManifest struct {
	Name           string `json:"name"`
	PackageManager string `json:"packageManager"`
	Engines        struct {
		Node string `json:"node"`
	} `json:"engines"`
	PnpmVersion string `json:"-"`
}

type logger struct {
	out io.Writer
	err io.Writer
}

func (l *logger) section(title string) {
	_, _ = fmt.Fprintf(l.out, "\n==> %s\n", title)
}

func (l *logger) ok(format string, args ...any) {
	_, _ = fmt.Fprintf(l.out, "  [ok]   "+format+"\n", args...)
}

func (l *logger) run(format string, args ...any) {
	_, _ = fmt.Fprintf(l.out, "  [run]  "+format+"\n", args...)
}

func (l *logger) warn(format string, args ...any) {
	_, _ = fmt.Fprintf(l.err, "  [warn] "+format+"\n", args...)
}

func (l *logger) skip(format string, args ...any) {
	_, _ = fmt.Fprintf(l.out, "  [skip] "+format+"\n", args...)
}

func (l *logger) fail(format string, args ...any) {
	_, _ = fmt.Fprintf(l.err, "  [fail] "+format+"\n", args...)
}

func (l *logger) info(format string, args ...any) {
	_, _ = fmt.Fprintf(l.out, "  "+format+"\n", args...)
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), shutdownSignals()...)
	defer stop()

	opts, err := parseCLIArgs(os.Args[1:])
	if err != nil {
		_, _ = fmt.Fprintf(os.Stderr, "Error: %v\n\n", err)
		printUsage(os.Stderr)
		os.Exit(2)
	}
	if opts.help {
		printUsage(os.Stdout)
		return
	}

	log := &logger{out: os.Stdout, err: os.Stderr}
	if err := run(ctx, opts, log); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			os.Exit(exitErr.ExitCode())
		}
		_, _ = fmt.Fprintf(os.Stderr, "\n[fail] %v\n", err)
		os.Exit(1)
	}
}

func printUsage(w io.Writer) {
	_, _ = fmt.Fprint(w, `Zero / T3 Code dev:desktop launcher (environment & dependency bootstrap)

Usage:
  ./scripts/dev-desktop.sh [options] [-- <dev-runner args...>]
  go run -C scripts/dev-desktop . [options] [-- <dev-runner args...>]

Options:
  --repo <path>             Repository root path (auto-detected if omitted)
  --check-only              Verify toolchain, OS prerequisites, deps, and Electron without modifying anything
  --setup-only              Configure environment and install/repair dependencies, then exit
  --dry-run                 Prepare environment/deps and run dev-runner with --dry-run (no Electron launch)
  --skip-install            Skip vp install even if lockfile/deps look stale
  --force-install           Force vp install and Electron runtime repair
  --allow-lockfile-update   Run 'vp i' without '--frozen-lockfile'
  --no-auto-install-vp      Do not auto-install Vite+ (vp) when missing
  --skip-electron-check     Skip Electron runtime verification/repair
  --init-env                Copy .env.example to .env if .env does not exist
  --home-dir <path>         Override T3 Code base directory (forwarded to dev-runner; state lives under <dir>/userdata, which must not be a live install)
  --no-seed                 Skip worktree database seeding (forwarded to dev-runner)
  -h, --help                Show this help

Examples:
  ./scripts/dev-desktop.sh
  ./scripts/dev-desktop.sh --check-only
  ./scripts/dev-desktop.sh --setup-only --init-env
  ./scripts/dev-desktop.sh --dry-run
  ./scripts/dev-desktop.sh -- --port 14773 --log-websocket-events
`)
}

func parseCLIArgs(args []string) (cliOptions, error) {
	var opts cliOptions
	flagArgs := args
	for i, arg := range args {
		if arg == "--" {
			flagArgs = args[:i]
			opts.passthroughArgs = append([]string(nil), args[i+1:]...)
			break
		}
	}

	fs := flag.NewFlagSet("dev-desktop", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.Usage = func() {}

	fs.StringVar(&opts.repo, "repo", "", "")
	fs.BoolVar(&opts.checkOnly, "check-only", false, "")
	fs.BoolVar(&opts.setupOnly, "setup-only", false, "")
	fs.BoolVar(&opts.dryRun, "dry-run", false, "")
	fs.BoolVar(&opts.skipInstall, "skip-install", false, "")
	fs.BoolVar(&opts.forceInstall, "force-install", false, "")
	fs.BoolVar(&opts.allowLockfileUpdate, "allow-lockfile-update", false, "")
	fs.BoolVar(&opts.noAutoInstallVp, "no-auto-install-vp", false, "")
	fs.BoolVar(&opts.skipElectronCheck, "skip-electron-check", false, "")
	fs.BoolVar(&opts.initEnv, "init-env", false, "")
	fs.StringVar(&opts.homeDir, "home-dir", "", "")
	fs.BoolVar(&opts.noSeed, "no-seed", false, "")

	if err := fs.Parse(flagArgs); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return cliOptions{help: true}, nil
		}
		return cliOptions{}, err
	}
	if fs.NArg() > 0 {
		return cliOptions{}, fmt.Errorf(
			"unexpected positional argument %q (pass extra dev-runner arguments after `--`)",
			fs.Arg(0),
		)
	}
	if opts.checkOnly && opts.setupOnly {
		return cliOptions{}, errors.New("--check-only and --setup-only cannot be combined")
	}
	if opts.skipInstall && opts.forceInstall {
		return cliOptions{}, errors.New("--skip-install and --force-install cannot be combined")
	}
	return opts, nil
}

func run(ctx context.Context, opts cliOptions, log *logger) error {
	log.section("1. Repository & safety checks")
	repoRoot, err := resolveRepository(opts.repo)
	if err != nil {
		return err
	}
	log.ok("repository root: %s", repoRoot)

	manifest, err := parseRootManifest(repoRoot)
	if err != nil {
		return err
	}
	log.ok("manifest: node=%s pnpm=%s", manifest.Engines.Node, manifest.PnpmVersion)

	userHome, err := os.UserHomeDir()
	if err != nil {
		log.warn("could not determine user home directory: %v", err)
	}
	if err := validateAllT3Homes(opts, os.Getenv("ZERO_HOME"), userHome, repoRoot); err != nil {
		return err
	}
	log.ok("state isolation verified (never pointing at live userdata)")

	var checkFailures []string
	recordFailure := func(msg string) {
		checkFailures = append(checkFailures, msg)
		log.fail("%s", msg)
	}

	log.section("2. Toolchain & environment")
	cargoBinDir := resolveCargoBinDir(userHome)
	vpPath, vpBinDir, vpFallbackDir, vpFound := resolveVitePlus(os.Environ(), userHome, runtime.GOOS)
	childEnv := buildChildEnv(os.Environ(), vpBinDir, vpFallbackDir, cargoBinDir)

	if !vpFound {
		hint := "curl -fsSL https://vite.plus | bash"
		if runtime.GOOS == "windows" {
			hint = "irm https://vite.plus/ps1 | iex"
		}
		if opts.checkOnly || opts.noAutoInstallVp {
			recordFailure(fmt.Sprintf("Vite+ (vp) not found on PATH; install with: %s", hint))
		} else {
			log.run("Vite+ (vp) not found; installing Vite+...")
			if err := installVitePlus(ctx, childEnv); err != nil {
				return fmt.Errorf("auto-install Vite+ failed (manual install: %s): %w", hint, err)
			}
			vpPath, vpBinDir, vpFallbackDir, vpFound = resolveVitePlus(os.Environ(), userHome, runtime.GOOS)
			if !vpFound {
				return fmt.Errorf("Vite+ installer completed but `vp` was still not found; install manually (%s) and ensure its bin dir is in PATH", hint)
			}
			childEnv = buildChildEnv(os.Environ(), vpBinDir, vpFallbackDir, cargoBinDir)
		}
	}

	var nodePath string
	if vpFound {
		vpVer, err := runVersionProbe(ctx, vpPath, []string{"--version"}, repoRoot, childEnv)
		if err != nil {
			msg := fmt.Sprintf("vp --version failed (%s): %v", vpPath, err)
			if opts.checkOnly {
				recordFailure(msg)
			} else {
				return errors.New(msg)
			}
		} else {
			log.ok("vp: %s (%s)", summarizeVpVersion(vpVer), vpPath)
		}

		var nodeErr error
		nodePath, nodeErr = resolveNodeBinary(childEnv, vpBinDir, runtime.GOOS)
		if nodeErr != nil {
			if opts.checkOnly {
				recordFailure(nodeErr.Error())
			} else {
				return nodeErr
			}
		} else {
			nodeVerOut, err := runVersionProbe(ctx, nodePath, []string{"-v"}, repoRoot, childEnv)
			if err != nil {
				msg := fmt.Sprintf("node -v failed (%s): %v", nodePath, err)
				if opts.checkOnly {
					recordFailure(msg)
				} else {
					return errors.New(msg)
				}
			} else {
				actualNode := normalizeVersion(nodeVerOut)
				if manifest.Engines.Node != "" && actualNode != manifest.Engines.Node {
					log.warn("node %s (%s) differs from engines.node %s", actualNode, nodePath, manifest.Engines.Node)
				} else {
					log.ok("node: v%s (%s)", actualNode, nodePath)
				}
			}

			pnpmPath, pnpmFound := findCommandInEnv("pnpm", childEnv, runtime.GOOS)
			if !pnpmFound && vpPath != "" {
				pnpmPath = vpPath
				pnpmFound = true
			}
			if pnpmFound {
				pnpmArgs := []string{"-v"}
				if pnpmPath == vpPath {
					pnpmArgs = []string{"pnpm", "-v"}
				}
				pnpmVerOut, err := runVersionProbe(ctx, pnpmPath, pnpmArgs, repoRoot, childEnv)
				if err != nil {
					msg := fmt.Sprintf("pnpm -v failed: %v", err)
					if opts.checkOnly {
						recordFailure(msg)
					} else {
						return errors.New(msg)
					}
				} else {
					actualPnpm := strings.TrimSpace(pnpmVerOut)
					if manifest.PnpmVersion != "" && actualPnpm != manifest.PnpmVersion {
						log.warn("pnpm %s differs from packageManager pnpm@%s", actualPnpm, manifest.PnpmVersion)
					} else {
						log.ok("pnpm: %s (%s)", actualPnpm, pnpmPath)
					}
				}
			}
		}
	}

	log.section("3. Platform prerequisites (" + runtime.GOOS + "/" + runtime.GOARCH + ")")
	if err := checkPlatformPrerequisites(ctx, runtime.GOOS, childEnv, log); err != nil {
		if opts.checkOnly {
			recordFailure(err.Error())
		} else {
			return err
		}
	}

	if err := setupOptionalEnvFile(ctx, repoRoot, opts.initEnv, opts.checkOnly, log); err != nil {
		if opts.checkOnly {
			recordFailure(err.Error())
		} else {
			return err
		}
	}

	log.section("4. Worktree setup & dependencies")
	if err := waitForWorktreeSetup(ctx, repoRoot, opts.checkOnly, worktreePollDelay, isProcessAlive, func(format string, args ...any) {
		log.info(format, args...)
	}); err != nil {
		if opts.checkOnly {
			recordFailure(err.Error())
		} else {
			return err
		}
	}

	if fileExists(filepath.Join(repoRoot, ".zero", "setup-failed")) {
		log.warn("previous background worktree setup recorded .zero/setup-failed; re-verifying dependencies")
	}

	needsInstall, reason, fingerprint, err := checkDependencyState(repoRoot)
	if err != nil {
		return err
	}
	stampPath := filepath.Join(repoRoot, ".zero", "caches", "dev-desktop-deps.sha256")

	switch {
	case opts.skipInstall:
		if needsInstall {
			log.warn("skipping vp install despite dependency state (%s)", reason)
		} else {
			log.skip("skipping dependency check/install (--skip-install)")
		}
	case opts.checkOnly:
		if needsInstall {
			recordFailure(fmt.Sprintf("dependencies require install (%s); run `./scripts/dev-desktop.sh --setup-only` or `vp i`", reason))
		} else {
			log.ok("workspace dependencies look up to date")
		}
	default:
		if opts.forceInstall || needsInstall {
			installReason := reason
			if opts.forceInstall && installReason == "" {
				installReason = "--force-install requested"
			}
			installArgs := []string{"install", "--frozen-lockfile"}
			if opts.allowLockfileUpdate {
				installArgs = []string{"install"}
			}
			log.run("running `vp %s` (%s)...", strings.Join(installArgs, " "), installReason)
			if err := runInteractive(ctx, vpPath, installArgs, repoRoot, childEnv); err != nil {
				if !opts.allowLockfileUpdate {
					log.info("hint: if pnpm-lock.yaml needs updating, rerun with --allow-lockfile-update or run `vp i` manually")
				}
				return fmt.Errorf("dependency installation failed: %w", err)
			}
			if updatedFP, fpErr := computeDepsFingerprint(repoRoot); fpErr == nil {
				fingerprint = updatedFP
			}
			if err := writeStamp(stampPath, fingerprint); err != nil {
				log.warn("could not write dependency stamp %s: %v", stampPath, err)
			}
			log.ok("dependencies installed")
		} else {
			log.ok("workspace dependencies up to date")
			if !opts.dryRun && !fileExists(stampPath) && fingerprint != "" {
				if err := writeStamp(stampPath, fingerprint); err != nil {
					log.warn("could not write dependency stamp %s: %v", stampPath, err)
				}
			}
		}
	}

	log.section("5. Electron runtime")
	switch {
	case opts.skipElectronCheck:
		log.skip("skipping Electron runtime check (--skip-electron-check)")
	case opts.checkOnly:
		ok, detail := checkElectronRuntimePresent(repoRoot, runtime.GOOS)
		if !ok {
			recordFailure(fmt.Sprintf("Electron runtime incomplete or missing (%s); run `node apps/desktop/scripts/ensure-electron-runtime.mjs`", detail))
		} else {
			log.ok("Electron runtime present: %s", detail)
		}
	case opts.dryRun:
		ok, detail := checkElectronRuntimePresent(repoRoot, runtime.GOOS)
		if !ok {
			log.warn("Electron runtime not present yet (%s); a normal launch will download/repair it", detail)
		} else {
			log.ok("Electron runtime present: %s", detail)
		}
	default:
		ensureScript := filepath.Join(repoRoot, "apps", "desktop", "scripts", "ensure-electron-runtime.mjs")
		if !fileExists(ensureScript) {
			return fmt.Errorf("Electron runtime repair script missing: %s", ensureScript)
		}
		if nodePath == "" {
			return errors.New("Node binary not available to verify Electron runtime")
		}
		log.run("verifying Electron runtime via ensure-electron-runtime.mjs...")
		if err := runInteractive(ctx, nodePath, []string{ensureScript}, repoRoot, childEnv); err != nil {
			return fmt.Errorf("Electron runtime setup failed: %w", err)
		}
		log.ok("Electron runtime ready")
	}

	if opts.checkOnly {
		log.section("Check summary")
		if len(checkFailures) > 0 {
			return fmt.Errorf("%d check(s) failed", len(checkFailures))
		}
		log.ok("all dev:desktop environment checks passed")
		return nil
	}

	if opts.setupOnly {
		log.section("Setup complete")
		log.ok("environment and dependencies are ready for dev:desktop")
		return nil
	}

	if nodePath == "" {
		return errors.New("Node binary could not be resolved to launch dev-runner.ts")
	}

	runnerScript := filepath.Join(repoRoot, "scripts", "dev-runner.ts")
	runnerArgs := []string{runnerScript, "dev:desktop"}
	if opts.dryRun {
		runnerArgs = append(runnerArgs, "--dry-run")
	}
	if opts.homeDir != "" {
		runnerArgs = append(runnerArgs, "--home-dir", opts.homeDir)
	}
	if opts.noSeed {
		runnerArgs = append(runnerArgs, "--no-seed")
	}
	runnerArgs = append(runnerArgs, opts.passthroughArgs...)

	log.section("6. Launching dev:desktop")
	log.run("%s %s", nodePath, strings.Join(runnerArgs, " "))
	return execDevRunner(ctx, nodePath, runnerArgs, repoRoot, childEnv)
}

func resolveRepository(explicitRepo string) (string, error) {
	if explicitRepo != "" {
		return findRepoRoot(explicitRepo)
	}
	var candidates []string
	if cwd, err := os.Getwd(); err == nil {
		candidates = append(candidates, cwd)
	}
	if _, file, _, ok := runtime.Caller(0); ok {
		candidates = append(candidates, filepath.Dir(file))
	}
	return findRepoRoot(candidates...)
}

func findRepoRoot(startDirs ...string) (string, error) {
	for _, start := range startDirs {
		if strings.TrimSpace(start) == "" {
			continue
		}
		abs, err := filepath.Abs(start)
		if err != nil {
			continue
		}
		dir := filepath.Clean(abs)
		for {
			if isMonorepoRoot(dir) {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "", fmt.Errorf("could not locate %s repository root (missing package.json or scripts/dev-runner.ts)", monorepoPackageName)
}

func isMonorepoRoot(dir string) bool {
	pkgPath := filepath.Join(dir, "package.json")
	runnerPath := filepath.Join(dir, "scripts", "dev-runner.ts")
	if !fileExists(pkgPath) || !fileExists(runnerPath) {
		return false
	}
	m, err := parseRootManifest(dir)
	return err == nil && m.Name == monorepoPackageName
}

func parseRootManifest(repoRoot string) (rootManifest, error) {
	pkgPath := filepath.Join(repoRoot, "package.json")
	data, err := os.ReadFile(pkgPath)
	if err != nil {
		return rootManifest{}, fmt.Errorf("read %s: %w", pkgPath, err)
	}
	var m rootManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return rootManifest{}, fmt.Errorf("parse %s: %w", pkgPath, err)
	}
	if rest, ok := strings.CutPrefix(strings.TrimSpace(m.PackageManager), "pnpm@"); ok {
		m.PnpmVersion = strings.SplitN(rest, "+", 2)[0]
	}
	return m, nil
}

func validateAllT3Homes(opts cliOptions, envT3Home, userHome, repoRoot string) error {
	if err := validateSafeT3Home(opts.homeDir, userHome, repoRoot); err != nil {
		return fmt.Errorf("invalid --home-dir: %w", err)
	}
	for _, argVal := range extractHomeDirArgs(opts.passthroughArgs) {
		if err := validateSafeT3Home(argVal, userHome, repoRoot); err != nil {
			return fmt.Errorf("invalid --home-dir in passthrough args: %w", err)
		}
	}
	if err := validateSafeT3Home(envT3Home, userHome, repoRoot); err != nil {
		return fmt.Errorf("invalid ZERO_HOME: %w", err)
	}
	return nil
}

func extractHomeDirArgs(args []string) []string {
	var values []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--home-dir" || arg == "-home-dir" {
			if i+1 < len(args) {
				values = append(values, args[i+1])
				i++
			}
			continue
		}
		if val, ok := strings.CutPrefix(arg, "--home-dir="); ok {
			values = append(values, val)
		} else if val, ok := strings.CutPrefix(arg, "-home-dir="); ok {
			values = append(values, val)
		}
	}
	return values
}

func validateSafeT3Home(candidate, userHome, repoRoot string) error {
	trimmed := strings.TrimSpace(candidate)
	if trimmed == "" || userHome == "" {
		return nil
	}

	expanded, err := expandHomePath(trimmed, userHome)
	if err != nil {
		return err
	}
	if !filepath.IsAbs(expanded) && repoRoot != "" {
		expanded = filepath.Join(repoRoot, expanded)
	}
	absCandidate, err := filepath.Abs(expanded)
	if err != nil {
		return fmt.Errorf("resolve path %q: %w", candidate, err)
	}
	absCandidate = filepath.Clean(absCandidate)

	absHome, err := filepath.Abs(userHome)
	if err != nil {
		return fmt.Errorf("resolve user home %q: %w", userHome, err)
	}
	absHome = filepath.Clean(absHome)

	caseInsensitive := runtime.GOOS == "windows" || runtime.GOOS == "darwin"
	// dev-runner redirects an exact ~/.zero match (case-sensitive ===) to ~/.zero/dev.
	if absCandidate == filepath.Join(absHome, ".zero") {
		return nil
	}

	// dev-runner stores an explicit base directory's state in <base>/userdata.
	effective := filepath.Join(absCandidate, "userdata")
	for _, name := range []string{".t3", ".zero"} {
		live := filepath.Join(absHome, name, "userdata")
		realLive := resolveExistingPath(live)
		for _, probe := range []string{absCandidate, effective} {
			if isSameOrSubpath(probe, live, caseInsensitive) {
				return fmt.Errorf(
					"refusing to target live database directory %q (state would resolve under %q)",
					candidate,
					live,
				)
			}
			if isSameOrSubpath(resolveExistingPath(probe), realLive, caseInsensitive) {
				return fmt.Errorf(
					"refusing to target live database directory %q (symlink resolves under %q)",
					candidate,
					live,
				)
			}
		}
	}
	return nil
}

// resolveExistingPath resolves symlinks in the longest existing prefix of p,
// so a path that does not exist yet still resolves through linked parents.
func resolveExistingPath(p string) string {
	p = filepath.Clean(p)
	var tail []string
	for cur := p; ; {
		if real, err := filepath.EvalSymlinks(cur); err == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				real = filepath.Join(real, tail[i])
			}
			return filepath.Clean(real)
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return p
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
}

func expandHomePath(p, userHome string) (string, error) {
	if p == "~" {
		if userHome == "" {
			return "", errors.New("cannot expand ~ without home directory")
		}
		return userHome, nil
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		if userHome == "" {
			return "", errors.New("cannot expand ~ without home directory")
		}
		return filepath.Join(userHome, p[2:]), nil
	}
	return p, nil
}

func isSameOrSubpath(candidate, base string, caseInsensitive bool) bool {
	prefix := base + string(os.PathSeparator)
	if caseInsensitive {
		return strings.EqualFold(candidate, base) ||
			(len(candidate) >= len(prefix) && strings.EqualFold(candidate[:len(prefix)], prefix))
	}
	return candidate == base || strings.HasPrefix(candidate, prefix)
}

func buildChildEnv(baseEnv []string, vitePlusBinDir, vitePlusFallbackDir, cargoBinDir string) []string {
	var prepend []string
	if strings.TrimSpace(vitePlusBinDir) != "" {
		prepend = append(prepend, filepath.Clean(vitePlusBinDir))
	}
	var appendDirs []string
	if strings.TrimSpace(vitePlusFallbackDir) != "" && dirExists(vitePlusFallbackDir) {
		appendDirs = append(appendDirs, filepath.Clean(vitePlusFallbackDir))
	}
	if strings.TrimSpace(cargoBinDir) != "" && dirExists(cargoBinDir) {
		appendDirs = append(appendDirs, filepath.Clean(cargoBinDir))
	}

	caseInsensitive := runtime.GOOS == "windows"
	pathKey := "PATH"
	existingPath := ""
	out := make([]string, 0, len(baseEnv)+1)

	for _, entry := range baseEnv {
		key, val, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if envKeyEquals(key, "ELECTRON_RUN_AS_NODE", caseInsensitive) ||
			envKeyEquals(key, "VITE_HTTP_URL", caseInsensitive) ||
			envKeyEquals(key, "VITE_WS_URL", caseInsensitive) {
			continue
		}
		if envKeyEquals(key, "PATH", caseInsensitive) {
			pathKey = key
			existingPath = val
			continue
		}
		out = append(out, entry)
	}

	newPath := updatePathEnv(existingPath, prepend, appendDirs, os.PathListSeparator, caseInsensitive)
	if newPath != "" || existingPath != "" {
		out = append(out, pathKey+"="+newPath)
	}
	return out
}

func envKeyEquals(a, b string, caseInsensitive bool) bool {
	if caseInsensitive {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func updatePathEnv(existingPath string, prepend, appendDirs []string, sep rune, caseInsensitive bool) string {
	seen := make(map[string]struct{})
	var result []string
	add := func(dir string) {
		dir = strings.TrimSpace(dir)
		if dir == "" {
			return
		}
		cleaned := filepath.Clean(dir)
		norm := cleaned
		if caseInsensitive {
			norm = strings.ToLower(norm)
		}
		if _, ok := seen[norm]; ok {
			return
		}
		seen[norm] = struct{}{}
		result = append(result, cleaned)
	}

	for _, d := range prepend {
		add(d)
	}
	for _, d := range strings.Split(existingPath, string(sep)) {
		add(d)
	}
	for _, d := range appendDirs {
		add(d)
	}
	return strings.Join(result, string(sep))
}

func candidateVitePlusBinDirs(userHome, goos string) (binDirs []string, fallbackDirs []string) {
	if goos == "windows" {
		if userHome != "" {
			binDirs = append(binDirs, filepath.Join(userHome, ".local", "share", "vite-plus", "bin"))
		}
		if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
			binDirs = append(binDirs, filepath.Join(localAppData, "vite-plus", "bin"))
		}
		if userHome != "" {
			binDirs = append(binDirs, filepath.Join(userHome, ".vite-plus", "bin"))
			fallbackDirs = append(fallbackDirs, filepath.Join(userHome, ".local", "share", "vite-plus", "fallback-bin"))
		}
		return binDirs, fallbackDirs
	}
	if userHome != "" {
		binDirs = append(binDirs,
			filepath.Join(userHome, ".local", "share", "vite-plus", "bin"),
			filepath.Join(userHome, ".vite-plus", "bin"),
		)
		fallbackDirs = append(fallbackDirs, filepath.Join(userHome, ".local", "share", "vite-plus", "fallback-bin"))
	}
	return binDirs, fallbackDirs
}

func resolveVitePlus(baseEnv []string, userHome, goos string) (vpPath, binDir, fallbackDir string, found bool) {
	vpName := "vp"
	if goos == "windows" {
		vpName = "vp.exe"
	}
	binDirs, fallbackDirs := candidateVitePlusBinDirs(userHome, goos)
	for _, dir := range fallbackDirs {
		if dirExists(dir) {
			fallbackDir = dir
			break
		}
	}
	for _, dir := range binDirs {
		candidate := filepath.Join(dir, vpName)
		if isExecutableFile(candidate, goos) {
			return candidate, dir, fallbackDir, true
		}
	}
	if p, ok := findCommandInEnv("vp", baseEnv, goos); ok {
		return p, filepath.Dir(p), fallbackDir, true
	}
	return "", "", fallbackDir, false
}

func resolveNodeBinary(childEnv []string, vpBinDir, goos string) (string, error) {
	nodeName := "node"
	if goos == "windows" {
		nodeName = "node.exe"
	}
	if vpBinDir != "" {
		candidate := filepath.Join(vpBinDir, nodeName)
		if isExecutableFile(candidate, goos) {
			return candidate, nil
		}
	}
	if p, ok := findCommandInEnv("node", childEnv, goos); ok {
		return p, nil
	}
	return "", errors.New("Node.js binary not found (expected Vite+ managed `node` or `node` on PATH)")
}

func resolveCargoBinDir(userHome string) string {
	if cargoHome := strings.TrimSpace(os.Getenv("CARGO_HOME")); cargoHome != "" {
		return filepath.Join(cargoHome, "bin")
	}
	if userHome != "" {
		return filepath.Join(userHome, ".cargo", "bin")
	}
	return ""
}

func findCommandInEnv(name string, env []string, goos string) (string, bool) {
	caseInsensitive := goos == "windows"
	var pathVal, pathExtVal string
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if envKeyEquals(k, "PATH", caseInsensitive) {
			pathVal = v
		} else if caseInsensitive && envKeyEquals(k, "PATHEXT", true) {
			pathExtVal = v
		}
	}

	var exts []string
	if goos == "windows" {
		if filepath.Ext(name) != "" {
			exts = []string{""}
		} else {
			if pathExtVal == "" {
				pathExtVal = ".COM;.EXE;.BAT;.CMD"
			}
			for _, ext := range strings.Split(pathExtVal, ";") {
				if trimmed := strings.TrimSpace(ext); trimmed != "" {
					exts = append(exts, strings.ToLower(trimmed))
				}
			}
			exts = append(exts, "")
		}
	} else {
		exts = []string{""}
	}

	for _, dir := range strings.Split(pathVal, string(os.PathListSeparator)) {
		if dir == "" {
			continue
		}
		for _, ext := range exts {
			candidate := filepath.Join(dir, name+ext)
			if isExecutableFile(candidate, goos) {
				return candidate, true
			}
		}
	}
	return "", false
}

func isExecutableFile(path, goos string) bool {
	info, err := os.Stat(path)
	if err != nil || info.IsDir() {
		return false
	}
	if goos == "windows" {
		return true
	}
	return info.Mode().Perm()&0o111 != 0
}

func runVersionProbe(ctx context.Context, exe string, args []string, dir string, env []string) (string, error) {
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Dir = dir
	cmd.Env = env
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	// Inherit stderr so Vite+'s first-run Node/pnpm download progress stays visible.
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return "", err
	}
	return strings.TrimSpace(stdout.String()), nil
}

func runInteractive(ctx context.Context, exe string, args []string, dir string, env []string) error {
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

func summarizeVpVersion(raw string) string {
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "vp ") {
			return trimmed
		}
	}
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			return trimmed
		}
	}
	return raw
}

func normalizeVersion(raw string) string {
	return strings.TrimPrefix(strings.TrimSpace(raw), "v")
}

func checkPlatformPrerequisites(ctx context.Context, goos string, env []string, log *logger) error {
	switch goos {
	case "darwin":
		cmd := exec.CommandContext(ctx, "xcode-select", "-p")
		cmd.Env = env
		out, err := cmd.Output()
		if err != nil || strings.TrimSpace(string(out)) == "" {
			return errors.New("Xcode Command Line Tools are required on macOS (missing `xcode-select -p`); install with: xcode-select --install")
		}
		log.ok("Xcode Command Line Tools: %s", strings.TrimSpace(string(out)))

		codesignPath, ok := findCommandInEnv("codesign", env, goos)
		if !ok {
			return errors.New("`codesign` not found on PATH; install Xcode Command Line Tools (`xcode-select --install`)")
		}
		log.ok("codesign: %s", codesignPath)

		if cargoPath, ok := findCommandInEnv("cargo", env, goos); ok {
			log.ok("cargo (optional resource monitor): %s", cargoPath)
		} else {
			log.info("note: `cargo` not found; dev:desktop will start without process telemetry")
		}
		return nil

	case "linux":
		ccEnv := ""
		for _, entry := range env {
			if k, v, ok := strings.Cut(entry, "="); ok && k == "CC" {
				ccEnv = strings.TrimSpace(v)
				break
			}
		}
		var ccPath string
		var hasCC bool
		if ccEnv != "" {
			if filepath.IsAbs(ccEnv) && isExecutableFile(ccEnv, goos) {
				ccPath, hasCC = ccEnv, true
			} else {
				ccPath, hasCC = findCommandInEnv(ccEnv, env, goos)
			}
		} else {
			for _, candidate := range []string{"cc", "gcc", "clang"} {
				if p, ok := findCommandInEnv(candidate, env, goos); ok {
					ccPath, hasCC = p, true
					break
				}
			}
		}
		pkgConfigPath, hasPkgConfig := findCommandInEnv("pkg-config", env, goos)
		hasLibsecret := false
		if hasPkgConfig {
			pcCmd := exec.CommandContext(ctx, pkgConfigPath, "--exists", "libsecret-1")
			pcCmd.Env = env
			hasLibsecret = pcCmd.Run() == nil
		}
		if !hasCC || !hasPkgConfig || !hasLibsecret {
			var missing []string
			if !hasCC {
				missing = append(missing, "C compiler (cc/gcc/clang)")
			}
			if !hasPkgConfig {
				missing = append(missing, "pkg-config")
			} else if !hasLibsecret {
				missing = append(missing, "libsecret-1 development headers")
			}
			return fmt.Errorf(
				"missing Linux desktop prerequisites (%s). Install them first:\n"+
					"  Ubuntu/Debian: sudo apt-get install build-essential libsecret-1-dev pkg-config\n"+
					"  Fedora:        sudo dnf install gcc make libsecret-devel pkgconf-pkg-config\n"+
					"  Arch:          sudo pacman -S base-devel libsecret pkgconf",
				strings.Join(missing, ", "),
			)
		}
		log.ok("C compiler: %s", ccPath)
		log.ok("pkg-config + libsecret-1: %s", pkgConfigPath)

		if _, ok := findCommandInEnv("curl", env, goos); !ok {
			log.warn("`curl` not found (used as Electron download fallback)")
		}
		if _, ok := findCommandInEnv("python3", env, goos); !ok {
			log.warn("`python3` not found (used as Electron zip extraction fallback)")
		}
		if cargoPath, ok := findCommandInEnv("cargo", env, goos); ok {
			log.ok("cargo (optional resource monitor): %s", cargoPath)
		} else {
			log.info("note: `cargo` not found; dev:desktop will start without process telemetry")
		}
		return nil

	case "windows":
		if cargoPath, ok := findCommandInEnv("cargo", env, goos); ok {
			log.ok("cargo (optional resource monitor): %s", cargoPath)
		} else {
			log.info("note: `cargo` not found; dev:desktop will start without process telemetry")
		}
		if gitPath, ok := findCommandInEnv("git", env, goos); ok {
			cmd := exec.CommandContext(ctx, gitPath, "config", "--get", "core.longpaths")
			cmd.Env = env
			out, err := cmd.Output()
			if err != nil || strings.TrimSpace(string(out)) != "true" {
				log.warn("git core.longpaths is not enabled (`git config --global core.longpaths true` recommended on Windows)")
			} else {
				log.ok("git core.longpaths=true")
			}
		}
		return nil

	default:
		log.info("platform %s/%s: no custom native checks", goos, runtime.GOARCH)
		return nil
	}
}

func setupOptionalEnvFile(ctx context.Context, repoRoot string, initEnv, checkOnly bool, log *logger) error {
	envPath := filepath.Join(repoRoot, ".env")
	if _, err := os.Lstat(envPath); err == nil {
		log.ok(".env already exists")
		return nil
	}

	examplePath := filepath.Join(repoRoot, ".env.example")
	if initEnv && fileExists(examplePath) {
		if checkOnly {
			log.info("note: .env is absent (--init-env will copy .env.example)")
			return nil
		}
		data, err := os.ReadFile(examplePath)
		if err != nil {
			return fmt.Errorf("read %s: %w", examplePath, err)
		}
		if err := os.WriteFile(envPath, data, 0o644); err != nil {
			return fmt.Errorf("write %s: %w", envPath, err)
		}
		log.ok("initialized .env from .env.example")
		return nil
	}

	gitEntryPath := filepath.Join(repoRoot, ".git")
	gitInfo, err := os.Lstat(gitEntryPath)
	if err == nil && gitInfo.Mode().IsRegular() {
		mainRoot, resolveErr := resolveMainCheckoutRoot(ctx, repoRoot)
		if resolveErr == nil && mainRoot != "" && mainRoot != repoRoot {
			sourceEnv := filepath.Join(mainRoot, ".env")
			if srcInfo, statErr := os.Lstat(sourceEnv); statErr == nil && srcInfo.Mode().IsRegular() {
				if checkOnly {
					log.info("note: linked worktree .env can be linked from %s", sourceEnv)
					return nil
				}
				if err := os.Symlink(sourceEnv, envPath); err != nil {
					log.warn("could not symlink %s -> %s: %v", sourceEnv, envPath, err)
					return nil
				}
				log.ok("linked worktree .env -> %s", sourceEnv)
				return nil
			}
		}
	}

	log.info("note: no .env file (optional; pass --init-env to copy .env.example)")
	return nil
}

func resolveMainCheckoutRoot(ctx context.Context, repoRoot string) (string, error) {
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "--git-common-dir")
	cmd.Dir = repoRoot
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	commonDir := strings.TrimSpace(string(out))
	if commonDir == "" {
		return "", errors.New("empty git-common-dir")
	}
	if !filepath.IsAbs(commonDir) {
		commonDir = filepath.Join(repoRoot, commonDir)
	}
	return filepath.Dir(filepath.Clean(commonDir)), nil
}

func waitForWorktreeSetup(
	ctx context.Context,
	repoRoot string,
	checkOnly bool,
	pollInterval time.Duration,
	aliveFn func(int) bool,
	logf func(string, ...any),
) error {
	markerPath := filepath.Join(repoRoot, ".zero", "setup-running")
	readLivePid := func() (pid int, active bool) {
		data, err := os.ReadFile(markerPath)
		if err != nil {
			return 0, false
		}
		parsed, err := strconv.Atoi(strings.TrimSpace(string(data)))
		if err != nil || parsed <= 0 {
			return parsed, false
		}
		return parsed, aliveFn(parsed)
	}

	data, err := os.ReadFile(markerPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("read %s: %w", markerPath, err)
	}

	pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || !aliveFn(pid) {
		logf("ignoring stale worktree setup marker (%s)", markerPath)
		return nil
	}

	if checkOnly {
		return fmt.Errorf("worktree background setup (PID %d) is currently running (%s)", pid, markerPath)
	}

	logf("waiting for worktree setup (PID %d) to finish before checking dependencies...", pid)
	ticker := time.NewTicker(pollInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			if _, active := readLivePid(); !active {
				logf("worktree setup finished")
				return nil
			}
		}
	}
}

func computeDepsFingerprint(repoRoot string) (string, error) {
	files := []string{
		"pnpm-lock.yaml",
		"pnpm-workspace.yaml",
		"package.json",
	}
	h := sha256.New()
	for _, rel := range files {
		full := filepath.Join(repoRoot, rel)
		data, err := os.ReadFile(full)
		if err != nil {
			return "", fmt.Errorf("hash dependency input %s: %w", rel, err)
		}
		_, _ = h.Write([]byte(rel))
		_, _ = h.Write([]byte{0})
		_, _ = h.Write(data)
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func checkDependencyState(repoRoot string) (needsInstall bool, reason string, fingerprint string, err error) {
	fingerprint, fpErr := computeDepsFingerprint(repoRoot)

	requiredDirsOrFiles := []struct {
		rel string
		dir bool
	}{
		{rel: filepath.Join("node_modules", ".modules.yaml"), dir: false},
		{rel: filepath.Join("node_modules", ".pnpm", "lock.yaml"), dir: false},
		{rel: filepath.Join("apps", "desktop", "node_modules"), dir: true},
		{rel: filepath.Join("apps", "web", "node_modules"), dir: true},
		{rel: filepath.Join("apps", "server", "node_modules"), dir: true},
		{rel: filepath.Join("scripts", "node_modules"), dir: true},
	}

	for _, req := range requiredDirsOrFiles {
		full := filepath.Join(repoRoot, req.rel)
		info, statErr := os.Stat(full)
		if statErr != nil || (req.dir && !info.IsDir()) || (!req.dir && info.IsDir()) {
			return true, fmt.Sprintf("missing %s", filepath.ToSlash(req.rel)), fingerprint, fpErr
		}
	}

	if fpErr != nil {
		return false, "", "", fpErr
	}

	stampPath := filepath.Join(repoRoot, ".zero", "caches", "dev-desktop-deps.sha256")
	stampBytes, stampErr := os.ReadFile(stampPath)
	if stampErr == nil {
		if strings.TrimSpace(string(stampBytes)) == fingerprint {
			return false, "", fingerprint, nil
		}
		return true, "manifest/lockfile changed since last install", fingerprint, nil
	}
	if !errors.Is(stampErr, os.ErrNotExist) {
		return true, fmt.Sprintf("could not read stamp %s", stampPath), fingerprint, nil
	}

	modulesInfo, modErr := os.Stat(filepath.Join(repoRoot, "node_modules", ".modules.yaml"))
	if modErr != nil {
		return true, "cannot stat node_modules/.modules.yaml", fingerprint, nil
	}
	for _, lockRel := range []string{"pnpm-lock.yaml", "pnpm-workspace.yaml"} {
		info, statErr := os.Stat(filepath.Join(repoRoot, lockRel))
		if statErr == nil && info.ModTime().After(modulesInfo.ModTime()) {
			return true, "lockfile is newer than node_modules/.modules.yaml", fingerprint, nil
		}
	}

	return false, "", fingerprint, nil
}

func checkElectronRuntimePresent(repoRoot, goos string) (bool, string) {
	electronRoot := filepath.Join(repoRoot, "apps", "desktop", "node_modules", "electron")
	if !fileExists(filepath.Join(electronRoot, "package.json")) {
		return false, filepath.ToSlash(filepath.Join("apps", "desktop", "node_modules", "electron", "package.json"))
	}

	var required []string
	var primary string
	switch goos {
	case "darwin":
		primary = filepath.Join(electronRoot, "dist", "Electron.app", "Contents", "MacOS", "Electron")
		required = []string{
			primary,
			filepath.Join(electronRoot, "dist", "Electron.app", "Contents", "Info.plist"),
			filepath.Join(electronRoot, "dist", "Electron.app", "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework"),
		}
	case "linux":
		primary = filepath.Join(electronRoot, "dist", "electron")
		required = []string{primary}
	case "windows":
		primary = filepath.Join(electronRoot, "dist", "electron.exe")
		required = []string{primary}
	default:
		return false, fmt.Sprintf("unsupported platform %s", goos)
	}

	for _, p := range required {
		if !fileExists(p) {
			return false, p
		}
	}
	return true, primary
}

func writeStamp(path, value string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".tmp-stamp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := tmp.WriteString(value + "\n"); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func dirExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}
