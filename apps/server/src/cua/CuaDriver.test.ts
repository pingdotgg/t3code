import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { it } from "@effect/vitest";
import type { CuaDriverMcpConfiguration, DesktopCuaDriverReport } from "@t3tools/contracts/cua";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { EmbeddedDriverConnection } from "@trycua/cua-driver/embedded";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { describe, expect } from "vite-plus/test";

import * as CuaDriver from "./CuaDriver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";

type CuaDriverError = CuaDriver.CuaDriverError;
const makeStandaloneHostFactory = CuaDriver.makeStandaloneHostFactory;
const makeCuaDriver = (options: {
  readonly createHost: Parameters<typeof CuaDriver.make>[0];
  readonly enabled: Effect.Effect<boolean>;
  readonly changes: Stream.Stream<boolean>;
  readonly installControls?: Parameters<typeof CuaDriver.make>[1];
}) =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const values = yield* settings.getSettings;
    return yield* CuaDriver.make(options.createHost, options.installControls).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        getSettings: options.enabled.pipe(Effect.map((enableCua) => ({ ...values, enableCua }))),
        subscribeChanges: Effect.succeed(
          options.changes.pipe(Stream.map((enableCua) => ({ ...values, enableCua }))),
        ),
      }),
    );
  }).pipe(Effect.provide(ServerSettings.layerTest()));
const makeDesktopHostFactory = (
  receiver: Partial<DesktopTelemetryReceiver.DesktopTelemetryReceiver["Service"]>,
) =>
  CuaDriver.makeDesktopHostFactory().pipe(
    Effect.provide([DesktopTelemetryReceiver.layerTest(receiver), NodeCrypto.layer]),
  );

const mcp: CuaDriverMcpConfiguration = { command: "/driver", args: ["mcp"], environment: [] };

const standaloneFixture = Effect.fn(function* (failFirstDestroy = false) {
  const start = Promise.withResolvers<EmbeddedDriverConnection>();
  const stop = Promise.withResolvers<void>();
  const monitor = Promise.withResolvers<never>();
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const watching = Promise.withResolvers<AbortSignal>();
  const destroyed = Promise.withResolvers<void>();
  const destroyFailure = new Error("destroy failed");
  let creates = 0;
  let stops = 0;
  let destroys = 0;
  const factory = yield* makeStandaloneHostFactory(
    Effect.succeed("/driver"),
    Effect.succeed({
      EmbeddedCuaDriverHost: class {
        static withOptions() {
          return new this();
        }
        constructor() {
          creates++;
        }
        start() {
          started.resolve();
          return start.promise;
        }
        stop() {
          stops++;
          stopped.resolve();
          return stop.promise;
        }
        waitForExit(_generation: string, options?: { signal: AbortSignal }) {
          watching.resolve(options!.signal);
          return monitor.promise;
        }
        uniffiDestroy() {
          destroys++;
          destroyed.resolve();
          if (failFirstDestroy && destroys === 1) throw destroyFailure;
        }
      },
    }),
  );
  const connection: EmbeddedDriverConnection = {
    socketPath: "/socket",
    pid: 1,
    generation: "first",
    driverVersion: "test",
    contractVersion: "test",
    mcpProtocolVersion: "test",
    mcp: { command: mcp.command, args: [...mcp.args], environment: [...mcp.environment] },
  };
  return {
    factory,
    destroyFailure,
    start,
    stop,
    monitor,
    started,
    stopped,
    watching,
    destroyed,
    connection,
    counts: () => ({ creates, stops, destroys }),
  };
});

