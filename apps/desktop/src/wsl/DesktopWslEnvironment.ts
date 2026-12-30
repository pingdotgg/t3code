import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  cliArchiveFileName,
  cliReleaseAssetUrl,
} from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { buildRemoteNodeEnvScript } from "@t3tools/ssh/tunnel";
import { satisfiesSemverRange } from "@t3tools/shared/semver";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import { parseWslDistroList, type WslDistro } from "./wslPathParsing.ts";

const PROCESS_TERMINATE_GRACE = Duration.seconds(1);
const LIST_TIMEOUT = Duration.seconds(8);
// Booting a stopped distro needs more time than converting paths in a running one.
const PRE_WARM_TIMEOUT = Duration.seconds(30);
const WSLPATH_TIMEOUT = Duration.seconds(10);
const PROBE_TIMEOUT = Duration.seconds(10);
const TOOLCHAIN_TIMEOUT = Duration.seconds(10);
const BUILD_TIMEOUT = Duration.minutes(5);
const RUNTIME_INSTALL_TIMEOUT = Duration.minutes(2);
const RUNTIME_CHECKSUMS_SECONDS = 30;
// A longer download resumes on the next attempt.
const RUNTIME_DOWNLOAD_SECONDS = 240;
const RUNTIME_DOWNLOAD_TIMEOUT = Duration.minutes(6);
const RUNTIME_PRUNE_TIMEOUT = Duration.seconds(30);
const RUNTIME_INVALIDATE_TIMEOUT = Duration.seconds(15);
const USER_HOME_TIMEOUT = Duration.seconds(5);
const TOOLCHAIN_TRANSPORT_RETRY_LIMIT = 12;
const BUILD_TRANSPORT_RETRY_LIMIT = 2;

export interface EnsureWslNodePtyOptions {
  readonly nodeEngineRange?: string | null;
}

export interface WslRuntimeArchive {
  readonly windowsPath: string;
  readonly runtimeId: string;
  readonly sha256: string;
  readonly arch: string;
}

type WslDistroArch = "x64" | "arm64";

export interface WslRuntimeFailure {
  readonly ok: false;
  readonly reason: string;
  readonly retryable?: boolean;
  /** Set when the archive could not run because the distro has this other architecture. */
  readonly distroArch?: WslDistroArch;
}

export type PrepareWslRuntimeResult =
  | {
      readonly ok: true;
      readonly linuxAppRoot: string;
    }
  | WslRuntimeFailure;

export type EnsureWslNodePtyResult =
  | {
      readonly ok: true;
      readonly nodePath: string;
      readonly resolvedPath: string;
      readonly t3Home: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly fatal: boolean;
      readonly retryLimit?: number;
    };

export type ProbeWslRuntimeResult =
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly t3Home: string | null;
    }
  | WslRuntimeFailure;

export class DesktopWslDistroListError extends Schema.TaggedError<DesktopWslDistroListError>()(
  "DesktopWslDistroListError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

const isDesktopWslDistroListError = Schema.is(DesktopWslDistroListError);

export class DesktopWslEnvironment extends Context.Service<
  DesktopWslEnvironment,
  {
    // The startup check, read synchronously: it decides which primary this launch runs.
    readonly isAvailable: Effect.Effect<boolean>;
    // WSL can be uninstalled or installed while Desktop runs, and wsl.exe without WSL opens a
    // Windows install prompt. Ask this, which never runs wsl.exe, before anything that does.
    readonly recheckAvailability: Effect.Effect<boolean>;
    // UX-only best effort; health checks need probeDistros to distinguish failures from an empty installation.
    readonly listDistros: Effect.Effect<readonly WslDistro[]>;
    readonly probeDistros: Effect.Effect<readonly WslDistro[], DesktopWslDistroListError>;
    readonly preWarm: (distro: string | null) => Effect.Effect<void>;
    readonly windowsToWslPath: (
      distro: string | null,
      windowsPath: string,
    ) => Effect.Effect<Option.Option<string>, Cause.TimeoutError>;
    readonly getUserHome: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    // Use the distro IP to avoid unreliable wslhost localhost forwarding.
    readonly getDistroIp: (distro: string | null) => Effect.Effect<Option.Option<string>>;
    // A null t3Home means the distro's login shell has no absolute T3CODE_HOME, so ~/.t3 applies.
    readonly prepareRuntime: (
      distro: string | null,
      archive: WslRuntimeArchive,
      t3Home: string | null,
    ) => Effect.Effect<PrepareWslRuntimeResult>;
    readonly pruneRuntimes: (
      distro: string | null,
      runtimeId: string,
      t3Home: string | null,
    ) => Effect.Effect<void>;
    readonly probeRuntime: (distro: string | null) => Effect.Effect<ProbeWslRuntimeResult>;
    readonly ensureNodePty: (
      distro: string | null,
      linuxAppRoot: string,
      options?: EnsureWslNodePtyOptions,
    ) => Effect.Effect<EnsureWslNodePtyResult>;
  }
>()("@t3tools/desktop/wsl/DesktopWslEnvironment") {}

const buildDistroArgs = (distro: string | null): ReadonlyArray<string> =>
  distro ? ["-d", distro] : [];

const concatChunks = (arrays: ReadonlyArray<Uint8Array>): Uint8Array => {
  let totalLength = 0;
  for (const arr of arrays) totalLength += arr.byteLength;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
};

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8").decode(bytes);

interface WslRuntimeRelease {
  readonly version: string;
  readonly baseUrl: string | undefined;
}

interface ShellResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly transportFailure: "timeout" | "spawn" | "process" | null;
}

const TIMEOUT_RESULT: ShellResult = {
  exitCode: 124,
  stdout: "",
  stderr: "\n[timeout]",
  transportFailure: "timeout",
};

const formatWslShellTransportFailureReason = (
  failure: ShellResult["transportFailure"],
  subject = "Node.js",
): string | null => {
  switch (failure) {
    case "timeout":
      return `WSL backend preflight timed out while probing for ${subject}. WSL may be slow to start; retry, or check that the distro is healthy.`;
    case "spawn":
      return `WSL backend preflight could not start wsl.exe to probe for ${subject}. Check that WSL is installed and the distro is accessible.`;
    case "process":
      return `WSL backend preflight lost communication with wsl.exe while probing for ${subject}. Retry, or check that the distro is healthy.`;
    case null:
      return null;
  }
};

const buildWslNodeEnvPreamble = (
  nodeEngineRange?: string | null,
): string => `${buildRemoteNodeEnvScript({ nodeEngineRange: nodeEngineRange ?? null })}
ensure_remote_node_path || true
`;

// Linux exit codes stop at 255; wsl.exe reports its own service and VM errors as 0xFFFFFFFF.
const LINUX_MAX_EXIT_CODE = 255;

const runWslProcess = (
  args: ReadonlyArray<string>,
  stdin: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  timeout: Duration.Duration,
): Effect.Effect<ShellResult, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const spawner = ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make("wsl.exe", args, {
    stdin,
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGTERM",
    forceKillAfter: PROCESS_TERMINATE_GRACE,
  });

  return Effect.scoped(
    Effect.gen(function* () {
      const spawnerService = yield* spawner;
      const spawnResult = yield* spawnerService.spawn(command).pipe(
        Effect.match({
          onFailure: (error) => ({ _tag: "Failure", error }) as const,
          onSuccess: (handle) => ({ _tag: "Success", handle }) as const,
        }),
      );
      if (spawnResult._tag === "Failure") {
        return {
          exitCode: 127,
          stdout: "",
          stderr: `\n${spawnResult.error.message}`,
          transportFailure: "spawn",
        } satisfies ShellResult;
      }
      const handle = spawnResult.handle;
      // Drain both pipes concurrently to prevent node-gyp output from blocking the child.
      const [stdoutBytes, stderrBytes, exitCode] = yield* Effect.all(
        [Stream.runCollect(handle.stdout), Stream.runCollect(handle.stderr), handle.exitCode],
        { concurrency: "unbounded" },
      );
      return {
        exitCode: exitCode as unknown as number,
        stdout: decodeUtf8(concatChunks(stdoutBytes)),
        stderr: decodeUtf8(concatChunks(stderrBytes)),
        transportFailure: Number(exitCode) > LINUX_MAX_EXIT_CODE ? "process" : null,
      } satisfies ShellResult;
    }),
  ).pipe(
    Effect.timeoutOption(timeout),
    Effect.map(Option.getOrElse((): ShellResult => TIMEOUT_RESULT)),
    Effect.catch((error) =>
      Effect.succeed<ShellResult>({
        exitCode: 127,
        stdout: "",
        stderr: `\n${error.message}`,
        transportFailure: "process",
      }),
    ),
  );
};

