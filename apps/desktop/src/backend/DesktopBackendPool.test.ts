import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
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

function layerPool(
  labelRef: Ref.Ref<string>,
  options: {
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
    readonly onErrorBox?: (title: string, content: string) => Effect.Effect<void>;
    readonly settings?: DesktopAppSettings.DesktopSettings;
  } = {},
): Layer.Layer<DesktopBackendPool.DesktopBackendPool | DesktopAppSettings.DesktopAppSettings> {
  return DesktopBackendPool.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        DesktopEnvironment.layer({
          dirname: "/repo/apps/desktop/src",
          homeDirectory: "/test-home",
          platform: "linux",
          processArch: "x64",
          appVersion: "1.2.3",
          appPath: "/repo",
          isPackaged: true,
          resourcesPath: "/missing/resources",
          runningUnderArm64Translation: false,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(Path.layer, DesktopConfig.layerTest({ T3CODE_HOME: "/test-home" })),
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
        DesktopAppSettings.layerTest(options.settings),
        DesktopState.layer,
        DesktopWslEnvironment.layerTest(),
        Layer.succeed(ElectronDialog.ElectronDialog, {
          pickFolder: () => Effect.die("unexpected folder picker"),
          pickFiles: () => Effect.die("unexpected file picker"),
          showMessageBox: () => Effect.die("unexpected message box"),
          showMessageBoxSync: () => Effect.die("unexpected message box"),
          showErrorBox: options.onErrorBox ?? (() => Effect.void),
        } satisfies ElectronDialog.ElectronDialog["Service"]),
        options.onErrorBox
          ? Layer.mock(ElectronApp.ElectronApp, { quit: Effect.void })
          : ElectronApp.layer,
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

// Each backend runs until its run is stopped, after the first `crashes` ones exit at once.
const makeRunningSpawner = (crashes = 0) => {
  let nextPid = 123;
  return ChildProcessSpawner.make(() =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const exit = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid);
      // Like the real spawner, closing the run's scope ends the process.
      yield* Effect.addFinalizer(() => exit);
      if (nextPid < 123 + crashes) {
        yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(1));
      }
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
  );
};

const markerPath = "/test-home/runtime/desktop-update-in-progress";
const runtimePath = "/test-home/userdata/server-runtime.json";

const makeUpdateMarkerFixture = () =>
  Effect.gen(function* () {
    const allowReady = yield* Deferred.make<void>();
    const runtimeChecked = yield* Deferred.make<void>();
    const markerRemoved = yield* Deferred.make<void>();
    const readyRuns = yield* Queue.unbounded<void>();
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
      spawner: makeRunningSpawner(),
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
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Effect.succeed(
                    ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                  ),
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
            ),
            onErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  it.effect("a WSL-only backend that keeps crashing falls back to Windows for this launch", () =>
    Effect.gen(function* () {
      const crashes = yield* Queue.unbounded<void>();
      yield* Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        yield* Queue.take(crashes);
        for (let restart = 0; restart < 3; restart += 1) {
          yield* TestClock.adjust(Duration.seconds(10));
          yield* Queue.take(crashes);
        }
        assert.isTrue((yield* settings.getPreferences).wslOnly);
        assert.isFalse((yield* settings.get).wslOnly);
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            settings: {
              ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
              wslBackendEnabled: true,
              wslDistro: "Ubuntu",
              wslOnly: true,
            },
            config: { ...runningConfig, runningDistro: "Ubuntu" },
            httpClient: HttpClient.make(() => Effect.never),
            spawner: ChildProcessSpawner.make(() =>
              Effect.succeed(
                ChildProcessSpawner.makeHandle({
                  pid: ChildProcessSpawner.ProcessId(123),
                  stdout: Stream.empty,
                  stderr: Stream.empty,
                  all: Stream.empty,
                  exitCode: Queue.offer(crashes, undefined).pipe(
                    Effect.as(ChildProcessSpawner.ExitCode(1)),
                  ),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(1),
                  }),
                  isRunning: Effect.succeed(false),
                  kill: () => Effect.void,
                  stdin: Sink.drain,
                  getInputFd: () => Sink.drain,
                  getOutputFd: () => Stream.empty,
                  unref: Effect.succeed(Effect.void),
                }),
              ),
            ),
          }),
        ),
      );
    }),
  );

  it.effect("a WSL-only backend that crashes once after slow preflights stays on WSL", () =>
    Effect.gen(function* () {
      let launches = 0;
      const launched = yield* Queue.unbounded<void>();
      const ready = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* (yield* (yield* DesktopBackendPool.DesktopBackendPool).primary).start;
        yield* Queue.take(launched);
        for (let restart = 0; restart < 3; restart += 1) {
          yield* TestClock.adjust(Duration.seconds(10));
          yield* Queue.take(launched);
        }
        yield* Deferred.await(ready);
        assert.isTrue((yield* settings.get).wslOnly);
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            settings: {
              ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
              wslBackendEnabled: true,
              wslDistro: "Ubuntu",
              wslOnly: true,
            },
            resolvePrimary: Effect.gen(function* () {
              launches += 1;
              yield* Queue.offer(launched, undefined);
              return launches <= 2
                ? {
                    ...runningConfig,
                    preflightFailure: Option.some({
                      reason: "wslpath timed out",
                      fatal: false,
                      retryLimit: 12,
                    }),
                  }
                : { ...runningConfig, runningDistro: "Ubuntu" };
            }),
            httpClient: HttpClient.make((request) =>
              launches < 4
                ? Effect.never
                : Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
                  ),
            ),
            spawner: makeRunningSpawner(1),
            onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { name: "stays on WSL when it answers in the second readiness window", answersAfter: 190 },
    { name: "is replaced by Windows when it never answers", answersAfter: Infinity },
  ])("a live WSL-only backend $name", ({ answersAfter }) =>
    Effect.gen(function* () {
      const launches = yield* Queue.unbounded<void>();
      const ready = yield* Deferred.make<void>();
      const errorBox = yield* Deferred.make<string>();
      const startedAt = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        const primary = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
        yield* primary.start;
        yield* Queue.take(launches);
        yield* TestClock.adjust(Duration.minutes(3));
        yield* TestClock.adjust(Duration.minutes(3));
        const answers = Number.isFinite(answersAfter);
        if (answers) {
          yield* Deferred.await(ready);
          assert.isFalse(yield* Deferred.isDone(errorBox));
          assert.isTrue(Option.isNone(yield* Queue.poll(launches)));
        } else {
          assert.include(yield* Deferred.await(errorBox), "did not become ready in time");
          yield* Queue.take(launches);
        }
        assert.isTrue((yield* settings.getPreferences).wslOnly);
        assert.equal((yield* settings.get).wslOnly, answers);
      }).pipe(
        Effect.provide(
          layerPool(Ref.makeUnsafe("WSL (Ubuntu)"), {
            settings: {
              ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
              wslBackendEnabled: true,
              wslDistro: "Ubuntu",
              wslOnly: true,
            },
            resolvePrimary: Queue.offer(launches, undefined).pipe(
              Effect.as({ ...runningConfig, runningDistro: "Ubuntu" }),
            ),
            httpClient: HttpClient.make((request) =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) =>
                  now - startedAt < answersAfter * 1000
                    ? Effect.never
                    : Effect.succeed(
                        HttpClientResponse.fromWeb(request, new Response(null, { status: 200 })),
                      ),
                ),
              ),
            ),
            spawner: makeRunningSpawner(),
            onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
            onErrorBox: (_title, content) =>
              Deferred.succeed(errorBox, content).pipe(Effect.asVoid),
          }),
        ),
      );
    }),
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
