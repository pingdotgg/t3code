import {
  CodexCliError,
  type CodexCliOpenInput,
  type CodexCliSessionStatus,
  type CodexCliStatusInput,
  type CodexCliStatusResult,
  type CodexCliStopInput,
  type CodexCliStopResult,
  ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import type { CodexHomeLayout } from "../../provider/Drivers/CodexHomeLayout.ts";
import type { deriveProviderInstanceConfigMap } from "../../provider/ProviderInstanceRegistryHydration.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as VanatorStore from "../policy/VanatorStore.ts";
import {
  assertCodexCliPathsIsolated,
  CODEX_DELETE_GUARD_STATUS_MESSAGE,
  CODEX_DELETE_GUARD_SUBCOMMAND,
  CodexCliConfigError,
  codexShellCommandLine,
  pathsEqual,
  prepareCodexCliConfig,
} from "./codexCliConfig.ts";
import {
  type CodexCliRpc,
  type CodexCliRpcError,
  type ConnectCodexCliRpcOptions,
  connectCodexCliRpc,
} from "./codexCliRpc.ts";
import { resolveCodexCliRuntime } from "./codexCliRuntime.ts";
import { CODEX_WORKSPACE_ROOT_ENV } from "./codexDeleteGuardHook.ts";

export const CODEX_REMOTE_TOKEN_ENV = "VENATOR_CODEX_REMOTE_TOKEN";

const APP_SERVER_START_TIMEOUT = Duration.seconds(30);
const FORCE_KILL_AFTER = Duration.seconds(2);
/** A stop must not wait on a hung app server; the tree kill that follows ends the turns anyway. */
const INTERRUPT_TIMEOUT = Duration.seconds(1);
const PROCESS_QUERY_TIMEOUT = Duration.seconds(3);
const TASKKILL_TIMEOUT = Duration.seconds(5);

// Other CODEX_* variables can move state, managed config, sandbox mode, or auth endpoints outside the private home.
const PASSTHROUGH_CODEX_ENV = new Set([
  "CODEX_API_KEY",
  "CODEX_ACCESS_TOKEN",
  "CODEX_CA_CERTIFICATE",
]);

const withoutCodexOverrides = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    Object.entries(environment).filter(
      ([key]) => !/^CODEX_/i.test(key) || PASSTHROUGH_CODEX_ENV.has(key.toUpperCase()),
    ),
  );

/** What one provider instance needs to run Codex: its binary, environment and account home layout. */
export interface CodexCliRuntime {
  readonly executablePath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly homeLayout: CodexHomeLayout;
}

export interface CodexCliStopAllResult {
  readonly stoppedSessions: number;
  readonly failedSessions: number;
  readonly residualPids: ReadonlyArray<number>;
}

/** One OS process table row; `startedAt` (epoch ms) tells a recorded process from a reused PID. */
export interface CodexCliProcessInfo {
  readonly pid: number;
  readonly ppid: number;
  readonly startedAt: number;
}

/** OS process operations for Global Stop tree kill, survivor rescan, and owner-only token dirs. */
export interface CodexCliProcessControl {
  /** None when the process table cannot be read. */
  readonly listProcesses: () => Effect.Effect<Option.Option<ReadonlyArray<CodexCliProcessInfo>>>;
  readonly killProcessTree: (pid: number) => Effect.Effect<void>;
  readonly isProcessAlive: (pid: number) => Effect.Effect<boolean>;
  readonly restrictOwnerOnly: (targetPath: string) => Effect.Effect<void, CodexCliError>;
}

export interface CodexCliSessionsMakeOptions {
  readonly processControl?: CodexCliProcessControl;
  readonly connectRpc?: (
    url: string,
    token: string,
    options?: ConnectCodexCliRpcOptions,
  ) => Effect.Effect<CodexCliRpc, CodexCliRpcError, Scope.Scope>;
}

export class CodexCliSessions extends Context.Service<
  CodexCliSessions,
  {
    /**
     * Runs the native Codex TUI in a terminal of the thread, attached to a Codex app server this
     * server owns. Fails, leaving nothing running, unless paths are isolated, the delete guard
     * hook is trusted, and (on Windows) the sandbox is ready.
     */
    readonly open: (input: CodexCliOpenInput) => Effect.Effect<void, CodexCliError>;
    /** Interrupts turns, tree-kills the app server, closes the TUI terminal, and rescans survivors. */
    readonly stop: (input: CodexCliStopInput) => Effect.Effect<CodexCliStopResult>;
    /** Reports active Codex CLI sessions, optionally filtered by threadId and/or terminalId. */
    readonly status: (input?: CodexCliStatusInput) => Effect.Effect<CodexCliStatusResult>;
    /** Interrupts every running turn, kills each app server tree and terminal, and reports residuals. */
    readonly stopAll: Effect.Effect<CodexCliStopAllResult>;
  }
>()("t3/vanator/codexCli/CodexCliSessions") {}

interface Session {
  readonly key: string;
  readonly input: CodexCliOpenInput;
  readonly scope: Scope.Closeable;
  readonly ready: Deferred.Deferred<void, CodexCliError>;
  readonly stopRequested: Deferred.Deferred<void>;
  readonly stopped: Deferred.Deferred<CodexCliStopResult>;
  stopping: boolean;
  started: boolean;
  ownsTerminal: boolean;
  appServerPid: number | null;
  terminalPid: number | null;
  handle?: ChildProcessSpawner.ChildProcessHandle;
  rpc?: CodexCliRpc;
}

type StopReason = "stop" | "stop_all";

