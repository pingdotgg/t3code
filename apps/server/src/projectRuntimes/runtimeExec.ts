import {
  ProviderInstanceEnvironmentVariableName,
  type ProjectRuntimeConfig,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts";
import {
  expandProjectRuntimeArgs,
  projectRuntimeExecModes,
  projectRuntimeExecPlaceholderMessage,
  projectRuntimePlaceholderValues,
  toRuntimePath,
} from "@t3tools/shared/projectRuntimes";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ProcessRunner } from "../processRunner.ts";
import { CLAUDE_HOST_SESSION_VARIABLES } from "../provider/Drivers/ClaudeHome.ts";
import { RuntimeExecFailedError } from "./sessions/errors.ts";

/**
 * The in-runtime `sh` wrapper prints `T3_RUNTIME_PROCESS pid= pgid= exec=` on stderr (stdout is
 * the agent SDKs' protocol channel) and exports `T3_RUNTIME_EXEC`, new per launch, to all it starts.
 * Stopping signals the group, its session, and every process with that id when safe, else the pid.
 */
const PROCESS_MARKER_PREFIX = "T3_RUNTIME_PROCESS";
const EXEC_ENV_NAME = "T3_RUNTIME_EXEC";
const CWD_MISSING_MARKER = "T3_RUNTIME_CWD_MISSING";
export const RUNTIME_ENV_READY_MARKER = "T3_RUNTIME_ENV_READY";
const TTY_ECHO_FAILED_MESSAGE =
  "T3 Code couldn't turn off echo in the runtime terminal, so it didn't send the terminal's environment variables.";
// These exec clients can't read a variable's value from their own environment by name alone.
const NAME_ONLY_ENV_FLAG_UNSUPPORTED: ReadonlySet<string> = new Set(["dev", "devcontainer"]);
const MARKER_MAX_CHARS = 256;
const MARKER_SCAN_MAX_LINES = 20;
const MARKER_SCAN_MAX_CHARS = 8 * 1024;
const REASON_MAX_CHARS = 300;
const ENV_PREFIXES = ["CLAUDE_", "T3CODE_", "MCP_"] as const;
const ENV_NEVER_FORWARDED: ReadonlySet<string> = new Set(["HOME", "PATH", "USER", "TMPDIR"]);
// Prefixed host variables that name a host path, binary or socket, or bind to the host's Claude
// session. A runtime gets them only from its own `env` or `envPassthrough`.
const HOST_ONLY_PREFIXED_ENV: ReadonlySet<string> = new Set([
  ...CLAUDE_HOST_SESSION_VARIABLES,
  "CLAUDE_CLIENT_PRESENCE_FILE",
  "CLAUDE_CODE_AUTOMOUNT_ROOTS",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_DEBUG_LOGS_DIR",
  "CLAUDE_CODE_GIT_BASH_PATH",
  "CLAUDE_CODE_PLUGIN_CACHE_DIR",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_CODE_PLUGIN_SEED_DIR",
  "CLAUDE_CODE_PROCESS_WRAPPER",
  "CLAUDE_CODE_SHELL",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_ENV_FILE",
  "CLAUDE_JOB_DIR",
  "T3CODE_BOOTSTRAP_FD",
  "T3CODE_CLAUDE_CLI",
  "T3CODE_CLI_PATH",
  "T3CODE_CLOUDFLARED_PATH",
  "T3CODE_DESKTOP_LAUNCHER_PATH",
  "T3CODE_DEV_MANAGED_POLICY_PATH",
  "T3CODE_HOME",
  "T3CODE_INSTALL_BIN_DIR",
  "T3CODE_NPM_LAUNCHER_PATH",
  "T3CODE_PROJECT_ROOT",
  "T3CODE_RESOURCE_MONITOR_PATH",
  "T3CODE_TERMINAL_SHELL",
  "T3CODE_TRACE_FILE",
  "T3CODE_WORKTREE_PATH",
]);