describe("Cua Driver failure boundaries", () => {
  it.effect("preserves SDK import failures without exposing their message", () =>
    Effect.gen(function* () {
      const cause = new Error("private SDK loader details");
      const factory = yield* CuaDriver.makeStandaloneHostFactory(
        Effect.succeed("/driver"),
        Effect.fail(new CuaDriver.CuaDriverSdkLoadError({ cause })),
      );
      const failure = yield* Effect.flip(factory);
      expect(failure._tag).toBe("CuaDriverSdkLoadError");
      expect(failure.message).toBe("Could not load the Cua Driver SDK.");
      if (failure._tag !== "CuaDriverSdkLoadError") throw new Error("Expected SDK failure");
      expect(failure.cause).toBe(cause);
    }),
  );

  it.effect("preserves native constructor failures and identifies the binary", () =>
    Effect.gen(function* () {
      const cause = new Error("private constructor details");
      const factory = yield* CuaDriver.makeStandaloneHostFactory(
        Effect.succeed("/driver"),
        Effect.succeed({
          EmbeddedCuaDriverHost: class {
            static withOptions() {
              return new this();
            }
            constructor() {
              throw cause;
            }
            start() {
              return Promise.reject(cause);
            }
            stop() {
              return Promise.resolve();
            }
            waitForExit() {
              return Promise.reject(cause);
            }
            uniffiDestroy() {}
          },
        }),
      );
      const failure = yield* Effect.flip(factory);
      expect(failure._tag).toBe("CuaDriverHostCreateError");
      expect(failure.message).toBe("Could not create the Cua Driver host.");
      if (failure._tag !== "CuaDriverHostCreateError") throw new Error("Expected host failure");
      expect(failure.binaryPath).toBe("/driver");
      expect(failure.cause).toBe(cause);
    }),
  );

  it.effect("preserves native start and exit failures at their own boundaries", () =>
    Effect.gen(function* () {
      const cause = new Error("private native details");
      const starting = yield* standaloneFixture();
      const failedHost = yield* starting.factory;
      starting.start.reject(cause);
      const startFailure = yield* Effect.flip(failedHost.start);
      expect(startFailure._tag).toBe("CuaDriverStartError");
      expect(startFailure.message).toBe("Could not start Cua Driver.");
      if (startFailure._tag !== "CuaDriverStartError") throw new Error("Expected start failure");
      expect(startFailure.cause).toBe(cause);
      starting.stop.resolve();
      yield* failedHost.stop;

      const running = yield* standaloneFixture();
      const host = yield* running.factory;
      running.start.resolve(running.connection);
      yield* host.start;
      running.monitor.reject(cause);
      const exitFailure = yield* Effect.flip(host.waitForExit);
      expect(exitFailure._tag).toBe("CuaDriverExitError");
      expect(exitFailure.message).toBe("Cua Driver exited unexpectedly.");
      if (exitFailure._tag !== "CuaDriverExitError") throw new Error("Expected exit failure");
      expect(exitFailure.cause).toBe(cause);
      running.stop.resolve();
      yield* host.stop;
    }),
  );
});

describe("standalone Cua Driver ownership", () => {
  it.effect("releases ownership after native destruction throws without retrying cleanup", () =>
    Effect.gen(function* () {
      const f = yield* standaloneFixture(true);
      const host = yield* f.factory;
      f.start.resolve(f.connection);
      yield* host.start;
      f.stop.resolve();
      f.monitor.reject(new Error("monitor cancelled"));
      const failure = yield* Effect.flip(host.stop);
      expect(failure).toBeInstanceOf(CuaDriver.CuaDriverStopError);
      expect(failure.message).toBe("Could not stop Cua Driver.");
      if (failure._tag !== "CuaDriverStopError") throw new Error("Expected stop failure");
      expect(failure.binaryPath).toBe("/driver");
      expect(failure.cause).toBe(f.destroyFailure);
      expect(Exit.isFailure(yield* Effect.exit(host.stop))).toBe(true);
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 1 });
      const replacement = yield* f.factory;
      expect(yield* replacement.start).toEqual({ ...mcp, socketPath: "/socket" });
      yield* replacement.stop;
      expect(f.counts()).toEqual({ creates: 2, stops: 2, destroys: 2 });
    }),
  );

  it.effect("retains a cancelled start until start and stop settle, with one cleanup", () =>
    Effect.gen(function* () {
      const f = yield* standaloneFixture();
      const host = yield* f.factory;
      const starting = yield* host.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => f.started.promise);
      yield* Fiber.interrupt(starting);
      const stopping = yield* host.stop.pipe(Effect.forkChild({ startImmediately: true }));
      const stoppingAgain = yield* host.stop.pipe(Effect.forkChild({ startImmediately: true }));
      expect(f.counts()).toEqual({ creates: 1, stops: 0, destroys: 0 });
      expect(Exit.isFailure(yield* Effect.exit(f.factory))).toBe(true);
      f.start.resolve(f.connection);
      yield* Effect.promise(() => f.stopped.promise);
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 0 });
      f.stop.resolve();
      yield* Effect.all([Fiber.join(stopping), Fiber.join(stoppingAgain)]);
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 1 });
      const replacement = yield* f.factory;
      yield* replacement.stop;
      expect(f.counts()).toEqual({ creates: 2, stops: 2, destroys: 2 });
    }),
  );

  it.effect("aborts the monitor and retains ownership after the stop waiter is cancelled", () =>
    Effect.gen(function* () {
      const f = yield* standaloneFixture();
      const host = yield* f.factory;
      f.start.resolve(f.connection);
      expect(yield* host.start).toEqual({ ...mcp, socketPath: "/socket" });
      const signal = yield* Effect.promise(() => f.watching.promise);
      const stopping = yield* host.stop.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => f.stopped.promise);
      expect(signal.aborted).toBe(true);
      yield* Fiber.interrupt(stopping);
      f.stop.resolve();
      expect(Exit.isFailure(yield* Effect.exit(f.factory))).toBe(true);
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 0 });
      f.monitor.reject(new Error("monitor cancelled"));
      yield* Effect.promise(() => f.destroyed.promise);
      yield* host.stop;
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 1 });
    }),
  );

  it.effect("destroys failed starts after a rejected native stop settles", () =>
    Effect.gen(function* () {
      const f = yield* standaloneFixture();
      const host = yield* f.factory;
      const starting = yield* host.start.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => f.started.promise);
      f.start.reject(new Error("start failed"));
      expect(Exit.isFailure(yield* Fiber.await(starting))).toBe(true);
      const stopping = yield* host.stop.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Effect.promise(() => f.stopped.promise);
      f.stop.reject(new Error("stop failed"));
      yield* Fiber.join(stopping);
      expect(f.counts()).toEqual({ creates: 1, stops: 1, destroys: 1 });
    }),
  );
});