// wsl.exe re-escaping mangles quotes inside bash -lc scripts.
const runWslShell = (
  distro: string | null,
  bashScript: string,
  timeout: Duration.Duration,
  options: {
    readonly nodeEngineRange?: string | null;
    readonly resolveNode?: boolean;
  } = {},
): Effect.Effect<ShellResult, never, ChildProcessSpawner.ChildProcessSpawner> => {
  const resolveNode = options.resolveNode !== false;
  return runWslProcess(
    resolveNode
      ? [...buildDistroArgs(distro), "--", "bash", "-l", "-s"]
      : [...buildDistroArgs(distro), "--exec", "sh", "-s"],
    Stream.encodeText(
      Stream.make(
        resolveNode
          ? `${buildWslNodeEnvPreamble(options.nodeEngineRange)}${bashScript}`
          : bashScript,
      ),
    ),
    timeout,
  );
};

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const WSL_RUNTIME_READY_MARKER = ".t3code-wsl-runtime-ready";
const WSL_RUNTIME_SELECTED_MARKER = ".t3code-wsl-runtime-selected";
const WSL_RUNTIME_SELECTION_GRACE_MINUTES = 5;
/** Under the runtime parent: a link to the runtime the backend last started, for the t3 command. */
export const WSL_RUNTIME_CURRENT_LINK = "current";

const sanitizeWslRuntimeId = (value: string): string => value.replace(/[^A-Za-z0-9._-]/g, "_");

const runtimeParentAssignment = (t3Home: string | null): string =>
  t3Home === null
    ? 'runtime_parent="$HOME/.t3/wsl-runtime"'
    : `runtime_parent=${shellQuote(`${t3Home}/wsl-runtime`)}`;

// A null archive path asks for a staging directory to copy the archive into, unless the cache is ready.
export const buildWslRuntimeInstallScript = (
  linuxArchivePath: string | null,
  runtimeId: string,
  archiveSha256: string,
  t3Home: string | null,
  archiveArch: string,
): string => {
  const safeRuntimeId = sanitizeWslRuntimeId(runtimeId);
  const readyCheck = [
    "set -eu",
    runtimeParentAssignment(t3Home),
    `runtime_root="$runtime_parent/${safeRuntimeId}"`,
    `ready_marker="$runtime_root/${WSL_RUNTIME_READY_MARKER}"`,
    "runtime_entry_runs() {",
    '  [ -x "$1/t3" ] && "$1/t3" --version >/dev/null',
    "}",
    // Hash the entry to detect a swapped or partially written executable, even if it still runs.
    "runtime_server_entry_digest() {",
    `  sha256sum "$1/t3" 2>/dev/null | cut -d ' ' -f 1`,
    "}",
    "runtime_is_ready() {",
    '  [ -f "$ready_marker" ] &&',
    '    runtime_entry_runs "$runtime_root" 2>/dev/null &&',
    `    recorded_entry_digest=$(tr -d '[:space:]' < "$ready_marker" 2>/dev/null) &&`,
    '    [ -n "$recorded_entry_digest" ] &&',
    '    [ "$recorded_entry_digest" = "$(runtime_server_entry_digest "$runtime_root")" ]',
    "}",
    "select_runtime() {",
    `  touch "$runtime_root/${WSL_RUNTIME_SELECTED_MARKER}"`,
    // A failed link only leaves the t3 command on the runtime before; startup goes on.
    `  ln -sfn ${shellQuote(safeRuntimeId)} "$runtime_parent/.current.tmp.$$" &&`,
    `    mv -Tf "$runtime_parent/.current.tmp.$$" "$runtime_parent/${WSL_RUNTIME_CURRENT_LINK}" || true`,
    "}",
    'mkdir -p "$runtime_parent"',
    `runtime_lock="$runtime_parent/.${safeRuntimeId}.install.lock"`,
    "trap 'exit 1' HUP INT TERM",
    'exec 9> "$runtime_lock"',
    "flock -x 9",
    "if runtime_is_ready; then",
    "  select_runtime",
    `  printf 'runtimeRoot:%s\\n' "$runtime_root"`,
    "  exit 0",
    "fi",
  ];
  if (linuxArchivePath === null) {
    return [
      ...readyCheck,
      // The .tmp. name lets pruning collect a stage orphaned by a crash.
      `archive_stage=$(mktemp -d "$runtime_parent/.${safeRuntimeId}.tmp.XXXXXX")`,
      `printf 'archiveStage:%s\\n' "$archive_stage"`,
    ].join("\n");
  }
  return [
    ...readyCheck,
    `archive_sha=$(sha256sum ${shellQuote(linuxArchivePath)} | cut -d ' ' -f 1)`,
    `if [ "$archive_sha" != ${shellQuote(archiveSha256)} ]; then`,
    `  printf 'WSL runtime archive does not match its recorded SHA-256 (expected %s, got %s)\\n' ${shellQuote(archiveSha256)} "$archive_sha" >&2`,
    "  exit 1",
    "fi",
    // Deletion can remove a live backend's lazy imports; check cmdline before rename preserves its old path.
    "runtime_in_use() {",
    // Without /proc, assume the runtime may still be in use.
    "  [ -d /proc/1 ] || return 0",
    '  grep -qF -- "$1/" /proc/[0-9]*/cmdline 2>/dev/null',
    "}",
    'if [ -e "$runtime_root" ]; then',
    '  if runtime_in_use "$runtime_root"; then',
    "    runtime_root_in_use=1",
    "  else",
    "    runtime_root_in_use=0",
    "  fi",
    `  runtime_stale=$(mktemp -d "$runtime_parent/.${safeRuntimeId}.stale.XXXXXX")`,
    '  rmdir "$runtime_stale"',
    '  if mv -T "$runtime_root" "$runtime_stale" 2>/dev/null; then',
    '    if [ "$runtime_root_in_use" = 1 ]; then',
    // Renaming keeps the directory's old mtime, so restart the cleanup clock.
    '      touch "$runtime_stale"',
    "    else",
    '      rm -rf "$runtime_stale"',
    "    fi",
    "  fi",
    "fi",
    `runtime_tmp=$(mktemp -d "$runtime_parent/.${safeRuntimeId}.tmp.XXXXXX")`,
    'cleanup_runtime_install() { rm -rf "$runtime_tmp"; }',
    "trap cleanup_runtime_install EXIT",
    `tar -xzf ${shellQuote(linuxArchivePath)} -C "$runtime_tmp" --strip-components=1`,
    'if ! runtime_entry_runs "$runtime_tmp"; then',
    // Checked only after a failed run, so distros that emulate the other architecture keep working.
    '  case "$(uname -m)" in',
    "    x86_64) distro_arch=x64 ;;",
    "    aarch64) distro_arch=arm64 ;;",
    `    *) distro_arch=${shellQuote(archiveArch)} ;;`,
    "  esac",
    `  if [ "$distro_arch" != ${shellQuote(archiveArch)} ]; then`,
    `    printf 'distroArch:%s\\n' "$distro_arch"`,
    "    exit 1",
    "  fi",
    "  printf 'WSL runtime archive does not contain a working t3 executable\\n' >&2",
    "  exit 1",
    "fi",
    'installed_entry_digest=$(runtime_server_entry_digest "$runtime_tmp")',
    'if [ -z "$installed_entry_digest" ]; then',
    "  printf 'Could not hash the WSL runtime server entry\\n' >&2",
    "  exit 1",
    "fi",
    `printf '%s\\n' "$installed_entry_digest" > "$runtime_tmp/${WSL_RUNTIME_READY_MARKER}"`,
    'if mv -T "$runtime_tmp" "$runtime_root" 2>/dev/null; then',
    "  :",
    "elif runtime_is_ready; then",
    '  rm -rf "$runtime_tmp"',
    "else",
    `  printf 'Could not promote WSL runtime cache at %s\\n' "$runtime_root" >&2`,
    "  exit 1",
    "fi",
    "select_runtime",
    `printf 'runtimeRoot:%s\\n' "$runtime_root"`,
  ].join("\n");
};

