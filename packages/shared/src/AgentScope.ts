import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface AgentScopeShape {
  readonly wrap: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly name: string;
    readonly threadId?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    /** Terminals may survive restarts; agents must remain eligible for orphan cleanup. */
    readonly survivesRestart?: boolean | undefined;
    /**
     * Keep a shared process running after a tool OOM when supported.
     * Falls back to ordinary scope behavior on older systemd.
     */
    readonly shared?: boolean | undefined;
  }) => Effect.Effect<AgentScopeCommand>;
  readonly oomKilled: (threadId: string) => Effect.Effect<boolean>;
  /**
   * Reaps processes left after the owning agent exits, including setsid
   * descendants outside its process group. Preserves systemd OOM diagnosis.
   */
  readonly stop: (unit: string) => Effect.Effect<void>;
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
  /** The systemd scope the command runs in, for `stop`. */
  readonly unit?: string | undefined;
  /** The POSIX shell that runs the launch script; hosts without /bin/sh resolve another. */
  readonly shell?: string | undefined;
}

export const AgentScope = Context.Reference<AgentScopeShape>("@t3tools/shared/AgentScope", {
  defaultValue: () => ({
    wrap: ({ command, args }) => Effect.succeed({ command, args }),
    oomKilled: () => Effect.succeed(false),
    stop: () => Effect.void,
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

// systemd-run needs XDG_RUNTIME_DIR to reach this user's manager.
const SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "shift",
  'exec "$@"',
].join("\n");

// A re-executing user manager refuses calls for a moment, and an exec'd systemd-run cannot be
// retried, so this shell asks the user bus (never an inherited one) to move it into the scope
// and execs the agent once /proc shows it there. Properties are our tokens, without spaces.
const BUS_SCOPED_LAUNCH_SCRIPT = [
  RAISE_OOM_SCORE_LINE,
  ': "${XDG_RUNTIME_DIR:=$1}"',
  "export XDG_RUNTIME_DIR",
  "busctl=$2 unit=$3 count=$4 properties=$5 helper_path=$6",
  "shift 6",
  "set -f",
  // Provider settings can replace PATH, so date, cat and sleep come from the server's PATH.
  'if [ "${PATH+set}" = set ]; then agent_path=$PATH; fi',
  'PATH="${helper_path:+$helper_path:}/usr/bin:/bin"',
  'in_scope() { case "$(cat /proc/$$/cgroup 2>/dev/null)" in *"/$unit"*) return 0;; esac; return 1; }',
  "deadline=$(($(date +%s) + 3))",
  'until error=$("$busctl" --address="unix:path=$XDG_RUNTIME_DIR/bus" --timeout=1 \\',
  "  call org.freedesktop.systemd1 /org/freedesktop/systemd1 \\",
  "  org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \\",
  '  "$unit" fail "$count" PIDs au 1 $$ $properties 0 2>&1 >/dev/null) || in_scope; do',
  '  if [ "$(date +%s)" -ge "$deadline" ]; then',
  "    printf 'Failed to start transient scope unit: %s\\n' \"$error\" >&2",
  "    exit 1",
  "  fi",
  "  sleep 0.1",
  "done",
  "tries=0",
  "until in_scope; do",
  "  tries=$((tries + 1))",
  '  if [ "$tries" -ge 100 ]; then',
  "    printf 'Agent scope %s did not start\\n' \"$unit\" >&2",
  "    exit 1",
  "  fi",
  "  sleep 0.02",
  "done",
  'if [ "${agent_path+set}" = set ]; then PATH=$agent_path; else unset PATH; fi',
  'exec "$@"',
].join("\n");

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
  /** Launch through the session bus instead, retrying while the manager re-executes. */
  readonly bus?:
    | {
        readonly busctl: string;
        /** `StartTransientUnit` properties as name, signature, value triples, Slice included. */
        readonly properties: ReadonlyArray<readonly [string, string, string]>;
        /** Where the launch finds its shell helpers: the server's PATH, not the agent's. */
        readonly helperPath: string;
      }
    | undefined;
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

/** Exec at every step preserves the agent PID, stdio, and signals; systemd-run places it and descendants in the scope. */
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
  if (scope.bus !== undefined) {
    return {
      command: shell,
      args: [
        "-c",
        BUS_SCOPED_LAUNCH_SCRIPT,
        "t3-agent",
        scope.runtimeDir,
        scope.bus.busctl,
        scope.unit,
        String(scope.bus.properties.length + 1),
        scope.bus.properties.flat().join(" "),
        scope.bus.helperPath,
        command,
        ...args,
      ],
      shell,
    };
  }
  return {
    command: shell,
    args: [
      "-c",
      SCOPED_LAUNCH_SCRIPT,
      "t3-agent",
      scope.runtimeDir,
      scope.systemdRun,
      "--user",
      "--scope",
      "--quiet",
      `--slice=${scope.slice}`,
      `--unit=${scope.unit}`,
      ...scope.options,
      "--",
      command,
      ...args,
    ],
    shell,
  };
}
