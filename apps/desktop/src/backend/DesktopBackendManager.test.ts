import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE, SERVER_EXIT_CODE_MANAGED_POLICY, SERVER_EXIT_CODE_STATE_DIR_OWNED, DesktopBackendBootstrap, type DesktopBackendBootstrap as DesktopBackendBootstrapValue } from "@t2code/contracts/desktopBootstrap";
import { DesktopTelemetryControlMessage } from "@t2code/contracts/resourceTelemetry";
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE, SERVER_EXIT_CODE_MANAGED_POLICY, SERVER_EXIT_CODE_STATE_DIR_OWNED, DesktopBackendBootstrap, type DesktopBackendBootstrap as DesktopBackendBootstrapValue, DesktopTelemetryControlMessage } from "@t2code/contracts";
import { DATABASE_MIGRATION_PROGRESS_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE, DATABASE_MIGRATIONS_STARTED_MESSAGE } from "@t2code/shared/databaseMigrationLog";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DesktopBackendManager from "./DesktopBackendManager.ts";
import * as DesktopObservability from "../app/DesktopObservability.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as NetService from "@t2code/shared/Net";
import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";

const decodeDesktopBackendBootstrap = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendBootstrap),
);
const encodeDesktopTelemetryControl = Schema.encodeSync(
  Schema.fromJsonString(DesktopTelemetryControlMessage),
);

const baseConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  executablePath: "/electron",
  args: ["/server/bin.mjs", "--bootstrap-fd", "3"],
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3772,
    t2Home: "/tmp/t2",
    host: "127.0.0.1",
    desktopBootstrapToken: "token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopTelemetryFd: 4,
    desktopTelemetryControlFd: 5,
  },
  bootstrapDelivery: "fd3",
  extendEnv: true,
  httpBaseUrl: new URL("http://127.0.0.1:3772"),
  captureOutput: true,
  preflightFailure: Option.none(),
};

const configWithObservability: DesktopBackendBootstrapValue = {
  ...baseConfig.bootstrap,
  tailscaleServeEnabled: true,
  desktopTelemetryFd: 4,
  otlpTracesUrl: "http://127.0.0.1:4318/v1/traces",
};

const readyLine = encodeDesktopTelemetryControl({ version: 1, type: "serverReady" });
const readyControlChannel: ChildProcessSpawner.ChildProcessHandle["getOutputFd"] = (fd) =>
  fd === 5 ? Stream.encodeText(Stream.make(`${readyLine}\n`)) : Stream.empty;

// WSL backends get their bootstrap on stdin and have no control channel, so readiness is polled.
const { desktopTelemetryControlFd: _controlFd, ...pollingBootstrap } = baseConfig.bootstrap;
const pollingConfig: DesktopBackendManager.DesktopBackendStartConfig = {
  ...baseConfig,
  bootstrap: pollingBootstrap,
  bootstrapDelivery: "stdin",
};

function makeProcess(options?: {
  readonly stdout?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
  readonly kill?: ChildProcessSpawner.ChildProcessHandle["kill"];
  readonly getOutputFd?: ChildProcessSpawner.ChildProcessHandle["getOutputFd"];
}): ChildProcessSpawner.ChildProcessHandle {
  const exitCode = options?.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: options?.stdout ?? Stream.empty,
    stderr: options?.stderr ?? Stream.empty,
    all: Stream.merge(options?.stdout ?? Stream.empty, options?.stderr ?? Stream.empty),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: options?.kill ?? (() => Effect.void),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: options?.getOutputFd ?? readyControlChannel,
    unref: Effect.succeed(Effect.void),
  });
}

function responseForRequest(
  request: HttpClientRequest.HttpClientRequest,
  status: number,
): HttpClientResponse.HttpClientResponse {
  return HttpClientResponse.fromWeb(request, new Response(null, { status }));
}

function layerHttpClient(
  handler: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) {
  return Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );
}

const layerHealthyHttpClient = layerHttpClient((request) =>
  Effect.succeed(responseForRequest(request, 200)),
);

function decodeBootstrap(raw: string) {
  return decodeDesktopBackendBootstrap(raw);
}

interface MakeInstanceInput {
  readonly spawnerLayer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly httpClientLayer?: Layer.Layer<HttpClient.HttpClient>;
  readonly backendOutputLog?: Partial<DesktopObservability.DesktopBackendOutputLogShape>;
  readonly onReady?: Effect.Effect<void>;
  readonly onShutdown?: Effect.Effect<void>;
  readonly onStateDirOwned?: Effect.Effect<void>;
  readonly onMigrationProgress?: (
    progress: { current: number; total: number } | null,
  ) => Effect.Effect<void>;
  readonly onStartupFailure?: (
    failure: DesktopBackendManager.BackendStartupFailure,
  ) => Effect.Effect<void>;
  readonly onPreflightFailed?: (
    failure: DesktopBackendManager.PreflightFailure,
  ) => Effect.Effect<boolean>;
  readonly config?: DesktopBackendManager.DesktopBackendStartConfig;
  readonly configResolve?: Effect.Effect<
    DesktopBackendManager.DesktopBackendStartConfig,
    PlatformError.PlatformError
  >;
  readonly desktopTelemetryStream?: Stream.Stream<Uint8Array>;
  readonly desktopTelemetryPublisher?: Partial<
    DesktopTelemetryPublisher.DesktopTelemetryPublisher["Service"]
  >;
  readonly pruneRuntimes?: (distro: string | null, runtimeId: string) => Effect.Effect<void>;
}