// Outside the exit codes curl and wget use.
const CHECKSUM_MISMATCH_EXIT_CODE = 200;

// Emulated x64 Windows apps bundle an x64 runtime, which an arm64 distro cannot run.
export const buildWslRuntimeDownloadScript = (input: {
  readonly runtimeId: string;
  readonly t3Home: string | null;
  readonly fileName: string;
  readonly archiveUrl: string;
  readonly checksumsUrl: string;
}): string => {
  const safeRuntimeId = sanitizeWslRuntimeId(input.runtimeId);
  return [
    "set -eu",
    runtimeParentAssignment(input.t3Home),
    // A fixed name lets the next attempt resume; .tmp. lets pruning collect an abandoned download.
    `download="$runtime_parent/.${safeRuntimeId}.tmp.download"`,
    'mkdir -p "$download"',
    "trap 'exit 1' HUP INT TERM",
    `exec 9> "$runtime_parent/.${safeRuntimeId}.install.lock"`,
    "flock -x 9",
    "fetch() {",
    "  if command -v curl >/dev/null 2>&1; then",
    '    curl -fsSL -C - --connect-timeout 30 --speed-limit 1 --speed-time 30 --max-time "$3" "$1" -o "$2"',
    "  elif command -v wget >/dev/null 2>&1; then",
    '    timeout "$3" wget -q -c --timeout=30 --tries=1 "$1" -O "$2"',
    "  else",
    "    printf 'The distro needs curl or wget.\\n' >&2",
    "    return 1",
    "  fi",
    "}",
    `archive="$download"/${shellQuote(input.fileName)}`,
    `checksums="$download/${CLI_RELEASE_CHECKSUMS_FILE}"`,
    'rm -f "$checksums"',
    `fetch ${shellQuote(input.checksumsUrl)} "$checksums" ${String(RUNTIME_CHECKSUMS_SECONDS)}`,
    `expected=$(grep -E ${shellQuote(` \\*?${input.fileName.replaceAll(".", "\\.")}$`)} "$checksums" | cut -d ' ' -f 1)`,
    `archive_digest() { sha256sum "$archive" 2>/dev/null | cut -d ' ' -f 1; }`,
    'if [ "$(archive_digest)" != "$expected" ]; then',
    `  fetch ${shellQuote(input.archiveUrl)} "$archive" ${String(RUNTIME_DOWNLOAD_SECONDS)} || {`,
    "    status=$?",
    // The server refused the request, so what is there cannot be resumed.
    '    case "$status" in 8 | 22 | 33) rm -f "$archive" ;; esac',
    "    exit 1",
    "  }",
    "fi",
    'if [ -z "$expected" ] || [ "$(archive_digest)" != "$expected" ]; then',
    '  rm -f "$archive"',
    `  printf 'Checksum mismatch for %s.\\n' ${shellQuote(input.fileName)} >&2`,
    `  exit ${String(CHECKSUM_MISMATCH_EXIT_CODE)}`,
    "fi",
    `printf 'archivePath:%s\\narchiveSha:%s\\n' "$archive" "$expected"`,
  ].join("\n");
};

// Two hours exceeds cold-install time while bounding orphan retention.
const ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES = 120;

export const buildWslRuntimePruneScript = (runtimeId: string, t3Home: string | null): string => {
  const safeRuntimeId = sanitizeWslRuntimeId(runtimeId);
  return [
    "set -eu",
    runtimeParentAssignment(t3Home),
    `current_runtime="$runtime_parent/${safeRuntimeId}"`,
    '[ -d "$runtime_parent" ] || exit 0',
    // Serialize pruning so backends cannot select and delete different previous caches.
    'prune_lock="$runtime_parent/.prune.lock"',
    'exec 8> "$prune_lock"',
    "flock -x 8",
    // Without /proc, retention cannot distinguish caches used by live backends.
    "[ -d /proc/1 ] || exit 0",
    "runtime_in_use() {",
    '  grep -qF -- "$1/" /proc/[0-9]*/cmdline 2>/dev/null',
    "}",
    'previous_runtime=""',
    'for candidate in "$runtime_parent"/sha256-*; do',
    '  [ -d "$candidate" ] || continue',
    '  [ "$candidate" != "$current_runtime" ] || continue',
    `  [ -f "$candidate/${WSL_RUNTIME_READY_MARKER}" ] || continue`,
    '  if [ -z "$previous_runtime" ] || [ "$candidate" -nt "$previous_runtime" ]; then',
    '    previous_runtime="$candidate"',
    "  fi",
    "done",
    'for candidate in "$runtime_parent"/sha256-*; do',
    '  [ -d "$candidate" ] || continue',
    '  [ "$candidate" != "$current_runtime" ] || continue',
    '  [ "$candidate" != "$previous_runtime" ] || continue',
    '  ! runtime_in_use "$candidate" || continue',
    "  candidate_name=${candidate##*/}",
    '  candidate_lock="$runtime_parent/.${candidate_name}.install.lock"',
    '  exec 9> "$candidate_lock"',
    "  flock -n 9 || continue",
    `  selected_marker="$candidate/${WSL_RUNTIME_SELECTED_MARKER}"`,
    `  if [ -f "$selected_marker" ] && find "$selected_marker" -maxdepth 0 -mmin -${String(WSL_RUNTIME_SELECTION_GRACE_MINUTES)} -print -quit | grep -q .; then`,
    "    flock -u 9",
    "    continue",
    "  fi",
    '  rm -rf -- "$candidate"',
    "  flock -u 9",
    "done",
    'for scratch in "$runtime_parent"/.*.tmp.* "$runtime_parent"/.*.stale.*; do',
    '  [ -d "$scratch" ] || continue',
    `  find "$scratch" -maxdepth 0 -mmin +${String(ORPHANED_RUNTIME_SCRATCH_MAX_AGE_MINUTES)} -print -quit | grep -q . || continue`,
    '  rm -rf -- "$scratch"',
    "done",
  ].join("\n");
};

const parseAbsolutePathField = (stdout: string, field: string): string | null => {
  const prefix = `${field}:`;
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) return null;
  const value = line.slice(prefix.length).replace(/\r$/, "");
  return value.startsWith("/") ? value : null;
};

export const parseWslRuntimeRoot = (stdout: string): string | null =>
  parseAbsolutePathField(stdout, "runtimeRoot");

// Capture login-shell PATH because the server launches provider CLIs by name.
const RESOLVED_PATH_LINE = `printf 'resolvedPath:%s\\n' "$PATH"`;
// A profile can export a quoted `~`, which no shell expands.
export const EXPAND_T3_HOME_LINE = `case "\${T3CODE_HOME:-}" in "~" | "~/"*) T3CODE_HOME="$HOME\${T3CODE_HOME#"~"}" ;; esac`;
// wsl.exe --exec skips the profile, so the server only sees a profile-exported T3CODE_HOME if passed on.
const T3_HOME_LINE = `${EXPAND_T3_HOME_LINE}
printf 't3Home:%s\\n' "\${T3CODE_HOME:-}"`;

