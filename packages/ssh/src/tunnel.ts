// oxlint-disable effecttsgo/node-builtin-import -- Hash release archives incrementally without buffering them.
import * as NodeCrypto from "node:crypto";
import {
  DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS,
} from "@t3tools/contracts";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
  DesktopSshInstallProgress,
} from "@t3tools/contracts";
import { waitForHttpReady as waitForHttpReadyShared } from "@t3tools/shared/httpReadiness";
import {
  cliReleaseAssetUrl,
  cliReleaseDownloadBaseUrl,
  CLI_RELEASE_BASE_URL_ENV,
  parseChecksums,
} from "@t3tools/shared/cliRelease";
import { redactConfiguredUrl, redactingEveryUrlParam } from "@t3tools/shared/httpObservability";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as NetService from "@t3tools/shared/Net";
import { extractJsonObject, fromLenientJson } from "@t3tools/shared/schemaJson";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as SshAuth from "./auth.ts";
import {
  baseSshArgs,
  buildSshHostSpecEffect,
  controlMasterArgs,
  findLiveControlPath,
  getLastNonEmptyOutputLine,
  remoteStateKey,
  resolveSshCommand,
  resolveSshTarget,
  runSshCommand,
  shellSingleQuote,
  sshTargetLogFields,
  stripOpenSshAdvisories,
  targetConnectionKey,
} from "./command.ts";
import {
  SshCommandError,
  SshHttpBridgeError,
  SshInvalidTargetError,
  SshLaunchError,
  SshPairingError,
  SshPasswordPromptError,
  SshReadinessError,
} from "./errors.ts";

const isSshConnectionError = Schema.is(Schema.Union([SshCommandError, SshInvalidTargetError]));
const isSshCommandError = Schema.is(SshCommandError);
const isSshLaunchError = Schema.is(SshLaunchError);

// A host that is down, off the network, or not resolvable answers the same way every time; retrying
// it in a tight loop only queues callers behind the same long ssh wait.
const UNREACHABLE_BASE_BACKOFF_MS = 5_000;
const UNREACHABLE_MAX_BACKOFF_MS = 60_000;
const UNREACHABLE_TARGET_CAPACITY = 128;

const SSH_HOST_UNREACHABLE_PATTERNS: ReadonlyArray<string> = [
  "connection refused",
  "could not resolve hostname",
  "nodename nor servname provided",
  "no route to host",
  "network is unreachable",
  "operation timed out",
  "connection timed out",
  "ssh command timed out",
];

/** A failed ssh run that means the host cannot be reached, rather than that the user was rejected. */
export function isSshHostUnreachableError(error: unknown): error is SshCommandError {
  if (!isSshCommandError(error) || SshAuth.isSshAuthFailure(error)) return false;
  // OpenSSH exits 255 (or reports null on a local timeout) when the transport fails. A remote
  // command that exits with its own code can still print network-like text (for example
  // `curl: (7) ... Connection refused`), and that proves the host was reachable.
  if (error.exitCode !== 255 && error.exitCode !== null) return false;
  // A local timeout after the remote already answered means the connection was up and the remote
  // command (an install or launch) merely ran long. Only a silent local timeout could mean the
  // transport never came up.
  if (
    error.exitCode === null &&
    ((error.stdout ?? "").trim().length > 0 || error.stderr.trim().length > 0)
  )
    return false;
  const text = `${error.message}\n${error.stderr}`.toLowerCase();
  return SSH_HOST_UNREACHABLE_PATTERNS.some((pattern) => text.includes(pattern));
}

interface UnreachableTargetRecord {
  readonly attempts: number;
  readonly blockedUntilMs: number;
  readonly lastError: SshCommandError;
}

const DEFAULT_REMOTE_PORT = 3773;
const REMOTE_PORT_SCAN_WINDOW = 200;
const SSH_READY_TIMEOUT_MS = 20_000;
const SSH_READY_PROBE_TIMEOUT_MS = 1_000;
// Probes through the forward pay several link round trips, about 4s at a 1s RTT.
const SSH_TUNNEL_READY_PROBE_TIMEOUT_MS = 5_000;
const TUNNEL_SHUTDOWN_TIMEOUT_MS = 2_000;
const TUNNEL_STDERR_TAIL_CHARS = 16_384;
const REMOTE_READY_TIMEOUT_MS = 60_000;
const REMOTE_LAUNCH_BASE_TIMEOUT_MS = 90_000;
// Matches the node-script launch command's ssh run without the launch lock wait.
const SSH_TUNNEL_CONNECT_TIMEOUT_MS = REMOTE_LAUNCH_BASE_TIMEOUT_MS;
const SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS = 100;
// Cold archive launches download and extract ~70 MB and may wait on an install lock.
// Lock waits must outlast both downloads and extraction; SSH must outlast install or wait plus readiness.
// Leave slack for verification and extraction, which have no timeout.
const REMOTE_ARCHIVE_CHECKSUMS_SECONDS = 30;
const REMOTE_ARCHIVE_DOWNLOAD_SECONDS = 1_200;
const REMOTE_ARCHIVE_LOCK_WAIT_SECONDS = 1_500;
const REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS = 3_000_000;
const RELAY_DOWNLOAD_STALL_TIMEOUT = Duration.minutes(1);
const RELAY_DOWNLOAD_RATE_WINDOW_MILLIS = Duration.toMillis(Duration.seconds(60));
const RELAY_DOWNLOAD_MINIMUM_BYTES_PER_WINDOW = 3 * 1024 * 1024;
const RELAY_DOWNLOAD_TRICKLE_DESCRIPTION = "download stayed below the minimum throughput";
const RELAY_DOWNLOAD_TRANSIENT_RETRIES = 3;
const RELAY_DOWNLOAD_RETRY_BASE_DELAY_MS = 500;
const RELAY_DOWNLOAD_MAX_PROGRESS_RESUMES = 32;
const REMOTE_REUSE_READY_TIMEOUT_MS = 2_000;
const REMOTE_PID_EXIT_WAIT_MS = 2_000;
// The server answers HTTP before it writes server-runtime.json, which is how
// a launch for another alias finds it.
const REMOTE_RUNTIME_RECORD_WAIT_SECONDS = 10;
// The desktop update wait runs under the home lock. Its last poll and the
// adoption after it each add a reuse probe, and the poll adds one sleep.
const REMOTE_UPDATE_WAIT_MS =
  DESKTOP_UPDATE_IN_PROGRESS_TTL_MS +
  2 * (REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS) +
  1_000;
// A launch waits this long for a server that holds the home to answer; its
// last poll adds a reuse probe.
const REMOTE_OWNER_WAIT_MS =
  REMOTE_READY_TIMEOUT_MS + REMOTE_REUSE_READY_TIMEOUT_MS + SSH_READY_PROBE_TIMEOUT_MS;
// A launch holds the home lock through up to two reuse probes, readiness, three
// server exit waits, the runtime record wait, the update wait, and the owner
// wait; each probe may overrun its deadline by one request.
const REMOTE_LAUNCH_LOCK_WAIT_SECONDS = Math.ceil(
  (REMOTE_READY_TIMEOUT_MS +
    2 * REMOTE_REUSE_READY_TIMEOUT_MS +
    3 * REMOTE_PID_EXIT_WAIT_MS +
    REMOTE_RUNTIME_RECORD_WAIT_SECONDS * 1000 +
    4 * SSH_READY_PROBE_TIMEOUT_MS +
    REMOTE_UPDATE_WAIT_MS +
    REMOTE_OWNER_WAIT_MS) /
    1000,
);
const REMOTE_LAUNCH_TIMEOUT_MS =
  REMOTE_LAUNCH_LOCK_WAIT_SECONDS * 1000 +
  REMOTE_UPDATE_WAIT_MS +
  REMOTE_OWNER_WAIT_MS +
  REMOTE_LAUNCH_BASE_TIMEOUT_MS;

export interface RemoteT3RunnerOptions {
  readonly replaceExistingServer?: boolean;
  readonly nodeScriptPath?: string | null;
  readonly nodeEngineRange?: string | null;
  readonly archiveVersion?: string | null;
  readonly releaseBaseUrl?: string | null;
  readonly relayCacheDirectory?: string;
}

type ReportInstallProgress = (progress: DesktopSshInstallProgress) => void;

export interface EnsureSshEnvironmentOptions {
  readonly claimTunnel?: boolean;
  readonly issuePairingToken?: boolean;
  readonly targetVersion?: string;
  readonly reportInstallProgress?: ReportInstallProgress;
  readonly passwordForTarget?: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<SshConnectionPassword | undefined, SshPasswordPromptError>;
  /**
   * Set by a caller asking for an explicit fresh attempt (a user retry or a typed password) so the
   * unreachable breaker's fast failure is skipped without resolving `passwordForTarget` first.
   */
  readonly bypassUnreachableBackoff?: boolean;
}

export interface SshEnvironmentManagerOptions {
  readonly resolveCliRunner?: Effect.Effect<RemoteT3RunnerOptions>;
  // Identifies this install to the remote across edits of a connection; null when unknown.
  readonly resolveLauncherId?: Effect.Effect<string | null>;
}

interface SshTunnelEntry {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly process: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
}

type SshEnvironmentEffectContext =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
  | SshAuth.SshPasswordPrompt;

type SshEnvironmentEffectError =
  | SshCommandError
  | SshInvalidTargetError
  | SshLaunchError
  | SshPairingError
  | SshReadinessError
  | SshPasswordPromptError
  | NetService.NetError;

function isNodeScriptRunner(runner: RemoteT3RunnerOptions | undefined): boolean {
  return Boolean(runner?.nodeScriptPath?.trim());
}

function sshRunnerLogFields(runner: RemoteT3RunnerOptions | undefined) {
  if (runner?.nodeScriptPath?.trim()) {
    return { runner: "node-script", nodeScriptPath: runner.nodeScriptPath.trim() };
  }
  if (runner?.archiveVersion?.trim()) {
    return { runner: "archive", archiveVersion: runner.archiveVersion.trim() };
  }
  return { runner: "archive" };
}

interface SshAuthOperationInput<T> {
  readonly key: string;
  readonly target: DesktopSshEnvironmentTarget;
  readonly password?: SshConnectionPassword;
  readonly operation: (
    authOptions: SshAuth.SshAuthOptions,
  ) => Effect.Effect<T, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
}

type SshConnectionPassword = {
  readonly value: Redacted.Redacted<string>;
  readonly source: "cloud-sandbox" | "manual";
};

interface SshAuthAttemptInput<T> extends SshAuthOperationInput<T> {
  readonly promptCount: number;
  readonly authSecret: string | null;
}

export interface SshEnvironmentManagerShape {
  readonly ensureEnvironment: (
    target: DesktopSshEnvironmentTarget,
    options?: EnsureSshEnvironmentOptions,
  ) => Effect.Effect<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  >;
  readonly finishTunnelClaim: (claim: string, retain: boolean) => Effect.Effect<void>;
  readonly disconnectEnvironment: (
    target: DesktopSshEnvironmentTarget,
  ) => Effect.Effect<void, SshEnvironmentEffectError, SshEnvironmentEffectContext>;
  /** Closes every tunnel, as the manager's scope finalizer does. */
  readonly closeAllTunnels: Effect.Effect<void>;
  /**
   * After a system sleep, an open tunnel's ssh may hold a dead connection it has not noticed
   * yet. Until each open tunnel answers a probe again, one that does not is replaced.
   */
  readonly markTunnelsUnverified: Effect.Effect<void>;
}

const RemoteLaunchResult = Schema.Struct({
  remotePort: Schema.Number,
  remoteHost: Schema.optional(Schema.Literals(["127.0.0.1", "::1"])),
  serverKind: Schema.optional(Schema.Literals(["external", "managed"])),
});

const RemotePairingResult = Schema.Struct({
  credential: Schema.String,
});

const decodeRemoteLaunchResult = Schema.decodeEffect(fromLenientJson(RemoteLaunchResult));
const decodeRemotePairingResult = Schema.decodeEffect(fromLenientJson(RemotePairingResult));

const decodeRemoteJsonOutput = <A, E>(
  stdout: string,
  decode: (input: string) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  decode(stdout).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        const jsonObject = extractJsonObject(stdout);
        if (jsonObject === stdout.trim()) {
          return yield* Effect.fail(error);
        }
        const exit = yield* Effect.exit(decode(jsonObject));
        if (Exit.isSuccess(exit)) {
          return exit.value;
        }
        return yield* Effect.fail(error);
      }),
    ),
  );

const decodeRemoteLaunchOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemoteLaunchResult);

const decodeRemotePairingOutput = (stdout: string) =>
  decodeRemoteJsonOutput(stdout, decodeRemotePairingResult);

const remoteNodeEngineCheckMain = function remoteNodeEngineCheckMain() {
  const range = process.argv[2] || "";
  const rawVersion =
    process.versions && process.versions.node ? process.versions.node : process.version;

  if (!satisfiesSemverRange(rawVersion, range)) {
    process.stderr.write(
      "Remote node " + rawVersion + " does not satisfy required range " + range + ".\n",
    );
    process.exit(1);
  }
};

function buildRemoteNodeEngineCheckScript(): string {
  return `${satisfiesSemverRange.toString()}
(${remoteNodeEngineCheckMain.toString()})();`;
}

function normalizeSshErrorMessage(stderr: string, fallbackMessage: string): string {
  const cleaned = stripOpenSshAdvisories(stderr);
  if (cleaned.length > 0) return cleaned;
  const raw = stderr.trim();
  return raw.length > 0 ? raw : fallbackMessage;
}

function stripTrailingNewlines(value: string): string {
  return value.replace(/\n+$/u, "");
}

function applyScriptPlaceholders(
  template: string,
  replacements: Readonly<Record<string, string>>,
): string {
  let result = template;
  for (const [token, value] of Object.entries(replacements)) {
    // A replacer function keeps `$$` and other `$` patterns in the value literal.
    result = result.replaceAll(`@@${token}@@`, () => value);
  }
  return result;
}

const REMOTE_PICK_PORT_SCRIPT = `const fs = require("node:fs");
const net = require("node:net");
const filePath = process.argv[2] ?? "";
const defaultPort = Number.parseInt(process.argv[3] ?? "", 10);
const scanWindow = Number.parseInt(process.argv[4] ?? "", 10);
const raw = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8").trim() : "";
const preferred = Number.parseInt(raw, 10);
const start = Number.isInteger(preferred) ? preferred : defaultPort;
const end = start + scanWindow;

function canBind(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close((error) => resolve(!error));
    });
  });
}

// macOS lets the bind above succeed while another process listens on
// *:<port>, so also skip any port that already answers on loopback.
function answersOnLoopback(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host: "127.0.0.1" });
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

(async () => {
  for (let port = start; port < end; port += 1) {
    const available = (await canBind(port)) && !(await answersOnLoopback(port));
    if (available) {
      process.stdout.write(String(port));
      return;
    }
  }
  process.exit(1);
})().catch(() => process.exit(1));
`;

const REMOTE_WAIT_READY_SCRIPT = `const http = require("node:http");
const port = Number.parseInt(process.argv[2] ?? "", 10);
const timeoutMs = Number.parseInt(process.argv[3] ?? "", 10);
const probeTimeoutMs = Number.parseInt(process.argv[4] ?? "", 10);
const host = process.argv[5] || "127.0.0.1";
if (!Number.isInteger(port) || !Number.isInteger(timeoutMs) || !Number.isInteger(probeTimeoutMs)) {
  process.exit(1);
}
const deadline = Date.now() + timeoutMs;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function probe() {
  return new Promise((resolve) => {
    const request = http.get(
      {
        hostname: host,
        port,
        path: "/",
        timeout: probeTimeoutMs,
      },
      (response) => {
        response.resume();
        response.once("end", () => {
          resolve(response.statusCode >= 200 && response.statusCode < 300 ? "ready" : "not-ready");
        });
        response.once("close", () => resolve("not-ready"));
      },
    );
    request.once("timeout", () => {
      request.destroy();
      resolve("not-ready");
    });
    request.once("error", (error) => resolve(error?.code === "ECONNREFUSED" ? "refused" : "not-ready"));
  });
}

(async () => {
  let refusedOnly = true;
  while (Date.now() < deadline) {
    const result = await probe();
    if (result === "ready") {
      process.exit(0);
    }
    refusedOnly &&= result === "refused";
    await sleep(100);
  }
  process.exit(refusedOnly ? 2 : 1);
})().catch(() => process.exit(1));
`;

