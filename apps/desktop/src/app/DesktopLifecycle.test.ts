import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopQuitUi from "../window/DesktopQuitUi.ts";
import * as DesktopTray from "../window/DesktopTray.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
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
    whenReady: Effect.void,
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
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

function layerQuitServices(
  quitUi: Partial<DesktopQuitUi.DesktopQuitUi["Service"]> = {},
  tray: Partial<DesktopTray.DesktopTray["Service"]> = {
    setWorkingAgents: () => Effect.succeed(false),
    configure: () => Effect.void,
  },
) {
  return Layer.mergeAll(
    Layer.mock(DesktopTray.DesktopTray, tray),
    Layer.mock(DesktopQuitUi.DesktopQuitUi, quitUi),
    Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, { onSimpleEvent: () => Effect.void }),
  );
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

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerQuitServices()),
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

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerQuitServices()),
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
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerQuitServices()),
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
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerQuitServices()),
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

  describe("quitting while agents work", () => {
    const setup = Effect.fn(function* (
      answer: Effect.Effect<DesktopQuitUi.QuitAnswer>,
      hideWindows: Effect.Effect<void> = Effect.void,
      dialogOpens: Effect.Effect<void> = Effect.void,
    ) {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const events: string[] = [];
      const record = (event: string) => Effect.sync(() => void events.push(event));
      const agentWork = yield* Ref.make<DesktopState.AgentWork>({
        ...DesktopState.NO_AGENT_WORK,
        working: 2,
      });
      let leaveBackground: Effect.Effect<void> = Effect.void;
      const requestQuit = () =>
        appListeners.get("before-quit")?.({ preventDefault: () => {} } as Electron.Event);
      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.sync(requestQuit))),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerQuitServices(
            {
              ask: (agents, onOpen) =>
                record(`ask ${agents}`).pipe(
                  Effect.andThen(dialogOpens),
                  Effect.andThen(Effect.sync(onOpen)),
                  Effect.andThen(answer),
                ),
              hideWindows: (isWanted) =>
                hideWindows.pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      if (isWanted()) events.push("hide");
                      return [];
                    }),
                  ),
                ),
              cancelLoneDialog: Effect.void,
              showWindows: () => record("show"),
              notifyFinished: (needsInput) => record(`notify ${needsInput}`),
            },
            {
              setWorkingAgents: (agents) => record(`tray ${agents}`).pipe(Effect.as(true)),
              configure: () => Effect.void,
            },
          ),
        ),
        Layer.provideMerge(layerElectronWindow(record("destroy"))),
        Layer.provideMerge(
          layerDesktopWindow({
            activate: Effect.suspend(() => leaveBackground).pipe(
              Effect.andThen(record("activate")),
            ),
          }),
        ),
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
      const services = yield* Layer.build(layer);
      const state = yield* Effect.provide(DesktopState.DesktopState, services);
      yield* Ref.set(state.agentWork, Ref.get(agentWork));
      const lifecycle = yield* Effect.provide(DesktopLifecycle.DesktopLifecycle, services);
      yield* lifecycle.register(Effect.succeed(false)).pipe(Effect.provide(services));
      leaveBackground = yield* Ref.get(state.leaveBackground);
      return { appListeners, events, agentWork, requestQuit };
    });

    it.effect("finishes in the background and quits once every agent is done", () =>
      Effect.gen(function* () {
        const { events, agentWork, requestQuit } = yield* setup(Effect.succeed("background"));
        requestQuit();
        assert.deepEqual(events, ["ask 2", "hide", "tray 2"]);

        yield* Ref.set(agentWork, { ...DesktopState.NO_AGENT_WORK, working: 1 });
        yield* TestClock.adjust("5 seconds");
        // One idle answer can be the gap before a parent agent reads its delegate's result.
        yield* Ref.set(agentWork, DesktopState.NO_AGENT_WORK);
        yield* TestClock.adjust("5 seconds");
        // A backend that is silent, or restarts and resumes its threads, is never done.
        yield* Ref.set(agentWork, { ...DesktopState.NO_AGENT_WORK, unknown: true });
        yield* TestClock.adjust("10 minutes");
        yield* Ref.set(agentWork, { ...DesktopState.NO_AGENT_WORK, starting: true });
        yield* TestClock.adjust("10 minutes");
        assert.deepEqual([...new Set(events)], ["ask 2", "hide", "tray 2", "tray 1", "tray 0"]);
        events.length = 0;

        yield* Ref.set(agentWork, { ...DesktopState.NO_AGENT_WORK, needsInput: 1 });
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(events, ["tray 0", "notify 1", "tray null", "destroy"]);
      }).pipe(Effect.scoped),
    );

    it.effect("asks when a backend does not say whether agents work", () =>
      Effect.gen(function* () {
        const { events, agentWork, requestQuit } = yield* setup(Effect.succeed("cancel"));
        yield* Ref.set(agentWork, { ...DesktopState.NO_AGENT_WORK, unknown: true });
        requestQuit();
        assert.deepEqual(events, ["ask 0", "activate"]);
      }).pipe(Effect.scoped),
    );

    it.effect("stays open when a window comes back before the agents finish", () =>
      Effect.gen(function* () {
        const { appListeners, events, agentWork, requestQuit } = yield* setup(
          Effect.succeed("background"),
        );
        let show = () => {};
        appListeners.get("browser-window-created")?.(
          {},
          {
            isVisible: () => true,
            on: (_event: string, listener: () => void) => {
              show = listener;
            },
          },
        );
        requestQuit();
        show();
        yield* Ref.set(agentWork, DesktopState.NO_AGENT_WORK);
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(events, ["ask 2", "hide", "tray 2", "show", "tray null"]);
      }).pipe(Effect.scoped),
    );

    it.effect("stays open when the app is opened while its windows are still being hidden", () =>
      Effect.gen(function* () {
        const leftFullScreen = yield* Deferred.make<void>();
        const { appListeners, events, agentWork, requestQuit } = yield* setup(
          Effect.succeed("background"),
          Deferred.await(leftFullScreen),
        );
        requestQuit();
        appListeners.get("activate")?.();
        yield* Deferred.succeed(leftFullScreen, undefined);
        yield* Ref.set(agentWork, DesktopState.NO_AGENT_WORK);
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(events, ["ask 2", "show", "tray null", "activate"]);
      }).pipe(Effect.scoped),
    );

    it.effect("stops the agents when quit is requested again during the dialog", () =>
      Effect.gen(function* () {
        const opened = yield* Deferred.make<void>();
        const { events, requestQuit } = yield* setup(
          Effect.never,
          Effect.void,
          Deferred.await(opened),
        );
        requestQuit();
        // Nobody has seen the dialog yet, so this is the same request.
        requestQuit();
        yield* Deferred.succeed(opened, undefined);
        yield* TestClock.adjust("1 second");
        assert.deepEqual(events, ["ask 2"]);
        requestQuit();
        assert.deepEqual(events, ["ask 2", "tray null", "destroy"]);
      }).pipe(Effect.scoped),
    );
  });
});