function makeTestInstance(input: MakeInstanceInput) {
  const stubLog: DesktopObservability.DesktopBackendOutputLogShape = {
    beginSession: () => Effect.void,
    writeOutputChunk: () => Effect.void,
    persistFailureSnapshot: () => Effect.void,
    persistFailure: () => Effect.void,
    discardSession: Effect.void,
    ...input.backendOutputLog,
  };
  const layerServices = Layer.mergeAll(
    FileSystem.layerNoop({
      exists: () => Effect.succeed(true),
    }),
    input.spawnerLayer,
    input.httpClientLayer ?? layerHealthyHttpClient,
    Layer.mock(NetService.NetService, {}),
    Layer.succeed(DesktopObservability.DesktopBackendOutputLogFactory, {
      forInstance: () => Effect.succeed(stubLog),
    } satisfies DesktopObservability.DesktopBackendOutputLogFactory["Service"]),
    Layer.succeed(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {
      latest: Effect.succeedNone,
      changes: Stream.empty,
      encoded: input.desktopTelemetryStream ?? Stream.empty,
      handleControlForSource: () => Effect.void,
      removeControlSource: () => Effect.void,
      publishUpdateReport: () => Effect.void,
      updateRequests: Stream.empty,
      updateCommits: Stream.empty,
      updateCancellations: Stream.empty,
      ...input.desktopTelemetryPublisher,
    }),
    DesktopBrowserHost.layer,
    DesktopWslEnvironment.layerTest(
      input.pruneRuntimes === undefined ? {} : { pruneRuntimes: input.pruneRuntimes },
    ),
  );

  const instance = DesktopBackendManager.makeBackendInstance({
    id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
    label: Effect.succeed("Windows"),
    configResolve: input.configResolve ?? Effect.succeed(input.config ?? baseConfig),
    ...(input.onReady ? { onReady: () => input.onReady! } : {}),
    ...(input.onShutdown ? { onShutdown: () => input.onShutdown! } : {}),
    ...(input.onStateDirOwned ? { onStateDirOwned: () => input.onStateDirOwned! } : {}),
    ...(input.onPreflightFailed ? { onPreflightFailed: input.onPreflightFailed } : {}),
    ...(input.onStartupFailure ? { onStartupFailure: input.onStartupFailure } : {}),
    ...(input.onMigrationProgress ? { onMigrationProgress: input.onMigrationProgress } : {}),
  });

  return instance.pipe(Effect.provide(layerServices));
}

