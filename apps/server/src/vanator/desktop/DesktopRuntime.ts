import type { DesktopRuntimeState, DesktopRuntimeStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpClient from "effect/ai/McpClient";
import * as McpProtocol from "effect/ai/McpProtocol";
import type * as McpSchema from "effect/ai/McpSchema";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import { DesktopRuntimeError } from "./DesktopRuntimeError.ts";
import { WINDOWS_MCP_EXCLUDED_TOOLS, ensureWindowsMcpInstalled } from "./windowsMcpInstall.ts";

/** Covers the MCP handshake and tool listing only; a first-use install runs before it. */
const STARTUP_TIMEOUT = Duration.seconds(30);
const EXIT_SETTLE_TIMEOUT = Duration.seconds(2);
const FORCE_STOP_EXIT_WAIT = Duration.millis(400);

export type { DesktopRuntimeState, DesktopRuntimeStatus };

/**
 * Runs the pinned Windows-MCP as a stdio MCP child of the server, started on first use. The
 * child is never handed to an agent: the desktop toolkit (D3) calls `callTool` behind the
 * policy checkpoint (D2).
 */
export class DesktopRuntime extends Context.Service<
  DesktopRuntime,
  {
    readonly status: Effect.Effect<DesktopRuntimeStatus>;
    /** Installs on first use, then launches and completes the MCP handshake. Idempotent. */
    readonly start: Effect.Effect<void, DesktopRuntimeError>;
    readonly listTools: Effect.Effect<ReadonlyArray<McpSchema.Tool>, DesktopRuntimeError>;
    readonly callTool: (input: {
      readonly name: string;
      readonly arguments: Record<string, unknown>;
      readonly timeout?: Duration.Input;
    }) => Effect.Effect<McpSchema.CallToolResult, DesktopRuntimeError>;
    /** Closes stdin, then kills the process tree if it does not exit. Idempotent, never fails. */
    readonly stop: Effect.Effect<void>;
    /** Kills the process tree immediately and closes its scope. Idempotent, never fails. */
    readonly forceStop: Effect.Effect<void>;
  }
>()("t3/vanator/desktop/DesktopRuntime") {}

interface Running {
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly client: McpClient.McpClient;
  readonly tools: ReadonlyMap<string, McpSchema.Tool>;
  /** Completes once the exit watcher has recorded the child's exit. */
  readonly exited: Deferred.Deferred<void>;
}

// Lowercase, as Windows-MCP compares tool names without case.
const EXCLUDED = new Set<string>(WINDOWS_MCP_EXCLUDED_TOOLS.map((name) => name.toLowerCase()));

/** `prepare` yields the launch command, installing first when needed. */
export const make = Effect.fn("DesktopRuntime.make")(function* (
  prepare: Effect.Effect<ChildProcess.Command, DesktopRuntimeError>,
  options: { readonly startupTimeout?: Duration.Input } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const running = yield* Ref.make(Option.none<Running>());
  const status = yield* Ref.make<DesktopRuntimeStatus>({ state: "stopped" });

  const launch = Effect.gen(function* () {
    yield* Ref.set(status, { state: "installing" });
    const command = yield* prepare;
    yield* Ref.set(status, { state: "starting" });

    // Only the handshake can be interrupted: from the scope's creation to the recorded run there
    // is no point where an interrupt could leave a child running untracked.
    yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(layerScope);
        const spawned = yield* Deferred.make<ChildProcessSpawner.ChildProcessHandle>();
        // Hands the transport's child to this service, which watches it for an exit nobody asked for.
        const watched = ChildProcessSpawner.make((child) =>
          spawner.spawn(child).pipe(Effect.tap((handle) => Deferred.succeed(spawned, handle))),
        );
        const handshake = Effect.gen(function* () {
          const transport = yield* McpClient.stdio({ command, protocol: McpProtocol.v2025_06_18 });
          const client = yield* McpClient.make({ name: "vanator-desktop", version: "1.0.0" }).pipe(
            Effect.provideService(McpClient.Transport, transport),
          );
          return { client, tools: yield* client.listTools() };
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, watched),
          Scope.provide(scope),
          Effect.mapError(
            (cause) =>
              new DesktopRuntimeError({
                reason: "spawn_failed",
                detail: "Windows-MCP did not start.",
                cause,
              }),
          ),
          Effect.timeoutOrElse({
            duration: options.startupTimeout ?? STARTUP_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new DesktopRuntimeError({
                  reason: "startup_timeout",
                  detail: "Windows-MCP did not answer the MCP handshake in time.",
                }),
              ),
          }),
          Effect.flatMap((connected) =>
            Deferred.await(spawned).pipe(Effect.map((handle) => ({ connected, handle }))),
          ),
        );
        const { connected, handle } = yield* restore(handshake).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void),
          ),
        );
        yield* commit(scope, connected, handle);
      }),
    );
  }).pipe(
    Effect.tapError((error) =>
      Ref.set(status, {
        state: error.reason === "startup_timeout" ? "crashed" : "stopped",
        lastError: error.detail,
      }),
    ),
    // An interrupt that lands after the run was recorded must not hide it.
    Effect.onInterrupt(() =>
      Ref.get(running).pipe(
        Effect.flatMap((current) =>
          Option.isNone(current) ? Ref.set(status, { state: "stopped" }) : Effect.void,
        ),
      ),
    ),
  );

  /** Records a started child and starts watching it. */
  const commit = Effect.fnUntraced(function* (
    scope: Scope.Closeable,
    connected: {
      readonly client: McpClient.McpClient;
      readonly tools: ReadonlyArray<McpSchema.Tool>;
    },
    handle: ChildProcessSpawner.ChildProcessHandle,
  ) {
    const run: Running = {
      scope,
      handle,
      exited: yield* Deferred.make<void>(),
      client: connected.client,
      tools: new Map(
        connected.tools
          .filter((tool) => !EXCLUDED.has(tool.name.toLowerCase()))
          .map((tool) => [tool.name, tool]),
      ),
    };
    yield* Ref.set(running, Option.some(run));
    yield* Ref.set(status, { state: "running", pid: handle.pid });
    yield* Effect.logInfo("Windows-MCP started").pipe(Effect.annotateLogs({ pid: handle.pid }));

    // The next `start` relaunches after a crash; restarting on its own could mask a fault.
    yield* handle.exitCode.pipe(
      Effect.exit,
      Effect.flatMap((exit) =>
        lock.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* Ref.get(running);
            if (Option.isNone(current) || current.value !== run) return;
            const detail = Exit.isSuccess(exit)
              ? `Windows-MCP exited unexpectedly (code ${exit.value}).`
              : "Windows-MCP exited unexpectedly.";
            yield* Ref.set(running, Option.none());
            yield* Ref.set(status, { state: "crashed", lastError: detail });
            yield* Effect.logWarning(detail).pipe(Effect.annotateLogs({ pid: handle.pid }));
            yield* Scope.close(scope, Exit.void);
          }),
        ),
      ),
      Effect.ensuring(Deferred.succeed(run.exited, undefined)),
      Effect.forkIn(layerScope),
    );
  });

  const start = lock.withPermits(1)(
    Ref.get(running).pipe(
      Effect.flatMap((current) => (Option.isSome(current) ? Effect.void : launch)),
    ),
  );

  const requireRunning = Ref.get(running).pipe(
    Effect.flatMap(Effect.fromOption),
    Effect.mapError(
      () =>
        new DesktopRuntimeError({
          reason: "not_running",
          detail: "Desktop control is not running.",
        }),
    ),
  );

  const callTool: DesktopRuntime["Service"]["callTool"] = Effect.fn("DesktopRuntime.callTool")(
    function* (input) {
      const run = yield* requireRunning;
      const tool = run.tools.get(input.name);
      if (tool === undefined) {
        return yield* new DesktopRuntimeError({
          reason: "unknown_tool",
          detail: `Desktop control has no tool named "${input.name}".`,
        });
      }
      return yield* run.client
        .callTool(
          { tool, arguments: input.arguments },
          input.timeout === undefined ? undefined : { timeout: input.timeout },
        )
        .pipe(
          // A call lost with the child returns once status says so; the exit follows the pipe closing.
          Effect.tapError((error) =>
            error.reason._tag === "TransportError"
              ? Deferred.await(run.exited).pipe(Effect.timeoutOption(EXIT_SETTLE_TIMEOUT))
              : Effect.void,
          ),
          Effect.mapError(
            (cause) =>
              new DesktopRuntimeError({
                reason: "call_failed",
                detail: `Desktop tool "${input.name}" failed.`,
                cause,
              }),
          ),
        );
    },
  );

  // Uninterruptible like the scope close inside it, so status always ends at "stopped".
  const stop = lock.withPermits(1)(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* Ref.get(running);
        if (Option.isNone(current)) return;
        yield* Ref.set(running, Option.none());
        // The transport closes stdin, waits, then kills the tree (`taskkill /T /F` on Windows).
        yield* Scope.close(current.value.scope, Exit.void);
        yield* Ref.set(status, { state: "stopped" });
        yield* Effect.logInfo("Windows-MCP stopped");
      }),
    ),
  );

  // Global stop has a 1 s budget and taskkill alone takes ~750 ms. Terminating the uv trampoline
  // ends its kill-on-close Job Object, so the Python tree goes with it; the tree kill stays as a fallback.
  const forceStop = lock.withPermits(1)(
    Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* Ref.get(running);
        if (Option.isNone(current)) return;
        yield* Ref.set(running, Option.none());
        const handle = current.value.handle;
        yield* Effect.sync(() => {
          try {
            process.kill(handle.pid, "SIGKILL");
          } catch {}
        });
        const exited = yield* handle.exitCode.pipe(
          Effect.timeoutOption(FORCE_STOP_EXIT_WAIT),
          Effect.map(Option.isSome),
          Effect.orElseSucceed(() => false),
        );
        if (!exited) yield* handle.kill().pipe(Effect.ignore);
        yield* Scope.close(current.value.scope, Exit.void);
        yield* Ref.set(status, { state: "stopped" });
        yield* Effect.logInfo("Windows-MCP force-stopped");
      }),
    ),
  );

  return DesktopRuntime.of({
    status: Ref.get(status),
    start,
    listTools: requireRunning.pipe(Effect.map((run) => [...run.tools.values()])),
    callTool,
    stop,
    forceStop,
  });
});

export const layer = Layer.effect(
  DesktopRuntime,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const context = yield* Effect.context<
      | ChildProcessSpawner.ChildProcessSpawner
      | Effect.Services<ReturnType<typeof ensureWindowsMcpInstalled>>
    >();
    const prepare =
      platform === "win32"
        ? ensureWindowsMcpInstalled(baseDir).pipe(Effect.provideContext(context))
        : Effect.fail(
            new DesktopRuntimeError({
              reason: "unsupported_platform",
              detail: "Desktop control runs only on Windows.",
            }),
          );
    return yield* make(prepare);
  }),
);
