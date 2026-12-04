import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as RelayClient from "@t3tools/shared/relayClient";
import { vi } from "vite-plus/test";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";

const relayClientLayer = (client: Partial<RelayClient.RelayClientShape> = {}) =>
  Layer.succeed(
    RelayClient.RelayClient,
    RelayClient.RelayClient.of({
      resolve: Effect.succeed({
        status: "available",
        executablePath: "cloudflared",
        source: "path",
        version: RelayClient.CLOUDFLARED_VERSION,
      }),
      install: Effect.never,
      installWithProgress: () => Effect.die("unused"),
      pruneManagedVersions: Effect.void,
      ...client,
    }),
  );

const unusedHttpClient = HttpClient.make(() => Effect.die("unused"));

const decodeLogEntry = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      level: Schema.String,
      message: Schema.Tuple([Schema.String, Schema.Unknown]),
    }),
  ),
);

const emptySecretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
  get: () => Effect.succeedNone,
  set: () => Effect.void,
});

const tunnel = (connectorToken: string) => ({ connectorToken, tunnelName: "env.example.test" });

const BASE_ARGS = [
  "tunnel",
  "--no-autoupdate",
  "--loglevel",
  "info",
  "--output",
  "default",
  "--metrics",
  "127.0.0.1:0",
];

interface RuntimeOptions {
  readonly relayClient?: Layer.Layer<RelayClient.RelayClient>;
  readonly httpClient?: HttpClient.HttpClient;
  readonly secretStore?: Layer.Layer<ServerSecretStore.ServerSecretStore>;
  readonly env?: Record<string, string>;
  /** Added to every `applyConfig`, so the connector fibers it starts log to it too. */
  readonly logger?: Logger.Logger<unknown, void>;
  readonly policy?: Parameters<typeof ManagedPolicy.layerTest>[0];
}

const runtimeDependencies = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
  options: RuntimeOptions = {},
) =>
  Layer.mergeAll(
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HttpClient.HttpClient, options.httpClient ?? unusedHttpClient),
    options.relayClient ?? relayClientLayer(),
    options.secretStore ?? emptySecretStoreLayer,
    RelayClientLedger.layerTest,
    ManagedPolicy.layerTest(options.policy),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-managed-endpoint-" }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const withEnv =
  (env: Record<string, string> = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, env),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    );

const buildCloudManagedEndpointRuntime = (
  spawner: ReturnType<typeof ChildProcessSpawner.make>,
  options: RuntimeOptions = {},
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      ManagedEndpointRuntime.layer.pipe(Layer.provide(runtimeDependencies(spawner, options))),
    );
    const runtime = yield* Effect.service(ManagedEndpointRuntime.CloudManagedEndpointRuntime).pipe(
      Effect.provide(context),
    );
    const logger = options.logger;
    return logger
      ? ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
          ...runtime,
          applyConfig: (config) => runtime.applyConfig(config).pipe(Effect.withLogger(logger)),
        })
      : runtime;
  }).pipe(withEnv(options.env));

function makeHandle(input: {
  readonly pid: number;
  readonly onKill: () => void;
  readonly isRunning?: () => boolean;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  /** What the connector prints, as `all` streams it. */
  readonly output?: string | Stream.Stream<Uint8Array>;
}) {
  const exitCode = input.exitCode ?? Effect.never;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(input.pid),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.sync(() => input.isRunning?.() ?? true),
    kill: () =>
      Effect.sync(() => {
        input.onKill();
      }),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.empty,
    stderr: Stream.empty,
    all:
      typeof input.output === "string"
        ? Stream.make(new TextEncoder().encode(input.output))
        : (input.output ?? Stream.empty),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

const REGISTERED_LINE = "2026-10-16T20:30:00Z INF Registered tunnel connection connIndex=0\n";
const METRICS_LINE =
  "2026-10-06T00:00:01Z INF Starting metrics server on 127.0.0.1:20241/metrics\n";
const quicDialWarning =
  '2026-10-16T20:29:43Z ERR Failed to dial a quic connection error="failed to dial to edge with quic: timeout: no recent network activity" connIndex=1\n';
const quicDatagramWarning =
  '2026-10-16T20:29:41Z ERR Connection terminated error="datagram manager error: timeout: no recent network activity" connIndex=1\n';

/**
 * Spawns controllable connectors (pid 800 + index). `observe` prints lines and
 * then a registration, and returns once the runtime handled that registration.
 */
const makeTransportSpawner = Effect.fnUntraced(function* (
  options: {
    transport?: string;
    failSpawn?: number;
    isRunning?: Effect.Effect<boolean>;
  } = {},
) {
  const spawned: Array<ChildProcess.StandardCommand> = [];
  const killed: Array<number> = [];
  const outputs: Array<Queue.Queue<Uint8Array>> = [];
  const exits: Array<Deferred.Deferred<ChildProcessSpawner.ExitCode>> = [];
  const started = yield* Queue.unbounded<number>();
  const registered = yield* Queue.unbounded<void>();
  const logger = Logger.make(({ message }) => {
    if (Array.isArray(message) && message[0] === "Relay client tunnel connection registered") {
      Queue.offerUnsafe(registered, undefined);
    }
  });
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (!ChildProcess.isStandardCommand(command)) {
        return yield* Effect.die("Expected standard command.");
      }
      const index = spawned.length;
      spawned.push(command);
      if (index === options.failSpawn) {
        return yield* PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: "cloudflared temporarily unavailable",
        });
      }
      const output = yield* Queue.unbounded<Uint8Array>();
      const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      outputs[index] = output;
      exits[index] = exit;
      const handle = ChildProcessSpawner.makeHandle({
        ...makeHandle({
          pid: 800 + index,
          exitCode: Deferred.await(exit),
          output: Stream.fromQueue(output),
          onKill: () => {
            killed.push(800 + index);
            Deferred.doneUnsafe(exit, Exit.succeed(ChildProcessSpawner.ExitCode(143)));
          },
        }),
        isRunning: options.isRunning ?? Effect.succeed(true),
      });
      yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
      yield* Queue.offer(started, index);
      return handle;
    }),
  );
  const emit = (index: number, lines: string) =>
    Queue.offer(outputs[index]!, new TextEncoder().encode(lines));
  const observe = (index: number, lines = "") =>
    emit(index, lines + REGISTERED_LINE).pipe(Effect.andThen(Queue.take(registered)));
  const env: Record<string, string> =
    options.transport === undefined ? {} : { TUNNEL_TRANSPORT_PROTOCOL: options.transport };
  const build = (runtimeOptions: RuntimeOptions = {}) =>
    buildCloudManagedEndpointRuntime(spawner, { env, logger, ...runtimeOptions });
  return { spawner, env, logger, spawned, killed, exits, started, emit, observe, build };
});

