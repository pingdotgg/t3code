import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientError,
  HttpClientRequest,
  HttpClientResponse,
} from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG } from "./config.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { classifyReachability, type ReachabilityFacts } from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

const checkedAt = "2026-10-19T00:00:00.000Z";
const connected = {
  pid: 1,
  readyConnections: 4,
  hostname: "env.example.test",
  origin: null,
  protocol: "quic",
};
const notConnected = { pid: 1, readyConnections: 0, hostname: null, origin: null, protocol: null };
const facts = (overrides: Partial<ReachabilityFacts>): ReachabilityFacts => ({
  managedTunnelConfigured: true,
  connector: connected,
  endpoint: null,
  edgeReachable: null,
  exitNode: null,
  ...overrides,
});

describe("classifyReachability", () => {
  it.each([
    [{ kind: "status", status: 502 }, "origin_unreachable"],
    [{ kind: "network_error" }, "timeout"],
  ] as const)("maps endpoint result %o to %s", (endpoint, cause) => {
    expect(classifyReachability(facts({ endpoint, edgeReachable: true }), checkedAt)).toMatchObject(
      { status: "unreachable", cause },
    );
  });
});

interface ServedResponse {
  readonly status: number;
  readonly body: string | { readonly cloudflareError: number };
}

// What Cloudflare serves for its 530 page: HTML unless the client accepts JSON.
const cloudflareErrorPage = (request: HttpClientRequest.HttpClientRequest, code: number) =>
  request.headers.accept === "application/json"
    ? JSON.stringify({ status: 530, error_code: code, error_name: "tunnel_error" })
    : `<!doctype html><h1><span>Error</span> <span>${code}</span></h1>`;

type Served = Effect.Effect<ServedResponse, HttpClientError.HttpClientError>;

const reachabilityLayer = (
  respond: Served | ((request: HttpClientRequest.HttpClientRequest) => Served),
  restartConnector: (pid: number, stillDead: Effect.Effect<boolean>) => Effect.Effect<boolean>,
  options: {
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly resolveExecutable?: SpawnExecutableResolver;
    readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
    readonly edgeReachable?: boolean;
    readonly reconnectConnector?: (reason: string) => Effect.Effect<boolean>;
    readonly tunnelConnected?: Stream.Stream<void>;
    readonly hostWoke?: Stream.Stream<void>;
  } = {},
) =>
  ConnectReachability.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
            applyConfig: () => Effect.die("unused"),
            inspectConnector: Effect.succeed(options.connector ?? connected),
            readinessChanged: Stream.never,
            recoveryRequests: Stream.never,
            requestRecovery: () => Effect.void,
            restartConnector,
            reconnectConnector: options.reconnectConnector ?? (() => Effect.succeed(false)),
            tunnelConnected: options.tunnelConnected ?? Stream.never,
            hostWoke: options.hostWoke ?? Stream.never,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        ServerSecretStore.layer.pipe(
          Layer.tap((context) =>
            Context.get(context, ServerSecretStore.ServerSecretStore).set(
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              new Uint8Array(),
            ),
          ),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-connect-reachability-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.succeed(ConnectReachability.TcpConnector, () =>
          Effect.succeed(options.edgeReachable ?? true),
        ),
        options.httpClient ??
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              (Effect.isEffect(respond) ? respond : respond(request)).pipe(
                Effect.map(({ status, body }) =>
                  HttpClientResponse.fromWeb(
                    request,
                    new Response(
                      typeof body === "object" && "cloudflareError" in body
                        ? cloudflareErrorPage(request, body.cloudflareError)
                        : body,
                      { status },
                    ),
                  ),
                ),
              ),
            ),
          ),
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          options.spawner ?? ChildProcessSpawner.make(() => Effect.die("no tailscale")),
        ),
        Layer.succeed(SpawnExecutableResolution, options.resolveExecutable ?? (() => undefined)),
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

