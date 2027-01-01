import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../app/DesktopLifecycle.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopShutdown from "../app/DesktopShutdown.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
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

const exitsWithStateDirOwned = ChildProcessSpawner.make(() =>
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
    readonly wslEnvironment?: DesktopWslEnvironment.DesktopWslEnvironmentTestStub;
    readonly backend?: Effect.Success<ReturnType<typeof makeFakeBackendProcess>>;
    readonly onErrorBox?: (title: string, content: string) => Effect.Effect<void>;
    readonly onMessageBox?: ElectronDialog.ElectronDialog["Service"]["showMessageBox"];
    readonly onQuit?: Effect.Effect<void>;
    readonly onRelaunch?: Effect.Effect<void>;
  } = {},
): Layer.Layer<DesktopBackendPool.DesktopBackendPool | DesktopAppSettings.DesktopAppSettings> {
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
        DesktopWslEnvironment.layerTest(options.wslEnvironment),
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
        Layer.mock(ElectronWindow.ElectronWindow, { main: Effect.succeedNone }),
        Layer.mock(ElectronTheme.ElectronTheme, {}),
        DesktopShutdown.layer,
        Layer.mock(DesktopLifecycle.DesktopLifecycle, {
          relaunch: () => options.onRelaunch ?? Effect.die("unexpected relaunch"),
        }),
        Layer.succeed(DesktopWindow.DesktopWindow, {
          createMain: Effect.die("unexpected window create"),
          ensureMain: Effect.die("unexpected window ensure"),
          revealOrCreateMain: Effect.die("unexpected window reveal"),
          activate: Effect.die("unexpected window activate"),
          createMainIfBackendReady: Effect.die("unexpected window create"),
          showConnectingSplash: Effect.void,
          handleBackendReady: () => options.onReady ?? Effect.void,
          handleBackendNotReady: Effect.void,
          flushMainWindowBounds: Effect.void,
          prepareCaptureReveal: Effect.void,
          activateForCapture: Effect.void,
          dispatchMenuAction: () => Effect.die("unexpected menu action"),
          dispatchSnapShotEvent: () => Effect.void,
          zoomMain: () => Effect.die("unexpected zoom"),
          allowThreadPopout: () => Effect.void,
          revealThreadPopout: () => Effect.void,
          threadPopout: () => Effect.succeedNone,
          workingThreadPopout: Effect.succeedNone,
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

const makeUpdateMarkerFixture = (
  options: {
    readonly marker?: boolean;
    readonly wslRun?: Pick<DesktopBackendStartConfig, "runningDistro" | "wslT3Home">;
  } = {},
) =>
  Effect.gen(function* () {
    const allowReady = yield* Deferred.make<void>();
    const runtimeChecked = yield* Deferred.make<void>();
    const markerRemoved = yield* Deferred.make<void>();
    const readyRuns = yield* Queue.unbounded<void>();
    let nextPid = 123;
    const wslMarkerActions = yield* Queue.unbounded<ReadonlyArray<string | null>>();
    const files = new Map(
      options.marker === false
        ? []
        : [[markerPath, JSON.stringify({ startedAt: 0, expiresAt: 60_000 })]],
    );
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
      ...options.wslRun,
    };
    const layer = layerPool(Ref.makeUnsafe("Local"), {
      config,
      wslEnvironment: {
        updateMarker: (distro, t3Home, action) =>
          Queue.offer(wslMarkerActions, [distro, t3Home, action]).pipe(Effect.asVoid),
      },
      fileSystem: {
        exists: (path) => Effect.succeed(files.has(path) || path === config.entryPath),
        readFileString: (path) =>
          path === markerPath && !files.has(path)
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "readFileString",
                  pathOrDescriptor: path,
                }),
              )
            : (path === runtimePath
                ? Deferred.succeed(runtimeChecked, undefined)
                : Effect.void
              ).pipe(Effect.andThen(Effect.sync(() => files.get(path) ?? ""))),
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
      config,
      files,
      removed,
      allowReady,
      readyRuns,
      runtimeChecked,
      markerRemoved,
      publishRuntime,
      wslMarkerActions,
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

  // A mounted-fallback WSL backend has no staged runtime id; its handoff must end all the same.
  const wslRun = { runningDistro: "Ubuntu", wslT3Home: "/home/me/.t3" };

  it.effect("ends the update handoff in a ready WSL backend's own T3 home", () =>
    Effect.gen(function* () {
      const fixture = yield* makeUpdateMarkerFixture({ wslRun });
      yield* Effect.gen(function* () {
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        yield* Deferred.succeed(fixture.allowReady, undefined);
        yield* Queue.take(fixture.readyRuns);
        assert.deepEqual(yield* Queue.take(fixture.wslMarkerActions), [
          "Ubuntu",
          "/home/me/.t3",
          "release",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("ends the update handoff for a WSL backend beside a Windows primary", () =>
    Effect.gen(function* () {
      const fixture = yield* makeUpdateMarkerFixture();
      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        const wsl = yield* pool.register({
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          label: Effect.succeed("WSL (Ubuntu)"),
          configResolve: Effect.succeed({ ...fixture.config, ...wslRun }),
        });
        yield* wsl.start;
        yield* (yield* pool.primary).start;
        yield* Deferred.succeed(fixture.allowReady, undefined);
        // Whichever backend is ready first, the distro's marker goes once both are.
        assert.deepEqual(yield* Queue.take(fixture.wslMarkerActions), [
          "Ubuntu",
          "/home/me/.t3",
          "release",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("keeps a later update's marker when a WSL backend becomes ready during it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeUpdateMarkerFixture();
      const wslReady = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        yield* (yield* pool.primary).start;
        yield* Deferred.succeed(fixture.allowReady, undefined);
        yield* Queue.take(fixture.readyRuns);
        yield* Deferred.await(fixture.runtimeChecked);
        // The launch followed an update. A second one now begins in the same session.
        yield* pool.beginUpdateHandoff;
        const wsl = yield* pool.register({
          id: DesktopBackendPool.BackendInstanceId("wsl:Ubuntu"),
          label: Effect.succeed("WSL (Ubuntu)"),
          configResolve: Effect.succeed({ ...fixture.config, ...wslRun }),
          onReady: () => Deferred.succeed(wslReady, undefined).pipe(Effect.asVoid),
        });
        yield* wsl.start;
        yield* Deferred.await(wslReady);
        yield* Effect.yieldNow;
        assert.strictEqual(yield* Queue.size(fixture.wslMarkerActions), 0);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("marks an update in a running WSL backend's own T3 home and unmarks a failed one", () =>
    Effect.gen(function* () {
      const fixture = yield* makeUpdateMarkerFixture({ wslRun, marker: false });
      yield* Effect.gen(function* () {
        const pool = yield* DesktopBackendPool.DesktopBackendPool;
        yield* (yield* pool.primary).start;
        yield* Deferred.succeed(fixture.allowReady, undefined);
        yield* Queue.take(fixture.readyRuns);
        yield* pool.beginUpdateHandoff;
        yield* pool.cancelUpdateHandoff;
        yield* pool.cancelUpdateHandoff;
        // A launch that follows no update ran nothing in the distro before the publish.
        assert.deepEqual(yield* Queue.takeAll(fixture.wslMarkerActions), [
          ["Ubuntu", "/home/me/.t3", "publish"],
          ["Ubuntu", "/home/me/.t3", "release"],
        ]);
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
            spawner: exitsWithStateDirOwned,
            onErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { choice: "Turn off and open", locked: true, recordedLate: true, outcome: "relaunch" },
    { choice: "Quit", locked: true, recordedLate: false, outcome: "quit" },
    { choice: null, locked: false, recordedLate: false, outcome: "uninstall advice" },
  ])(
    "a home owned by the background service (lock held: $locked, recorded late: $recordedLate) ends in $outcome",
    ({ choice, locked, recordedLate, outcome }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homeDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-desktop-pool-" });
        const stateDir = path.join(homeDirectory, "userdata");
        yield* fs.makeDirectory(stateDir);
        const recordOwner = fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          JSON.stringify({ pid: process.pid, port: 3773, serviceManaged: true }),
        );
        if (!recordedLate) yield* recordOwner;
        const lock = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
        yield* Effect.addFinalizer(() => Effect.sync(() => lock.close()));
        if (locked) lock.exec("BEGIN EXCLUSIVE;");

        const ownerRead = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<string>();
        const poolReady = yield* Deferred.make<DesktopBackendPool.DesktopBackendPool["Service"]>();
        yield* Effect.gen(function* () {
          const pool = yield* DesktopBackendPool.DesktopBackendPool;
          yield* Deferred.succeed(poolReady, pool);
          yield* (yield* pool.primary).start;
          if (recordedLate) {
            yield* Deferred.await(ownerRead);
            yield* recordOwner;
            yield* TestClock.adjust(Duration.seconds(1));
          }
          assert.equal(yield* Deferred.await(ended), outcome);
          const settings = yield* (yield* DesktopAppSettings.DesktopAppSettings).get;
          assert.equal(settings.localEnvironmentEnabled, outcome !== "relaunch");
        }).pipe(
          Effect.provide(
            layerPool(Ref.makeUnsafe("Local"), {
              homeDirectory,
              config: runningConfig,
              fileSystem: {
                exists: () => Effect.succeed(true),
                readFileString: (file) =>
                  fs
                    .readFileString(file)
                    .pipe(Effect.ensuring(Deferred.succeed(ownerRead, undefined))),
              },
              spawner: exitsWithStateDirOwned,
              onMessageBox: ({ buttons = [] }) =>
                Effect.gen(function* () {
                  assert.isNotNull(choice);
                  // Quitting stops the backend while the prompt is still open.
                  const pool = yield* Deferred.await(poolReady);
                  yield* (yield* pool.primary).stop();
                  return { response: buttons.indexOf(choice), checkboxChecked: false };
                }),
              onErrorBox: (_title, content) => {
                assert.include(content, `t3 service uninstall --base-dir "${homeDirectory}"`);
                return Deferred.succeed(ended, "uninstall advice").pipe(Effect.asVoid);
              },
              onQuit: Deferred.succeed(ended, "quit").pipe(Effect.asVoid),
              onRelaunch: Deferred.succeed(ended, "relaunch").pipe(Effect.asVoid),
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
