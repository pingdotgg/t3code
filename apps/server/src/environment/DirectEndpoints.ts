import type { ServerDirectEndpoint, TailscaleServeFailure } from "@t3tools/contracts";
import {
  buildTailscaleHttpsBaseUrl,
  ensureTailscaleServe,
  probeTailscaleHttpsEndpoint,
  readTailscaleServeRootHolder,
  readTailscaleStatus,
  type TailscaleCommandError,
  type TailscaleServeHttpsDisabledError,
  type TailscaleStatusParseError,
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
const TAILSCALE_SERVE_INITIAL_RETRY_MS = 5_000;
const TAILSCALE_SERVE_HEALTH_INTERVAL_MS = 30_000;

export function sameTailscaleServeFailure(
  left: TailscaleServeFailure | undefined,
  right: TailscaleServeFailure | undefined,
): boolean {
  return left?.reason === right?.reason && left?.servePort === right?.servePort;
}

const sameServedEndpoint = (left: Option.Option<string>, right: Option.Option<string>): boolean =>
  Option.getOrUndefined(left) === Option.getOrUndefined(right);

function classifyTailscaleServeError(
  error: TailscaleCommandError | TailscaleServeHttpsDisabledError | TailscaleStatusParseError,
  servePort: number,
): TailscaleServeFailure {
  if (error._tag === "TailscaleServeHttpsDisabledError") {
    return { reason: "https-disabled", servePort };
  }
  if (error._tag === "TailscaleCommandSpawnError") {
    return { reason: "not-running", servePort };
  }
  if (error._tag === "TailscaleCommandExitError") {
    switch (error.stderrDiagnostic) {
      case "permission-denied":
      case "unsupported-target":
      case "not-running":
      case "not-logged-in":
        return { reason: error.stderrDiagnostic, servePort };
      default:
        return { reason: "unknown", servePort };
    }
  }
  return { reason: "unknown", servePort };
}

export function formatTailscaleServeFailureMessage(
  failure: TailscaleServeFailure,
  options?: { readonly platform?: NodeJS.Platform; readonly localHost?: string },
): string {
  switch (failure.reason) {
    case "permission-denied":
      return options?.platform === "linux"
        ? "Tailscale Serve failed: permission denied. Run `sudo tailscale set --operator=$USER` once on this machine."
        : "Tailscale Serve failed: permission denied. Check Tailscale permissions on this machine.";
    case "https-disabled":
      return "Tailscale Serve failed: HTTPS certificates are disabled on your tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns.";
    case "port-occupied":
      return failure.servePort !== undefined
        ? `Tailscale Serve failed: HTTPS port ${String(failure.servePort)} already serves another server or app.`
        : "Tailscale Serve failed: its HTTPS port already serves another server or app.";
    case "unsupported-target":
      return `Tailscale Serve failed: this Tailscale install can only proxy to localhost${options?.localHost ? `, not ${options.localHost}` : ""}. Bind --host 127.0.0.1 or 0.0.0.0 instead.`;
    case "not-running":
      return "Tailscale Serve failed: Tailscale is not running on this machine. Start Tailscale and wait for it to connect.";
    case "not-logged-in":
      return "Tailscale Serve failed: Tailscale is not signed in. Run `tailscale up` on this machine.";
    case "unknown":
      return failure.servePort !== undefined
        ? `Tailscale Serve failed on HTTPS port ${String(failure.servePort)}. Check that Tailscale is running with MagicDNS and HTTPS certificates enabled.`
        : "Tailscale Serve failed. Check that Tailscale is running with MagicDNS and HTTPS certificates enabled.";
  }
}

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
  const recordTailscaleServeFailure = Effect.fn("DirectEndpoints.recordTailscaleServeFailure")(
    function* (failure: TailscaleServeFailure | undefined) {
      const current = yield* SubscriptionRef.get(tailscaleServeFailure);
      if (sameTailscaleServeFailure(current, failure)) return;
      yield* SubscriptionRef.set(tailscaleServeFailure, failure);
    },
  );
  let boundCaptureSeq = 0;
  let serveProbeSeq = 0;
  let latestServeProbeSeq = 0;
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

  const resolve = Effect.gen(function* () {
    // Serve setup can fail without stopping startup; advertise only after it answers as this server.
    if (config.tailscaleServeEnabled) {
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
      if (probeSeq >= latestServeProbeSeq) {
        latestServeProbeSeq = probeSeq;
        const currentServed = yield* SubscriptionRef.get(servedEndpoint);
        if (!sameServedEndpoint(currentServed, servedUrl)) {
          yield* SubscriptionRef.set(servedEndpoint, servedUrl);
        }
        if (Option.isSome(servedUrl)) {
          yield* recordTailscaleServeFailure(undefined);
        }
      }
    }
    return yield* resolveAvailable();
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
  });
});

export const layer = Layer.effect(DirectEndpoints, make);

export interface TailscaleServeLoopRoute {
  readonly localPort: number;
  readonly urlHost: string;
  readonly localHost: string;
  readonly servePort: number;
}

/**
 * Configures Tailscale Serve for `route`, records failures for clients and `t3 service status`,
 * retries with bounded backoff on transient/external failures, and repairs routes left on dead ports.
 */
