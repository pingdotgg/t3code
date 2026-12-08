import type { ServerDirectEndpoint, TailscaleServeFailure } from "@t3tools/contracts";
import {
  buildTailscaleHttpsBaseUrl,
  probeTailscaleHttpsEndpoint,
  readTailscaleStatus,
  sameTailscaleServeFailure,
} from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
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

const sameServedEndpoint = (left: Option.Option<string>, right: Option.Option<string>): boolean =>
  Option.getOrUndefined(left) === Option.getOrUndefined(right);

export class DirectEndpoints extends Context.Service<
  DirectEndpoints,
  {
    readonly resolveAvailable: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly resolve: () => Effect.Effect<ReadonlyArray<ServerDirectEndpoint>>;
    readonly streamDirectEndpoints: Stream.Stream<ReadonlyArray<ServerDirectEndpoint>>;
    readonly getTailscaleServeFailure: Effect.Effect<TailscaleServeFailure | undefined>;
    readonly streamTailscaleServeFailure: Stream.Stream<TailscaleServeFailure | undefined>;
    readonly recordTailscaleServeFailure: (
      failure: TailscaleServeFailure | undefined,
    ) => Effect.Effect<void>;
    /** `manageTailscaleServe`'s `onFailure`: records the outcome and advertises a recovered URL. */
    readonly reportTailscaleServe: (
      failure: TailscaleServeFailure | undefined,
    ) => Effect.Effect<void>;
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

  const servedEndpoint = yield* SubscriptionRef.make<Option.Option<string>>(Option.none());
  const tailscaleServeFailure = yield* SubscriptionRef.make<TailscaleServeFailure | undefined>(
    undefined,
  );
  let serveProbeSeq = 0;
  let latestServeProbeSeq = 0;
  const recordTailscaleServeFailure = Effect.fn("DirectEndpoints.recordTailscaleServeFailure")(
    function* (failure: TailscaleServeFailure | undefined) {
      if (failure !== undefined) {
        // A probe started before this failure must not clear it or re-advertise the endpoint.
        latestServeProbeSeq = ++serveProbeSeq;
      }
      const current = yield* SubscriptionRef.get(tailscaleServeFailure);
      if (sameTailscaleServeFailure(current, failure)) return;
      yield* SubscriptionRef.set(tailscaleServeFailure, failure);
    },
  );
  let boundCaptureSeq = 0;
  let latestBoundCapture: {
    readonly seq: number;
    readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
  } | null = null;
  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const isCloudVm = yield* onCloudVm;
    const captureSeq = ++boundCaptureSeq;
    const interfaces = NodeOS.networkInterfaces();
    const isolatedBridges =
      platform === "linux" && isWildcardHost(config.host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    const bound = resolveBoundEndpoints({
      platform,
      host: config.host,
      port: config.port,
      interfaces,
      onCloudVm: isCloudVm,
      ...(isolatedBridges === undefined ? {} : { isolatedBridges }),
    });
    const servedUrl = yield* SubscriptionRef.get(servedEndpoint);
    // Order by interface capture time so a slower bridge check cannot regress a newer sample.
    const endpoints =
      latestBoundCapture !== null && captureSeq < latestBoundCapture.seq
        ? latestBoundCapture.endpoints
        : (latestBoundCapture = { seq: captureSeq, endpoints: bound }).endpoints;
    return Option.isSome(servedUrl)
      ? [...endpoints, { kind: "tailnet" as const, httpBaseUrl: servedUrl.value }]
      : endpoints;
  });

  // Shares the caller's span; verifies the Serve route as this server before advertising.
  const probeServedEndpoint = Effect.fnUntraced(function* () {
    const probeSeq = ++serveProbeSeq;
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
      Effect.map(Option.flatMap(Option.fromNullishOr)),
      Effect.orElseSucceed(() => Option.none<string>()),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    // Order by probe start time so a slower pre-recovery probe cannot clear a newer result.
    const applied = yield* SubscriptionRef.modify(servedEndpoint, (currentServed) => {
      if (probeSeq < latestServeProbeSeq) {
        return [false, currentServed] as const;
      }
      latestServeProbeSeq = probeSeq;
      return [
        true,
        sameServedEndpoint(currentServed, servedUrl) ? currentServed : servedUrl,
      ] as const;
    });
    if (applied) {
      if (Option.isSome(servedUrl)) {
        yield* SubscriptionRef.modify(tailscaleServeFailure, (currentFailure) =>
          probeSeq < latestServeProbeSeq
            ? ([undefined, currentFailure] as const)
            : ([undefined, undefined] as const),
        );
      }
      return { applied: true, verified: Option.isSome(servedUrl) } as const;
    }
    return { applied: false, verified: false } as const;
  });

  const resolve = Effect.gen(function* () {
    // Serve setup can fail without stopping startup; advertise only after it answers as this server.
    if (config.tailscaleServeEnabled) {
      yield* probeServedEndpoint();
    }
    return yield* resolveAvailable();
  });

  const reportTailscaleServe = Effect.fn("DirectEndpoints.reportTailscaleServe")(function* (
    failure: TailscaleServeFailure | undefined,
  ) {
    if (failure !== undefined) {
      yield* recordTailscaleServeFailure(failure);
      if (failure.reason === "port-occupied") {
        const currentServed = yield* SubscriptionRef.get(servedEndpoint);
        if (Option.isSome(currentServed)) {
          yield* SubscriptionRef.set(servedEndpoint, Option.none());
        }
      }
      return;
    }
    if (!config.tailscaleServeEnabled) {
      yield* recordTailscaleServeFailure(undefined);
      return;
    }
    const currentFailure = yield* SubscriptionRef.get(tailscaleServeFailure);
    if (currentFailure === undefined && Option.isSome(yield* SubscriptionRef.get(servedEndpoint))) {
      return;
    }
    // Verify the HTTPS route as this server before clearing failure state or advertising.
    const probe = yield* probeServedEndpoint();
    if (probe.applied && !probe.verified) {
      yield* recordTailscaleServeFailure({
        reason: "unknown",
        servePort: config.tailscaleServePort,
      });
    }
  });

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function () {
      return resolve;
    }),
    streamDirectEndpoints: SubscriptionRef.changes(servedEndpoint).pipe(
      Stream.changesWith(sameServedEndpoint),
      Stream.mapEffect(() => resolveAvailable()),
    ),
    getTailscaleServeFailure: SubscriptionRef.get(tailscaleServeFailure),
    streamTailscaleServeFailure: SubscriptionRef.changes(tailscaleServeFailure).pipe(
      Stream.changesWith(sameTailscaleServeFailure),
    ),
    recordTailscaleServeFailure,
    reportTailscaleServe,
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