const NODE_PTY_PROBE_SCRIPT = (
  linuxServerDir: string,
) => `printf 'nodePath:%s\\n' "$(command -v node 2>/dev/null)"
printf 'nodeVersion:%s\\n' "$(node -p 'process.versions.node' 2>/dev/null)"
${RESOLVED_PATH_LINE}
${T3_HOME_LINE}
cd ${shellQuote(linuxServerDir)} && node <<'NODE' >/dev/null 2>&1
// Confirm what the server needs is installed before reporting the backend healthy. Exit 3
// marks this distinct from a node-pty binary problem so the caller can report
// it accurately instead of letting the server crash on ERR_MODULE_NOT_FOUND at
// launch (which, in wsl-only mode, would just fail to launch with no fallback).
//
// The sentinel must be a package the CLI bundle leaves external. The bundle
// inlines its JS dependencies, so only the native packages exist on disk.
// Resolving node-pty is what actually validates the tree.
try { require.resolve("node-pty/package.json"); } catch (_e) { process.exit(3); }
const fs = require("node:fs");
const path = require("node:path");
const pkgDir = path.dirname(require.resolve("node-pty/package.json"));
// node-pty 1.x is N-API based, so a single Linux pty.node is ABI-stable across
// Node versions, so require() succeeding IS the real compatibility test. Look in
// the same places node-pty's own loader does.
const candidates = [
  path.join(pkgDir, "build", "Release", "pty.node"),
  path.join(pkgDir, "prebuilds", "linux-" + process.arch, "pty.node"),
];
if (!candidates.some((candidate) => fs.existsSync(candidate))) process.exit(1);
require("node-pty");
NODE`;

// Resolve version-managed Node for providers without making runtime readiness depend on it.
// The install script already ran the staged t3, so running it again here only adds a second startup.
export const buildWslRuntimeProbeScript = () =>
  `bash -lc ${shellQuote(`${buildWslNodeEnvPreamble()}${RESOLVED_PATH_LINE}\n${T3_HOME_LINE}`)} 2>/dev/null || ${RESOLVED_PATH_LINE}`;

const TOOLCHAIN_CHECK_SCRIPT = [
  "for tool in node make g++ python3; do",
  '  command -v "$tool" >/dev/null 2>&1 || echo "missing:$tool"',
  "done",
  "if command -v node >/dev/null 2>&1; then",
  `  ver="$(node -p 'process.versions.node' 2>/dev/null)"`,
  '  if [ -n "$ver" ]; then printf "nodeVersion:%s\\n" "$ver"; fi',
  "fi",
].join("\n");

const NODE_PTY_BUILD_SCRIPT = (linuxServerDir: string) =>
  [
    "set -e",
    `cd ${shellQuote(linuxServerDir)}`,
    `pkg_dir=$(node -p "require('node:path').dirname(require.resolve('node-pty/package.json'))")`,
    `cd "$pkg_dir"`,
    "npx --yes node-gyp rebuild",
    `node -e 'require("node-pty")'`,
  ].join("\n");

export interface ToolchainReport {
  readonly missingTools: ReadonlyArray<string>;
  readonly nodeVersion: string | null;
}

const parseToolchainReport = (stdout: string): ToolchainReport => {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const missingTools = lines
    .filter((line) => line.startsWith("missing:"))
    .map((line) => line.slice("missing:".length));
  const nodeVersionLine = lines.find((line) => line.startsWith("nodeVersion:"));
  const nodeVersion = nodeVersionLine
    ? nodeVersionLine.slice("nodeVersion:".length).trim() || null
    : null;
  return { missingTools, nodeVersion };
};

const parseNodePath = (stdout: string): string | null => {
  const path = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("nodePath:"))
    .map((line) => line.slice("nodePath:".length).trim())
    .find((value) => value.length > 0);
  return path ?? null;
};

const parseNodeVersion = (stdout: string): string | null => {
  const version = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("nodeVersion:"))
    .map((line) => line.slice("nodeVersion:".length).trim())
    .find((value) => value.length > 0);
  return version ?? null;
};

// Strip only Windows CR; spaces and apostrophes must survive as one env argument.
export const parseResolvedPath = (stdout: string): string | null => {
  const prefix = "resolvedPath:";
  const line = stdout.split("\n").find((candidate) => candidate.startsWith(prefix));
  if (line === undefined) return null;
  const resolvedPath = line.slice(prefix.length).replace(/\r$/, "");
  return resolvedPath.length > 0 ? resolvedPath : null;
};

// Relative values are ignored: the runtime scripts and the server would resolve them from different cwds.
const parseT3Home = (stdout: string): string | null => parseAbsolutePathField(stdout, "t3Home");

const formatMissingToolsReason = (
  report: ToolchainReport,
  requiredRange: string | null,
): string | null => {
  const nodeMissing = report.missingTools.includes("node");
  const nodeOutOfRange =
    !nodeMissing &&
    requiredRange !== null &&
    report.nodeVersion !== null &&
    !satisfiesSemverRange(report.nodeVersion, requiredRange);
  const buildToolsMissing = report.missingTools.filter((tool) => tool !== "node");

  if (!nodeMissing && !nodeOutOfRange && buildToolsMissing.length === 0) {
    return null;
  }

  const issues: string[] = [];
  const remediations: string[] = [];

  if (nodeMissing) {
    issues.push("node");
    remediations.push(
      `Node.js${requiredRange ? ` satisfying \`${requiredRange}\`` : " 18+"} (e.g. via nvm)`,
    );
  } else if (nodeOutOfRange) {
    issues.push(`node ${report.nodeVersion} (requires ${requiredRange})`);
    remediations.push(
      `a newer Node.js satisfying \`${requiredRange}\` (e.g. \`nvm install 24 && nvm alias default 24\`)`,
    );
  }

  if (buildToolsMissing.length > 0) {
    issues.push(...buildToolsMissing);
    remediations.push(
      "the build toolchain (e.g. `sudo apt install -y build-essential python3` on Ubuntu/Debian)",
    );
  }

  return `WSL distro is missing required tools: ${issues.join(", ")}. Install ${remediations.join(" and ")}, then retry.`;
};

const probeWslRuntimeImpl = Effect.fn("DesktopWslEnvironment.probeWslRuntimeImpl")(function* (
  distro: string | null,
): Effect.fn.Return<ProbeWslRuntimeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const probe = yield* runWslShell(distro, buildWslRuntimeProbeScript(), PROBE_TIMEOUT, {
    resolveNode: false,
  });
  const transportFailureReason = formatWslShellTransportFailureReason(
    probe.transportFailure,
    "the login-shell PATH",
  );
  if (transportFailureReason !== null) {
    return {
      ok: false,
      reason: transportFailureReason,
      retryable: true,
    } as const;
  }
  const resolvedPath = parseResolvedPath(probe.stdout);
  if (resolvedPath === null) {
    return {
      ok: false,
      // The probe always prints PATH, so the shell never ran.
      retryable: true,
      reason: "WSL login-shell PATH could not be resolved during backend preflight.",
    } as const;
  }
  return { ok: true, resolvedPath, t3Home: parseT3Home(probe.stdout) } as const;
});

