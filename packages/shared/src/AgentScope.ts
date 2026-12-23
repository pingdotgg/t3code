import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";

export interface AgentProcess {
  readonly agent: string;
  readonly threadId?: string | undefined;
  readonly registeredAt: number;
}

export interface AgentScopeShape {
  /** On macOS the native monitor can only identify an agent tree by its live root PID. */
  readonly processes?: {
    readonly roots: ReadonlyMap<number, AgentProcess>;
    readonly register: (pid: number, agent: string, threadId?: string) => () => void;
  };
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /** Serves several threads, so none of them can force-stop it or be charged its memory. */
    readonly shared?: boolean | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  readonly oomKilled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. `sigkill` says the agent died of a SIGKILL
   * T3 did not send, which `oomKilled` reports if the kernel counted an OOM kill.
   */
  readonly stop: (
    unit: string,
    options?: {
      readonly sigkill?: boolean | undefined;
      /** Grace for descendants to exit by themselves; the OOM check does not wait for it. */
      readonly stopDelay?: Duration.Input | undefined;
    },
  ) => Effect.Effect<void>;
  /**
   * Windows has no scope to launch into: once the agent is running, this puts it in a job
   * object that `stop` ends, so background work whose shell has exited ends with it.
   * On Linux the scope already holds the agent, and its PID tells its own OOM kill from a tool's.
   */
  readonly hold: (unit: string, pid: number) => Effect.Effect<void>;
  /** Windows only: the processes in the unit's job, including workers whose shell has exited. */
  readonly windowsJobPids?: (unit: string) => ReadonlyArray<number>;
  /**
   * SIGKILLs every process in the thread's own scope, which works even while
   * the kernel throttles them. Shared scopes serve other threads and are never
   * killed here. Succeeds with whether a scope was killed.
   */
  readonly kill: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Where agents' memory can be read: the cgroup of the agents slice and of each
   * live agent scope, with the thread that owns it. Undefined without scopes.
   */
  readonly controlGroups: Effect.Effect<AgentControlGroups | undefined>;
  /**
   * Forgets the thread's scope. The session manager calls it before it opens
   * a provider session, so a scope only answers for the session that launched
   * it, even when the next session runs without one (Cursor, OpenCode).
   */
  readonly clear: (threadId: string) => Effect.Effect<void>;
}

export function trackAgentProcess(
  { processes }: AgentScopeShape,
  scope: Scope.Scope,
  pid: number,
  agent: string,
  threadId?: string,
) {
  if (!processes) return Effect.void;
  return Effect.uninterruptible(
    Effect.sync(() => processes.register(pid, agent, threadId)).pipe(
      Effect.flatMap((unregister) => Scope.addFinalizer(scope, Effect.sync(unregister))),
    ),
  );
}

// Effect reports a signal exit only as this message.
const SIGNAL_EXIT = /receipt of signal: '(SIG[A-Z0-9]+)'/;

/** Signal name from an Effect ChildProcess `exitCode` failure, if reported. */
export function exitSignalFromCause(error: unknown): NodeJS.Signals | undefined {
  const inner =
    typeof error === "object" && error !== null && "cause" in error ? error.cause : error;
  if (!(inner instanceof Error)) return undefined;
  return SIGNAL_EXIT.exec(inner.message)?.[1] as NodeJS.Signals | undefined;
}

/**
 * Stops an agent's scope once, whether its exit or its session's close comes first.
 * Call `beginTeardown` before T3 kills the agent, so that SIGKILL is not taken for an OOM kill.
 */
export function createScopeStopper(agentScope: AgentScopeShape, unit: string | undefined) {
  let stopped: Deferred.Deferred<void> | undefined;
  let tearingDown = false;
  return {
    beginTeardown: () => {
      tearingDown = true;
    },
    stop: (sigkill = false, stopDelay?: Duration.Input) => {
      if (unit === undefined) return Effect.void;
      // Read now: a teardown that begins after the exit did not cause it.
      const unexpectedSigkill = sigkill && !tearingDown;
      return Effect.suspend(() => {
        if (stopped !== undefined) return Deferred.await(stopped);
        const done = Deferred.makeUnsafe<void>();
        stopped = done;
        return agentScope
          .stop(unit, { sigkill: unexpectedSigkill, stopDelay })
          .pipe(Effect.onExit((exit) => Deferred.done(done, exit)));
      }).pipe(Effect.uninterruptible);
    },
  };
}

export interface AgentControlGroups {
  /** Relative to the cgroup root, such as `/user.slice/.../app-t3code-agents.slice`. */
  readonly slice: string;
  readonly scopes: ReadonlyArray<{
    readonly path: string;
    /** Undefined for a process several threads share. */
    readonly threadId: string | undefined;
    /** What launched it, such as `claude` or `codex`. */
    readonly agent: string;
  }>;
}