const HooksList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          eventName: Schema.String,
          command: Schema.optional(Schema.NullOr(Schema.String)),
          statusMessage: Schema.NullOr(Schema.String),
          enabled: Schema.Boolean,
          currentHash: Schema.String,
          trustStatus: Schema.String,
        }),
      ),
    }),
  ),
});
const SandboxReadiness = Schema.Struct({ status: Schema.String });
const LoadedThreads = Schema.Struct({ data: Schema.Array(Schema.String) });
const ThreadTurns = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, status: Schema.String })),
});
const Win32ProcessRow = Schema.Struct({
  ProcessId: Schema.Number,
  ParentProcessId: Schema.Number,
  StartedAt: Schema.Number,
});
const decodeWin32ProcessList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Win32ProcessRow, Schema.Array(Win32ProcessRow)])),
);
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.String));

const isCodexCliError = Schema.is(CodexCliError);
const isCodexCliConfigError = Schema.is(CodexCliConfigError);

const sessionKey = (threadId: string, terminalId: string) => `${threadId}\0${terminalId}`;

const failWith =
  (reason: CodexCliError["reason"], detail: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isCodexCliError(cause) ? cause : new CodexCliError({ reason, detail, cause }),
      ),
    );

/** Private VENATOR-owned CODEX_HOME directory for one provider instance under server stateDir. */
function cliHomeDirectory(path: Path.Path, stateDir: string, instanceId: string): string {
  const safeId = instanceId.replace(/[^A-Za-z0-9._-]/gu, "_");
  if (safeId.length === 0 || safeId === "." || safeId === "..") {
    throw new CodexCliError({
      reason: "unsafe_path",
      detail: "Invalid Codex provider instance identifier.",
    });
  }
  return path.join(stateDir, "codex-cli", "home", safeId);
}

/**
 * Descendants of `parents`, each with its recorded start time. A child older than its parent is skipped
 * because its parent link names an earlier process with the same PID, and a parent whose PID now belongs
 * to a different process is not walked.
 */
function collectDescendants(
  parents: ReadonlyArray<CodexCliProcessInfo>,
  rows: ReadonlyArray<CodexCliProcessInfo>,
  selfPid: number,
): ReadonlyArray<CodexCliProcessInfo> {
  const valid = rows.filter(
    (row) => Number.isInteger(row.pid) && row.pid > 0 && row.pid !== selfPid,
  );
  const byPid = new Map(valid.map((row) => [row.pid, row]));
  const childrenByParent = new Map<number, Array<CodexCliProcessInfo>>();
  for (const row of valid) {
    const list = childrenByParent.get(row.ppid);
    if (list === undefined) childrenByParent.set(row.ppid, [row]);
    else list.push(row);
  }
  const visited = new Set(parents.map((parent) => parent.pid));
  const queue = parents.filter((parent) => {
    const current = byPid.get(parent.pid);
    return current === undefined || current.startedAt === parent.startedAt;
  });
  const descendants: Array<CodexCliProcessInfo> = [];
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index]!;
    for (const child of childrenByParent.get(parent.pid) ?? []) {
      if (visited.has(child.pid) || child.startedAt < parent.startedAt) continue;
      visited.add(child.pid);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

const isSameProcess = (rows: ReadonlyArray<CodexCliProcessInfo>, recorded: CodexCliProcessInfo) =>
  rows.some((row) => row.pid === recorded.pid && row.startedAt === recorded.startedAt);

const makeDefaultProcessControl = (input: {
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly username: string | null;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly selfPid: number;
}): CodexCliProcessControl => {
  const runOutput = (
    command: string,
    args: ReadonlyArray<string>,
    timeout: Duration.Input,
    env?: Record<string, string>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* input.spawner.spawn(
          ChildProcess.make(command, args, env === undefined ? {} : { env, extendEnv: true }),
        );
        const [stdout] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.runDrain),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return stdout;
      }),
    ).pipe(
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrElse(() => "")),
      Effect.orElseSucceed(() => ""),
    );

  const runIgnore = (command: string, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* input.spawner.spawn(ChildProcess.make(command, args));
        yield* Effect.all([handle.all.pipe(Stream.runDrain), handle.exitCode], {
          concurrency: "unbounded",
        });
      }),
    ).pipe(Effect.timeoutOption(timeout), Effect.ignore);

  const runChecked = (command: string, args: ReadonlyArray<string>, timeout: Duration.Input) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* input.spawner.spawn(ChildProcess.make(command, args));
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText(), Stream.mkString),
            handle.stderr.pipe(Stream.decodeText(), Stream.mkString),
            handle.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { stdout, stderr, exitCode };
      }),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new CodexCliError({
            reason: "launch_failed",
            detail: `Could not execute ${command} to secure the Codex CLI token directory.`,
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new CodexCliError({
              reason: "launch_failed",
              detail: `Timed out running ${command} to secure the Codex CLI token directory.`,
            }),
          ),
      }),
    );

  const listProcesses: CodexCliProcessControl["listProcesses"] = () => {
    if (input.platform === "win32") {
      return runOutput(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{n='StartedAt';e={if ($_.CreationDate) { [DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }}} | ConvertTo-Json -Compress",
        ],
        PROCESS_QUERY_TIMEOUT,
      ).pipe(
        Effect.map((output) =>
          decodeWin32ProcessList(output.trim()).pipe(
            Option.map((decoded) =>
              (Array.isArray(decoded) ? decoded : [decoded]).map((row) => ({
                pid: row.ProcessId,
                ppid: row.ParentProcessId,
                startedAt: row.StartedAt,
              })),
            ),
          ),
        ),
      );
    }
    // The C locale keeps lstart in the fixed "Wed Dec 10 13:56:24 2026" form that Date.parse reads.
    return runOutput("ps", ["-A", "-o", "pid=,ppid=,lstart="], PROCESS_QUERY_TIMEOUT, {
      LC_ALL: "C",
    }).pipe(
      Effect.map((output) => {
        const rows: Array<CodexCliProcessInfo> = [];
        for (const line of output.split(/\r?\n/u)) {
          if (line.trim() === "") continue;
          const match = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/u.exec(line);
          const startedAt = match ? Date.parse(match[3]!) : Number.NaN;
          // One unreadable row could hide a recorded process, so the whole table counts as unreadable.
          if (!match || Number.isNaN(startedAt)) return Option.none();
          rows.push({ pid: Number(match[1]), ppid: Number(match[2]), startedAt });
        }
        return rows.length > 0 ? Option.some(rows) : Option.none();
      }),
    );
  };

  const killProcessTree: CodexCliProcessControl["killProcessTree"] = (pid) => {
    if (!Number.isInteger(pid) || pid <= 0 || pid === input.selfPid) return Effect.void;
    if (input.platform === "win32") {
      return runIgnore("taskkill", ["/PID", String(pid), "/T", "/F"], TASKKILL_TIMEOUT);
    }
    return Effect.sync(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    });
  };

  const isProcessAlive: CodexCliProcessControl["isProcessAlive"] = (pid) =>
    Effect.sync(() => {
      if (!Number.isInteger(pid) || pid <= 0) return false;
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (
          typeof error === "object" && error !== null && "code" in error && error.code === "EPERM"
        );
      }
    });

  const restrictOwnerOnly: CodexCliProcessControl["restrictOwnerOnly"] = Effect.fn(
    "CodexCliSessions.restrictOwnerOnly",
  )(function* (targetPath: string) {
    if (input.platform !== "win32") return;
    const username = input.username?.trim() || input.environment.USERNAME?.trim();
    if (!username) {
      return yield* new CodexCliError({
        reason: "launch_failed",
        detail:
          "Could not resolve the current Windows user to secure the Codex CLI token directory.",
      });
    }
    const domain = input.environment.USERDOMAIN?.trim();
    const principal = domain ? `${domain}\\${username}` : username;
    const result = yield* runChecked(
      "icacls",
      [
        targetPath,
        "/inheritance:r",
        "/grant:r",
        "*S-1-5-18:(OI)(CI)F",
        "*S-1-5-32-544:(OI)(CI)F",
        `${principal}:(OI)(CI)F`,
      ],
      PROCESS_QUERY_TIMEOUT,
    );
    if (result.exitCode !== 0) {
      return yield* new CodexCliError({
        reason: "launch_failed",
        detail: `Could not restrict Windows permissions on the Codex CLI token directory (icacls exit ${result.exitCode}).`,
      });
    }
  });

  return { listProcesses, killProcessTree, isProcessAlive, restrictOwnerOnly };
};

