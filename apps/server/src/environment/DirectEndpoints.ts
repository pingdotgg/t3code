import type { ServerDirectEndpoint } from "@t3tools/contracts";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  formatHostForUrl,
  isTailnetHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "./ServerEnvironment.ts";
import {
  isLoopbackHost,
  isPrivateNetworkAddress,
  isVirtualInterface,
  WINDOWS_HOST_ADAPTER_MAC,
} from "../startupAccess.ts";

type NetworkInterfacesMap = ReturnType<typeof NodeOS.networkInterfaces>;

// Stay below the config discovery timeout so slow Tailscale drops only the tailnet name.
const TAILSCALE_ENDPOINT_TIMEOUT = Duration.seconds(3);
// Long enough to cover Tailscale issuing a first certificate; a later client rechecks anyway.
const SERVE_RETRY = Schedule.exponential("2 seconds").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
  Schedule.upTo({ duration: Duration.minutes(10) }),
);

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    /** The current endpoints, then again whenever a Serve check changes them. */
    readonly changes: Stream.Stream<ReadonlyArray<ServerDirectEndpoint>>;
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
export const readIsolatedLinuxBridges = Effect.fn("DirectEndpoints.readIsolatedLinuxBridges")(
  function* (names: ReadonlyArray<string>, root = SYSFS_NET) {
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
  },
);

/**
 * AWS, GCP, Azure, DigitalOcean, Hetzner, Linode, Vultr, and Oracle all serve
 * instance metadata at this address. A plain TCP connect skips HTTP proxies,
 * which would otherwise answer for a machine that is not in a cloud.
 */
const CLOUD_METADATA_ADDRESS = "169.254.169.254";
const CLOUD_METADATA_TIMEOUT_MS = 300;

const probeCloudMetadata = Effect.callback<boolean>((resume) => {
  const socket = NodeNet.connect({
    host: CLOUD_METADATA_ADDRESS,
    port: 80,
    timeout: CLOUD_METADATA_TIMEOUT_MS,
  });
  let settled = false;
  const settle = (found: boolean) => {
    if (settled) return;
    settled = true;
    socket.destroy();
    resume(Effect.succeed(found));
  };
  socket.once("connect", () => settle(true));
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
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  // Only the service default listens on every interface without being asked,
  // so only it checks once whether it runs in a cloud. The check starts now so
  // the first client does not wait for its timeout.
  const onCloudVm = config.privateNetworkOnly
    ? yield* Effect.cached(probeCloudMetadata)
    : Effect.succeed(false);
  yield* Effect.forkDetach(onCloudVm);

  const servedEndpoint = yield* SubscriptionRef.make<string | null>(null);
  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const interfaces = NodeOS.networkInterfaces();
    const isolatedBridges =
      platform === "linux" && isWildcardHost(config.host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    const endpoints = [
      ...resolveBoundEndpoints({
        platform,
        host: config.host,
        port: config.port,
        interfaces,
        onCloudVm: yield* onCloudVm,
        ...(isolatedBridges === undefined ? {} : { isolatedBridges }),
      }),
    ];
    const servedUrl = yield* SubscriptionRef.get(servedEndpoint);
    if (servedUrl !== null) endpoints.push({ kind: "tailnet", httpBaseUrl: servedUrl });
    return endpoints;
  });

  // One check at a time, so a slow one never overwrites what a later one found.
  const checkPermit = yield* Semaphore.make(1);
  /** Rechecks Serve; true once it answers as this server, or when Serve is off. */
  const refreshServed = Effect.gen(function* () {
    if (!config.tailscaleServeEnabled) return true;
    // Serve setup can fail without stopping startup; advertise only after it answers as this server.
    const servedUrl = yield* readTailscaleStatus.pipe(
      Effect.map((status) => status.magicDnsName),
      Effect.flatMap((magicDnsName) => {
        if (magicDnsName === null) return Effect.succeed(null);
        const httpBaseUrl = buildTailscaleHttpsBaseUrl({
          magicDnsName,
          servePort: config.tailscaleServePort,
        });
        return probeTailscaleHttpsEndpoint({ baseUrl: httpBaseUrl, environmentId }).pipe(
          Effect.map((reachable) => (reachable ? httpBaseUrl : null)),
        );
      }),
      Effect.timeoutOption(TAILSCALE_ENDPOINT_TIMEOUT),
      Effect.map((found) => Option.getOrNull(found)),
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    if (servedUrl !== (yield* SubscriptionRef.get(servedEndpoint))) {
      yield* SubscriptionRef.set(servedEndpoint, servedUrl);
    }
    return servedUrl !== null;
  }).pipe(checkPermit.withPermit);

  // A first Serve takes Tailscale a while to answer while it issues the certificate, so keep
  // checking and let `changes` reach clients that connected before it answered. Any check that
  // finds Serve silent starts this again unless it is already running.
  const scope = yield* Effect.scope;
  const retrying = yield* Ref.make(false);
  const retryUntilAnswered = Effect.gen(function* () {
    if (yield* Ref.getAndSet(retrying, true)) return;
    yield* refreshServed.pipe(
      Effect.repeat({ schedule: SERVE_RETRY, until: (answered) => answered }),
      Effect.ensuring(Ref.set(retrying, false)),
      Effect.forkIn(scope),
    );
  });
  yield* retryUntilAnswered;

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function* () {
      if (!(yield* refreshServed)) yield* retryUntilAnswered;
      return yield* resolveAvailable();
    }),
    changes: SubscriptionRef.changes(servedEndpoint).pipe(
      Stream.mapEffect(() => resolveAvailable()),
    ),
  });
});

export const layer = Layer.effect(DirectEndpoints, make);