const REMOTE_NODE_ENV_SCRIPT = `prepend_path_if_dir() {
  if [ -d "$1" ]; then
    case ":$PATH:" in
      *":$1:"*) ;;
      *) PATH="$1:$PATH" ;;
    esac
  fi
}

remote_node_satisfies_engine() {
  T3_NODE_ENGINE_RANGE=@@T3_NODE_ENGINE_RANGE@@
  if [ -z "$T3_NODE_ENGINE_RANGE" ]; then
    return 0
  fi
  node - "$T3_NODE_ENGINE_RANGE" <<'NODE'
@@T3_NODE_ENGINE_CHECK_SCRIPT@@
NODE
}

ensure_remote_node_path() {
  if command -v node >/dev/null 2>&1 && remote_node_satisfies_engine >/dev/null 2>&1; then
    return 0
  fi

  prepend_path_if_dir "$HOME/.local/bin"
  prepend_path_if_dir "$HOME/bin"
  prepend_path_if_dir "/opt/homebrew/bin"
  prepend_path_if_dir "/home/linuxbrew/.linuxbrew/bin"
  prepend_path_if_dir "/usr/local/bin"
  prepend_path_if_dir "/usr/bin"
  prepend_path_if_dir "/bin"

  if [ -z "\${VOLTA_HOME:-}" ]; then
    VOLTA_HOME="$HOME/.volta"
  fi
  export VOLTA_HOME
  prepend_path_if_dir "$VOLTA_HOME/bin"

  prepend_path_if_dir "$HOME/.asdf/shims"
  prepend_path_if_dir "$HOME/.asdf/bin"
  if [ ! -x "$HOME/.asdf/shims/node" ] && [ -s "$HOME/.asdf/asdf.sh" ]; then
    # shellcheck disable=SC1090
    . "$HOME/.asdf/asdf.sh"
  fi

  prepend_path_if_dir "$HOME/.local/share/mise/shims"
  prepend_path_if_dir "$HOME/.mise/shims"
  if ! command -v node >/dev/null 2>&1 && command -v mise >/dev/null 2>&1; then
    eval "$(mise activate sh)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${FNM_DIR:-}" ]; then
    FNM_DIR="$HOME/.local/share/fnm"
  fi
  export FNM_DIR
  prepend_path_if_dir "$FNM_DIR"
  prepend_path_if_dir "$HOME/.fnm"
  if ! command -v node >/dev/null 2>&1 && command -v fnm >/dev/null 2>&1; then
    eval "$(fnm env --shell bash)" >/dev/null 2>&1 || true
    fnm use --silent-if-unchanged >/dev/null 2>&1 || fnm use default >/dev/null 2>&1 || true
  fi

  prepend_path_if_dir "$HOME/.nodenv/bin"
  prepend_path_if_dir "$HOME/.nodenv/shims"
  if ! command -v node >/dev/null 2>&1 && command -v nodenv >/dev/null 2>&1; then
    eval "$(nodenv init -)" >/dev/null 2>&1 || true
  fi

  if [ -z "\${NVM_DIR:-}" ]; then
    NVM_DIR="$HOME/.nvm"
  fi
  export NVM_DIR

  if [ -s "$NVM_DIR/nvm.sh" ]; then
    # shellcheck disable=SC1090
    . "$NVM_DIR/nvm.sh"
    if ! command -v node >/dev/null 2>&1 && command -v nvm >/dev/null 2>&1; then
      nvm use --silent default >/dev/null 2>&1 || nvm use --silent node >/dev/null 2>&1 || nvm use --silent --lts >/dev/null 2>&1 || true
    fi
  fi

  if ! command -v node >/dev/null 2>&1 && [ -d "$NVM_DIR/versions/node" ]; then
    for T3_NODE_BIN in "$NVM_DIR"/versions/node/*/bin; do
      if [ -x "$T3_NODE_BIN/node" ]; then
        PATH="$T3_NODE_BIN:$PATH"
        export PATH
      fi
    done
  fi

  command -v node >/dev/null 2>&1 && remote_node_satisfies_engine
}
`;

const REMOTE_LOCK_SCRIPT = `t3_claim_guard() {
  if command -v flock >/dev/null 2>&1; then
    flock -n 9
  elif command -v perl >/dev/null 2>&1; then
    # macOS ships Perl but no flock command.
    perl -MFcntl=:flock -e 'flock(STDOUT, LOCK_EX | LOCK_NB) or do {
      exit 1 if $!{EWOULDBLOCK};
      die "Failed to lock $ARGV[0]: $!\\n";
    }' "$1" >&9
  else
    T3_GUARDED=0
  fi
}
T3_LOCK_HELD=0
T3_BREAK_HELD=0
t3_release_lock() {
  T3_RELEASE_OWNER=
  if [ "$T3_LOCK_HELD" = 1 ]; then
    { IFS= read -r T3_RELEASE_OWNER < "$1"; } 2>/dev/null || true
  fi
  if [ "$T3_LOCK_HELD" = 1 ] && [ "$T3_RELEASE_OWNER" = "$$" ]; then
    if [ "$T3_GUARDED" = 1 ]; then
      rm -f "$1"
    else
      # A waiter with a different PATH may have flock. Keep it from
      # reclaiming our PID while this unguarded unlink is pending.
      : >> "$1.releasing.$$"
      rm -f "$1"
      rm -f "$1.releasing.$$"
    fi
  fi
  T3_LOCK_HELD=0
  if [ "$T3_BREAK_HELD" = 1 ]; then
    rm -f "$1.break"
    T3_BREAK_HELD=0
  fi
  exec 9>&-
}
t3_pid_alive() {
  case "$1" in "" | 0* | *[!0-9]*) return 1 ;; esac
  kill -0 "$1" 2>/dev/null
}
t3_acquire_lock() {
  # Keep the guard inode in place. Even if the shell dies mid-release, its
  # rm inherits fd 9 and excludes the next owner until the unlink completes.
  exec 9>>"$1.guard"
  T3_GUARDED=1
  T3_LOCK_WAITED=0
  T3_LOCK_UNOWNED=0
  T3_BREAK_UNOWNED=0
  T3_WRITE_FAILURES=0
  while true; do
    T3_RC=0
    t3_claim_guard "$1" || T3_RC=$?
    if [ "$T3_RC" -gt 1 ]; then exit 1; fi
    # Older launchers serialize stale removal only on .break. Claim it
    # before reading the PID, or leave an abandoned marker in place.
    if [ "$T3_RC" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
      if (umask 077; set -C; { printf '%s\\n' "$$" || { rm -f "$1.break"; exit 3; }; } >"$1.break") 2>/dev/null; then
        T3_BREAK_HELD=1
      elif [ "$?" = 3 ] || ! T3_BREAK_OWNER="$(cat "$1.break" 2>/dev/null)"; then
        T3_RC=3
        T3_WRITE_PATH="$1.break"
      elif [ -z "$T3_BREAK_OWNER" ]; then
        T3_BREAK_UNOWNED=$((T3_BREAK_UNOWNED + 1))
        if [ "$T3_BREAK_UNOWNED" -lt 5 ]; then T3_RC=1; fi
      else
        T3_BREAK_UNOWNED=0
        if t3_pid_alive "$T3_BREAK_OWNER"; then T3_RC=1; fi
      fi
    fi
    if [ "$T3_RC" = 0 ]; then
      if [ "$T3_GUARDED" = 0 ] && [ "$T3_BREAK_HELD" = 0 ]; then
        printf 'Cannot safely recover %s.break. If no %s is running, remove %s.break and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      T3_UNSAFE=0
      if [ -d "$1" ] && [ ! -L "$1" ] && [ "$4" = installation ]; then
        # Older installers rename pid.tmp to pid and never take the guard.
        T3_ENTRY=
        if [ -e "$1/pid" ]; then T3_ENTRY=pid
        elif [ -e "$1/pid.tmp" ]; then T3_ENTRY=pid.tmp
        fi
        T3_OWNER=
        T3_STALE=0
        if [ -n "$T3_ENTRY" ] && { [ ! -f "$1/$T3_ENTRY" ] ||
          ! T3_OWNER="$(cat "$1/$T3_ENTRY" 2>/dev/null)" || t3_pid_alive "$T3_OWNER"; }; then
          T3_LOCK_UNOWNED=0
        elif [ "$T3_ENTRY" != pid ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
          if [ "$T3_LOCK_UNOWNED" -ge 5 ]; then T3_STALE=1; fi
        else
          T3_LOCK_UNOWNED=0
          case "$T3_OWNER" in "" | 0* | *[!0-9]*) ;; *) T3_STALE=1 ;; esac
        fi
        if [ "$T3_STALE" = 1 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            T3_UNSAFE=1
          else
            # Pin the directory across the reread and unlink. A replacement
            # directory keeps its own pid, and rmdir refuses a late publication.
            (
              cd "$1" 2>/dev/null || exit 0
              if [ "$T3_ENTRY" != pid ] && [ -e pid ]; then exit 0; fi
              if [ -f "$T3_ENTRY" ] && T3_CURRENT_OWNER="$(cat "$T3_ENTRY" 2>/dev/null)" &&
                [ "$T3_CURRENT_OWNER" = "$T3_OWNER" ] && ! t3_pid_alive "$T3_CURRENT_OWNER"; then
                rm -f "$T3_ENTRY"
              fi
              if [ . -ef "$1" ]; then rmdir "$1" 2>/dev/null || true; fi
            )
          fi
        fi
      elif [ -f "$1" ] && T3_OWNER="$(cat "$1" 2>/dev/null)"; then
        if [ -z "$T3_OWNER" ]; then
          T3_LOCK_UNOWNED=$((T3_LOCK_UNOWNED + 1))
        else
          T3_LOCK_UNOWNED=0
        fi
        if { [ -n "$T3_OWNER" ] || [ "$T3_LOCK_UNOWNED" -ge 5 ]; } && ! t3_pid_alive "$T3_OWNER"; then
          if [ "$T3_GUARDED" = 0 ] || [ -e "$1.releasing.$T3_OWNER" ]; then T3_UNSAFE=1; fi
          if ! T3_CURRENT_OWNER="$(cat "$1" 2>/dev/null)" || [ "$T3_CURRENT_OWNER" != "$T3_OWNER" ]; then
            T3_UNSAFE=0
          elif [ "$T3_UNSAFE" = 0 ] && [ "$4" = installation ]; then
            # Old installers can replace the file without taking either guard.
            # Update the opened inode only. Trailing newlines cover a longer old PID.
            if [ ! -L "$1" ] && (
              [ "$(cat "$1" 2>/dev/null)" = "$T3_OWNER" ] || exit 1
              printf '%s\\n\\n\\n\\n\\n\\n\\n\\n\\n\\n' "$$" >&8 || exit 3
            ) 8<>"$1"; then
              if [ "$(cat "$1" 2>/dev/null)" = "$$" ]; then
                T3_LOCK_HELD=1
                return 0
              fi
            elif [ "$?" = 3 ]; then
              T3_RC=3
              T3_WRITE_PATH="$1"
            fi
          elif [ "$T3_UNSAFE" = 0 ]; then
            rm -f "$1"
          fi
        fi
      else
        T3_LOCK_UNOWNED=0
      fi
      if [ "$T3_UNSAFE" = 1 ]; then
        printf 'Cannot safely recover %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
        exit 1
      fi
      # Desktop also claims the PID file with exclusive create.
      if [ ! -e "$1" ]; then
        if (umask 077; set -C; { printf '%s\\n' "$$" || exit 3; } >"$1") 2>/dev/null; then
          T3_LOCK_HELD=1
          return 0
        elif [ "$?" = 3 ]; then
          if [ "$T3_GUARDED" = 0 ]; then
            printf 'Failed to write lock %s. If no %s is running, remove %s and retry.\\n' "$1" "$4" "$1" >&2
            exit 1
          fi
          rm -f "$1"
          T3_RC=3
        elif [ ! -e "$1" ]; then
          T3_RC=3
        fi
        T3_WRITE_PATH="$1"
      fi
    fi
    if [ "$T3_RC" = 3 ]; then
      T3_WRITE_FAILURES=$((T3_WRITE_FAILURES + 1))
      if [ "$T3_WRITE_FAILURES" -gt 5 ] || [ "$T3_LOCK_WAITED" -ge "$2" ]; then
        printf 'Failed to write lock %s.\\n' "$T3_WRITE_PATH" >&2
        exit 1
      fi
    fi
    if [ "$T3_LOCK_WAITED" -ge "$2" ]; then break; fi
    if [ "$4" = installation ]; then printf 'T3_INSTALL_HEARTBEAT\\n' >&2 || exit 1; fi
    sleep 1
    T3_LOCK_WAITED=$((T3_LOCK_WAITED + 1))
  done
  printf 'Another %s %s has held %s for too long.\\n' "$3" "$4" "$1" >&2
  exit 1
}`;