const persistentSecretStore = Effect.gen(function* () {
  const context = yield* Layer.build(
    ServerSecretStore.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-transport-test-" })),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  return Layer.succeed(
    ServerSecretStore.ServerSecretStore,
    context.pipe(Context.get(ServerSecretStore.ServerSecretStore)),
  );
});

describe("CloudManagedEndpointRuntime", () => {
  it.effect("runs no connector while the managed policy turns T3 Connect off", () =>
    Effect.gen(function* () {
      let spawned = 0;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.sync(() => {
          spawned++;
          return makeHandle({ pid: 640, onKill: () => {} });
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        policy: { schemaVersion: 1, organization: "Example Corp", limits: { connect: false } },
      });

      expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "disabled" });
      expect(spawned).toBe(0);
    }),
  );

  it("classifies Cloudflare connection and warning output", () => {
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z INF Registered tunnel connection connIndex=0",
      ),
    ).toBe("connected");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z ERR Failed to serve tunnel connection",
      ),
    ).toBe("warning");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z INF Starting metrics server",
      ),
    ).toBe("debug");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-06-17T02:00:00Z FTL Cannot determine default origin certificate path",
      ),
    ).toBe("warning");
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput("2026-06-17T02:00:00Z PNC runtime panic"),
    ).toBe("warning");
    for (const prefix of ["", "Request failed "]) {
      expect(
        ManagedEndpointRuntime.classifyRelayClientOutput(
          `2026-06-17T02:00:00Z ERR ${prefix}error="Incoming request ended abruptly: context canceled" connIndex=0`,
        ),
      ).toBe("debug");
    }
    for (const line of [
      '2026-06-17T02:00:00Z ERR error="Incoming request ended abruptly: context deadline exceeded" connIndex=0',
      '2026-06-17T02:00:00Z ERR Failed to serve tunnel connection error="context canceled"',
      '2026-06-17T02:00:00Z FTL error="Incoming request ended abruptly: context canceled"',
      '2026-06-17T02:00:00Z PNC error="Incoming request ended abruptly: context canceled"',
    ]) {
      expect(ManagedEndpointRuntime.classifyRelayClientOutput(line)).toBe("warning");
    }
  });

  it("classifies connection unregistration apart from registration and routine output", () => {
    expect(
      ManagedEndpointRuntime.classifyRelayClientOutput(
        "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 event=0 ip=198.41.200.23",
      ),
    ).toBe("unregistered");
    for (const level of ["ERR", "WRN", "FTL", "PNC"]) {
      expect(
        ManagedEndpointRuntime.classifyRelayClientOutput(
          `2026-10-06T00:00:00Z ${level} Unregistered tunnel connection connIndex=0`,
        ),
      ).toBe("warning");
    }
    for (const line of [
      "2026-10-06T00:00:00Z INF Initiating graceful shutdown due to signal terminated ...",
      "2026-10-06T00:00:00Z INF Starting metrics server on 127.0.0.1:20241/metrics",
      "2026-10-06T00:00:00Z DBG Unregistered tunnel connection connIndex=0",
    ]) {
      expect(ManagedEndpointRuntime.classifyRelayClientOutput(line)).toBe("debug");
    }
  });

  it("recognizes tunnel authorization failures without matching ordinary transport errors", () => {
    for (const error of [
      "Failed to get tunnel",
      "Unauthorized: Record for tunnel not found",
      "Unauthorized: Invalid tunnel secret",
      "Unauthorized: Tunnel not found",
      "Tunnel not found",
    ]) {
      expect(
        ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
          `2026-10-06T12:00:00Z ERR Register tunnel error from server side error="${error}" connIndex=0 event=0 ip=198.41.200.23`,
        ),
      ).toBe(true);
    }
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Register tunnel error from server side error="connection timed out" connIndex=0',
      ),
    ).toBe(false);
    expect(
      ManagedEndpointRuntime.isRejectedRelayClientTunnelOutput(
        '2026-06-17T02:00:00Z ERR Failed to serve tunnel connection error="Unauthorized: Tunnel not found" connIndex=0',
      ),
    ).toBe(false);
  });

  it.effect(
    "requests recovery for a connector Cloudflare rejects four times since it last registered",
    () =>
      Effect.gen(function* () {
        const output = yield* Queue.unbounded<Uint8Array>();
        const checkpoint = yield* Queue.unbounded<void>();
        const encoder = new TextEncoder();
        // A checkpoint chunk is pulled only once the lines before it were handled.
        const connectorOutput = Stream.fromQueue(output).pipe(
          Stream.tap((chunk) =>
            new TextDecoder().decode(chunk) === "checkpoint\n"
              ? Queue.offer(checkpoint, undefined)
              : Effect.void,
          ),
        );
        const spawner = ChildProcessSpawner.make(() =>
          Effect.gen(function* () {
            const handle = makeHandle({ pid: 650, onKill: () => {}, output: connectorOutput });
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
            return handle;
          }),
        );
        const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
        const requested = yield* Queue.unbounded<string>();
        yield* runtime.recoveryRequests.pipe(
          Stream.runForEach((token) => Queue.offer(requested, token)),
          Effect.forkChild,
        );
        yield* runtime.applyConfig(tunnel("token"));
        const rejectedLine =
          '2026-09-15T06:30:43Z ERR Register tunnel error from server side error="Failed to get tunnel" connIndex=0\n';

        yield* Queue.offer(
          output,
          encoder.encode(rejectedLine.repeat(3) + REGISTERED_LINE + rejectedLine.repeat(3)),
        );
        yield* Queue.offer(output, encoder.encode("checkpoint\n"));
        yield* Queue.take(checkpoint);
        expect(yield* Queue.size(requested)).toBe(0);

        yield* Queue.offer(output, encoder.encode(rejectedLine));
        expect(yield* Queue.take(requested)).toBe("token");
        // The count starts over, without waiting for the connector to exit.
        yield* Queue.offer(output, encoder.encode(rejectedLine.repeat(4)));
        expect(yield* Queue.take(requested)).toBe("token");
      }),
  );

  it.effect("logs a connection unregistration at info with the connector token redacted", () => {
    const logs: Array<{ readonly level: string; readonly message: unknown }> = [];
    const unregistrationLogged = Deferred.makeUnsafe<void>();
    const registrationLogged = Deferred.makeUnsafe<void>();
    const logger = Logger.make(({ logLevel, message }) => {
      logs.push({ level: logLevel, message });
      if (Array.isArray(message) && message[0] === "Relay client tunnel connection unregistered") {
        Deferred.doneUnsafe(unregistrationLogged, Effect.void);
      }
      if (Array.isArray(message) && message[0] === "Relay client tunnel connection registered") {
        Deferred.doneUnsafe(registrationLogged, Effect.void);
      }
    });

    return Effect.gen(function* () {
      const encoder = new TextEncoder();
      const output = yield* Queue.unbounded<Uint8Array>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const handle = makeHandle({
            pid: 701,
            onKill: () => {},
            output: Stream.fromQueue(output),
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      yield* runtime.applyConfig(tunnel("secret-connector-token"));
      yield* Queue.offer(
        output,
        encoder.encode(
          "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 token=secret-connector-token\n",
        ),
      );
      yield* Deferred.await(unregistrationLogged);

      // An unregistration is not a registration, so the registration timeout still recovers.
      yield* TestClock.adjust(Duration.minutes(3));
      expect(Option.getOrNull(yield* Stream.runHead(runtime.recoveryRequests))).toBe(
        "secret-connector-token",
      );

      yield* Queue.offer(output, encoder.encode(METRICS_LINE + REGISTERED_LINE));
      yield* Deferred.await(registrationLogged);

      const relayLogs = logs.filter(
        ({ message }) =>
          Array.isArray(message) && String(message[0]).startsWith("Relay client tunnel"),
      );
      expect(relayLogs.map(({ level, message }) => [level, (message as unknown[])[0]])).toEqual([
        ["Info", "Relay client tunnel connection unregistered"],
        ["Info", "Relay client tunnel connection registered"],
      ]);
      expect((relayLogs[0]!.message as unknown[])[1]).toMatchObject({
        output:
          "2026-10-06T00:00:00Z INF Unregistered tunnel connection connIndex=0 token=<redacted>",
      });
      const logged = JSON.stringify(logs.map(({ message }) => message));
      expect(logged).not.toContain("secret-connector-token");
      expect(logged).not.toContain("Starting metrics server");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Logger.layer([logger], { mergeWithExisting: false }),
          Layer.succeed(References.MinimumLogLevel, "Info"),
          TestClock.layer(),
        ),
      ),
    );
  });

  it.effect("stops requesting recovery once the connector registers", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner();
      const runtime = yield* fixture.build();
      const requested = yield* Queue.unbounded<string>();
      yield* runtime.recoveryRequests.pipe(
        Stream.runForEach((token) => Queue.offer(requested, token)),
        Effect.forkChild,
      );
      yield* runtime.applyConfig(tunnel("token"));

      yield* TestClock.adjust(Duration.minutes(3));
      expect(yield* Queue.take(requested)).toBe("token");
      yield* TestClock.adjust(Duration.minutes(3));
      expect(yield* Queue.take(requested)).toBe("token");
      yield* fixture.observe(0);
      yield* TestClock.adjust(Duration.minutes(10));
      expect(yield* Queue.size(requested)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reads readiness from cloudflared's metrics server, and restarts a connector that stays unready",
    () =>
      Effect.gen(function* () {
        let readyStatus = 200;
        const httpClient = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(request.url === "http://127.0.0.1:20241/ready" ? "{}" : null, {
                status: request.url === "http://127.0.0.1:20241/ready" ? readyStatus : 404,
              }),
            ),
          ),
        );
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* fixture.build({ httpClient });
        yield* runtime.applyConfig(tunnel("token"));
        expect(yield* Queue.take(fixture.started)).toBe(0);
        yield* fixture.observe(0, METRICS_LINE);
        expect((yield* runtime.connection).state).toBe("connected");
        expect(yield* runtime.connectedHostname).toBe("env.example.test");

        // The edge connections dropped: not connected until cloudflared is ready again.
        readyStatus = 503;
        yield* TestClock.adjust(Duration.seconds(30));
        expect((yield* runtime.connection).state).toBe("connecting");
        expect(yield* runtime.connectedHostname).toBe(null);
        readyStatus = 200;
        yield* TestClock.adjust(Duration.seconds(30));
        expect((yield* runtime.connection).state).toBe("connected");

        // Six unready checks in a row restart it, which picks fresh edge addresses.
        readyStatus = 503;
        yield* TestClock.adjust(Duration.seconds(150));
        expect(fixture.killed).toEqual([]);
        yield* TestClock.adjust(Duration.seconds(30));
        expect(yield* Queue.take(fixture.started)).toBe(1);
        expect(fixture.killed).toContain(800);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts a relay client that ignores SIGTERM within a bounded time", () => {
    // cloudflared on a half-open HTTP/2 socket keeps running after SIGTERM; only SIGKILL stops it.
    const exits: Array<Deferred.Deferred<ChildProcessSpawner.ExitCode>> = [];
    return Effect.gen(function* () {
      const started = yield* Queue.unbounded<number>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = 900 + exits.length;
          const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
          exits.push(exit);
          const handle = ChildProcessSpawner.makeHandle({
            ...makeHandle({ pid, exitCode: Deferred.await(exit), onKill: () => {} }),
            kill: (options) =>
              options?.forceKillAfter === undefined
                ? Deferred.await(exit).pipe(Effect.asVoid)
                : Effect.sleep(options.forceKillAfter).pipe(
                    Effect.andThen(Deferred.succeed(exit, ChildProcessSpawner.ExitCode(137))),
                    Effect.asVoid,
                  ),
          });
          yield* Queue.offer(started, pid);
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      yield* runtime.applyConfig(tunnel("token"));
      expect(yield* Queue.take(started)).toBe(900);

      const restart = yield* runtime
        .restartConnector(900, Effect.succeed(true))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(Duration.minutes(1));

      expect(restart.pollUnsafe()).toEqual(Exit.succeed(true));
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() =>
          Effect.forEach(
            exits,
            (exit) => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143)),
            {
              discard: true,
            },
          ),
        ),
      ),
    );
  });

  it.effect("backs off restarting a relay client that ran 30s but never registered", () =>
    Effect.gen(function* () {
      // cloudflared retries edge discovery for ~30s on a dead resolver, then exits.
      const fixture = yield* makeTransportSpawner();
      const runtime = yield* fixture.build();
      yield* runtime.applyConfig(tunnel("token"));
      expect(yield* Queue.take(fixture.started)).toBe(0);
      // A connector that registered and stayed up is replaced at once (e.g. killed on wake).
      yield* fixture.observe(0);
      yield* TestClock.adjust(Duration.seconds(31));
      yield* Deferred.succeed(fixture.exits[0]!, ChildProcessSpawner.ExitCode(143));
      expect(yield* Queue.take(fixture.started)).toBe(1);

      yield* TestClock.adjust(Duration.seconds(31));
      yield* Deferred.succeed(fixture.exits[1]!, ChildProcessSpawner.ExitCode(1));
      yield* TestClock.adjust(Duration.millis(500));
      expect(fixture.spawned).toHaveLength(2);

      yield* TestClock.adjust(Duration.millis(600));
      expect(fixture.spawned).toHaveLength(3);
    }),
  );

  it.effect("still owns a relay client when activation is interrupted while recording it", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner();
      const recording = yield* Deferred.make<void>();
      const recorded = yield* Deferred.make<void>();
      const ledger = Layer.succeed(
        RelayClientLedger.RelayClientLedger,
        RelayClientLedger.RelayClientLedger.of({
          track: () =>
            Deferred.succeed(recording, undefined).pipe(
              Effect.andThen(Deferred.await(recorded)),
              Effect.as(Effect.void),
            ),
        }),
      );
      const context = yield* Layer.build(
        ManagedEndpointRuntime.layer.pipe(
          Layer.provide(Layer.merge(runtimeDependencies(fixture.spawner), ledger)),
        ),
      );
      const runtime = yield* Effect.service(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
      ).pipe(Effect.provide(context));

      const activation = yield* Effect.forkChild(runtime.applyConfig(tunnel("token")));
      yield* Deferred.await(recording);
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(activation), {
        startImmediately: true,
      });
      yield* Deferred.succeed(recorded, undefined);
      yield* Fiber.join(interrupting);

      // The handed-over connector is supervised: its exit starts a replacement.
      expect(yield* Queue.take(fixture.started)).toBe(0);
      yield* Deferred.succeed(fixture.exits[0]!, ChildProcessSpawner.ExitCode(1));
      expect(yield* Queue.take(fixture.started)).toBe(1);

      yield* runtime.applyConfig(null);
      expect(fixture.killed).toEqual([800, 801]);
    }).pipe(withEnv()),
  );

  it.effect("preserves an explicit transport choice despite repeated QUIC stalls", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner({ transport: "quic" });
      const runtime = yield* fixture.build();
      yield* runtime.applyConfig(tunnel("token"));
      yield* fixture.observe(0, quicDialWarning.repeat(30));
      yield* fixture.observe(0, quicDatagramWarning.repeat(30));
      expect(fixture.spawned).toHaveLength(1);
      expect(fixture.killed).toEqual([]);
      expect(fixture.spawned[0]!.args).not.toContain("--protocol");
      expect(fixture.spawned[0]!.options.env?.TUNNEL_TRANSPORT_PROTOCOL).toBe("quic");
    }),
  );

  it.effect("requires post-quantum key agreement unless the user set it themselves", () =>
    Effect.gen(function* () {
      for (const chosen of [undefined, " ", "false"]) {
        yield* Effect.gen(function* () {
          const fixture = yield* makeTransportSpawner();
          const runtime = yield* fixture.build({
            env: chosen === undefined ? {} : { TUNNEL_POST_QUANTUM: chosen },
          });
          yield* runtime.applyConfig(tunnel("token"));
          expect(fixture.spawned[0]!.options.env?.TUNNEL_POST_QUANTUM).toBe(
            chosen?.trim() ? chosen : "true",
          );
        }).pipe(Effect.scoped);
      }
    }),
  );

  it.effect(
    "retains automatic HTTP/2 fallback across restarts until expiry and respects overrides",
    () =>
      Effect.gen(function* () {
        const secretStore = yield* persistentSecretStore;
        yield* Effect.gen(function* () {
          const fixture = yield* makeTransportSpawner();
          const runtime = yield* fixture.build({ secretStore });
          yield* runtime.applyConfig(tunnel("token"));
          expect(yield* Queue.take(fixture.started)).toBe(0);
          expect(fixture.spawned[0]!.args).not.toContain("--protocol");
          yield* fixture.emit(0, quicDialWarning.repeat(30));
          expect(yield* Queue.take(fixture.started)).toBe(1);
          yield* fixture.observe(1);
          expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
        }).pipe(Effect.scoped);

        yield* TestClock.adjust(Duration.hours(1));
        for (const transport of [undefined, "quic", "http2", "auto", undefined]) {
          yield* Effect.gen(function* () {
            const next = yield* makeTransportSpawner(transport ? { transport } : {});
            const restarted = yield* next.build({ secretStore });
            yield* restarted.applyConfig(tunnel("token"));
            if (transport === undefined) {
              expect(next.spawned[0]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
            } else {
              expect(next.spawned[0]!.args).not.toContain("--protocol");
              expect(next.spawned[0]!.options.env?.TUNNEL_TRANSPORT_PROTOCOL).toBe(transport);
              yield* next.observe(0, quicDialWarning.repeat(30));
              expect(next.spawned).toHaveLength(1);
            }
          }).pipe(Effect.scoped);
        }

        // Reusing the hint one hour later must not extend its original lifetime.
        yield* TestClock.adjust(Duration.hours(23));
        yield* Effect.gen(function* () {
          const next = yield* makeTransportSpawner();
          const restarted = yield* next.build({ secretStore });
          yield* restarted.applyConfig(tunnel("token"));
          expect(next.spawned[0]!.args).not.toContain("--protocol");
          expect(yield* Queue.take(next.started)).toBe(0);
          yield* next.emit(0, quicDatagramWarning.repeat(30));
          expect(yield* Queue.take(next.started)).toBe(1);
          expect(next.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
        }).pipe(Effect.scoped);
      }),
  );

  it.effect("falls back to HTTP/2 when QUIC registration keeps timing out at startup", () =>
    Effect.gen(function* () {
      // cloudflared exits after its first QUIC registration fails, before its own fallback runs.
      const registrationTimeout =
        '2026-12-03T11:10:31Z ERR Register tunnel error from server side error="context deadline exceeded" connIndex=0 event=0 ip=2606:4700:a0::5\n' +
        '2026-12-03T11:10:33Z ERR initial tunnel connection failed error="control stream error: context deadline exceeded"\n';
      const fixture = yield* makeTransportSpawner();
      const runtime = yield* fixture.build();
      yield* runtime.applyConfig(tunnel("token"));
      for (let attempt = 0; attempt < 10; attempt++) {
        expect(yield* Queue.take(fixture.started)).toBe(attempt);
        if (fixture.spawned[attempt]!.args.includes("--protocol")) break;
        yield* fixture.emit(attempt, registrationTimeout);
        yield* TestClock.adjust(Duration.seconds(7));
        yield* Deferred.succeed(fixture.exits[attempt]!, ChildProcessSpawner.ExitCode(1));
        yield* TestClock.adjust(Duration.seconds(61));
      }
      expect(fixture.spawned.at(-1)!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
    }),
  );

  it.effect("remembers an HTTP/2 fallback the relay client made on its own", () =>
    Effect.gen(function* () {
      const secretStore = yield* persistentSecretStore;
      const registered = (protocol: string) =>
        `2026-11-10T01:43:17Z INF Registered tunnel connection connIndex=0 connection=c1 event=0 ip=198.41.192.7 location=fra08 protocol=${protocol}\n`;

      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* fixture.build({ secretStore });
        yield* runtime.applyConfig(tunnel("token"));
        yield* fixture.observe(0, registered("quic"));
      }).pipe(Effect.scoped);
      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* fixture.build({ secretStore });
        yield* runtime.applyConfig(tunnel("token"));
        expect(fixture.spawned[0]!.args).not.toContain("--protocol");
        // cloudflared, started with `auto`, gave up on QUIC itself.
        yield* fixture.observe(0, registered("http2"));
        // The connector already runs on HTTP/2, so it is not restarted.
        expect(fixture.spawned).toHaveLength(1);
        expect(fixture.killed).toEqual([]);
      }).pipe(Effect.scoped);

      yield* Effect.gen(function* () {
        const fixture = yield* makeTransportSpawner();
        const runtime = yield* fixture.build({ secretStore });
        yield* runtime.applyConfig(tunnel("token"));
        expect(fixture.spawned[0]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
      }).pipe(Effect.scoped);
    }),
  );

  it.effect(
    "ignores invalid or unreadable fallback state and still falls back if persistence fails",
    () =>
      Effect.gen(function* () {
        for (const cached of [
          "not json",
          '{"fellBackAt":"invalid"}',
          '{"fellBackAt":9007199254740991}',
          null,
        ]) {
          yield* Effect.gen(function* () {
            const fixture = yield* makeTransportSpawner();
            const runtime = yield* fixture.build({
              secretStore: Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: () =>
                  cached === null
                    ? Effect.fail(
                        new ServerSecretStore.SecretStoreReadError({
                          resource: "test",
                          cause: "unreadable",
                        }),
                      )
                    : Effect.succeedSome(new TextEncoder().encode(cached)),
                set: () =>
                  Effect.fail(
                    new ServerSecretStore.SecretStorePersistError({
                      resource: "test",
                      cause: "read-only",
                    }),
                  ),
              }),
            });
            yield* runtime.applyConfig(tunnel("token"));
            expect(yield* Queue.take(fixture.started)).toBe(0);
            expect(fixture.spawned[0]!.args).not.toContain("--protocol");
            yield* fixture.emit(0, quicDialWarning.repeat(30));
            expect(yield* Queue.take(fixture.started)).toBe(1);
            expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
          }).pipe(Effect.scoped);
        }
      }),
  );

  it.effect("reports a failed HTTP/2 spawn, and the next apply starts it with HTTP/2", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner({ failSpawn: 1 });
      const runtime = yield* fixture.build();
      yield* runtime.applyConfig(tunnel("token"));
      expect(yield* Queue.take(fixture.started)).toBe(0);
      yield* fixture.emit(0, quicDialWarning.repeat(30));

      yield* Stream.runHead(runtime.restartFailures);
      expect(fixture.killed).toEqual([800]);
      expect(fixture.spawned).toHaveLength(2);
      expect(fixture.spawned[1]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
      expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "running" });
      yield* fixture.observe(2);
      expect(fixture.spawned[2]!.args.slice(-3)).toEqual(["--protocol", "http2", "run"]);
    }),
  );

  it.effect("reports a connector that exited and could not be started again", () =>
    Effect.gen(function* () {
      const fixture = yield* makeTransportSpawner({ failSpawn: 1 });
      const runtime = yield* fixture.build();
      yield* runtime.applyConfig(tunnel("token"));
      expect(yield* Queue.take(fixture.started)).toBe(0);
      yield* Deferred.succeed(fixture.exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Stream.runHead(runtime.restartFailures);
      expect(fixture.spawned).toHaveLength(2);
    }),
  );

  it.effect("keeps redacted connector logs bounded even when rotation fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      for (const rotationBlocked of [false, true]) {
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relay-client-log-" });
        const logPath = path.join(baseDir, "userdata", "logs", "relay-client.ndjson");
        const existingLog = "x".repeat(1024 * 1024);
        if (rotationBlocked) {
          yield* fs.makeDirectory(`${logPath}.2`, { recursive: true });
          yield* fs.writeFileString(`${logPath}.2/blocked`, "blocks rotation");
          yield* fs.writeFileString(logPath, existingLog);
        }
        const warnings: unknown[] = [];
        const warningLogger = Logger.make(({ message }) => {
          if (Array.isArray(message) && message[0] === "Relay client log unavailable") {
            warnings.push(message);
          }
        });
        const build = (spawner: ReturnType<typeof ChildProcessSpawner.make>) =>
          Effect.gen(function* () {
            const context = yield* Layer.build(
              ManagedEndpointRuntime.layer.pipe(
                Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
                Layer.provide(runtimeDependencies(spawner)),
              ),
            );
            return yield* Effect.service(ManagedEndpointRuntime.CloudManagedEndpointRuntime).pipe(
              Effect.provide(context),
            );
          }).pipe(withEnv());
        const fixture = yield* makeTransportSpawner();
        yield* Effect.gen(function* () {
          const runtime = yield* build(fixture.spawner);
          yield* runtime
            .applyConfig(tunnel("connector-secret"))
            .pipe(Effect.withLogger(fixture.logger));
          yield* fixture.observe(
            0,
            '2026-10-16T20:29:40Z ERR Failed to serve tunnel connection error="rejected connector-secret" connIndex=0\n',
          );
        }).pipe(Effect.scoped, Effect.withLogger(warningLogger));

        const log = yield* fs.readFileString(logPath);
        if (rotationBlocked) {
          expect(log.length).toBe(existingLog.length);
          expect(warnings).toHaveLength(1);
          continue;
        }
        const entries = log
          .trim()
          .split("\n")
          .map((line) => decodeLogEntry(line));
        expect(entries.map((entry) => [entry.level, entry.message[0]])).toEqual([
          ["INFO", "Relay client process started; waiting for tunnel connection"],
          ["WARN", "Relay client reported a transport warning"],
          ["INFO", "Relay client tunnel connection registered"],
          ["INFO", "Relay client stopped"],
        ]);
        expect(log).toContain("rejected <redacted>");
        expect(log).not.toContain("connector-secret");
        const oversizedFixture = yield* makeTransportSpawner();
        yield* Effect.gen(function* () {
          const runtime = yield* build(oversizedFixture.spawner);
          yield* runtime
            .applyConfig(tunnel("token"))
            .pipe(Effect.withLogger(oversizedFixture.logger));
          yield* oversizedFixture.observe(0, "ERR " + "界".repeat(1024 * 1024) + "\n");
        }).pipe(Effect.scoped);
        const files = yield* fs.readDirectory(path.dirname(logPath));
        const allEntries = [];
        for (const file of files.filter((name) => name.startsWith("relay-client.ndjson"))) {
          const contents = yield* fs.readFileString(path.join(path.dirname(logPath), file));
          expect(Buffer.byteLength(contents)).toBeLessThanOrEqual(1024 * 1024);
          allEntries.push(
            ...contents
              .trim()
              .split("\n")
              .map((line) => decodeLogEntry(line)),
          );
        }
        expect(
          allEntries.some(
            (entry) => entry.message[0] === "Relay client log entry omitted: exceeds 1 MiB",
          ),
        ).toBe(true);
      }
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("discards a pending fallback when its connector is replaced or removed", () =>
    Effect.gen(function* () {
      for (const nextConfig of [tunnel("replacement"), null]) {
        yield* Effect.gen(function* () {
          const checking = yield* Deferred.make<void>();
          const releaseCheck = yield* Deferred.make<void>();
          const fixture = yield* makeTransportSpawner({
            isRunning: Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCheck)),
              Effect.as(true),
            ),
          });
          const runtime = yield* fixture.build();
          yield* runtime.applyConfig(tunnel("token"));
          yield* fixture.observe(0);

          // Hold reconciliation in a process probe so config changes queue before fallback.
          const probe = yield* runtime.applyConfig(tunnel("token")).pipe(Effect.forkChild);
          yield* Deferred.await(checking);
          const change = yield* runtime
            .applyConfig(nextConfig)
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* fixture.observe(0, quicDialWarning.repeat(30));
          yield* Deferred.succeed(releaseCheck, undefined);
          yield* Fiber.join(probe);
          yield* Fiber.join(change);
          yield* TestClock.adjust(Duration.zero);

          expect(fixture.killed).toEqual([800]);
          expect(fixture.spawned).toHaveLength(nextConfig ? 2 : 1);
          if (nextConfig) {
            expect(fixture.spawned[1]!.options.env?.TUNNEL_TOKEN).toBe("replacement");
            expect(fixture.spawned[1]!.args).not.toContain("--protocol");
          }
          yield* runtime.applyConfig(null);
          // Buffered output and the old exit cannot revive a removed configuration.
          yield* fixture.emit(0, quicDialWarning.repeat(30));
          yield* TestClock.adjust(Duration.minutes(5));
          expect(fixture.spawned).toHaveLength(nextConfig ? 2 : 1);
          expect(fixture.killed).toEqual(nextConfig ? [800, 801] : [800]);
        }).pipe(Effect.scoped);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts, deduplicates, rotates, and stops the Cloudflare connector", () =>
    Effect.gen(function* () {
      const spawned: Array<ChildProcess.StandardCommand> = [];
      const killed: Array<number> = [];
      let nextPid = 100;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command)) {
            throw new Error("Expected standard command.");
          }
          spawned.push(command);
          const pid = nextPid;
          nextPid += 1;
          const handle = makeHandle({
            pid,
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      yield* runtime.applyConfig(tunnel("token-1"));
      yield* runtime.applyConfig(tunnel("token-1"));
      yield* runtime.applyConfig(tunnel("token-2"));
      const stopped = yield* runtime.applyConfig(null);

      expect(spawned.map((command) => command.command)).toEqual(["cloudflared", "cloudflared"]);
      expect(spawned.map((command) => command.args)).toEqual([
        [...BASE_ARGS, "run"],
        [...BASE_ARGS, "run"],
      ]);
      expect(spawned.map((command) => command.options.env?.TUNNEL_TOKEN)).toEqual([
        "token-1",
        "token-2",
      ]);
      expect(spawned.map((command) => command.options.stdout)).toEqual(["pipe", "pipe"]);
      expect(spawned.map((command) => command.options.stderr)).toEqual(["pipe", "pipe"]);
      expect(spawned.map((command) => command.options.detached)).toEqual([false, false]);
      expect(spawned.map((command) => command.options.shell)).toEqual([false, false]);
      expect(killed).toEqual([100, 101]);
      expect(stopped).toEqual({ status: "disabled" });
    }),
  );

  it.effect("restarts the connector when the active process has exited", () =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const killed: Array<number> = [];
      let firstRunning = true;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = spawned.length === 0 ? 300 : 301;
          spawned.push(pid);
          const handle = makeHandle({
            pid,
            isRunning: () => (pid === 300 ? firstRunning : true),
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      const config = tunnel("token");

      const first = yield* runtime.applyConfig(config);
      firstRunning = false;
      const second = yield* runtime.applyConfig(config);

      expect(first).toEqual({ status: "running" });
      expect(second).toEqual({ status: "running" });
      expect(spawned).toEqual([300, 301]);
      expect(killed).toEqual([300]);
    }),
  );

  it.effect("supervises the active connector and restarts it after process exit", () =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const killed: Array<number> = [];
      const firstExit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const secondSpawned = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = spawned.length === 0 ? 400 : 401;
          spawned.push(pid);
          if (pid === 401) {
            yield* Deferred.succeed(secondSpawned, undefined);
          }
          const handle = makeHandle({
            pid,
            exitCode:
              pid === 400
                ? Deferred.await(firstExit)
                : (Effect.never as Effect.Effect<ChildProcessSpawner.ExitCode>),
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      const started = yield* runtime.applyConfig(tunnel("token"));
      yield* Deferred.succeed(firstExit, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(secondSpawned);

      expect(started).toEqual({ status: "running" });
      expect(spawned).toEqual([400, 401]);
      expect(killed).toEqual([400]);
    }),
  );

  const makeCrashLoopSpawner = (basePid: number, slots: number, output?: string) =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const exits: Array<Deferred.Deferred<ChildProcessSpawner.ExitCode>> = [];
      const spawnSignals: Array<Deferred.Deferred<void>> = [];
      for (let index = 0; index < slots; index += 1) {
        exits.push(yield* Deferred.make<ChildProcessSpawner.ExitCode>());
        spawnSignals.push(yield* Deferred.make<void>());
      }
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const index = spawned.length;
          spawned.push(basePid + index);
          yield* Deferred.succeed(spawnSignals[index]!, undefined);
          const handle = makeHandle({
            pid: basePid + index,
            exitCode: Deferred.await(exits[index]!),
            onKill: () => {},
            ...(output ? { output } : {}),
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      return { spawner, spawned, exits, spawnSignals };
    });

  it.effect("streams each connection change, and drops connected when the connector exits", () =>
    Effect.gen(function* () {
      const { spawner, exits, spawnSignals } = yield* makeCrashLoopSpawner(700, 3, REGISTERED_LINE);
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      const states = yield* runtime.connectionChanges.pipe(
        Stream.map((connection) => connection.state),
        Stream.take(5),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      const settlesAs = (state: string) =>
        runtime.connectionChanges.pipe(
          Stream.filter((connection) => connection.state === state),
          Stream.take(1),
          Stream.runDrain,
        );

      yield* runtime.applyConfig(tunnel("token"));
      yield* settlesAs("connected");
      // The first crash restarts at once. The second reads as crash-looping and
      // waits out a backoff while the exited connector is still the active one.
      yield* Deferred.succeed(exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[1]!);
      yield* settlesAs("connected");
      yield* Deferred.succeed(exits[1]!, ChildProcessSpawner.ExitCode(1));
      yield* settlesAs("failing");
      expect(Array.from(yield* Fiber.join(states))).toEqual([
        "connecting",
        "connected",
        "connecting",
        "connected",
        "connecting",
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reports a connector that keeps exiting early as failing", () =>
    Effect.gen(function* () {
      const { spawner, exits, spawnSignals } = yield* makeCrashLoopSpawner(
        950,
        4,
        "Provided Tunnel token is not valid.\nSee 'cloudflared tunnel run --help'.\n",
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);
      yield* runtime.applyConfig(tunnel("secret-1"));

      // One early exit may be transient.
      yield* Deferred.succeed(exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[1]!);
      expect((yield* runtime.connection).state).toBe("connecting");

      yield* Deferred.succeed(exits[1]!, ChildProcessSpawner.ExitCode(1));
      yield* TestClock.adjust(Duration.millis(1_000));
      yield* Deferred.await(spawnSignals[2]!);
      // cloudflared prints fatal startup errors without a log level.
      expect(yield* runtime.connection).toEqual({
        state: "failing",
        error: "Provided Tunnel token is not valid. See 'cloudflared tunnel run --help'.",
      });

      // Re-applying the same config keeps the verdict; a new one starts over.
      yield* runtime.applyConfig(tunnel("secret-1"));
      expect((yield* runtime.connection).state).toBe("failing");
      yield* runtime.applyConfig(tunnel("secret-2"));
      expect((yield* runtime.connection).state).toBe("connecting");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("backs off restarts while the connector crash-loops", () =>
    Effect.gen(function* () {
      const { spawner, spawned, exits, spawnSignals } = yield* makeCrashLoopSpawner(600, 4);
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      yield* runtime.applyConfig(tunnel("token"));
      expect(spawned).toEqual([600]);

      // The first crash restarts immediately.
      yield* Deferred.succeed(exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[1]!);
      expect(spawned).toEqual([600, 601]);

      // The second rapid crash waits out the base delay before restarting.
      yield* Deferred.succeed(exits[1]!, ChildProcessSpawner.ExitCode(1));
      yield* TestClock.adjust(Duration.millis(999));
      expect(spawned).toEqual([600, 601]);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Deferred.await(spawnSignals[2]!);
      expect(spawned).toEqual([600, 601, 602]);

      // The third rapid crash doubles the delay.
      yield* Deferred.succeed(exits[2]!, ChildProcessSpawner.ExitCode(1));
      yield* TestClock.adjust(Duration.millis(1999));
      expect(spawned).toEqual([600, 601, 602]);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Deferred.await(spawnSignals[3]!);
      expect(spawned).toEqual([600, 601, 602, 603]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("resets the backoff after the connector runs stably", () =>
    Effect.gen(function* () {
      const { spawner, spawned, exits, spawnSignals } = yield* makeCrashLoopSpawner(
        700,
        4,
        REGISTERED_LINE,
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      yield* runtime.applyConfig(tunnel("token"));

      // One rapid crash arms the backoff.
      yield* Deferred.succeed(exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[1]!);

      // The replacement registers and stays up past the stable-uptime window,
      // so its exit restarts immediately and the backoff starts over.
      yield* TestClock.adjust(Duration.millis(30_000));
      yield* Deferred.succeed(exits[1]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[2]!);

      // The next rapid crash waits the base delay, not a doubled one.
      yield* Deferred.succeed(exits[2]!, ChildProcessSpawner.ExitCode(1));
      yield* TestClock.adjust(Duration.millis(999));
      expect(spawned).toEqual([700, 701, 702]);
      yield* TestClock.adjust(Duration.millis(1));
      yield* Deferred.await(spawnSignals[3]!);
      expect(spawned).toEqual([700, 701, 702, 703]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("an explicit config change clears the backoff and preempts a delayed restart", () =>
    Effect.gen(function* () {
      const { spawner, spawned, exits, spawnSignals } = yield* makeCrashLoopSpawner(800, 3);
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      yield* runtime.applyConfig(tunnel("token-1"));
      yield* Deferred.succeed(exits[0]!, ChildProcessSpawner.ExitCode(1));
      yield* Deferred.await(spawnSignals[1]!);

      // Leave the supervisor sleeping on the base delay, then change config.
      yield* Deferred.succeed(exits[1]!, ChildProcessSpawner.ExitCode(1));
      const status = yield* runtime.applyConfig(tunnel("token-2"));
      expect(status).toEqual({ status: "running" });
      expect(spawned).toEqual([800, 801, 802]);

      // The preempted supervisor wakes later and must not spawn a duplicate.
      yield* TestClock.adjust(Duration.millis(60_000));
      expect(spawned).toEqual([800, 801, 802]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("serializes concurrent connector config changes", () =>
    Effect.gen(function* () {
      const spawned: Array<number> = [];
      const killed: Array<number> = [];
      const firstSpawnEntered = yield* Deferred.make<void>();
      const releaseFirstSpawn = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          const pid = 500 + spawned.length;
          spawned.push(pid);
          if (pid === 500) {
            yield* Deferred.succeed(firstSpawnEntered, undefined);
            yield* Deferred.await(releaseFirstSpawn);
          }
          const handle = makeHandle({
            pid,
            onKill: () => {
              killed.push(pid);
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      const first = yield* runtime.applyConfig(tunnel("token-1")).pipe(Effect.forkChild);
      yield* Deferred.await(firstSpawnEntered);
      const second = yield* runtime.applyConfig(tunnel("token-2")).pipe(Effect.forkChild);
      yield* Deferred.succeed(releaseFirstSpawn, undefined);

      yield* Fiber.join(first);
      const status = yield* Fiber.join(second);

      expect(status).toEqual({ status: "running" });
      expect(spawned).toEqual([500, 501]);
      expect(killed).toEqual([500]);
    }),
  );

  it.effect("reports connector spawn failures", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "ChildProcess",
            method: "spawn",
            description: "cloudflared missing",
          }),
        ),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner);

      const status = yield* runtime.applyConfig(tunnel("token"));

      expect(status).toMatchObject({ status: "failed", retryable: true });
    }),
  );

  it.effect("reports a missing relay client executable without spawning", () =>
    Effect.gen(function* () {
      const spawn = vi.fn();
      const spawner = ChildProcessSpawner.make(spawn);
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        relayClient: relayClientLayer({
          resolve: Effect.succeed({ status: "missing", version: RelayClient.CLOUDFLARED_VERSION }),
        }),
      });

      const status = yield* runtime.applyConfig(tunnel("token"));

      expect(status).toEqual({
        status: "failed",
        reason: "The relay client is not installed.",
        retryable: true,
      });
      expect(spawn).not.toHaveBeenCalled();
    }),
  );

  const olderClient = {
    status: "available",
    executablePath: "/managed/2025.9.0/cloudflared",
    source: "managed",
    version: "2025.9.0",
  } as const;
  const pinnedClient = {
    status: "available",
    executablePath: "/managed/pinned/cloudflared",
    source: "managed",
    version: RelayClient.CLOUDFLARED_VERSION,
  } as const;

  it.effect(
    "runs an older relay client while the pinned one installs, then hands off to it and prunes",
    () =>
      Effect.gen(function* () {
        let installed = false;
        const releaseInstall = yield* Deferred.make<void>();
        const pruned = yield* Deferred.make<void>();
        const spawned = yield* Queue.unbounded<string>();
        const olderStopped = yield* Deferred.make<void>();
        const output = yield* Queue.unbounded<Uint8Array>();
        const spawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
            yield* Queue.offer(spawned, executable);
            const handle = makeHandle({
              pid: executable === pinnedClient.executablePath ? 2 : 1,
              onKill: () => {
                if (executable === olderClient.executablePath) {
                  Deferred.doneUnsafe(olderStopped, Effect.void);
                }
              },
              ...(executable === pinnedClient.executablePath
                ? { output: Stream.fromQueue(output) }
                : {}),
            });
            yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
            return handle;
          }),
        );
        const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
          relayClient: relayClientLayer({
            resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
            install: Deferred.await(releaseInstall).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  installed = true;
                  return pinnedClient;
                }),
              ),
            ),
            pruneManagedVersions: Deferred.succeed(pruned, undefined).pipe(Effect.asVoid),
          }),
        });

        expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "running" });
        expect(yield* Queue.take(spawned)).toBe(olderClient.executablePath);

        yield* Deferred.succeed(releaseInstall, undefined);
        expect(yield* Queue.take(spawned)).toBe(pinnedClient.executablePath);
        expect(Option.isNone(yield* Deferred.poll(olderStopped))).toBe(true);

        yield* Queue.offer(output, new TextEncoder().encode(REGISTERED_LINE));
        yield* Deferred.await(olderStopped);
        yield* Deferred.await(pruned);
        expect((yield* runtime.connection).state).toBe("connected");
      }),
  );

  it.effect("installs a missing relay client in the background and then starts it", () =>
    Effect.gen(function* () {
      let installed = false;
      const spawned = yield* Deferred.make<string>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(
            spawned,
            ChildProcess.isStandardCommand(command) ? command.command : "",
          );
          const handle = makeHandle({ pid: 3, onKill: () => {} });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        relayClient: relayClientLayer({
          resolve: Effect.sync(() =>
            installed
              ? pinnedClient
              : { status: "missing" as const, version: RelayClient.CLOUDFLARED_VERSION },
          ),
          install: Effect.sync(() => {
            installed = true;
            return pinnedClient;
          }),
        }),
      });

      expect(yield* runtime.applyConfig(tunnel("token"))).toMatchObject({
        status: "failed",
        retryable: true,
      });
      expect(yield* Deferred.await(spawned)).toBe(pinnedClient.executablePath);
    }),
  );

  it.effect("keeps the older connector when the updated relay client fails to start", () =>
    Effect.gen(function* () {
      let installed = false;
      let olderKilled = false;
      const releaseInstall = yield* Deferred.make<void>();
      const pinnedAttempted = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
          if (executable === pinnedClient.executablePath) {
            yield* Deferred.succeed(pinnedAttempted, undefined);
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
            });
          }
          const handle = makeHandle({
            pid: 6,
            onKill: () => {
              olderKilled = true;
            },
          });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        relayClient: relayClientLayer({
          resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
          install: Deferred.await(releaseInstall).pipe(
            Effect.andThen(
              Effect.sync(() => {
                installed = true;
                return pinnedClient;
              }),
            ),
          ),
        }),
      });
      expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "running" });

      yield* Deferred.succeed(releaseInstall, undefined);
      yield* Deferred.await(pinnedAttempted);
      expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "running" });
      expect(olderKilled).toBe(false);
    }),
  );

  it.effect("reports a restart failure when the older connector exited during a failed swap", () =>
    Effect.gen(function* () {
      let installed = false;
      const releaseInstall = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const executable = ChildProcess.isStandardCommand(command) ? command.command : "";
          if (executable === pinnedClient.executablePath) {
            return yield* PlatformError.systemError({
              _tag: "PermissionDenied",
              module: "ChildProcess",
              method: "spawn",
            });
          }
          const handle = makeHandle({ pid: 12, onKill: () => {}, isRunning: () => !installed });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        relayClient: relayClientLayer({
          resolve: Effect.sync(() => (installed ? pinnedClient : olderClient)),
          install: Deferred.await(releaseInstall).pipe(
            Effect.andThen(
              Effect.sync(() => {
                installed = true;
                return pinnedClient;
              }),
            ),
          ),
        }),
      });
      expect(yield* runtime.applyConfig(tunnel("token"))).toEqual({ status: "running" });

      yield* Deferred.succeed(releaseInstall, undefined);
      yield* Stream.runHead(runtime.restartFailures);
    }),
  );

  it.effect("restarts a self-updated pinned-folder connector once the pin is reinstalled", () =>
    Effect.gen(function* () {
      const executablePath = "/managed/pinned/cloudflared";
      let version = "2026.9.3";
      const releaseInstall = yield* Deferred.make<void>();
      const spawned = yield* Queue.unbounded<string>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.gen(function* () {
          yield* Queue.offer(spawned, version);
          const handle = makeHandle({ pid: 7, onKill: () => {} });
          yield* Effect.addFinalizer(() => handle.kill().pipe(Effect.ignore));
          return handle;
        }),
      );
      const current = () =>
        ({ status: "available", executablePath, source: "managed", version }) as const;
      const runtime = yield* buildCloudManagedEndpointRuntime(spawner, {
        relayClient: relayClientLayer({
          resolve: Effect.sync(current),
          install: Deferred.await(releaseInstall).pipe(
            Effect.andThen(
              Effect.sync(() => {
                version = RelayClient.CLOUDFLARED_VERSION;
                return current();
              }),
            ),
          ),
        }),
      });

      yield* runtime.applyConfig(tunnel("token"));
      expect(yield* Queue.take(spawned)).toBe("2026.9.3");
      yield* Deferred.succeed(releaseInstall, undefined);
      expect(yield* Queue.take(spawned)).toBe(RelayClient.CLOUDFLARED_VERSION);
    }),
  );
});
