import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { it as effectIt } from "@effect/vitest";
import * as NodeNet from "node:net";
import type * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "./DirectEndpoints.ts";
import * as PrivateNetworkListener from "./PrivateNetworkListener.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import { resolveBoundEndpoints } from "./DirectEndpoints.ts";

const INTERFACES: ReturnType<typeof NodeOS.networkInterfaces> = {
  lo0: [
    {
      address: "127.0.0.1",
      netmask: "255.0.0.0",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: true,
      cidr: "127.0.0.1/8",
    },
  ],
  en0: [
    {
      address: "192.168.1.10",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "192.168.1.10/24",
    },
    {
      address: "fe80::1",
      netmask: "ffff:ffff:ffff:ffff::",
      family: "IPv6",
      mac: "aa:bb:cc:dd:ee:ff",
      internal: false,
      cidr: "fe80::1/64",
      scopeid: 4,
    },
  ],
  en1: [
    {
      address: "203.0.113.20",
      netmask: "255.255.255.0",
      family: "IPv4",
      mac: "aa:bb:cc:dd:ee:00",
      internal: false,
      cidr: "203.0.113.20/24",
    },
  ],
  utun4: [
    {
      address: "100.101.102.103",
      netmask: "255.255.255.255",
      family: "IPv4",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "100.101.102.103/32",
    },
    {
      address: "fd7a:115c:a1e0::1",
      netmask: "ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
      family: "IPv6",
      mac: "00:00:00:00:00:00",
      internal: false,
      cidr: "fd7a:115c:a1e0::1/128",
      scopeid: 0,
    },
  ],
};

const virtualInterface = (address: string, mac = "02:42:ac:11:00:01") => [
  {
    address,
    netmask: "255.255.0.0",
    family: "IPv4" as const,
    mac,
    internal: false,
    cidr: `${address}/16`,
  },
];

describe("resolveBoundEndpoints", () => {
  it("lists every external IPv4 address for a wildcard bind, tagging the tailnet one", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces: INTERFACES,
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
    ]);
  });

  it("skips container, VM, hotspot and VPN tunnel networks, which other devices rarely share", () => {
    const interfaces = {
      ...INTERFACES,
      docker0: virtualInterface("172.17.0.1"),
      "br-3f2a1b4c5d6e": virtualInterface("172.18.0.1"),
      "br-lan": virtualInterface("192.168.10.20", "aa:bb:cc:dd:ee:20"),
      virbr0: virtualInterface("192.168.122.1"),
      "vEthernet (WSL)": virtualInterface("172.24.0.1"),
      "LAN-Verbindung* 10": virtualInterface("192.168.137.1"),
      utun40: virtualInterface("198.19.2.2"),
      bridge100: virtualInterface("192.168.64.1"),
      vmbr0: virtualInterface("192.168.1.20"),
      fhciowner: virtualInterface("10.221.0.1"),
    };
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces,
        isolatedBridges: new Set(["fhciowner"]),
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
      { kind: "lan", httpBaseUrl: "http://192.168.10.20:3773/" },
      { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
    ]);
  });

  it("skips Kubernetes service and Calico tunnel addresses, which no client reaches", () => {
    const interfaces = {
      ...INTERFACES,
      "kube-ipvs0": [...virtualInterface("10.233.0.1"), ...virtualInterface("10.233.0.3")],
      tunl0: virtualInterface("10.234.5.1", "00:00:00:00:00:00"),
    };
    expect(
      resolveBoundEndpoints({ platform: "linux", host: "0.0.0.0", port: 3773, interfaces }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
    ]);
  });

  it("never reports a public address, which would carry the credential over plain HTTP", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "203.0.113.20",
        port: 3773,
        interfaces: INTERFACES,
      }),
    ).toEqual([]);
  });

  it("reports only the tailnet address on a cloud VM, whose private network no client shares", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3773,
        interfaces: INTERFACES,
        onCloudVm: true,
      }),
    ).toEqual([{ kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" }]);
  });
});

const TAILSCALE_STATUS_JSON = JSON.stringify({
  Self: { DNSName: "bb-1.tail1234.ts.net.", TailscaleIPs: ["100.64.1.2"] },
});

const layerTailscaleUp = Layer.succeed(
  ChildProcessSpawner.ChildProcessSpawner,
  ChildProcessSpawner.make(() =>
    Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(TAILSCALE_STATUS_JSON)),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      }),
    ),
  ),
);

const T3_DESCRIPTOR_BODY = JSON.stringify({
  environmentId: "serve-test",
  label: "Serve test",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
});

