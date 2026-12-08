import { RuntimeMissingError, ThreadId, type ProjectRuntimeConfig } from "@t3tools/contracts";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { projectRuntimeRoutes, toRuntimePath } from "@t3tools/shared/projectRuntimes";
import { terminalOutputPlainText } from "@t3tools/shared/terminalOutput";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProcessRunner } from "../../processRunner.ts";
import { ProjectRuntimeResolver } from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import {
  buildRuntimeExec,
  HOST_RUNTIME_KEY,
  isRuntimeFailureExit,
  makeRuntimeMarkerParser,
  RUNTIME_ENV_READY_MARKER,
  runtimeEnvironment,
  runtimeFailureReason,
  runtimeKey as keyOfRuntime,
  stopInsideRuntime,
  type RuntimeProcessMarker,
} from "../runtimeExec.ts";

export const RUNTIME_SHELL_PREFIX = "__T3_RUNTIME_SHELL__=";
const HEAD_GIVE_UP_CHARS = 8 * 1024;
const SHELL_WAIT = "15 seconds";
const ENV_READY_WAIT_SECONDS = 30;
const FALLBACK_SHELL = "/bin/sh";
const DEFAULT_TERM = "xterm-256color";
const PATH_ENV_NAMES = ["T3CODE_PROJECT_ROOT", "T3CODE_WORKTREE_PATH"] as const;

const INNER_LOGIN_SHELL_SCRIPT = [
  't3_shell=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f7)',
  '[ -x "$t3_shell" ] || t3_shell=$SHELL',
  '[ -x "$t3_shell" ] || t3_shell=/bin/sh',
  `echo "${RUNTIME_SHELL_PREFIX}$t3_shell" >&2`,
  'case "${t3_shell##*/}" in',
  '  zsh) exec "$t3_shell" -l -o nopromptsp ;;',
  '  *) exec "$t3_shell" -l ;;',
  "esac",
].join("\n");

export class RuntimeTerminalError extends Schema.TaggedError<RuntimeTerminalError>()(
  "RuntimeTerminalError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface RuntimeTerminalHandle {
  readonly shell: Effect.Effect<string>;
  readonly failureMessage: (exitCode: number | null) => string | null;
}

export interface RuntimeTerminalSpawn {
  readonly process: PtyAdapter.PtyProcess;
  readonly runtimeKey: string;
  readonly shell: string;
  readonly shellLabel: string;
  readonly handle: RuntimeTerminalHandle;
}

export interface RuntimeTerminalLaunchInput {
  readonly threadId: string;
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly cols: number;
  readonly rows: number;
  /** Only what T3 owns. It becomes the shell's environment inside the runtime. */
  readonly env: NodeJS.ProcessEnv;
  /** For the exec client that runs on the host. Never sent into the runtime. */
  readonly hostEnv: NodeJS.ProcessEnv;
  readonly spawn: PtyAdapter.PtyAdapter["Service"]["spawn"];
}

export class RuntimeTerminal extends Context.Service<
  RuntimeTerminal,
  {
    /** None means a host terminal. */
    readonly launch: (
      input: RuntimeTerminalLaunchInput,
    ) => Effect.Effect<Option.Option<RuntimeTerminalSpawn>, RuntimeTerminalError>;
    /** Where `launch` would run this terminal, without starting anything. */
    readonly runtimeKey: (input: {
      readonly threadId: string;
      readonly cwd: string;
    }) => Effect.Effect<string, RuntimeTerminalError>;
  }
>()("t3/projectRuntimes/terminal/RuntimeTerminal") {}

/**
 * Hides the stop-marker and shell-start lines the runtime wrapper prints before the login shell
 * starts. Scanning stops at the shell-start line, so later output cannot spoof either value.
 * Everything from the env-ready line to the shell-start line is dropped, so the environment the
 * server writes in between can't reach output even if something on the way echoes it.
 */
