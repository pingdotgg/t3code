import * as NodeSqlite from "node:sqlite";

import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import type { DesktopBackendStartConfig } from "./DesktopBackendManager.ts";

// These backends use synthetic PIDs; never spawn the native recovery worker against them.
vi.mock("./DesktopBackendRecoveryProcess.ts", () => ({
  make: () => ({ track: async () => undefined }),
}));

// Models the spawner's release for a backend that ignores SIGTERM, without OS signals.
const makeFakeBackendProcess = Effect.fn("test.makeFakeBackendProcess")(function* () {
  const started = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const signals = yield* Queue.unbounded<"SIGTERM" | "SIGKILL">();
  let running = false;
  const killWait = Duration.seconds(1);
  const exit = Effect.sync(() => {
    running = false;
  }).pipe(Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))), Effect.asVoid);
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") {
          return yield* Effect.die("Expected a standard backend command");
        }
        const terminateGrace = Duration.fromInputUnsafe(command.options.forceKillAfter ?? 0);
        running = true;
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* Queue.offer(signals, "SIGTERM");
            yield* Effect.sleep(terminateGrace);
            yield* Queue.offer(signals, "SIGKILL");
            yield* Effect.sleep(killWait);
            yield* exit;
          }),
        );
        yield* Deferred.succeed(started, undefined);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.empty,
          stderr: Stream.empty,
          all: Stream.empty,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          exitCode: Deferred.await(exited),
          exitStatus: Effect.map(Deferred.await(exited), (code) => ({
            _tag: "Exited",
            code,
          })),
          isRunning: Effect.sync(() => running),
          kill: () => exit,
          unref: Effect.succeed(Effect.void),
        });
      }),
    ),
  );
  return {
    layer,
    started: Deferred.await(started),
    signals,
    isRunning: Effect.sync(() => running),
    killWait,
  };
});

const runningConfig = {
  executablePath: "/electron",
  args: [],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3774,
    t3Home: "/tmp/t3",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3774"),
  captureOutput: false,
  preflightFailure: Option.none(),
} satisfies DesktopBackendStartConfig;

const exitsWithStateDirOwnedSpawner = ChildProcessSpawner.make(() =>
  Effect.succeed(
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(123),
      stdout: Stream.empty,
      stderr: Stream.empty,
      all: Stream.empty,
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED)),
      exitStatus: Effect.succeed({
        _tag: "Exited",
        code: ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
      }),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin: Sink.drain,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    }),
  ),
);

function layerPool(
  labelRef: Ref.Ref<string>,
  options: {
    readonly homeDirectory?: string;
    readonly config?: DesktopBackendStartConfig;
    readonly resolvePrimary?: Effect.Effect<DesktopBackendStartConfig>;
    readonly onMainContentsCommand?: (
      command: DesktopWindow.MainWindowContentsCommand,
    ) => Effect.Effect<void>;
    readonly fileSystem?: Partial<FileSystem.FileSystem>;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly httpClient?: HttpClient.HttpClient;
    readonly onReady?: Effect.Effect<void>;
    readonly backend?: Effect.Success<ReturnType<typeof makeFakeBackendProcess>>;
    readonly onMessageBox?: ElectronDialog.ElectronDialog["Service"]["showMessageBox"];
    readonly onErrorBox?: (title: string, content: string) => Effect.Effect<void>;
    readonly onCreateMainIfBackendReady?: Effect.Effect<void, DesktopWindow.DesktopWindowError>;
    readonly onQuit?: Effect.Effect<void>;
  } = {},
): Layer.Layer<
  | DesktopBackendPool.DesktopBackendPool
  | DesktopAppSettings.DesktopAppSettings
  | DesktopState.DesktopState
