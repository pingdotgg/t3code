import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import {
  DESKTOP_ACTIVE_RUNS_PATH,
  isValidDesktopActiveRunsToken,
} from "@t3tools/shared/desktopBootstrapToken";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import type * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronTray from "../electron/ElectronTray.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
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
    name: Effect.succeed("T3 Code"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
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
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

function execSqlite(dbPath: string, sql: string): void {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

describe("DesktopLifecycle", () => {
  it.effect.each(["darwin"] satisfies ReadonlyArray<NodeJS.Platform>)(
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
          yield* lifecycle.register;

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
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = DesktopLifecycle.layer.pipe(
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
          yield* lifecycle.register;

          const event = { preventDefault: () => undefined } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const eventsBeforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(eventsBeforeCleanup, ["flush", "destroy", "request"]);
          assert.deepEqual(events, ["flush", "destroy", "request", "quit"]);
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
          yield* lifecycle.register;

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

  it.effect(
    "keeps the app alive in tray when a managed WSL backend reports active runs and quits once idle",
    () =>
      Effect.gen(function* () {
        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const trayShown = yield* Deferred.make<void>();
        const quitRequested = yield* Deferred.make<void>();
        const activeRef = yield* Ref.make(true);
        const requests: Array<{
          readonly url: string;
          readonly authorization: string | undefined;
        }> = [];
        let quitCount = 0;

        const wslInstance: DesktopBackendPool.DesktopBackendInstance = {
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          label: Effect.succeed("WSL (Ubuntu)"),
          start: Effect.void,
          stop: () => Effect.void,
          currentConfig: Effect.succeedSome({
            httpBaseUrl: new URL("http://172.27.0.99:3774"),
            runningDistro: "Ubuntu",
            bootstrap: { desktopBootstrapSecret: "wsl-launch-secret" },
          } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(42),
            restartAttempt: 0,
            restartScheduled: false,
          }),
          waitForReady: () => Effect.succeed(true),
        };

        const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
          platform: "win32",
          isDevelopment: false,
          baseDir: undefined,
          stateDir: undefined,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

        const layerTray = Layer.succeed(ElectronTray.ElectronTray, {
          show: () => Deferred.succeed(trayShown, undefined).pipe(Effect.asVoid),
          destroy: Effect.void,
        });

        const layerHttpClient = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Ref.get(activeRef).pipe(
              Effect.map((active) => {
                requests.push({
                  url: request.url,
                  authorization: request.headers.authorization,
                });
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ active }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                );
              }),
            ),
          ),
        );

        const layer = DesktopLifecycle.layer.pipe(
          Layer.provideMerge(
            layerElectronApp(
              appListeners,
              Effect.sync(() => {
                quitCount += 1;
              }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid),
            ),
          ),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow()),
          Layer.provideMerge(layerDesktopWindow()),
          Layer.provideMerge(layerEnvironment),
          Layer.provideMerge(layerTray),
          Layer.provideMerge(DesktopBackendPool.layerTest([wslInstance])),
          Layer.provideMerge(layerHttpClient),
          Layer.provideMerge(NodeCrypto.layerMac),
          Layer.provideMerge(DesktopShutdown.layer),
          Layer.provideMerge(DesktopState.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;

            appListeners.get("window-all-closed")?.();
            yield* Deferred.await(trayShown);
            assert.equal(quitCount, 0);
            assert.equal(requests.length, 1);
            assert.equal(requests[0]?.url, `http://172.27.0.99:3774${DESKTOP_ACTIVE_RUNS_PATH}`);
            const token = requests[0]?.authorization?.replace(/^Bearer /, "") ?? "";
            assert.isTrue(
              yield* isValidDesktopActiveRunsToken(
                "wsl-launch-secret",
                token,
                yield* Clock.currentTimeMillis,
              ),
            );

            yield* Ref.set(activeRef, false);
            appListeners.get("window-all-closed")?.();
            yield* Deferred.await(quitRequested);
            assert.equal(quitCount, 1);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect(
    "keeps the app alive in tray when remote HTTP or local SQLite probes return unknown state",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lifecycle-corrupt-" });
        yield* fs.writeFileString(path.join(stateDir, "statev2.sqlite"), "not a sqlite database");

        // 1. Remote WSL backend returning HTTP 503 stays alive in tray rather than quitting.
        {
          const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
          const trayShown = yield* Deferred.make<void>();
          let quitCount = 0;

          const wslInstance: DesktopBackendPool.DesktopBackendInstance = {
            id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
            label: Effect.succeed("WSL (Ubuntu)"),
            start: Effect.void,
            stop: () => Effect.void,
            currentConfig: Effect.succeedSome({
              httpBaseUrl: new URL("http://172.27.0.99:3774"),
              runningDistro: "Ubuntu",
              bootstrap: { desktopBootstrapSecret: "wsl-launch-secret" },
            } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
            snapshot: Effect.succeed({
              desiredRunning: true,
              ready: true,
              activePid: Option.some(42),
              restartAttempt: 0,
              restartScheduled: false,
            }),
            waitForReady: () => Effect.succeed(true),
          };

          const layer = DesktopLifecycle.layer.pipe(
            Layer.provideMerge(
              layerElectronApp(
                appListeners,
                Effect.sync(() => {
                  quitCount += 1;
                }),
              ),
            ),
            Layer.provideMerge(layerElectronTheme),
            Layer.provideMerge(layerElectronWindow()),
            Layer.provideMerge(layerDesktopWindow()),
            Layer.provideMerge(
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                platform: "win32",
                isDevelopment: false,
                appImagePath: Option.none(),
                baseDir: undefined,
                stateDir: undefined,
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            ),
            Layer.provideMerge(
              Layer.succeed(ElectronTray.ElectronTray, {
                show: () => Deferred.succeed(trayShown, undefined).pipe(Effect.asVoid),
                destroy: Effect.void,
              }),
            ),
            Layer.provideMerge(DesktopBackendPool.layerTest([wslInstance])),
            Layer.provideMerge(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
                  ),
                ),
              ),
            ),
            Layer.provideMerge(NodeCrypto.layerMac),
            Layer.provideMerge(DesktopShutdown.layer),
            Layer.provideMerge(DesktopState.layer),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
              yield* lifecycle.register;
              appListeners.get("window-all-closed")?.();
              yield* Deferred.await(trayShown);
              assert.equal(quitCount, 0);
            }),
          ).pipe(Effect.provide(layer));
        }

        // 2. Unreadable/corrupt local SQLite database stays alive in tray rather than quitting.
        {
          const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
          const trayShown = yield* Deferred.make<void>();
          let quitCount = 0;

          const layer = DesktopLifecycle.layer.pipe(
            Layer.provideMerge(
              layerElectronApp(
                appListeners,
                Effect.sync(() => {
                  quitCount += 1;
                }),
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
                baseDir: stateDir,
                stateDir,
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            ),
            Layer.provideMerge(
              Layer.succeed(ElectronTray.ElectronTray, {
                show: () => Deferred.succeed(trayShown, undefined).pipe(Effect.asVoid),
                destroy: Effect.void,
              }),
            ),
            Layer.provideMerge(DesktopShutdown.layer),
            Layer.provideMerge(DesktopState.layer),
          );

          yield* Effect.scoped(
            Effect.gen(function* () {
              const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
              yield* lifecycle.register;
              appListeners.get("window-all-closed")?.();
              yield* Deferred.await(trayShown);
              assert.equal(quitCount, 0);
            }),
          ).pipe(Effect.provide(layer));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "suppresses stale tray creation after a window opens and keeps the tray alive until a window is created",
    () =>
      Effect.gen(function* () {
        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const iconPathsStarted = yield* Deferred.make<void>();
        const releaseIconPaths = yield* Deferred.make<void>();
        const iconPathsResumed = yield* Deferred.make<void>();
        const secondTrayShown = yield* Deferred.make<ElectronTray.ElectronTrayConfig>();
        let trayShowCount = 0;
        let trayDestroyCount = 0;
        let activateCount = 0;

        const wslInstance: DesktopBackendPool.DesktopBackendInstance = {
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          label: Effect.succeed("WSL (Ubuntu)"),
          start: Effect.void,
          stop: () => Effect.void,
          currentConfig: Effect.succeedSome({
            httpBaseUrl: new URL("http://172.27.0.99:3774"),
            runningDistro: "Ubuntu",
            bootstrap: { desktopBootstrapSecret: "wsl-launch-secret" },
          } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(42),
            restartAttempt: 0,
            restartScheduled: false,
          }),
          waitForReady: () => Effect.succeed(true),
        };

        let iconCall = 0;
        const layerAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.suspend(() => {
            iconCall += 1;
            if (iconCall === 1) {
              return Deferred.succeed(iconPathsStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseIconPaths)),
                Effect.andThen(Deferred.succeed(iconPathsResumed, undefined)),
                Effect.as({
                  ico: Option.none(),
                  icns: Option.none(),
                  png: Option.some("/icon.png"),
                }),
              );
            }
            return Effect.succeed({
              ico: Option.none(),
              icns: Option.none(),
              png: Option.some("/icon.png"),
            });
          }),
          resolveResourcePath: () => Effect.succeedNone,
        });

        const layerTray = Layer.succeed(ElectronTray.ElectronTray, {
          show: (config) =>
            Effect.sync(() => {
              trayShowCount += 1;
            }).pipe(Effect.andThen(Deferred.succeed(secondTrayShown, config)), Effect.asVoid),
          destroy: Effect.sync(() => {
            trayDestroyCount += 1;
          }),
        });

        const layerHttpClient = Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ active: true }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              ),
            ),
          ),
        );

        const layer = DesktopLifecycle.layer.pipe(
          Layer.provideMerge(layerElectronApp(appListeners)),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow()),
          Layer.provideMerge(
            layerDesktopWindow({
              activate: Effect.sync(() => {
                activateCount += 1;
              }),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "linux",
              isDevelopment: false,
              appImagePath: Option.none(),
              baseDir: undefined,
              stateDir: undefined,
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          Layer.provideMerge(layerAssets),
          Layer.provideMerge(layerTray),
          Layer.provideMerge(DesktopBackendPool.layerTest([wslInstance])),
          Layer.provideMerge(layerHttpClient),
          Layer.provideMerge(NodeCrypto.layerMac),
          Layer.provideMerge(DesktopShutdown.layer),
          Layer.provideMerge(DesktopState.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;

            // A window created while tray icon paths are resolving cancels showing the stale tray.
            appListeners.get("window-all-closed")?.();
            yield* Deferred.await(iconPathsStarted);
            appListeners.get("browser-window-created")?.();
            yield* Deferred.succeed(releaseIconPaths, undefined);
            yield* Deferred.await(iconPathsResumed);
            yield* Effect.yieldNow;
            assert.equal(trayShowCount, 0);

            // Once the tray is shown, clicking it or activating without creating a window keeps it alive.
            const destroysBeforeTray = trayDestroyCount;
            appListeners.get("window-all-closed")?.();
            const trayConfig = yield* Deferred.await(secondTrayShown);
            assert.equal(trayShowCount, 1);

            trayConfig.onClick();
            trayConfig.menu[0]?.click?.();
            appListeners.get("activate")?.();
            yield* Effect.yieldNow;
            assert.equal(activateCount, 3);
            assert.equal(trayDestroyCount, destroysBeforeTray);

            // Creating a browser window owns tray teardown.
            appListeners.get("browser-window-created")?.();
            yield* Effect.yieldNow;
            assert.equal(trayDestroyCount, destroysBeforeTray + 1);
          }),
        ).pipe(Effect.provide(layer));
      }),
  );

  it.effect("restores the main window when background tray creation fails", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const activated = yield* Deferred.make<void>();
      let quitCount = 0;

      const wslInstance: DesktopBackendPool.DesktopBackendInstance = {
        id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
        label: Effect.succeed("WSL (Ubuntu)"),
        start: Effect.void,
        stop: () => Effect.void,
        currentConfig: Effect.succeedSome({
          httpBaseUrl: new URL("http://172.27.0.99:3774"),
          runningDistro: "Ubuntu",
          bootstrap: { desktopBootstrapSecret: "wsl-launch-secret" },
        } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
        snapshot: Effect.succeed({
          desiredRunning: true,
          ready: true,
          activePid: Option.some(42),
          restartAttempt: 0,
          restartScheduled: false,
        }),
        waitForReady: () => Effect.succeed(true),
      };

      const layer = DesktopLifecycle.layer.pipe(
        Layer.provideMerge(
          layerElectronApp(
            appListeners,
            Effect.sync(() => {
              quitCount += 1;
            }),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(
          layerDesktopWindow({
            activate: Deferred.succeed(activated, undefined).pipe(Effect.asVoid),
          }),
        ),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            isDevelopment: false,
            appImagePath: Option.none(),
            baseDir: undefined,
            stateDir: undefined,
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(
          Layer.succeed(ElectronTray.ElectronTray, {
            show: () =>
              Effect.fail(new ElectronTray.ElectronTrayError({ cause: new Error("no tray") })),
            destroy: Effect.void,
          }),
        ),
        Layer.provideMerge(DesktopBackendPool.layerTest([wslInstance])),
        Layer.provideMerge(
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify({ active: true }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              ),
            ),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layerMac),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register;
          appListeners.get("window-all-closed")?.();
          yield* Deferred.await(activated);
          assert.equal(quitCount, 0);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "re-probes local active runs after awaiting remote backend probes before quitting",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lifecycle-reprobe-" });
        const dbPath = path.join(stateDir, "statev2.sqlite");
        yield* Effect.sync(() =>
          execSqlite(
            dbPath,
            "CREATE TABLE orchestration_v2_projection_runs (id TEXT PRIMARY KEY, status TEXT NOT NULL)",
          ),
        );

        const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
        const remoteProbeStarted = yield* Deferred.make<void>();
        const releaseRemoteProbe = yield* Deferred.make<void>();
        const trayShown = yield* Deferred.make<void>();
        let quitCount = 0;

        const hostInstance: DesktopBackendPool.DesktopBackendInstance = {
          id: DesktopBackendPool.BackendInstanceId("host"),
          label: Effect.succeed("Host"),
          start: Effect.void,
          stop: () => Effect.void,
          currentConfig: Effect.succeedSome({
            httpBaseUrl: new URL("http://127.0.0.1:3773"),
            bootstrap: { t3Home: stateDir, desktopBootstrapSecret: "host-secret" },
          } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(11),
            restartAttempt: 0,
            restartScheduled: false,
          }),
          waitForReady: () => Effect.succeed(true),
        };

        const wslInstance: DesktopBackendPool.DesktopBackendInstance = {
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          label: Effect.succeed("WSL (Ubuntu)"),
          start: Effect.void,
          stop: () => Effect.void,
          currentConfig: Effect.succeedSome({
            httpBaseUrl: new URL("http://172.27.0.99:3774"),
            runningDistro: "Ubuntu",
            bootstrap: { desktopBootstrapSecret: "wsl-launch-secret" },
          } as unknown as DesktopBackendManager.DesktopBackendStartConfig),
          snapshot: Effect.succeed({
            desiredRunning: true,
            ready: true,
            activePid: Option.some(42),
            restartAttempt: 0,
            restartScheduled: false,
          }),
          waitForReady: () => Effect.succeed(true),
        };

        const layer = DesktopLifecycle.layer.pipe(
          Layer.provideMerge(
            layerElectronApp(
              appListeners,
              Effect.sync(() => {
                quitCount += 1;
              }),
            ),
          ),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow()),
          Layer.provideMerge(layerDesktopWindow()),
          Layer.provideMerge(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "win32",
              isDevelopment: false,
              appImagePath: Option.none(),
              baseDir: stateDir,
              stateDir,
            } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          Layer.provideMerge(
            Layer.succeed(ElectronTray.ElectronTray, {
              show: () => Deferred.succeed(trayShown, undefined).pipe(Effect.asVoid),
              destroy: Effect.void,
            }),
          ),
          Layer.provideMerge(DesktopBackendPool.layerTest([hostInstance, wslInstance])),
          Layer.provideMerge(
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) =>
                Deferred.succeed(remoteProbeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseRemoteProbe)),
                  Effect.as(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(JSON.stringify({ active: false }), {
                        status: 200,
                        headers: { "content-type": "application/json" },
                      }),
                    ),
                  ),
                ),
              ),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layerMac),
          Layer.provideMerge(DesktopShutdown.layer),
          Layer.provideMerge(DesktopState.layer),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
            yield* lifecycle.register;

            appListeners.get("window-all-closed")?.();
            yield* Deferred.await(remoteProbeStarted);

            // A local run starts while the remote WSL HTTP probe is still awaiting a response.
            yield* Effect.sync(() =>
              execSqlite(
                dbPath,
                "INSERT INTO orchestration_v2_projection_runs (id, status) VALUES ('run-1', 'running')",
              ),
            );
            yield* Deferred.succeed(releaseRemoteProbe, undefined);

            yield* Deferred.await(trayShown);
            assert.equal(quitCount, 0);
          }),
        ).pipe(Effect.provide(layer));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