const REMOTE_RUNNER_SCRIPT = `#!/bin/sh
set -eu
@@T3_NODE_ENV_SCRIPT@@
T3_NODE_SCRIPT_PATH=@@T3_NODE_SCRIPT_PATH@@
if [ -n "$T3_NODE_SCRIPT_PATH" ]; then
  # Dev mode: a source checkout on the remote. This is the only path that
  # needs Node, so Node discovery runs here and nowhere else.
  ensure_remote_node_path || true
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
    exit 1
  fi
  exec node "$T3_NODE_SCRIPT_PATH" "$@"
fi
T3_ARCHIVE_VERSION=@@T3_ARCHIVE_VERSION@@
if [ -z "$T3_ARCHIVE_VERSION" ]; then
  printf 'No t3 release version was provided for the remote runtime.\\n' >&2
  exit 1
fi
T3_SYSTEM_EXECUTABLE="$(command -v t3 2>/dev/null || true)"
if [ -n "$T3_SYSTEM_EXECUTABLE" ] && T3_SYSTEM_VERSION="$("$T3_SYSTEM_EXECUTABLE" --version 2>/dev/null)" && [ "$T3_SYSTEM_VERSION" = "t3 v$T3_ARCHIVE_VERSION" ]; then
  # A matching host-provided runtime supports platforms such as musl Linux,
  # where the portable release archive cannot run.
  exec "$T3_SYSTEM_EXECUTABLE" "$@"
fi
# Self-contained release archive: no Node, npm, or compiler on the remote.
# Unpacked into the pinned-runtime layout so \`t3 service install\` reuses it.
T3_RELEASE_BASE_URL=@@T3_RELEASE_BASE_URL@@
T3_RELEASE_BASE_URL_SHOWN=@@T3_RELEASE_BASE_URL_SHOWN@@
T3_RUNTIME_DIR="$HOME/.t3/runtime/versions/$T3_ARCHIVE_VERSION"
T3_DOWNLOAD_CACHE=""
if [ -n "\${T3_DOWNLOAD_ID:-}" ]; then
  case "$T3_DOWNLOAD_ID" in
    *[!a-zA-Z0-9_-]*) printf 'Invalid t3 download ID.\\n' >&2; exit 1 ;;
  esac
  T3_DOWNLOAD_CACHE="$HOME/.t3/runtime/downloads/$T3_ARCHIVE_VERSION/$T3_DOWNLOAD_ID"
fi
t3_runtime_ready() {
  [ -x "$T3_RUNTIME_DIR/t3" ] && [ "$(cat "$T3_RUNTIME_DIR/.install-complete" 2>/dev/null)" = "$T3_ARCHIVE_VERSION" ]
}
if t3_runtime_ready; then exec "$T3_RUNTIME_DIR/t3" "$@"; fi
mkdir -p "$HOME/.t3/runtime/versions"
T3_LOCK="$HOME/.t3/runtime/versions/.$T3_ARCHIVE_VERSION.install.lock"
T3_STAGING=
T3_DOWNLOAD_PID=""
${REMOTE_LOCK_SCRIPT}
t3_cleanup_install() {
  if [ -n "$T3_DOWNLOAD_PID" ]; then
    kill "$T3_DOWNLOAD_PID" 2>/dev/null || true
    wait "$T3_DOWNLOAD_PID" 2>/dev/null || true
  fi
  if [ -n "$T3_STAGING" ]; then rm -rf "$T3_STAGING"; fi
  t3_release_lock "$T3_LOCK"
}
trap t3_cleanup_install EXIT
trap 'exit 1' HUP INT PIPE TERM
t3_acquire_lock "$T3_LOCK" @@T3_ARCHIVE_LOCK_WAIT_SECONDS@@ "t3 $T3_ARCHIVE_VERSION" installation
if ! t3_runtime_ready; then
  # Keep aligned with CLI_ARCHIVE_PLATFORM_KEYS in packages/shared/src/cliRelease.ts.
  case "$(uname -s) $(uname -m)" in
    "Darwin arm64") T3_PLATFORM_KEY="darwin-arm64" ;;
    "Linux arm64" | "Linux aarch64") T3_PLATFORM_KEY="linux-arm64" ;;
    "Linux x86_64" | "Linux amd64") T3_PLATFORM_KEY="linux-x64" ;;
    *) printf 'Remote host %s has no t3 release archive.\\n' "$(uname -s) $(uname -m)" >&2; exit 1 ;;
  esac
  T3_ARCHIVE="t3-$T3_ARCHIVE_VERSION-$T3_PLATFORM_KEY.tar.gz"
  if ! command -v tar >/dev/null 2>&1; then
    printf 'Remote host needs tar to unpack %s. Install tar on it and try again.\\n' "$T3_ARCHIVE" >&2
    exit 1
  fi
  T3_STAGING="$(mktemp -d "$HOME/.t3/runtime/versions/.staging-XXXXXX")"
  t3_wait_for_install_command() {
    T3_DOWNLOAD_PID=$!
    while kill -0 "$T3_DOWNLOAD_PID" 2>/dev/null; do
      if [ "$1" = archive ]; then
        T3_BYTES="$(stat -c %s "$T3_PARTIAL" 2>/dev/null || stat -f %z "$T3_PARTIAL" 2>/dev/null || printf 0)"
        printf 'T3_INSTALL_PROGRESS:downloading:%s\\n' "$T3_BYTES" >&2 || exit 1
      else
        printf 'T3_INSTALL_HEARTBEAT\\n' >&2 || exit 1
      fi
      sleep 1
    done
    T3_STATUS=0
    wait "$T3_DOWNLOAD_PID" || T3_STATUS=$?
    T3_DOWNLOAD_PID=""
    return "$T3_STATUS"
  }
  t3_fetch() {
    T3_CACHED="$T3_DOWNLOAD_CACHE/\${2##*/}"
    if [ -n "$T3_DOWNLOAD_CACHE" ] && [ -f "$T3_CACHED" ]; then cp "$T3_CACHED" "$2" &
    elif command -v curl >/dev/null 2>&1; then curl -fsSL --connect-timeout 30 --max-time "$3" "$1" -o "$2" &
    elif command -v wget >/dev/null 2>&1; then wget -q --timeout=30 --tries=1 "$1" -O "$2" &
    else printf 'Remote host needs curl or wget to download %s.\\n' "$T3_ARCHIVE" >&2; return 1
    fi
    t3_wait_for_install_command heartbeat
  }
  T3_PARTIAL="$HOME/.t3/runtime/versions/.$T3_ARCHIVE.partial"
  t3_archive_download() {
    T3_URL="$1"
    if [ -n "$T3_DOWNLOAD_CACHE" ] && [ -f "$T3_DOWNLOAD_CACHE/$T3_ARCHIVE" ]; then
      cp "$T3_DOWNLOAD_CACHE/$T3_ARCHIVE" "$T3_STAGING/$T3_ARCHIVE" &
      t3_wait_for_install_command heartbeat
      return $?
    fi
    T3_RESUME=1
    while :; do
      if command -v curl >/dev/null 2>&1; then
        if [ "$T3_RESUME" = 1 ]; then set -- -C -; else set --; fi
        curl -fsSL "$@" --connect-timeout 30 --max-time @@T3_ARCHIVE_DOWNLOAD_SECONDS@@ "$T3_URL" -o "$T3_PARTIAL" &
      elif command -v wget >/dev/null 2>&1; then
        wget -qc --timeout=30 --tries=1 "$T3_URL" -O "$T3_PARTIAL" &
      else
        return 1
      fi
      T3_STATUS=0
      t3_wait_for_install_command archive || T3_STATUS=$?
      case "$T3_STATUS:$T3_RESUME" in
        0:*) break ;;
        33:1) rm -f "$T3_PARTIAL"; T3_RESUME=0 ;;
        *) return 1 ;;
      esac
    done
    ln "$T3_PARTIAL" "$T3_STAGING/$T3_ARCHIVE"
  }
  printf 'T3_INSTALL_PROGRESS:downloading:0\\n' >&2
  if ! t3_fetch "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/SHA256SUMS" "$T3_STAGING/SHA256SUMS" @@T3_ARCHIVE_CHECKSUMS_SECONDS@@ ||
     ! t3_archive_download "$T3_RELEASE_BASE_URL/v$T3_ARCHIVE_VERSION/$T3_ARCHIVE"; then
    printf 'T3_DOWNLOAD_FAILED:%s\\n' "$T3_ARCHIVE" >&2
    printf 'T3_DOWNLOAD_SOURCE:%s\\n' "$T3_RELEASE_BASE_URL" >&2
    printf 'Could not download t3 %s from %s. If this host cannot reach it, install t3 %s on it with https://t3.codes/install.sh (T3CODE_VERSION=%s; T3CODE_RELEASE_BASE_URL selects a mirror).\\n' "$T3_ARCHIVE_VERSION" "$T3_RELEASE_BASE_URL_SHOWN" "$T3_ARCHIVE_VERSION" "$T3_ARCHIVE_VERSION" >&2
    exit 1
  fi
  printf 'T3_INSTALL_PROGRESS:installing\\n' >&2
  T3_EXPECTED="$(grep " \\*\\{0,1\\}$T3_ARCHIVE$" "$T3_STAGING/SHA256SUMS" | cut -d' ' -f1)"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum < "$T3_STAGING/$T3_ARCHIVE" > "$T3_STAGING/hash" &
  else
    shasum -a 256 < "$T3_STAGING/$T3_ARCHIVE" > "$T3_STAGING/hash" &
  fi
  t3_wait_for_install_command heartbeat
  T3_ACTUAL="$(cut -d' ' -f1 "$T3_STAGING/hash")"
  if [ -z "$T3_EXPECTED" ] || [ "$T3_ACTUAL" != "$T3_EXPECTED" ]; then
    if [ -n "$T3_DOWNLOAD_CACHE" ]; then rm -rf "$T3_DOWNLOAD_CACHE"; else rm -f "$T3_PARTIAL"; fi
    printf 'Checksum mismatch for %s.\\n' "$T3_ARCHIVE" >&2; exit 1
  fi
  tar -xzf "$T3_STAGING/$T3_ARCHIVE" -C "$T3_STAGING" --strip-components=1 > "$T3_STAGING/tar.log" 2>&1 &
  if ! t3_wait_for_install_command heartbeat; then
    # Some tars (BusyBox) gunzip internally, so gzip is only blamed once extraction fails.
    if command -v gzip >/dev/null 2>&1; then cat "$T3_STAGING/tar.log" >&2
    else printf 'Remote host needs gzip to unpack %s. Install gzip on it and try again.\\n' "$T3_ARCHIVE" >&2
    fi
    exit 1
  fi
  rm -f "$T3_STAGING/$T3_ARCHIVE" "$T3_STAGING/SHA256SUMS" "$T3_STAGING/hash" "$T3_STAGING/tar.log"
  # Prove the binary runs here (libc, arch) before marking it ready, or every
  # later launch would exec a broken install instead of retrying.
  if ! "$T3_STAGING/t3" --version >/dev/null 2>&1; then
    printf 'The t3 %s executable does not run on this host.\\n' "$T3_ARCHIVE_VERSION" >&2; exit 1
  fi
  printf '%s\\n' "$T3_ARCHIVE_VERSION" > "$T3_STAGING/.install-complete"
  rm -rf "$T3_RUNTIME_DIR"
  mv "$T3_STAGING" "$T3_RUNTIME_DIR"
  rm -f "$T3_PARTIAL"
  [ -z "$T3_DOWNLOAD_CACHE" ] || rm -rf "$T3_DOWNLOAD_CACHE"
fi
t3_release_lock "$T3_LOCK"
trap - EXIT HUP INT PIPE TERM
exec "$T3_RUNTIME_DIR/t3" "$@"
`;

// kill -0 also passes for a zombie, a thread ID, and for root any account's process, so a PID
// counts only while both its real and effective uid are this account's: ps, else /proc
// (BusyBox ps has no -p), else not at all. A managed server must also run the serve command.
const REMOTE_MANAGED_SERVER_RUNNING_SCRIPT = `pid_ours() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  OWN_UID="$(id -u 2>/dev/null || true)"
  [ -n "$OWN_UID" ] || return 1
  if OWNER_STAT="$(ps -o stat= -p "$1" 2>/dev/null)" &&
    OWNER_UID="$(ps -o ruid= -o uid= -p "$1" 2>/dev/null)"; then
    case "$OWNER_STAT" in
      "" | *Z*) return 1 ;;
    esac
  elif [ -r "/proc/$1/status" ]; then
    OWNER_STAT="$(sed -n 's/^State:[[:space:]]*\\([A-Za-z]\\).*/\\1/p' "/proc/$1/status" 2>/dev/null || true)"
    OWNER_UID="$(sed -n 's/^Uid:[[:space:]]*\\([0-9]*\\)[[:space:]]*\\([0-9]*\\).*/\\1 \\2/p' "/proc/$1/status" 2>/dev/null || true)"
    # A thread has a status file too, under its process's Tgid.
    [ "$(sed -n 's/^Tgid:[[:space:]]*//p' "/proc/$1/status" 2>/dev/null || true)" = "$1" ] || return 1
    case "$OWNER_STAT" in
      "" | Z | X) return 1 ;;
    esac
  else
    return 1
  fi
  [ "$(printf '%s' "$OWNER_UID" | tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//')" = "$OWN_UID $OWN_UID" ]
}
managed_server_running() {
  pid_ours "$1" || return 1
  if MANAGED_ARGS="$(ps -ww -o args= -p "$1" 2>/dev/null)"; then
    case "$MANAGED_ARGS" in
      *" serve --host 127.0.0.1 --port "[0-9]*) return 0 ;;
    esac
    return 1
  fi
  ! ps -ww -o args= -p "$$" >/dev/null 2>&1
}`;

// NFS-shared homes can link ~/.t3 to a directory that does not exist yet, and
// mkdir -p fails with EEXIST on a dangling symlink, so create its target first.
const REMOTE_ENSURE_T3_HOME_SCRIPT = `if [ -L "$HOME/.t3" ] && [ ! -e "$HOME/.t3" ]; then
  (cd "$HOME" && mkdir -p "$(readlink .t3)")
fi`;

