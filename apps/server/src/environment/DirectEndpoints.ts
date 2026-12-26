import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  formatHostForUrl,
  isBenchmarkingAddressHost,
  isTailnetHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import * as ManagedEndpointRuntime from "../cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as PrivateNetworkListener from "./PrivateNetworkListener.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import { isLinuxVirtualMachine } from "./ServerEnvironmentMachine.ts";
import {
  isLoopbackHost,
  isPrivateNetworkAddress,
  isVirtualInterface,
  WINDOWS_HOST_ADAPTER_MAC,
} from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

// Allow Windows's 1.8-2.6s `tailscale status` plus an independent HTTPS probe under the 5s config deadline.
const TAILSCALE_STATUS_TIMEOUT = Duration.seconds(3);
const TAILSCALE_PROBE_TIMEOUT = Duration.millis(1_800);

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
  }
>()("t3/environment/DirectEndpoints") {}

// Credentials travel over HTTP; public IPs leak them and hostnames can resolve differently per client.
// Wildcard binds stay IPv4: the private-network listener check accepts only IPv4 peers.
const isAdvertisableAddress = (address: string): boolean =>
  NodeNet.isIPv4(address) && !address.startsWith("127.") && isPrivateNetworkAddress(address);

// macOS utun names need Tailscale's IPv6 range to identify them; WARP shares its IPv4 range.
const isTailscaleInterface = (
  name: string,
  entries: ReadonlyArray<NodeOS.NetworkInterfaceInfo>,
): boolean =>
  /^tailscale/i.test(name) ||
  entries.some((entry) => entry.family === "IPv6" && isTailnetHost(entry.address));

export function resolveBoundEndpoints(input: {
  readonly platform: NodeJS.Platform;
  readonly host: string | undefined;
  readonly port: number;
  readonly interfaces: NetworkInterfacesMap;
  /** A cloud VM's private network is its provider's, which no client shares. */
  readonly onCloudVm?: boolean;
  readonly isolatedBridges?: ReadonlySet<string>;
}): ReadonlyArray<ServerDirectEndpoint> {
  if (isLoopbackHost(input.host)) return [];
  const tailscaleAddresses = new Set(
    Object.entries(input.interfaces).flatMap(([name, entries = []]) =>
      isTailscaleInterface(name, entries) ? entries.map((entry) => entry.address) : [],
    ),
  );
  const addresses = isWildcardHost(input.host)
    ? Object.entries(input.interfaces)
        .flatMap(([name, entries]) =>
          isVirtualInterface(name, input.platform) || input.isolatedBridges?.has(name)
            ? []
            : (entries ?? []),
        )
        .filter(
          (entry) =>
            !entry.internal &&
            entry.family === "IPv4" &&
            isAdvertisableAddress(entry.address) &&
            // VPN and proxy clients number their tunnels here, so it is never a LAN.
            !isBenchmarkingAddressHost(entry.address) &&
            !(input.platform === "win32" && WINDOWS_HOST_ADAPTER_MAC.test(entry.mac)),
        )
        .map((entry) => entry.address)
    : [input.host!].filter(
        (address) =>
          isAdvertisableAddress(address) || (NodeNet.isIPv6(address) && isTailnetHost(address)),
      );
  return [...new Set(addresses)]
    .filter((address) => !input.onCloudVm || tailscaleAddresses.has(address))
    .map((address) => ({
      kind: tailscaleAddresses.has(address) || isTailnetHost(address) ? "tailnet" : "lan",
      httpBaseUrl: `http://${formatHostForUrl(address)}:${input.port}/`,
    }));
}

const SYSFS_NET = "/sys/class/net";

/**
 * Linux bridges with no port leading to a NIC, such as a container network
 * under any name. A host bridge like `br0` enslaves the NIC, directly or
 * through a bond or VLAN, and stays listed.
 */
const readIsolatedLinuxBridges = Effect.fn("DirectEndpoints.readIsolatedLinuxBridges")(function* (
  names: ReadonlyArray<string>,
  root = SYSFS_NET,
) {
  const fs = yield* FileSystem.FileSystem;
  const exists = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false));
  const list = (path: string) =>
    fs.readDirectory(path).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const reachesHardware: (name: string, depth: number) => Effect.Effect<boolean> =
    Effect.fnUntraced(function* (name: string, depth: number) {
      if (yield* exists(`${root}/${name}/device`)) return true;
      if (depth === 0) return false;
      const lowers = (yield* list(`${root}/${name}`)).flatMap((entry) =>
        entry.startsWith("lower_") ? [entry.slice("lower_".length)] : [],
      );
      for (const lower of lowers) {
        if (yield* reachesHardware(lower, depth - 1)) return true;
      }
      return false;
    });
  const isolated = new Set<string>();
  for (const name of names) {
    if (!(yield* exists(`${root}/${name}/bridge`))) continue;
    let uplinked = false;
    for (const port of yield* list(`${root}/${name}/brif`)) {
      if (yield* reachesHardware(port, 3)) {
        uplinked = true;
        break;
      }
    }
    if (!uplinked) isolated.add(name);
  }
  return isolated;
});

