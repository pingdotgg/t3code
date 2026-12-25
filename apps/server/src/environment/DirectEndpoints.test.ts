import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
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
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { describe, expect, it, vi } from "vite-plus/test";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as DirectEndpoints from "./DirectEndpoints.ts";
import * as PrivateNetworkListener from "./PrivateNetworkListener.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import { readIsolatedLinuxBridges, resolveBoundEndpoints } from "./DirectEndpoints.ts";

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

const vpnInterface = (address: string) => [
  {
    address,
    netmask: "255.255.255.255",
    family: "IPv4" as const,
    mac: "00:00:00:00:00:00",
    internal: false,
    cidr: `${address}/32`,
  },
];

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
        port: 3772,
        interfaces: INTERFACES,
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" },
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
        port: 3772,
        interfaces,
        isolatedBridges: new Set(["fhciowner"]),
      }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" },
      { kind: "lan", httpBaseUrl: "http://192.168.10.20:3772/" },
      { kind: "lan", httpBaseUrl: "http://192.168.1.20:3772/" },
    ]);
  });

  it("skips Kubernetes service and Calico tunnel addresses, which no client reaches", () => {
    const interfaces = {
      ...INTERFACES,
      "kube-ipvs0": [...virtualInterface("10.233.0.1"), ...virtualInterface("10.233.0.3")],
      tunl0: virtualInterface("10.234.5.1", "00:00:00:00:00:00"),
    };
    expect(
      resolveBoundEndpoints({ platform: "linux", host: "0.0.0.0", port: 3772, interfaces }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" },
    ]);
  });

  it("keeps a Windows alias matching a Linux container prefix eligible", () => {
    const interfaces = {
      ...INTERFACES,
      "ve-office": virtualInterface("192.168.1.30"),
    };
    expect(
      resolveBoundEndpoints({ platform: "win32", host: "0.0.0.0", port: 3772, interfaces }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" },
      { kind: "lan", httpBaseUrl: "http://192.168.1.30:3772/" },
    ]);
  });

  it("omits Windows host-only adapters without excluding guest NICs or explicit binds", () => {
    const interfaces = {
      ...INTERFACES,
      "VirtualBox-Host-Only-Netzwerk": virtualInterface("192.168.56.1", "0A:00:27:00:01:01"),
      "Ethernet 2": virtualInterface("192.168.150.1", "00:50:56:c0:00:01"),
      "Renamed network": virtualInterface("192.168.151.1", "00:50:56:c0:00:08"),
      guest1: virtualInterface("192.168.1.30", "08:00:27:5e:1a:22"),
      guest2: virtualInterface("192.168.1.31", "00:50:56:2b:8c:01"),
      guest3: virtualInterface("192.168.1.32", "00:0c:29:4f:8e:35"),
      guest4: virtualInterface("192.168.1.33", "00:50:56:80:8c:01"),
    };
    const input = { host: "0.0.0.0", port: 3772, interfaces };
    const retained = [
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" },
      ...[30, 31, 32, 33].map((last) => ({
        kind: "lan",
        httpBaseUrl: `http://192.168.1.${last}:3772/`,
      })),
    ];
    expect(resolveBoundEndpoints({ ...input, platform: "win32" })).toEqual(retained);
    for (const platform of ["linux", "darwin"] as const) {
      expect(resolveBoundEndpoints({ ...input, platform })).toHaveLength(retained.length + 3);
    }
    for (const host of ["192.168.56.1", "192.168.150.1", "192.168.151.1"]) {
      expect(resolveBoundEndpoints({ ...input, platform: "win32", host })).toEqual([
        { kind: "lan", httpBaseUrl: `http://${host}:3772/` },
      ]);
    }
  });

  it("tags only addresses on Tailscale's interface as tailnet, not other VPNs in its range", () => {
    const interfaces = {
      en0: INTERFACES.en0,
      tailscale0: vpnInterface("100.70.1.2"),
      CloudflareWARP: vpnInterface("100.96.0.1"),
      utun7: vpnInterface("100.85.0.1"),
    };
    expect(
      resolveBoundEndpoints({ platform: "linux", host: "0.0.0.0", port: 3772, interfaces }),
    ).toEqual([
      { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
      { kind: "tailnet", httpBaseUrl: "http://100.70.1.2:3772/" },
      { kind: "lan", httpBaseUrl: "http://100.96.0.1:3772/" },
      { kind: "lan", httpBaseUrl: "http://100.85.0.1:3772/" },
    ]);
  });

  it("never reports a host name, which can resolve to another machine per client", () => {
    for (const host of ["server.local", "devbox", "devbox.home.arpa"]) {
      expect(
        resolveBoundEndpoints({ platform: "linux", host, port: 3772, interfaces: INTERFACES }),
      ).toEqual([]);
    }
  });

  it("never reports a public address, which would carry the credential over plain HTTP", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "203.0.113.20",
        port: 3772,
        interfaces: INTERFACES,
      }),
    ).toEqual([]);
  });

  it("reports only the tailnet address on a cloud VM, whose private network no client shares", () => {
    expect(
      resolveBoundEndpoints({
        platform: "linux",
        host: "0.0.0.0",
        port: 3772,
        interfaces: INTERFACES,
        onCloudVm: true,
      }),
    ).toEqual([{ kind: "tailnet", httpBaseUrl: "http://100.101.102.103:3772/" }]);
  });
});