// The desktop app on the host also takes .launch.lock while it takes the home back from a managed server (DesktopHomeOwner.ts).
const REMOTE_LAUNCH_SCRIPT = `set -eu
# sh -s executes complete commands as they arrive. Parse the entire launch before
# taking the lock, then exit without waiting for SSH to deliver EOF.
{
@@T3_NODE_ENV_SCRIPT@@
STATE_KEY="$1"
LAUNCHER_ID="\${2:-}"
STATE_DIR="$HOME/.t3/ssh-launch/$STATE_KEY"
DEFAULT_SERVER_HOME="$HOME/.t3"
DEFAULT_RUNTIME_FILE="$DEFAULT_SERVER_HOME/userdata/server-runtime.json"
PORT_FILE="$STATE_DIR/port"
PID_FILE="$STATE_DIR/pid"
MANAGED_FILE="$STATE_DIR/managed"
LOG_FILE="$STATE_DIR/server.log"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
RUNNER_NEXT="$STATE_DIR/run-t3.next.$$"
LAUNCH_LOCK="$DEFAULT_SERVER_HOME/ssh-launch/.launch.lock"
PINNED_RUNNER="$STATE_DIR/pinned-runner.sh"
PINNED_NEXT="$STATE_DIR/pinned-runner.next.$$"
${REMOTE_LOCK_SCRIPT}
@@T3_ENSURE_T3_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
# The state directory and log are for their owner only. A umask set here would reach the server.
chmod 700 "$STATE_DIR"
cleanup_launch() {
  rm -f "$RUNNER_NEXT" "$PINNED_NEXT"
  t3_release_lock "$LAUNCH_LOCK"
}
trap cleanup_launch EXIT
# A dropped SSH session signals the launch (PIPE on its next write); exit so
# the lock is released.
trap 'exit 1' HUP INT PIPE TERM
cat >"$RUNNER_NEXT" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
T3_ARCHIVE_MODE=@@T3_ARCHIVE_MODE@@
@@T3_MANAGED_SERVER_RUNNING_SCRIPT@@
select_saved_runner() {
  [ "@@T3_REPLACE_EXISTING_SERVER@@" != "1" ] || return 1
  SAVED_STATE="$STATE_DIR"
  if [ "$T3_ARCHIVE_MODE" = "1" ] && [ -n "$LAUNCHER_ID" ] &&
     ! managed_server_running "$(cat "$PID_FILE" 2>/dev/null || true)"; then
    for SAVED_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
      [ "$SAVED_DIR" != "$STATE_DIR" ] && [ -x "$SAVED_DIR/run-t3.sh" ] &&
        [ "$(cat "$SAVED_DIR/managed" 2>/dev/null || true)" = "managed" ] &&
        [ "$(cat "$SAVED_DIR/launcher" 2>/dev/null || true)" = "$LAUNCHER_ID" ] &&
        managed_server_running "$(cat "$SAVED_DIR/pid" 2>/dev/null || true)" &&
        grep -Eq "^T3_ARCHIVE_VERSION='[0-9]" "$SAVED_DIR/run-t3.sh" || continue
      SAVED_STATE="$SAVED_DIR"
      break
    done
  fi
  SAVED_RUNNER="$SAVED_STATE/pinned-runner.sh"
  if [ ! -x "$SAVED_RUNNER" ]; then
    [ "$T3_ARCHIVE_MODE" = "1" ] || return 1
    SAVED_RUNNER="$SAVED_STATE/run-t3.sh"
  fi
  [ -x "$SAVED_RUNNER" ] || return 1
  if awk '
    NR == FNR {
      if ($0 ~ /^T3_ARCHIVE_VERSION=\\047[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?\\047$/) version = $0
      if ($0 ~ /^T3_RELEASE_BASE_URL=\\047.*\\047$/) release = $0
      next
    }
    FNR == 1 && (!version || !release) { exit 1 }
    /^T3_NODE_SCRIPT_PATH=/ { print "T3_NODE_SCRIPT_PATH=\\047\\047"; next }
    /^T3_ARCHIVE_VERSION=/ { print version; next }
    /^T3_RELEASE_BASE_URL=/ { print release; next }
    { print }
  ' "$SAVED_RUNNER" "$RUNNER_NEXT" > "$PINNED_NEXT"; then
    :
  elif [ "$SAVED_RUNNER" = "$SAVED_STATE/pinned-runner.sh" ]; then
    cp "$SAVED_RUNNER" "$PINNED_NEXT"
  else
    return 1
  fi
  T3_ARCHIVE_MODE=1
  cmp -s "$PINNED_NEXT" "$RUNNER_NEXT" && return 1
  mv "$PINNED_NEXT" "$RUNNER_NEXT"
  chmod 700 "$RUNNER_NEXT"
}
select_saved_runner || true
chmod 700 "$RUNNER_NEXT"
if [ "$T3_ARCHIVE_MODE" = "1" ]; then
  # The archive ships the helpers below inside the executable; the remote
  # needs no Node at all. Resolving the runner once here also downloads the
  # archive before the port and readiness probes rely on it.
  "$RUNNER_NEXT" --version >/dev/null
elif ! ensure_remote_node_path; then
  if ! command -v node >/dev/null 2>&1; then
    printf 'Remote host is missing node on PATH. Install Node or configure a supported version manager for non-interactive shells.\\n' >&2
  fi
  exit 1
fi
# Hold the home lock until the server is recorded and ready for other launches to reuse.
t3_acquire_lock "$LAUNCH_LOCK" @@T3_LAUNCH_LOCK_WAIT_SECONDS@@ "T3 server" launch
if select_saved_runner; then
  "$RUNNER_NEXT" --version >/dev/null
fi
RUNNER_CHANGED=0
if [ ! -f "$RUNNER_FILE" ] || ! cmp -s "$RUNNER_NEXT" "$RUNNER_FILE"; then
  RUNNER_CHANGED=1
fi
ACTIVE_RUNNER="$RUNNER_NEXT"
# Desktops with the same connection details share this record. A server
# another desktop launched is only borrowed: it is neither replaced nor
# claimed here, and that desktop's ID stays on record.
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
FOREIGN_LAUNCHER=0
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  FOREIGN_LAUNCHER=1
elif [ -n "$LAUNCHER_ID" ]; then
  printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
fi
pick_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$ACTIVE_RUNNER" __ssh-helper pick-port "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@"
    return
  fi
  node - "$PORT_FILE" "@@T3_DEFAULT_REMOTE_PORT@@" "@@T3_REMOTE_PORT_SCAN_WINDOW@@" <<'NODE'
@@T3_PICK_PORT_SCRIPT@@
NODE
}
wait_ready() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    # Older cached archives accept only three positional arguments on the IPv4 path.
    if [ -z "$REMOTE_HOST" ] || [ "$REMOTE_HOST" = "127.0.0.1" ]; then
      "$ACTIVE_RUNNER" __ssh-helper wait-ready "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@"
    else
      "$ACTIVE_RUNNER" __ssh-helper wait-ready "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@" "$REMOTE_HOST"
    fi
    return
  fi
  node - "$REMOTE_PORT" "$1" "@@T3_READY_PROBE_TIMEOUT_MS@@" "$REMOTE_HOST" <<'NODE'
@@T3_WAIT_READY_SCRIPT@@
NODE
}
wait_for_pid_exit() {
  PID_TO_WAIT="$1"
  WAIT_COUNT=0
  while kill -0 "$PID_TO_WAIT" 2>/dev/null && [ "$WAIT_COUNT" -lt @@T3_PID_EXIT_WAIT_TICKS@@ ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
}
# kill -0 also succeeds for a server that exited but was not reaped yet, so
# a zombie does not count as running. Without ps to tell, trust kill -0.
server_running() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  case "$(ps -o stat= -p "$1" 2>/dev/null || true)" in
    *Z*) return 1 ;;
  esac
}
# The server publishes its runtime record only after it answers, so one that
# has published and now refuses every connection has closed its listener to
# shut down; a starting server has not published yet. Exit 2 means refused.
# READY_STATUS 0 means it just answered, so reuse need not wait again.
managed_server_stopping() {
  READY_STATUS=1
  [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ] || return 1
  READY_STATUS=0
  wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@" || READY_STATUS=$?
  [ "$READY_STATUS" -eq 2 ]
}
# Both are SQLite locks the OS drops with their holder: a server holds
# server-owner.sqlite, and a boot service holds service-serving.lock from
# before it starts a server, between two of them during its own update, until
# it stops or idles behind another server.
home_owned() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$ACTIVE_RUNNER" __ssh-helper home-owned "$DEFAULT_SERVER_HOME" 2>/dev/null
    return
  fi
  node - "$DEFAULT_SERVER_HOME" 2>/dev/null <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const held = (file) => {
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
    return false;
  } catch (error) {
    return error?.errcode === 5;
  } finally {
    db.close();
  }
};
const home = process.argv[2];
process.exitCode =
  held(path.join(home, "runtime", "service-serving.lock")) ||
  held(path.join(home, "userdata", "server-owner.sqlite"))
    ? 0
    : 1;
NODE
}
# A home shared between machines has one owner lock for all of them. The server
# also locks a file named <boot and PID namespace>@<hostname> (serverOwnerMachine.ts),
# so one held under another machine's name is a server that no PID or loopback
# port here reaches. Prints that hostname. Linux only.
owner_elsewhere() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$ACTIVE_RUNNER" __ssh-helper owner-elsewhere "$DEFAULT_SERVER_HOME" 2>/dev/null
    return
  fi
  node - "$DEFAULT_SERVER_HOME/userdata/server-owner-machines" 2>/dev/null <<'NODE'
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const dir = process.argv[2];
const machine = (
  fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() +
  "-" +
  fs.readlinkSync("/proc/self/ns/pid")
).replace(/[^a-z0-9-]/gi, "");
for (const entry of fs.readdirSync(dir)) {
  const at = entry.indexOf("@");
  if (at <= 0 || !entry.endsWith(".sqlite") || entry.slice(0, at) === machine) continue;
  let db;
  try {
    db = new DatabaseSync(path.join(dir, entry), { readOnly: true });
    db.exec("PRAGMA busy_timeout = 0; SELECT 1 FROM sqlite_schema;");
  } catch (error) {
    if (error?.errcode === 5) {
      process.stdout.write(entry.slice(at + 1, -".sqlite".length));
      break;
    }
  } finally {
    db?.close();
  }
}
NODE
}
resolve_default_runtime_port() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$ACTIVE_RUNNER" __ssh-helper runtime-port "$DEFAULT_RUNTIME_FILE"
    return
  fi
  node - "$DEFAULT_RUNTIME_FILE" <<'NODE'
const fs = require("node:fs");
const runtimePath = process.argv[2] ?? "";
try {
	  const runtime = JSON.parse(fs.readFileSync(runtimePath, "utf8"));
	  const pid = Number(runtime.pid);
	  const port = Number(runtime.port);
	  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port)) {
	    process.exit(1);
	  }
  const origin = new URL(String(runtime.origin ?? ""));
  const host =
    origin.hostname === "[::1]"
      ? "::1"
      : ["127.0.0.1", "localhost"].includes(origin.hostname)
        ? "127.0.0.1"
        : "";
  if (origin.protocol !== "http:" || !host) {
    process.exit(1);
  }
  process.kill(pid, 0);
  process.stdout.write(\`\${pid} \${port} \${host}\`);
} catch {
  process.exit(1);
}
NODE
}
# This script ships with the SSH client; older clients do not honor this marker.
update_remaining() {
  if [ "$T3_ARCHIVE_MODE" = "1" ]; then
    "$ACTIVE_RUNNER" __ssh-helper update-remaining "$DEFAULT_SERVER_HOME/runtime/@@T3_UPDATE_MARKER_FILE@@"
    return
  fi
  node - "$DEFAULT_SERVER_HOME/runtime/@@T3_UPDATE_MARKER_FILE@@" <<'NODE'
const fs = require("node:fs");
const path = process.argv[2];
try {
  const { startedAt, expiresAt } = JSON.parse(fs.readFileSync(path, "utf8"));
  const now = Date.now();
  if (Number.isFinite(startedAt) && Number.isFinite(expiresAt) &&
      startedAt <= now && expiresAt > now && expiresAt > startedAt) {
    process.stdout.write(String(Math.min(expiresAt - now, @@T3_UPDATE_TTL_MS@@)));
  }
} catch {}
NODE
}
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
# The loopback address the server listens on: 127.0.0.1, or ::1 for an adopted server.
REMOTE_HOST="127.0.0.1"
adopt_default_server() {
DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
DEFAULT_RUNTIME_PID=""
DEFAULT_REMOTE_PORT=""
DEFAULT_REMOTE_HOST="127.0.0.1"
ADOPTED_PID=""
REMOTE_HOST="127.0.0.1"
if [ -n "$DEFAULT_RUNTIME_INFO" ] && pid_ours "\${DEFAULT_RUNTIME_INFO%% *}"; then
  DEFAULT_RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
  DEFAULT_REMOTE_PORT="\${DEFAULT_RUNTIME_INFO#* }"
  case "$DEFAULT_REMOTE_PORT" in
    *" "*)
      DEFAULT_REMOTE_HOST="\${DEFAULT_REMOTE_PORT#* }"
      DEFAULT_REMOTE_PORT="\${DEFAULT_REMOTE_PORT%% *}"
      ;;
  esac
  REMOTE_HOST="$DEFAULT_REMOTE_HOST"
else
  # Once its server is gone, another OS account can listen on the recorded port.
  DEFAULT_RUNTIME_INFO=""
fi
# The managed server runs on the default home, so it writes the default
# runtime file too. When that file names the PID this launcher recorded as
# managed, it describes our own server and its real port, not one to adopt.
if [ -n "$DEFAULT_REMOTE_PORT" ] && [ "$REMOTE_MANAGED" = "managed" ] && [ "$DEFAULT_RUNTIME_PID" = "$REMOTE_PID" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  return 0
elif [ -n "$DEFAULT_REMOTE_PORT" ]; then
  REMOTE_PORT="$DEFAULT_REMOTE_PORT"
  if wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
    ADOPTED_PID="$DEFAULT_RUNTIME_PID"
    if [ "$REMOTE_MANAGED" = "managed" ]; then
      if [ "$FOREIGN_LAUNCHER" -eq 1 ] && managed_server_running "$REMOTE_PID"; then
        REMOTE_MANAGED="external"
        return 0
      fi
      if managed_server_running "$REMOTE_PID"; then
        kill "$REMOTE_PID" 2>/dev/null || true
        wait_for_pid_exit "$REMOTE_PID"
      fi
      REMOTE_PID=""
      REMOTE_PORT="$DEFAULT_REMOTE_PORT"
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
      REMOTE_PID=""
      REMOTE_MANAGED="external"
    fi
    return 0
  else
    REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    REMOTE_PORT="$(cat "$PORT_FILE" 2>/dev/null || true)"
    REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
    REMOTE_HOST="127.0.0.1"
  fi
fi
return 1
}
# Editing a connection's alias, host, user or port changes its key, so the
# adopted server may be one this desktop started under another key. Ownership
# then moves here, leaving one managed record, so updates keep replacing it.
# Another desktop's server stays external. Only this first adoption runs
# before the replace decision, which the previous key's runner settles.
if adopt_default_server && [ -n "$ADOPTED_PID" ] && [ -n "$LAUNCHER_ID" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    [ "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" = "$ADOPTED_PID" ] && managed_server_running "$ADOPTED_PID" || continue
    [ "$(cat "$SIBLING_DIR/launcher" 2>/dev/null || true)" = "$LAUNCHER_ID" ] || break
    REMOTE_PID="$ADOPTED_PID"
    REMOTE_MANAGED="managed"
    printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
    printf 'managed\\n' >"$MANAGED_FILE"
    printf 'external\\n' >"$SIBLING_DIR/managed"
    rm -f "$SIBLING_DIR/pid"
    if [ "@@T3_REPLACE_EXISTING_SERVER@@" != "1" ] && [ -x "$SIBLING_DIR/pinned-runner.sh" ]; then
      cp "$SIBLING_DIR/pinned-runner.sh" "$PINNED_NEXT"
      chmod 700 "$PINNED_NEXT"
      mv "$PINNED_NEXT" "$PINNED_RUNNER"
      cp "$PINNED_RUNNER" "$RUNNER_NEXT"
      T3_ARCHIVE_MODE=1
    elif [ "@@T3_REPLACE_EXISTING_SERVER@@" != "1" ] && [ "$T3_ARCHIVE_MODE" = "1" ] &&
         [ "\${SAVED_STATE:-}" = "$SIBLING_DIR" ]; then
      rm -f "$PINNED_RUNNER"
    fi
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
    FOREIGN_LAUNCHER=0
    RUNNER_CHANGED=1
    if cmp -s "$RUNNER_NEXT" "$SIBLING_DIR/run-t3.sh"; then
      RUNNER_CHANGED=0
    fi
    break
  done
fi
if [ "@@T3_REPLACE_EXISTING_SERVER@@" = "1" ]; then
  if [ "$FOREIGN_LAUNCHER" -eq 1 ] && managed_server_running "$REMOTE_PID"; then
    printf 'Another desktop owns this SSH server. Update it from that desktop.\\n' >&2
    exit 1
  fi
  if [ "$REMOTE_MANAGED" = "external" ]; then
    printf 'This server was started outside SSH management. Update it manually with its original options; it was left running.\\n' >&2
    exit 1
  fi
  # Keep the verified selection even if the desktop cannot establish its next tunnel.
  cp "$RUNNER_NEXT" "$PINNED_NEXT"
  chmod 700 "$PINNED_NEXT"
  mv "$PINNED_NEXT" "$PINNED_RUNNER"
fi
if [ "$FOREIGN_LAUNCHER" -eq 0 ] || ! managed_server_running "$REMOTE_PID"; then
  mv "$RUNNER_NEXT" "$RUNNER_FILE"
  ACTIVE_RUNNER="$RUNNER_FILE"
fi
if [ "$REMOTE_MANAGED" = "external" ]; then
  # A server adopted above has just answered. While it is still alive, probing
  # it again could catch a momentary stall and launch a second server beside it.
  if server_running "$ADOPTED_PID"; then
    :
  else
    # Only a live runtime record, adopted above, shows this account's server still owns the
    # recorded port. Once that server is gone, another OS account can listen there.
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
elif [ -n "$REMOTE_PORT" ] && managed_server_running "$REMOTE_PID"; then
  if [ "$FOREIGN_LAUNCHER" -eq 0 ] && { [ "@@T3_REPLACE_EXISTING_SERVER@@" = "1" ] || { [ "$T3_ARCHIVE_MODE" = "0" ] && [ "$RUNNER_CHANGED" -eq 1 ]; }; }; then
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    if server_running "$REMOTE_PID"; then
      printf 'The managed T3 server did not stop. Retry after stopping it manually.\\n' >&2
      exit 1
    fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif managed_server_stopping; then
    wait_for_pid_exit "$REMOTE_PID"
    # A server already in its teardown ignores another SIGTERM and has no exit deadline.
    if managed_server_running "$REMOTE_PID"; then
      kill -9 "$REMOTE_PID" 2>/dev/null || true
      wait_for_pid_exit "$REMOTE_PID"
    fi
    if managed_server_running "$REMOTE_PID"; then
      printf 'The previous remote T3 server (PID %s) is still shutting down. Retry once it has exited.\\n' "$REMOTE_PID" >&2
      exit 1
    fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  elif [ "$READY_STATUS" -ne 0 ] && ! wait_ready "@@T3_READY_TIMEOUT_MS@@"; then
    printf 'Remote T3 server is still running but did not become ready. Retry the connection; the server was left running.\\n' >&2
    exit 1
  elif [ "$FOREIGN_LAUNCHER" -eq 1 ]; then
    REMOTE_MANAGED="external"
  fi
else
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
fi
# The server may answer long before it publishes its runtime record, or never
# publish one; another alias's launch record still names it. Only one server
# owns the home, so the first live one decides.
if [ -z "$REMOTE_PORT" ] && [ -z "$DEFAULT_RUNTIME_INFO" ]; then
  for SIBLING_DIR in "$DEFAULT_SERVER_HOME"/ssh-launch/*; do
    [ "$SIBLING_DIR" != "$STATE_DIR" ] && [ "$(cat "$SIBLING_DIR/managed" 2>/dev/null || true)" = "managed" ] || continue
    managed_server_running "$(cat "$SIBLING_DIR/pid" 2>/dev/null || true)" || continue
    REMOTE_PORT="$(cat "$SIBLING_DIR/port" 2>/dev/null || true)"
    REMOTE_HOST="127.0.0.1"
    if [ -n "$REMOTE_PORT" ] && wait_ready "@@T3_REUSE_READY_TIMEOUT_MS@@"; then
      REMOTE_MANAGED="external"
      rm -f "$PID_FILE"
      printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
      printf 'external\\n' >"$MANAGED_FILE"
    else
      REMOTE_PORT=""
    fi
    break
  done
fi
if [ -z "$REMOTE_PORT" ]; then
  # The sleep count bounds a host clock that stops advancing.
  UPDATE_WAITED=0
  UPDATE_SAW_MARKER=0
  while [ "$UPDATE_WAITED" -le @@T3_UPDATE_TTL_SECONDS@@ ]; do
    UPDATE_REMAINING="$(update_remaining 2>/dev/null || true)"
    [ -n "$UPDATE_REMAINING" ] || break
    UPDATE_SAW_MARKER=1
    [ "$UPDATE_WAITED" -lt @@T3_UPDATE_TTL_SECONDS@@ ] || break
    if adopt_default_server; then break; fi
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
    sleep 1
    UPDATE_WAITED=$((UPDATE_WAITED + 1))
  done
  # The desktop clears the marker after publishing runtime, possibly before the first marker read,
  # so refresh once more before falling back. A cleanly stopped server leaves no runtime file.
  if { [ "$UPDATE_SAW_MARKER" -eq 1 ] || [ -f "$DEFAULT_RUNTIME_FILE" ]; } && [ -z "$REMOTE_PORT" ] && ! adopt_default_server; then
    REMOTE_PID=""
    REMOTE_PORT=""
    REMOTE_MANAGED=""
  fi
fi
# A server that holds the home without answering yet is still starting, and a
# boot service holds it between two servers while it updates. A second server
# would lose the home to it or take the home from it, so wait while the home is
# held and start one only once it is free. The managed server an update just
# stopped may still be exiting. The sleep count bounds a host clock that stops.
OWNER_WAITED=0
OWNER_DEADLINE=$(($(date +%s) + @@T3_READY_TIMEOUT_SECONDS@@))
while [ -z "$REMOTE_PORT" ] && ! managed_server_running "$(cat "$PID_FILE" 2>/dev/null || true)" && home_owned; do
  if adopt_default_server; then break; fi
  REMOTE_PID=""
  REMOTE_PORT=""
  REMOTE_MANAGED=""
  OWNER_HOST="$(owner_elsewhere || true)"
  if [ -n "$OWNER_HOST" ]; then
    printf 'The T3 server that holds %s runs on %s, which shares this home directory, so no server was started here. To use T3 on both machines, stop that server and replace %s with a symlink to a directory on a disk the machines do not share. Each machine then has its own T3 home.\\n' "$DEFAULT_SERVER_HOME" "$OWNER_HOST" "$DEFAULT_SERVER_HOME" >&2
    exit 1
  fi
  if [ "$OWNER_WAITED" -ge @@T3_READY_TIMEOUT_SECONDS@@ ] || [ "$(date +%s)" -ge "$OWNER_DEADLINE" ]; then
    printf 'A T3 server or boot service holds %s but did not become ready, so no second server was started. Retry once it has started.\\n' "$DEFAULT_SERVER_HOME" >&2
    exit 1
  fi
  sleep 1
  OWNER_WAITED=$((OWNER_WAITED + 1))
done
if [ -z "$REMOTE_PORT" ]; then
  REMOTE_HOST="127.0.0.1"
  REMOTE_PORT="$(pick_port)" || true
  if [ -z "$REMOTE_PORT" ]; then
    if [ "$T3_ARCHIVE_MODE" = "1" ]; then
      printf 'Failed to find an available port on the remote host.\\n' >&2
    else
      printf 'Failed to find an available port on the remote host. Ensure node is available on PATH.\\n' >&2
    fi
    exit 1
  fi
  # Start this launch's log empty. Unlink rather than truncate: a process from an
  # earlier launch can still hold the old log open and keep writing to it.
  rm -f "$LOG_FILE"
  (umask 077 && : >"$LOG_FILE")
  nohup env T3CODE_NO_BROWSER=1 "$RUNNER_FILE" serve --host 127.0.0.1 --port "$REMOTE_PORT" --base-dir "$DEFAULT_SERVER_HOME" 9>&- >>"$LOG_FILE" 2>&1 < /dev/null &
  REMOTE_PID="$!"
  printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
  printf '%s\\n' "$REMOTE_PORT" >"$PORT_FILE"
  printf 'managed\\n' >"$MANAGED_FILE"
  # A stop keeps the launcher file; it must name this server's owner.
  if [ -n "$LAUNCHER_ID" ]; then
    printf '%s\\n' "$LAUNCHER_ID" >"$STATE_DIR/launcher"
  else
    rm -f "$STATE_DIR/launcher"
  fi
  if ! wait_ready "@@T3_READY_TIMEOUT_MS@@"; then
    printf 'Remote T3 server did not become ready on 127.0.0.1:%s.\\n' "$REMOTE_PORT" >&2
    if [ -s "$LOG_FILE" ]; then
      tail -n 80 "$LOG_FILE" >&2 2>/dev/null || true
    else
      printf 'It wrote nothing to %s, so it exited before producing any output.\\n' "$LOG_FILE" >&2
    fi
    kill "$REMOTE_PID" 2>/dev/null || true
    wait_for_pid_exit "$REMOTE_PID"
    rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
    exit 1
  fi
  # Keep the lock until another alias's launch can find this server, or it
  # would start a second one that loses the home's owner lock.
  RECORD_DEADLINE=$(($(date +%s) + @@T3_RUNTIME_RECORD_WAIT_SECONDS@@))
  while [ "$(date +%s)" -lt "$RECORD_DEADLINE" ]; do
    DEFAULT_RUNTIME_INFO="$(resolve_default_runtime_port 2>/dev/null || true)"
    [ "\${DEFAULT_RUNTIME_INFO%% *}" = "$REMOTE_PID" ] && break
    # A host wrapper can spawn the server instead of replacing itself.
    RUNTIME_PID="\${DEFAULT_RUNTIME_INFO%% *}"
    RUNTIME_PORT="\${DEFAULT_RUNTIME_INFO#* }"
    if [ "\${RUNTIME_PORT%% *}" = "$REMOTE_PORT" ] && managed_server_running "$RUNTIME_PID"; then
      RUNTIME_ANCESTOR="$RUNTIME_PID"
      while [ -n "$RUNTIME_ANCESTOR" ] && [ "$RUNTIME_ANCESTOR" != "1" ] && [ "$RUNTIME_ANCESTOR" != "$REMOTE_PID" ]; do
        RUNTIME_ANCESTOR="$(ps -o ppid= -p "$RUNTIME_ANCESTOR" 2>/dev/null | tr -d '[:space:]')"
      done
      if [ "$RUNTIME_ANCESTOR" = "$REMOTE_PID" ]; then
        REMOTE_PID="$RUNTIME_PID"
        printf '%s\\n' "$REMOTE_PID" >"$PID_FILE"
        break
      fi
    fi
    sleep 0.1
  done
fi
REMOTE_HOST_FIELD=""
if [ "$REMOTE_HOST" = "::1" ]; then
  REMOTE_HOST_FIELD='"remoteHost":"::1",'
fi
printf '{"remotePort":%s,%s"serverKind":"%s"}\\n' "$REMOTE_PORT" "$REMOTE_HOST_FIELD" "\${REMOTE_MANAGED:-managed}"
exit 0
}
`;