describe("ConnectReachability stale connector recovery", () => {
  it.effect("restarts cloudflared when Cloudflare has no connector but it reports ready", () =>
    Effect.gen(function* () {
      const restarts = yield* Queue.unbounded<number>();
      // Cloudflare answers 530 while cloudflared still reports four ready connections.
      let status = 530;
      let body = { cloudflareError: 1033 };
      const layer = reachabilityLayer(
        Effect.sync(() => ({ status, body })),
        (pid, stillDead) =>
          stillDead.pipe(Effect.tap((dead) => (dead ? Queue.offer(restarts, pid) : Effect.void))),
      );
      // The scheduled checks run in the layer's scope, so the assertions run inside it.
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;

        // The first sighting schedules its own confirming check two minutes later.
        expect(yield* reachability.check).toMatchObject({ cause: "no_connector" });
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.size(restarts)).toBe(0);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);

        // A restart that did not help doubles the wait.
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.size(restarts)).toBe(0);
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);

        // Reaching the endpoint resets the wait, and a 530 for a broken DNS record is left alone.
        status = 200;
        expect(yield* reachability.check).toMatchObject({ status: "reachable" });
        status = 530;
        body = { cloudflareError: 1016 };
        expect(yield* reachability.check).toMatchObject({ cause: "dns_failed" });
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.size(restarts)).toBe(0);

        body = { cloudflareError: 1033 };
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("ConnectReachability latest result", () => {
  // Turning T3 Connect off and on stores the same config but starts a new connector.
  it.effect("hides a result checked against a connector that has since been replaced", () =>
    Effect.gen(function* () {
      const layer = reachabilityLayer(Effect.succeed({ status: 200, body: "" }), () =>
        Effect.succeed(false),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.check;
        const running = { configured: true, connectorPid: connected.pid };
        expect(Option.isSome(yield* reachability.latest(running))).toBe(true);
        expect(Option.getOrNull(yield* Stream.runHead(reachability.tunnelChanges))).toEqual({
          pid: connected.pid,
          hostname: connected.hostname,
          unreachable: false,
        });
        expect(
          Option.isNone(yield* reachability.latest({ configured: true, connectorPid: null })),
        ).toBe(true);
        expect(
          Option.isNone(
            yield* reachability.latest({ configured: true, connectorPid: connected.pid + 1 }),
          ),
        ).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );
});

// undici wraps getaddrinfo's error in `TypeError: fetch failed`. glibc behind
// systemd-resolved can report an NXDOMAIN as EBUSY rather than ENOTFOUND.
const lookupFailed = (code: string) =>
  Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("https://env.example.test"),
        cause: new TypeError("fetch failed", {
          cause: Object.assign(new Error(`getaddrinfo ${code} env.example.test`), {
            code,
            syscall: "getaddrinfo",
            hostname: "env.example.test",
          }),
        }),
      }),
    }),
  );

describe("ConnectReachability DNS failures", () => {
  // A local "not found" cached before the relay published the record looks like a missing
  // record. Public DNS tells them apart.
  it.effect("says whether the name exists in public DNS", () =>
    Effect.gen(function* () {
      for (const [lookupCode, dnsStatus, reason] of [
        ["ENOTFOUND", 0, "old cached answer"],
        ["ENOTFOUND", 3, "missing from public DNS"],
        // The local resolver did not answer, so nothing it cached is to blame.
        ["EAI_AGAIN", 0, "does not resolve from this machine"],
      ] as const) {
        const layer = reachabilityLayer(
          (request) =>
            request.url.startsWith("https://1.1.1.1/dns-query")
              ? Effect.succeed({ status: 200, body: JSON.stringify({ Status: dnsStatus }) })
              : lookupFailed(lookupCode),
          () => Effect.succeed(false),
        );
        const result = yield* ConnectReachability.ConnectReachability.use(
          (reachability) => reachability.check,
        ).pipe(Effect.provide(layer));
        expect(result).toMatchObject({
          cause: "dns_failed",
          reason: expect.stringContaining(reason),
        });
      }
    }),
  );
});

// After wake a cached address can resolve before the route returns, so connect fails instead.
const connectFailed = (...codes: ReadonlyArray<string>) => {
  const attempts = codes.map((code) =>
    Object.assign(new Error(`connect ${code}`), { code, syscall: "connect" }),
  );
  const cause =
    attempts.length === 1
      ? attempts[0]
      : Object.assign(new AggregateError(attempts), { code: codes[0] });
  return Effect.fail(
    new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        request: HttpClientRequest.get("https://env.example.test"),
        cause: new TypeError("fetch failed", { cause }),
      }),
    }),
  );
};

describe("ConnectReachability connect failures", () => {
  it.effect("reports no route only when every address had none", () =>
    Effect.gen(function* () {
      for (const [codes, unreachable] of [
        [["ENETUNREACH"], true],
        [["ENETUNREACH", "ENETUNREACH"], true],
        [["ENETUNREACH", "ECONNREFUSED"], false],
      ] as const) {
        const result = yield* ConnectReachability.ConnectReachability.use(
          (reachability) => reachability.check,
        ).pipe(
          Effect.provide(reachabilityLayer(connectFailed(...codes), () => Effect.succeed(false))),
        );
        const reason = result.status === "unreachable" ? result.reason : null;
        expect(reason === "The network is unreachable from this machine.").toBe(unreachable);
      }
    }),
  );
});

describe("ConnectReachability endpoint probe", () => {
  it.effect("reports a redirect as the endpoint's answer without following it", () =>
    Effect.gen(function* () {
      const redirectModes: Array<RequestInit["redirect"]> = [];
      // Following the redirect would reach a host that answers 200.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        redirectModes.push(init?.redirect);
        return init?.redirect === "manual"
          ? new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })
          : new Response("{}", { status: 200 });
      };
      const result = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(
        Effect.provide(
          reachabilityLayer(Effect.die("unused"), () => Effect.succeed(false), {
            httpClient: FetchHttpClient.layer,
          }),
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(redirectModes).toEqual(["manual"]);
      expect(result.status).not.toBe("reachable");
    }),
  );
});

