// @effect-diagnostics nodeBuiltinImport:off - reads the user guide to check its anchors.
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";

import { T3_CONNECT_TROUBLESHOOTING_SECTIONS } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution, type SpawnExecutableResolver } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { classifyReachability, type ReachabilityFacts } from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

vi.mock("node:net", { spy: true });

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
    [{ kind: "status", status: 530 }, "no_connector"],
    [{ kind: "status", status: 530, cloudflareError: "1033" }, "no_connector"],
    [{ kind: "status", status: 530, cloudflareError: "1016" }, "dns_failed"],
    [{ kind: "status", status: 530, cloudflareError: "1001" }, "unexpected_response"],
    [{ kind: "network_error" }, "timeout"],
  ] as const)("maps endpoint result %o to %s", (endpoint, cause) => {
    expect(classifyReachability(facts({ endpoint, edgeReachable: true }), checkedAt)).toMatchObject(
      { status: "unreachable", cause },
    );
  });

  it("keeps the endpoint cause when the TCP edge test cannot explain it", () => {
    // QUIC (UDP) can connect while TCP 7844 is blocked.
    expect(
      classifyReachability(
        facts({ endpoint: { kind: "status", status: 502 }, edgeReachable: false }),
        checkedAt,
      ),
    ).toMatchObject({ cause: "origin_unreachable" });
    expect(
      classifyReachability(
        facts({
          connector: {
            pid: 1,
            readyConnections: null,
            hostname: "env.example.test",
            origin: null,
            protocol: null,
          },
          endpoint: { kind: "status", status: 502 },
          edgeReachable: false,
        }),
        checkedAt,
      ),
    ).toMatchObject({ cause: "origin_unreachable" });
    // Failed DNS also fails the edge lookups.
    expect(
      classifyReachability(
        facts({
          connector: {
            pid: 1,
            readyConnections: null,
            hostname: "env.example.test",
            origin: null,
            protocol: null,
          },
          endpoint: { kind: "dns_failed" },
          edgeReachable: false,
        }),
        checkedAt,
      ),
    ).toMatchObject({ cause: "dns_failed" });
  });

  it("waits on a connector that has not connected while the edge answers", () => {
    expect(
      classifyReachability(facts({ connector: notConnected, edgeReachable: true }), checkedAt),
    ).toMatchObject({ cause: "connector_not_ready" });
  });

  it("does not point an unlinked server at a background service it may not have", () => {
    // Desktop and `t3 serve` run the server without a background service.
    const result = classifyReachability(facts({ managedTunnelConfigured: false }), checkedAt);
    expect(result).toMatchObject({ cause: "not_linked" });
    expect(result.status === "unreachable" && result.fix).not.toContain("t3 service");
  });
});

interface ServedResponse {
  readonly status: number;
  readonly body: string | ReadableStream<Uint8Array> | { readonly cloudflareError: number };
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
) =>
  ConnectReachability.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
          inspectConnector: Effect.succeed(connected),
          readinessChanged: Stream.never,
          restartConnector,
        }),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          get: () => Effect.succeedSome(new Uint8Array()),
        }),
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
          ChildProcessSpawner.make(() => Effect.die("no tailscale")),
        ),
      ),
    ),
  );

const mockEdgeConnect = () =>
  vi.spyOn(NodeNet, "connect").mockImplementation(() => {
    const socket = new NodeNet.Socket();
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });

