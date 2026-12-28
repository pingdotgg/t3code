import type { ServerDirectEndpoint } from "@t3tools/contracts/server";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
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

// Stay below the config discovery timeout so slow Tailscale drops only the tailnet name.
const TAILSCALE_ENDPOINT_TIMEOUT = Duration.seconds(3);
// Recheck local interfaces while T3 Connect is on so late DHCP leases open a listener.
const CONNECT_INTERFACE_POLL_INTERVAL = Duration.seconds(10);
const CONNECT_BIND_RETRY_MAX_INTERVAL = Duration.minutes(5);

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** Emits each time T3 Connect has opened or closed this server's addresses. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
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
      kind: tailscaleAddresses.has(address) ? "tailnet" : "lan",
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

const networkInterfacesSignature = (interfaces: NetworkInterfacesMap): string =>
  Object.entries(interfaces)
    .sort(([left], [right]) => left.localeCompare(right))
    .flatMap(([name, entries]) =>
      (entries ?? [])
        .filter((entry) => !entry.internal)
        .map((entry) => `${name}|${entry.family}|${entry.address}|${entry.mac}`)
        .sort(),
    )
    .join("\n");

const endpointsSignature = (endpoints: ReadonlyArray<ServerDirectEndpoint>): string =>
  endpoints.map((endpoint) => `${endpoint.kind}|${endpoint.httpBaseUrl}`).join("\n");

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
      ? yield* Effect.cached(
          isLinuxVirtualMachine().pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
        )
      : Effect.succeed(false);
  const cloudVmLock = yield* Semaphore.make(1);
  let cachedCloudVm = false;
  let lastNegativeMetadataLanSignature: string | null = null;
  const checkCloudVm = Effect.fn("DirectEndpoints.checkCloudVm")(function* (lanSignature: string) {
    if (!(config.privateNetworkOnly || config.loopbackByDefault)) return false;
    return yield* Effect.gen(function* () {
      if (cachedCloudVm) return true;
      if (yield* isVirtualMachine) {
        cachedCloudVm = true;
        return true;
      }
      // Cache negative metadata probes per LAN endpoint set so an offline boot or virtual
      // interface (like docker0) cannot fail open once a real LAN address arrives.
      if (lastNegativeMetadataLanSignature === lanSignature) return false;
      const found = yield* probeCloudMetadata();
      if (found) {
        cachedCloudVm = true;
      } else {
        lastNegativeMetadataLanSignature = lanSignature;
      }
      return found;
    }).pipe(cloudVmLock.withPermits(1));
  });

  const serveState = yield* Ref.make<{
    readonly servedUrl: Option.Option<string>;
    readonly httpsOwnsPort: boolean;
    readonly tailnetIpv4Addresses: ReadonlyArray<string>;
  }>({ servedUrl: Option.none(), httpsOwnsPort: false, tailnetIpv4Addresses: [] });
  let boundCaptureSeq = 0;
  let latestBoundCapture: {
    readonly seq: number;
    readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
    readonly interfaceSignature: string;
  } | null = null;
  const resolveBoundSnapshot = Effect.fn("DirectEndpoints.resolveBound")(function* (
    host: string | undefined,
  ) {
    const captureSeq = ++boundCaptureSeq;
    const interfaces = networkInterfaces();
    const interfaceSignature = networkInterfacesSignature(interfaces);
    const isolatedBridges =
      platform === "linux" && isWildcardHost(host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    const candidate = resolveBoundEndpoints({
      platform,
      host,
      port: config.port,
      interfaces,
      ...(isolatedBridges === undefined ? {} : { isolatedBridges }),
    });
    const lanSignature = candidate
      .filter((endpoint) => endpoint.kind === "lan")
      .map((endpoint) => endpoint.httpBaseUrl)
      .sort()
      .join("\n");
    const isCloudVm =
      !isLoopbackHost(host) && lanSignature.length > 0 ? yield* checkCloudVm(lanSignature) : false;
    const bound = isCloudVm ? candidate.filter((endpoint) => endpoint.kind !== "lan") : candidate;
    // Order by interface capture time so a slower bridge check cannot regress a newer sample.
    if (latestBoundCapture !== null && captureSeq < latestBoundCapture.seq) {
      return latestBoundCapture;
    }
    latestBoundCapture = { seq: captureSeq, endpoints: bound, interfaceSignature };
    return latestBoundCapture;
  });
  // Starts now so the first client does not wait for its timeout.
  if (config.privateNetworkOnly) yield* Effect.forkDetach(resolveBoundSnapshot(config.host));
  const resolveBound = (host: string | undefined) =>
    resolveBoundSnapshot(host).pipe(Effect.map((snapshot) => snapshot.endpoints));

  // The tunnel already publishes this whole server behind the same sign-in, so a device on a
  // shared network may skip it. Each read follows the machine's current addresses.
  let tunnelWanted = false;
  let lastConnectInterfaceSignature: string | null = null;
  let lastConnectEndpointsSignature = "";
  let bindRetryAttempt = 0;
  let nextBindRetryAtMillis: number | null = null;
  const changes = yield* PubSub.sliding<void>(1);
  const connectLock = yield* Semaphore.make(1);
  const syncConnectOnlyUnlocked = Effect.fn("DirectEndpoints.syncConnectOnly")(function* (
    forcePublish = false,
  ) {
    const snapshot = tunnelWanted
      ? yield* resolveBoundSnapshot("0.0.0.0")
      : { endpoints: [] as ReadonlyArray<ServerDirectEndpoint>, interfaceSignature: null };
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const listening = yield* listener.listen(
          snapshot.endpoints.map((endpoint) => new URL(endpoint.httpBaseUrl).hostname),
        );
        const active = snapshot.endpoints.filter((endpoint) =>
          listening.has(new URL(endpoint.httpBaseUrl).hostname),
        );
        const nextEndpointsSignature = endpointsSignature(active);
        const endpointsChanged = nextEndpointsSignature !== lastConnectEndpointsSignature;
        const interfaceChanged = snapshot.interfaceSignature !== lastConnectInterfaceSignature;
        lastConnectInterfaceSignature = snapshot.interfaceSignature;
        lastConnectEndpointsSignature = nextEndpointsSignature;
        if (tunnelWanted && active.length < snapshot.endpoints.length) {
          const attempt = interfaceChanged ? 0 : bindRetryAttempt;
          const delayMs = Math.min(
            Duration.toMillis(CONNECT_INTERFACE_POLL_INTERVAL) * 2 ** attempt,
            Duration.toMillis(CONNECT_BIND_RETRY_MAX_INTERVAL),
          );
          const now = yield* Clock.currentTimeMillis;
          bindRetryAttempt = Math.min(attempt + 1, 10);
          nextBindRetryAtMillis = now + delayMs;
        } else {
          bindRetryAttempt = 0;
          nextBindRetryAtMillis = null;
        }
        if (forcePublish || endpointsChanged) {
          yield* PubSub.publish(changes, undefined);
        }
        return active;
      }),
    );
  });
  const resolveConnectOnly = syncConnectOnlyUnlocked().pipe(connectLock.withPermits(1));
  const recheckConnectInterfaces = Effect.gen(function* () {
    if (!tunnelWanted) return;
    const signatureChanged =
      networkInterfacesSignature(networkInterfaces()) !== lastConnectInterfaceSignature;
    if (!signatureChanged) {
      if (nextBindRetryAtMillis === null) return;
      if ((yield* Clock.currentTimeMillis) < nextBindRetryAtMillis) return;
    }
    yield* syncConnectOnlyUnlocked();
  }).pipe(connectLock.withPermits(1));
  if (config.loopbackByDefault) {
    let pollScope: Scope.Closeable | null = null;
    const stopPolling = Effect.suspend(() => {
      if (pollScope === null) return Effect.void;
      const scope = pollScope;
      pollScope = null;
      return Scope.close(scope, Exit.void);
    });
    // Register before forking the stream so LIFO teardown interrupts the stream before closing pollScope.
    yield* Effect.addFinalizer(() => stopPolling);
    yield* endpointRuntime.tunnelWanted.pipe(
      Stream.runForEach((wanted) =>
        Effect.gen(function* () {
          if (!wanted) yield* stopPolling;
          yield* Effect.gen(function* () {
            const changed = tunnelWanted !== wanted;
            tunnelWanted = wanted;
            yield* syncConnectOnlyUnlocked(changed);
          }).pipe(connectLock.withPermits(1));
          if (wanted && pollScope === null) {
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const scope = yield* Scope.make();
                pollScope = scope;
                yield* Effect.sleep(CONNECT_INTERFACE_POLL_INTERVAL).pipe(
                  Effect.andThen(recheckConnectInterfaces),
                  Effect.forever,
                  Effect.forkIn(scope),
                );
              }),
            );
          }
        }),
      ),
      Effect.forkScoped,
    );
  }

  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const endpoints = yield* config.loopbackByDefault
      ? resolveConnectOnly
      : resolveBound(config.host);
    const { servedUrl, httpsOwnsPort, tailnetIpv4Addresses } = yield* Ref.get(serveState);
    // Serve answers plain HTTP on its HTTPS port with a 400, so those addresses cannot connect.
    const usable = httpsOwnsPort
      ? endpoints.filter(
          (endpoint) =>
            endpoint.kind !== "tailnet" &&
            !tailnetIpv4Addresses.includes(new URL(endpoint.httpBaseUrl).hostname),
        )
      : endpoints;
    return Option.isSome(servedUrl)
      ? [...usable, { kind: "tailnet" as const, httpBaseUrl: servedUrl.value }]
      : usable;
  });

  const resolve = Effect.gen(function* () {
    // Serve setup can fail without stopping startup; advertise only after it answers as this server.
    if (config.tailscaleServeEnabled) {
      const discovered = yield* readTailscaleStatus.pipe(
        Effect.flatMap(({ magicDnsName, tailnetIpv4Addresses }) => {
          if (magicDnsName === null) {
            return Effect.succeed({
              servedUrl: Option.none<string>(),
              httpsOwnsPort: false,
              tailnetIpv4Addresses,
            });
          }
          const httpBaseUrl = buildTailscaleHttpsBaseUrl({
            magicDnsName,
            servePort: config.tailscaleServePort,
          });
          return probeTailscaleHttpsEndpoint({ baseUrl: httpBaseUrl, environmentId }).pipe(
            Effect.map((result) => ({
              servedUrl: result === "matched" ? Option.some(httpBaseUrl) : Option.none<string>(),
              httpsOwnsPort: result !== "unreachable" && config.tailscaleServePort === config.port,
              tailnetIpv4Addresses,
            })),
          );
        }),
        Effect.timeoutOption(TAILSCALE_ENDPOINT_TIMEOUT),
        Effect.orElseSucceed(() => Option.none()),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      // No answer does not show that Serve released the port, so only the unverified URL goes.
      yield* Ref.update(serveState, (current) =>
        Option.getOrElse(discovered, () => ({ ...current, servedUrl: Option.none<string>() })),
      );
    }
    return yield* resolveAvailable();
  });

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function () {
      return resolve;
    }),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });
});

export const layer = Layer.effect(DirectEndpoints, make);

/**
 * Starts one full discovery in the caller's scope for a config subscription.
 * `initial` feeds the first snapshot: the settled result, else whichever of it
 * and a fresh bound scan ends first. `updates` delivers the full result later,
 * then a new list each time the addresses change.
 */
export const startDiscovery = Effect.fn("DirectEndpoints.startDiscovery")(function* (
  service: DirectEndpoints["Service"],
) {
  const changes = yield* service.subscribeChanges;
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
    updates: Stream.concat(
      Stream.fromEffect(Fiber.join(discovery)),
      changes.pipe(Stream.mapEffect(() => service.resolveAvailable())),
    ),
  };
});