const isForwardedByPrefix = (name: string) =>
  ENV_PREFIXES.some((prefix) => name.startsWith(prefix)) && !HOST_ONLY_PREFIXED_ENV.has(name);
const STOP_POLL_SECONDS = 0.2;
const STOP_RUN_SLACK_SECONDS = 10;

export const HOST_RUNTIME_KEY = "host";

/** Identifies one runtime serving one project, so state, sessions, and terminals agree. */
export const runtimeKey = (runtimeId: string, projectRoot: string) =>
  `${runtimeId}\0${projectRoot}`;

/** An absolute path, or a `--flag=/abs/path` value, is sent into the runtime in the runtime's terms. */
export const mapRuntimeArg = (
  runtime: Pick<ProjectRuntimeConfig, "pathMap">,
  arg: string,
): string => {
  if (arg.startsWith("/")) return toRuntimePath(runtime.pathMap, arg);
  const equals = arg.indexOf("=");
  return arg.startsWith("--") && equals > 0 && arg[equals + 1] === "/"
    ? `${arg.slice(0, equals + 1)}${toRuntimePath(runtime.pathMap, arg.slice(equals + 1))}`
    : arg;
};

/** The last line of a failed exec's output, which is where tools put the reason. */
export const runtimeFailureReason = (text: string): string | undefined =>
  text
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line !== "")
    ?.slice(0, REASON_MAX_CHARS);

export interface RuntimeExecCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** Written to the child's stdin before anything else, so secrets stay off `ps`. */
  readonly stdinPreamble?: string;
  /** Written to the PTY only after the wrapper prints the ready marker, which it does once echo is off. */
  readonly ttyEnvPreamble?: string;
  /** For the exec client's own environment: its env flag names each one, so values stay off `ps`. */
  readonly clientEnv?: Readonly<Record<string, string>>;
  readonly runtimeCwd?: string;
}

export interface RuntimeProcessMarker {
  readonly pid: number;
  readonly pgid: number;
  readonly execId: string;
}

export interface BuildRuntimeExecInput {
  readonly runtime: ProjectRuntimeConfig;
  readonly projectRoot: string;
  readonly cwd?: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly tty: boolean;
}

export function runtimeEnvironment(input: {
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly instanceEnvironment?: ResolvedProviderInstanceEnvironment;
  readonly runtime: ProjectRuntimeConfig;
  readonly explicit?: Readonly<Record<string, string>>;
}): Record<string, string> {
  const passthrough = new Set(input.runtime.envPassthrough ?? []);
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.hostEnv)) {
    if (value === undefined) continue;
    if (passthrough.has(name) || isForwardedByPrefix(name)) {
      merged[name] = value;
    }
  }
  for (const { name, value } of input.instanceEnvironment ?? []) merged[name] = value;
  Object.assign(merged, input.runtime.env, input.explicit);
  for (const name of ENV_NEVER_FORWARDED) delete merged[name];
  return merged;
}

const isEnvironmentName = Schema.is(ProviderInstanceEnvironmentVariableName);

const sendableEnvironment = (env: Readonly<Record<string, string>>) => {
  const kept: Array<readonly [string, string]> = [];
  for (const [name, value] of Object.entries(env)) {
    if (!isEnvironmentName(name) || value.includes("\n") || value.includes("\0")) {
      Effect.runSync(
        Effect.logWarning("Dropped a runtime environment variable that cannot be sent", { name }),
      );
      continue;
    }
    kept.push([name, value]);
  }
  return kept;
};

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const envPreamble = (env: ReadonlyArray<readonly [string, string]>) =>
  `${env.map(([name, value]) => `${name}=${value}\n`).join("")}\n`;

const READ_ENV_LINES =
  'while IFS= read -r t3line; do [ -n "$t3line" ] || break; export "$t3line"; done';