export const runTailscaleServeLoop = Effect.fn("DirectEndpoints.runTailscaleServeLoop")(function* (
  route: TailscaleServeLoopRoute,
  options?: {
    readonly onActive?: () => Effect.Effect<void>;
  },
) {
  const directEndpoints = yield* DirectEndpoints;
  const platform = yield* HostProcess.Platform;
  const onActive = options?.onActive ?? (() => Effect.void);

  let active = false;
  let endpointPublished = false;
  let consecutiveFailures = 0;
  let lastLoggedFailure: TailscaleServeFailure | undefined;

  // Shares runTailscaleServeLoop's span; verifies the Serve route via identity probe before advertising.
  const refreshServedEndpoint = Effect.fnUntraced(function* () {
    const endpoints = yield* directEndpoints.resolve();
    endpointPublished = endpoints.some(
      (endpoint) => endpoint.kind === "tailnet" && endpoint.httpBaseUrl.startsWith("https://"),
    );
  });

  // Shares runTailscaleServeLoop's span; only logs on first failure or reason change.
  const recordAndLogFailure = Effect.fnUntraced(function* (
    failure: TailscaleServeFailure,
    cause: unknown,
    willRetry: boolean,
  ) {
    yield* directEndpoints.recordTailscaleServeFailure(failure);
    if (!sameTailscaleServeFailure(lastLoggedFailure, failure)) {
      lastLoggedFailure = failure;
      const message = formatTailscaleServeFailureMessage(failure, {
        platform,
        localHost: route.urlHost,
      });
      yield* Effect.logWarning(willRetry ? `${message} Retrying in the background.` : message, {
        ...(cause === undefined ? {} : { cause }),
        reason: failure.reason,
        localPort: route.localPort,
        servePort: route.servePort,
      });
    }
  });

  const retryDelayMs = (failures: number) =>
    Math.min(
      TAILSCALE_SERVE_INITIAL_RETRY_MS * 2 ** Math.max(0, failures - 1),
      TAILSCALE_SERVE_HEALTH_INTERVAL_MS,
    );

  while (true) {
    const holderResult = yield* readTailscaleServeRootHolder(route.servePort, {
      host: route.localHost,
      port: route.localPort,
    }).pipe(
      Effect.map((holder) => ({ _tag: "ok" as const, holder })),
      Effect.catch((cause) => Effect.succeed({ _tag: "error" as const, cause })),
    );

    if (holderResult._tag === "error") {
      endpointPublished = false;
      consecutiveFailures += 1;
      const failure = classifyTailscaleServeError(holderResult.cause, route.servePort);
      yield* recordAndLogFailure(failure, holderResult.cause, true);
      yield* Effect.sleep(Duration.millis(retryDelayMs(consecutiveFailures)));
      continue;
    }

    if (holderResult.holder === "other") {
      endpointPublished = false;
      consecutiveFailures += 1;
      yield* recordAndLogFailure(
        { reason: "port-occupied", servePort: route.servePort },
        undefined,
        true,
      );
      yield* Effect.sleep(Duration.millis(retryDelayMs(consecutiveFailures)));
      continue;
    }

    // A route to our port may sit under a former MagicDNS name, so only skip `serve --bg` once
    // this loop has configured the current one.
    if (holderResult.holder === "ours" && active) {
      consecutiveFailures = 0;
      yield* onActive();
      yield* directEndpoints.recordTailscaleServeFailure(undefined);
      if (lastLoggedFailure !== undefined || !endpointPublished) {
        yield* refreshServedEndpoint();
      }
      if (lastLoggedFailure !== undefined) {
        lastLoggedFailure = undefined;
        yield* Effect.logInfo("Tailscale Serve configured", {
          localPort: route.localPort,
          servePort: route.servePort,
        });
      }
      yield* Effect.sleep(Duration.millis(TAILSCALE_SERVE_HEALTH_INTERVAL_MS));
      continue;
    }

    // Keep acquisition and active marking atomic so shutdown always cleans up a route we just set.
    const ensureResult = yield* Effect.uninterruptible(
      ensureTailscaleServe({
        localPort: route.localPort,
        servePort: route.servePort,
        localHost: route.urlHost,
      }).pipe(
        Effect.andThen(onActive()),
        Effect.as<{ readonly _tag: "ok" }>({ _tag: "ok" }),
        Effect.catch((cause) => Effect.succeed({ _tag: "error" as const, cause })),
      ),
    );

    if (ensureResult._tag === "ok") {
      const repaired = active && holderResult.holder === "dead";
      active = true;
      consecutiveFailures = 0;
      lastLoggedFailure = undefined;
      yield* directEndpoints.recordTailscaleServeFailure(undefined);
      yield* refreshServedEndpoint();
      yield* Effect.logInfo(repaired ? "Tailscale Serve repaired" : "Tailscale Serve configured", {
        localPort: route.localPort,
        servePort: route.servePort,
      });
      yield* Effect.sleep(Duration.millis(TAILSCALE_SERVE_HEALTH_INTERVAL_MS));
      continue;
    }

    endpointPublished = false;

    consecutiveFailures += 1;
    const failure = classifyTailscaleServeError(ensureResult.cause, route.servePort);
    // A bind address Tailscale refuses cannot change without restarting the server.
    const willRetry = failure.reason !== "unsupported-target";
    yield* recordAndLogFailure(failure, ensureResult.cause, willRetry);
    if (!willRetry) {
      return;
    }
    yield* Effect.sleep(Duration.millis(retryDelayMs(consecutiveFailures)));
  }
});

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