const ensureNodePtyImpl = Effect.fn("DesktopWslEnvironment.ensureNodePtyImpl")(function* (
  distro: string | null,
  linuxRepoRoot: string,
  options: EnsureWslNodePtyOptions = {},
): Effect.fn.Return<EnsureWslNodePtyResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  // node-pty lives in the apps/server workspace's node_modules; resolve from
  // there rather than the monorepo root, where Bun's hoist layout omits it.
  const linuxServerDir = `${linuxRepoRoot}/apps/server`;

  const probe = yield* runWslShell(
    distro,
    NODE_PTY_PROBE_SCRIPT(linuxServerDir),
    PROBE_TIMEOUT,
    options,
  );
  const nodePath = parseNodePath(probe.stdout);
  const resolvedPath = parseResolvedPath(probe.stdout);
  const t3Home = parseT3Home(probe.stdout);

  const transportFailureReason = formatWslShellTransportFailureReason(probe.transportFailure);
  if (transportFailureReason !== null) {
    return {
      ok: false,
      reason: transportFailureReason,
      fatal: false,
    } as const;
  }

  if (nodePath === null) {
    const toolchainCheck = yield* runWslShell(
      distro,
      TOOLCHAIN_CHECK_SCRIPT,
      TOOLCHAIN_TIMEOUT,
      options,
    );
    const toolchainTransportFailure = formatWslShellTransportFailureReason(
      toolchainCheck.transportFailure,
    );
    if (toolchainTransportFailure !== null) {
      return {
        ok: false,
        reason: toolchainTransportFailure,
        fatal: false,
        retryLimit: TOOLCHAIN_TRANSPORT_RETRY_LIMIT,
      } as const;
    }
    const report = parseToolchainReport(toolchainCheck.stdout);
    const reason =
      formatMissingToolsReason(report, options.nodeEngineRange?.trim() || null) ??
      "Node.js was not found in the WSL distro. Install it (e.g. via nvm) and restart the desktop app.";
    return { ok: false, reason, fatal: true } as const;
  }

  if (resolvedPath === null) {
    return {
      ok: false,
      reason: "WSL login-shell PATH could not be resolved during backend preflight.",
      fatal: true,
    } as const;
  }

  if (probe.exitCode === 3) {
    return {
      ok: false,
      reason:
        'WSL server dependencies could not be loaded (for example "node-pty"). Install this checkout\'s dependencies, then restart the desktop app.',
      fatal: true,
    } as const;
  }

  if (probe.exitCode === 0) {
    const rawVersion = parseNodeVersion(probe.stdout);
    if (
      rawVersion !== null &&
      options.nodeEngineRange &&
      !satisfiesSemverRange(rawVersion, options.nodeEngineRange.trim())
    ) {
      const range = options.nodeEngineRange.trim();
      return {
        ok: false,
        reason: `WSL Node.js ${rawVersion} does not satisfy the server's required engine range (${range}). Install a compatible version, and restart the desktop app.`,
        fatal: true,
      } as const;
    }
    return { ok: true, nodePath, resolvedPath, t3Home } as const;
  }

  const toolchainCheck = yield* runWslShell(
    distro,
    TOOLCHAIN_CHECK_SCRIPT,
    TOOLCHAIN_TIMEOUT,
    options,
  );
  const toolchainTransportFailure = formatWslShellTransportFailureReason(
    toolchainCheck.transportFailure,
  );
  if (toolchainTransportFailure !== null) {
    return {
      ok: false,
      reason: toolchainTransportFailure,
      fatal: false,
      retryLimit: TOOLCHAIN_TRANSPORT_RETRY_LIMIT,
    } as const;
  }
  const report = parseToolchainReport(toolchainCheck.stdout);

  const missingReason = formatMissingToolsReason(report, options.nodeEngineRange?.trim() || null);
  if (missingReason !== null) {
    return { ok: false, reason: missingReason, fatal: true } as const;
  }

  const build = yield* runWslShell(
    distro,
    NODE_PTY_BUILD_SCRIPT(linuxServerDir),
    BUILD_TIMEOUT,
    options,
  );
  const buildTransportFailure = formatWslShellTransportFailureReason(build.transportFailure);
  if (buildTransportFailure !== null) {
    return {
      ok: false,
      reason: buildTransportFailure,
      fatal: false,
      retryLimit: BUILD_TRANSPORT_RETRY_LIMIT,
    } as const;
  }
  if (build.exitCode === 0) return { ok: true, nodePath, resolvedPath, t3Home } as const;
  const trimmedTail = `${build.stdout}${build.stderr}`.trim().slice(-500);
  return {
    ok: false,
    reason: `node-pty Linux build failed (exit ${build.exitCode}): ${trimmedTail || "no stderr captured"}`,
    fatal: true,
  } as const;
});

type WslRuntimeInstallOutcome = { readonly ok: true; readonly stdout: string } | WslRuntimeFailure;

const runtimeInstallTimeout = {
  ok: false,
  retryable: true,
  reason:
    "WSL runtime installation timed out. Check that the distro has free disk space, then retry.",
} as const;

const runWslRuntimeInstall = Effect.fn("desktop.wsl.runRuntimeInstall")(function* (
  distro: string | null,
  archive: WslRuntimeArchive,
  t3Home: string | null,
  linuxArchivePath: string | null,
): Effect.fn.Return<WslRuntimeInstallOutcome, never, ChildProcessSpawner.ChildProcessSpawner> {
  const install = yield* runWslShell(
    distro,
    buildWslRuntimeInstallScript(
      linuxArchivePath,
      archive.runtimeId,
      archive.sha256,
      t3Home,
      archive.arch,
    ),
    RUNTIME_INSTALL_TIMEOUT,
    { resolveNode: false },
  );
  if (install.transportFailure === "timeout") return runtimeInstallTimeout;
  if (install.transportFailure !== null) {
    return {
      ok: false,
      retryable: true,
      reason:
        "WSL runtime installation lost communication with wsl.exe. Retry, or check that the distro is healthy.",
    } as const;
  }
  if (install.exitCode !== 0) {
    const trimmedTail = `${install.stdout}${install.stderr}`.trim().slice(-500);
    const distroArch = /^distroArch:(x64|arm64)$/m.exec(install.stdout)?.[1];
    return {
      ok: false,
      ...(distroArch === "x64" || distroArch === "arm64" ? { distroArch } : {}),
      reason: `WSL runtime installation failed (exit ${install.exitCode}): ${trimmedTail || "no stderr captured"}`,
    } as const;
  }
  return { ok: true, stdout: install.stdout } as const;
});

const toPrepareWslRuntimeResult = (outcome: WslRuntimeInstallOutcome): PrepareWslRuntimeResult => {
  if (!outcome.ok) return outcome;
  const linuxAppRoot = parseWslRuntimeRoot(outcome.stdout);
  return linuxAppRoot === null
    ? {
        ok: false,
        reason: "WSL runtime installation completed without reporting its cache path.",
      }
    : { ok: true, linuxAppRoot };
};

// Without drive mounts (`[automount] enabled=false`) wslpath cannot reach the archive, so copy it in over stdin.
const installWslRuntimeFromHostCopy = Effect.fn("desktop.wsl.installRuntimeFromHostCopy")(
  function* (
    distro: string | null,
    archive: WslRuntimeArchive,
    t3Home: string | null,
    archiveBytes: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  ): Effect.fn.Return<PrepareWslRuntimeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
    const staged = yield* runWslRuntimeInstall(distro, archive, t3Home, null);
    if (!staged.ok || parseWslRuntimeRoot(staged.stdout) !== null) {
      return toPrepareWslRuntimeResult(staged);
    }
    const stage = parseAbsolutePathField(staged.stdout, "archiveStage");
    if (stage === null) {
      return {
        ok: false,
        reason: `wslpath conversion failed for ${archive.windowsPath}, and the distro did not provide a directory to copy the runtime archive into.`,
      } as const;
    }
    const linuxArchivePath = `${stage}/runtime.tar.gz`;

    const copyAndInstall = Effect.gen(function* () {
      const readError = yield* Ref.make(Option.none<PlatformError.PlatformError>());
      // dd reads fd 0 itself; reopening /dev/stdin fails when WSL relays stdin as a socket.
      const copy = yield* runWslProcess(
        [...buildDistroArgs(distro), "--exec", "dd", `of=${linuxArchivePath}`, "bs=65536"],
        archiveBytes.pipe(
          // Ending stdin on a read error lets dd exit instead of waiting out the timeout.
          Stream.catch((error) =>
            Stream.drain(Stream.fromEffect(Ref.set(readError, Option.some(error)))),
          ),
        ),
        RUNTIME_INSTALL_TIMEOUT,
      );
      const failedRead = yield* Ref.get(readError);
      if (Option.isSome(failedRead)) {
        return {
          ok: false,
          reason: `Could not read the WSL runtime archive at ${archive.windowsPath}: ${failedRead.value.message}`,
        } as const;
      }
      if (copy.transportFailure === "timeout") return runtimeInstallTimeout;
      if (copy.transportFailure !== null || copy.exitCode !== 0) {
        const trimmedTail = copy.stderr.trim().slice(-500);
        return {
          ok: false,
          retryable: copy.transportFailure !== null,
          reason: `Could not copy the WSL runtime archive into the distro (exit ${copy.exitCode})${trimmedTail ? `: ${trimmedTail}` : ""}`,
        } as const;
      }
      return toPrepareWslRuntimeResult(
        yield* runWslRuntimeInstall(distro, archive, t3Home, linuxArchivePath),
      );
    });

    return yield* copyAndInstall.pipe(
      Effect.ensuring(
        runWslShell(distro, `rm -rf ${shellQuote(stage)}`, RUNTIME_INVALIDATE_TIMEOUT, {
          resolveNode: false,
        }),
      ),
    );
  },
);

