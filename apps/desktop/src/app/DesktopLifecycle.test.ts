import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
  whenReady: Effect.Effect<void> = Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(destroyAll: Effect.Effect<void> = Effect.void) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    activateForCapture: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    workingThreadPopout: Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer().pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
          assert.isFalse(yield* Ref.get(state.quitClosedWindows));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer().pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(destroyAll)),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const installing = yield* Ref.make(true);
          yield* lifecycle.register(Ref.get(installing));

          const event = { preventDefault: () => events.push("prevent") };
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(events, ["prevent"]);

          yield* Ref.set(installing, false);
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const beforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(beforeCleanup, ["prevent", "prevent", "flush", "destroy", "request"]);
          assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
          assert.deepEqual(events, [...beforeCleanup, "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer().pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3CODE://pair?token=spent",
          "t3code://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = DesktopLifecycle.layer().pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect.each(["darwin", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "reinstalls SIGINT and SIGTERM listeners after Electron is ready on %s",
    (platform) =>
      Effect.gen(function* () {
        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const appReady = yield* Deferred.make<void>();
        const shutdownRequested = yield* Deferred.make<void>();
        const allowShutdown = yield* Deferred.make<void>();
        const quitRequested = yield* Deferred.make<void>();
        const events: string[] = [];

        const quit = Effect.sync(() => {
          events.push("quit");
        }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
        const destroyAll = Effect.sync(() => {
          events.push("destroy");
        });
        const flushMainWindowBounds = Effect.sync(() => {
          events.push("flush");
        });
        const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
          request: Effect.sync(() => {
            events.push("request");
          }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
          awaitRequest: Deferred.await(shutdownRequested),
          markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
          awaitComplete: Deferred.await(allowShutdown),
          isComplete: Deferred.isDone(allowShutdown),
        });
        const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform,
          isDevelopment: false,
          appImagePath: Option.none(),
        } as DesktopEnvironment.DesktopEnvironment["Service"]);

        const layer = DesktopLifecycle.layer().pipe(
          Layer.provideMerge(
            layerElectronApp(
              appListeners,
              quit,
              () => Effect.void,
              () => Effect.void,
              Deferred.await(appReady),
            ),
          ),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow(destroyAll)),
          Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
          Layer.provideMerge(layerEnvironment),
          Layer.provideMerge(layerDesktopShutdown),
          Layer.provideMerge(DesktopState.layer),
        );

        const initialSigintCount = process.listenerCount("SIGINT");
        const initialSigtermCount = process.listenerCount("SIGTERM");
        const removeAllSpy = vi.spyOn(process, "removeAllListeners");
        try {
          yield* Effect.scoped(
            Effect.gen(function* () {
              const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
              yield* lifecycle.register(Effect.succeed(false));
              yield* lifecycle.takeOverSignals;

              const sigintBefore = process.rawListeners("SIGINT");
              const sigtermBefore = process.rawListeners("SIGTERM");
              assert.equal(sigintBefore.length, initialSigintCount + 1);
              assert.equal(sigtermBefore.length, initialSigtermCount + 1);
              assert.deepEqual(removeAllSpy.mock.calls, []);

              yield* Deferred.succeed(appReady, undefined);
              yield* Effect.yieldNow;

              assert.deepEqual(
                removeAllSpy.mock.calls.map(([event]) => event),
                ["SIGINT", "SIGTERM"],
              );
              assert.deepEqual(process.rawListeners("SIGINT"), sigintBefore);
              assert.deepEqual(process.rawListeners("SIGTERM"), sigtermBefore);

              const sigtermListener = process.listeners("SIGTERM").at(-1);
              assert.isDefined(sigtermListener);
              sigtermListener("SIGTERM");

              yield* Deferred.await(shutdownRequested);
              assert.deepEqual(events, ["flush", "destroy", "request"]);
              assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
              yield* Deferred.succeed(allowShutdown, undefined);
              yield* Deferred.await(quitRequested);
              assert.deepEqual(events, ["flush", "destroy", "request", "quit"]);
            }),
          ).pipe(Effect.provide(layer));
        } finally {
          removeAllSpy.mockRestore();
        }

        assert.equal(process.listenerCount("SIGINT"), initialSigintCount);
        assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount);
      }),
  );

  it.effect("interrupts the main fiber on startup signals and hands off on POSIX", () =>
    Effect.gen(function* () {
      const initialSigintCount = process.listenerCount("SIGINT");
      const initialSigtermCount = process.listenerCount("SIGTERM");

      // Signal during startup (even after lifecycle.register and Electron ready, before
      // takeOverSignals) interrupts the fiber and runs scope finalizers instead of hanging.
      const startupBlocked = yield* Deferred.make<void>();
      const startupFinalized = yield* Deferred.make<void>();
      const startupExit = yield* Deferred.make<number>();
      const startupMain = DesktopLifecycle.makeRunMain({
        exit: (code) => {
          Deferred.doneUnsafe(startupExit, Exit.succeed(code));
        },
      });
      const startupLayer = DesktopLifecycle.layer(startupMain.takeOverSignals).pipe(
        Layer.provideMerge(layerElectronApp(new Map())),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            isDevelopment: false,
            appImagePath: Option.none(),
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );
      startupMain.runMain(
        Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(startupFinalized, undefined).pipe(Effect.asVoid),
            );
            yield* lifecycle.register(Effect.succeed(false));
            yield* Deferred.succeed(startupBlocked, undefined);
            return yield* Effect.never;
          }),
        ).pipe(Effect.provide(startupLayer)),
      );
      yield* Deferred.await(startupBlocked);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount + 1);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount + 1);
      process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      yield* Deferred.await(startupFinalized);
      assert.equal(yield* Deferred.await(startupExit), 130);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount);

      // On POSIX, DesktopLifecycle takes over SIGINT/SIGTERM once startup finishes while
      // keeping the runner's listeners installed through backend-stop finalizers.
      const posixMain = DesktopLifecycle.makeRunMain({
        exit: (code) => {
          throw new Error(`unexpected process exit ${code}`);
        },
      });
      const posixRegistered = yield* Deferred.make<void>();
      const posixBackendStopStarted = yield* Deferred.make<void>();
      const posixReleaseBackendStop = yield* Deferred.make<void>();
      const posixQuit = yield* Deferred.make<void>();
      const posixFinalized = yield* Deferred.make<void>();
      const posixFiberDone = yield* Deferred.make<void>();
      const posixEvents: string[] = [];
      const posixExitCodes: number[] = [];
      const posixLayer = DesktopLifecycle.layer(posixMain.takeOverSignals).pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.sync(() => {
              posixEvents.push("quit");
            }).pipe(Effect.andThen(Deferred.succeed(posixQuit, undefined)), Effect.asVoid),
            (code) =>
              Effect.sync(() => {
                posixExitCodes.push(code);
              }),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              posixEvents.push("destroy");
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            isDevelopment: false,
            appImagePath: Option.none(),
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );
      posixMain.runMain(
        Effect.scoped(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(posixBackendStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(posixReleaseBackendStop)),
                Effect.andThen(
                  Effect.sync(() => {
                    posixEvents.push("finalizer");
                  }),
                ),
                Effect.andThen(shutdown.markComplete),
                Effect.andThen(Deferred.succeed(posixFinalized, undefined)),
                Effect.asVoid,
              ),
            );
            yield* lifecycle.register(Effect.succeed(false));
            yield* lifecycle.takeOverSignals;
            yield* Deferred.succeed(posixRegistered, undefined);
            yield* shutdown.awaitRequest;
          }),
        ).pipe(
          Effect.provide(posixLayer),
          Effect.ensuring(Deferred.succeed(posixFiberDone, undefined)),
        ),
      );
      yield* Deferred.await(posixRegistered);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount + 1);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount + 1);
      process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      yield* Deferred.await(posixBackendStopStarted);
      // Lifecycle's scope finalizers have already run, yet signal handlers must stay active.
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount + 1);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount + 1);
      process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      process.listeners("SIGINT").at(-1)?.("SIGINT");
      assert.deepEqual(posixExitCodes, []);
      yield* Deferred.succeed(posixReleaseBackendStop, undefined);
      yield* Deferred.await(posixFinalized);
      yield* Deferred.await(posixQuit);
      yield* Deferred.await(posixFiberDone);
      yield* Effect.yieldNow;
      assert.deepEqual(posixEvents, ["destroy", "finalizer", "quit"]);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount);
    }),
  );

  it.effect("keeps signal handlers and the stall escape active during backend stop", () =>
    Effect.gen(function* () {
      const initialSigintCount = process.listenerCount("SIGINT");
      const initialSigtermCount = process.listenerCount("SIGTERM");
      const testClock = yield* Clock.Clock;
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const registered = yield* Deferred.make<void>();
      const backendStopStarted = yield* Deferred.make<void>();
      const releaseBackendStop = yield* Deferred.make<void>();
      const stalledExit = yield* Deferred.make<number>();
      const fiberDone = yield* Deferred.make<void>();
      const exitCodes: number[] = [];

      const desktopMain = DesktopLifecycle.makeRunMain({
        exit: (code) => {
          throw new Error(`unexpected process exit ${code}`);
        },
      });
      const layer = DesktopLifecycle.layer(desktopMain.takeOverSignals).pipe(
        Layer.provideMerge(
          layerElectronApp(appListeners, Effect.void, (code) =>
            Effect.sync(() => {
              exitCodes.push(code);
            }).pipe(Effect.andThen(Deferred.succeed(stalledExit, code)), Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            isDevelopment: false,
            appImagePath: Option.none(),
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      desktopMain.runMain(
        Effect.scoped(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* Effect.addFinalizer(() =>
              Deferred.succeed(backendStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseBackendStop)),
                Effect.andThen(shutdown.markComplete),
              ),
            );
            yield* lifecycle.register(Effect.succeed(false));
            yield* lifecycle.takeOverSignals;
            yield* Deferred.succeed(registered, undefined);
            yield* shutdown.awaitRequest;
          }),
        ).pipe(
          Effect.provide(layer),
          Effect.provideService(Clock.Clock, testClock),
          Effect.ensuring(Deferred.succeed(fiberDone, undefined)),
        ),
      );

      yield* Deferred.await(registered);
      let prevented = false;
      appListeners.get("before-quit")?.({
        preventDefault: () => {
          prevented = true;
        },
      } as Electron.Event);
      assert.isTrue(prevented);
      yield* Deferred.await(backendStopStarted);

      assert.equal(process.listenerCount("SIGINT"), initialSigintCount + 1);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount + 1);

      yield* TestClock.adjust("9999 millis");
      process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      yield* Effect.yieldNow;
      assert.deepEqual(exitCodes, []);

      yield* TestClock.adjust("1 millis");
      process.listeners("SIGTERM").at(-1)?.("SIGTERM");
      assert.equal(yield* Deferred.await(stalledExit), 0);

      yield* Deferred.succeed(releaseBackendStop, undefined);
      yield* Deferred.await(fiberDone);
      yield* Effect.yieldNow;
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount);
    }),
  );

  it.effect("keeps runner signal interruption active on win32", () =>
    Effect.gen(function* () {
      const initialSigintCount = process.listenerCount("SIGINT");
      const initialSigtermCount = process.listenerCount("SIGTERM");
      const winExit = yield* Deferred.make<number>();
      const winRegistered = yield* Deferred.make<void>();
      const winFinalized = yield* Deferred.make<void>();
      const winMain = DesktopLifecycle.makeRunMain({
        exit: (code) => {
          Deferred.doneUnsafe(winExit, Exit.succeed(code));
        },
      });
      const winLayer = DesktopLifecycle.layer(winMain.takeOverSignals).pipe(
        Layer.provideMerge(layerElectronApp(new Map())),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "win32",
            isDevelopment: false,
            appImagePath: Option.none(),
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );
      winMain.runMain(
        Effect.scoped(
          Effect.gen(function* () {
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* Effect.addFinalizer(() =>
              shutdown.markComplete.pipe(
                Effect.andThen(Deferred.succeed(winFinalized, undefined)),
                Effect.asVoid,
              ),
            );
            yield* lifecycle.register(Effect.succeed(false));
            yield* lifecycle.takeOverSignals;
            yield* Deferred.succeed(winRegistered, undefined);
            yield* shutdown.awaitRequest;
          }),
        ).pipe(Effect.provide(winLayer)),
      );
      yield* Deferred.await(winRegistered);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount + 1);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount + 1);
      process.listeners("SIGINT").at(-1)?.("SIGINT");
      yield* Deferred.await(winFinalized);
      assert.equal(yield* Deferred.await(winExit), 130);
      assert.equal(process.listenerCount("SIGINT"), initialSigintCount);
      assert.equal(process.listenerCount("SIGTERM"), initialSigtermCount);
    }),
  );
});
