import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeNet from "node:net";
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
  edge: null,
  exitNode: null,
  ...overrides,
});

describe("classifyReachability", () => {
  it.each([
    [{ kind: "status", status: 502 }, "origin_unreachable"],
    [{ kind: "network_error" }, "timeout"],
  ] as const)("maps endpoint result %o to %s", (endpoint, cause) => {
    expect(classifyReachability(facts({ endpoint, edge: "reachable" }), checkedAt)).toMatchObject({
      status: "unreachable",
      cause,
    });
  });

  it("reports argotunnel.com DNS failure instead of blocked port 7844", () => {
    const result = classifyReachability(
      facts({ connector: notConnected, edge: "dns_failed" }),
      checkedAt,
    );
    expect(result).toMatchObject({
      status: "unreachable",
      cause: "dns_failed",
      reason: expect.stringContaining("argotunnel.com"),
      fix: expect.stringContaining("DNS"),
    });
  });

  it("reports argotunnel.com DNS failure and network unreachable when no connector is running", () => {
    expect(
      classifyReachability(facts({ connector: null, edge: "dns_failed" }), checkedAt),
    ).toMatchObject({
      status: "unreachable",
      cause: "dns_failed",
      reason: expect.stringContaining("argotunnel.com"),
    });
    expect(
      classifyReachability(facts({ connector: null, edge: "network_unreachable" }), checkedAt),
    ).toMatchObject({
      status: "unreachable",
      cause: "timeout",
      reason: "The network is unreachable from this machine.",
    });
  });

  it.each(["reachable", "unreachable", null] as const)(
    "keeps connector_not_running when connector is null and edge is %s",
    (edge) => {
      expect(classifyReachability(facts({ connector: null, edge }), checkedAt)).toMatchObject({
        status: "unreachable",
        cause: "connector_not_running",
      });
    },
  );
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
    readonly managedTunnelConfigured?: boolean;
    readonly connector?: ManagedEndpointRuntime.ConnectorFacts | null;
    readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly resolveExecutable?: SpawnExecutableResolver;
    readonly httpClient?: Layer.Layer<HttpClient.HttpClient>;
    readonly edge?:
      | ConnectReachability.EdgeProbe
      | ((host: string) => ConnectReachability.EdgeProbe);
  } = {},
) =>
  ConnectReachability.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ManagedEndpointRuntime.CloudManagedEndpointRuntime,
          ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
            applyConfig: () => Effect.die("unused"),
            inspectConnector: Effect.succeed(
              options.connector === undefined ? connected : options.connector,
            ),
            readinessChanged: Stream.never,
            recoveryRequests: Stream.never,
            requestRecovery: () => Effect.void,
            restartConnector,
            tunnelConnected: Stream.never,
            tunnelWanted: Stream.empty,
            withLinkStateLock: (effect) => effect,
          }),
        ),
        ServerSecretStore.layer.pipe(
          Layer.tap((context) =>
            options.managedTunnelConfigured === false
              ? Effect.void
              : Context.get(context, ServerSecretStore.ServerSecretStore).set(
                  CLOUD_ENDPOINT_RUNTIME_CONFIG,
                  new Uint8Array(),
                ),
          ),
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-connect-reachability-" }),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
        Layer.succeed(ConnectReachability.TcpConnector, (host) =>
          Effect.succeed(
            typeof options.edge === "function" ? options.edge(host) : (options.edge ?? "reachable"),
          ),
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
          edge: "unreachable",
        }),
      );
      expect(result).toMatchObject({ cause: "edge_unreachable", hint: exitNodeHint });
      expect(counter.spawns).toBe(1);
    }),
  );

  it.effect("names the exit node when edge DNS fails and exposes it while connector is down", () =>
    Effect.gen(function* () {
      const { counter, spawner } = countingSpawner();
      const layer = reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
        connector: null,
        spawner,
        resolveExecutable: tailscaleOnPath,
        edge: "dns_failed",
      });
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        const result = yield* reachability.check;
        expect(result).toMatchObject({
          cause: "dns_failed",
          reason: expect.stringContaining("argotunnel.com"),
          hint: exitNodeHint,
        });
        expect(counter.spawns).toBe(1);
        expect(
          Option.getOrNull(yield* reachability.latest({ configured: true, connectorPid: null })),
        ).toEqual(result);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("does not query the exit node when connector is down without edge DNS failure", () =>
    Effect.gen(function* () {
      for (const edge of ["reachable", "unreachable"] as const) {
        const { counter, spawner } = countingSpawner();
        const result = yield* runCheck(
          reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
            connector: null,
            spawner,
            resolveExecutable: tailscaleOnPath,
            edge,
          }),
        );
        expect(result).toMatchObject({ cause: "connector_not_running" });
        expect(counter.spawns).toBe(0);
      }
    }),
  );

  it.effect("combines partial edge probe results without falsely reporting DNS failure", () =>
    Effect.gen(function* () {
      const mixedFailure = yield* runCheck(
        reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
          connector: notConnected,
          edge: (host) => (host.startsWith("region1.") ? "dns_failed" : "unreachable"),
        }),
      );
      expect(mixedFailure).toMatchObject({ cause: "edge_unreachable" });

      const mixedSuccess = yield* runCheck(
        reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
          connector: notConnected,
          edge: (host) => (host.startsWith("region1.") ? "dns_failed" : "reachable"),
        }),
      );
      expect(mixedSuccess).toMatchObject({ cause: "connector_not_ready" });
    }),
  );

  it.effect("skips edge and exit-node probes when T3 Connect is not linked", () =>
    Effect.gen(function* () {
      const { counter, spawner } = countingSpawner();
      let probed = false;
      const result = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(
        Effect.provide(
          reachabilityLayer(Effect.succeed({ status: 200, body: "" }), noRestart, {
            managedTunnelConfigured: false,
            connector: null,
            spawner,
            resolveExecutable: tailscaleOnPath,
            edge: () => {
              probed = true;
              return "dns_failed";
            },
          }),
        ),
      );
      expect(result).toMatchObject({ cause: "not_linked" });
      expect(probed).toBe(false);
      expect(counter.spawns).toBe(0);
    }),
  );
});

describe("probeTcp", () => {
  it.effect("distinguishes DNS failures from post-lookup TCP outcomes", () =>
    Effect.gen(function* () {
      const unresolvable = yield* ConnectReachability.probeTcp("this-does-not-exist.invalid", 7844);
      expect(unresolvable).toBe("dns_failed");

      const hangingDns = yield* ConnectReachability.probeTcp("region1.v2.argotunnel.com", 7844, {
        timeoutMs: 50,
        lookup: () => {},
      });
      expect(hangingDns).toBe("dns_failed");

      const listeningPort = yield* Effect.acquireUseRelease(
        Effect.promise(
          () =>
            new Promise<NodeNet.Server>((resolve, reject) => {
              const server = NodeNet.createServer();
              server.once("error", reject);
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.gen(function* () {
            const address = server.address();
            if (address === null || typeof address === "string") {
              return yield* Effect.die("expected TCP address");
            }
            expect(yield* ConnectReachability.probeTcp("127.0.0.1", address.port)).toBe(
              "reachable",
            );
            return address.port;
          }),
        (server) =>
          Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
      );

      expect(yield* ConnectReachability.probeTcp("localhost", listeningPort)).toBe("unreachable");
      expect(yield* ConnectReachability.probeTcp("127.0.0.1", listeningPort)).toBe("unreachable");
    }),
  );
});