describe("ConnectReachability stale connector recovery", () => {
  it.effect("restarts cloudflared when Cloudflare has no connector but it reports ready", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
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

  it.effect("starts a new streak after a healthy check that a newer check overtook", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const restartTimes = yield* Queue.unbounded<number>();
      const healthyRequested = yield* Deferred.make<void>();
      const healthyAnswer = yield* Deferred.make<void>();
      let status = 530;
      const layer = reachabilityLayer(
        Effect.gen(function* () {
          const served = status;
          if (served === 200) {
            yield* Deferred.succeed(healthyRequested, undefined);
            yield* Deferred.await(healthyAnswer);
          }
          return { status: served, body: { cloudflareError: 1033 } };
        }),
        (_pid, stillDead) =>
          stillDead.pipe(
            Effect.tap((dead) =>
              dead
                ? Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) => Queue.offer(restartTimes, now)),
                  )
                : Effect.void,
            ),
          ),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        const startedAt = yield* Clock.currentTimeMillis;
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(1));

        // The healthy answer arrives after a newer check already reported the tunnel dead.
        status = 200;
        const healthy = yield* Effect.forkChild(reachability.check);
        yield* Deferred.await(healthyRequested);
        status = 530;
        yield* reachability.check;
        yield* Deferred.succeed(healthyAnswer, undefined);
        expect(yield* Fiber.join(healthy)).toMatchObject({ status: "reachable" });

        // The grace period starts again at the next dead check, a minute after the first one.
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        expect((yield* Queue.take(restartTimes)) - startedAt).toBe(
          Duration.toMillis(Duration.minutes(3)),
        );
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("rejects a restart when an overtaken healthy check finishes while it waits", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const healthyRequested = yield* Deferred.make<void>();
      const healthyAnswer = yield* Deferred.make<void>();
      const restartRequested = yield* Deferred.make<void>();
      const releaseRestart = yield* Deferred.make<void>();
      const guardChecks = yield* Queue.unbounded<boolean>();
      let status = 530;
      const layer = reachabilityLayer(
        Effect.gen(function* () {
          const served = status;
          if (served === 200) {
            yield* Deferred.succeed(healthyRequested, undefined);
            yield* Deferred.await(healthyAnswer);
          }
          return { status: served, body: { cloudflareError: 1033 } };
        }),
        (_pid, stillDead) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(restartRequested, undefined);
            yield* Deferred.await(releaseRestart);
            const accepted = yield* stillDead;
            yield* Queue.offer(guardChecks, accepted);
            return accepted;
          }),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.check;
        yield* TestClock.adjust(Duration.seconds(119));

        status = 200;
        const healthy = yield* Effect.forkChild(reachability.check);
        yield* Deferred.await(healthyRequested);
        status = 530;
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Deferred.await(restartRequested);

        yield* Deferred.succeed(healthyAnswer, undefined);
        expect(yield* Fiber.join(healthy)).toMatchObject({ status: "reachable" });
        yield* Deferred.succeed(releaseRestart, undefined);
        expect(yield* Queue.take(guardChecks)).toBe(false);

        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.size(guardChecks)).toBe(0);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.take(guardChecks)).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("drops the confirming check of a streak that already ended", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const restarts = yield* Queue.unbounded<number>();
      let status = 530;
      let requests = 0;
      const layer = reachabilityLayer(
        Effect.sync(() => {
          requests += 1;
          return { status, body: { cloudflareError: 1033 } };
        }),
        (pid, stillDead) =>
          stillDead.pipe(Effect.tap((dead) => (dead ? Queue.offer(restarts, pid) : Effect.void))),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(1));
        status = 200;
        yield* reachability.check;
        status = 530;
        yield* reachability.check;

        const before = requests;
        yield* TestClock.adjust(Duration.minutes(1));
        expect(requests).toBe(before);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("keeps a 530 whose error body never finishes", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      let markBodyRead = () => {};
      const bodyRead = new Promise<void>((resolve) => {
        markBodyRead = resolve;
      });
      const layer = reachabilityLayer(
        Effect.sync(() => ({
          status: 530,
          body: new ReadableStream({
            pull: () => {
              markBodyRead();
              return new Promise<void>(() => {});
            },
          }),
        })),
        () => Effect.succeed(false),
      );
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;
        const check = yield* Effect.forkChild(reachability.check);
        yield* Effect.promise(() => bodyRead);
        yield* TestClock.adjust(Duration.seconds(2));
        expect(yield* Fiber.join(check)).toMatchObject({ cause: "no_connector" });
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("ConnectReachability DNS failures", () => {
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

  it.effect("reports a getaddrinfo EBUSY as a DNS failure", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
      const layer = reachabilityLayer(lookupFailed("EBUSY"), () => Effect.succeed(false));
      const result = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(Effect.provide(layer));
      expect(result).toMatchObject({ status: "unreachable", cause: "dns_failed" });
    }),
  );

  // A local "not found" cached before the relay published the record looks like a missing
  // record. Public DNS tells them apart.
  it.effect("says whether the name exists in public DNS", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeConnect();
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

describe("T3 Connect troubleshooting links", () => {
  it("each section names a heading in the user guide", () => {
    const guide = NodeFS.readFileSync(
      new URL("../../../../docs/user/t3-connect-troubleshooting.md", import.meta.url),
      "utf8",
    );
    // GitHub's heading anchors: lowercase, drop punctuation, spaces become hyphens.
    const anchors = new Set(
      [...guide.matchAll(/^#{2,3} (.+)$/gm)].map(([, heading]) =>
        heading!
          .toLowerCase()
          .replace(/[^\p{L}\p{N} _-]/gu, "")
          .replace(/ /g, "-"),
      ),
    );
    for (const section of T3_CONNECT_TROUBLESHOOTING_SECTIONS) {
      expect(anchors, section).toContain(section);
    }
  });
});

describe("ConnectReachability tailscale and edge probes", () => {
  const encoder = new TextEncoder();
  const exitNodeStatusJson = JSON.stringify({
    ExitNodeStatus: { Online: true },
    Peer: {
      peer1: { ExitNode: true, DNSName: "exit-box.tail.ts.net." },
    },
  });

  const makeTailscaleHandle = (stdout: string) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(1),
      exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.drain,
      stdout: Stream.make(encoder.encode(stdout)),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });

  const mockEdgeError = () =>
    vi.spyOn(NodeNet, "connect").mockImplementation(() => {
      const socket = new NodeNet.Socket();
      queueMicrotask(() => socket.emit("error", new Error("ETIMEDOUT")));
      return socket;
    });

  const makeProbeLayer = (options: {
    readonly connector: ManagedEndpointRuntime.ConnectorFacts;
    readonly respond: Served | ((request: HttpClientRequest.HttpClientRequest) => Served);
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly resolveExecutable: SpawnExecutableResolver;
    readonly platform?: NodeJS.Platform;
  }) =>
    ConnectReachability.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ManagedEndpointRuntime.CloudManagedEndpointRuntime)({
            inspectConnector: Effect.succeed(options.connector),
            readinessChanged: Stream.never,
            restartConnector: () => Effect.succeed(false),
          }),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: () => Effect.succeedSome(new Uint8Array()),
          }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              (Effect.isEffect(options.respond) ? options.respond : options.respond(request)).pipe(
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
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, options.spawner),
          Layer.succeed(SpawnExecutableResolution, options.resolveExecutable),
          Layer.succeed(HostProcess.Platform, options.platform ?? "linux"),
        ),
      ),
    );

  it.effect("skips spawning tailscale and records no failed spans when tailscale is missing", () =>
    Effect.gen(function* () {
      using _connect = mockEdgeError();
      let spawns = 0;
      const observedSpans: Array<string> = [];
      const failedSpans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            observedSpans.push(options.name);
            if (Exit.isFailure(exit)) failedSpans.push(options.name);
            end(endTime, exit);
          };
          return span;
        },
      });
      const layer = makeProbeLayer({
        connector: notConnected,
        respond: Effect.succeed({ status: 200, body: "" }),
        spawner: ChildProcessSpawner.make(() => {
          spawns += 1;
          return Effect.die("tailscale is not installed");
        }),
        resolveExecutable: () => undefined,
      });

      const result = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(Effect.provide(layer), Effect.withTracer(tracer));

      expect(result).toMatchObject({
        status: "unreachable",
        cause: "edge_unreachable",
        hint: "A VPN, proxy, or firewall may block it.",
      });
      expect(observedSpans).toContain("ConnectReachability.check");
      expect(failedSpans).toEqual([]);
      expect(spawns).toBe(0);
    }),
  );

  it.effect(
    "reports an active Tailscale exit node when the CLI is available on Linux, macOS, or Windows",
    () =>
      Effect.gen(function* () {
        for (const [platform, resolveExecutable] of [
          [
            "linux",
            (command: string) => (command === "tailscale" ? "/usr/bin/tailscale" : undefined),
          ],
          [
            "darwin",
            (command: string) =>
              command === "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
                ? command
                : undefined,
          ],
          [
            "win32",
            (command: string) =>
              command === "tailscale.exe"
                ? "C:\\Program Files\\Tailscale\\tailscale.exe"
                : undefined,
          ],
        ] as const) {
          using _connect = mockEdgeError();
          let spawns = 0;
          const layer = makeProbeLayer({
            connector: notConnected,
            respond: Effect.succeed({ status: 200, body: "" }),
            spawner: ChildProcessSpawner.make(() => {
              spawns += 1;
              return Effect.succeed(makeTailscaleHandle(exitNodeStatusJson));
            }),
            resolveExecutable,
            platform,
          });

          const result = yield* ConnectReachability.ConnectReachability.use(
            (reachability) => reachability.check,
          ).pipe(Effect.provide(layer));

          expect(spawns).toBe(1);
          expect(result).toMatchObject({
            status: "unreachable",
            cause: "edge_unreachable",
            hint: 'Tailscale exit node "exit-box" is on. Traffic to Cloudflare goes through it.',
          });
        }
      }),
  );

  it.effect(
    "skips unused edge and Tailscale probes when the endpoint or edge already decides the cause",
    () =>
      Effect.gen(function* () {
        const onPath: SpawnExecutableResolver = (command) =>
          command === "tailscale" ? "/usr/bin/tailscale" : undefined;

        {
          using connectSpy = mockEdgeConnect();
          let spawns = 0;
          const layer = makeProbeLayer({
            connector: notConnected,
            respond: Effect.succeed({ status: 200, body: "" }),
            spawner: ChildProcessSpawner.make(() => {
              spawns += 1;
              return Effect.succeed(makeTailscaleHandle(exitNodeStatusJson));
            }),
            resolveExecutable: onPath,
          });

          const result = yield* ConnectReachability.ConnectReachability.use(
            (reachability) => reachability.check,
          ).pipe(Effect.provide(layer));

          expect(result).toMatchObject({ status: "unreachable", cause: "connector_not_ready" });
          expect(connectSpy).toHaveBeenCalled();
          expect(spawns).toBe(0);
        }

        for (const [status, body, cause] of [
          [502, "", "origin_unreachable"],
          [530, { cloudflareError: 1033 }, "no_connector"],
        ] as const) {
          using connectSpy = mockEdgeConnect();
          let spawns = 0;
          const layer = makeProbeLayer({
            connector: connected,
            respond: Effect.succeed({ status, body }),
            spawner: ChildProcessSpawner.make(() => {
              spawns += 1;
              return Effect.succeed(makeTailscaleHandle(exitNodeStatusJson));
            }),
            resolveExecutable: onPath,
          });

          const result = yield* ConnectReachability.ConnectReachability.use(
            (reachability) => reachability.check,
          ).pipe(Effect.provide(layer));

          expect(result).toMatchObject({ status: "unreachable", cause });
          expect(connectSpy).not.toHaveBeenCalled();
          expect(spawns).toBe(0);
        }

        {
          using connectSpy = mockEdgeConnect();
          let spawns = 0;
          const dnsError = Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request: HttpClientRequest.get("https://env.example.test"),
                cause: new TypeError("fetch failed", {
                  cause: Object.assign(new Error("getaddrinfo ENOTFOUND env.example.test"), {
                    code: "ENOTFOUND",
                    syscall: "getaddrinfo",
                    hostname: "env.example.test",
                  }),
                }),
              }),
            }),
          );
          const layer = makeProbeLayer({
            connector: connected,
            respond: (request) =>
              request.url.startsWith("https://1.1.1.1/dns-query")
                ? Effect.succeed({ status: 200, body: JSON.stringify({ Status: 0 }) })
                : dnsError,
            spawner: ChildProcessSpawner.make(() => {
              spawns += 1;
              return Effect.succeed(makeTailscaleHandle(exitNodeStatusJson));
            }),
            resolveExecutable: onPath,
          });

          const result = yield* ConnectReachability.ConnectReachability.use(
            (reachability) => reachability.check,
          ).pipe(Effect.provide(layer));

          expect(result).toMatchObject({
            status: "unreachable",
            cause: "dns_failed",
            hint: 'Tailscale exit node "exit-box" is on. Traffic to Cloudflare goes through it.',
          });
          expect(connectSpy).not.toHaveBeenCalled();
          expect(spawns).toBe(1);
        }
      }),
  );
});