const REMOTE_PAIRING_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
DEFAULT_SERVER_HOME="$HOME/.t3"
RUNNER_FILE="$STATE_DIR/run-t3.sh"
@@T3_ENSURE_T3_HOME_SCRIPT@@
mkdir -p "$STATE_DIR"
RUNNER_NEXT="$STATE_DIR/pairing-runner.next.$$"
trap 'rm -f "$RUNNER_NEXT"' EXIT
if [ -x "$RUNNER_FILE" ]; then
  exec "$RUNNER_FILE" auth pairing create --base-dir "$DEFAULT_SERVER_HOME" --json
elif [ -x "$STATE_DIR/pinned-runner.sh" ]; then
  cp "$STATE_DIR/pinned-runner.sh" "$RUNNER_NEXT"
else
cat >"$RUNNER_NEXT" <<'SH'
@@T3_RUNNER_SCRIPT@@
SH
fi
chmod 700 "$RUNNER_NEXT"
"$RUNNER_NEXT" auth pairing create --base-dir "$DEFAULT_SERVER_HOME" --json
`;

const REMOTE_STOP_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
PID_FILE="$STATE_DIR/pid"
PORT_FILE="$STATE_DIR/port"
MANAGED_FILE="$STATE_DIR/managed"
LAUNCHER_ID="@@T3_LAUNCHER_ID@@"
RECORDED_LAUNCHER="$(cat "$STATE_DIR/launcher" 2>/dev/null || true)"
# Another desktop with the same connection details launched this server.
if [ -n "$LAUNCHER_ID" ] && [ -n "$RECORDED_LAUNCHER" ] && [ "$RECORDED_LAUNCHER" != "$LAUNCHER_ID" ]; then
  printf '{"stopped":false}\\n'
  exit 0
fi
REMOTE_MANAGED="$(cat "$MANAGED_FILE" 2>/dev/null || true)"
REMOTE_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
@@T3_MANAGED_SERVER_RUNNING_SCRIPT@@
if [ "$REMOTE_MANAGED" != "external" ] && managed_server_running "$REMOTE_PID"; then
  kill "$REMOTE_PID" 2>/dev/null || true
  WAIT_COUNT=0
  # An exited server that nobody reaps still passes kill -0.
  while managed_server_running "$REMOTE_PID" && [ "$WAIT_COUNT" -lt 20 ]; do
    WAIT_COUNT=$((WAIT_COUNT + 1))
    sleep 0.1
  done
  if managed_server_running "$REMOTE_PID"; then
    printf 'Remote T3 server with PID %s did not stop within 2 seconds. Its ownership files were kept.\\n' "$REMOTE_PID" >&2
    exit 1
  fi
fi
rm -f "$PID_FILE" "$PORT_FILE" "$MANAGED_FILE"
printf '{"stopped":true}\\n'
`;

const REMOTE_LOG_TAIL_SCRIPT = `set -eu
STATE_DIR="$HOME/.t3/ssh-launch/@@T3_STATE_KEY@@"
LOG_FILE="$STATE_DIR/server.log"
if [ -f "$LOG_FILE" ]; then
  tail -n 80 "$LOG_FILE" 2>/dev/null || true
fi
`;

export class SshInvalidArchiveVersionError extends Schema.TaggedError<
  SshInvalidArchiveVersionError,
  { readonly brand: unique symbol }
>()("SshInvalidArchiveVersionError", { archiveVersion: Schema.String }) {
  override get message(): string {
    return `'${this.archiveVersion}' is not an exact t3 version and cannot name a runtime directory.`;
  }
}

// The version becomes a directory name the runner removes and recreates, so
// it must be one exact SemVer segment: no separators, no `..`, no shell
// metacharacters beyond what SemVer allows.
const EXACT_ARCHIVE_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

export class SshMissingRunnerError extends Schema.TaggedError<
  SshMissingRunnerError,
  { readonly brand: unique symbol }
>()("SshMissingRunnerError", {}) {
  override get message(): string {
    return "A remote t3 runner needs an archive version or a node script path.";
  }
}

export function buildRemoteT3RunnerScript(input?: RemoteT3RunnerOptions): string {
  const nodeScriptPath = input?.nodeScriptPath?.trim() || "";
  const archiveVersion = input?.archiveVersion?.trim() || "";
  if (nodeScriptPath === "" && archiveVersion === "") {
    throw new SshMissingRunnerError();
  }
  if (archiveVersion !== "" && !EXACT_ARCHIVE_VERSION.test(archiveVersion)) {
    throw new SshInvalidArchiveVersionError({ archiveVersion });
  }
  const releaseBaseUrl = cliReleaseDownloadBaseUrl("", input?.releaseBaseUrl ?? undefined).replace(
    /\/v$/u,
    "",
  );
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_RUNNER_SCRIPT, {
      T3_NODE_SCRIPT_PATH: shellSingleQuote(nodeScriptPath),
      T3_ARCHIVE_VERSION: shellSingleQuote(archiveVersion),
      T3_RELEASE_BASE_URL: shellSingleQuote(releaseBaseUrl),
      // The download error reaches the desktop's error and trace, so it names the mirror
      // without its credentials.
      T3_RELEASE_BASE_URL_SHOWN: shellSingleQuote(redactConfiguredUrl(releaseBaseUrl)),
      T3_ARCHIVE_LOCK_WAIT_SECONDS: String(REMOTE_ARCHIVE_LOCK_WAIT_SECONDS),
      T3_ARCHIVE_DOWNLOAD_SECONDS: String(REMOTE_ARCHIVE_DOWNLOAD_SECONDS),
      T3_ARCHIVE_CHECKSUMS_SECONDS: String(REMOTE_ARCHIVE_CHECKSUMS_SECONDS),
      T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    }),
  );
}

function buildRemoteNodeEnvScript(input?: RemoteT3RunnerOptions): string {
  return stripTrailingNewlines(
    applyScriptPlaceholders(REMOTE_NODE_ENV_SCRIPT, {
      T3_NODE_ENGINE_RANGE: shellSingleQuote(input?.nodeEngineRange?.trim() || ""),
      T3_NODE_ENGINE_CHECK_SCRIPT: stripTrailingNewlines(buildRemoteNodeEngineCheckScript()),
    }),
  );
}

export function buildRemoteLaunchScript(input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_LAUNCH_SCRIPT, {
    T3_REPLACE_EXISTING_SERVER: input?.replaceExistingServer ? "1" : "0",
    T3_UPDATE_MARKER_FILE: DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE,
    T3_UPDATE_TTL_MS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS),
    T3_UPDATE_TTL_SECONDS: String(DESKTOP_UPDATE_IN_PROGRESS_TTL_MS / 1000),
    T3_ARCHIVE_MODE: isNodeScriptRunner(input) ? "0" : "1",
    T3_NODE_ENV_SCRIPT: buildRemoteNodeEnvScript(input),
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
    T3_PICK_PORT_SCRIPT: stripTrailingNewlines(REMOTE_PICK_PORT_SCRIPT),
    T3_WAIT_READY_SCRIPT: stripTrailingNewlines(REMOTE_WAIT_READY_SCRIPT),
    T3_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
    T3_ENSURE_T3_HOME_SCRIPT: REMOTE_ENSURE_T3_HOME_SCRIPT,
    T3_DEFAULT_REMOTE_PORT: String(DEFAULT_REMOTE_PORT),
    T3_REMOTE_PORT_SCAN_WINDOW: String(REMOTE_PORT_SCAN_WINDOW),
    T3_READY_TIMEOUT_MS: String(REMOTE_READY_TIMEOUT_MS),
    T3_READY_TIMEOUT_SECONDS: String(REMOTE_READY_TIMEOUT_MS / 1000),
    T3_REUSE_READY_TIMEOUT_MS: String(REMOTE_REUSE_READY_TIMEOUT_MS),
    T3_READY_PROBE_TIMEOUT_MS: String(SSH_READY_PROBE_TIMEOUT_MS),
    T3_PID_EXIT_WAIT_TICKS: String(REMOTE_PID_EXIT_WAIT_MS / 100),
    T3_LAUNCH_LOCK_WAIT_SECONDS: String(REMOTE_LAUNCH_LOCK_WAIT_SECONDS),
    T3_RUNTIME_RECORD_WAIT_SECONDS: String(REMOTE_RUNTIME_RECORD_WAIT_SECONDS),
  });
}

function buildRemotePairingScript(stateKey: string, input?: RemoteT3RunnerOptions): string {
  return applyScriptPlaceholders(REMOTE_PAIRING_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_ENSURE_T3_HOME_SCRIPT: REMOTE_ENSURE_T3_HOME_SCRIPT,
    T3_RUNNER_SCRIPT: stripTrailingNewlines(buildRemoteT3RunnerScript(input)),
  });
}

// Launcher IDs are interpolated into remote shell commands, so only hex passes.
const validLauncherId = (launcherId: string | null | undefined) =>
  typeof launcherId === "string" && /^[0-9a-f]{32}$/u.test(launcherId) ? launcherId : null;

function buildRemoteStopScript(stateKey: string, launcherId: string | null): string {
  return applyScriptPlaceholders(REMOTE_STOP_SCRIPT, {
    T3_STATE_KEY: stateKey,
    T3_LAUNCHER_ID: launcherId ?? "",
    T3_MANAGED_SERVER_RUNNING_SCRIPT: REMOTE_MANAGED_SERVER_RUNNING_SCRIPT,
  });
}

function buildRemoteLogTailScript(stateKey: string): string {
  return applyScriptPlaceholders(REMOTE_LOG_TAIL_SCRIPT, {
    T3_STATE_KEY: stateKey,
  });
}

function isTrickleRelayDownloadError(error: unknown): boolean {
  return (
    HttpClientError.isHttpClientError(error) &&
    error.reason._tag === "DecodeError" &&
    error.reason.description === RELAY_DOWNLOAD_TRICKLE_DESCRIPTION
  );
}

function isTransientRelayDownloadError(error: unknown): boolean {
  if (Cause.isTimeoutError(error)) return true;
  if (!HttpClientError.isHttpClientError(error)) return false;
  switch (error.reason._tag) {
    case "TransportError":
    case "DecodeError":
      return true;
    case "StatusCodeError": {
      const status = error.reason.response.status;
      return status >= 500 || status === 429 || status === 408;
    }
    default:
      return false;
  }
}

function formatRelayAssetErrorDetail(error: unknown): string | undefined {
  if (Cause.isTimeoutError(error)) return "timed out";
  if (HttpClientError.isHttpClientError(error)) {
    switch (error.reason._tag) {
      case "StatusCodeError":
        return `HTTP ${error.reason.response.status}`;
      case "DecodeError":
        return "download stream interrupted";
      case "TransportError": {
        const cause = error.reason.cause;
        if (
          typeof cause === "object" &&
          cause !== null &&
          "code" in cause &&
          typeof cause.code === "string" &&
          cause.code.trim().length > 0
        ) {
          return cause.code.trim();
        }
        return "network error";
      }
      default:
        return undefined;
    }
  }
  return undefined;
}

function formatRelayFailureMessage(cause: unknown): string {
  const detail = formatRelayAssetErrorDetail(cause);
  return detail === undefined
    ? "The SSH host could not download the T3 runtime, and downloading or transferring it through this client also failed. Check this client's access to the release server and the SSH connection."
    : `The SSH host could not download the T3 runtime, and downloading or transferring it through this client also failed (${detail}). Check this client's access to the release server and the SSH connection.`;
}