const serveProbeResponse = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(status === 200 ? T3_DESCRIPTOR_BODY : null, { status }),
  );

const layerConnect = (
  tunnelWanted: Stream.Stream<boolean> = Stream.empty,
  listen: PrivateNetworkListener.PrivateNetworkListener["Service"]["listen"] = () =>
    Effect.die("unused"),
) =>
  Layer.merge(
    Layer.succeed(PrivateNetworkListener.PrivateNetworkListener, { listen }),
    Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, {
      applyConfig: () => Effect.die("unused"),
      inspectConnector: Effect.succeed(null),
      readinessChanged: Stream.empty,
      recoveryRequests: Stream.empty,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.empty,
      tunnelWanted,
      withLinkStateLock: (effect) => effect,
    }),
  );

const layerServeConfig = (
  host: string,
  options?: { readonly port?: number; readonly servePort?: number },
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host,
      port: options?.port ?? 3773,
      tailscaleServeEnabled: true,
      tailscaleServePort: options?.servePort ?? 443,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-" })),
    Layer.provide(NodeServices.layer),
    Layer.merge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("serve-test")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
    ),
  );

describe("DirectEndpoints Tailscale Serve", () => {
  effectIt.effect(
    "returns bound endpoints during validation and reuses only a completed Serve result",
    () =>
      Effect.gen(function* () {
        const status = yield* Ref.make(200);
        const finishProbe = yield* Deferred.make<void>();
        const probeStarted = yield* Deferred.make<void>();
        const revalidationStarted = yield* Deferred.make<void>();
        const finishRevalidation = yield* Deferred.make<void>();
        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("192.168.1.10"),
              layerConnect(),
              NodeFileSystem.layer,
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Deferred.succeed(probeStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(finishProbe)),
                    Effect.andThen(Ref.get(status)),
                    Effect.tap((status) =>
                      status === 502
                        ? Deferred.succeed(revalidationStarted, undefined).pipe(
                            Effect.andThen(Deferred.await(finishRevalidation)),
                          )
                        : Effect.void,
                    ),
                    Effect.map((status) => serveProbeResponse(request, status)),
                  ),
                ),
              ),
            ),
          ),
        );
        const resolving = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(probeStarted);
        const bound = { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" };
        expect(yield* service.resolveAvailable()).toEqual([bound]);
        yield* Deferred.succeed(finishProbe, undefined);
        const validated = yield* Fiber.join(resolving);
        expect(validated).toEqual([
          bound,
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Ref.set(status, 502);
        const revalidating = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(revalidationStarted);
        expect(yield* service.resolveAvailable()).toEqual(validated);
        yield* Deferred.succeed(finishRevalidation, undefined);
        expect(yield* Fiber.join(revalidating)).toEqual([bound]);
        expect(yield* service.resolveAvailable()).toEqual([bound]);
      }),
  );

  effectIt.effect(
    "keeps the newer interface capture when an older async bridge check completes last",
    () =>
      Effect.gen(function* () {
        const olderBridgeCheckStarted = yield* Deferred.make<void>();
        const finishOlderBridgeCheck = yield* Deferred.make<void>();
        const olderResolveBridgeStarted = yield* Deferred.make<void>();
        const finishOlderResolveBridge = yield* Deferred.make<void>();
        const lanOnly: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
        };
        const lanPlusSecond: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
          en2: virtualInterface("192.168.1.20", "aa:bb:cc:dd:ee:02"),
        };
        const lanPlusThird: ReturnType<typeof NodeOS.networkInterfaces> = {
          en0: INTERFACES.en0,
          en3: virtualInterface("192.168.1.30", "aa:bb:cc:dd:ee:03"),
        };
        let currentInterfaces = lanOnly;
        let en0Checks = 0;

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0"),
              layerConnect(),
              Layer.succeed(HostProcess.Platform, "linux"),
              Layer.succeed(HostProcess.NetworkInterfaces, () => currentInterfaces),
              Layer.succeed(
                FileSystem.FileSystem,
                FileSystem.makeNoop({
                  exists: (path) => {
                    if (path === "/sys/class/net/en0/bridge") {
                      en0Checks += 1;
                      if (en0Checks === 1) {
                        return Deferred.succeed(olderBridgeCheckStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishOlderBridgeCheck)),
                          Effect.as(false),
                        );
                      }
                      if (en0Checks === 3) {
                        return Deferred.succeed(olderResolveBridgeStarted, undefined).pipe(
                          Effect.andThen(Deferred.await(finishOlderResolveBridge)),
                          Effect.as(false),
                        );
                      }
                    }
                    return Effect.succeed(false);
                  },
                }),
              ),
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );

        const expectedSecond = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.20:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ];
        const expectedThird = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.30:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ];

        // Older resolveAvailable captures lanOnly, then blocks in async Linux bridge checks.
        const olderAvailable = yield* Effect.forkScoped(service.resolveAvailable());
        yield* Deferred.await(olderBridgeCheckStarted);

        // Newer resolve() captures lanPlusSecond after Serve succeeds and finishes first.
        currentInterfaces = lanPlusSecond;
        const newerResolved = yield* service.resolve();
        expect(newerResolved).toEqual(expectedSecond);

        // Older bridge check completes last and must not regress to the older capture.
        yield* Deferred.succeed(finishOlderBridgeCheck, undefined);
        expect(yield* Fiber.join(olderAvailable)).toEqual(expectedSecond);

        // Reverse direction: older resolve() blocks in bridge checks while a newer resolveAvailable()
        // captures lanPlusThird (dropping en2) and completes first.
        const olderResolve = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(olderResolveBridgeStarted);

        currentInterfaces = lanPlusThird;
        expect(yield* service.resolveAvailable()).toEqual(expectedThird);

        yield* Deferred.succeed(finishOlderResolveBridge, undefined);
        expect(yield* Fiber.join(olderResolve)).toEqual(expectedThird);
      }),
  );

  effectIt.effect(
    "omits plain-HTTP tailnet endpoints whenever Tailscale Serve terminates HTTPS on the backend port",
    () =>
      Effect.gen(function* () {
        const probeOutcome = yield* Ref.make<"matched" | "other-https" | "unreachable">("matched");
        const makeService = (input: {
          readonly host?: string;
          readonly port: number;
          readonly servePort: number;
          readonly interfaces?: ReturnType<typeof NodeOS.networkInterfaces>;
        }) =>
          DirectEndpoints.make.pipe(
            Effect.provide(
              Layer.mergeAll(
                layerServeConfig(input.host ?? "0.0.0.0", {
                  port: input.port,
                  servePort: input.servePort,
                }),
                layerConnect(),
                Layer.succeed(HostProcess.Platform, "darwin"),
                Layer.succeed(HostProcess.NetworkInterfaces, () => input.interfaces ?? INTERFACES),
                NodeFileSystem.layer,
                layerTailscaleUp,
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((request) =>
                    Ref.get(probeOutcome).pipe(
                      Effect.flatMap((outcome) =>
                        outcome === "unreachable"
                          ? Effect.fail(
                              new HttpClientError.HttpClientError({
                                reason: new HttpClientError.TransportError({
                                  request,
                                  cause: new Error("ECONNREFUSED"),
                                }),
                              }),
                            )
                          : Effect.succeed(
                              serveProbeResponse(request, outcome === "matched" ? 200 : 502),
                            ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );

        // Same port (3773) + matched Serve: omit http://<tailnet-ip>:3773/, keep LAN HTTP and Tailscale HTTPS.
        const samePort = yield* makeService({ port: 3773, servePort: 3773 });
        expect(yield* samePort.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net:3773/" },
        ]);
        expect(yield* samePort.resolveAvailable()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net:3773/" },
        ]);

        // Another HTTPS listener (or Serve 502) on the same port omits both HTTPS and plain-HTTP tailnet.
        yield* Ref.set(probeOutcome, "other-https");
        expect(yield* samePort.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        ]);

        // If Serve stops listening (transport failure), plain-HTTP tailnet returns.
        yield* Ref.set(probeOutcome, "unreachable");
        expect(yield* samePort.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        ]);

        // IPv4-only Tailscale tunnel (matched via TailscaleIPs) is stripped while non-Tailscale CGNAT stays.
        yield* Ref.set(probeOutcome, "matched");
        const ipv4OnlyTailnet = yield* makeService({
          port: 3773,
          servePort: 3773,
          interfaces: {
            en0: INTERFACES.en0,
            utun3: virtualInterface("100.85.0.1"),
            utun5: virtualInterface("100.64.1.2"),
          },
        });
        expect(yield* ipv4OnlyTailnet.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "lan", httpBaseUrl: "http://100.85.0.1:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net:3773/" },
        ]);

        // Explicit non-canonical Tailscale IPv6 bind is still classified as tailnet and omitted.
        const explicitIpv6 = yield* makeService({
          host: "FD7A:115C:A1E0::1",
          port: 3773,
          servePort: 3773,
        });
        expect(yield* explicitIpv6.resolve()).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net:3773/" },
        ]);

        // Different ports (443 vs 3773): keep both plain-HTTP tailnet and Tailscale HTTPS.
        const differentPort = yield* makeService({ port: 3773, servePort: 443 });
        expect(yield* differentPort.resolve()).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);

        // Status lookup and HTTPS probe have separate deadlines: a 2.5s Windows-speed status check
        // followed by a stalled 200 body still finishes within the probe's 1.8s budget as "other-https".
        const slowStatusStalledProbe = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", { port: 3773, servePort: 3773 }),
              layerConnect(),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.NetworkInterfaces, () => INTERFACES),
              NodeFileSystem.layer,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.sleep("2500 millis").pipe(
                    Effect.as(
                      ChildProcessSpawner.makeHandle({
                        pid: ChildProcessSpawner.ProcessId(1),
                        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                        exitStatus: Effect.succeed({
                          _tag: "Exited",
                          code: ChildProcessSpawner.ExitCode(0),
                        }),
                        isRunning: Effect.succeed(false),
                        kill: () => Effect.void,
                        unref: Effect.succeed(Effect.void),
                        stdin: Sink.drain,
                        stdout: Stream.make(new TextEncoder().encode(TAILSCALE_STATUS_JSON)),
                        stderr: Stream.empty,
                        all: Stream.empty,
                        getInputFd: () => Sink.drain,
                        getOutputFd: () => Stream.empty,
                      }),
                    ),
                  ),
                ),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      new Response(
                        new ReadableStream({
                          start() {
                            // Never closes so body decode hits the probe deadline.
                          },
                        }),
                        { status: 200, headers: { "content-type": "application/json" } },
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
        const stalledFiber = yield* Effect.forkScoped(slowStatusStalledProbe.resolve());
        yield* TestClock.adjust("2500 millis");
        yield* TestClock.adjust("1800 millis");
        expect(yield* Fiber.join(stalledFiber)).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
        ]);

        // Overlapping discoveries: an older slow "other-https" result must not overwrite a newer
        // "unreachable" result that already restored the plain-HTTP tailnet endpoint.
        const olderProbeStarted = yield* Deferred.make<void>();
        const finishOlderProbe = yield* Deferred.make<void>();
        let probeAttempt = 0;
        const overlapping = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", { port: 3773, servePort: 3773 }),
              layerConnect(),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.NetworkInterfaces, () => INTERFACES),
              NodeFileSystem.layer,
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => {
                  probeAttempt += 1;
                  if (probeAttempt === 1) {
                    return Deferred.succeed(olderProbeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishOlderProbe)),
                      Effect.as(serveProbeResponse(request, 502)),
                    );
                  }
                  return Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({
                        request,
                        cause: new Error("ECONNREFUSED"),
                      }),
                    }),
                  );
                }),
              ),
            ),
          ),
        );
        const olderDiscovery = yield* Effect.forkScoped(overlapping.resolve());
        yield* Deferred.await(olderProbeStarted);
        const newerResult = yield* overlapping.resolve();
        expect(newerResult).toEqual([
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3773/" },
        ]);
        yield* Deferred.succeed(finishOlderProbe, undefined);
        expect(yield* Fiber.join(olderDiscovery)).toEqual(newerResult);
        expect(yield* overlapping.resolveAvailable()).toEqual(newerResult);

        // If a later Tailscale status lookup fails after Serve was learned, preserve the HTTPS
        // URL and keep suppressing the plain-HTTP tailnet endpoint.
        const failStatus = yield* Ref.make(false);
        const transientStatusFailure = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0", { port: 3773, servePort: 3773 }),
              layerConnect(),
              Layer.succeed(HostProcess.Platform, "darwin"),
              Layer.succeed(HostProcess.NetworkInterfaces, () => INTERFACES),
              NodeFileSystem.layer,
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Ref.get(failStatus).pipe(
                    Effect.map((failing) =>
                      ChildProcessSpawner.makeHandle({
                        pid: ChildProcessSpawner.ProcessId(1),
                        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(failing ? 1 : 0)),
                        exitStatus: Effect.succeed({
                          _tag: "Exited",
                          code: ChildProcessSpawner.ExitCode(failing ? 1 : 0),
                        }),
                        isRunning: Effect.succeed(false),
                        kill: () => Effect.void,
                        unref: Effect.succeed(Effect.void),
                        stdin: Sink.drain,
                        stdout: failing
                          ? Stream.empty
                          : Stream.make(new TextEncoder().encode(TAILSCALE_STATUS_JSON)),
                        stderr: Stream.empty,
                        all: Stream.empty,
                        getInputFd: () => Sink.drain,
                        getOutputFd: () => Stream.empty,
                      }),
                    ),
                  ),
                ),
              ),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
              ),
            ),
          ),
        );
        const learned = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net:3773/" },
        ];
        expect(yield* transientStatusFailure.resolve()).toEqual(learned);
        yield* Ref.set(failStatus, true);
        expect(yield* transientStatusFailure.resolve()).toEqual(learned);
        expect(yield* transientStatusFailure.resolveAvailable()).toEqual(learned);
      }),
  );
});