describe("readIsolatedLinuxBridges", () => {
  effectIt.effect("finds bridges whose ports never reach a NIC, under any name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t2-sysfs-" });
      const dirs = [
        "eth0/device",
        "eth1/device",
        "bond0/lower_eth1",
        "veth1",
        "br0/bridge",
        "br0/brif/eth0",
        "vmbr0/bridge",
        "vmbr0/brif/bond0",
        "fhciowner/bridge",
        "fhciowner/brif/veth1",
        "virbr0/bridge",
      ];
      for (const dir of dirs) yield* fs.makeDirectory(`${root}/${dir}`, { recursive: true });
      const names = ["eth0", "bond0", "veth1", "br0", "vmbr0", "fhciowner", "virbr0"];
      expect([...(yield* readIsolatedLinuxBridges(names, root))].toSorted()).toEqual([
        "fhciowner",
        "virbr0",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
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

const T2_DESCRIPTOR_BODY = JSON.stringify({
  environmentId: "serve-test",
  label: "Serve test",
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  capabilities: { repositoryIdentity: true },
});

const serveProbeResponse = (request: HttpClientRequest.HttpClientRequest, status: number) =>
  HttpClientResponse.fromWeb(
    request,
    new Response(status === 200 ? T2_DESCRIPTOR_BODY : null, { status }),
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

const layerServeConfig = (host: string) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.map(ServerConfig.ServerConfig, (config) => ({
      ...config,
      host,
      port: 3772,
      tailscaleServeEnabled: true,
      tailscaleServePort: 443,
    })),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t2-direct-" })),
    Layer.provide(NodeServices.layer),
    Layer.merge(
      Layer.succeed(
        ServerEnvironment.ServerEnvironment,
        ServerEnvironment.ServerEnvironment.of({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("serve-test")),
          getDescriptor: Effect.die("unused"),
          setEnvironmentLabel: () => Effect.void,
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
        const bound = { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" };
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
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.20:3772/" },
          { kind: "tailnet", httpBaseUrl: "https://bb-1.tail1234.ts.net/" },
        ];
        const expectedThird = [
          { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
          { kind: "lan", httpBaseUrl: "http://192.168.1.30:3772/" },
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
});

describe("DirectEndpoints over T2 Connect", () => {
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
            setEnvironmentLabel: () => Effect.die("unused"),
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

  effectIt.effect("opens a loopback server to private networks only while T2 Connect is on", () =>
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
        { kind: "lan", httpBaseUrl: "http://192.168.1.10:3772/" },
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