const relayReleaseAssets = Effect.fn("ssh/tunnel.relayReleaseAssets")(function* (
  target: DesktopSshEnvironmentTarget,
  auth: SshAuth.SshAuthOptions | undefined,
  runner: RemoteT3RunnerOptions | undefined,
  version: string,
  archive: string,
  reportInstallProgress?: ReportInstallProgress,
) {
  yield* Effect.logInfo("ssh.remoteServer.download.relay", sshTargetLogFields(target));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.followRedirects());
  return yield* Effect.gen(function* () {
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ssh-download-" });
    const downloadId = path.basename(directory);
    const cacheDirectory = `.t3/runtime/downloads/${version}/${downloadId}`;
    const archiveUrl = cliReleaseAssetUrl(version, archive, runner?.releaseBaseUrl ?? undefined);
    const localArchive =
      runner?.relayCacheDirectory === undefined
        ? path.join(directory, archive)
        : path.join(
            runner.relayCacheDirectory,
            Hex.encode(
              yield* (yield* Digest.Digest).digest(
                Digest.sha256,
                new TextEncoder().encode(`${targetConnectionKey(target)}\0${archiveUrl}`),
              ),
            ) + ".partial",
          );
    if (runner?.relayCacheDirectory !== undefined) {
      yield* fs.makeDirectory(runner.relayCacheDirectory, { recursive: true, mode: 0o700 });
    }
    yield* Effect.addFinalizer(() =>
      runSshCommand(target, {
        ...auth,
        remoteCommandArgs: [
          "sh",
          "-c",
          shellSingleQuote(`rm -rf "$HOME/"${shellSingleQuote(cacheDirectory)}`),
        ],
        timeoutMs: 5_000,
      }).pipe(Effect.ignore),
    );
    for (const fileName of ["SHA256SUMS", archive]) {
      const isArchive = fileName === archive;
      const localPath = isArchive ? localArchive : path.join(directory, fileName);
      if (isArchive) reportInstallProgress?.({ phase: "relay-download" });
      const readLocalSize = () =>
        fs
          .exists(localPath)
          .pipe(
            Effect.flatMap((exists) =>
              exists
                ? Effect.map(fs.stat(localPath), (info) => Number(info.size))
                : Effect.succeed(0),
            ),
          );
      let offset = isArchive ? yield* readLocalSize() : 0;
      const url = cliReleaseAssetUrl(version, fileName, runner?.releaseBaseUrl ?? undefined);
      const expected = isArchive
        ? parseChecksums(yield* fs.readFileString(path.join(directory, "SHA256SUMS"))).get(archive)
        : undefined;
      const download = Effect.fn("ssh/tunnel.downloadRelayAsset")(function* (
        requestedOffset: number,
      ) {
        let requestOffset = requestedOffset;
        let response = yield* client
          .get(url, requestOffset > 0 ? { headers: { range: `bytes=${requestOffset}-` } } : {})
          .pipe(Effect.timeout(RELAY_DOWNLOAD_STALL_TIMEOUT));
        if (
          response.status === 416 &&
          response.headers["content-range"] !== `bytes */${requestOffset}`
        ) {
          response = yield* client.get(url).pipe(Effect.timeout(RELAY_DOWNLOAD_STALL_TIMEOUT));
          requestOffset = 0;
        }
        if (
          requestOffset > 0 &&
          response.status === 416 &&
          response.headers["content-range"] === `bytes */${requestOffset}`
        ) {
          return;
        }
        const checked = yield* HttpClientResponse.filterStatusOk(response);
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(checked.headers["content-range"] ?? "");
        if (
          checked.status === 206 &&
          (requestOffset === 0 ||
            range === null ||
            Number(range[1]) !== requestOffset ||
            Number(range[2]) < requestOffset ||
            Number(range[2]) + 1 > Number(range[3]))
        ) {
          yield* fs.remove(localPath, { force: true });
          return yield* new SshLaunchError({
            message: "The release server returned an invalid download range.",
            stdout: "",
          });
        }
        const rawLength =
          checked.status === 206
            ? Number(range?.[3])
            : Number(checked.headers["content-length"] ?? "");
        const expectedTotal = Number.isFinite(rawLength) && rawLength > 0 ? rawLength : undefined;
        const checkThroughput = isArchive && (checked.status === 206 || requestOffset === 0);
        let received = checked.status === 206 ? requestOffset : 0;
        let windowStart: number | undefined;
        let windowBytes = 0;
        let slowWindow = false;
        yield* Stream.run(
          checked.stream.pipe(
            Stream.timeoutOrElse({
              duration: RELAY_DOWNLOAD_STALL_TIMEOUT,
              orElse: () => Stream.fail(new Cause.TimeoutError()),
            }),
            Stream.tap((chunk) =>
              Effect.gen(function* () {
                received += chunk.byteLength;
                if (!checkThroughput) return;
                let trickled = slowWindow;
                slowWindow = false;
                const now = yield* Clock.currentTimeMillis;
                windowStart ??= now;
                windowBytes += chunk.byteLength;
                if (now - windowStart >= RELAY_DOWNLOAD_RATE_WINDOW_MILLIS) {
                  const slow = windowBytes < RELAY_DOWNLOAD_MINIMUM_BYTES_PER_WINDOW;
                  windowStart = now;
                  windowBytes = 0;
                  if (slow) {
                    if (expectedTotal === undefined) slowWindow = true;
                    else if (received < expectedTotal) trickled = true;
                  }
                }
                if (!trickled) return;
                return yield* new HttpClientError.HttpClientError({
                  reason: new HttpClientError.DecodeError({
                    request: checked.request,
                    response: checked,
                    description: RELAY_DOWNLOAD_TRICKLE_DESCRIPTION,
                  }),
                });
              }),
            ),
          ),
          fs.sink(localPath, { flag: checked.status === 206 ? "a" : "w" }),
        );
        if (isArchive && expectedTotal !== undefined && received < expectedTotal) {
          return yield* new HttpClientError.HttpClientError({
            reason: new HttpClientError.DecodeError({
              request: checked.request,
              response: checked,
              description: "download ended before the declared content length",
            }),
          });
        }
      });
      let resetPartialForChecksum = false;
      while (true) {
        let consecutiveFailures = 0;
        let progressResumes = 0;
        while (true) {
          const attemptOffset = offset;
          const attempt = yield* Effect.result(
            download(attemptOffset).pipe(redactingEveryUrlParam),
          );
          if (attempt._tag === "Success") break;
          const error = attempt.failure;
          if (!isTransientRelayDownloadError(error)) {
            return yield* error;
          }
          const nextOffset = isArchive ? yield* readLocalSize() : 0;
          const trickled = isTrickleRelayDownloadError(error);
          if (
            isArchive &&
            nextOffset > attemptOffset &&
            (trickled || progressResumes < RELAY_DOWNLOAD_MAX_PROGRESS_RESUMES)
          ) {
            if (!trickled) progressResumes += 1;
            consecutiveFailures = 0;
            offset = nextOffset;
            yield* Effect.logInfo("ssh.remoteServer.download.relay.resume", {
              ...sshTargetLogFields(target),
              fileName,
              offset,
              attempt: progressResumes,
              reason: trickled
                ? "slow-throughput"
                : (formatRelayAssetErrorDetail(error) ?? "transient-error"),
            });
            continue;
          }
          if (consecutiveFailures >= RELAY_DOWNLOAD_TRANSIENT_RETRIES) {
            return yield* error;
          }
          consecutiveFailures += 1;
          offset = nextOffset;
          yield* Effect.sleep(
            Duration.millis(RELAY_DOWNLOAD_RETRY_BASE_DELAY_MS * 2 ** (consecutiveFailures - 1)),
          );
        }
        if (!isArchive) break;
        const hash = NodeCrypto.createHash("sha256");
        yield* Stream.runForEach(fs.stream(localPath), (chunk) =>
          Effect.sync(() => hash.update(chunk)),
        );
        if (hash.digest("hex") === expected) break;
        yield* fs.remove(localPath, { force: true });
        if (resetPartialForChecksum || offset === 0 || expected === undefined) {
          return yield* new SshLaunchError({
            message: `Checksum mismatch for ${archive}.`,
            stdout: "",
          });
        }
        resetPartialForChecksum = true;
        offset = 0;
      }
      if (isArchive) reportInstallProgress?.({ phase: "relay-upload" });
      const destination = `${cacheDirectory}/${fileName}`;
      const script = `set -eu
mkdir -p "$HOME/"${shellSingleQuote(cacheDirectory)}
TEMP="$(mktemp "$HOME/"${shellSingleQuote(`${cacheDirectory}/.upload-XXXXXX`)})"
trap 'rm -f "$TEMP"' EXIT
cat > "$TEMP"
mv "$TEMP" "$HOME/"${shellSingleQuote(destination)}
`;
      yield* runSshCommand(target, {
        ...auth,
        remoteCommandArgs: ["sh", "-c", shellSingleQuote(script)],
        stdin: fs.stream(localPath),
        timeoutMs: REMOTE_ARCHIVE_DOWNLOAD_SECONDS * 1000,
      });
    }
    return { downloadId, localArchive };
  }).pipe(
    Effect.timeout(`${REMOTE_ARCHIVE_DOWNLOAD_SECONDS * 2} seconds`),
    Effect.mapError((cause) =>
      isSshConnectionError(cause) || isSshLaunchError(cause)
        ? cause
        : new SshLaunchError({
            message: formatRelayFailureMessage(cause),
            stdout: "",
            cause,
          }),
    ),
  );
});

// Shells known to take `-l -c` with a POSIX-style `exec` read their own login
// profiles first; any other shell (csh, pwsh, ...) keeps the plain `sh -l` launch.
const remoteLoginShellArgs = (args = "") => [
  "sh",
  "-c",
  shellSingleQuote(
    `case "\${SHELL##*/}" in bash|zsh|ksh|fish|nu) exec "$SHELL" -l -c "exec sh -s${args ? ` -- ${args}` : ""}" ;; *) exec sh -l -s${args ? ` -- ${args}` : ""} ;; esac`,
  ),
];

export const launchOrReuseRemoteServer = Effect.fn("ssh/tunnel.launchOrReuseRemoteServer")(
  function* (
    target: DesktopSshEnvironmentTarget,
    input?: SshAuth.SshAuthOptions,
    runner?: RemoteT3RunnerOptions,
    launcherId?: string | null,
    reportInstallProgress?: ReportInstallProgress,
  ): Effect.fn.Return<
    {
      readonly remotePort: number;
      readonly remoteHost: "127.0.0.1" | "::1";
      readonly remoteServerKind: "external" | "managed" | null;
    },
    SshCommandError | SshInvalidTargetError | SshLaunchError,
    | ChildProcessSpawner.ChildProcessSpawner
    | Digest.Digest
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
  > {
    const stateKey = yield* remoteStateKey(target);
    const validId = validLauncherId(launcherId);
    const launchArgs = validId === null ? stateKey : `${stateKey} ${validId}`;
    yield* Effect.logInfo("ssh.remoteServer.launch.start", {
      ...sshTargetLogFields(target),
      ...sshRunnerLogFields(runner),
      stateKey,
    });
    const launchOptions = {
      remoteCommandArgs: remoteLoginShellArgs(launchArgs),
      stdin: buildRemoteLaunchScript(runner),
      timeoutMs: isNodeScriptRunner(runner)
        ? REMOTE_LAUNCH_TIMEOUT_MS
        : REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS,
      ...input,
      onStderrLine: (line: string) => {
        if (line === "T3_INSTALL_PROGRESS:installing") {
          reportInstallProgress?.({ phase: "installing" });
        } else {
          const match = /^T3_INSTALL_PROGRESS:downloading:(\d+)$/u.exec(line);
          if (match !== null)
            reportInstallProgress?.({ phase: "downloading", bytes: Number(match[1]) });
        }
      },
    };
    const result = yield* runSshCommand(target, launchOptions).pipe(
      Effect.catchTags({
        SshCommandError: Effect.fn("ssh/tunnel.relayFailedDownload")(function* (
          error: SshCommandError,
        ) {
          const downloadFailure =
            /^T3_DOWNLOAD_FAILED:(t3-(.+)-(?:linux-x64|linux-arm64|darwin-arm64|darwin-x64)\.tar\.gz)$/mu.exec(
              error.stderr,
            );
          const archive = downloadFailure?.[1];
          const version = downloadFailure?.[2];
          if (
            !version ||
            !archive ||
            !EXACT_ARCHIVE_VERSION.test(version) ||
            (runner?.replaceExistingServer && version !== runner.archiveVersion?.trim())
          ) {
            return yield* error;
          }
          const releaseSource = /^T3_DOWNLOAD_SOURCE:([^\r\n]+)\r?$/mu.exec(error.stderr)?.[1];
          const configuredSource = runner?.releaseBaseUrl?.trim().replace(/\/+$/u, "");
          if (
            releaseSource !== undefined &&
            `${releaseSource}/v` !== cliReleaseDownloadBaseUrl("") &&
            releaseSource !== configuredSource
          ) {
            return yield* new SshLaunchError({
              message: `This runtime uses a different release mirror. Configure ${CLI_RELEASE_BASE_URL_ENV} on the desktop to use that mirror for relay downloads.`,
              stdout: "",
              cause: error,
            });
          }
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const { downloadId, localArchive } = yield* relayReleaseAssets(
                target,
                input,
                releaseSource === undefined ? runner : { ...runner, releaseBaseUrl: releaseSource },
                version,
                archive,
                reportInstallProgress,
              );
              const fs = yield* FileSystem.FileSystem;
              const removeArchive = fs.remove(localArchive, { force: true }).pipe(Effect.ignore);
              return yield* runSshCommand(target, {
                ...launchOptions,
                stdin: `T3_DOWNLOAD_ID=${shellSingleQuote(downloadId)}\nexport T3_DOWNLOAD_ID\n${launchOptions.stdin}`,
              }).pipe(
                Effect.tap(() => removeArchive),
                Effect.tapError((cause) =>
                  cause._tag === "SshCommandError" &&
                  cause.stderr.includes(`Checksum mismatch for ${archive}.`)
                    ? removeArchive
                    : Effect.void,
                ),
              );
            }),
          );
        }),
      }),
    );
    if (!getLastNonEmptyOutputLine(result.stdout)) {
      return yield* new SshLaunchError({
        message: "SSH launch did not return a remote port.",
        stdout: result.stdout,
      });
    }
    const parsed = yield* decodeRemoteLaunchOutput(result.stdout).pipe(
      Effect.mapError(
        (cause) =>
          new SshLaunchError({
            message: "SSH launch returned unparseable output.",
            stdout: result.stdout,
            cause,
          }),
      ),
    );
    if (!Number.isInteger(parsed.remotePort)) {
      return yield* new SshLaunchError({
        message: `SSH launch returned an invalid remote port: ${String(parsed.remotePort)}.`,
        stdout: result.stdout,
      });
    }
    yield* Effect.logInfo("ssh.remoteServer.launch.ready", {
      ...sshTargetLogFields(target),
      remotePort: parsed.remotePort,
      remoteServerKind: parsed.serverKind ?? null,
      stateKey,
    });
    return {
      remotePort: parsed.remotePort,
      remoteHost: parsed.remoteHost ?? "127.0.0.1",
      remoteServerKind: parsed.serverKind ?? null,
    };
  },
);

export const issueRemotePairingToken = Effect.fn("ssh/tunnel.issueRemotePairingToken")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
  runner?: RemoteT3RunnerOptions,
): Effect.fn.Return<
  {
    readonly credential: string;
  },
  SshCommandError | SshInvalidTargetError | SshPairingError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: remoteLoginShellArgs(),
    stdin: buildRemotePairingScript(stateKey, runner),
    ...(isNodeScriptRunner(runner) ? {} : { timeoutMs: REMOTE_ARCHIVE_LAUNCH_TIMEOUT_MS }),
    ...input,
  });
  if (!getLastNonEmptyOutputLine(result.stdout)) {
    return yield* new SshPairingError({
      message: "SSH pairing did not return a credential.",
      stdout: result.stdout,
    });
  }
  const parsed = yield* decodeRemotePairingOutput(result.stdout).pipe(
    Effect.mapError(
      (cause) =>
        new SshPairingError({
          message: "SSH pairing returned unparseable output.",
          stdout: result.stdout,
          cause,
        }),
    ),
  );
  if (parsed.credential.trim().length === 0) {
    return yield* new SshPairingError({
      message: "SSH pairing command returned an invalid credential.",
      stdout: result.stdout,
    });
  }
  yield* Effect.logDebug("ssh.remoteServer.pairingToken.created", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  return {
    credential: parsed.credential,
  };
});

const stopRemoteServer = Effect.fn("ssh/tunnel.stopRemoteServer")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
  launcherId?: string | null,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const stateKey = yield* remoteStateKey(target);
  yield* Effect.logInfo("ssh.remoteServer.stop.start", {
    ...sshTargetLogFields(target),
    stateKey,
  });
  yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteStopScript(stateKey, validLauncherId(launcherId)),
    ...input,
  });
  yield* Effect.logInfo("ssh.remoteServer.stop.succeeded", {
    ...sshTargetLogFields(target),
    stateKey,
  });
});

const readRemoteServerLogTail = Effect.fn("ssh/tunnel.readRemoteServerLogTail")(function* (
  target: DesktopSshEnvironmentTarget,
  input?: SshAuth.SshAuthOptions,
): Effect.fn.Return<
  string,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | Digest.Digest | FileSystem.FileSystem | Path.Path
> {
  const result = yield* runSshCommand(target, {
    remoteCommandArgs: ["sh", "-s"],
    stdin: buildRemoteLogTailScript(yield* remoteStateKey(target)),
    timeoutMs: 10_000,
    ...input,
  });
  return result.stdout.trim();
});

const waitForHttpReady = (input: {
  readonly baseUrl: string;
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly path?: string;
}): Effect.Effect<void, SshReadinessError, HttpClient.HttpClient> =>
  waitForHttpReadyShared({
    baseUrl: input.baseUrl,
    ...(input.path === undefined ? {} : { path: input.path }),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
    ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
    probeTimeoutMs: input.probeTimeoutMs ?? SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
    makeError: ({ requestUrl, probeTimeoutMs, cause }) => {
      if (typeof cause === "object" && cause !== null && "kind" in cause) {
        const kind = (cause as { readonly kind?: unknown }).kind;
        if (kind === "probe-timeout") {
          return new SshReadinessError({
            message: `Backend readiness probe exceeded ${probeTimeoutMs}ms at ${requestUrl}.`,
            cause,
          });
        }
        if (kind === "overall-timeout") {
          const overall = cause as unknown as {
            readonly baseUrl: string;
            readonly timeoutMs: number;
            readonly lastFailure: unknown;
          };
          return new SshReadinessError({
            message: `Timed out waiting ${overall.timeoutMs}ms for backend readiness at ${overall.baseUrl}.`,
            cause: overall.lastFailure,
          });
        }
      }
      return new SshReadinessError({
        message: `Backend readiness probe failed at ${requestUrl}.`,
        cause,
      });
    },
  });

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "localhost";
}

export const resolveLoopbackSshHttpBaseUrl = Effect.fn("ssh/tunnel.resolveLoopbackSshHttpBaseUrl")(
  function* (rawHttpBaseUrl: unknown): Effect.fn.Return<string, SshHttpBridgeError> {
    return yield* Effect.try({
      try: () => {
        if (typeof rawHttpBaseUrl !== "string" || rawHttpBaseUrl.trim().length === 0) {
          throw new Error("Invalid SSH forwarded http base URL.");
        }
        const baseUrl = new URL(rawHttpBaseUrl);
        if (!isLoopbackHostname(baseUrl.hostname)) {
          throw new Error("SSH desktop bridge only supports loopback forwarded URLs.");
        }
        return baseUrl.toString();
      },
      catch: (cause) =>
        new SshHttpBridgeError({
          message: cause instanceof Error ? cause.message : "Invalid SSH forwarded http base URL.",
          cause,
        }),
    });
  },
);