const interruptActiveTurns = Effect.fn("CodexCliSessions.interruptActiveTurns")(function* (
  rpc: CodexCliRpc,
) {
  const loaded = yield* rpc.request("thread/loaded/list", {}, LoadedThreads);
  yield* Effect.forEach(
    loaded.data,
    (threadId) =>
      rpc
        .request("thread/turns/list", { threadId, limit: 5, sortDirection: "desc" }, ThreadTurns)
        .pipe(
          Effect.flatMap((turns) =>
            Effect.forEach(
              turns.data.filter((turn) => turn.status === "inProgress"),
              (turn) =>
                rpc.request("turn/interrupt", { threadId, turnId: turn.id }, Schema.Unknown),
              { discard: true },
            ),
          ),
          Effect.ignore,
        ),
    { concurrency: "unbounded", discard: true },
  );
});

const statusOfSession = (session: Session): CodexCliSessionStatus => ({
  threadId: session.input.threadId,
  terminalId: session.input.terminalId,
  cwd: session.input.cwd,
  providerInstanceId: session.input.providerInstanceId,
  state: session.stopping ? "stopping" : session.started ? "running" : "starting",
  appServerPid: session.appServerPid,
  terminalPid: session.terminalPid,
});

export const make = Effect.fn("CodexCliSessions.make")(function* (
  resolveRuntime: (
    input: CodexCliOpenInput,
  ) => Effect.Effect<CodexCliRuntime, CodexCliError, Scope.Scope>,
  options?: CodexCliSessionsMakeOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const username = yield* HostProcess.Username;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const net = yield* NetService.NetService;
  const random = yield* SecureRandom.SecureRandom;
  const terminals = yield* TerminalManager.TerminalManager;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const store = yield* VanatorStore.VanatorStore;
  const { secretsDir, stateDir } = yield* ServerConfig.ServerConfig;
  const invocation = yield* resolveSelfInvocation();
  const layerScope = yield* Effect.scope;
  const configLock = yield* Semaphore.make(1);
  const sessions = new Map<string, Session>();
  const processControl =
    options?.processControl ??
    makeDefaultProcessControl({
      platform,
      environment: hostEnvironment,
      username,
      spawner,
      selfPid: process.pid,
    });
  const connectRpc = options?.connectRpc ?? connectCodexCliRpc;

  const hookCommand = codexShellCommandLine(
    platform,
    invocation.command,
    selfInvocationArgs(invocation, [CODEX_DELETE_GUARD_SUBCOMMAND]),
  );

  /** Resolves symlinks/junctions even when the leaf directory has not been created yet. */
  const resolveCanonicalPath = Effect.fn("CodexCliSessions.resolveCanonicalPath")(function* (
    rawPath: string,
  ) {
    let cursor = path.resolve(rawPath);
    const tail: Array<string> = [];
    while (true) {
      const resolved = yield* fs.realPath(cursor).pipe(Effect.option);
      if (Option.isSome(resolved)) {
        return tail.length === 0 ? resolved.value : path.join(resolved.value, ...tail.reverse());
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(rawPath);
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  });

  /** Finds hook code roots (nearest git/workspace root of entrypoint + runtime binary dir). */
  const resolveHookCodeRoots = Effect.fn("CodexCliSessions.resolveHookCodeRoots")(function* () {
    const roots: Array<string> = [];
    if (invocation.command.trim().length > 0) {
      roots.push(path.dirname(path.resolve(invocation.command)));
    }
    if (invocation.entrypoint !== undefined && invocation.entrypoint.trim().length > 0) {
      const entryDir = path.dirname(path.resolve(invocation.entrypoint));
      let cursor = entryDir;
      let repoRoot: string | undefined;
      while (true) {
        const [hasGit, hasWorkspace] = yield* Effect.all([
          fs.exists(path.join(cursor, ".git")).pipe(Effect.orElseSucceed(() => false)),
          fs
            .exists(path.join(cursor, "pnpm-workspace.yaml"))
            .pipe(Effect.orElseSucceed(() => false)),
        ]);
        if (hasGit || hasWorkspace) {
          repoRoot = cursor;
          break;
        }
        const parent = path.dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      roots.push(repoRoot ?? entryDir);
    }
    return yield* Effect.forEach(roots, resolveCanonicalPath);
  });

  /** Validates cwd and worktreePath against the thread's project/worktree before trusting anything. */
  const validateThreadWorkspace = Effect.fn("CodexCliSessions.validateThreadWorkspace")(function* (
    input: CodexCliOpenInput,
    canonicalCwd: string,
  ) {
    const shell = yield* threads.getThreadShell(input.threadId).pipe(
      Effect.mapError(
        (cause) =>
          new CodexCliError({
            reason: "unsafe_path",
            detail: "Could not verify the thread workspace.",
            cause,
          }),
      ),
    );
    if (shell === null) {
      return yield* new CodexCliError({
        reason: "unsafe_path",
        detail: "Refusing to start Codex CLI for an unknown thread.",
      });
    }
    const project = Option.getOrUndefined(
      yield* projects.getById(shell.projectId).pipe(
        Effect.mapError(
          (cause) =>
            new CodexCliError({
              reason: "unsafe_path",
              detail: "Could not verify the project workspace.",
              cause,
            }),
        ),
      ),
    );
    if (project === undefined || project.deletedAt !== null) {
      return yield* new CodexCliError({
        reason: "unsafe_path",
        detail: "Refusing to start Codex CLI because the thread's project is unavailable.",
      });
    }
    const projectRoot = yield* resolveCanonicalPath(project.workspaceRoot);
    const threadWorktree =
      shell.worktreePath !== null ? yield* resolveCanonicalPath(shell.worktreePath) : null;

    if (input.worktreePath !== undefined && input.worktreePath !== null) {
      if (threadWorktree === null) {
        return yield* new CodexCliError({
          reason: "unsafe_path",
          detail: "Refusing to start Codex CLI because this thread has no worktree.",
        });
      }
      const requestedWorktree = yield* resolveCanonicalPath(input.worktreePath);
      if (!pathsEqual(requestedWorktree, threadWorktree, platform)) {
        return yield* new CodexCliError({
          reason: "unsafe_path",
          detail:
            "Refusing to start Codex CLI because worktreePath does not match the thread's worktree.",
        });
      }
      if (!pathsEqual(canonicalCwd, threadWorktree, platform)) {
        return yield* new CodexCliError({
          reason: "unsafe_path",
          detail: "Refusing to start Codex CLI because cwd does not match the thread's worktree.",
        });
      }
      return;
    }

    const allowed =
      pathsEqual(canonicalCwd, projectRoot, platform) ||
      (threadWorktree !== null && pathsEqual(canonicalCwd, threadWorktree, platform));
    if (!allowed) {
      return yield* new CodexCliError({
        reason: "unsafe_path",
        detail:
          "Refusing to start Codex CLI because cwd does not match the thread's workspace or worktree.",
      });
    }
  });

  const audit = (
    session: Session,
    mode: "start" | StopReason,
    extraArgs?: Record<string, unknown>,
  ) =>
    store
      .appendAction({
        threadId: ThreadId.make(session.input.threadId),
        providerInstanceId: session.input.providerInstanceId,
        tool: "codex_cli",
        mode,
        riskClass: mode === "start" ? "launch" : "act",
        args: { cwd: session.input.cwd, ...extraArgs },
        targetProcess: "codex",
        decision: "allow",
        approver: "user",
        outcome: "allowed",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not audit a Codex CLI session", { error: error.message }),
        ),
      );

  const auditObservedApproval = (session: Session, method: string) =>
    store
      .appendAction({
        threadId: ThreadId.make(session.input.threadId),
        providerInstanceId: session.input.providerInstanceId,
        tool: "codex_cli_approval",
        mode: "observe",
        riskClass: "act",
        args: { method },
        targetProcess: "codex",
        decision: "ask",
        approver: "none",
        outcome: "allowed",
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not audit an observed Codex CLI approval", {
            error: error.message,
          }),
        ),
      );

  const stopSessionInternal = (
    session: Session,
    reason: StopReason,
  ): Effect.Effect<CodexCliStopResult> =>
    Effect.suspend(() => {
      if (session.stopping) return Deferred.await(session.stopped);
      session.stopping = true;
      return Effect.gen(function* () {
        yield* Deferred.succeed(session.stopRequested, undefined);
        // Step 1: interrupt any in-flight Codex turns first.
        if (session.rpc !== undefined) {
          yield* interruptActiveTurns(session.rpc).pipe(
            Effect.timeoutOption(INTERRUPT_TIMEOUT),
            Effect.ignore,
            // The caller is uninterruptible, which would otherwise disarm the timeout.
            Effect.interruptible,
          );
        }

        // Node holds a running child's process handle, so a running app server's PID cannot be reused yet.
        const appServerRunning =
          session.handle !== undefined &&
          (yield* session.handle.isRunning.pipe(Effect.orElseSucceed(() => false)));
        // Snapshot the tracked roots and their descendants, with start times, before tree-killing.
        const rootPids = [
          appServerRunning ? session.appServerPid : null,
          session.terminalPid,
        ].filter((pid): pid is number => typeof pid === "number" && pid > 0);
        const snapshot = yield* processControl.listProcesses();
        const recorded = Option.match(snapshot, {
          onNone: () => [],
          onSome: (rows) => {
            const roots = rows.filter(
              (row) => rootPids.includes(row.pid) && row.pid !== process.pid,
            );
            return [...roots, ...collectDescendants(roots, rows, process.pid)];
          },
        });

        // Step 2: tree-kill the app server and close the TUI terminal via T3's terminal kill path.
        if (appServerRunning && session.appServerPid !== null) {
          yield* processControl.killProcessTree(session.appServerPid).pipe(Effect.ignore);
        }
        if (session.handle !== undefined) {
          yield* session.handle.kill({ forceKillAfter: FORCE_KILL_AFTER }).pipe(Effect.ignore);
        }
        if (session.ownsTerminal) {
          yield* terminals
            .close({ threadId: session.input.threadId, terminalId: session.input.terminalId })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not close the Codex CLI terminal", {
                  error: error.message,
                }),
              ),
            );
        }

        // Step 3: force-kill recorded processes the table still shows with the same start time, plus children
        // they (even dead ones) spawned since; a reused PID is never killed and anything unverifiable is
        // reported, not killed.
        const rescan = yield* processControl.listProcesses();
        const residualPids: Array<number> = [];
        if (Option.isSome(snapshot) && Option.isSome(rescan)) {
          const survivors = [
            ...recorded.filter((entry) => isSameProcess(rescan.value, entry)),
            ...collectDescendants(recorded, rescan.value, process.pid),
          ];
          for (const survivor of survivors) {
            yield* processControl.killProcessTree(survivor.pid).pipe(Effect.ignore);
          }
          const after = yield* processControl.listProcesses();
          for (const survivor of survivors) {
            if (Option.isNone(after) || isSameProcess(after.value, survivor)) {
              residualPids.push(survivor.pid);
            }
          }
        } else {
          const candidates = Option.isSome(snapshot)
            ? recorded.map((entry) => entry.pid)
            : rootPids;
          for (const pid of candidates) {
            if (yield* processControl.isProcessAlive(pid)) residualPids.push(pid);
          }
        }
        residualPids.sort((a, b) => a - b);

        if (residualPids.length > 0) {
          yield* Effect.logWarning("Codex CLI stop left surviving processes", {
            threadId: session.input.threadId,
            terminalId: session.input.terminalId,
            residualPids,
          });
        }

        yield* Scope.close(session.scope, Exit.void);
        sessions.delete(session.key);
        if (session.started) {
          yield* audit(session, reason, residualPids.length > 0 ? { residualPids } : undefined);
        }
        return { stopped: true, residualPids } satisfies CodexCliStopResult;
      }).pipe(
        // Waiters get the real result; a failed stop drops the session and reports its roots as remaining.
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (Exit.isSuccess(exit)) return Deferred.succeed(session.stopped, exit.value);
            if (sessions.get(session.key) === session) sessions.delete(session.key);
            const releaseScope = Scope.close(session.scope, Exit.void).pipe(Effect.ignoreCause);
            const residualPids = [session.appServerPid, session.terminalPid].filter(
              (pid): pid is number => typeof pid === "number" && pid > 0,
            );
            return releaseScope.pipe(
              Effect.andThen(Deferred.succeed(session.stopped, { stopped: false, residualPids })),
            );
          }),
        ),
      );
    }).pipe(Effect.uninterruptible);

  /** Ends a session from a watcher that lives inside the scope the stop closes. */
  const stopInBackground = (session: Session) =>
    stopSessionInternal(session, "stop").pipe(Effect.forkIn(layerScope), Effect.asVoid);

  const stop: CodexCliSessions["Service"]["stop"] = Effect.fn("CodexCliSessions.stop")(
    function* (input) {
      const session = sessions.get(sessionKey(input.threadId, input.terminalId));
      if (session === undefined) return { stopped: false, residualPids: [] };
      return yield* stopSessionInternal(session, "stop");
    },
  );

  const status: CodexCliSessions["Service"]["status"] = (input) =>
    Effect.sync(() => ({
      sessions: [...sessions.values()]
        .filter(
          (session) =>
            (input?.threadId === undefined || session.input.threadId === input.threadId) &&
            (input?.terminalId === undefined || session.input.terminalId === input.terminalId),
        )
        .map(statusOfSession),
    })).pipe(Effect.withSpan("CodexCliSessions.status"));

  const stopAll: CodexCliSessions["Service"]["stopAll"] = Effect.suspend(() =>
    Effect.forEach(
      [...sessions.values()],
      (session) =>
        stopSessionInternal(session, "stop_all").pipe(
          Effect.map((result) => ({ ...result, failed: false })),
          // Per-session defect isolation: one broken stop must not abort sibling stops or Global Stop.
          Effect.catchCause((cause) =>
            Effect.gen(function* () {
              const fallbackPids = [session.appServerPid, session.terminalPid].filter(
                (pid): pid is number => typeof pid === "number" && pid > 0,
              );
              sessions.delete(session.key);
              yield* Effect.logWarning("Codex CLI session stop failed unexpectedly", {
                threadId: session.input.threadId,
                terminalId: session.input.terminalId,
                residualPids: fallbackPids,
                cause: Cause.pretty(cause),
              });
              return { stopped: false, residualPids: fallbackPids, failed: true };
            }),
          ),
        ),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((results) => {
        const residualSet = new Set<number>();
        let stoppedSessions = 0;
        let failedSessions = 0;
        for (const result of results) {
          if (result.failed) failedSessions += 1;
          else if (result.stopped) stoppedSessions += 1;
          for (const pid of result.residualPids) residualSet.add(pid);
        }
        return {
          stoppedSessions,
          failedSessions,
          residualPids: [...residualSet].sort((a, b) => a - b),
        } satisfies CodexCliStopAllResult;
      }),
    ),
  ).pipe(Effect.uninterruptible, Effect.withSpan("CodexCliSessions.stopAll"));

  yield* Effect.addFinalizer(() => stopAll.pipe(Effect.asVoid));

  /**
   * Prepares VENATOR's private CLI CODEX_HOME; never reads, links, copies, or modifies anything in
   * the account home (including config.toml and auth.json). The CLI home owns its own login.
   */
  const prepareCliHome = Effect.fn("CodexCliSessions.prepareCliHome")(function* (
    cliHomePath: string,
    workspaceRoot: string,
  ) {
    const configPath = path.join(cliHomePath, "config.toml");
    yield* Effect.gen(function* () {
      yield* fs.makeDirectory(cliHomePath, { recursive: true, mode: 0o700 });
      const current = yield* fs.readFileString(configPath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      );
      const next = yield* Effect.try({
        try: () => prepareCodexCliConfig(current, { hookCommand, workspaceRoot, platform }),
        catch: (cause) =>
          new CodexCliError({
            reason: "config_failed",
            detail:
              cause instanceof Error ? cause.message : "Could not prepare Codex CLI config.toml.",
            cause,
          }),
      });
      if (next !== current) {
        yield* writeFileStringAtomically({ filePath: configPath, contents: next });
      }
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      failWith("config_failed", "Could not prepare the private Codex CLI home."),
      configLock.withPermits(1),
    );
  });

  const createToken = Effect.fn("CodexCliSessions.createToken")(function* (scope: Scope.Scope) {
    const token = Buffer.from(yield* random.randomBytes(32)).toString("hex");
    const name = Buffer.from(yield* random.randomBytes(8)).toString("hex");
    const directory = path.join(secretsDir, "codex-cli");
    const file = path.join(directory, `${name}.token`);
    yield* Effect.acquireRelease(
      fs
        .makeDirectory(directory, { recursive: true, mode: 0o700 })
        .pipe(
          Effect.andThen(fs.chmod(directory, 0o700).pipe(Effect.ignore)),
          Effect.andThen(processControl.restrictOwnerOnly(directory)),
          Effect.andThen(fs.writeFileString(file, token, { flag: "wx", mode: 0o600 })),
          Effect.andThen(fs.chmod(file, 0o600).pipe(Effect.ignore)),
        ),
      () => fs.remove(file, { force: true }).pipe(Effect.ignore),
    ).pipe(Scope.provide(scope));
    return { token, file };
  });

  const trustDeleteGuard = Effect.fn("CodexCliSessions.trustDeleteGuard")(function* (
    rpc: CodexCliRpc,
    workspaceRoot: string,
  ) {
    const guardHooks = rpc
      .request("hooks/list", { cwds: [workspaceRoot] }, HooksList)
      .pipe(
        Effect.map((result) =>
          result.data
            .flatMap((entry) => entry.hooks)
            .filter(
              (hook) =>
                hook.eventName === "preToolUse" &&
                hook.command === hookCommand &&
                hook.statusMessage === CODEX_DELETE_GUARD_STATUS_MESSAGE,
            ),
        ),
      );
    const untrusted = (yield* guardHooks).filter((hook) => hook.trustStatus !== "trusted");
    if (untrusted.length > 0) {
      yield* rpc.request(
        "config/batchWrite",
        {
          edits: untrusted.map((hook) => ({
            keyPath: `hooks.state.${encodeJsonString(hook.key)}.trusted_hash`,
            value: hook.currentHash,
            mergeStrategy: "upsert",
          })),
          reloadUserConfig: true,
        },
        Schema.Unknown,
      );
    }
    const checked = yield* guardHooks;
    if (
      checked.length === 0 ||
      checked.some((hook) => !hook.enabled || hook.trustStatus !== "trusted")
    ) {
      return yield* new CodexCliError({
        reason: "delete_guard_untrusted",
        detail:
          "Codex did not accept VENATOR's delete guard hook, so the Codex CLI was not started.",
      });
    }
  });

  // Each attempt gets its own child scope so a failed attempt closes its socket now,
  // not when the session ends.
  const connectAttempt = Effect.fn("CodexCliSessions.connectAttempt")(function* (
    url: string,
    token: string,
    rpcOptions?: ConnectCodexCliRpcOptions,
  ) {
    const attemptScope = yield* Scope.fork(yield* Effect.scope);
    return yield* connectRpc(url, token, rpcOptions).pipe(
      Scope.provide(attemptScope),
      Effect.onError((cause) => Scope.close(attemptScope, Exit.failCause(cause))),
    );
  });

  /** Connects once the app server listens, and gives up as soon as it exits. */
  const connect = (
    url: string,
    token: string,
    handle: ChildProcessSpawner.ChildProcessHandle,
    rpcOptions?: ConnectCodexCliRpcOptions,
  ) =>
    connectAttempt(url, token, rpcOptions).pipe(
      Effect.retry(Schedule.spaced("200 millis")),
      Effect.raceFirst(
        handle.exitCode.pipe(
          Effect.andThen(
            Effect.fail(
              new CodexCliError({
                reason: "launch_failed",
                detail: "The Codex app server exited while starting.",
              }),
            ),
          ),
        ),
      ),
      Effect.timeoutOrElse({
        duration: APP_SERVER_START_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new CodexCliError({
              reason: "launch_failed",
              detail: "The Codex app server did not start in time.",
            }),
          ),
      }),
    );

  const launch = Effect.fn("CodexCliSessions.launch")(function* (session: Session) {
    const { input, scope } = session;
    const launchFailed = failWith("launch_failed", "Could not start the Codex app server.");
    const workspaceRoot = yield* fs
      .realPath(input.cwd)
      .pipe(failWith("launch_failed", "The project folder could not be opened."));

    // Verify cwd and worktreePath match the thread's known project/worktree before trusting anything.
    yield* validateThreadWorkspace(input, workspaceRoot);

    const runtime = yield* resolveRuntime(input).pipe(Scope.provide(scope));
    const cliHomePath = yield* Effect.try({
      try: () => cliHomeDirectory(path, stateDir, input.providerInstanceId),
      catch: (cause) =>
        isCodexCliError(cause)
          ? cause
          : new CodexCliError({
              reason: "unsafe_path",
              detail: "Could not resolve private Codex CLI home directory.",
              cause,
            }),
    });

    // Refuse before creating or writing any files if workspace overlaps private/account homes,
    // token/secrets directories, or VENATOR's own hook code roots.
    const tokenDir = path.join(secretsDir, "codex-cli");
    const canonicalCodexHomes = yield* Effect.forEach(
      [
        cliHomePath,
        runtime.homeLayout.sharedHomePath,
        ...(runtime.homeLayout.effectiveHomePath === undefined
          ? []
          : [runtime.homeLayout.effectiveHomePath]),
      ],
      resolveCanonicalPath,
    );
    const canonicalTokenDir = yield* resolveCanonicalPath(tokenDir);
    const canonicalSecretsDir = yield* resolveCanonicalPath(secretsDir);
    const canonicalHookCodeRoots = yield* resolveHookCodeRoots();
    yield* Effect.try({
      try: () =>
        assertCodexCliPathsIsolated({
          workspaceRoot,
          codexHomes: canonicalCodexHomes,
          tokenDir: canonicalTokenDir,
          secretsDir: canonicalSecretsDir,
          hookCodeRoots: canonicalHookCodeRoots,
          platform,
        }),
      catch: (cause) =>
        new CodexCliError({
          reason:
            isCodexCliConfigError(cause) && cause.reason === "unsafe_path"
              ? "unsafe_path"
              : "config_failed",
          detail:
            cause instanceof Error
              ? cause.message
              : "Workspace overlaps a protected Codex CLI directory.",
          cause,
        }),
    });

    yield* prepareCliHome(cliHomePath, workspaceRoot);

    const { token, file } = yield* createToken(scope).pipe(launchFailed);
    const port = yield* net.reserveLoopbackPort("127.0.0.1").pipe(launchFailed);
    const url = `ws://127.0.0.1:${port}`;
    const environment = {
      ...withoutCodexOverrides(runtime.environment),
      CODEX_HOME: cliHomePath,
      [CODEX_WORKSPACE_ROOT_ENV]: workspaceRoot,
    };
    // Provider launchArgs are ignored so settings cannot override sandbox, approval, or hook rules.
    const command = yield* resolveSpawnCommand(
      runtime.executablePath,
      [
        "app-server",
        "-c",
        "features.hooks=true",
        "--listen",
        url,
        "--ws-auth",
        "capability-token",
        "--ws-token-file",
        file,
      ],
      { env: environment },
    ).pipe(launchFailed);
    // The app server exits when its stdin closes, so the pipe stays open and unused.
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(command.command, command.args, {
          cwd: workspaceRoot,
          env: environment,
          extendEnv: false,
          shell: command.shell,
          forceKillAfter: FORCE_KILL_AFTER,
        }),
      )
      .pipe(
        Effect.tap((spawned) =>
          Effect.sync(() => {
            session.handle = spawned;
            session.appServerPid = spawned.pid;
          }),
        ),
        Effect.uninterruptible,
        Scope.provide(scope),
        launchFailed,
      );
    yield* handle.all.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));

    const rpc = yield* connect(url, token, handle, {
      onServerMessage: (message) =>
        message.method.endsWith("/requestApproval")
          ? auditObservedApproval(session, message.method)
          : Effect.void,
    }).pipe(Scope.provide(scope), launchFailed);
    session.rpc = rpc;
    yield* Effect.gen(function* () {
      yield* rpc.request(
        "initialize",
        {
          clientInfo: { name: "venator_codex_cli", title: "VENATOR", version: "1.0.0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        Schema.Unknown,
      );
      yield* rpc.notify("initialized");
      // Codex 0.175.0 holds the capability token in memory after startup; delete the file right away.
      yield* fs.remove(file, { force: true }).pipe(Effect.ignore);
      yield* trustDeleteGuard(rpc, workspaceRoot);
      if (platform === "win32") {
        const readiness = yield* rpc.request(
          "windowsSandbox/readiness",
          undefined,
          SandboxReadiness,
        );
        // Without a ready sandbox Codex runs approved commands with no sandbox at all.
        if (readiness.status !== "ready") {
          return yield* new CodexCliError({
            reason: "sandbox_not_ready",
            detail: `The Codex Windows sandbox is not ready (${readiness.status}), so the Codex CLI was not started.`,
          });
        }
      }
    }).pipe(launchFailed);

    const terminalFailed = failWith("terminal_failed", "Could not open the Codex CLI terminal.");
    const target = { threadId: input.threadId, terminalId: input.terminalId };
    // Forward slashes avoid backslash escaping issues in the native Codex TUI on Windows.
    const tuiCodexHome = platform === "win32" ? cliHomePath.replaceAll("\\", "/") : cliHomePath;
    session.ownsTerminal = true;
    const opened = yield* terminals
      .open(
        {
          ...target,
          cwd: workspaceRoot,
          ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
          env: {
            [CODEX_REMOTE_TOKEN_ENV]: token,
            CODEX_HOME: tuiCodexHome,
            // The command below is quoted for PowerShell.
            ...(platform === "win32" ? { T3CODE_TERMINAL_SHELL: "powershell.exe" } : {}),
          },
        },
        { closeOnInterrupt: true },
      )
      .pipe(terminalFailed);
    session.terminalPid = opened.pid;
    const shell = yield* terminals.getShell(target).pipe(terminalFailed);
    if (platform === "win32" && !/(powershell|pwsh)(\.exe)?$/i.test(shell)) {
      return yield* new CodexCliError({
        reason: "terminal_failed",
        detail: "The Codex CLI needs PowerShell, which could not be started.",
      });
    }

    const unsubscribe = yield* terminals.subscribe((event) =>
      event.threadId === input.threadId &&
      event.terminalId === input.terminalId &&
      (event.type === "closed" || event.type === "exited" || event.type === "restarted")
        ? stopInBackground(session)
        : Effect.void,
    );
    yield* Scope.addFinalizer(scope, Effect.sync(unsubscribe));
    // On app-server exit, tear down the TUI too so the next session relaunches cleanly with a fresh token.
    yield* handle.exitCode.pipe(
      Effect.ignore,
      Effect.andThen(stopInBackground(session)),
      Effect.forkIn(scope),
    );

    yield* terminals
      .write({
        ...target,
        ...(opened.pid === null ? {} : { expectedPid: opened.pid }),
        data: `${codexShellCommandLine(platform, runtime.executablePath, [
          "--remote",
          url,
          "--remote-auth-token-env",
          CODEX_REMOTE_TOKEN_ENV,
          "-C",
          workspaceRoot,
        ])}\r`,
      })
      .pipe(terminalFailed);
    session.started = true;
    yield* audit(session, "start");
  });

  const open: CodexCliSessions["Service"]["open"] = Effect.fn("CodexCliSessions.open")(
    function* (input) {
      const key = sessionKey(input.threadId, input.terminalId);
      const existing = sessions.get(key);
      if (existing !== undefined) {
        return yield* Deferred.await(existing.ready);
      }
      // Registered before the first yield, so concurrent opens and stops see the in-flight session.
      const session: Session = {
        key,
        input,
        scope: Scope.makeUnsafe(),
        ready: Deferred.makeUnsafe<void, CodexCliError>(),
        stopRequested: Deferred.makeUnsafe<void>(),
        stopped: Deferred.makeUnsafe<CodexCliStopResult>(),
        stopping: false,
        started: false,
        ownsTerminal: false,
        appServerPid: null,
        terminalPid: null,
      };
      sessions.set(key, session);
      const stoppedWhileStarting = Deferred.await(session.stopRequested).pipe(
        Effect.andThen(
          Effect.fail(
            new CodexCliError({
              reason: "stopped",
              detail: "The Codex CLI was stopped while it was starting.",
            }),
          ),
        ),
      );
      yield* Effect.raceFirst(launch(session), stoppedWhileStarting).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) {
            return Deferred.succeed(session.ready, undefined).pipe(Effect.asVoid);
          }
          const failure = Cause.findErrorOption(exit.cause);
          const error = Option.isSome(failure)
            ? failure.value
            : new CodexCliError({
                reason: Cause.hasInterruptsOnly(exit.cause) ? "stopped" : "launch_failed",
                detail: Cause.hasInterruptsOnly(exit.cause)
                  ? "The Codex CLI was stopped while it was starting."
                  : "Could not start the Codex CLI session.",
              });
          return stopSessionInternal(session, "stop").pipe(
            Effect.ignore,
            Effect.andThen(Deferred.fail(session.ready, error)),
            Effect.asVoid,
          );
        }),
      );
    },
  );

  return CodexCliSessions.of({ open, stop, status, stopAll });
});

export const layer = (deriveConfigMap: typeof deriveProviderInstanceConfigMap) =>
  Layer.effect(
    CodexCliSessions,
    Effect.gen(function* () {
      const context =
        yield* Effect.context<
          Exclude<Effect.Services<ReturnType<typeof resolveCodexCliRuntime>>, Scope.Scope>
        >();
      return yield* make((input) =>
        resolveCodexCliRuntime(deriveConfigMap, input.providerInstanceId).pipe(
          Effect.provide(context),
        ),
      );
    }),
  );