> {
  const homeDirectory = options.homeDirectory ?? "/test-home";
  return DesktopBackendPool.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory,
          platform: "linux",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ T3CODE_HOME: homeDirectory })),
          ),
          Layer.orDie,
        ),
        FileSystem.layerNoop(options.fileSystem ?? { exists: () => Effect.succeed(true) }),
        Path.layer,
        options.backend?.layer ??
          Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            options.spawner ??
              ChildProcessSpawner.make(() => Effect.die("unexpected child process spawn")),
          ),
        Layer.succeed(
          HttpClient.HttpClient,
          options.httpClient ??
            HttpClient.make((request) =>
              options.backend === undefined
                ? Effect.die("unexpected HTTP request")
                : Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
                  ),
            ),
        ),
        Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
          forInstance: () =>
            Effect.succeed({
              beginSession: () => Effect.void,
              writeOutputChunk: () => Effect.void,
              persistFailureSnapshot: () => Effect.void,
              persistFailure: () => Effect.void,
              discardSession: Effect.void,
            } satisfies DesktopObservability.DesktopBackendOutputLogShape),
        } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
        Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
          latest: Effect.succeedNone,
          changes: Stream.empty,
          encoded: Stream.empty,
          handleControlForSource: () => Effect.void,
          removeControlSource: () => Effect.void,
          publishUpdateReport: () => Effect.void,
          updateRequests: Stream.empty,
          updateCommits: Stream.empty,
          updateCancellations: Stream.empty,
        }),
        DesktopBrowserHost.layer,
        Layer.mock(NetService.NetService, {}),
        Layer.succeed(DesktopBackendConfiguration.DesktopBackendConfiguration, {
          resolvePrimary:
            options.resolvePrimary ??
            (options.config
              ? Effect.succeed(options.config)
              : Effect.die("unexpected primary config resolve")),
          resolvePrimaryLabel: Ref.get(labelRef),
          resolveWsl: () => Effect.die("unexpected WSL config resolve"),
          currentBootstrapToken: Effect.die("unexpected bootstrap token read"),
        } satisfies DesktopBackendConfiguration.DesktopBackendConfiguration["Service"]),
        DesktopAppSettings.layerTest(),
        DesktopState.layer,
        DesktopWslEnvironment.layerTest(),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          pickFiles: () => Effect.die("unexpected file picker"),
          showMessageBox: options.onMessageBox ?? (() => Effect.die("unexpected message box")),
          showMessageBoxSync: () => Effect.die("unexpected message box"),
          showErrorBox: options.onErrorBox ?? (() => Effect.void),
        } satisfies ElectronDialog.ElectronDialog["Service"]),
        options.onErrorBox || options.onQuit
          ? Layer.mock(ElectronApp.ElectronApp, { quit: options.onQuit ?? Effect.void })
          : ElectronApp.layer,
        Layer.mock(ElectronWindow.ElectronWindow, {
          main: Effect.succeedNone,
          reveal: () => Effect.void,
        }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected window create"),
          ensureMain: Effect.die("unexpected window ensure"),
          revealOrCreateMain: Effect.die("unexpected window reveal"),
          activate: Effect.die("unexpected window activate"),
          createMainIfBackendReady:
            options.onCreateMainIfBackendReady ?? Effect.die("unexpected window create"),
          showConnectingSplash: Effect.void,
          handleBackendReady: () => options.onReady ?? Effect.void,
          handleBackendNotReady: Effect.void,
          flushMainWindowBounds: Effect.void,
          prepareCaptureReveal: Effect.void,
          dispatchMenuAction: () => Effect.die("unexpected menu action"),
          dispatchSnapShotEvent: () => Effect.void,
          zoomMain: () => Effect.die("unexpected zoom"),
          allowThreadPopout: () => Effect.void,
          revealThreadPopout: () => Effect.void,
          threadPopout: () => Effect.succeedNone,
          runMainContentsCommand:
            options.onMainContentsCommand ?? (() => Effect.die("unexpected main contents command")),
          syncAppearance: Effect.void,
        } satisfies DesktopWindow.DesktopWindow["Service"]),
      ),
    ),
  );
}