export function makeRuntimeTerminalFilter() {
  const markerParser = makeRuntimeMarkerParser();
  let buffer = "";
  let received = 0;
  let done = false;
  let marker: RuntimeProcessMarker | null = null;
  let shell: string | null = null;
  let reason: string | null = null;
  let envReady = false;

  const rememberReason = (text: string) => {
    reason = runtimeFailureReason(terminalOutputPlainText(text)) ?? reason;
  };

  const push = (chunk: string): string => {
    if (done) return chunk;
    buffer += chunk;
    received += chunk.length;
    let out = "";
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      const line = buffer.slice(0, newline + 1);
      buffer = buffer.slice(newline + 1);
      if (marker === null) {
        const parsed = markerParser.push(line);
        if (parsed.marker !== undefined) {
          marker = parsed.marker;
          continue;
        }
      }
      const text = line.replace(/\r?\n$/, "");
      if (text.startsWith(RUNTIME_SHELL_PREFIX)) {
        shell = text.slice(RUNTIME_SHELL_PREFIX.length);
        done = true;
        const rest = buffer;
        buffer = "";
        return out + rest;
      }
      if (text === RUNTIME_ENV_READY_MARKER) envReady = true;
      if (envReady) continue;
      rememberReason(text);
      out += line;
    }
    // Giving up would pass the rest of an echoed environment through, so the scan waits for the
    // shell; a partial line that long can't be the shell-start line.
    if (envReady) {
      if (buffer.length > HEAD_GIVE_UP_CHARS) buffer = "";
    } else if (received >= HEAD_GIVE_UP_CHARS) {
      done = true;
      rememberReason(buffer);
      out += buffer;
      buffer = "";
    }
    return out;
  };

  const flush = (): string => {
    const rest = envReady ? "" : buffer;
    buffer = "";
    rememberReason(rest);
    return rest;
  };

  return {
    push,
    flush,
    envReady: () => envReady,
    /** True once the shell has started or the scan gave up on it. */
    finished: () => done,
    marker: () => marker,
    shell: () => shell,
    reason: () => reason,
  };
}

