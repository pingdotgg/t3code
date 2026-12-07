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

export interface AgentSystemdScope {
  readonly systemdRun: string;
  readonly slice: string;
  readonly unit: string;
  readonly runtimeDir: string;
  readonly options: ReadonlyArray<string>;
  /** With `properties`, lets the launcher join its scope over the user bus. */
  readonly busctl?: string | undefined;
  /** `options` as D-Bus unit properties: name, signature, value. */
  readonly properties?: ReadonlyArray<readonly [string, string, string]> | undefined;
}

const DEFAULT_SHELL = "/bin/sh";

/** An executable file for launchers that take a path, not a command line, such as Playwright. */
export function agentScopeLauncherScript(launch: AgentScopeCommand): string {
  const command = [launch.command, ...launch.args].map(quoteShell).join(" ");
  const shell = launch.shell ?? DEFAULT_SHELL;
  const interpreter = shell.startsWith("/") && !/[\s\0]/.test(shell) ? shell : DEFAULT_SHELL;
  return `#!${interpreter}\nexec ${command} "$@"\n`;
}

const quoteShell = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * `exec systemd-run` cannot be retried when a re-executing user manager refuses it, so the
 * shell asks over the user bus to be moved into the scope until its own cgroup says so.
 * Without busctl or a bus, a throwaway systemd-run scope ("$1" to "$5") is retried instead.
 */
function scopedLaunchScript(scope: AgentSystemdScope): string {
  const properties: ReadonlyArray<readonly [string, string, string]> = [
    ["Slice", "s", scope.slice],
    ...(scope.properties ?? []),
  ];
  const joinScope =
    scope.busctl === undefined
      ? []
      : [
          `  if [ -S "$XDG_RUNTIME_DIR/bus" ] && DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus" ${[
            scope.busctl,
            "--user",
            "call",
            "org.freedesktop.systemd1",
            "/org/freedesktop/systemd1",
            "org.freedesktop.systemd1.Manager",
            "StartTransientUnit",
            "ssa(sv)a(sa(sv))",
            scope.unit,
            "fail",
            String(properties.length + 1),
            ...properties.flat(),
          ]
            .map(quoteShell)
            .join(" ")} PIDs au 1 "$$" 0 </dev/null >/dev/null 2>&1; then`,
          // The manager moves the shell after it replies.
          "    poll=0",
          '    until in_scope || [ "$poll" -ge 100 ]; do',
          "      poll=$((poll + 1))",
          "      sleep 0.02 2>/dev/null || sleep 1",
          "    done",
          "  fi",
          "  if in_scope; then",
          '    while [ "$1" != -- ]; do shift; done',
          "    shift",
          '    exec "$@"',
          "  fi",
        ];
  return [
    RAISE_OOM_SCORE_LINE,
    // systemd-run and busctl need XDG_RUNTIME_DIR to reach this user's manager.
    ': "${XDG_RUNTIME_DIR:=$1}"',
    "export XDG_RUNTIME_DIR",
    "shift",
    `in_scope() { grep -qF -- ${quoteShell(`/${scope.unit}`)} /proc/self/cgroup 2>/dev/null; }`,
    "attempt=0",
    `ready=${scope.busctl === undefined ? "1" : ""}`,
    'while [ "$attempt" -lt 10 ]; do',
    "  attempt=$((attempt + 1))",
    ...joinScope,
    '  if "$1" "$2" "$3" "$4" "$5" --collect -- "$1" --version </dev/null >/dev/null 2>&1; then',
    // The manager answers: busctl gets one more try before systemd-run makes the scope.
    '    [ -n "$ready" ] && break',
    "    ready=1",
    "  else",
    '    [ -d "$XDG_RUNTIME_DIR/systemd" ] || break',
    "    sleep 1",
    "  fi",
    "done",
    'exec "$@"',
  ].join("\n");
}

/** Exec at every step preserves the agent PID, stdio, and signals; the agent and its descendants run in the scope. */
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
      scopedLaunchScript(scope),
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