const markerPath = "/test-home/runtime/desktop-update-in-progress";
const runtimePath = "/test-home/userdata/server-runtime.json";

const makeUpdateMarkerFixture = () =>
  Effect.gen(function* () {
    const allowReady = yield* Deferred.make<void>();
    const runtimeChecked = yield* Deferred.make<void>();
    const markerRemoved = yield* Deferred.make<void>();
    const readyRuns = yield* Queue.unbounded<void>();
    let nextPid = 123;
    const files = new Map([[markerPath, JSON.stringify({ startedAt: 0, expiresAt: 60_000 })]]);
    const removed: string[] = [];
    const config: DesktopBackendStartConfig = {
      executablePath: "/electron",
      args: [],
      entryPath: "/server/bin.mjs",
      cwd: "/server",
      env: {},
      bootstrap: {
        mode: "desktop",
        noBrowser: true,
        port: 3774,
        t3Home: "/test-home",
        host: "127.0.0.1",
        desktopBootstrapToken: "token",
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      },
      bootstrapDelivery: "fd3",
      extendEnv: true,
      httpBaseUrl: new URL("http://127.0.0.1:3774"),
      captureOutput: false,
      preflightFailure: Option.none(),
    };
    const layer = layerPool(Ref.makeUnsafe("Local"), {
      config,
      fileSystem: {
        exists: (path) => Effect.succeed(files.has(path) || path === config.entryPath),
        readFileString: (path) =>
          (path === runtimePath ? Deferred.succeed(runtimeChecked, undefined) : Effect.void).pipe(
            Effect.andThen(Effect.sync(() => files.get(path) ?? "")),
          ),
        remove: (path) =>
          Effect.sync(() => {
            removed.push(path);
            files.delete(path);
          }).pipe(
            Effect.andThen(
              path === markerPath ? Deferred.succeed(markerRemoved, undefined) : Effect.void,
            ),
            Effect.asVoid,
          ),
      },
      spawner: ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
            Effect.asVoid,
          );
          // Like the real spawner, closing the run's scope ends the process.
          yield* Effect.addFinalizer(() => exit);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(nextPid++),
            stdout: Stream.empty,
            stderr: Stream.empty,
            all: Stream.empty,
            exitCode: Deferred.await(exited),
            exitStatus: Effect.map(Deferred.await(exited), (code) => ({
              _tag: "Exited",
              code,
            })),
            isRunning: Effect.succeed(true),
            kill: () => exit,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      ),
      httpClient: HttpClient.make((request) =>
        Deferred.await(allowReady).pipe(
          Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))),
        ),
      ),
      onReady: Queue.offer(readyRuns, undefined).pipe(Effect.asVoid),
    });
    const publishRuntime = (pid: number) =>
      files.set(
        runtimePath,
        JSON.stringify({
          version: 1,
          pid,
          port: 3774,
          origin: "http://127.0.0.1:3774",
          startedAt: "2026-10-27T00:00:00.000Z",
        }),
      );
    return {
      layer,
      files,
      removed,
      allowReady,
      readyRuns,
      runtimeChecked,
      markerRemoved,
      publishRuntime,
    };
  });

