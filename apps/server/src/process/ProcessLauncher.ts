import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

const PROXY_IDLE_REAP_DELAY = Duration.seconds(5);

/**
 * Exposes the active Linux process-launcher helper PID so callers such as port discovery can
 * recognize direct children spawned through the helper instead of directly from the server.
 */
export class ProcessLauncher extends Context.Reference<{
  readonly currentPid: Effect.Effect<number | undefined>;
}>("t3/process/ProcessLauncher", {
  defaultValue: () => ({ currentPid: Effect.undefined }),
}) {}

interface ActiveProxy {
  readonly scope: Scope.Closeable;
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly proxy: NodeChildProcessSpawner.ProxyProcess["Service"];
}

// On Linux, libuv forks the whole server for every spawn and blocks the event loop while the
// kernel copies its page tables, so commands are launched by a small helper spawned on demand
// and reaped once idle so an idle server pays zero helper RAM.
const make = Effect.fn("ProcessLauncher.make")(function* (responseTimeout?: Duration.Input) {
  const fallbackSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fallback = Context.make(ChildProcessSpawner.ChildProcessSpawner, fallbackSpawner).pipe(
    Context.add(ProcessLauncher, { currentPid: Effect.undefined }),
  );
  if ((yield* HostProcess.Platform) !== "linux") return fallback;

  const parentScope = yield* Effect.scope;
  const helper = NodeChildProcessSpawner.layerProxyProcess({
    executable: yield* HostProcess.ExecutablePath,
    // A single executable cannot run `-e`, so it hosts the helper as a hidden subcommand of bin.ts.
    args: (yield* HostProcess.IsExecutable) ? ["__process-launcher"] : undefined,
    env: {
      ...(yield* HostProcess.Environment),
      ELECTRON_RUN_AS_NODE: "1",
      // Bound the tiny spawner helper's V8 heap and glibc arenas so repeated spawns stay flat.
      NODE_OPTIONS: "--max-old-space-size=10 --max-semi-space-size=1",
      MALLOC_ARENA_MAX: "1",
      // `node --watch` children would report their imports over the helper's IPC channel.
      WATCH_REPORT_DEPENDENCIES: undefined,
    },
    responseTimeout,
  });
  // The trampoline keeps a hung cwd or PATH entry from stalling the helper, and with it every command.
  // Fresh: the server has already built this layer around the forking spawner.
  const launched = Layer.fresh(NonBlockingSpawner.layer).pipe(Layer.provideMerge(helper));
  const buildServices = yield* Effect.context<Layer.Services<typeof launched>>();
  const mutex = yield* Semaphore.make(1);

  let active: ActiveProxy | undefined;
  let disabled = false;
  let closed = false;
  let inFlightSpawns = 0;
  let idleReapFiber: Fiber.Fiber<void, never> | undefined;

  const cancelIdleReap = Effect.suspend(() => {
    const fiber = idleReapFiber;
    idleReapFiber = undefined;
    return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
  });

  const scheduleIdleReap = Effect.gen(function* () {
    yield* cancelIdleReap;
    if (closed || inFlightSpawns > 0 || active === undefined) return;
    idleReapFiber = yield* Effect.gen(function* () {
      yield* Effect.sleep(PROXY_IDLE_REAP_DELAY);
      yield* mutex.withPermits(1)(
        Effect.gen(function* () {
          idleReapFiber = undefined;
          if (closed || inFlightSpawns > 0 || active === undefined) return;
          const current = active;
          active = undefined;
          yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
        }),
      );
    }).pipe(Effect.forkIn(parentScope));
  });

  const ensureActive = Effect.gen(function* () {
    if (disabled || closed) return undefined;
    yield* cancelIdleReap;
    if (active !== undefined) return active;

    const proxyScope = yield* Scope.make();
    const built = yield* Layer.buildWithScope(launched, proxyScope).pipe(
      Effect.provide(buildServices),
      Effect.map((context): ActiveProxy => ({
        scope: proxyScope,
        spawner: Context.get(context, ChildProcessSpawner.ChildProcessSpawner),
        proxy: Context.get(context, NodeChildProcessSpawner.ProxyProcess),
      })),
      Effect.catch((error) =>
        Scope.close(proxyScope, Exit.void).pipe(
          Effect.ignore,
          Effect.andThen(
            Effect.logWarning(
              "The process launcher did not start; commands fork the server.",
              error,
            ),
          ),
          Effect.as(undefined),
        ),
      ),
    );
    if (built === undefined) {
      disabled = true;
      return undefined;
    }
    active = built;
    return built;
  });

  yield* Effect.addFinalizer(() =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        closed = true;
        yield* cancelIdleReap;
        const current = active;
        active = undefined;
        if (current !== undefined) {
          yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
        }
      }),
    ),
  );

  const lazySpawner = ChildProcessSpawner.make(
    Effect.fn("ProcessLauncher.spawn")(function* (command) {
      const lease = yield* Effect.acquireRelease(
        mutex.withPermits(1)(
          Effect.gen(function* () {
            const current = yield* ensureActive;
            if (current === undefined) return undefined;
            inFlightSpawns += 1;
            return current;
          }),
        ),
        (acquired) =>
          acquired === undefined
            ? Effect.void
            : mutex.withPermits(1)(
                Effect.gen(function* () {
                  inFlightSpawns = Math.max(0, inFlightSpawns - 1);
                  if (inFlightSpawns === 0 && active !== undefined && !closed) {
                    yield* scheduleIdleReap;
                  }
                }),
              ),
      );
      if (lease === undefined) {
        return yield* fallbackSpawner.spawn(command);
      }
      return yield* lease.spawner.spawn(command);
    }),
  );

  return Context.make(ChildProcessSpawner.ChildProcessSpawner, lazySpawner).pipe(
    Context.add(ProcessLauncher, {
      currentPid: Effect.suspend(() => {
        const current = active;
        return current === undefined
          ? Effect.undefined
          : Effect.map(current.proxy.currentPid, Option.getOrUndefined);
      }),
    }),
  );
});

/**
 * The server's one spawner: memoized, so every build site shares a single launcher. The provided
 * spawner stays the fallback when the launcher cannot start.
 */
export const layerServer = Layer.effectContext(make()).pipe(
  Layer.provide(NonBlockingSpawner.layer),
);