export function wrapRuntimeTerminalProcess(input: {
  readonly host: PtyAdapter.PtyProcess;
  readonly runtime: Pick<ProjectRuntimeConfig, "displayName" | "exec">;
  /**
   * Written once the wrapper reports echo is off. Input waits for the shell, so it can't mix in
   * and isn't read while the terminal is raw.
   */
  readonly envPreamble?: string;
  readonly stopInside: (marker: RuntimeProcessMarker) => void;
  readonly onRuntimeFailure: (reason: string) => void;
}): {
  readonly process: PtyAdapter.PtyProcess;
  readonly handle: RuntimeTerminalHandle;
  /** Closes the terminal unsent if the wrapper isn't ready in time. */
  readonly envHandshake: Effect.Effect<void>;
} {
  const { host } = input;
  const filter = makeRuntimeTerminalFilter();
  const shellSeen = Deferred.makeUnsafe<string>();
  const envSettled = Deferred.makeUnsafe<void>();
  const dataListeners = new Set<(data: string) => void>();
  let hostDataUnsubscribe: (() => void) | null = null;
  let exited = false;
  let stopStarted = false;
  let envState: "waiting" | "sent" | "open" | "abandoned" =
    input.envPreamble === undefined ? "open" : "waiting";
  let heldInput: Array<string | Buffer> = [];
  let envFailure: string | null = null;

  const deliver = (data: string) => {
    if (data === "") return;
    for (const listener of dataListeners) listener(data);
  };
  const noteShell = () => {
    const shell = filter.shell();
    if (shell !== null) Deferred.doneUnsafe(shellSeen, Exit.succeed(shell));
  };
  const advanceEnv = () => {
    if (envState === "waiting" && filter.envReady()) {
      envState = "sent";
      host.write(input.envPreamble ?? "");
      Deferred.doneUnsafe(envSettled, Exit.void);
    }
    if (envState === "sent" && filter.finished()) {
      envState = "open";
      for (const data of heldInput) host.write(data);
      heldInput = [];
    }
  };

  const runtimeFailed = (exitCode: number | null) =>
    isRuntimeFailureExit(input.runtime, exitCode) && filter.shell() === null;
  const failureMessage = (exitCode: number | null): string | null => {
    if (envFailure !== null) return envFailure;
    return runtimeFailed(exitCode)
      ? `${input.runtime.displayName} isn't available: ${filter.reason() ?? `exited with code ${exitCode}`}`
      : null;
  };

  const process: PtyAdapter.PtyProcess = {
    pid: host.pid,
    write: (data) => {
      if (envState === "open") host.write(data);
      else if (envState !== "abandoned") heldInput.push(data);
    },
    resize: (cols, rows) => host.resize(cols, rows),
    kill: (signal) => {
      host.kill(signal);
      const marker = filter.marker();
      if (stopStarted || exited || marker === null) return;
      stopStarted = true;
      // The stop hangs up the rest of the session the way closing a terminal does, so plain `&`
      // jobs end and `nohup` jobs survive.
      input.stopInside(marker);
    },
    onData: (callback) => {
      dataListeners.add(callback);
      hostDataUnsubscribe ??= host.onData((chunk) => {
        deliver(filter.push(chunk));
        advanceEnv();
        noteShell();
      });
      return () => {
        dataListeners.delete(callback);
      };
    },
    onExit: (callback) =>
      host.onExit((event) => {
        exited = true;
        heldInput = [];
        Deferred.doneUnsafe(envSettled, Exit.void);
        deliver(filter.flush());
        if (runtimeFailed(event.exitCode)) input.onRuntimeFailure(filter.reason() ?? "");
        callback(event);
      }),
  };

  const handle: RuntimeTerminalHandle = {
    shell: Deferred.await(shellSeen).pipe(
      Effect.timeoutOrElse({
        duration: SHELL_WAIT,
        orElse: () => Effect.succeed(FALLBACK_SHELL),
      }),
    ),
    failureMessage,
  };

  const abandonEnv = () => {
    if (envState !== "waiting") return;
    envState = "abandoned";
    heldInput = [];
    envFailure = `${input.runtime.displayName} didn't get the terminal ready within ${ENV_READY_WAIT_SECONDS} seconds, so T3 Code closed it without sending its environment variables.`;
    process.kill();
  };
  const envHandshake = Deferred.await(envSettled).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(ENV_READY_WAIT_SECONDS),
      orElse: () => Effect.sync(abandonEnv),
    }),
  );
  return { process, handle, envHandshake };
}

export const innerTerminalEnvironment = (
  runtime: ProjectRuntimeConfig,
  input: Pick<RuntimeTerminalLaunchInput, "env" | "hostEnv">,
): Record<string, string> => {
  const explicit: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.env)) {
    if (value === undefined || name === "T3CODE_TERMINAL_SHELL") continue;
    explicit[name] = value;
  }
  explicit.TERM ??= DEFAULT_TERM;
  for (const name of PATH_ENV_NAMES) {
    const value = explicit[name];
    if (value !== undefined) explicit[name] = toRuntimePath(runtime.pathMap, value);
  }
  return runtimeEnvironment({ hostEnv: input.hostEnv, runtime, explicit });
};