/**
 * Most clouds serve instance metadata here. A raw socket skips HTTP proxies
 * that would answer for any machine, and only an HTTP reply counts: a VPN
 * tunnel such as Tailscale's can accept the connect with nothing behind it.
 */
const CLOUD_METADATA_ADDRESS = "169.254.169.254";
const CLOUD_METADATA_TIMEOUT_MS = 300;

/** @public */
export const probeCloudMetadata = (host = CLOUD_METADATA_ADDRESS, port = 80) =>
  Effect.callback<boolean>((resume) => {
    const socket = NodeNet.connect({ host, port, timeout: CLOUD_METADATA_TIMEOUT_MS });
    let received = "";
    let settled = false;
    const settle = (found: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(found));
    };
    socket.once("connect", () => {
      socket.write(`GET / HTTP/1.0\r\nHost: ${host}\r\n\r\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      received += chunk.toString("latin1", 0, 5);
      if (received.length >= 5) settle(received.startsWith("HTTP/"));
    });
    socket.once("close", () => settle(false));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
    return Effect.sync(() => socket.destroy());
  });

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const fileSystem = yield* FileSystem.FileSystem;
  const networkInterfaces = yield* HostProcess.NetworkInterfaces;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const listener = yield* PrivateNetworkListener.PrivateNetworkListener;
  const endpointRuntime = yield* ManagedEndpointRuntime.CloudManagedEndpointRuntime;
  // Only a listener nobody asked for checks once whether it runs in a cloud. Not every provider
  // serves metadata, so one that T3 Connect opens stays off the LAN of any virtual machine; `--lan`
  // opens it at home.
  const isVirtualMachine =
    config.loopbackByDefault && platform === "linux"
      ? isLinuxVirtualMachine().pipe(Effect.provideService(FileSystem.FileSystem, fileSystem))
      : Effect.succeed(false);
  const onCloudVm =
    config.privateNetworkOnly || config.loopbackByDefault
      ? yield* Effect.cached(
          isVirtualMachine.pipe(
            Effect.flatMap((virtual) => (virtual ? Effect.succeed(true) : probeCloudMetadata())),
          ),
        )
      : Effect.succeed(false);
  // Starts now so the first client does not wait for its timeout.
  if (config.privateNetworkOnly) yield* Effect.forkDetach(onCloudVm);

  const emptyServeState = {
    servedUrl: Option.none<string>(),
    httpsOwnsPort: false,
    tailnetIpv4Addresses: new Set<string>() as ReadonlySet<string>,
  };
  const serveState = yield* Ref.make({ seq: 0, state: emptyServeState });
  let serveDiscoverySeq = 0;
  let boundCaptureSeq = 0;
  let latestBoundCapture: {
    readonly seq: number;
    readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
  } | null = null;
  const resolveBound = Effect.fn("DirectEndpoints.resolveBound")(function* (
    host: string | undefined,
  ) {
    const isCloudVm = isLoopbackHost(host) ? false : yield* onCloudVm;
    const captureSeq = ++boundCaptureSeq;
    const interfaces = networkInterfaces();
    const isolatedBridges =
      platform === "linux" && isWildcardHost(host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    const bound = resolveBoundEndpoints({
      platform,
      host,
      port: config.port,
      interfaces,
      onCloudVm: isCloudVm,
      ...(isolatedBridges === undefined ? {} : { isolatedBridges }),
    });
    // Order by interface capture time so a slower bridge check cannot regress a newer sample.
    return latestBoundCapture !== null && captureSeq < latestBoundCapture.seq
      ? latestBoundCapture.endpoints
      : (latestBoundCapture = { seq: captureSeq, endpoints: bound }).endpoints;
  });

  // The tunnel already publishes this whole server behind the same sign-in, so a device on a
  // shared network may skip it. Each read follows the machine's current addresses.
  let tunnelWanted = false;
  const connectLock = yield* Semaphore.make(1);
  const resolveConnectOnly = Effect.gen(function* () {
    const endpoints = tunnelWanted ? yield* resolveBound("0.0.0.0") : [];
    const listening = yield* listener.listen(
      endpoints.map((endpoint) => new URL(endpoint.httpBaseUrl).hostname),
    );
    return endpoints.filter((endpoint) => listening.has(new URL(endpoint.httpBaseUrl).hostname));
  }).pipe(connectLock.withPermits(1));
  if (config.loopbackByDefault) {
    yield* endpointRuntime.tunnelWanted.pipe(
      Stream.runForEach((wanted) => {
        tunnelWanted = wanted;
        return resolveConnectOnly;
      }),
      Effect.forkScoped,
    );
  }

  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const endpoints = yield* config.loopbackByDefault
      ? resolveConnectOnly
      : resolveBound(config.host);
    const { servedUrl, httpsOwnsPort, tailnetIpv4Addresses } = (yield* Ref.get(serveState)).state;
    // When Tailscale Serve terminates TLS on the backend port, plain HTTP on the tailnet IP hits
    // Serve's HTTPS listener and fails with HTTP 400.
    const visibleEndpoints =
      httpsOwnsPort && config.tailscaleServePort === config.port
        ? endpoints.filter((endpoint) => {
            if (!endpoint.httpBaseUrl.startsWith("http:")) return true;
            if (endpoint.kind === "tailnet") return false;
            const hostname = new URL(endpoint.httpBaseUrl).hostname;
            return !tailnetIpv4Addresses.has(hostname) && !isTailnetHost(hostname);
          })
        : endpoints;
    return Option.isSome(servedUrl)
      ? [...visibleEndpoints, { kind: "tailnet" as const, httpBaseUrl: servedUrl.value }]
      : visibleEndpoints;
  });

  const resolve = Effect.gen(function* () {
    // Serve setup can fail without stopping startup; advertise only after it answers as this server.
    if (config.tailscaleServeEnabled) {
      const discoverySeq = ++serveDiscoverySeq;
      const status = yield* readTailscaleStatus.pipe(
        Effect.timeoutOption(TAILSCALE_STATUS_TIMEOUT),
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      if (status !== undefined) {
        const tailnetIpv4Addresses: ReadonlySet<string> = new Set(
          status.running === false ? [] : status.tailnetIpv4Addresses,
        );
        let nextServeState: typeof emptyServeState;
        if (status.magicDnsName === null) {
          nextServeState = {
            servedUrl: Option.none<string>(),
            httpsOwnsPort: false,
            tailnetIpv4Addresses,
          };
        } else {
          const httpBaseUrl = buildTailscaleHttpsBaseUrl({
            magicDnsName: status.magicDnsName,
            servePort: config.tailscaleServePort,
          });
          // Let the HTTPS probe run under its own bounded deadline independently of status lookup.
          const result = yield* probeTailscaleHttpsEndpoint({
            baseUrl: httpBaseUrl,
            environmentId,
            timeout: TAILSCALE_PROBE_TIMEOUT,
          }).pipe(
            Effect.orElseSucceed(() => "unreachable" as const),
            Effect.provideService(HttpClient.HttpClient, httpClient),
          );
          nextServeState = {
            servedUrl: result === "matched" ? Option.some(httpBaseUrl) : Option.none<string>(),
            httpsOwnsPort: result !== "unreachable",
            tailnetIpv4Addresses,
          };
        }
        yield* Ref.update(serveState, (current) =>
          discoverySeq < current.seq ? current : { seq: discoverySeq, state: nextServeState },
        );
      }
    }
    return yield* resolveAvailable();
  });

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function () {
      return resolve;
    }),
  });
});

export const layer = Layer.effect(DirectEndpoints, make);

/**
 * Starts one full discovery in the caller's scope for a config subscription.
 * `initial` feeds the first snapshot: the settled result, else whichever of it
 * and a fresh bound scan ends first. `settled` delivers the full result later.
 */
export const startDiscovery = Effect.fn("DirectEndpoints.startDiscovery")(function* (
  service: DirectEndpoints["Service"],
) {
  const discovery = yield* Effect.forkScoped(
    service.resolve().pipe(Effect.catchCause(() => service.resolveAvailable())),
    { startImmediately: true },
  );
  return {
    initial: Effect.suspend(() => {
      const settled = discovery.pollUnsafe();
      if (settled?._tag === "Success") return Effect.succeed(settled.value);
      return Effect.race(Fiber.join(discovery), service.resolveAvailable());
    }),
    settled: Fiber.join(discovery),
  };
});
