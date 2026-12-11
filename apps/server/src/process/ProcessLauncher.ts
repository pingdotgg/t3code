// @effect-diagnostics-next-line nodeBuiltinImport:off - the idle reap check reads the helper's /proc children synchronously.
import * as NodeFS from "node:fs";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as Clock from "effect/Clock";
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

const PROXY_IDLE_REAP_DELAY = Duration.minutes(2);
const PROXY_FAILURE_RETRY_COOLDOWN_MS = 15_000;

// Port discovery recognizes agent CLIs and shells by the helper's PID, so a helper with a live
// child is kept. An unreadable list counts as live unless the helper is gone.
const hasLiveChildren = (pid: number): boolean => {
  try {
    return NodeFS.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().length > 0;
  } catch {
    return NodeFS.existsSync(`/proc/${pid}`);
  }
};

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
// and reaped once idle with no live children so an idle server pays zero helper RAM.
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
      NODE_OPTIONS: "--max-old-space-size=24 --max-semi-space-size=1",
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

  type LauncherState =
    | { readonly _tag: "Idle" }
    | { readonly _tag: "Cooldown"; readonly retryAtMs: number }
    | {
        readonly _tag: "Running";
        readonly proxy: ActiveProxy;
        readonly inFlightSpawns: number;
        readonly idleReapFiber: Fiber.Fiber<void, never> | undefined;
      }
    | { readonly _tag: "Closed" };

  let state: LauncherState = { _tag: "Idle" };
  const currentState = (): LauncherState => state;

  const cancelIdleReap = Effect.suspend(() => {
    const current = currentState();
    if (current._tag !== "Running" || current.idleReapFiber === undefined) return Effect.void;
    const fiber = current.idleReapFiber;
    state = { ...current, idleReapFiber: undefined };
    return Fiber.interrupt(fiber);
  });

  const scheduleIdleReap = Effect.gen(function* () {
    yield* cancelIdleReap;
    const current = currentState();
    if (current._tag !== "Running" || current.inFlightSpawns > 0) return;
    const targetProxy = current.proxy;
    const fiber = yield* Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(PROXY_IDLE_REAP_DELAY);
        const settled = yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            const latest = currentState();
            if (
              latest._tag !== "Running" ||
              latest.proxy !== targetProxy ||
              latest.inFlightSpawns > 0
            ) {
              return true;
            }
            const pid = Option.getOrUndefined(yield* targetProxy.proxy.currentPid);
            if (pid !== undefined && hasLiveChildren(pid)) return false;
            state = { _tag: "Idle" };
            yield* Scope.close(targetProxy.scope, Exit.void).pipe(Effect.ignore);
            return true;
          }),
        );
        if (settled) return;
      }
    }).pipe(Effect.forkIn(parentScope));
    const afterFork = currentState();
    if (
      afterFork._tag === "Running" &&
      afterFork.proxy === targetProxy &&
      afterFork.inFlightSpawns === 0
    ) {
      state = { ...afterFork, idleReapFiber: fiber };
    } else {
      yield* Fiber.interrupt(fiber);
    }
  });

  const ensureActive = Effect.gen(function* () {
    let current = currentState();
    if (current._tag === "Closed") return undefined;
    if (current._tag === "Cooldown") {
      const nowMs = yield* Clock.currentTimeMillis;
      if (nowMs < current.retryAtMs) return undefined;
      state = { _tag: "Idle" };
      current = currentState();
    }
    if (current._tag === "Running") {
      yield* cancelIdleReap;
      const afterCancel = currentState();
      return afterCancel._tag === "Running" ? afterCancel.proxy : undefined;
    }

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
    const afterBuild = currentState();
    if (built === undefined) {
      if (afterBuild._tag === "Idle") {
        const nowMs = yield* Clock.currentTimeMillis;
        state = { _tag: "Cooldown", retryAtMs: nowMs + PROXY_FAILURE_RETRY_COOLDOWN_MS };
      }
      return undefined;
    }
    if (afterBuild._tag !== "Idle") {
      yield* Scope.close(built.scope, Exit.void).pipe(Effect.ignore);
      return undefined;
    }
    state = { _tag: "Running", proxy: built, inFlightSpawns: 0, idleReapFiber: undefined };
    return built;
  });

  yield* Effect.addFinalizer(() =>
    mutex.withPermits(1)(
      Effect.gen(function* () {
        const previous = currentState();
        state = { _tag: "Closed" };
        if (previous._tag === "Running") {
          if (previous.idleReapFiber !== undefined) {
            yield* Fiber.interrupt(previous.idleReapFiber);
          }
          yield* Scope.close(previous.proxy.scope, Exit.void).pipe(Effect.ignore);
        }
      }),
    ),
  );

  const lazySpawner = ChildProcessSpawner.make(
    Effect.fn("ProcessLauncher.spawn")(function* (command) {
      const lease = yield* Effect.acquireRelease(
        mutex.withPermits(1)(
          Effect.gen(function* () {
            const proxy = yield* ensureActive;
            const current = currentState();
            if (proxy === undefined || current._tag !== "Running") return undefined;
            state = { ...current, inFlightSpawns: current.inFlightSpawns + 1 };
            return proxy;
          }),
        ),
        (acquired) =>
          acquired === undefined
            ? Effect.void
            : mutex.withPermits(1)(
                Effect.gen(function* () {
                  const current = currentState();
                  if (current._tag !== "Running" || current.proxy !== acquired) return;
                  const nextInFlight = Math.max(0, current.inFlightSpawns - 1);
                  state = { ...current, inFlightSpawns: nextInFlight };
                  if (nextInFlight === 0) {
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
        const current = currentState();
        return current._tag !== "Running"
          ? Effect.undefined
          : Effect.map(current.proxy.proxy.currentPid, Option.getOrUndefined);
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