export interface AgentScopeCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  /** The systemd scope the command runs in, or the Windows job it is held in, for `stop`. */
  readonly unit?: string | undefined;
  /** The POSIX shell that runs the launch script; hosts without /bin/sh resolve another. */
  readonly shell?: string | undefined;
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
    hold: () => Effect.void,
    kill: () => Effect.succeed(false),
    controlGroups: Effect.undefined,
    clear: () => Effect.void,
  }),
});

export const AgentScopeThreadId = Context.Reference<string | undefined>(
  "@t3tools/shared/AgentScope/ThreadId",
  { defaultValue: () => undefined },
);

// Above the user manager's default (200) so agents die before the session, but close
// to it: jobs agents detach with `systemd-run --user` get that default, so a detached
// job using most of memory dies before an agent does.
export const AGENT_OOM_SCORE_ADJ = 300;

export const RAISE_OOM_SCORE_LINE = `{ echo ${AGENT_OOM_SCORE_ADJ} >/proc/self/oom_score_adj; } 2>/dev/null`;

const LAUNCH_SCRIPT = [RAISE_OOM_SCORE_LINE, 'exec "$@"'].join("\n");

const CANNOT_JOIN = 75;

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager. It runs as a child because
// systemd can refuse a scope at any launch: the agent then starts without one. If the shell
// cannot be moved into the scope, it execs systemd-run itself once that scope has unloaded.
// The arguments are `<systemd-run ...> -- <join script ...> -- <agent ...>`.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "unit=$2 tries=0",
  "shift 2",
  'T3_AGENT_PID=$$ "$@"',
  `if [ $? = ${CANNOT_JOIN} ]; then`,
  '  while [ -e "$XDG_RUNTIME_DIR/systemd/transient/$unit" ] && [ $tries -lt 20 ]; do',
  "    sleep 0.1; tries=$((tries + 1))",
  "  done",
  '  [ $tries = 20 ] || { export T3_AGENT_PID=$$; exec "$@"; }',
  "fi",
  'while [ "$1" != -- ]; do shift; done; shift',
  'while [ "$1" != -- ]; do shift; done; shift',
  'exec "$@"',
].join("\n");

// System directories come first so a hung mount in the inherited PATH cannot stall the launch.
const SYSTEM_PATH = "PATH=/usr/bin:/bin${PATH:+:$PATH}";

// Runs inside the new scope and moves the launching shell into it. The kernel refuses that
// write when the server is in a login session, whose cgroup root owns; systemd then does it.
const joinScopeScript = (holdOpen: boolean) =>
  [
    'if [ "$T3_AGENT_PID" != $$ ]; then',
    "  while IFS= read -r line; do",
    "    case $line in 0::*) cgroup=${line#0::} ;; esac",
    "  done </proc/self/cgroup",
    '  { echo "$T3_AGENT_PID" >"/sys/fs/cgroup$cgroup/cgroup.procs"; } 2>/dev/null ||',
    `    ${SYSTEM_PATH} busctl --address="unix:path=$XDG_RUNTIME_DIR/bus" --quiet call \\`,
    "      org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\",
    '      AttachProcessesToUnit ssau "$1" "" 1 "$T3_AGENT_PID" </dev/null >/dev/null 2>&1 ||',
    `    exit ${CANNOT_JOIN}`,
    "fi",
    ...(holdOpen ? [`${SYSTEM_PATH} setsid sleep 2147483647 </dev/null >/dev/null 2>&1 &`] : []),
    '[ "$T3_AGENT_PID" = $$ ] || exit 0',
    "unset T3_AGENT_PID",
    "shift 2",
    'exec "$@"',
  ].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
  /** Leaves a sleeper in the scope, so it stays loaded after the agent exits. */
  readonly holdOpen: boolean;
}

const DEFAULT_SHELL = "/bin/sh";

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  const shell = launch.shell ?? DEFAULT_SHELL;
  const interpreter = shell.startsWith("/") && !/[\s\0]/.test(shell) ? shell : DEFAULT_SHELL;
  return `#!${interpreter}\nexec ${command} "$@"\n`;
}

/** The shell joins the scope, then execs the agent, which preserves the agent PID, stdio, and signals. */
export function agentScopeCommand(input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly scope?: AgentSystemdScope | undefined;
  readonly shell?: string | undefined;
}): AgentScopeCommand {
  const { command, args, scope, shell = DEFAULT_SHELL } = input;
  if (scope === undefined) {
    return { command: shell, args: ["-c", LAUNCH_SCRIPT, "t3-agent", command, ...args], shell };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.unit,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      // systemd < 250 forks pkttyagent when stdin is a tty, and it stays as the command's child.
      "--no-ask-password",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      shell,
      "-c",
      joinScopeScript(scope.holdOpen),
      "t3-agent",
      scope.unit,
      "--",
      command,
      ...args,
    ],
    shell,
  };
}