describe("DesktopBackendPool", () => {
  it.effect(
    "keeps the update marker after HTTP readiness until the backend publishes its runtime",
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeUpdateMarkerFixture();
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          const primary = yield* pool.primary;
          yield* primary.start;
          yield* Deferred.succeed(fixture.allowReady, undefined);
          yield* Queue.take(fixture.readyRuns);
          assert.isTrue(
            fixture.files.has(markerPath),
            "a launcher could neither wait nor adopt between readiness and publication",
          );
          yield* Deferred.await(fixture.runtimeChecked);
          yield* TestClock.adjust(Duration.seconds(5));
          assert.isTrue(fixture.files.has(markerPath));
          fixture.publishRuntime(456);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(
            fixture.files.has(markerPath),
            "another process's runtime is not the replacement",
          );
          fixture.publishRuntime(123);
          yield* TestClock.adjust(Duration.seconds(1));
          yield* Deferred.await(fixture.markerRemoved);
          assert.deepEqual(fixture.removed, [markerPath]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("names the WSL distro's T3 home when a WSL primary finds it owned", () =>
    Effect.gen(function* () {
      const errorBox = yield* Deferred.make<string>();
      yield* Effect.gen(function* () {
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        const message = yield* Deferred.await(errorBox);
        assert.include(message, '--base-dir "/home/me/.t3"');
        assert.notInclude(message, "/test-home");
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            config: { ...runningConfig, runningDistro: "Ubuntu", wslT3Home: "/home/me/.t3" },
            fileSystem: {
              exists: () => Effect.succeed(true),
              readFileString: (path) => Effect.die(`read the desktop home's ${path}`),
            },
            spawner: exitsWithStateDirOwnedSpawner,
            onErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  const makeLockedServiceOwnedHome = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-pool-service-" });
    const stateDir = path.join(baseDir, "userdata");
    yield* fs.makeDirectory(stateDir);
    yield* fs.writeFileString(
      path.join(stateDir, "server-runtime.json"),
      JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true }),
    );
    const lock = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
    yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
    lock.exec("BEGIN EXCLUSIVE;");
    return { baseDir, fs };
  });

  const priorStartupFailure = {
    _tag: "Failing",
    kind: "generic",
    reason: "prior startup failure",
    output: "",
  } as const;

  it.effect.each(["Turn off and open", "Quit"] as const)(
    "offers to disable the local environment when a background service owns the home: %s",
    (choice) =>
      Effect.gen(function* () {
        const { baseDir, fs } = yield* makeLockedServiceOwnedHome;

        const done = yield* Deferred.make<void>();
        const secondaryInConfigResolve = yield* Deferred.make<void>();
        const releaseSecondaryConfig = yield* Deferred.make<void>();
        const wslId = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
        let poolRef: DesktopBackendPool.DesktopBackendPool["Service"] | undefined;
        let secondaryUnlistedBeforeReload = false;
        let reloaded = false;
        let opened = false;
        let quit = false;
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          poolRef = pool;
          const state = yield* DesktopState.DesktopState;
          yield* SubscriptionRef.set(state.primaryBackendStartup, priorStartupFailure);
          const secondary = yield* pool.register({
            id: wslId,
            label: Effect.succeed("WSL (Ubuntu)"),
            configResolve: Deferred.succeed(secondaryInConfigResolve, undefined).pipe(
              Effect.andThen(Deferred.await(releaseSecondaryConfig)),
              Effect.as({
                ...runningConfig,
                preflightFailure: Option.some({ reason: "WSL starting", fatal: false }),
              }),
            ),
          });
          // Hold secondary's mutex in configResolve to prove "Turn off and open" never stalls reload/open.
          const secondaryStartFiber = yield* Effect.forkChild(secondary.start);
          yield* Deferred.await(secondaryInConfigResolve);

          const primary = yield* pool.primary;
          yield* primary.start;
          yield* Deferred.await(done);
          if (choice === "Turn off and open") {
            yield* SubscriptionRef.changes(state.primaryBackendStartup).pipe(
              Stream.filter((startup) => startup._tag === "Ready"),
              Stream.runHead,
            );
          }

          const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
          const snapshot = yield* primary.snapshot;
          const startup = yield* SubscriptionRef.get(state.primaryBackendStartup);
          assert.equal(settings.localEnvironmentEnabled, choice === "Quit");
          assert.isFalse(snapshot.desiredRunning);
          assert.isFalse(snapshot.restartScheduled);
          assert.equal(reloaded, choice === "Turn off and open");
          assert.equal(opened, choice === "Turn off and open");
          assert.equal(quit, choice === "Quit");
          assert.equal(startup._tag, choice === "Turn off and open" ? "Ready" : "Failing");

          yield* Deferred.succeed(releaseSecondaryConfig, undefined);
          yield* Fiber.join(secondaryStartFiber);
          if (choice === "Turn off and open") {
            assert.isTrue(secondaryUnlistedBeforeReload);
            assert.isTrue(Option.isNone(yield* pool.get(wslId)));
            // Await completion of the background detach teardown cleanly without polling.
            yield* pool.unregister(wslId);
            const secondarySnapshot = yield* secondary.snapshot;
            assert.isFalse(secondarySnapshot.desiredRunning);
            assert.isFalse(secondarySnapshot.restartScheduled);
          } else {
            assert.isTrue(Option.isSome(yield* pool.get(wslId)));
          }
        }).pipe(
          Effect.provide(
            layerPool(Ref.makeUnsafe("Local"), {
              homeDirectory: baseDir,
              config: runningConfig,
              fileSystem: {
                exists: () => Effect.succeed(true),
                readFileString: (file) => fs.readFileString(file),
              },
              spawner: exitsWithStateDirOwnedSpawner,
              onMessageBox: ({ buttons = [] }) => {
                assert.include(buttons, choice);
                return Effect.succeed({
                  response: buttons.indexOf(choice),
                  checkboxChecked: false,
                });
              },
              onErrorBox: () => Effect.die("unexpected error box"),
              onMainContentsCommand: (command) =>
                Effect.gen(function* () {
                  if (command !== "reload") return;
                  reloaded = true;
                  if (poolRef !== undefined) {
                    const listed = yield* poolRef.list;
                    secondaryUnlistedBeforeReload =
                      Option.isNone(yield* poolRef.get(wslId)) &&
                      !listed.some((instance) => instance.id === wslId);
                  }
                }),
              onCreateMainIfBackendReady: Effect.sync(() => {
                opened = true;
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid),
              onQuit: Effect.sync(() => {
                quit = true;
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.asVoid),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "shows the uninstall error instead of turn-off prompt when a background service holds no ownership lock",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-pool-legacy-" });
        const stateDir = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(stateDir);
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true }),
        );

        const errorBox = yield* Deferred.make<string>();
        const quitCalled = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
          yield* primary.start;
          const message = yield* Deferred.await(errorBox);
          yield* Deferred.await(quitCalled);
          const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
          assert.include(message, `t3 service uninstall --base-dir "${baseDir}"`);
          assert.isTrue(settings.localEnvironmentEnabled);
        }).pipe(
          Effect.provide(
            layerPool(Ref.makeUnsafe("Local"), {
              homeDirectory: baseDir,
              config: runningConfig,
              fileSystem: {
                exists: () => Effect.succeed(true),
                readFileString: (file) => fs.readFileString(file),
              },
              spawner: exitsWithStateDirOwnedSpawner,
              onErrorBox: (_title, content) =>
                Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
              onQuit: Deferred.succeed(quitCalled, undefined).pipe(Effect.asVoid),
            }),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("unregister stops the registered instance", () =>
    Effect.gen(function* () {
      const id = DesktopBackendPool.BackendInstanceId("wsl:Ubuntu");
      const pool = yield* DesktopBackendPool.DesktopBackendPool;
      const instance = yield* pool.register({
        id,
        label: Effect.succeed("WSL (Ubuntu)"),
        configResolve: Effect.succeed({
          ...runningConfig,
          preflightFailure: Option.some({ reason: "WSL starting", fatal: false }),
        }),
      });
      yield* instance.start;
      assert.equal((yield* instance.snapshot).restartScheduled, true);

      yield* pool.unregister(id);

      const stopped = yield* instance.snapshot;
      assert.equal(stopped.desiredRunning, false);
      assert.equal(stopped.restartScheduled, false);
      assert.equal(Option.isNone(yield* pool.get(id)), true);
    }).pipe(Effect.provide(layerPool(Ref.makeUnsafe("Windows")))),
  );
});
