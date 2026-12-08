import type { ServerDirectEndpoint } from "@t3tools/contracts";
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

// Together these stay below the config discovery timeout, so slow Tailscale drops only the
// tailnet entries, and a slow Serve only its https URL.
const TAILSCALE_STATUS_TIMEOUT = Duration.millis(2_500);
const TAILSCALE_SERVE_PROBE_TIMEOUT = Duration.seconds(2);

interface TailnetState {
  /** This machine's MagicDNS name while Tailscale runs. */
  readonly magicDnsName: string | null;
  /** The Tailscale Serve https URL, once it answers as this server. */
  readonly servedUrl: string | null;
}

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
  /** Listed over http when it ends in `.ts.net` and the server listens on the tailnet. */
  readonly magicDnsName?: string | null;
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
  const endpoints = [...new Set(addresses)]
    .filter((address) => !input.onCloudVm || tailscaleAddresses.has(address))
    .map((address): ServerDirectEndpoint => ({
      kind: tailscaleAddresses.has(address) ? "tailnet" : "lan",
      httpBaseUrl: `http://${formatHostForUrl(address)}:${input.port}/`,
    }));
  // Peers send link credentials over plain http only to a Tailscale `.ts.net` name, never to a
  // 100.64.0.0/10 address, which other networks share, or a custom (Headscale) domain.
  return input.magicDnsName &&
    isTailnetHost(input.magicDnsName) &&
    endpoints.some((endpoint) => endpoint.kind === "tailnet")
    ? [
        ...endpoints,
        { kind: "tailnet", httpBaseUrl: `http://${input.magicDnsName}:${input.port}/` },
      ]
    : endpoints;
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

  // Refreshes overlap; only the latest one started may store what it found. The count and
  // the state share one Ref so that check and store happen in a single update.
  const tailnet = yield* Ref.make<{ readonly started: number; readonly found: TailnetState }>({
    started: 0,
    found: { magicDnsName: null, servedUrl: null },
  });

  const boundEndpoints = Effect.fn("DirectEndpoints.boundEndpoints")(function* (
    magicDnsName: string | null,
  ) {
    const isCloudVm = yield* onCloudVm;
    const interfaces = NodeOS.networkInterfaces();
    const isolatedBridges =
      platform === "linux" && isWildcardHost(config.host)
        ? yield* readIsolatedLinuxBridges(Object.keys(interfaces)).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          )
        : undefined;
    return resolveBoundEndpoints({
      platform,
      host: config.host,
      port: config.port,
      interfaces,
      onCloudVm: isCloudVm,
      ...(isolatedBridges === undefined ? {} : { isolatedBridges }),
      magicDnsName,
    });
  });

  let boundCaptureSeq = 0;
  let latestBoundCapture: {
    readonly seq: number;
    readonly endpoints: ReadonlyArray<ServerDirectEndpoint>;
  } | null = null;
  const resolveAvailable = Effect.fn("DirectEndpoints.resolveAvailable")(function* () {
    const captureSeq = ++boundCaptureSeq;
    const bound = yield* boundEndpoints((yield* Ref.get(tailnet)).found.magicDnsName);
    // Order by interface capture time so a slower bridge check cannot regress a newer sample.
    const endpoints =
      latestBoundCapture !== null && captureSeq < latestBoundCapture.seq
        ? latestBoundCapture.endpoints
        : (latestBoundCapture = { seq: captureSeq, endpoints: bound }).endpoints;
    const { servedUrl } = (yield* Ref.get(tailnet)).found;
    // First, so a peer link signs in over https rather than the http MagicDNS name.
    return servedUrl === null
      ? endpoints
      : [{ kind: "tailnet" as const, httpBaseUrl: servedUrl }, ...endpoints];
  });

  /** Rereads Tailscale: its MagicDNS name, and whether Serve answers as this server. */
  const refreshTailnet = Effect.gen(function* () {
    const refresh = (yield* Ref.updateAndGet(tailnet, (state) => ({
      ...state,
      started: state.started + 1,
    }))).started;
    const listensOnTailnet = (yield* boundEndpoints(null)).some(
      (endpoint) => endpoint.kind === "tailnet",
    );
    if (!listensOnTailnet && !config.tailscaleServeEnabled) return;
    const status = yield* readTailscaleStatus.pipe(
      Effect.timeoutOption(TAILSCALE_STATUS_TIMEOUT),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const magicDnsName = status === null || status.running === false ? null : status.magicDnsName;
    let servedUrl: string | null = null;
    if (magicDnsName !== null && config.tailscaleServeEnabled) {
      const httpBaseUrl = buildTailscaleHttpsBaseUrl({
        magicDnsName,
        servePort: config.tailscaleServePort,
      });
      // Serve setup can fail without stopping startup; advertise only after it answers as this server.
      const reachable = yield* probeTailscaleHttpsEndpoint({
        baseUrl: httpBaseUrl,
        environmentId,
        timeout: TAILSCALE_SERVE_PROBE_TIMEOUT,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      if (reachable) servedUrl = httpBaseUrl;
    }
    yield* Ref.update(tailnet, (state) =>
      state.started === refresh ? { ...state, found: { magicDnsName, servedUrl } } : state,
    );
  });

  return DirectEndpoints.of({
    resolveAvailable,
    resolve: Effect.fn("DirectEndpoints.resolve")(function* () {
      yield* refreshTailnet;
      return yield* resolveAvailable();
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