describe("ConnectReachability tailscale and edge probes", () => {
  const exitNodeStatusJson = JSON.stringify({
    ExitNodeStatus: { Online: true },
    Peer: { peer1: { ExitNode: true, DNSName: "exit-box.tail.ts.net." } },
  });
  const exitNodeHint =
    'Tailscale exit node "exit-box" is on. Traffic to Cloudflare goes through it.';
  const tailscaleOnPath: SpawnExecutableResolver = (command) =>
    command === "tailscale" ? "/usr/bin/tailscale" : undefined;

  const countingSpawner = () => {
    const counter = { spawns: 0 };
    const spawner = ChildProcessSpawner.make(() => {
      counter.spawns += 1;
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(new TextEncoder().encode(exitNodeStatusJson)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });
    return { counter, spawner };
  };

  const runCheck = (layer: ReturnType<typeof reachabilityLayer>) =>
    ConnectReachability.ConnectReachability.use((reachability) => reachability.check).pipe(
      Effect.provide(layer),
    );
  const noRestart = () => Effect.succeed(false);

  it.effect("names the exit node when the edge is unreachable", () =>
    Effect.gen(function* () {
      const { counter, spawner } = countingSpawner();
      const result = yield* runCheck(
        reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
          connector: notConnected,
          spawner,
          resolveExecutable: tailscaleOnPath,
          edgeReachable: false,
        }),
      );
      expect(result).toMatchObject({ cause: "edge_unreachable", hint: exitNodeHint });
      expect(counter.spawns).toBe(1);
    }),
  );
});

describe("ConnectReachability wake recovery and manual reconnect", () => {
  // Checks read the real secret store, so they finish on their own fiber some time later.
  const reachableAgain = (reachability: ConnectReachability.ConnectReachability["Service"]) =>
    reachability.tunnelChanges.pipe(
      Stream.filter((tunnel) => tunnel?.unreachable === false),
      Stream.take(1),
      Stream.runDrain,
    );

  it.effect("does not restart a healthy connector after host wake", () =>
    Effect.gen(function* () {
      const reconnects: Array<string> = [];
      const layer = reachabilityLayer(
        Effect.succeed({ status: 200, body: "" }),
        () => Effect.succeed(false),
        {
          reconnectConnector: (reason) =>
            Effect.sync(() => {
              reconnects.push(reason);
              return true;
            }),
        },
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.recoverAfterWake;
        // Lets the wake fiber start its settle delay before the clock moves past it.
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(4));
        yield* reachableAgain(reachability);
        expect(reconnects).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("immediately restarts an unreachable connector after host wake and rechecks", () =>
    Effect.gen(function* () {
      const reconnects = yield* Queue.unbounded<string>();
      const tunnelConnected = yield* Queue.unbounded<void>();
      let status = 530;
      let body: { cloudflareError: number } | string = { cloudflareError: 1033 };
      const layer = reachabilityLayer(
        Effect.sync(() => ({ status, body })),
        () => Effect.succeed(false),
        {
          reconnectConnector: (reason) =>
            Effect.gen(function* () {
              yield* Queue.offer(reconnects, reason);
              status = 200;
              body = "";
              yield* Queue.offer(tunnelConnected, undefined);
              return true;
            }),
          tunnelConnected: Stream.fromQueue(tunnelConnected),
        },
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.recoverAfterWake;
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.seconds(4));
        expect(yield* Queue.take(reconnects)).toBe("host-wake");
        yield* reachableAgain(reachability);
        expect(
          yield* reachability.latest({ configured: true, connectorPid: connected.pid }),
        ).toEqual(Option.some(expect.objectContaining({ status: "reachable" })));
        expect(yield* Queue.size(reconnects)).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "reconnect restarts the connector manually and returns a fresh reachability result",
    () =>
      Effect.gen(function* () {
        const reconnects: Array<string> = [];
        const tunnelConnected = yield* Queue.unbounded<void>();
        let status = 530;
        let body: { cloudflareError: number } | string = { cloudflareError: 1033 };
        const layer = reachabilityLayer(
          Effect.sync(() => ({ status, body })),
          () => Effect.succeed(false),
          {
            reconnectConnector: (reason) =>
              Effect.gen(function* () {
                reconnects.push(reason);
                status = 200;
                body = "";
                yield* Queue.offer(tunnelConnected, undefined);
                return true;
              }),
            tunnelConnected: Stream.fromQueue(tunnelConnected),
          },
        );
        yield* Effect.gen(function* () {
          const reachability = yield* ConnectReachability.ConnectReachability;
          const result = yield* reachability.reconnect;
          expect(reconnects).toEqual(["manual"]);
          expect(result).toMatchObject({ status: "reachable" });
        }).pipe(Effect.provide(layer));
      }),
  );
});