const installDownloadedWslRuntime = Effect.fn("desktop.wsl.installDownloadedRuntime")(function* (
  distro: string | null,
  archive: WslRuntimeArchive,
  t3Home: string | null,
  distroArch: WslDistroArch,
  release: WslRuntimeRelease,
): Effect.fn.Return<PrepareWslRuntimeResult, never, ChildProcessSpawner.ChildProcessSpawner> {
  const fileName = cliArchiveFileName(release.version, `linux-${distroArch}`);
  yield* Effect.logInfo("Downloading the WSL runtime for the distro's architecture.", { fileName });
  const download = yield* runWslShell(
    distro,
    buildWslRuntimeDownloadScript({
      runtimeId: archive.runtimeId,
      t3Home,
      fileName,
      archiveUrl: cliReleaseAssetUrl(release.version, fileName, release.baseUrl),
      checksumsUrl: cliReleaseAssetUrl(
        release.version,
        CLI_RELEASE_CHECKSUMS_FILE,
        release.baseUrl,
      ),
    }),
    RUNTIME_DOWNLOAD_TIMEOUT,
    { resolveNode: false },
  );
  const linuxArchivePath = parseAbsolutePathField(download.stdout, "archivePath");
  const sha256 = /^archiveSha:([0-9a-fA-F]{64})$/m.exec(download.stdout)?.[1]?.toLowerCase();
  if (download.exitCode !== 0 || linuxArchivePath === null || sha256 === undefined) {
    const trimmedTail = download.stderr.trim().slice(-500);
    return {
      ok: false,
      retryable: download.exitCode !== CHECKSUM_MISMATCH_EXIT_CODE,
      reason: `The WSL distro is ${distroArch}, but this is the Windows ${archive.arch} build of T3 Code, and the matching runtime could not be downloaded${trimmedTail ? ` (${trimmedTail})` : ""}. Check the distro's internet access, or install the Windows ${distroArch} build of T3 Code.`,
    } as const;
  }
  // Kept under the bundled archive's id, so later launches find it ready and download nothing.
  const installed = yield* runWslRuntimeInstall(
    distro,
    { ...archive, sha256, arch: distroArch },
    t3Home,
    linuxArchivePath,
  );
  if (installed.ok || installed.retryable !== true) {
    yield* runWslShell(
      distro,
      `rm -rf ${shellQuote(linuxArchivePath.slice(0, linuxArchivePath.lastIndexOf("/")))}`,
      RUNTIME_INVALIDATE_TIMEOUT,
      { resolveNode: false },
    );
  }
  return toPrepareWslRuntimeResult(installed);
});

const prepareWslRuntimeImpl = Effect.fn("desktop.wsl.prepareRuntimeImpl")(function* (
  distro: string | null,
  archive: WslRuntimeArchive,
  t3Home: string | null,
  windowsToWslPath: (
    distro: string | null,
    windowsPath: string,
  ) => Effect.Effect<Option.Option<string>, Cause.TimeoutError>,
  release: WslRuntimeRelease,
): Effect.fn.Return<
  PrepareWslRuntimeResult,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem
> {
  const linuxArchivePath = yield* windowsToWslPath(distro, archive.windowsPath).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const fileSystem = yield* FileSystem.FileSystem;
  const bundled = Option.isNone(linuxArchivePath)
    ? yield* installWslRuntimeFromHostCopy(
        distro,
        archive,
        t3Home,
        fileSystem.stream(archive.windowsPath),
      )
    : toPrepareWslRuntimeResult(
        yield* runWslRuntimeInstall(distro, archive, t3Home, linuxArchivePath.value),
      );
  if (bundled.ok || bundled.distroArch === undefined) return bundled;
  return yield* installDownloadedWslRuntime(distro, archive, t3Home, bundled.distroArch, release);
});

const pruneWslRuntimesImpl = Effect.fn("desktop.wsl.pruneRuntimesImpl")(function* (
  distro: string | null,
  runtimeId: string,
  t3Home: string | null,
): Effect.fn.Return<void, never, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runWslShell(
    distro,
    buildWslRuntimePruneScript(runtimeId, t3Home),
    RUNTIME_PRUNE_TIMEOUT,
    { resolveNode: false },
  );
  if (result.transportFailure === null && result.exitCode === 0) return;

  const detail = `${result.stdout}${result.stderr}`.trim().slice(-500);
  yield* Effect.logWarning("Could not prune old WSL runtime caches.", {
    distro,
    runtimeId,
    detail: detail || `exit ${result.exitCode}`,
  });
});

const probeWslDistros: Effect.Effect<
  readonly WslDistro[],
  DesktopWslDistroListError,
  ChildProcessSpawner.ChildProcessSpawner
> = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const command = ChildProcess.make("wsl.exe", ["--list", "--verbose"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      killSignal: "SIGTERM",
      forceKillAfter: PROCESS_TERMINATE_GRACE,
    });
    const handle = yield* spawner.spawn(command);
    const stdoutBytes = yield* Stream.runCollect(handle.stdout);
    const exitCode = yield* handle.exitCode;
    if ((exitCode as unknown as number) !== 0) {
      return yield* new DesktopWslDistroListError({
        reason: `wsl.exe --list --verbose exited with code ${String(exitCode)}`,
      });
    }
    return parseWslDistroList(Buffer.from(concatChunks(stdoutBytes)));
  }),
).pipe(
  Effect.mapError((error) =>
    isDesktopWslDistroListError(error)
      ? error
      : new DesktopWslDistroListError({
          reason: `Failed to run wsl.exe --list --verbose: ${error.message}`,
        }),
  ),
  Effect.timeoutOption(LIST_TIMEOUT),
  Effect.flatMap(
    Option.match({
      onNone: () =>
        new DesktopWslDistroListError({
          reason: "wsl.exe --list --verbose timed out",
        }),
      onSome: Effect.succeed,
    }),
  ),
);

const preWarmImpl = (
  distro: string | null,
): Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make("wsl.exe", [...buildDistroArgs(distro), "--", "true"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        killSignal: "SIGTERM",
        forceKillAfter: PROCESS_TERMINATE_GRACE,
      });
      const handle = yield* spawner.spawn(command);
      yield* handle.exitCode;
    }),
  ).pipe(Effect.timeoutOption(PRE_WARM_TIMEOUT), Effect.ignore);

