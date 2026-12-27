import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
  connectedOrConfiguredAt: Effect.succeed(0),
};
const notConnected = {
  pid: 1,
  readyConnections: 0,
  hostname: null,
  origin: null,
  protocol: null,
  connectedOrConfiguredAt: Effect.succeed(0),
};
const facts = (overrides: Partial<ReachabilityFacts>): ReachabilityFacts => ({
  managedTunnelConfigured: true,
  connector: connected,
  endpoint: null,
  edgeReachable: null,
  exitNode: null,
  connectorStalled: false,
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
    readonly runtimeConfig?: string;
    readonly requestRecovery?: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["requestRecovery"];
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
            requestRecovery: options.requestRecovery ?? (() => Effect.void),
            restartConnector,
            reconnectConnector: options.reconnectConnector ?? (() => Effect.succeed(false)),
            tunnelConnected: options.tunnelConnected ?? Stream.never,
            tunnelWanted: Stream.empty,
            hostWoke: options.hostWoke ?? Stream.never,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        ServerSecretStore.layer.pipe(
          Layer.tap((context) =>
            Context.get(context, ServerSecretStore.ServerSecretStore).set(
              CLOUD_ENDPOINT_RUNTIME_CONFIG,
              new TextEncoder().encode(options.runtimeConfig ?? ""),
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
  it.effect("reports recovery from a brief 530 without a new readiness event", () => {
    let status = 530;
    const layer = reachabilityLayer(
      Effect.sync(() => ({ status, body: { cloudflareError: 1033 } })),
      () => Effect.die("a brief 530 must not restart the connector"),
    );
    return Effect.gen(function* () {
      const reachability = yield* ConnectReachability.ConnectReachability;
      expect(yield* reachability.check).toMatchObject({ cause: "no_connector" });
      status = 200;
      yield* TestClock.adjust(Duration.seconds(15));
      const recovered = yield* reachability.tunnelChanges.pipe(
        Stream.filter((tunnel) => tunnel?.unreachable === false),
        Stream.runHead,
      );
      expect(Option.getOrNull(recovered)?.pid).toBe(connected.pid);
    }).pipe(Effect.provide(layer));
  });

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

const isPublicDnsQuery = (url: string) => url.startsWith("https://1.1.1.1/dns-query");

describe("ConnectReachability DNS failures", () => {
  // Public DNS answers `status` and tells the test each time it is asked, so the test moves
  // the clock only once the check is waiting on it.
  const publicDns = Effect.fnUntraced(function* (status: number) {
    const asked = yield* Queue.unbounded<void>();
    const answer = Queue.offer(asked, undefined).pipe(
      Effect.as({ status: 200, body: JSON.stringify({ Status: status }) }),
    );
    // A new connector's address gets ten seconds, asked once a second, to appear.
    const waitOut = (seconds: number) =>
      Effect.forEach(
        Array.from({ length: seconds }),
        () => Queue.take(asked).pipe(Effect.andThen(TestClock.adjust(Duration.seconds(1)))),
        { discard: true },
      );
    return { asked, answer, waitOut };
  });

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
        const { answer, waitOut } = yield* publicDns(dnsStatus);
        const layer = reachabilityLayer(
          (request) => (isPublicDnsQuery(request.url) ? answer : lookupFailed(lookupCode)),
          () => Effect.succeed(false),
        );
        const check = yield* ConnectReachability.ConnectReachability.use(
          (reachability) => reachability.check,
        ).pipe(Effect.provide(layer), Effect.forkChild);
        if (dnsStatus === 3) yield* waitOut(10);
        expect(yield* Fiber.join(check)).toMatchObject({
          cause: "dns_failed",
          reason: expect.stringContaining(reason),
        });
      }
    }),
  );

  it.effect("asks for recovery only while public DNS keeps missing the name", () =>
    Effect.gen(function* () {
      const recoveries = yield* Queue.unbounded<unknown>();
      const config = {
        providerKind: "cloudflare_tunnel",
        connectorToken: "token",
        tunnelId: "tunnel",
      } as const;
      const [found, serverFailure, notFound] = [0, 2, 3];
      let dnsStatus = found;
      const layer = reachabilityLayer(
        (request) =>
          isPublicDnsQuery(request.url)
            ? Effect.sync(() => ({ status: 200, body: JSON.stringify({ Status: dnsStatus }) }))
            : lookupFailed("ENOTFOUND"),
        () => Effect.die("a missing DNS record must not restart the connector"),
        {
          runtimeConfig: JSON.stringify(config),
          requestRecovery: (requested, reason) =>
            Queue.offer(recoveries, { requested, reason }).pipe(Effect.asVoid),
        },
      );
      yield* Effect.gen(function* () {
        const { check } = yield* ConnectReachability.ConnectReachability;
        const checkAfterMinutes = (minutes: number) =>
          TestClock.adjust(Duration.minutes(minutes)).pipe(Effect.andThen(check));

        // A stale local answer or a public resolver failure is not a missing record.
        yield* check;
        yield* checkAfterMinutes(10);
        dnsStatus = notFound;
        yield* check;
        yield* checkAfterMinutes(4);
        dnsStatus = serverFailure;
        yield* checkAfterMinutes(1);
        dnsStatus = notFound;
        yield* check;
        yield* checkAfterMinutes(4);
        expect(yield* Queue.size(recoveries)).toBe(0);

        yield* checkAfterMinutes(1);
        // The scheduled check may be the one that asks, so wait for its request.
        const asked = { requested: config, reason: { dnsMissing: true } };
        expect(yield* Queue.take(recoveries)).toEqual(asked);

        // Public DNS can repeat the old answer for 30 minutes after a repair, and a resolver
        // failure in between does not make the next request due sooner.
        dnsStatus = serverFailure;
        yield* checkAfterMinutes(1);
        dnsStatus = notFound;
        yield* check;
        yield* checkAfterMinutes(28);
        expect(yield* Queue.size(recoveries)).toBe(0);
        yield* checkAfterMinutes(1);
        expect(yield* Queue.take(recoveries)).toEqual(asked);
      }).pipe(Effect.provide(layer));
    }),
  );

  // The relay's zone caches "not found" for 30 minutes, so asking the local (often shared LAN)
  // resolver for a name public DNS has not published yet breaks it for every device there.
  it.effect("does not look up the address locally before public DNS has it", () =>
    Effect.gen(function* () {
      const requested: Array<string> = [];
      const { answer, waitOut } = yield* publicDns(3);
      const layer = reachabilityLayer(
        (request) => {
          requested.push(request.url);
          return isPublicDnsQuery(request.url) ? answer : lookupFailed("ENOTFOUND");
        },
        () => Effect.succeed(false),
      );
      const check = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(Effect.provide(layer), Effect.forkChild);
      yield* waitOut(9);
      expect(requested.filter((url) => url.startsWith(`https://${connected.hostname}/`))).toEqual(
        [],
      );
      yield* waitOut(1);
      expect(yield* Fiber.join(check)).toMatchObject({ cause: "dns_failed" });
    }),
  );

  // 1.1.1.1 can keep its own "not found" from before publication while the address works.
  it.effect("looks the address up once the wait for public DNS ends", () =>
    Effect.gen(function* () {
      const { asked, answer, waitOut } = yield* publicDns(3);
      const layer = reachabilityLayer(
        (request) =>
          isPublicDnsQuery(request.url) ? answer : Effect.succeed({ status: 200, body: "" }),
        () => Effect.succeed(false),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        const first = yield* reachability.check.pipe(Effect.forkChild);
        yield* waitOut(9);
        // A check that starts late in the wait shares its end. Both have asked by then.
        const second = yield* reachability.check.pipe(Effect.forkChild);
        yield* Queue.take(asked);
        yield* waitOut(1);
        expect(yield* Fiber.join(first)).toMatchObject({ status: "reachable" });
        expect(yield* Fiber.join(second)).toMatchObject({ status: "reachable" });
        // The wait belongs to the connector, so later checks do not repeat it.
        const askedBefore = yield* Queue.size(asked);
        expect(yield* reachability.check).toMatchObject({ status: "reachable" });
        expect(yield* Queue.size(asked)).toBe(askedBefore);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("stops waiting at the deadline while public DNS is slow to answer", () =>
    Effect.gen(function* () {
      const { asked, answer } = yield* publicDns(3);
      const lookedUpAt = yield* Queue.unbounded<number>();
      const layer = reachabilityLayer(
        (request) =>
          isPublicDnsQuery(request.url)
            ? Effect.tap(answer, () => Effect.sleep(Duration.millis(3900)))
            : Clock.currentTimeMillis.pipe(
                Effect.flatMap((now) => Queue.offer(lookedUpAt, now)),
                Effect.as({ status: 200, body: "" }),
              ),
        () => Effect.succeed(false),
      );
      const check = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(Effect.provide(layer), Effect.forkChild);
      // Asked at 0, 4.9 and 9.8 seconds; the third answer would arrive at 13.7.
      yield* Queue.take(asked);
      const started = yield* Clock.currentTimeMillis;
      yield* TestClock.adjust(Duration.seconds(10));
      expect((yield* Queue.take(lookedUpAt)) - started).toBe(10_000);
      expect(yield* Fiber.join(check)).toMatchObject({ status: "reachable" });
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
      const fetch: typeof globalThis.fetch = async (url, init) => {
        if (isPublicDnsQuery(String(url))) return new Response(JSON.stringify({ Status: 0 }));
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