const fixture = Effect.fn(function* (initialEnabled = true, options?: { installs: boolean }) {
  const enabled = yield* Ref.make(initialEnabled);
  const changes = yield* PubSub.unbounded<boolean>();
  const subscription = yield* PubSub.subscribe(changes);
  const started = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const result = yield* Deferred.make<CuaDriverMcpConfiguration, CuaDriverError>();
  const exited = yield* Deferred.make<void>();
  const watching = yield* Deferred.make<void>();
  let starts = 0;
  let stops = 0;
  let installs = 0;
  const service = yield* makeCuaDriver({
    enabled: Ref.get(enabled),
    changes: Stream.fromSubscription(subscription),
    ...(options?.installs
      ? {
          installControls: {
            status: Effect.succeed({ state: "not-installed" }),
            ensureInstalled: () =>
              Effect.sync(() => {
                installs++;
                return { state: "installed" as const };
              }),
          },
        }
      : {}),
    createHost: Effect.succeed({
      start: Effect.sync(() => {
        starts++;
      }).pipe(
        Effect.andThen(Deferred.succeed(started, undefined)),
        Effect.andThen(Deferred.await(result)),
      ),
      stop: Effect.sync(() => {
        stops++;
      }).pipe(Effect.andThen(Deferred.succeed(stopped, undefined)), Effect.asVoid),
      waitForExit: Deferred.succeed(watching, undefined).pipe(
        Effect.andThen(Deferred.await(exited)),
      ),
    }),
  });
  const setEnabled = (value: boolean) =>
    Ref.set(enabled, value).pipe(Effect.andThen(PubSub.publish(changes, value)));
  return {
    service,
    started,
    stopped,
    result,
    exited,
    watching,
    setEnabled,
    installs: () => installs,
    starts: () => starts,
    stops: () => stops,
  };
});