describe("DesktopBackendManager", () => {
  it.effect("notifies readiness waiters on HTTP readiness and stop without clock advancement", () =>
    Effect.gen(function* () {
      const probe = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: pollingConfig,
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(exit),
                  kill: () =>
                    Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
                }),
              ),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Deferred.succeed(probe, undefined).pipe(
              Effect.andThen(Deferred.await(ready)),
              Effect.as(HttpClientResponse.fromWeb(request, new Response("{}"))),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* Deferred.await(probe);
      const waiter = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* Deferred.succeed(ready, undefined);
      assert.isTrue(yield* Fiber.join(waiter));
      yield* instance.stop();
      assert.isFalse(yield* instance.waitForReady(Duration.seconds(15)));
    }),
  );

  it.effect("a polled backend is ready only once its listener answers as this launch", () =>
    Effect.gen(function* () {
      const answersAsLaunch = yield* Ref.make(false);
      const probedUrls = yield* Ref.make<ReadonlyArray<string>>([]);
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: {
          ...pollingConfig,
          readinessProbe: Effect.succeed({
            path: "/launch-proof?challenge=abc",
            accept: (body: string) => Effect.succeed(body === "proof-for-abc"),
          }),
        },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        httpClientLayer: layerHttpClient((request) =>
          Ref.update(probedUrls, (urls) => [...urls, request.url]).pipe(
            Effect.andThen(Ref.get(answersAsLaunch)),
            Effect.map((asLaunch) =>
              HttpClientResponse.fromWeb(
                request,
                new Response(asLaunch ? "proof-for-abc" : "{}", { status: 200 }),
              ),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(5));

      assert.isFalse(yield* Deferred.isDone(ready));
      assert.isFalse((yield* instance.snapshot).ready);
      assert.deepStrictEqual(
        [...new Set(yield* Ref.get(probedUrls))],
        ["http://127.0.0.1:3772/launch-proof?challenge=abc"],
      );

      yield* Ref.set(answersAsLaunch, true);
      yield* TestClock.adjust(Duration.seconds(1));

      assert.isTrue(yield* Deferred.isDone(ready));
      yield* instance.stop();
    }),
  );

  it.effect("notices a WSL backend soon after it listens despite slow refused connects", () =>
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        config: { ...pollingConfig, httpBaseUrl: new URL("http://172.20.84.98:3772") },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.acquireRelease(
              Effect.succeed(makeProcess({ exitCode: Deferred.await(exit) })),
              () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)),
            ),
          ),
        ),
        // Before the server listens at 300 ms, each refused connect takes a second to fail.
        httpClientLayer: layerHttpClient((request) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              now < 300
                ? Effect.sleep(Duration.seconds(1)).pipe(
                    Effect.as(responseForRequest(request, 503)),
                  )
                : Effect.succeed(responseForRequest(request, 200)),
            ),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.millis(600));

      assert.isTrue(yield* Deferred.isDone(ready));
      yield* instance.stop();
    }),
  );

  it.effect("spawns the backend with fd3 bootstrap and fd4 telemetry", () =>
    Effect.gen(function* () {
      let spawnedCommand: ChildProcess.Command | undefined;
      let bootstrapJson = "";
      let telemetryJson = "";
      let readyCount = 0;
      const ready = yield* Deferred.make<void>();
      const exited = yield* Queue.unbounded<void>();

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            spawnedCommand = command;
            if (command._tag === "StandardCommand") {
              const fd3 = command.options.additionalFds?.fd3;
              if (typeof fd3 === "object" && fd3.type === "input" && fd3.stream) {
                bootstrapJson = yield* fd3.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
              const fd4 = command.options.additionalFds?.fd4;
              if (typeof fd4 === "object" && fd4.type === "input" && fd4.stream) {
                telemetryJson = yield* fd4.stream.pipe(Stream.decodeText(), Stream.mkString);
              }
            }

            return makeProcess({
              exitCode: Deferred.await(ready).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        config: {
          ...baseConfig,
          bootstrap: configWithObservability,
        },
        spawnerLayer: layerSpawner,
        desktopTelemetryStream: Stream.encodeText(
          Stream.make('{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n'),
        ),
        onReady: Effect.sync(() => {
          readyCount += 1;
        }).pipe(Effect.andThen(Deferred.succeed(ready, void 0)), Effect.asVoid),
        backendOutputLog: {
          persistFailure: () => Queue.offer(exited, void 0).pipe(Effect.asVoid),
        },
      });

      yield* instance.start;
      yield* Queue.take(exited);

      assert.equal(readyCount, 1);
      assert.isDefined(spawnedCommand);
      if (spawnedCommand._tag !== "StandardCommand") {
        throw new Error("Expected backend to spawn a standard command.");
      }

      assert.equal(spawnedCommand.command, "/electron");
      assert.deepEqual(spawnedCommand.args, ["/server/bin.mjs", "--bootstrap-fd", "3"]);
      assert.equal(spawnedCommand.options.cwd, "/server");
      assert.equal(spawnedCommand.options.extendEnv, true);
      assert.equal(spawnedCommand.options.stdout, "pipe");
      assert.equal(spawnedCommand.options.stderr, "pipe");
      assert.equal(spawnedCommand.options.killSignal, "SIGTERM");
      assert.isDefined(spawnedCommand.options.forceKillAfter);
      assert.include(spawnedCommand.options.additionalFds?.fd4, { type: "input" });
      assert.include(spawnedCommand.options.additionalFds?.fd5, { type: "output" });
      assert.equal(
        Duration.toMillis(Duration.fromInputUnsafe(spawnedCommand.options.forceKillAfter)),
        5_000,
      );

      assert.deepEqual(yield* decodeBootstrap(bootstrapJson), configWithObservability);
      assert.equal(
        telemetryJson,
        '{"version":1,"type":"desktopTelemetryHello","electronPid":123}\n',
      );
    }),
  );

  it.effect("reports child exit before waiting for trailing output to drain", () =>
    Effect.gen(function* () {
      const exitObserved = yield* Deferred.make<void>();
      const finishOutputDrain = yield* Deferred.make<void>();
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              stdout: Stream.fromEffect(
                Deferred.await(finishOutputDrain).pipe(
                  Effect.as(new TextEncoder().encode("trailing output\n")),
                ),
              ),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            }),
          ),
        ),
      );

      const runFiber = yield* DesktopBackendManager.runBackendProcess({
        ...baseConfig,
        desktopTelemetryStream: Stream.empty,
        onExitObserved: () => Deferred.succeed(exitObserved, void 0).pipe(Effect.asVoid),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerSpawner,
            layerHealthyHttpClient,
            Layer.mock(NetService.NetService, {}),
          ),
        ),
        Effect.forkChild,
      );

      yield* Deferred.await(exitObserved);
      assert.isUndefined(runFiber.pollUnsafe());

      yield* Deferred.succeed(finishOutputDrain, void 0);
      assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 1);
    }),
  );

  it.effect("publishes the WSL backend on Windows Tailscale once loopback forwarding is up", () =>
    Effect.gen(function* () {
      const backendExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const published = yield* Deferred.make<void>();
      const loopbackProbed = yield* Ref.make(false);
      const firstLoopbackProbe = yield* Deferred.make<void>();
      const forwarding = yield* Ref.make(false);
      const activeTarget = yield* Ref.make<string | null>(null);
      const serveStatus = Ref.get(activeTarget).pipe(
        Effect.map((proxy) =>
          proxy === null
            ? "{}"
            : JSON.stringify({
                TCP: { "8443": { HTTPS: true } },
                Web: { "windows.example.ts.net:8443": { Handlers: { "/": { Proxy: proxy } } } },
              }),
        ),
      );
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          assert.isTrue(ChildProcess.isStandardCommand(command));
          if (!ChildProcess.isStandardCommand(command)) return yield* Effect.die(command);
          if (command.command === "wsl.exe") {
            return makeProcess({ exitCode: Deferred.await(backendExit) });
          }
          assert.equal(command.command, "tailscale.exe");
          const args = command.args;
          let stdout = "";
          if (args[0] === "status") {
            stdout =
              '{"BackendState":"Running","Self":{"DNSName":"windows.example.ts.net.","TailscaleIPs":[],"CapMap":{"https":null}}}';
          } else if (args[1] === "status") {
            stdout = yield* serveStatus;
          } else if (args[args.length - 1] === "off") {
            assert.deepEqual(args, ["serve", "--https=8443", "--set-path=/", "off"]);
            yield* Ref.set(activeTarget, null);
          } else {
            assert.isTrue(yield* Ref.get(loopbackProbed));
            assert.deepEqual(args, ["serve", "--bg", "--https=8443", "http://127.0.0.1:3772"]);
            yield* Ref.set(activeTarget, "http://127.0.0.1:3772");
            yield* Deferred.succeed(published, undefined);
          }
          return makeProcess({ stdout: Stream.encodeText(Stream.make(stdout)) });
        }),
      );
      const httpClientLayer = layerHttpClient((request) =>
        Effect.gen(function* () {
          const url = new URL(request.url);
          if (url.pathname === "/launch-proof") {
            if (url.hostname === "127.0.0.1") {
              yield* Deferred.succeed(firstLoopbackProbe, undefined);
              if (!(yield* Ref.get(forwarding))) {
                return HttpClientResponse.fromWeb(request, new Response("wrong launch"));
              }
              yield* Ref.set(loopbackProbed, true);
            }
            return HttpClientResponse.fromWeb(request, new Response("current launch"));
          }
          if (url.protocol === "https:") {
            assert.equal(url.origin, "https://windows.example.ts.net:8443");
            if ((yield* Ref.get(activeTarget)) !== "http://127.0.0.1:3772") {
              return responseForRequest(request, 502);
            }
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              environmentId: "wsl-backend",
              label: "WSL backend",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.1.9",
              capabilities: { repositoryIdentity: true },
            }),
          );
        }),
      );
      const services = Layer.mergeAll(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.mock(NetService.NetService, {
          hasListenerOnHost: (port) => Effect.succeed(port === 3772),
        }),
        httpClientLayer,
      );
      yield* Effect.gen(function* () {
        const backend = yield* DesktopBackendManager.runBackendProcess({
          ...pollingConfig,
          executablePath: "wsl.exe",
          httpBaseUrl: new URL("http://172.27.0.99:3772"),
          readinessProbe: Effect.succeed({
            path: "/launch-proof",
            accept: (body) => Effect.succeed(body === "current launch"),
          }),
          hostTailscaleServe: { tailscaleServeEnabled: true, tailscaleServePort: 8443 },
          desktopTelemetryStream: Stream.empty,
        }).pipe(Effect.scoped, Effect.forkChild);
        yield* Deferred.await(firstLoopbackProbe);
        yield* TestClock.adjust(Duration.seconds(11));
        assert.isFalse(yield* Deferred.isDone(published));
        yield* Ref.set(forwarding, true);
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Deferred.await(published);
        const endpoints = yield* resolveTailscaleAdvertisedEndpoints({
          networkInterfaces: {},
          port: 3772,
          serveEnabled: true,
          servePort: 8443,
        });
        assert.deepEqual(
          endpoints.map(({ httpBaseUrl, status }) => [httpBaseUrl, status]),
          [["https://windows.example.ts.net:8443/", "available"]],
        );
        yield* Deferred.succeed(backendExit, ChildProcessSpawner.ExitCode(0));
        yield* Fiber.join(backend);
        assert.isNull(yield* Ref.get(activeTarget));
      }).pipe(Effect.provide(services));
    }),
  );

  it.effect("a backend with a control channel is ready only once it says so there", () =>
    Effect.gen(function* () {
      const announce = yield* Deferred.make<void>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                getOutputFd: (fd) =>
                  fd === 5
                    ? Stream.fromEffect(Deferred.await(announce)).pipe(
                        Stream.flatMap(() => readyControlChannel(fd)),
                      )
                    : Stream.empty,
                exitCode: Deferred.await(exit),
                kill: () =>
                  Deferred.succeed(exit, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
              }),
            ),
          ),
        ),
        // An HTTP answer on the port is not the backend's own ready signal.
        httpClientLayer: layerHealthyHttpClient,
      });

      yield* instance.start;
      const early = yield* instance.waitForReady(Duration.seconds(15)).pipe(Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(15));
      assert.isFalse(yield* Fiber.join(early));

      yield* Deferred.succeed(announce, undefined);
      assert.isTrue(yield* instance.waitForReady(Duration.seconds(15)));
    }).pipe(Effect.scoped),
  );

  it.effect("continues routing desktop telemetry control messages after an invalid line", () =>
    Effect.gen(function* () {
      const handled = yield* Deferred.make<boolean>();
      const controlMessage = encodeDesktopTelemetryControl({
        version: 1,
        type: "setDiagnosticsDemand",
        enabled: true,
      });
      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            makeProcess({
              getOutputFd: (fd) =>
                fd === 5
                  ? Stream.encodeText(Stream.make(`not-json\n${controlMessage}\n`))
                  : Stream.empty,
              exitCode: Deferred.await(handled).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        ),
      );
      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        desktopTelemetryPublisher: {
          handleControlForSource: (_sourceId, message) =>
            message.type === "setDiagnosticsDemand"
              ? Deferred.succeed(handled, message.enabled).pipe(Effect.asVoid)
              : Effect.void,
        },
      });

      yield* instance.start;
      assert.isTrue(yield* Deferred.await(handled));
    }),
  );

  it.effect("drains trailing child output before persisting an unexpected exit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const persistedOutput = yield* Deferred.make<ReadonlyArray<string>>();
        const outputDrainStarted = yield* Deferred.make<void>();
        const outputChunks = yield* Ref.make<Array<string>>([]);
        const layerSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                stdout: Stream.fromEffect(
                  Deferred.succeed(outputDrainStarted, void 0).pipe(
                    Effect.andThen(Effect.sleep(Duration.seconds(1))),
                    Effect.as(new TextEncoder().encode("trailing output\n")),
                  ),
                ),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
              }),
            ),
          ),
        );
        const instance = yield* makeTestInstance({
          spawnerLayer: layerSpawner,
          httpClientLayer: layerHttpClient(() => Effect.never),
          backendOutputLog: {
            writeOutputChunk: (_streamName, chunk) =>
              Ref.update(outputChunks, (current) => [...current, new TextDecoder().decode(chunk)]),
            persistFailure: () =>
              Ref.get(outputChunks).pipe(
                Effect.flatMap((chunks) => Deferred.succeed(persistedOutput, chunks)),
                Effect.asVoid,
              ),
          },
        });

        yield* instance.start;
        yield* Deferred.await(outputDrainStarted);
        yield* TestClock.adjust(Duration.seconds(1));

        assert.deepEqual(yield* Deferred.await(persistedOutput), ["trailing output\n"]);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("retries HTTP readiness before reporting the backend ready", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requestUrls: Array<string> = [];
        const prunedRuntimes: Array<[string | null, string]> = [];
        const statuses = [503, 200];
        let readyCount = 0;
        const firstRequest = yield* Deferred.make<void>();
        const backendReady = yield* Deferred.make<void>();
        const processExit = yield* Deferred.make<void>();
        const pruneComplete = yield* Deferred.make<void>();
        const exited = yield* Queue.unbounded<void>();

        const layerSpawner = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.succeed(
              makeProcess({
                exitCode: Deferred.await(processExit).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              }),
            ),
          ),
        );

        const instance = yield* makeTestInstance({
          spawnerLayer: layerSpawner,
          config: {
            ...pollingConfig,
            runningDistro: "Ubuntu",
            wslRuntimeId: "1.2.3-x64",
          },
          pruneRuntimes: (distro, runtimeId) =>
            Effect.sync(() => {
              prunedRuntimes.push([distro, runtimeId]);
            }).pipe(Effect.andThen(Deferred.succeed(pruneComplete, void 0)), Effect.asVoid),
          httpClientLayer: layerHttpClient((request) =>
            Effect.gen(function* () {
              const status = statuses.shift();
              assert.isDefined(status);
              requestUrls.push(request.url);
              yield* Deferred.succeed(firstRequest, void 0);
              return responseForRequest(request, status);
            }),
          ),
          onReady: Effect.sync(() => {
            readyCount += 1;
          }).pipe(Effect.andThen(Deferred.succeed(backendReady, void 0)), Effect.asVoid),
          backendOutputLog: {
            persistFailure: () => Queue.offer(exited, void 0).pipe(Effect.asVoid),
          },
        });

        yield* instance.start;
        yield* Deferred.await(firstRequest);

        assert.equal(readyCount, 0);
        assert.deepEqual(prunedRuntimes, []);
        assert.deepEqual(requestUrls, ["http://127.0.0.1:3772/.well-known/t2/environment"]);

        yield* TestClock.adjust(Duration.millis(100));
        yield* Deferred.await(backendReady);
        yield* Deferred.await(pruneComplete);
        yield* Deferred.succeed(processExit, void 0);
        yield* Queue.take(exited);

        assert.equal(readyCount, 1);
        assert.deepEqual(prunedRuntimes, [["Ubuntu", "1.2.3-x64"]]);
        assert.deepEqual(requestUrls, [
          "http://127.0.0.1:3772/.well-known/t2/environment",
          "http://127.0.0.1:3772/.well-known/t2/environment",
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect(
    "re-probes readiness after the first budget expires while the backend is still alive",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const requestUrls: Array<string> = [];
          let requestCount = 0;
          let readyCount = 0;
          let readinessTimeoutCount = 0;
          const firstProbe = yield* Deferred.make<void>();
          const childExit = yield* Deferred.make<void>();

          const layerSpawner = Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  exitCode: Deferred.await(childExit).pipe(
                    Effect.as(ChildProcessSpawner.ExitCode(0)),
                  ),
                }),
              ),
            ),
          );

          const layerHttp = layerHttpClient((request) =>
            Effect.gen(function* () {
              requestCount += 1;
              requestUrls.push(request.url);
              yield* Deferred.succeed(firstProbe, void 0);
              return responseForRequest(request, requestCount <= 2 ? 503 : 200);
            }),
          );

          const runFiber = yield* DesktopBackendManager.runBackendProcess({
            ...pollingConfig,
            desktopTelemetryStream: Stream.empty,
            readinessTimeout: Duration.millis(50),
            onReady: () =>
              Effect.sync(() => {
                readyCount += 1;
              }),
            onReadinessFailure: () =>
              Effect.sync(() => {
                readinessTimeoutCount += 1;
              }),
          }).pipe(
            Effect.provide(
              Layer.mergeAll(layerSpawner, layerHttp, Layer.mock(NetService.NetService, {})),
            ),
            Effect.forkChild,
          );

          yield* Deferred.await(firstProbe);
          assert.equal(readyCount, 0);
          assert.equal(readinessTimeoutCount, 0);

          yield* TestClock.adjust(Duration.millis(50));
          assert.equal(readinessTimeoutCount, 1);
          assert.equal(readyCount, 0);

          yield* TestClock.adjust(Duration.millis(100));
          assert.equal(readinessTimeoutCount, 2);
          assert.equal(readyCount, 1);
          assert.equal(requestUrls.length, 3);

          yield* Deferred.succeed(childExit, void 0);
          assert.equal((yield* Fiber.join(runFiber)).code.pipe(Option.getOrUndefined), 0);
        }).pipe(Effect.provide(TestClock.layer())),
      ),
  );

  it.effect("stops the scoped process with output still pending", () =>
    Effect.gen(function* () {
      let startCount = 0;
      let closedCount = 0;
      const closed = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      const startedPids = yield* Queue.unbounded<number>();
      const ready = yield* Deferred.make<void>();
      const backendReadyFlag = yield* Ref.make(false);
      let shutdownCount = 0;
      let persistedFailureCount = 0;
      let discardedSessionCount = 0;
      let removedTelemetrySources = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            startCount += 1;
            yield* Queue.offer(startedPids, 123);
            const close = Deferred.succeed(teardownStarted, undefined).pipe(
              Effect.andThen(Deferred.await(finishTeardown)),
              Effect.andThen(
                Effect.sync(() => {
                  closedCount += 1;
                }),
              ),
              Effect.andThen(Deferred.succeed(closed, void 0)),
              Effect.asVoid,
            );

            yield* Scope.addFinalizer(scope, close);

            return makeProcess({
              stdout: Stream.never,
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              kill: () => close,
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        onReady: Ref.set(backendReadyFlag, true).pipe(
          Effect.andThen(Deferred.succeed(ready, void 0)),
          Effect.asVoid,
        ),
        onShutdown: Ref.set(backendReadyFlag, false).pipe(
          Effect.andThen(
            Effect.sync(() => {
              shutdownCount += 1;
            }),
          ),
        ),
        backendOutputLog: {
          persistFailure: () =>
            Effect.sync(() => {
              persistedFailureCount += 1;
            }),
          discardSession: Effect.sync(() => {
            discardedSessionCount += 1;
          }),
        },
        desktopTelemetryPublisher: {
          removeControlSource: () =>
            Effect.sync(() => {
              removedTelemetrySources += 1;
            }),
        },
      });
      assert.isTrue(Option.isNone(yield* instance.currentConfig));

      yield* instance.start;
      assert.equal(yield* Queue.take(startedPids), 123);
      yield* Deferred.await(ready);
      assert.isTrue(yield* Ref.get(backendReadyFlag));
      assert.deepEqual(yield* instance.currentConfig, Option.some(baseConfig));

      const runningSnapshot = yield* instance.snapshot;
      assert.equal(runningSnapshot.ready, true);
      assert.deepEqual(runningSnapshot.activePid, Option.some(123));

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      assert.equal(startCount, 1);
      assert.equal(closedCount, 1);
      assert.equal(persistedFailureCount, 0);
      assert.equal(discardedSessionCount, 1);
      assert.equal(removedTelemetrySources, 1);

      const stoppedSnapshot = yield* instance.snapshot;
      assert.isFalse(yield* Ref.get(backendReadyFlag));
      assert.equal(shutdownCount, 1);
      assert.equal(stoppedSnapshot.desiredRunning, false);
      assert.equal(stoppedSnapshot.ready, false);
      assert.equal(Option.isNone(stoppedSnapshot.activePid), true);
    }),
  );

  it.effect("restarts when start is requested during stop teardown", () =>
    Effect.gen(function* () {
      const starts = yield* Queue.unbounded<number>();
      const teardownStarted = yield* Deferred.make<void>();
      const finishTeardown = yield* Deferred.make<void>();
      let startCount = 0;

      const layerSpawner = Layer.succeed(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const scope = yield* Scope.Scope;
            const closed = yield* Deferred.make<void>();
            startCount += 1;
            yield* Queue.offer(starts, startCount);
            if (startCount === 1) {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(finishTeardown)),
                  Effect.andThen(Deferred.succeed(closed, undefined)),
                  Effect.asVoid,
                ),
              );
            } else {
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(closed, undefined).pipe(Effect.asVoid),
              );
            }
            return makeProcess({
              exitCode: Deferred.await(closed).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            });
          }),
        ),
      );

      const instance = yield* makeTestInstance({
        spawnerLayer: layerSpawner,
        httpClientLayer: layerHttpClient(() => Effect.never),
      });

      yield* instance.start;
      assert.equal(yield* Queue.take(starts), 1);

      const stopFiber = yield* instance.stop().pipe(Effect.forkChild);
      yield* Deferred.await(teardownStarted).pipe(Effect.timeout("1 second"));
      yield* instance.start;
      assert.equal((yield* instance.snapshot).desiredRunning, true);

      yield* Deferred.succeed(finishTeardown, undefined);
      yield* Fiber.join(stopFiber).pipe(Effect.timeout("1 second"));
      yield* TestClock.adjust(Duration.millis(500));

      assert.equal(yield* Queue.take(starts).pipe(Effect.timeout("1 second")), 2);
      const restarted = yield* instance.snapshot;
      assert.equal(restarted.desiredRunning, true);
      assert.deepEqual(restarted.activePid, Option.some(123));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports state-directory ownership once without scheduling another backend", () =>
    Effect.gen(function* () {
      let startCount = 0;
      const refused = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.sync(() => {
              startCount += 1;
              return makeProcess({
                exitCode: Effect.succeed(
                  ChildProcessSpawner.ExitCode(SERVER_EXIT_CODE_STATE_DIR_OWNED),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
        onStateDirOwned: Deferred.succeed(refused, undefined).pipe(Effect.asVoid),
      });
      yield* instance.start;
      yield* Deferred.await(refused);
      const snapshot = yield* instance.snapshot;
      assert.isFalse(snapshot.desiredRunning);
      assert.isFalse(snapshot.restartScheduled);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal(startCount, 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { code: 1, exits: 3, kind: "generic", retry: true },
    { code: SERVER_EXIT_CODE_MANAGED_POLICY, exits: 1, kind: "managed-policy", retry: true },
    {
      code: SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE,
      exits: 1,
      kind: "incompatible-database",
      retry: false,
    },
  ])(
    "reports exit $code with the server output after $exits exits",
    ({ code, exits, kind, retry }) =>
      Effect.gen(function* () {
        const message = `${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 3)\n  progress: 1 of 3\nError: Cannot find module 'zod/v4' in /Users/René`;
        const progress: Array<{ current: number; total: number } | null> = [];
        let exitCount = 0;
        const firstExit = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<{
          readonly exitCount: number;
          readonly failure: DesktopBackendManager.BackendStartupFailure;
        }>();
        const instance = yield* makeTestInstance({
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  // "é" split across chunks must not decode as U+FFFD, and the 4,000-char cut
                  // lands inside the emoji's surrogate pair.
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      `😀${"x".repeat(3_999 - message.length)}${message.slice(0, -1)}`,
                    ),
                    new Uint8Array([0xc3]),
                    new Uint8Array([0xa9]),
                  ),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient(() => Effect.never),
          backendOutputLog: {
            persistFailure: () => {
              exitCount += 1;
              return Deferred.succeed(firstExit, undefined).pipe(Effect.asVoid);
            },
          },
          onMigrationProgress: (value) =>
            Effect.sync(() => {
              progress.push(value);
            }),
          onStartupFailure: (failure) =>
            Queue.offer(reports, { exitCount, failure }).pipe(Effect.asVoid),
        });
        yield* instance.start;
        yield* Deferred.await(firstExit);
        yield* TestClock.adjust(Duration.minutes(1));
        const { exitCount: exitsWhenReported, failure } = yield* Queue.take(reports);
        assert.equal(exitsWhenReported, exits);
        if (retry) assert.equal(failure.reason, `The server could not start (code=${code}).`);
        assert.equal(failure.kind, kind);
        const snapshot = yield* instance.snapshot;
        assert.equal(snapshot.desiredRunning, retry);
        assert.equal(snapshot.restartScheduled, retry);
        if (!retry) assert.equal(exitCount, 1);
        assert.isTrue(failure.output.endsWith(message));
        assert.isTrue(failure.output.isWellFormed());
        assert.isTrue(progress.some((value) => value?.current === 1 && value.total === 3));
        assert.isNull(progress.at(-1));
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits out a slow startup and reports one that never becomes ready", () =>
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
      const progress: Array<{ current: number; total: number } | null> = [];
      const outputProcessed = yield* Queue.unbounded<void>();
      const startInstance = (
        status: Ref.Ref<number>,
        onReady?: Effect.Effect<void>,
        stdout: string | Stream.Stream<Uint8Array> = "",
      ) =>
        makeTestInstance({
          config: pollingConfig,
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() =>
              Effect.succeed(
                makeProcess({
                  exitCode: Effect.never,
                  stdout:
                    typeof stdout === "string"
                      ? Stream.make(new TextEncoder().encode(stdout))
                      : stdout,
                }),
              ),
            ),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Ref.get(status).pipe(Effect.map((code) => responseForRequest(request, code))),
          ),
          backendOutputLog: {
            writeOutputChunk: () => Queue.offer(outputProcessed, undefined).pipe(Effect.asVoid),
          },
          onMigrationProgress: (value) =>
            Effect.sync(() => {
              progress.push(value);
            }),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          ...(onReady ? { onReady } : {}),
        }).pipe(Effect.tap((instance) => instance.start));

      const slowStatus = yield* Ref.make(503);
      const ready = yield* Deferred.make<void>();
      yield* startInstance(slowStatus, Deferred.succeed(ready, undefined).pipe(Effect.asVoid));
      yield* Queue.take(outputProcessed);
      yield* TestClock.adjust(Duration.seconds(66));
      yield* Ref.set(slowStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(ready);
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));

      const migratingStatus = yield* Ref.make(503);
      const migrated = yield* Deferred.make<void>();
      const output = yield* Queue.unbounded<Uint8Array>();
      const writeOutput = (text: string) =>
        Queue.offer(output, new TextEncoder().encode(text)).pipe(
          Effect.andThen(Queue.take(outputProcessed)),
        );
      yield* startInstance(
        migratingStatus,
        Deferred.succeed(migrated, undefined).pipe(Effect.asVoid),
        Stream.fromQueue(output),
      );
      yield* writeOutput(`INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n`);
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isNull(progress.at(-1));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* writeOutput(
        // Enough progress lines that the start line scrolls out of the output tail.
        `INFO ${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n` +
          Array.from(
            { length: 80 },
            (_, index) =>
              `INFO ${DATABASE_MIGRATION_PROGRESS_MESSAGE} (${index + 1} of 80)\n  migration: ${index}_Migration\n  progress: ${index + 1} of 80\n`,
          ).join(""),
      );
      yield* TestClock.adjust(Duration.minutes(10));
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      const noise = "unrelated backend output\n".repeat(400);
      yield* writeOutput(noise);
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      yield* writeOutput(noise);
      assert.deepStrictEqual(progress.at(-1), { current: 80, total: 80 });
      yield* TestClock.adjust(Duration.minutes(3));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* writeOutput(`${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${noise}`);
      assert.isNull(progress.at(-1));
      yield* writeOutput(`${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 2)\n${noise}`);
      assert.deepStrictEqual(progress.at(-1), { current: 1, total: 2 });
      yield* writeOutput(DATABASE_MIGRATIONS_FINISHED_MESSAGE.slice(0, 12));
      yield* writeOutput(`${DATABASE_MIGRATIONS_FINISHED_MESSAGE.slice(12)}\n${noise}`);
      assert.isNull(progress.at(-1));
      yield* writeOutput(noise);
      assert.isNull(progress.at(-1));
      yield* writeOutput(
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATION_PROGRESS_MESSAGE} (1 of 1)\n`,
      );
      assert.deepStrictEqual(progress.at(-1), { current: 1, total: 1 });
      yield* Ref.set(migratingStatus, 200);
      yield* TestClock.adjust(Duration.millis(100));
      yield* Deferred.await(migrated);
      assert.isNull(progress.at(-1));

      yield* startInstance(
        yield* Ref.make(503),
        undefined,
        `${DATABASE_MIGRATIONS_STARTED_MESSAGE}\n${DATABASE_MIGRATIONS_FINISHED_MESSAGE}\n`,
      );
      yield* TestClock.adjust(Duration.seconds(179));
      assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      yield* TestClock.adjust(Duration.seconds(1));
      const failure = yield* Queue.take(reports);
      assert.isNull(progress.at(-1));
      assert.equal(failure.reason, "The server started but did not become ready in time.");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a slow WSL startup is probed a bounded number of times before it is ready", () =>
    Effect.gen(function* () {
      const status = yield* Ref.make(503);
      const probes = yield* Ref.make(0);
      const ready = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        config: { ...pollingConfig, httpBaseUrl: new URL("http://172.27.0.99:3774") },
        onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.succeed(makeProcess({ exitCode: Effect.never }))),
        ),
        httpClientLayer: layerHttpClient((request) =>
          Ref.update(probes, (count) => count + 1).pipe(
            Effect.andThen(Ref.get(status)),
            Effect.map((code) => responseForRequest(request, code)),
          ),
        ),
      });
      yield* instance.start;
      yield* TestClock.adjust(Duration.seconds(77));
      const probesWhileStarting = yield* Ref.get(probes);
      yield* Ref.set(status, 200);
      yield* TestClock.adjust(Duration.seconds(5));
      yield* Deferred.await(ready);

      assert.isAtMost(probesWhileStarting, 200);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a WSL backend that turns ready just before the deadline is not reported failed", () =>
    Effect.gen(function* () {
      // The second case fails when the pollers stop taking turns at the same moment.
      for (const [readyAt, rejectAfter] of [
        [179_600, 1],
        [179_825, 50],
      ] as const) {
        const startedAt = yield* Clock.currentTimeMillis;
        const ready = yield* Deferred.make<void>();
        const reports = yield* Queue.unbounded<DesktopBackendManager.BackendStartupFailure>();
        const instance = yield* makeTestInstance({
          config: { ...pollingConfig, httpBaseUrl: new URL("http://172.27.0.99:3774") },
          onReady: Deferred.succeed(ready, undefined).pipe(Effect.asVoid),
          onStartupFailure: (failure) => Queue.offer(reports, failure).pipe(Effect.asVoid),
          spawnerLayer: Layer.succeed(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make(() => Effect.succeed(makeProcess({ exitCode: Effect.never }))),
          ),
          httpClientLayer: layerHttpClient((request) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                now - startedAt < readyAt
                  ? Effect.as(Effect.sleep(Duration.millis(rejectAfter)), 503)
                  : Effect.as(Effect.sleep(Duration.millis(850)), 200),
              ),
              Effect.map((code) => responseForRequest(request, code)),
            ),
          ),
        });
        yield* instance.start;
        yield* TestClock.adjust(Duration.millis(180_750));

        assert.isTrue(yield* Deferred.isDone(ready));
        assert.isTrue(Option.isNone(yield* Queue.poll(reports)));
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("the quit stop keeps waiting for a backend that outlasts its deadline", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const teardownStarted = yield* Deferred.make<void>();
      const teardownFinished = yield* Deferred.make<void>();
      const instance = yield* makeTestInstance({
        spawnerLayer: Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.gen(function* () {
              const scope = yield* Scope.Scope;
              yield* Deferred.succeed(spawned, undefined);
              yield* Scope.addFinalizer(
                scope,
                Deferred.succeed(teardownStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep(Duration.seconds(10))),
                  Effect.andThen(Deferred.succeed(teardownFinished, undefined)),
                  Effect.asVoid,
                ),
              );
              return makeProcess({
                exitCode: Deferred.await(teardownFinished).pipe(
                  Effect.as(ChildProcessSpawner.ExitCode(0)),
                ),
              });
            }),
          ),
        ),
        httpClientLayer: layerHttpClient(() => Effect.never),
      });
      yield* instance.start;
      yield* Deferred.await(spawned);

      // App quit and the updater stop every backend with this deadline.
      const quitDone = yield* Deferred.make<void>();
      const quitFiber = yield* instance
        .stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT })
        .pipe(Effect.andThen(Deferred.succeed(quitDone, undefined)), Effect.forkChild);

      yield* Deferred.await(teardownStarted);
      // Past the quit deadline, quit must still wait for the backend to exit.
      yield* TestClock.adjust(Duration.seconds(9));
      assert.isFalse(yield* Deferred.isDone(quitDone));

      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(quitFiber);
      assert.isTrue(yield* Deferred.isDone(teardownFinished));
    }).pipe(Effect.provide(TestClock.layer())),
  );
});