export const windowsToWslPathImpl = (distro: string | null, windowsPath: string) => {
  // wsl.exe interprets backslashes as escape chars; normalize to forward slashes.
  const normalized = windowsPath.replaceAll("\\", "/");
  return Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make(
        "wsl.exe",
        // --exec skips the distro shell, which would expand `$`, `&` or `;` in folder names.
        [...buildDistroArgs(distro), "--exec", "wslpath", "-u", normalized],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          killSignal: "SIGTERM",
          forceKillAfter: PROCESS_TERMINATE_GRACE,
        },
      );
      const handle = yield* spawner.spawn(command);
      const stdoutBytes = yield* Stream.runCollect(handle.stdout);
      const exitCode = yield* handle.exitCode;
      if ((exitCode as unknown as number) !== 0) return Option.none<string>();
      const converted = decodeUtf8(concatChunks(stdoutBytes)).trim();
      return converted.length > 0 ? Option.some(converted) : Option.none<string>();
    }),
  ).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.timeout(WSLPATH_TIMEOUT),
  );
};

const IPV4_PATTERN = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

const getDistroIpImpl = (
  distro: string | null,
): Effect.Effect<Option.Option<string>, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      // WSL2's first hostname -I address is reachable directly from Windows without wslhost forwarding.
      const command = ChildProcess.make(
        "wsl.exe",
        [...buildDistroArgs(distro), "--", "sh", "-c", "hostname -I"],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          killSignal: "SIGTERM",
          forceKillAfter: PROCESS_TERMINATE_GRACE,
        },
      );
      const handle = yield* spawner.spawn(command);
      const stdoutBytes = yield* Stream.runCollect(handle.stdout);
      const exitCode = yield* handle.exitCode;
      if ((exitCode as unknown as number) !== 0) return Option.none<string>();
      const raw = decodeUtf8(concatChunks(stdoutBytes)).trim();
      const candidate = raw.split(/\s+/).find((part) => IPV4_PATTERN.test(part));
      return candidate ? Option.some(candidate) : Option.none<string>();
    }),
  ).pipe(
    Effect.timeoutOption(USER_HOME_TIMEOUT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const getUserHomeImpl = (
  distro: string | null,
): Effect.Effect<Option.Option<string>, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const command = ChildProcess.make(
        "wsl.exe",
        [
          ...buildDistroArgs(distro),
          "--",
          "sh",
          "-c",
          'printf "%s" "$(getent passwd "$(id -un)" | cut -d: -f6)"',
        ],
        {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
          killSignal: "SIGTERM",
          forceKillAfter: PROCESS_TERMINATE_GRACE,
        },
      );
      const handle = yield* spawner.spawn(command);
      const stdoutBytes = yield* Stream.runCollect(handle.stdout);
      const exitCode = yield* handle.exitCode;
      if ((exitCode as unknown as number) !== 0) return Option.none<string>();
      const home = decodeUtf8(concatChunks(stdoutBytes)).trim();
      return home.startsWith("/") ? Option.some(home) : Option.none<string>();
    }),
  ).pipe(
    Effect.timeoutOption(USER_HOME_TIMEOUT),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none<string>()),
  );

const HKEY_LOCAL_MACHINE = -0x7ffffffe;
const KEY_READ = 0x20019;
const ERROR_SUCCESS = 0;

// Store/MSI WSL registers WSLService and inbox WSL registers LxssManager; either key means installed.
const WSL_SERVICE_SUBKEYS = [
  "SYSTEM\\CurrentControlSet\\Services\\WSLService",
  "SYSTEM\\CurrentControlSet\\Services\\LxssManager",
] as const;
// Always present; when the Services root cannot be read (e.g. policy or permissions),
// a failed service query says nothing about WSL, so fall back to trusting wsl.exe.
const SERVICES_ROOT_SUBKEY = "SYSTEM\\CurrentControlSet\\Services";
const WSL_SERVICE_KEYS = WSL_SERVICE_SUBKEYS.map((subKey) => `HKLM\\${subKey}`);
const SERVICES_ROOT_KEY = `HKLM\\${SERVICES_ROOT_SUBKEY}`;
const SERVICE_QUERY_TIMEOUT = Duration.seconds(5);

type KoffiModule = Pick<typeof import("koffi"), "load" | "out" | "pointer">;

export type WslServiceRegistryReader = () => Promise<boolean>;

export function makeWslServiceRegistryReader(
  loadKoffi: () => Promise<KoffiModule>,
): WslServiceRegistryReader {
  const read = async () => {
    const koffi = await loadKoffi();
    const advapi32 = koffi.load("advapi32.dll");
    const regOpenKeyExW = advapi32.func("__stdcall", "RegOpenKeyExW", "int32", [
      "intptr_t",
      "str16",
      "uint32",
      "uint32",
      koffi.out(koffi.pointer("void *")),
    ]);
    const regCloseKey = advapi32.func("__stdcall", "RegCloseKey", "int32", ["void *"]);
    const canOpenKey = async (subKey: string) => {
      const handleOut: [unknown] = [null];
      const status = await new Promise<number>((resolve, reject) => {
        regOpenKeyExW.async(
          HKEY_LOCAL_MACHINE,
          subKey,
          0,
          KEY_READ,
          handleOut,
          (error: Error | null, code: number) => (error ? reject(error) : resolve(code)),
        );
      });
      if (status !== ERROR_SUCCESS) return false;
      regCloseKey(handleOut[0]);
      return true;
    };
    if (!(await canOpenKey(SERVICES_ROOT_SUBKEY))) return true;
    for (const subKey of WSL_SERVICE_SUBKEYS) {
      if (await canOpenKey(subKey)) return true;
    }
    return false;
  };
  // The timeout can stop waiting, but it cannot cancel a native call. Bound outstanding reads.
  let pending: Promise<boolean> | undefined;
  return () =>
    (pending ??= read().finally(() => {
      pending = undefined;
    }));
}

/** Reads the WSL service keys in-process; desktop main provides the koffi reader. */
export const WslServiceRegistry = Context.Reference<WslServiceRegistryReader | undefined>(
  "@t3tools/desktop/wsl/DesktopWslEnvironment/WslServiceRegistry",
  { defaultValue: () => undefined },
);

const wslServiceRegisteredWithRegExe = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const [rootReadable, ...servicesFound] = yield* Effect.forEach(
      [SERVICES_ROOT_KEY, ...WSL_SERVICE_KEYS],
      (key) =>
        spawner
          .spawn(
            ChildProcess.make("reg.exe", ["query", key], {
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              killSignal: "SIGTERM",
              forceKillAfter: PROCESS_TERMINATE_GRACE,
            }),
          )
          .pipe(
            Effect.flatMap((handle) => handle.exitCode),
            Effect.map((exitCode) => (exitCode as unknown as number) === 0),
          ),
      { concurrency: "unbounded" },
    );
    return rootReadable === false || servicesFound.includes(true);
  }),
).pipe(
  Effect.timeoutOption(SERVICE_QUERY_TIMEOUT),
  Effect.map(Option.getOrElse(() => false)),
  Effect.orElseSucceed(() => false),
);

const wslServiceRegistered = Effect.gen(function* () {
  const readRegistry = yield* WslServiceRegistry;
  if (readRegistry !== undefined) {
    const nativeResult = yield* Effect.tryPromise({
      try: readRegistry,
      catch: () => "RegistryReadFailed" as const,
    }).pipe(
      Effect.timeoutOption(SERVICE_QUERY_TIMEOUT),
      Effect.orElseSucceed(() => Option.none<boolean>()),
    );
    if (Option.isSome(nativeResult)) {
      return nativeResult.value;
    }
  }
  return yield* wslServiceRegisteredWithRegExe;
});

export const makeIsAvailable = Effect.fn("DesktopWslEnvironment.makeIsAvailable")(function* (
  platform: NodeJS.Platform,
  windir: string,
): Effect.fn.Return<
  boolean,
  never,
  | FileSystem.FileSystem
  | Path.Path
  | DesktopManagedPolicy.DesktopManagedPolicy
  | ChildProcessSpawner.ChildProcessSpawner
> {
  if (platform !== "win32") return false;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const wslExePath = path.join(windir, "System32", "wsl.exe");
  if (!(yield* fileSystem.exists(wslExePath).pipe(Effect.orElseSucceed(() => false)))) {
    return false;
  }
  // System32\wsl.exe is also an install stub on Windows without WSL, so check for its service.
  if (!(yield* wslServiceRegistered)) return false;
  // A server in WSL reads Linux's policy, never this machine's, so a managed machine runs none.
  return yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
    Effect.map((found) => found === undefined),
    Effect.orElseSucceed(() => false),
  );
});