const reserveLocalTunnelPort = Effect.fn("ssh/tunnel.reserveLocalTunnelPort")(function* (
  preferred?: number,
) {
  const net = yield* NetService.NetService;
  if (
    preferred !== undefined &&
    (yield* net.canListenOnHost(preferred, "127.0.0.1").pipe(Effect.orElseSucceed(() => false)))
  ) {
    return preferred;
  }
  return yield* net.reserveLoopbackPort();
});

// ssh only binds the forward after it connects, which can take ConnectTimeout per dead address.
const waitForTunnelForward = Effect.fn("ssh/tunnel.waitForTunnelForward")(function* (input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly localPort: number;
}) {
  const net = yield* NetService.NetService;
  yield* net.hasListenerOnHost(input.localPort, "127.0.0.1").pipe(
    Effect.repeat({
      schedule: Schedule.spaced(Duration.millis(SSH_TUNNEL_FORWARD_PROBE_INTERVAL_MS)),
      until: (listening) => listening,
    }),
    Effect.timeoutOrElse({
      duration: Duration.millis(SSH_TUNNEL_CONNECT_TIMEOUT_MS),
      orElse: () =>
        Effect.fail(
          new SshReadinessError({
            message: `SSH connection to ${input.target.alias} did not come up within ${SSH_TUNNEL_CONNECT_TIMEOUT_MS}ms.`,
          }),
        ),
    }),
  );
});

