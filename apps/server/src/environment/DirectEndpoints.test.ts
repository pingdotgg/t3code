import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ServerDirectEndpoint,
  type TailscaleServeFailure,
} from "@t3tools/contracts";
import { it as effectIt } from "@effect/vitest";
import type * as NodeOS from "node:os";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { manageTailscaleServe } from "@t3tools/tailscale";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it, vi } from "vite-plus/test";

let mockedNetworkInterfaces: (() => ReturnType<typeof NodeOS.networkInterfaces>) | undefined;
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeOS>();
  return {
    ...actual,
    networkInterfaces: () => mockedNetworkInterfaces?.() ?? actual.networkInterfaces(),
  };
});

import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "./DirectEndpoints.ts";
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

  it("skips container and VM networks, which only this machine reaches", () => {
    const interfaces = {
      ...INTERFACES,
      docker0: virtualInterface("172.17.0.1"),
      "br-3f2a1b": virtualInterface("172.18.0.1"),
      virbr0: virtualInterface("192.168.122.1"),
      "vEthernet (WSL)": virtualInterface("172.24.0.1"),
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

const layerServeConfig = (host = "127.0.0.1") =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host,
      port: 3773,
      tailscaleServeEnabled: true,
      tailscaleServePort: 443,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-direct-" })),
    Layer.provide(NodeServices.layer),
    Layer.merge(
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("serve-test")),
        getDescriptor: Effect.die("unused"),
      }),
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

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mockedNetworkInterfaces = () => currentInterfaces;
          }),
          () =>
            Effect.sync(() => {
              mockedNetworkInterfaces = undefined;
            }),
        );

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("0.0.0.0"),
              Layer.succeed(HostProcess.Platform, "linux"),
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
    "records Serve failures, retries after transient startup/permission failures, and clears on recovery",
    () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        const makeHandle = (input: {
          readonly exitCode?: number;
          readonly stdout?: string;
          readonly stderr?: string;
        }) =>
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(input.exitCode ?? 0),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: input.stdout ? Stream.make(encoder.encode(input.stdout)) : Stream.empty,
            stderr: input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          });

        let attempt = 0;
        let serveActive = false;

        const spawnerLayer = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.sync(() => {
              const args = command._tag === "StandardCommand" ? command.args : [];
              if (args[0] === "serve" && args[1] === "status") {
                attempt += 1;
                // Attempt 1: Tailscale daemon not up yet (reboot/login race).
                if (attempt === 1) {
                  return makeHandle({
                    exitCode: 1,
                    stderr: "failed to connect to local tailscaled: connection refused",
                  });
                }
                return makeHandle({ stdout: "{}" });
              }
              if (args[0] === "status") {
                return makeHandle({
                  stdout: JSON.stringify({
                    BackendState: "Running",
                    Self: {
                      DNSName: "bb-1.tail1234.ts.net.",
                      TailscaleIPs: ["100.64.1.2"],
                      CapMap: { https: [] },
                    },
                  }),
                });
              }
              if (args[0] === "serve" && args[1] === "--bg") {
                // Attempt 2: permission denied (user not operator yet).
                if (attempt === 2) {
                  return makeHandle({
                    exitCode: 1,
                    stderr: "sending serve config: Access denied: serve config denied",
                  });
                }
                // Attempt 3: succeeds after operator set.
                serveActive = true;
                return makeHandle({});
              }
              return makeHandle({});
            }),
          ),
        );

        const baseLayer = Layer.mergeAll(
          layerServeConfig("127.0.0.1"),
          Layer.succeed(HostProcess.Platform, "linux"),
          NodeFileSystem.layer,
          spawnerLayer,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(serveProbeResponse(request, serveActive ? 200 : 502)),
            ),
          ),
          Layer.mock(NetService.NetService)({
            hasListenerOnHost: () => Effect.succeed(false),
          }),
        );

        const service = yield* DirectEndpoints.make.pipe(Effect.provide(baseLayer));
        const streamedEndpoints = yield* Queue.unbounded<ReadonlyArray<ServerDirectEndpoint>>();
        const streamedFailures = yield* Queue.unbounded<TailscaleServeFailure | undefined>();
        yield* service.streamDirectEndpoints.pipe(
          Stream.runForEach((endpoints) => Queue.offer(streamedEndpoints, endpoints)),
          Effect.forkScoped,
        );
        yield* service.streamTailscaleServeFailure.pipe(
          Stream.runForEach((failure) => Queue.offer(streamedFailures, failure)),
          Effect.forkScoped,
        );
        // Drain the initial emissions before starting the Serve manager.
        expect(yield* Queue.take(streamedEndpoints)).toEqual([]);
        expect(yield* Queue.take(streamedFailures)).toBeUndefined();

        const scope = yield* Scope.make("sequential");
        yield* manageTailscaleServe({
          localPort: 3773,
          servePort: 443,
          onFailure: service.reportTailscaleServe,
        }).pipe(Scope.provide(scope), Effect.provide(baseLayer));

        expect(yield* Queue.take(streamedFailures)).toEqual({
          reason: "not-running",
          servePort: 443,
        });
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "not-running",
          servePort: 443,
        });

        // First retry after 5s hits permission-denied and updates the failure reason.
        yield* TestClock.adjust("5 seconds");
        expect(yield* Queue.take(streamedFailures)).toEqual({
          reason: "permission-denied",
          servePort: 443,
        });
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "permission-denied",
          servePort: 443,
        });

        // Second retry after 10s succeeds, clears the failure, and publishes the endpoint.
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.take(streamedFailures)).toBeUndefined();
        const publishedEndpoints = yield* Queue.take(streamedEndpoints);
        expect(publishedEndpoints).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.resolveAvailable()).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.getTailscaleServeFailure).toBeUndefined();

        yield* Scope.close(scope, Exit.void);
      }),
  );

  effectIt.effect("clears recorded failure once resolve() verifies the Serve HTTPS endpoint", () =>
    Effect.gen(function* () {
      const service = yield* DirectEndpoints.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerServeConfig("127.0.0.1"),
            NodeFileSystem.layer,
            layerTailscaleUp,
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => Effect.succeed(serveProbeResponse(request, 200))),
            ),
          ),
        ),
      );
      yield* service.recordTailscaleServeFailure({ reason: "https-disabled", servePort: 443 });
      expect(yield* service.getTailscaleServeFailure).toEqual({
        reason: "https-disabled",
        servePort: 443,
      });

      const endpoints = yield* service.resolve();
      expect(endpoints).toEqual([
        { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
      ]);
      expect(yield* service.getTailscaleServeFailure).toBeUndefined();
    }),
  );

  effectIt.effect(
    "recovers Serve discovery after failed revalidation, withdraws on takeover, and keeps a diagnostic until verified",
    () =>
      Effect.gen(function* () {
        let probeStatus = 502;
        let probeCalls = 0;
        const staleProbeStarted = yield* Deferred.make<void>();
        const releaseStaleProbe = yield* Deferred.make<void>();
        let holdNextProbe = false;

        const service = yield* DirectEndpoints.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              layerServeConfig("127.0.0.1"),
              NodeFileSystem.layer,
              layerTailscaleUp,
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.gen(function* () {
                    probeCalls += 1;
                    if (holdNextProbe) {
                      holdNextProbe = false;
                      yield* Deferred.succeed(staleProbeStarted, undefined);
                      yield* Deferred.await(releaseStaleProbe);
                      return serveProbeResponse(request, 200);
                    }
                    return serveProbeResponse(request, probeStatus);
                  }),
                ),
              ),
            ),
          ),
        );

        const streamedEndpoints = yield* Queue.unbounded<ReadonlyArray<ServerDirectEndpoint>>();
        yield* service.streamDirectEndpoints.pipe(
          Stream.runForEach((endpoints) => Queue.offer(streamedEndpoints, endpoints)),
          Effect.forkScoped,
        );
        expect(yield* Queue.take(streamedEndpoints)).toEqual([]);

        // Finding 3: Serve succeeds while HTTPS probe still fails (502) -> replaces stale permission-denied
        // with an unverified diagnostic instead of clearing failure state before verification succeeds.
        yield* service.reportTailscaleServe({ reason: "permission-denied", servePort: 443 });
        yield* service.reportTailscaleServe(undefined);
        expect(yield* service.resolveAvailable()).toEqual([]);
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "unknown",
          servePort: 443,
        });

        // Repeated healthy reports while still failing keep the diagnostic.
        yield* service.reportTailscaleServe(undefined);
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "unknown",
          servePort: 443,
        });

        // Once HTTPS returns 200, healthy report verifies, clears failure, and publishes the URL.
        probeStatus = 200;
        yield* service.reportTailscaleServe(undefined);
        expect(yield* Queue.take(streamedEndpoints)).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.getTailscaleServeFailure).toBeUndefined();

        // Finding 1: a later resolve() failing transiently removes the URL, and the next healthy report re-publishes it.
        probeStatus = 502;
        expect(yield* service.resolve()).toEqual([]);
        expect(yield* Queue.take(streamedEndpoints)).toEqual([]);

        probeStatus = 200;
        yield* service.reportTailscaleServe(undefined);
        expect(yield* Queue.take(streamedEndpoints)).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.resolveAvailable()).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);

        // Finding 2 + stale-probe guard: an in-flight probe started before port-occupied cannot clear the
        // takeover or restore the withdrawn URL; only a verified post-takeover recovery restores it.
        holdNextProbe = true;
        const staleResolve = yield* Effect.forkScoped(service.resolve());
        yield* Deferred.await(staleProbeStarted);

        yield* service.reportTailscaleServe({ reason: "port-occupied", servePort: 443 });
        expect(yield* Queue.take(streamedEndpoints)).toEqual([]);
        expect(yield* service.resolveAvailable()).toEqual([]);
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "port-occupied",
          servePort: 443,
        });

        yield* Deferred.succeed(releaseStaleProbe, undefined);
        expect(yield* Fiber.join(staleResolve)).toEqual([]);
        expect(yield* service.resolveAvailable()).toEqual([]);
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "port-occupied",
          servePort: 443,
        });

        // After takeover clears and identity verification succeeds, the URL is restored and failure cleared.
        yield* service.reportTailscaleServe(undefined);
        expect(yield* Queue.take(streamedEndpoints)).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.getTailscaleServeFailure).toBeUndefined();

        // Healthy ticks with a cached URL and no recorded failure skip redundant HTTPS probes.
        const probesBeforeHealthyTick = probeCalls;
        yield* service.reportTailscaleServe(undefined);
        expect(probeCalls).toBe(probesBeforeHealthyTick);

        // A recorded non-takeover failure forces HTTPS re-verification even with a cached URL;
        // if HTTPS returns 502, withdraw the cached URL and retain an unknown diagnostic.
        yield* service.reportTailscaleServe({ reason: "not-running", servePort: 443 });
        probeStatus = 502;
        yield* service.reportTailscaleServe(undefined);
        expect(yield* service.resolveAvailable()).toEqual([]);
        expect(yield* service.getTailscaleServeFailure).toEqual({
          reason: "unknown",
          servePort: 443,
        });
        expect(yield* Queue.take(streamedEndpoints)).toEqual([]);

        // Once HTTPS returns 200 again, recovery restores the URL and clears the failure.
        probeStatus = 200;
        yield* service.reportTailscaleServe(undefined);
        expect(yield* Queue.take(streamedEndpoints)).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.getTailscaleServeFailure).toBeUndefined();

        // Even when HTTPS is already 200 after a failure with a cached URL, re-verify before clearing.
        yield* service.reportTailscaleServe({ reason: "not-running", servePort: 443 });
        const probesBeforeReverify = probeCalls;
        yield* service.reportTailscaleServe(undefined);
        expect(probeCalls).toBe(probesBeforeReverify + 1);
        expect(yield* service.resolveAvailable()).toEqual([
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ]);
        expect(yield* service.getTailscaleServeFailure).toBeUndefined();
      }),
  );
});