export interface DesktopWslEnvironmentTestStub {
  readonly isAvailable?: boolean;
  // Defaults to isAvailable.
  readonly recheckAvailability?: () => boolean;
  readonly distros?: ReadonlyArray<WslDistro>;
  readonly distroListError?: DesktopWslDistroListError;
  readonly windowsToWslPath?: (distro: string | null, windowsPath: string) => Option.Option<string>;
  readonly getUserHome?: (distro: string | null) => Option.Option<string>;
  readonly getDistroIp?: (distro: string | null) => Option.Option<string>;
  readonly prepareRuntime?: (
    distro: string | null,
    archive: WslRuntimeArchive,
    t3Home: string | null,
  ) => PrepareWslRuntimeResult;
  readonly pruneRuntimes?: (
    distro: string | null,
    runtimeId: string,
    t3Home: string | null,
  ) => Effect.Effect<void>;
  readonly probeRuntime?: (distro: string | null) => ProbeWslRuntimeResult;
  readonly ensureNodePty?: (
    distro: string | null,
    linuxAppRoot: string,
    options?: EnsureWslNodePtyOptions,
  ) => EnsureWslNodePtyResult;
}

export const layerTest = (stub: DesktopWslEnvironmentTestStub = {}) => {
  const probeDistros: Effect.Effect<readonly WslDistro[], DesktopWslDistroListError> =
    stub.distroListError ? Effect.fail(stub.distroListError) : Effect.succeed(stub.distros ?? []);
  return Layer.succeed(
    DesktopWslEnvironment,
    DesktopWslEnvironment.of({
      isAvailable: Effect.succeed(stub.isAvailable ?? false),
      recheckAvailability: Effect.sync(
        () => stub.recheckAvailability?.() ?? stub.isAvailable ?? false,
      ),
      listDistros: probeDistros.pipe(Effect.orElseSucceed(() => [])),
      probeDistros,
      preWarm: Effect.fn("DesktopWslEnvironment.preWarm")(function () {
        return Effect.void;
      }),
      windowsToWslPath: Effect.fn("DesktopWslEnvironment.windowsToWslPath")(
        function (distro, windowsPath) {
          return Effect.succeed(stub.windowsToWslPath?.(distro, windowsPath) ?? Option.none());
        },
      ),
      getUserHome: Effect.fn("DesktopWslEnvironment.getUserHome")(function (distro) {
        return Effect.succeed(stub.getUserHome?.(distro) ?? Option.none<string>());
      }),
      getDistroIp: Effect.fn("DesktopWslEnvironment.getDistroIp")(function (distro) {
        return Effect.succeed(stub.getDistroIp?.(distro) ?? Option.none<string>());
      }),
      prepareRuntime: Effect.fn("DesktopWslEnvironment.prepareRuntime")(
        function (distro, archive, t3Home) {
          return Effect.succeed(
            stub.prepareRuntime?.(distro, archive, t3Home) ?? {
              ok: false,
              reason: "prepareRuntime stub not configured",
            },
          );
        },
      ),
      pruneRuntimes: Effect.fn("DesktopWslEnvironment.pruneRuntimes")(
        function (distro, runtimeId, t3Home) {
          return stub.pruneRuntimes?.(distro, runtimeId, t3Home) ?? Effect.void;
        },
      ),
      probeRuntime: Effect.fn("DesktopWslEnvironment.probeRuntime")(function (distro) {
        return Effect.succeed(
          stub.probeRuntime?.(distro) ?? {
            ok: true,
            resolvedPath: "/usr/bin:/bin",
            t3Home: null,
          },
        );
      }),
      ensureNodePty: Effect.fn("DesktopWslEnvironment.ensureNodePty")(
        function (distro, linuxAppRoot, options) {
          return Effect.succeed(
            stub.ensureNodePty?.(distro, linuxAppRoot, options) ?? {
              ok: false,
              reason: "ensureNodePty stub not configured",
              fatal: true,
            },
          );
        },
      ),
    }),
  );
};

export const layer = Layer.effect(
  DesktopWslEnvironment,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    // Not Config: Windows variable names are case-insensitive only on the live process.env.
    const hostEnv = yield* HostProcess.Environment;
    const windir = hostEnv.WINDIR ?? "C:\\Windows";
    const release = {
      version: environment.appVersion,
      baseUrl: hostEnv[CLI_RELEASE_BASE_URL_ENV],
    };

    const provideSpawner = <A, E>(
      effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>,
    ): Effect.Effect<A, E> =>
      effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

    const recheckAvailability = makeIsAvailable(environment.platform, windir).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Path.Path, environment.path),
      Effect.provideService(
        DesktopManagedPolicy.DesktopManagedPolicy,
        yield* DesktopManagedPolicy.DesktopManagedPolicy,
      ),
      // A Reference left uncaptured type-checks, and later callers would get its default.
      Effect.provideService(WslServiceRegistry, yield* WslServiceRegistry),
      Effect.withSpan("desktop.wsl.isAvailable"),
    );
    // Cache availability so synchronous IPC bootstrap can read it without yielding to filesystem I/O.
    const isAvailable = Effect.succeed(yield* recheckAvailability);

    const windowsToWslPath = (distro: string | null, windowsPath: string) =>
      provideSpawner(windowsToWslPathImpl(distro, windowsPath)).pipe(
        Effect.withSpan("desktop.wsl.windowsToWslPath"),
      );

    const userHomeCache = new Map<string, string>();
    const getUserHome = Effect.fn("desktop.wsl.getUserHome")(function* (distro: string | null) {
      const key = distro ?? "__default__";
      const cached = userHomeCache.get(key);
      if (cached !== undefined) return Option.some(cached);
      const resolved = yield* provideSpawner(getUserHomeImpl(distro));
      if (Option.isSome(resolved)) userHomeCache.set(key, resolved.value);
      return resolved;
    });

    const getDistroIp = (distro: string | null) =>
      provideSpawner(getDistroIpImpl(distro)).pipe(Effect.withSpan("desktop.wsl.getDistroIp"));

    const probeDistros = provideSpawner(probeWslDistros).pipe(
      Effect.withSpan("desktop.wsl.probeDistros"),
    );

    return DesktopWslEnvironment.of({
      isAvailable,
      recheckAvailability,
      listDistros: probeDistros.pipe(
        Effect.orElseSucceed(() => []),
        Effect.withSpan("desktop.wsl.listDistros"),
      ),
      probeDistros,
      preWarm: Effect.fn("desktop.wsl.preWarm")(function (distro) {
        return provideSpawner(preWarmImpl(distro));
      }),
      windowsToWslPath,
      getUserHome,
      getDistroIp,
      prepareRuntime: Effect.fn("desktop.wsl.prepareRuntime")(function (distro, archive, t3Home) {
        return provideSpawner(
          prepareWslRuntimeImpl(distro, archive, t3Home, windowsToWslPath, release).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
        );
      }),
      pruneRuntimes: Effect.fn("desktop.wsl.pruneRuntimes")(function (distro, runtimeId, t3Home) {
        return provideSpawner(pruneWslRuntimesImpl(distro, runtimeId, t3Home));
      }),
      probeRuntime: Effect.fn("desktop.wsl.probeRuntime")(function (distro) {
        return provideSpawner(probeWslRuntimeImpl(distro));
      }),
      ensureNodePty: Effect.fn("desktop.wsl.ensureNodePty")(
        function (distro, linuxAppRoot, options) {
          return provideSpawner(ensureNodePtyImpl(distro, linuxAppRoot, options));
        },
      ),
    });
  }),
);