// Raw mode, not just -echo: the line discipline would otherwise act on control characters in a
// value and cap a line at 4 KiB.
const READ_ENV_FROM_TTY = [
  `t3tty=$(stty -g) && stty raw -echo || { echo ${shellQuote(TTY_ECHO_FAILED_MESSAGE)} >&2; exit 1; }`,
  `echo ${RUNTIME_ENV_READY_MARKER} >&2`,
  READ_ENV_LINES,
  'stty "$t3tty"',
];

const wrapperScript = (options: {
  readonly envSource: "stdin" | "tty" | "none";
  readonly cwd?: string;
  readonly execId: string;
}) =>
  [
    "pgid=0",
    "t3_group() { t3rest=${1##*) }; set -- $t3rest; pgid=$3; }",
    'if { read -r t3stat < /proc/$$/stat; } 2>/dev/null; then t3_group "$t3stat"; fi',
    `echo "${PROCESS_MARKER_PREFIX} pid=$$ pgid=\${pgid:-0} exec=${options.execId}" >&2`,
    ...(options.envSource === "stdin" ? [READ_ENV_LINES] : []),
    ...(options.envSource === "tty" ? READ_ENV_FROM_TTY : []),
    // After the forwarded environment, so no configured variable can replace the exec's id.
    `export ${EXEC_ENV_NAME}=${options.execId}`,
    ...(options.cwd === undefined
      ? []
      : [
          `cd -- ${shellQuote(options.cwd)} 2>/dev/null || { echo ${CWD_MISSING_MARKER} >&2; exit 1; }`,
        ]),
    'exec "$@"',
  ].join("\n");