const startSshTunnel = Effect.fn("ssh/tunnel.startSshTunnel")(function* (input: {
  readonly key: string;
  readonly resolvedTarget: DesktopSshEnvironmentTarget;
  readonly remotePort: number;
  readonly remoteHost: "127.0.0.1" | "::1";
  readonly localPort: number;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  readonly authOptions: SshAuth.SshAuthOptions;
  /** Forward through this live ControlMaster instead of signing in again. */
  readonly controlPath: string | null;
  readonly remoteServerKind: "external" | "managed" | null;
  readonly scope: Scope.Closeable;
}): Effect.fn.Return<
  SshTunnelEntry,
  SshCommandError | SshInvalidTargetError | SshReadinessError,
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | NetService.NetService
> {
  const hostSpec = yield* buildSshHostSpecEffect(input.resolvedTarget);
  const childEnvironment = yield* SshAuth.buildSshChildEnvironment({
    ...(input.authOptions.authSecret === undefined
      ? {}
      : { authSecret: input.authOptions.authSecret }),
    ...(input.authOptions.interactiveAuth === undefined
      ? {}
      : { interactiveAuth: input.authOptions.interactiveAuth }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const remoteForwardTarget = `${input.remoteHost === "::1" ? "[::1]" : input.remoteHost}:${input.remotePort}`;
  const directArgs = [
    ...baseSshArgs(input.resolvedTarget, input.authOptions),
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ControlMaster=no",
    "-o",
    "ControlPath=none",
    "-o",
    "ControlPersist=no",
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=2",
    "-n",
    "-N",
    "-L",
    `${input.localPort}:${remoteForwardTarget}`,
    "--",
    hostSpec,
  ];
  const { controlPath, scope } = input;
  // The master's own GatewayPorts would otherwise decide the bind address.
  const controlMasterForward = `127.0.0.1:${input.localPort}:${remoteForwardTarget}`;
  const { args, stdin } =
    controlPath === null
      ? { args: directArgs, stdin: { stream: Stream.empty, endOnDone: true } }
      : {
          // A mux client with -N exits once the master takes the forward, so hold a session
          // open on stdin to keep a process whose exit means the tunnel is gone.
          args: [
            ...baseSshArgs(input.resolvedTarget, { batchMode: "yes" }),
            ...controlMasterArgs(controlPath),
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ControlMaster=no",
            "-T",
            "-L",
            controlMasterForward,
            "--",
            hostSpec,
            "sh -c 'exec cat >/dev/null'",
          ],
          stdin: "pipe" as const,
        };
  const sshCommand = yield* resolveSshCommand;
  const tunnelCommand = [sshCommand, ...args];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  if (controlPath !== null) {
    const fileSystemService = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    // The master keeps a forward after the mux client that asked for it exits.
    yield* Scope.addFinalizer(
      scope,
      runSshCommand(input.resolvedTarget, {
        preHostArgs: [
          ...controlMasterArgs(controlPath),
          "-O",
          "cancel",
          "-L",
          controlMasterForward,
        ],
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystemService),
        Effect.provideService(Path.Path, pathService),
        Effect.ignore,
      ),
    );
  }
  yield* Effect.logDebug("ssh.tunnel.spawn.start", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    localPort: input.localPort,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    httpBaseUrl: input.httpBaseUrl,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: childEnvironment,
        extendEnv: true,
        stdin,
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, scope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: tunnelCommand,
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn SSH tunnel for ${input.resolvedTarget.alias}.`,
            cause,
          }),
      ),
    );
  yield* Effect.logDebug("ssh.tunnel.spawn.succeeded", {
    ...sshTargetLogFields(input.resolvedTarget),
    command: tunnelCommand,
    pid: child.pid,
    localPort: input.localPort,
    remotePort: input.remotePort,
    httpBaseUrl: input.httpBaseUrl,
  });
  const tunnelEntry: SshTunnelEntry = {
    key: input.key,
    target: input.resolvedTarget,
    remotePort: input.remotePort,
    remoteServerKind: input.remoteServerKind,
    localPort: input.localPort,
    httpBaseUrl: input.httpBaseUrl,
    wsBaseUrl: input.wsBaseUrl,
    process: child,
    scope,
  };
  // Readiness cancels the exit waiter, but diagnostics must drain until the tunnel closes.
  let stderrTail = "";
  const stderrDrain = yield* child.stderr.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        stderrTail = (stderrTail + chunk).slice(-TUNNEL_STDERR_TAIL_CHARS);
      }),
    ),
    // Diagnostics are best-effort: a failed read must not hide the real exit.
    Effect.ignore,
    Effect.forkIn(scope),
  );
  const exitFailure = Effect.all(
    [Fiber.join(stderrDrain), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: tunnelCommand,
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error
              ? cause.message
              : `Failed to monitor SSH tunnel for ${input.resolvedTarget.alias}.`,
          cause,
        }),
    ),
    Effect.flatMap(([, exitCode]) => {
      const stderr = stderrTail;
      const error = new SshCommandError({
        command: tunnelCommand,
        exitCode,
        stderr,
        message: normalizeSshErrorMessage(
          stderr,
          `SSH tunnel exited unexpectedly for ${input.resolvedTarget.alias} (exit ${exitCode}).`,
        ),
      });
      return Effect.logWarning("ssh.tunnel.process.exited", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
        exitCode,
        stderr,
      }).pipe(Effect.andThen(Effect.fail(error)));
    }),
  );
  yield* Effect.raceFirst(
    waitForTunnelForward({ target: input.resolvedTarget, localPort: input.localPort }).pipe(
      Effect.andThen(
        waitForHttpReady({
          baseUrl: input.httpBaseUrl,
          timeoutMs: SSH_READY_TIMEOUT_MS,
        }),
      ),
    ),
    exitFailure,
  ).pipe(
    Effect.tap(() =>
      Effect.logInfo("ssh.tunnel.ready", {
        ...sshTargetLogFields(input.resolvedTarget),
        command: tunnelCommand,
        pid: child.pid,
        localPort: input.localPort,
        remotePort: input.remotePort,
        httpBaseUrl: input.httpBaseUrl,
      }),
    ),
    Effect.tapError((cause) =>
      Effect.gen(function* () {
        const net = yield* NetService.NetService;
        const processRunningExit = yield* Effect.exit(child.isRunning);
        const localPortAvailableExit = yield* Effect.exit(
          net.canListenOnHost(input.localPort, "127.0.0.1"),
        );
        const remoteLogTailExit = yield* Effect.exit(
          readRemoteServerLogTail(input.resolvedTarget, input.authOptions),
        );
        const processRunning = Exit.isSuccess(processRunningExit) ? processRunningExit.value : null;
        const localPortAvailable = Exit.isSuccess(localPortAvailableExit)
          ? localPortAvailableExit.value
          : null;
        const remoteLogTail = Exit.isSuccess(remoteLogTailExit)
          ? remoteLogTailExit.value || null
          : null;
        yield* Effect.logWarning("ssh.tunnel.ready.failed", {
          ...sshTargetLogFields(input.resolvedTarget),
          command: tunnelCommand,
          pid: child.pid,
          processRunning,
          ...(Exit.isSuccess(processRunningExit)
            ? {}
            : { processRunningError: processRunningExit.cause }),
          localPort: input.localPort,
          localPortListening: localPortAvailable === null ? null : !localPortAvailable,
          remotePort: input.remotePort,
          httpBaseUrl: input.httpBaseUrl,
          ...(Exit.isSuccess(localPortAvailableExit)
            ? {}
            : { localPortProbeError: localPortAvailableExit.cause }),
          ...(remoteLogTail === null ? {} : { remoteLogTail }),
          ...(Exit.isSuccess(remoteLogTailExit)
            ? {}
            : { remoteLogTailError: remoteLogTailExit.cause }),
          cause,
        });
      }),
    ),
    Effect.onError(() =>
      child
        .kill({
          killSignal: "SIGTERM",
          forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
        })
        .pipe(Effect.ignore),
    ),
  );
  return tunnelEntry;
});

const makeSshEnvironmentManager = Effect.fn("ssh/tunnel.SshEnvironmentManager.make")(function* (
  options: SshEnvironmentManagerOptions = {},
): Effect.fn.Return<SshEnvironmentManagerShape, never, Scope.Scope> {
  const managerScope = yield* Scope.Scope;
  const tunnels = new Map<string, SshTunnelEntry>();
  const preferredPorts = new Map<string, number>();
  const tunnelClaims = new Map<string, SshTunnelEntry>();
  const pendingClaims = new Map<SshTunnelEntry, { claims: Set<string>; retained: boolean }>();
  const targetLocks = yield* KeyedLock.make<string>();
  const authSecrets = new Map<string, string>();
  const resolveLauncherId = options.resolveLauncherId ?? Effect.succeed(null);
  // Target -> short circuit opened by a failure that never reached the remote.
  const unreachableTargets = new Map<string, UnreachableTargetRecord>();

  // Keep one lock per target so reconnect cannot reuse a server while stop is pending.
  const withTargetLock = Effect.fn("ssh/tunnel.withTargetLock")(function* <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E, R> {
    return yield* targetLocks.withLock(key, effect);
  });

  /**
   * Fails a caller whose target just failed as unreachable, so it neither waits on the lock nor
   * dials again before the backoff elapses. A live tunnel still answers, and an explicit version
   * or password is the caller asking for a fresh attempt.
   */
  const failIfTargetUnreachable = Effect.fn("ssh/tunnel.failIfTargetUnreachable")(function* (
    key: string,
    retryRequested: boolean,
  ): Effect.fn.Return<void, SshCommandError> {
    if (retryRequested || tunnels.has(key)) return;
    const record = unreachableTargets.get(key);
    if (record === undefined) return;
    const now = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n);
    if (now >= record.blockedUntilMs) return;
    yield* Effect.logDebug("ssh.environment.ensure.unreachable.blocked", {
      key,
      attempts: record.attempts,
      retryAfterMs: record.blockedUntilMs - now,
    });
    return yield* record.lastError;
  });

  // Authentication failures are the user's to fix; only an unreachable host backs off.
  const recordUnreachableFailure = Effect.fn("ssh/tunnel.recordUnreachableFailure")(function* (
    key: string,
    error: SshEnvironmentEffectError,
  ) {
    if (!isSshHostUnreachableError(error)) {
      // Reaching the host and failing differently (an auth rejection, say) proves the earlier
      // outage ended, so drop its breaker instead of blocking later callers with a stale error.
      unreachableTargets.delete(key);
      return;
    }
    const attempts = (unreachableTargets.get(key)?.attempts ?? 0) + 1;
    const backoffMs = Math.min(
      UNREACHABLE_MAX_BACKOFF_MS,
      UNREACHABLE_BASE_BACKOFF_MS * 2 ** (attempts - 1),
    );
    const now = Number((yield* Clock.monotonicTimeNanos) / 1_000_000n);
    unreachableTargets.delete(key);
    unreachableTargets.set(key, {
      attempts,
      blockedUntilMs: now + backoffMs,
      lastError: error,
    });
    if (unreachableTargets.size > UNREACHABLE_TARGET_CAPACITY) {
      const oldest = unreachableTargets.keys().next().value!;
      unreachableTargets.delete(oldest);
    }
    yield* Effect.logDebug("ssh.environment.ensure.unreachable.recorded", {
      key,
      attempts,
      backoffMs,
    });
  });

  const closeTunnelEntry = Effect.fn("ssh/tunnel.closeTunnelEntry")(function* (
    entry: SshTunnelEntry,
  ) {
    yield* Effect.logDebug("ssh.tunnel.close.start", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
    yield* Scope.close(entry.scope, Exit.void).pipe(Effect.ignore);
    yield* Effect.logInfo("ssh.tunnel.close.succeeded", {
      ...sshTargetLogFields(entry.target),
      key: entry.key,
      localPort: entry.localPort,
      remotePort: entry.remotePort,
    });
  });

  const settleTunnelClaim = Effect.fn("ssh/tunnel.settleTunnelClaim")(function* (
    entry: SshTunnelEntry,
    claim: string,
    retain: boolean,
  ) {
    const pending = pendingClaims.get(entry);
    if (!pending?.claims.delete(claim)) return;
    tunnelClaims.delete(claim);
    pending.retained ||= retain;
    if (pending.claims.size > 0) return;
    pendingClaims.delete(entry);
    if (!pending.retained && tunnels.get(entry.key) === entry) {
      // An alias can move during onboarding. Close this forward without dialing the alias again.
      // Keep the preferred local port so a later rebuild reuses it and stored loopback URLs stay valid.
      tunnels.delete(entry.key);
      yield* closeTunnelEntry(entry);
    }
  });

  const finishTunnelClaim = Effect.fn("ssh/tunnel.finishTunnelClaim")(function* (
    claim: string,
    retain: boolean,
  ) {
    const entry = tunnelClaims.get(claim);
    if (entry === undefined) return;
    yield* withTargetLock(
      entry.key,
      settleTunnelClaim(entry, claim, retain).pipe(Effect.uninterruptible),
    );
  });

  const closeAllTunnels = Effect.sync(() => [...tunnels.values()]).pipe(
    Effect.flatMap((entries) =>
      Effect.forEach(entries, closeTunnelEntry, { concurrency: "unbounded" }),
    ),
    Effect.ignore,
  );

  yield* Scope.addFinalizer(managerScope, closeAllTunnels);

  const unverifiedTunnels = new WeakSet<SshTunnelEntry>();
  const markTunnelsUnverified = Effect.sync(() => {
    for (const entry of tunnels.values()) unverifiedTunnels.add(entry);
  });

  const promptForPassword = Effect.fn("ssh/tunnel.promptForPassword")(function* (
    target: DesktopSshEnvironmentTarget,
    attempt: number,
  ): Effect.fn.Return<
    string,
    SshInvalidTargetError | SshPasswordPromptError,
    SshAuth.SshPasswordPrompt
  > {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const hostSpec = yield* buildSshHostSpecEffect(target);
    if (!promptService.isAvailable) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.unavailable", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication failed for ${hostSpec}.`,
      });
    }

    yield* Effect.logInfo("ssh.auth.passwordPrompt.request", {
      ...sshTargetLogFields(target),
      attempt,
    });
    const password = yield* promptService.request({
      attempt,
      destination: target.alias.trim() || target.hostname.trim(),
      username: target.username,
      prompt: `Enter the SSH password or verification code for ${hostSpec}.`,
    });
    if (password === null) {
      yield* Effect.logWarning("ssh.auth.passwordPrompt.cancelled", {
        ...sshTargetLogFields(target),
        attempt,
      });
      return yield* new SshPasswordPromptError({
        message: `SSH authentication cancelled for ${hostSpec}.`,
      });
    }
    yield* Effect.logInfo("ssh.auth.passwordPrompt.received", {
      ...sshTargetLogFields(target),
      attempt,
    });
    return password;
  });

  const handleSshAuthFailure = Effect.fn("ssh/tunnel.runWithSshAuthAttempt.handleFailure")(
    function* <T>(
      input: SshAuthAttemptInput<T> & {
        readonly error: SshEnvironmentEffectError;
      },
    ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
      if (!SshAuth.isSshAuthFailure(input.error)) {
        return yield* input.error;
      }

      yield* Effect.logWarning("ssh.auth.failed", {
        ...sshTargetLogFields(input.target),
        key: input.key,
        promptCount: input.promptCount,
        cause: input.error,
      });
      const promptService = yield* SshAuth.SshPasswordPrompt;
      if (!promptService.isAvailable) {
        return yield* input.error;
      }
      if (input.authSecret !== null) {
        authSecrets.delete(input.key);
      }
      if (input.promptCount >= 2 || SshAuth.isSshAgentSigningFailure(input.error)) {
        return yield* input.error;
      }

      const nextPromptCount = input.promptCount + 1;
      const nextAuthSecret = yield* promptForPassword(input.target, nextPromptCount);
      authSecrets.set(input.key, nextAuthSecret);
      return yield* runWithSshAuthAttempt({
        ...input,
        promptCount: nextPromptCount,
        authSecret: nextAuthSecret,
      });
    },
  );

  const runWithSshAuthAttempt = Effect.fn("ssh/tunnel.runWithSshAuthAttempt")(function* <T>(
    input: SshAuthAttemptInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const promptService = yield* SshAuth.SshPasswordPrompt;
    const authOptions =
      input.authSecret === null
        ? {
            batchMode: promptService.isAvailable ? ("yes" as const) : ("no" as const),
            interactiveAuth: !promptService.isAvailable,
          }
        : {
            authSecret: input.authSecret,
            batchMode: "no" as const,
            interactiveAuth: true,
          };

    return yield* input
      .operation(authOptions)
      .pipe(Effect.catch((error) => handleSshAuthFailure({ ...input, error })));
  });

  const runWithSshAuth = Effect.fn("ssh/tunnel.runWithSshAuth")(function* <T>(
    input: SshAuthOperationInput<T>,
  ): Effect.fn.Return<T, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const password = input.password;
    if (password !== undefined) {
      return yield* input
        .operation({
          authSecret: Redacted.value(password.value),
          batchMode: "no",
          interactiveAuth: true,
          passwordDestination: input.target.hostname,
        })
        .pipe(
          Effect.catchIf(
            SshAuth.isSshAuthFailure,
            () =>
              new SshPasswordPromptError({
                message:
                  password.source === "cloud-sandbox"
                    ? "[ssh_cloud_sandbox_password_rejected]"
                    : "[ssh_manual_password_rejected]",
              }),
          ),
        );
    }
    return yield* runWithSshAuthAttempt({
      ...input,
      promptCount: 0,
      authSecret: authSecrets.get(input.key) ?? null,
    });
  });

  const createTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry.create")(function* (input: {
    readonly key: string;
    readonly resolvedTarget: DesktopSshEnvironmentTarget;
    readonly runner?: RemoteT3RunnerOptions;
    readonly password?: SshConnectionPassword;
    readonly reportInstallProgress?: ReportInstallProgress;
  }): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logDebug("ssh.environment.tunnel.create.start", {
      ...sshTargetLogFields(input.resolvedTarget),
      ...sshRunnerLogFields(input.runner),
      key: input.key,
    });
    const launcherId = yield* resolveLauncherId;
    const remoteLaunch = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      ...(input.password === undefined ? {} : { password: input.password }),
      operation: (authOptions) =>
        launchOrReuseRemoteServer(
          input.resolvedTarget,
          authOptions,
          input.runner,
          launcherId,
          input.reportInstallProgress,
        ),
    });
    const remotePort = remoteLaunch.remotePort;
    yield* Effect.logDebug("ssh.environment.remotePort.ready", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      remotePort,
      remoteServerKind: remoteLaunch.remoteServerKind,
    });
    const localPort = yield* reserveLocalTunnelPort(preferredPorts.get(input.key));
    const httpBaseUrl = `http://127.0.0.1:${localPort}/`;
    const wsBaseUrl = `ws://127.0.0.1:${localPort}/`;
    yield* Effect.logDebug("ssh.environment.localPort.reserved", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    const entryScope = yield* Scope.make("sequential");
    const tunnelEntry = yield* runWithSshAuth({
      key: input.key,
      target: input.resolvedTarget,
      ...(input.password === undefined ? {} : { password: input.password }),
      operation: (authOptions) => {
        const start = (controlPath: string | null) =>
          startSshTunnel({
            key: input.key,
            resolvedTarget: input.resolvedTarget,
            remotePort,
            remoteHost: remoteLaunch.remoteHost,
            localPort,
            httpBaseUrl,
            wsBaseUrl,
            authOptions,
            controlPath,
            remoteServerKind: remoteLaunch.remoteServerKind,
            scope: entryScope,
          });
        // A fresh login cannot answer a second factor such as Duo, but the user's signed-in
        // ControlMaster already has. Without one, the auth failure goes on to the password prompt.
        return input.password !== undefined
          ? start(null)
          : start(null).pipe(
              Effect.catchIf(SshAuth.isSshAuthFailure, (error) =>
                findLiveControlPath(input.resolvedTarget).pipe(
                  Effect.flatMap((controlPath) =>
                    controlPath === null ? Effect.fail(error) : start(controlPath),
                  ),
                ),
              ),
            );
      },
    }).pipe(Effect.onError(() => Scope.close(entryScope, Exit.void).pipe(Effect.ignore)));
    tunnels.set(input.key, tunnelEntry);
    preferredPorts.set(input.key, localPort);
    const spawnerService = yield* ChildProcessSpawner.ChildProcessSpawner;
    const digestService = yield* Digest.Digest;
    const fileSystemService = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    yield* Scope.addFinalizer(
      entryScope,
      Effect.gen(function* () {
        const pending = pendingClaims.get(tunnelEntry);
        if (pending !== undefined) {
          for (const claim of pending.claims) tunnelClaims.delete(claim);
          pendingClaims.delete(tunnelEntry);
        }
        const stopRemote = tunnels.get(tunnelEntry.key) === tunnelEntry;
        if (stopRemote) {
          tunnels.delete(tunnelEntry.key);
        }
        yield* tunnelEntry.process
          .kill({
            killSignal: "SIGTERM",
            forceKillAfter: TUNNEL_SHUTDOWN_TIMEOUT_MS,
          })
          .pipe(Effect.ignore);
        if (!stopRemote) {
          return;
        }
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.start", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
        const authSecret = authSecrets.get(tunnelEntry.key) ?? null;
        const launcherId = yield* resolveLauncherId;
        yield* stopRemoteServer(
          tunnelEntry.target,
          authSecret === null
            ? {
                batchMode: "yes",
                interactiveAuth: false,
              }
            : {
                authSecret,
                batchMode: "no",
                interactiveAuth: true,
              },
          launcherId,
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerService),
          Effect.provideService(Digest.Digest, digestService),
          Effect.provideService(FileSystem.FileSystem, fileSystemService),
          Effect.provideService(Path.Path, pathService),
        );
        yield* Effect.logDebug("ssh.environment.tunnel.finalizer.succeeded", {
          ...sshTargetLogFields(tunnelEntry.target),
          key: tunnelEntry.key,
          localPort: tunnelEntry.localPort,
          remotePort: tunnelEntry.remotePort,
        });
      }).pipe(Effect.ignore),
    );
    yield* Effect.logDebug("ssh.environment.tunnel.create.succeeded", {
      ...sshTargetLogFields(input.resolvedTarget),
      key: input.key,
      localPort,
      remotePort,
    });
    return tunnelEntry;
  });

  const ensureTunnelEntry = Effect.fn("ssh/tunnel.ensureTunnelEntry")(function* (
    key: string,
    resolvedTarget: DesktopSshEnvironmentTarget,
    runner?: RemoteT3RunnerOptions,
    password?: SshConnectionPassword,
    reportInstallProgress?: ReportInstallProgress,
  ): Effect.fn.Return<SshTunnelEntry, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    const entry = tunnels.get(key) ?? null;

    if (entry !== null) {
      yield* Effect.logDebug("ssh.environment.tunnel.existing.check", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
      });
      let answered = false;
      const markAnswered = Effect.sync(() => {
        answered = true;
      });
      const client = yield* HttpClient.HttpClient;
      // Once ssh exits, its local port is free and another OS account may listen there, so
      // whatever answers on a forward whose ssh is gone is never probed or reused.
      const sshRunning = yield* entry.process.isRunning.pipe(Effect.orElseSucceed(() => false));
      const readinessExit = sshRunning
        ? yield* Effect.exit(
            waitForHttpReady({
              baseUrl: entry.httpBaseUrl,
              timeoutMs: SSH_TUNNEL_READY_PROBE_TIMEOUT_MS,
            }).pipe(
              Effect.provideService(
                HttpClient.HttpClient,
                client.pipe(
                  HttpClient.transform((request) =>
                    request.pipe(
                      Effect.tap(() => markAnswered),
                      Effect.tapError(() => markAnswered),
                    ),
                  ),
                ),
              ),
            ),
          )
        : Exit.fail(new SshReadinessError({ message: "The SSH tunnel process exited." }));
      // ssh closes the channel when nothing listens remotely, so a forward that
      // is up but got no answer leads to a live server that is only slow.
      const keepSlowForward =
        Exit.isFailure(readinessExit) &&
        !answered &&
        sshRunning &&
        !unverifiedTunnels.has(entry) &&
        (yield* (yield* NetService.NetService).hasListenerOnHost(entry.localPort, "127.0.0.1"));
      if (keepSlowForward) {
        // Allow at most one blind reuse of a silent forward: if the follow-up request fails
        // (e.g. a zombie post-sleep socket), the next check sees it as unverified and rebuilds.
        unverifiedTunnels.add(entry);
        yield* Effect.logWarning("ssh.environment.tunnel.existing.slow", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      if (Exit.isSuccess(readinessExit)) {
        unverifiedTunnels.delete(entry);
        yield* Effect.logDebug("ssh.environment.tunnel.reused", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
        });
        return entry;
      }
      yield* Effect.logWarning("ssh.environment.tunnel.existing.stale", {
        ...sshTargetLogFields(resolvedTarget),
        key,
        localPort: entry.localPort,
        remotePort: entry.remotePort,
        cause: readinessExit.cause,
      });
      // Closing a stale forward must not run the manager-owned remote stop.
      tunnels.delete(key);
      yield* closeTunnelEntry(entry);
    }

    return yield* createTunnelEntry({
      key,
      resolvedTarget,
      ...(runner === undefined ? {} : { runner }),
      ...(password === undefined ? {} : { password }),
      ...(reportInstallProgress === undefined ? {} : { reportInstallProgress }),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("ssh.environment.tunnel.create.failed", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          cause,
        }),
      ),
    );
  });

  const ensureEnvironment = Effect.fn("ssh/tunnel.ensureEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
    requestOptions?: EnsureSshEnvironmentOptions,
  ): Effect.fn.Return<
    DesktopSshEnvironmentBootstrap,
    SshEnvironmentEffectError,
    SshEnvironmentEffectContext
  > {
    yield* Effect.logInfo("ssh.environment.ensure.start", {
      ...sshTargetLogFields(target),
      issuePairingToken: requestOptions?.issuePairingToken === true,
    });
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* Effect.logDebug("ssh.environment.target.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      key,
    });
    const defaultRunner =
      options.resolveCliRunner === undefined ? undefined : yield* options.resolveCliRunner;
    const targetVersion = requestOptions?.targetVersion;
    if (targetVersion !== undefined && !EXACT_ARCHIVE_VERSION.test(targetVersion)) {
      return yield* new SshLaunchError({
        message: "An exact release version is required for SSH updates.",
        stdout: "",
      });
    }
    yield* Effect.logDebug("ssh.environment.runner.resolved", {
      ...sshTargetLogFields(resolvedTarget),
      ...sshRunnerLogFields(defaultRunner),
      key,
    });
    // Only an explicit fresh attempt skips the breaker: a pinned version or a caller that already
    // knows it holds a user-typed password. A cloud-sandbox password comes from disk, so it must
    // not bypass the fast failure that keeps those reads off every rejected call.
    const retryRequested =
      targetVersion !== undefined || requestOptions?.bypassUnreachableBackoff === true;
    yield* failIfTargetUnreachable(key, retryRequested);
    return yield* withTargetLock(
      key,
      Effect.gen(function* () {
        // A caller that queued behind the failure must not dial the same dead host again.
        yield* failIfTargetUnreachable(key, retryRequested);
        // Resolve the password only after the breaker has had its say, so a blocked call never
        // reads the sandbox credential file or unlocks the keychain.
        const password = yield* (
          requestOptions?.passwordForTarget?.(resolvedTarget) ?? Effect.undefined
        );
        const runner =
          targetVersion === undefined
            ? defaultRunner
            : {
                archiveVersion: targetVersion,
                releaseBaseUrl: defaultRunner?.releaseBaseUrl ?? null,
                replaceExistingServer: true,
                ...(defaultRunner?.relayCacheDirectory === undefined
                  ? {}
                  : { relayCacheDirectory: defaultRunner.relayCacheDirectory }),
              };
        if (targetVersion !== undefined) {
          const previous = tunnels.get(key);
          if (previous !== undefined) {
            tunnels.delete(key);
            yield* closeTunnelEntry(previous);
          }
        }
        const claim =
          requestOptions?.claimTunnel === true
            ? yield* (yield* SecureRandom.SecureRandom).uuidV4()
            : undefined;
        const previous = tunnels.get(key);
        const entry = yield* ensureTunnelEntry(
          key,
          resolvedTarget,
          runner,
          password,
          requestOptions?.reportInstallProgress,
        ).pipe(
          Effect.tap(() => Effect.sync(() => unreachableTargets.delete(key))),
          Effect.tapError((error) => recordUnreachableFailure(key, error)),
        );
        let pending = pendingClaims.get(entry);
        if (claim !== undefined) {
          if (pending === undefined) {
            pending = { claims: new Set(), retained: previous === entry };
            pendingClaims.set(entry, pending);
          }
          pending.claims.add(claim);
          tunnelClaims.set(claim, entry);
        } else if (pending !== undefined) {
          pending.retained = true;
        }

        const pairingResult = requestOptions?.issuePairingToken
          ? yield* runWithSshAuth({
              key,
              target: entry.target,
              ...(password === undefined ? {} : { password }),
              operation: (authOptions) =>
                issueRemotePairingToken(entry.target, authOptions, runner),
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && claim !== undefined
                  ? settleTunnelClaim(entry, claim, false)
                  : Effect.void,
              ),
            )
          : null;
        const pairingToken = pairingResult?.credential ?? null;

        yield* Effect.logInfo("ssh.environment.ensure.succeeded", {
          ...sshTargetLogFields(entry.target),
          key,
          localPort: entry.localPort,
          remotePort: entry.remotePort,
          remoteServerKind: entry.remoteServerKind,
          issuedPairingToken: pairingToken !== null,
        });
        return {
          // Callers save this target; a port ssh -G resolved would pin the alias's current Port.
          target: { ...entry.target, port: target.port },
          httpBaseUrl: entry.httpBaseUrl,
          wsBaseUrl: entry.wsBaseUrl,
          pairingToken,
          ...(claim === undefined ? {} : { tunnelClaim: claim }),
          remotePort: entry.remotePort,
          ...(entry.remoteServerKind ? { remoteServerKind: entry.remoteServerKind } : {}),
        };
      }),
    );
  });

  const disconnectEnvironment = Effect.fn("ssh/tunnel.disconnectEnvironment")(function* (
    target: DesktopSshEnvironmentTarget,
  ): Effect.fn.Return<void, SshEnvironmentEffectError, SshEnvironmentEffectContext> {
    yield* Effect.logInfo("ssh.environment.disconnect.start", sshTargetLogFields(target));
    const baseResolved = yield* resolveSshTarget(target.alias || target.hostname);
    const resolvedTarget: DesktopSshEnvironmentTarget = {
      ...baseResolved,
      ...(target.username !== null ? { username: target.username } : {}),
      ...(target.port !== null ? { port: target.port } : {}),
    };
    const key = targetConnectionKey(resolvedTarget);
    yield* withTargetLock(
      key,
      Effect.gen(function* () {
        // An explicit disconnect is the user giving up on this attempt, so a later reconnect (for
        // example after fixing a VPN) must not inherit the stale unreachable breaker.
        unreachableTargets.delete(key);
        const entry = tunnels.get(key) ?? null;
        yield* Effect.logDebug("ssh.environment.disconnect.targetResolved", {
          ...sshTargetLogFields(resolvedTarget),
          key,
          hasTunnel: entry !== null,
        });
        if (entry !== null) {
          // Explicit disconnect owns the remote stop so its failure reaches the caller.
          yield* Effect.gen(function* () {
            tunnels.delete(key);
            yield* closeTunnelEntry(entry);
          }).pipe(Effect.uninterruptible);
        }
        preferredPorts.delete(key);
        const launcherId = yield* resolveLauncherId;
        yield* runWithSshAuth({
          key,
          target: resolvedTarget,
          operation: (authOptions) => stopRemoteServer(resolvedTarget, authOptions, launcherId),
        });
        yield* Effect.logInfo("ssh.environment.disconnect.succeeded", {
          ...sshTargetLogFields(resolvedTarget),
          key,
        });
      }),
    );
  });

  return SshEnvironmentManager.of({
    ensureEnvironment,
    finishTunnelClaim,
    disconnectEnvironment,
    closeAllTunnels,
    markTunnelsUnverified,
  });
});

/**
 * @effect-expect-leaking ChildProcessSpawner | Digest | FileSystem | HttpClient | NetService | Path | SecureRandom | SshPasswordPrompt
 */
export class SshEnvironmentManager extends Context.Service<
  SshEnvironmentManager,
  SshEnvironmentManagerShape
>()("@t3tools/ssh/tunnel/SshEnvironmentManager") {
  static readonly layer = (options: SshEnvironmentManagerOptions = {}) =>
    Layer.effect(SshEnvironmentManager, makeSshEnvironmentManager(options));
}
