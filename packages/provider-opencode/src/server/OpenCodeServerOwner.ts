import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

interface OpenCodeServerOwnerState {
  server: OpenCodeRuntime.OpenCodeServerProcess | null;
  serverScope: Scope.Closeable | null;
  borrowers: number;
  environmentKey: string | undefined;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
  closed: boolean;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Stops a server no one is borrowing now instead of waiting out its idle TTL. */
    readonly closeIdle: Effect.Effect<void>;
    /** Whether a server is up, borrowed or in its idle TTL; never starts one. */
    readonly isRunning: Effect.Effect<boolean>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

/** Runs in each server process's scope, so what it acquires lives as long as that process. */
export type PrepareEnvironment = (
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<NodeJS.ProcessEnv, never, Scope.Scope>;

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv | Effect.Effect<NodeJS.ProcessEnv>;
  readonly prepareEnvironment?: PrepareEnvironment;
  /** When this changes, an idle server is replaced so new sessions see the new environment. */
  readonly environmentKey?: Effect.Effect<string>;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
  readonly loadsProjectConfig?: boolean;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    server: null,
    serverScope: null,
    borrowers: 0,
    environmentKey: undefined,
    idleCloseFiber: null,
    closed: false,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (
    expected?: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    if (expected !== undefined && state.server !== expected) {
      return;
    }
    const scope = state.serverScope;
    state.server = null;
    state.serverScope = null;
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer(server);
      }),
    );
  });

  const acquireServer = mutex.withPermit(
    Effect.gen(function* () {
      // A server started after the finalizer ran would outlive every scope that could close it.
      if (state.closed) {
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: "The OpenCode server owner has already shut down.",
        });
      }
      yield* cancelIdleClose();
      const environmentKey =
        input.environmentKey === undefined ? undefined : yield* input.environmentKey;
      if (state.server !== null) {
        const stale = state.borrowers === 0 && environmentKey !== state.environmentKey;
        if (!stale && (yield* state.server.isRunning)) {
          state.borrowers += 1;
          return state.server;
        }
        yield* closeServer(state.server);
      }

      const baseEnvironment = Effect.isEffect(input.environment)
        ? yield* input.environment
        : input.environment;
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const serverScope = yield* Scope.make();
          const started = yield* Effect.exit(
            restore(
              Effect.gen(function* () {
                const environment =
                  input.prepareEnvironment === undefined
                    ? baseEnvironment
                    : yield* input.prepareEnvironment(baseEnvironment ?? process.env);
                return yield* runtime.startOpenCodeServerProcess({
                  binaryPath: input.binaryPath,
                  directory: input.directory,
                  ...(input.serverPassword !== undefined
                    ? { serverPassword: input.serverPassword }
                    : {}),
                  ...(environment ? { environment } : {}),
                  ...(input.verify ? { verify: input.verify } : {}),
                  ...(input.loadsProjectConfig !== undefined
                    ? { loadsProjectConfig: input.loadsProjectConfig }
                    : {}),
                });
              }).pipe(Effect.provideService(Scope.Scope, serverScope)),
            ),
          );
          if (Exit.isFailure(started)) {
            yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
            return yield* Effect.failCause(started.cause);
          }

          const server = started.value;
          state.server = server;
          state.serverScope = serverScope;
          state.borrowers = 1;
          state.environmentKey = environmentKey;
          yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
          return server;
        }),
      );
    }),
  );

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          return;
        }
        state.borrowers = Math.max(0, state.borrowers - 1);
        if (state.borrowers > 0) {
          return;
        }
        yield* cancelIdleClose();
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.server !== server || state.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* closeServer(server);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        state.closed = true;
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeServer();
      }),
    ),
  );

  const closeIdle = mutex.withPermit(
    Effect.gen(function* () {
      if (state.borrowers > 0) {
        return;
      }
      yield* cancelIdleClose();
      yield* closeServer();
    }),
  );

  return OpenCodeServerOwner.of({
    closeIdle,
    isRunning: Effect.sync(() => state.server !== null),
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (use) {
      return Effect.uninterruptibleMask((restore) =>
        restore(acquireServer).pipe(
          Effect.flatMap((server) =>
            restore(use(server)).pipe(Effect.ensuring(releaseServer(server))),
          ),
        ),
      );
    }),
  });
});

/** @public */
export const layer = (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) => Layer.effect(OpenCodeServerOwner, make(input));