const insertBeforeTrailingSeparator = (
  args: ReadonlyArray<string>,
  extra: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  args.at(-1) === "--" ? [...args.slice(0, -1), ...extra, "--"] : [...args, ...extra];

const expandExecArgs = (
  runtime: Pick<ProjectRuntimeConfig, "displayName" | "pathMap">,
  projectRoot: string,
  hostCwd: string,
  baseArgs: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const expanded = expandProjectRuntimeArgs(
    baseArgs,
    projectRuntimePlaceholderValues(projectRoot, runtime.pathMap, hostCwd),
  );
  if (expanded._tag === "Missing") {
    throw new Error(
      projectRuntimeExecPlaceholderMessage(runtime.displayName, expanded.placeholders),
    );
  }
  return expanded.args;
};

const assertNameOnlyEnvFlag = (
  runtime: Pick<ProjectRuntimeConfig, "displayName">,
  execCommand: string,
) => {
  const client = execCommand.slice(execCommand.lastIndexOf("/") + 1);
  if (!NAME_ONLY_ENV_FLAG_UNSUPPORTED.has(client)) return;
  throw new Error(
    `${runtime.displayName}: ${client} exec can't take a variable by name alone, so T3 Code won't pass environment variables with a flag, where other accounts on this machine could read their values. Set Environment variables to "Set by T3 inside the runtime" instead.`,
  );
};

const innerEnvSource = (inner: boolean, tty: boolean, count: number) => {
  if (!inner) return "none";
  if (!tty) return "stdin";
  return count > 0 ? "tty" : "none";
};

export function buildRuntimeExec(input: BuildRuntimeExecInput): RuntimeExecCommand {
  const { runtime, projectRoot } = input;
  const pathMap = runtime.pathMap ?? [];
  const modes = projectRuntimeExecModes(runtime);
  const runtimeCwd = input.cwd === undefined ? undefined : toRuntimePath(pathMap, input.cwd);
  const baseArgs = input.tty ? (runtime.exec.ttyArgs ?? runtime.exec.args) : runtime.exec.args;
  const expanded = expandExecArgs(runtime, projectRoot, input.cwd ?? projectRoot, baseArgs);
  const env = sendableEnvironment(input.env);

  const envFlag = modes.env === "inner" ? undefined : modes.env.flag;
  if (envFlag !== undefined && env.length > 0) assertNameOnlyEnvFlag(runtime, expanded[0]!);
  const flagNames = envFlag === undefined ? [] : env.flatMap(([name]) => [envFlag, name]);
  const envSource = innerEnvSource(modes.env === "inner", input.tty, env.length);
  const script = wrapperScript({
    envSource,
    execId: SecureRandom.uuidV4Unsafe(),
    ...(modes.cwd === "inner" && runtimeCwd !== undefined ? { cwd: runtimeCwd } : {}),
  });
  const outerArgs = insertBeforeTrailingSeparator(expanded, flagNames);

  return {
    command: outerArgs[0]!,
    args: [...outerArgs.slice(1), "sh", "-c", script, "t3-runtime", input.command, ...input.args],
    ...(envSource === "stdin" ? { stdinPreamble: envPreamble(env) } : {}),
    ...(envSource === "tty" ? { ttyEnvPreamble: envPreamble(env) } : {}),
    ...(flagNames.length > 0 ? { clientEnv: Object.fromEntries(env) } : {}),
    ...(runtimeCwd === undefined ? {} : { runtimeCwd }),
  };
}

const MARKER_LINE = new RegExp(
  `^${PROCESS_MARKER_PREFIX} pid=(\\d+) pgid=(\\d+) exec=([0-9a-f-]{36})$`,
);
const MARKER_START = `${PROCESS_MARKER_PREFIX} pid=`;

const couldBeMarker = (text: string) =>
  (MARKER_START.startsWith(text) || text.startsWith(MARKER_START)) &&
  text.length <= MARKER_MAX_CHARS;

/**
 * Exec clients can print their own warnings before the wrapper's marker, so it is looked for in a
 * bounded run of leading lines. Once that run passes without it, there is no marker.
 */
export function makeRuntimeMarkerParser() {
  let decided = false;
  let atLineStart = true;
  let held = "";
  let scannedLines = 0;
  let scannedChars = 0;
  return {
    push(chunk: string): { output: string; marker?: RuntimeProcessMarker } {
      if (decided) return { output: chunk };
      let text = held + chunk;
      held = "";
      let output = "";
      while (text !== "") {
        const newline = text.indexOf("\n");
        if (atLineStart && newline < 0 && couldBeMarker(text)) {
          held = text;
          break;
        }
        const match =
          atLineStart && newline >= 0
            ? MARKER_LINE.exec(text.slice(0, newline).replace(/\r$/, ""))
            : null;
        if (match !== null) {
          decided = true;
          return {
            output: output + text.slice(newline + 1),
            marker: { pid: Number(match[1]), pgid: Number(match[2]), execId: match[3]! },
          };
        }
        const end = newline < 0 ? text.length : newline + 1;
        output += text.slice(0, end);
        text = text.slice(end);
        atLineStart = newline >= 0;
        scannedChars += end;
        if (newline >= 0) scannedLines += 1;
        if (scannedLines >= MARKER_SCAN_MAX_LINES || scannedChars >= MARKER_SCAN_MAX_CHARS) {
          decided = true;
          return { output: output + text };
        }
      }
      return { output };
    },
    /** True once the marker was found or the scan gave up on it. */
    decided: () => decided,
    /** Ends the scan, returning a partial line held back in case it was the marker. */
    flush(): string {
      decided = true;
      const rest = held;
      held = "";
      return rest;
    },
  };
}

export const isRuntimeFailureExit = (
  runtime: Pick<ProjectRuntimeConfig, "exec">,
  code: number | null,
): boolean => code !== null && runtime.exec.failureExitCode === code;

export const isRuntimeCwdMissing = (stderr: string): boolean =>
  stderr.split("\n").some((line) => line.trim() === CWD_MISSING_MARKER);

const DIAGNOSTICS_MAX_CHARS = 2_000;

/** The trimmed tail of command output, without the wrapper's own marker line. */
export const runtimeDiagnostics = (
  stderr: string,
  fallback = "",
): { readonly diagnostics?: string } => {
  const text = makeRuntimeMarkerParser().push(
    stderr.endsWith("\n") ? stderr : `${stderr}\n`,
  ).output;
  const trimmed = (text.trim() === "" ? fallback : text).trim();
  return trimmed === "" ? {} : { diagnostics: trimmed.slice(-DIAGNOSTICS_MAX_CHARS) };
};

export type RuntimeStopMode = "session" | "terminal";

const processGroupTargetScript = (
  marker: RuntimeProcessMarker,
  protectedGroups: ReadonlyArray<number>,
) => {
  const pidOnly = [`t3target=${marker.pid}`, "t3session="];
  if (marker.pgid <= 1 || protectedGroups.includes(marker.pgid)) return pidOnly.join("\n");
  return [
    ...pidOnly,
    "t3init=",
    "t3initsid=",
    "if { read -r t3stat < /proc/1/stat; } 2>/dev/null; then t3rest=${t3stat##*) }; set -- $t3rest; t3init=$3; t3initsid=$4; fi",
    '[ -n "$t3init" ] || { set -- $(ps -o pgid= -p 1 2>/dev/null); t3init=${1:-}; }',
    // dev runs each exec under a tracker that leads both its group and its session, so they hold
    // exactly that exec, jobs in their own groups included. PID 1's group or session, or one we
    // cannot compare against it, may hold the whole container.
    `if [ -n "$t3init" ] && [ "$t3init" != ${marker.pgid} ]; then t3target=-${marker.pgid}; fi`,
    `if [ "$t3target" = -${marker.pgid} ] && [ -n "$t3initsid" ] && [ "$t3initsid" != ${marker.pgid} ]; then t3session=${marker.pgid}; fi`,
  ].join("\n");
};

// A process that clears its own environment drops the exec's id and escapes the id match.
const collectScript = (marker: RuntimeProcessMarker, mode: RuntimeStopMode) =>
  [
    "t3pids=",
    'if [ -n "$t3session" ]; then',
    `t3entry=${shellQuote(`${EXEC_ENV_NAME}=${marker.execId}`)}`,
    't3marked=$(grep -slF -- "$t3entry" /proc/[0-9]*/environ)',
    "for t3dir in /proc/[0-9]*; do",
    "t3pid=${t3dir##*/}",
    '[ "$t3pid" != "$$" ] && [ "$t3pid" != 1 ] || continue',
    '{ read -r t3stat < "$t3dir/stat"; } 2>/dev/null || continue',
    "t3rest=${t3stat##*) }",
    // The stat fields after comm: $1 state, $2 ppid, $3 pgrp, $4 session.
    "set -- $t3rest",
    '[ "$1" != Z ] || continue',
    ...(mode === "terminal" ? ['[ "$3" != "$t3session" ] || continue'] : []),
    '[ "$4" = "$t3session" ] || t3_has_exec_id "$t3dir" || continue',
    't3pids="$t3pids $t3pid"',
    "done",
    "fi",
  ].join("\n");

// The substring search only narrows the candidates; environ entries are NUL-separated, and only a
// whole `NAME=value` entry counts.
const hasExecIdFunction = [
  "t3_has_exec_id() {",
  'case "$t3marked" in *"$1/environ"*) ;; *) return 1 ;; esac',
  "{ tr '\\000' '\\n' < \"$1/environ\"; } 2>/dev/null | grep -qxF -- \"$t3entry\"",
  "}",
].join("\n");

// dash's `kill` rejects `--` after a `-SIGNAL` word, so the signal goes through `-s`.
const signalScript = (
  marker: RuntimeProcessMarker,
  signal: "TERM" | "KILL",
  mode: RuntimeStopMode,
) => {
  const group = `kill -s ${signal} -- $t3target`;
  if (mode === "terminal" && signal === "KILL") return group;
  // Closing a terminal hangs up every job; `nohup` jobs ignore that and live on.
  const memberSignal = mode === "terminal" ? "HUP" : signal;
  return [
    hasExecIdFunction,
    collectScript(marker, mode),
    group,
    `for t3pid in $t3pids; do kill -s ${memberSignal} "$t3pid" 2>/dev/null; done`,
  ].join("\n");
};

const aliveCheckScript = (marker: RuntimeProcessMarker, mode: RuntimeStopMode) =>
  [
    ...(mode === "session" ? [hasExecIdFunction] : []),
    "t3_alive() {",
    "kill -0 $t3target 2>/dev/null && return 0",
    ...(mode === "session" ? [collectScript(marker, mode), '[ -n "$t3pids" ]'] : ["return 1"]),
    "}",
  ].join("\n");

const buildInRuntimeShell = (
  runtime: ProjectRuntimeConfig,
  projectRoot: string,
  script: string,
): RuntimeExecCommand => {
  const outer = expandExecArgs(runtime, projectRoot, projectRoot, runtime.exec.args);
  return { command: outer[0]!, args: [...outer.slice(1), "sh", "-c", script] };
};

export function buildRuntimeStopCommand(
  runtime: ProjectRuntimeConfig,
  projectRoot: string,
  marker: RuntimeProcessMarker,
  signal: "TERM" | "KILL",
  protectedGroups: ReadonlyArray<number> = [],
  mode: RuntimeStopMode = "session",
): RuntimeExecCommand {
  return buildInRuntimeShell(
    runtime,
    projectRoot,
    `${processGroupTargetScript(marker, protectedGroups)}\n${signalScript(marker, signal, mode)}`,
  );
}

const buildWaitForExitCommand = (
  runtime: ProjectRuntimeConfig,
  projectRoot: string,
  marker: RuntimeProcessMarker,
  graceSeconds: number,
  protectedGroups: ReadonlyArray<number>,
  mode: RuntimeStopMode,
): RuntimeExecCommand => {
  const polls = Math.max(1, Math.ceil(graceSeconds / STOP_POLL_SECONDS));
  return buildInRuntimeShell(
    runtime,
    projectRoot,
    `${processGroupTargetScript(marker, protectedGroups)}\n${aliveCheckScript(marker, mode)}\ni=0; while t3_alive; do [ "$i" -ge ${polls} ] && exit 1; sleep ${STOP_POLL_SECONDS}; i=$((i+1)); done`,
  );
};

export const stopInsideRuntime = Effect.fn("runtimeExec.stopInside")(function* (input: {
  readonly runtime: ProjectRuntimeConfig;
  readonly projectRoot: string;
  readonly marker: RuntimeProcessMarker;
  readonly graceSeconds?: number;
  readonly protectedGroups?: ReadonlyArray<number>;
  readonly mode?: RuntimeStopMode;
}) {
  const runner = yield* ProcessRunner;
  const { runtime, projectRoot, marker } = input;
  const graceSeconds = input.graceSeconds ?? 5;
  const protectedGroups = input.protectedGroups ?? [];
  const mode = input.mode ?? "session";
  const run = (command: RuntimeExecCommand) =>
    runner.run({
      command: command.command,
      args: command.args,
      timeout: Duration.seconds(STOP_RUN_SLACK_SECONDS + graceSeconds),
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 65_536,
      outputMode: "truncate",
    });

  const commands = yield* Effect.try({
    try: () => ({
      terminate: buildRuntimeStopCommand(
        runtime,
        projectRoot,
        marker,
        "TERM",
        protectedGroups,
        mode,
      ),
      wait: buildWaitForExitCommand(
        runtime,
        projectRoot,
        marker,
        graceSeconds,
        protectedGroups,
        mode,
      ),
      kill: buildRuntimeStopCommand(runtime, projectRoot, marker, "KILL", protectedGroups, mode),
    }),
    catch: (cause) =>
      new RuntimeExecFailedError({
        runtimeDisplayName: runtime.displayName,
        exitCode: null,
        reason: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
  });

  const terminated = yield* run(commands.terminate);
  if (isRuntimeFailureExit(runtime, terminated.code)) return;
  const waited = yield* run(commands.wait);
  if (isRuntimeFailureExit(runtime, waited.code)) return;
  if (waited.code === 0) return;
  yield* run(commands.kill);
});