describe("CuaDriver", () => {
  it.effect("bounds shutdown when the host never acknowledges stop", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const stopping = yield* Deferred.make<void>();
      const service = yield* makeCuaDriver({
        enabled: Effect.succeed(true),
        changes: Stream.empty,
        createHost: Effect.succeed({
          start: Effect.succeed(mcp),
          stop: Deferred.succeed(stopping, undefined).pipe(Effect.andThen(Effect.never)),
          waitForExit: Effect.never,
        }),
      }).pipe(Scope.provide(scope));
      expect(yield* service.acquire).toEqual(Option.some(mcp));
      const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
      yield* Deferred.await(stopping);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(closing);
      expect(yield* service.acquire).toEqual(Option.none());
    }),
  );

  it.effect("late cleanup from a revoked start cannot stop its replacement", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const enabled = yield* Ref.make(true);
        const changes = yield* PubSub.unbounded<boolean>();
        const subscription = yield* PubSub.subscribe(changes);
        const firstStarted = yield* Deferred.make<void>();
        const firstStopped = yield* Deferred.make<void>();
        const lateReady = yield* Deferred.make<CuaDriverMcpConfiguration>();
        const lateConsumed = yield* Deferred.make<void>();
        let count = 0;
        let oldStops = 0;
        let newStops = 0;
        const service = yield* makeCuaDriver({
          enabled: Ref.get(enabled),
          changes: Stream.fromSubscription(subscription),
          createHost: Effect.sync(() => {
            count++;
            return count === 1
              ? {
                  start: Deferred.succeed(firstStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(lateReady)),
                    Effect.tap(() => Deferred.succeed(lateConsumed, undefined)),
                  ),
                  stop: Effect.sync(() => {
                    oldStops++;
                  }).pipe(Effect.andThen(Deferred.succeed(firstStopped, undefined)), Effect.asVoid),
                  waitForExit: Effect.never,
                }
              : {
                  start: Effect.succeed(mcp),
                  stop: Effect.sync(() => {
                    newStops++;
                  }),
                  waitForExit: Effect.never,
                };
          }),
        });
        const old = yield* service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(firstStarted);
        yield* Ref.set(enabled, false);
        yield* PubSub.publish(changes, false);
        yield* Deferred.await(firstStopped);
        expect(yield* Fiber.join(old)).toEqual(Option.none());
        yield* Ref.set(enabled, true);
        expect(yield* service.acquire).toEqual(Option.some(mcp));
        yield* Deferred.succeed(lateReady, mcp);
        yield* Deferred.await(lateConsumed);
        expect(yield* service.acquire).toEqual(Option.some(mcp));
        expect(count).toBe(2);
        expect(oldStops).toBe(1);
        expect(newStops).toBe(0);
      }),
    ),
  );

  it.effect("does not download or start a disabled host", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture(false, { installs: true });
        expect(yield* f.service.enabled).toBe(false);
        expect(yield* f.service.acquire).toEqual(Option.none());
        yield* f.service.ensureInstalled();
        yield* f.service.ensureInstalled({ reinstall: true });
        expect([f.installs(), f.starts()]).toEqual([0, 0]);
      }),
    ),
  );

  it.effect("shares a lazy start across concurrent callers and owns shutdown", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const f = yield* fixture().pipe(Scope.provide(scope));
      const first = yield* f.service.acquire.pipe(Effect.forkChild);
      const second = yield* f.service.acquire.pipe(Effect.forkChild);
      yield* Deferred.await(f.started);
      yield* Deferred.succeed(f.result, mcp);
      expect(yield* Fiber.join(first)).toEqual(Option.some(mcp));
      expect(yield* Fiber.join(second)).toEqual(Option.some(mcp));
      expect(f.starts()).toBe(1);
      yield* Scope.close(scope, Exit.void);
      expect(f.stops()).toBe(1);
    }),
  );

  it.effect("caller cancellation cannot cancel the environment start", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const caller = yield* f.service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(f.started);
        yield* Fiber.interrupt(caller);
        yield* Deferred.succeed(f.result, mcp);
        expect(yield* f.service.acquire).toEqual(Option.some(mcp));
        expect(f.starts()).toBe(1);
      }),
    ),
  );

  it.effect("disabling during start revokes waiters and rejects late readiness", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const caller = yield* f.service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(f.started);
        yield* f.setEnabled(false);
        yield* Deferred.await(f.stopped);
        expect(yield* Fiber.join(caller)).toEqual(Option.none());
        yield* Deferred.succeed(f.result, mcp);
        expect(yield* f.service.acquire).toEqual(Option.none());
        expect(f.stops()).toBe(1);
      }),
    ),
  );

  it.effect("shutdown during start resolves callers and stops the host", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const f = yield* fixture().pipe(Scope.provide(scope));
      const caller = yield* f.service.acquire.pipe(Effect.forkChild);
      yield* Deferred.await(f.started);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Fiber.join(caller)).toEqual(Option.none());
      expect(f.stops()).toBe(1);
      expect(yield* f.service.acquire).toEqual(Option.none());
    }),
  );

  it.effect("cleans a failed start and allows the next session to retry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const caller = yield* f.service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(f.started);
        yield* Deferred.fail(
          f.result,
          new CuaDriver.CuaDriverStartError({
            binaryPath: "/driver",
            cause: new Error("test failure"),
          }),
        );
        expect(yield* Fiber.join(caller)).toEqual(Option.none());
        expect(f.stops()).toBe(1);
        expect(yield* f.service.acquire).toEqual(Option.none());
        expect(f.starts()).toBe(2);
        expect(f.stops()).toBe(2);
      }),
    ),
  );

  it.effect("bounds startup and cleans the failed attempt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        const caller = yield* f.service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(f.started);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(caller)).toEqual(Option.none());
        expect(f.stops()).toBe(1);
      }),
    ),
  );

  it.effect("clears a crashed generation without restarting it automatically", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture();
        yield* Deferred.succeed(f.result, mcp);
        expect(yield* f.service.acquire).toEqual(Option.some(mcp));
        yield* Deferred.await(f.watching);
        expect((yield* f.service.status).running).toBe(true);
        yield* Deferred.succeed(f.exited, undefined);
        yield* Deferred.await(f.stopped);
        expect((yield* f.service.status).running).toBe(false);
        expect(f.starts()).toBe(1);
        expect(yield* f.service.acquire).toEqual(Option.some(mcp));
        expect(f.starts()).toBe(2);
      }),
    ),
  );

  it.effect("subscribes before synchronous desktop replies and observes crashes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const reports = yield* PubSub.unbounded<DesktopCuaDriverReport>();
        let startId = "";
        const factory = yield* makeDesktopHostFactory({
          cuaReports: Stream.fromPubSub(reports),
          requestCuaDriver: (requestId, enabled) => {
            if (enabled) startId = requestId;
            return PubSub.publish(
              reports,
              enabled
                ? { version: 1, type: "cuaDriverReport", requestId, status: "ready", mcp }
                : { version: 1, type: "cuaDriverReport", requestId, status: "stopped" },
            ).pipe(Effect.asVoid);
          },
        });
        const host = yield* factory;
        expect(yield* host.start).toEqual(mcp);
        yield* PubSub.publish(reports, {
          version: 1,
          type: "cuaDriverReport",
          requestId: startId,
          status: "unavailable",
        });
        yield* host.waitForExit;
        yield* host.stop;
      }),
    ),
  );
});

