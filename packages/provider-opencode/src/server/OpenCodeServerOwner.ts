import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

interface OwnedServerHandle {
  readonly server: OpenCodeRuntime.OpenCodeServerProcess;
  readonly scope: Scope.Closeable;
  readonly binaryPath: string;
  borrowers: number;
  retired: boolean;
}

interface OpenCodeServerOwnerState {
  active: OwnedServerHandle | null;
  readonly retired: Set<OwnedServerHandle>;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Stops a server no one is borrowing now instead of waiting out its idle TTL. */
    readonly closeIdle: Effect.Effect<void>;
    /** Closes an idle owned server immediately, or retires a busy one once its borrowers finish. */
    readonly retire: Effect.Effect<void>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string | Effect.Effect<string>;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
  readonly leaseBinary?: (binaryPath: string) => Effect.Effect<boolean, never, Scope.Scope>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    active: null,
    retired: new Set(),
    idleCloseFiber: null,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeHandle = Effect.fn("OpenCodeServerOwner.closeHandle")(function* (
    handle: OwnedServerHandle,
  ) {
    if (state.active === handle) {
      state.active = null;
    }
    state.retired.delete(handle);
    handle.retired = true;
    yield* Scope.close(handle.scope, Exit.void).pipe(Effect.ignore);
  });

  const retireActive = Effect.fn("OpenCodeServerOwner.retireActive")(function* () {
    yield* cancelIdleClose();
    const current = state.active;
    if (current === null) return;
    state.active = null;
    current.retired = true;
    if (current.borrowers === 0) {
      yield* closeHandle(current);
    } else {
      state.retired.add(current);
    }
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    handle: OwnedServerHandle,
  ) {
    yield* handle.server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.active === handle) {
          yield* cancelIdleClose();
          yield* closeHandle(handle);
        } else if (state.retired.has(handle)) {
          yield* closeHandle(handle);
        }
      }),
    );
  });

  const acquireServer = mutex.withPermit(
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 3; attempt++) {
        const desiredBinaryPath =
          typeof input.binaryPath === "string" ? input.binaryPath : yield* input.binaryPath;
        if (state.active !== null) {
          const active = state.active;
          if (
            !active.retired &&
            active.binaryPath === desiredBinaryPath &&
            (yield* active.server.isRunning)
          ) {
            return yield* Effect.uninterruptible(
              cancelIdleClose().pipe(
                Effect.as(active),
                Effect.tap(() =>
                  Effect.sync(() => {
                    active.borrowers += 1;
                  }),
                ),
              ),
            );
          }
          yield* retireActive();
        } else {
          yield* cancelIdleClose();
        }

        const acquired = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const serverScope = yield* Scope.make();
            if (input.leaseBinary) {
              const leased = yield* input
                .leaseBinary(desiredBinaryPath)
                .pipe(Effect.provideService(Scope.Scope, serverScope));
              if (!leased) {
                yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
                return null;
              }
            }
            const started = yield* Effect.exit(
              restore(
                runtime
                  .startOpenCodeServerProcess({
                    binaryPath: desiredBinaryPath,
                    directory: input.directory,
                    ...(input.serverPassword !== undefined
                      ? { serverPassword: input.serverPassword }
                      : {}),
                    ...(input.environment ? { environment: input.environment } : {}),
                    ...(input.verify ? { verify: input.verify } : {}),
                  })
                  .pipe(Effect.provideService(Scope.Scope, serverScope)),
              ),
            );
            if (Exit.isFailure(started)) {
              yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
              return yield* Effect.failCause(started.cause);
            }

            const handle: OwnedServerHandle = {
              server: started.value,
              scope: serverScope,
              binaryPath: desiredBinaryPath,
              borrowers: 1,
              retired: false,
            };
            state.active = handle;
            yield* watchServerExit(handle).pipe(Effect.forkIn(ownerScope));
            return handle;
          }),
        );
        if (acquired !== null) {
          return acquired;
        }
        if (typeof input.binaryPath === "string") {
          return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "startOpenCodeServerProcess",
            detail: `Managed OpenCode binary is no longer available at ${desiredBinaryPath}.`,
          });
        }
      }
      return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
        operation: "startOpenCodeServerProcess",
        detail: "Managed OpenCode binary changed before the server could start. Try again.",
      });
    }),
  );

  const releaseServer = (handle: OwnedServerHandle) =>
    mutex.withPermit(
      Effect.gen(function* () {
        handle.borrowers = Math.max(0, handle.borrowers - 1);
        if (handle.borrowers > 0) {
          return;
        }
        if (state.active !== handle || handle.retired) {
          if (state.active === handle) {
            yield* cancelIdleClose();
          }
          yield* closeHandle(handle);
          return;
        }
        yield* cancelIdleClose();
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.active !== handle || handle.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* closeHandle(handle);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  const retire = mutex.withPermit(retireActive());

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        const handles = [
          ...(state.active !== null ? [state.active] : []),
          ...Array.from(state.retired),
        ];
        state.active = null;
        state.retired.clear();
        for (const handle of handles) {
          handle.borrowers = 0;
          yield* closeHandle(handle);
        }
      }),
    ),
  );

  const closeIdle = mutex.withPermit(
    Effect.gen(function* () {
      const current = state.active;
      if (current === null || current.borrowers > 0) {
        return;
      }
      yield* cancelIdleClose();
      yield* closeHandle(current);
    }),
  );

  return OpenCodeServerOwner.of({
    closeIdle,
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (use) {
      return Effect.uninterruptibleMask((restore) =>
        restore(acquireServer).pipe(
          Effect.flatMap((handle) =>
            restore(use(handle.server)).pipe(Effect.ensuring(releaseServer(handle))),
          ),
        ),
      );
    }),
    retire,
  });
});

/** @public */
export const layer = (input: {
  readonly binaryPath: string | Effect.Effect<string>;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
  readonly leaseBinary?: (binaryPath: string) => Effect.Effect<boolean, never, Scope.Scope>;
}) => Layer.effect(OpenCodeServerOwner, make(input));