describe("DirectEndpoints over T3 Connect", () => {
  const makeLinked = Effect.fnUntraced(function* (
    platform: NodeJS.Platform,
    files: Readonly<Record<string, string>> = {},
  ) {
    const tunnelWanted = yield* Queue.unbounded<boolean>();
    const listened = yield* Queue.unbounded<ReadonlyArray<string>>();
    const service = yield* DirectEndpoints.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.effect(
            ServerConfig.ServerConfig,
            Effect.map(ServerConfig.ServerConfig, (config) => ({
              ...config,
              host: undefined,
              loopbackByDefault: true,
              tailscaleServeEnabled: false,
            })),
          ).pipe(Layer.provide(layerServeConfig("127.0.0.1"))),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("connect-test")),
            getDescriptor: Effect.die("unused"),
          }),
          // Another process holds the port on the tailnet address.
          layerConnect(Stream.fromQueue(tunnelWanted), (addresses) =>
            Queue.offer(listened, addresses).pipe(
              Effect.as(new Set(addresses.filter((address) => address === "192.168.1.10"))),
            ),
          ),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.NetworkInterfaces, () => INTERFACES),
          FileSystem.layerNoop({
            exists: () => Effect.succeed(false),
            readFileString: (path) => Effect.succeed(files[path] ?? ""),
          }),
          layerTailscaleUp,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
          ),
        ),
      ),
    );
    return { service, tunnelWanted, listened };
  });

  effectIt.effect("opens a loopback server to private networks only while T3 Connect is on", () =>
    Effect.gen(function* () {
      // Skip the real 169.254.169.254 probe so cloud VMs match non-cloud hosts.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeNet.Socket.prototype, "connect").mockImplementation(function (
            this: NodeNet.Socket,
          ) {
            return this.destroy();
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const { service, tunnelWanted, listened } = yield* makeLinked("darwin");
      expect(yield* service.resolve()).toEqual([]);
      expect(yield* Queue.take(listened)).toEqual([]);

      // The listeners open with the link, before any device asks for an address.
      yield* Queue.offer(tunnelWanted, true);
      expect(yield* Queue.take(listened)).toEqual(["192.168.1.10", "100.101.102.103"]);
      expect(yield* service.resolve()).toEqual([
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3773/" },
      ]);
      yield* Queue.take(listened);

      yield* Queue.offer(tunnelWanted, false);
      expect(yield* Queue.take(listened)).toEqual([]);
      expect(yield* service.resolve()).toEqual([]);
    }),
  );

  effectIt.effect.each([
    [
      "a known DMI vendor",
      { "/sys/class/dmi/id/sys_vendor": "QEMU\n", "/proc/cpuinfo": "flags\t\t: fpu sse2\n" },
    ],
    ["the CPU flag alone", { "/proc/cpuinfo": "flags\t\t: fpu sse2 hypervisor lahf_lm\n" }],
  ] as const)("opens only Tailscale on a virtual machine, told by %s", ([, files]) =>
    Effect.gen(function* () {
      const { tunnelWanted, listened } = yield* makeLinked("linux", files);
      yield* Queue.offer(tunnelWanted, true);
      expect(yield* Queue.take(listened)).toEqual(["100.101.102.103"]);
    }),
  );
});

describe("probeCloudMetadata", () => {
  const probeAgainst = (onConnection: (socket: NodeNet.Socket) => void) =>
    Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve) => {
            const server = NodeNet.createServer(onConnection);
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) => Effect.sync(() => server.close()),
    ).pipe(
      Effect.flatMap((server) =>
        DirectEndpoints.probeCloudMetadata(
          "127.0.0.1",
          (server.address() as NodeNet.AddressInfo).port,
        ),
      ),
    );

  effectIt.effect("does not treat a bare TCP accept as a metadata service", () =>
    Effect.gen(function* () {
      expect(yield* probeAgainst((socket) => socket.destroy())).toBe(false);
    }),
  );

  effectIt.effect("detects a metadata service that answers over HTTP", () =>
    Effect.gen(function* () {
      expect(
        yield* probeAgainst((socket) =>
          socket.once("data", () => socket.end("HTTP/1.0 401 Unauthorized\r\n\r\n")),
        ),
      ).toBe(true);
    }),
  );
});