describe("Cua Driver readiness", () => {
  it.effect("reports the host platform and runs only between readiness and disable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const f = yield* fixture(false).pipe(Effect.provideService(HostProcess.Platform, "darwin"));
        expect(yield* f.service.status).toEqual({ platform: "darwin", running: false });
        yield* f.setEnabled(true);
        const caller = yield* f.service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(f.started);
        expect(yield* f.service.status).toEqual({ platform: "darwin", running: false });
        yield* Deferred.succeed(f.result, mcp);
        expect(yield* Fiber.join(caller)).toEqual(Option.some(mcp));
        expect(yield* f.service.status).toEqual({ platform: "darwin", running: true });
        yield* f.setEnabled(false);
        yield* Deferred.await(f.stopped);
        expect(yield* f.service.status).toEqual({ platform: "darwin", running: false });
        expect(yield* f.service.acquire).toEqual(Option.none());
      }),
    ),
  );

  it.effect("reports a host start failure until the replacement is ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failure = new CuaDriver.CuaDriverStartError({
          binaryPath: "/driver",
          cause: new Error("native start failed"),
        });
        const restarting = yield* Deferred.make<void>();
        const ready = yield* Deferred.make<CuaDriverMcpConfiguration>();
        let attempts = 0;
        const service = yield* makeCuaDriver({
          enabled: Effect.succeed(true),
          changes: Stream.empty,
          createHost: Effect.sync(() => ({
            start:
              ++attempts === 1
                ? Effect.fail(failure)
                : Deferred.succeed(restarting, undefined).pipe(
                    Effect.andThen(Deferred.await(ready)),
                  ),
            stop: Effect.void,
            waitForExit: Effect.never,
          })),
        }).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        expect(yield* service.acquire).toEqual(Option.none());
        expect(yield* service.status).toEqual({
          platform: "win32",
          running: false,
          failure: failure.message,
        });
        const retry = yield* service.acquire.pipe(Effect.forkChild);
        yield* Deferred.await(restarting);
        expect(yield* service.status).toEqual({
          platform: "win32",
          running: false,
          failure: failure.message,
        });
        yield* Deferred.succeed(ready, mcp);
        expect(yield* Fiber.join(retry)).toEqual(Option.some(mcp));
        expect(yield* service.status).toEqual({ platform: "win32", running: true });
      }),
    ),
  );

  it.effect("remembers why the last start failed until a start succeeds", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let attempts = 0;
        const service = yield* makeCuaDriver({
          enabled: Effect.succeed(true),
          changes: Stream.empty,
          createHost: Effect.suspend(() => {
            attempts++;
            return attempts === 1
              ? Effect.fail(
                  new CuaDriver.CuaDriverDesktopUnavailableError({
                    requestId: "first",
                    detail: "T3 Code needs Accessibility and Screen Recording access.",
                  }),
                )
              : Effect.succeed({
                  start: Effect.succeed(mcp),
                  stop: Effect.void,
                  waitForExit: Effect.never,
                });
          }),
        });
        expect(yield* service.lastFailure).toEqual(Option.none());
        expect(yield* service.acquire).toEqual(Option.none());
        expect(yield* service.lastFailure).toEqual(
          Option.some("T3 Code needs Accessibility and Screen Recording access."),
        );
        expect(yield* service.acquire).toEqual(Option.some(mcp));
        expect(yield* service.lastFailure).toEqual(Option.none());
      }),
    ),
  );
});