export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectStoreV2;
  const resolver = yield* ProjectRuntimeResolver;
  const runtimeService = yield* RuntimeService;
  const scope = yield* Effect.scope;
  const context = yield* Effect.context<ProcessRunner>();
  const runFork = Effect.runForkWith(context);

  const lookupFailed = (cause: unknown) =>
    new RuntimeTerminalError({
      message: "Couldn't look up the project for this terminal, so it was not started.",
      cause,
    });

  const findProject = Effect.fn("RuntimeTerminal.findProject")(function* (input: {
    readonly threadId: string;
    readonly cwd: string;
  }) {
    const thread = yield* projections.getThreadShell(ThreadId.make(input.threadId));
    if (thread !== null) {
      const row = yield* projects.get(thread.projectId);
      if (Option.isSome(row)) return row.value;
    }
    return Option.getOrNull(yield* projects.findActiveByWorkspaceRoot(input.cwd));
  });

  const resolveTarget = Effect.fn("RuntimeTerminal.resolveTarget")(function* (input: {
    readonly threadId: string;
    readonly cwd: string;
  }) {
    const project = yield* findProject(input).pipe(Effect.mapError(lookupFailed));
    if (project === null) return null;
    const resolution = yield* resolver.resolve({
      projectId: project.projectId,
      workspaceRoot: project.workspaceRoot,
    });
    if (resolution.kind === "host") return null;
    if (resolution.kind === "runtime" && !projectRuntimeRoutes(resolution.runtime).terminal) {
      return null;
    }
    return { project, resolution, key: keyOfRuntime(resolution.runtimeId, project.workspaceRoot) };
  });

  const runtimeKey: RuntimeTerminal["Service"]["runtimeKey"] = (input) =>
    resolveTarget(input).pipe(Effect.map((target) => target?.key ?? HOST_RUNTIME_KEY));

  const launch: RuntimeTerminal["Service"]["launch"] = Effect.fn("RuntimeTerminal.launch")(
    function* (input) {
      const target = yield* resolveTarget(input);
      if (target === null) return Option.none();
      const { project, resolution } = target;
      if (resolution.kind === "missing") {
        return yield* new RuntimeTerminalError({
          message: new RuntimeMissingError({
            projectId: project.projectId,
            runtimeId: resolution.runtimeId,
          }).message,
        });
      }

      const ready = yield* runtimeService
        .ensureReady({ projectId: project.projectId })
        .pipe(Effect.mapError((error) => new RuntimeTerminalError({ message: error.message })));
      if (ready === null) return Option.none();

      const { runtime, projectRoot } = ready;
      const exec = yield* Effect.try({
        try: () =>
          buildRuntimeExec({
            runtime,
            projectRoot,
            cwd: input.cwd,
            command: "/bin/sh",
            args: ["-c", INNER_LOGIN_SHELL_SCRIPT],
            env: innerTerminalEnvironment(runtime, input),
            tty: true,
          }),
        catch: (cause) =>
          new RuntimeTerminalError({
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
      });
      const host = yield* input
        .spawn({
          shell: exec.command,
          args: [...exec.args],
          cwd: input.cwd,
          cols: input.cols,
          rows: input.rows,
          env:
            exec.clientEnv === undefined ? input.hostEnv : { ...input.hostEnv, ...exec.clientEnv },
        })
        .pipe(
          Effect.mapError(
            (error) => new RuntimeTerminalError({ message: error.message, cause: error }),
          ),
        );
      const ttyArgs = runtime.exec.ttyArgs ?? runtime.exec.args;
      const wrapped = wrapRuntimeTerminalProcess({
        host,
        runtime,
        ...(exec.ttyEnvPreamble === undefined ? {} : { envPreamble: exec.ttyEnvPreamble }),
        stopInside: (marker) => {
          runFork(
            stopInsideRuntime({ runtime, projectRoot, marker, mode: "terminal" }).pipe(
              Effect.catchCause((cause) =>
                Effect.logDebug("Stopping a runtime terminal failed", cause),
              ),
              Effect.forkIn(scope),
            ),
          );
        },
        onRuntimeFailure: (reason) => {
          runFork(
            runtimeService
              .reportExecExit({
                projectId: project.projectId,
                code: runtime.exec.failureExitCode ?? null,
                stderr: reason,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope)),
          );
        },
      });
      if (exec.ttyEnvPreamble !== undefined) yield* Effect.forkIn(wrapped.envHandshake, scope);
      return Option.some({
        process: wrapped.process,
        runtimeKey: target.key,
        shell: exec.command,
        shellLabel: `${runtime.displayName}: ${ttyArgs.join(" ")}`,
        handle: wrapped.handle,
      });
    },
  );

  return RuntimeTerminal.of({ launch, runtimeKey });
});

export const layer = Layer.effect(RuntimeTerminal, make);
