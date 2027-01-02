import {
  createAdvertisedEndpoint,
  type CreateAdvertisedEndpointInput,
} from "@t3tools/shared/advertisedEndpoint";
import { isBenchmarkingAddressHost } from "@t3tools/shared/hostClassification";
import {
  DesktopServerExposureModeSchema,
  type DesktopServerExposureMode,
  type DesktopServerExposureState,
} from "@t3tools/contracts/ipc";
import type {
  AdvertisedEndpoint,
  AdvertisedEndpointProvider,
} from "@t3tools/contracts/remoteAccess";
import {
  disableOwnedTailscaleServe,
  isTailscaleIpv4Address,
  makeTailscaleServeTailnetStore,
  readTailscaleStatus,
} from "@t3tools/tailscale";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import { resolveTailscaleAdvertisedEndpoints } from "./tailscaleEndpointProvider.ts";

const TAILSCALE_STATUS_CACHE_TTL = Duration.seconds(60);
const WSL_ADDRESSES_CACHE_TTL = Duration.seconds(60);

const DESKTOP_LOOPBACK_HOST = "127.0.0.1";
const DESKTOP_LAN_BIND_HOST = "0.0.0.0";

interface ResolvedDesktopServerExposure {
  readonly mode: DesktopServerExposureMode;
  readonly bindHost: string;
  readonly localHttpUrl: string;
  readonly localWsUrl: string;
  readonly endpointUrl: string | null;
  readonly advertisedHost: string | null;
}

interface DesktopAdvertisedEndpointInput {
  readonly port: number;
  readonly exposure: ResolvedDesktopServerExposure;
  readonly customHttpsEndpointUrls?: readonly string[];
}

const DESKTOP_CORE_ENDPOINT_PROVIDER: AdvertisedEndpointProvider = {
  id: "desktop-core",
  label: "Desktop",
  kind: "core",
  isAddon: false,
};

const DESKTOP_MANUAL_ENDPOINT_PROVIDER: AdvertisedEndpointProvider = {
  id: "manual",
  label: "Manual",
  kind: "manual",
  isAddon: false,
};

const normalizeOptionalHost = (value: string | undefined): string | undefined => {
  const normalized = value?.trim();
  return normalized && normalized.length > 0 ? normalized : undefined;
};

const isUsableLanIpv4Address = (address: string): boolean =>
  !address.startsWith("127.") &&
  !address.startsWith("169.254.") &&
  !isBenchmarkingAddressHost(address) &&
  !isTailscaleIpv4Address(address);

const HOST_ONLY_INTERFACE =
  /^(bridge\d|utun|ipsec|ppp|tun|tap|wg|docker|br-[0-9a-f]{12}$|veth|virbr|vmnet|vboxnet|VirtualBox|VMware)/;

// Hyper-V external switches also use vEthernet and can carry the host's LAN address.
const isHostOnlyInterface = (name: string): boolean =>
  HOST_ONLY_INTERFACE.test(name) ||
  name === "vEthernet (Default Switch)" ||
  name === "vEthernet (WSL)" ||
  name === "vEthernet (WSL (Hyper-V firewall))";

const isHttpsEndpointUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

const resolveLanAdvertisedHost = (
  networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
  explicitHost: string | undefined,
): string | null => {
  const normalizedExplicitHost = normalizeOptionalHost(explicitHost);
  if (normalizedExplicitHost) {
    return normalizedExplicitHost;
  }

  const lanAddresses = Object.entries(networkInterfaces).flatMap(([name, addresses]) =>
    (addresses ?? [])
      .filter(
        (address) =>
          !address.internal && address.family === "IPv4" && isUsableLanIpv4Address(address.address),
      )
      .map((address) => ({ name, address: address.address })),
  );
  // An isolated `br-*` bridge can be listed before the NIC, so `br-*` is the last real choice.
  const preferred =
    lanAddresses.find(({ name }) => !isHostOnlyInterface(name) && !name.startsWith("br-")) ??
    lanAddresses.find(({ name }) => !isHostOnlyInterface(name)) ??
    lanAddresses[0];
  return preferred?.address ?? null;
};

const resolveDesktopServerExposure = (input: {
  readonly mode: DesktopServerExposureMode;
  readonly port: number;
  readonly networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces;
  readonly advertisedHostOverride?: string;
}): ResolvedDesktopServerExposure => {
  const localHttpUrl = `http://${DESKTOP_LOOPBACK_HOST}:${input.port}`;
  const localWsUrl = `ws://${DESKTOP_LOOPBACK_HOST}:${input.port}`;

  if (input.mode === "local-only") {
    return {
      mode: input.mode,
      bindHost: DESKTOP_LOOPBACK_HOST,
      localHttpUrl,
      localWsUrl,
      endpointUrl: null,
      advertisedHost: null,
    };
  }

  const advertisedHost = resolveLanAdvertisedHost(
    input.networkInterfaces,
    input.advertisedHostOverride,
  );

  return {
    mode: input.mode,
    bindHost: DESKTOP_LAN_BIND_HOST,
    localHttpUrl,
    localWsUrl,
    endpointUrl: advertisedHost ? `http://${advertisedHost}:${input.port}` : null,
    advertisedHost,
  };
};

const createDesktopEndpoint = (
  input: Omit<CreateAdvertisedEndpointInput, "provider" | "source">,
): AdvertisedEndpoint =>
  createAdvertisedEndpoint({
    ...input,
    provider: DESKTOP_CORE_ENDPOINT_PROVIDER,
    source: "desktop-core",
  });

const createManualEndpoint = (
  input: Omit<CreateAdvertisedEndpointInput, "provider" | "source">,
): AdvertisedEndpoint =>
  createAdvertisedEndpoint({
    ...input,
    provider: DESKTOP_MANUAL_ENDPOINT_PROVIDER,
    source: "user",
  });

const resolveDesktopCoreAdvertisedEndpoints = (
  input: DesktopAdvertisedEndpointInput,
): readonly AdvertisedEndpoint[] => {
  const endpoints: AdvertisedEndpoint[] = [
    createDesktopEndpoint({
      id: `desktop-loopback:${input.port}`,
      label: "This machine",
      httpBaseUrl: input.exposure.localHttpUrl,
      reachability: "loopback",
      status: "available",
      description: "Loopback endpoint for this desktop app.",
    }),
  ];

  if (input.exposure.endpointUrl) {
    endpoints.push(
      createDesktopEndpoint({
        id: `desktop-lan:${input.exposure.endpointUrl}`,
        label: "Local network",
        httpBaseUrl: input.exposure.endpointUrl,
        reachability: "lan",
        status: "available",
        isDefault: true,
        description: "Reachable from devices on the same network.",
      }),
    );
  }

  for (const customEndpointUrl of input.customHttpsEndpointUrls ?? []) {
    try {
      const isHttpsEndpoint = isHttpsEndpointUrl(customEndpointUrl);
      endpoints.push(
        createManualEndpoint({
          id: `manual:${customEndpointUrl}`,
          label: isHttpsEndpoint ? "Custom HTTPS" : "Custom endpoint",
          httpBaseUrl: customEndpointUrl,
          reachability: "public",
          ...(isHttpsEndpoint ? ({ hostedHttpsCompatibility: "compatible" } as const) : {}),
          status: "unknown",
          description: isHttpsEndpoint
            ? "User-configured HTTPS endpoint for this desktop backend."
            : "User-configured endpoint for this desktop backend.",
        }),
      );
    } catch {}
  }

  return endpoints;
};

export class DesktopServerExposureNoNetworkAddressError extends Schema.TaggedError<DesktopServerExposureNoNetworkAddressError>()(
  "DesktopServerExposureNoNetworkAddressError",
  {
    port: Schema.Number,
  },
) {
  override get message(): string {
    return `No reachable network address is available for desktop network access on port ${this.port}.`;
  }
}

export class DesktopServerExposureModePersistenceError extends Schema.TaggedError<DesktopServerExposureModePersistenceError>()(
  "DesktopServerExposureModePersistenceError",
  {
    mode: DesktopServerExposureModeSchema,
    cause: Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
  },
) {
  override get message(): string {
    return `Failed to persist desktop server exposure mode ${this.mode}.`;
  }
}

export class DesktopTailscaleServePersistenceError extends Schema.TaggedError<DesktopTailscaleServePersistenceError>()(
  "DesktopTailscaleServePersistenceError",
  {
    enabled: Schema.Boolean,
    port: Schema.NullOr(Schema.Number),
    cause: Schema.Union([
      Schema.instanceOf(DesktopAppSettings.DesktopSettingsWriteError),
      Schema.instanceOf(PlatformError.PlatformError),
    ]),
  },
) {
  override get message(): string {
    return `Failed to persist desktop Tailscale Serve settings (enabled: ${this.enabled}, port: ${this.port ?? "unchanged"}).`;
  }
}

export const DesktopServerExposureSetModeError = Schema.Union([
  DesktopServerExposureNoNetworkAddressError,
  DesktopServerExposureModePersistenceError,
]);
export type DesktopServerExposureSetModeError = typeof DesktopServerExposureSetModeError.Type;

export interface DesktopServerExposureBackendConfig {
  readonly port: number;
  readonly bindHost: string;
  readonly httpBaseUrl: URL;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
}

export interface DesktopServerExposureChange {
  readonly state: DesktopServerExposureState;
  readonly requiresRelaunch: boolean;
}

export class DesktopServerExposure extends Context.Service<
  DesktopServerExposure,
  {
    readonly getState: Effect.Effect<DesktopServerExposureState>;
    readonly backendConfig: Effect.Effect<DesktopServerExposureBackendConfig>;
    readonly configureFromSettings: (input: {
      readonly port: number;
    }) => Effect.Effect<DesktopServerExposureState>;
    readonly setMode: (
      mode: DesktopServerExposureMode,
    ) => Effect.Effect<DesktopServerExposureChange, DesktopServerExposureSetModeError>;
    readonly setTailscaleServeEnabled: (input: {
      readonly enabled: boolean;
      readonly port?: number;
    }) => Effect.Effect<DesktopServerExposureChange, DesktopTailscaleServePersistenceError>;
    /**
     * Removes the Serve route this launch published if the settings no longer want it. Run it once
     * the backends have stopped: a running one republishes a missing route.
     */
    readonly disableRetiredTailscaleServe: Effect.Effect<void>;
    readonly getAdvertisedEndpoints: Effect.Effect<readonly AdvertisedEndpoint[]>;
    /** Names the distro the primary backend runs in, or `null` when it runs on this machine. */
    readonly setWslPrimary: (distro: string | null) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/backend/DesktopServerExposure") {}

interface RuntimeState {
  readonly requestedMode: DesktopServerExposureMode;
  readonly mode: DesktopServerExposureMode;
  readonly port: number;
  readonly bindHost: string;
  readonly localHttpUrl: string;
  readonly localWsUrl: string;
  readonly httpBaseUrl: URL;
  readonly endpointUrl: Option.Option<string>;
  readonly advertisedHost: Option.Option<string>;
  readonly tailscaleServeEnabled: boolean;
  readonly tailscaleServePort: number;
}

interface ResolvedRuntimeState {
  readonly state: RuntimeState;
  readonly unavailable: boolean;
}

const initialRuntimeState = (): RuntimeState =>
  runtimeStateFromResolvedExposure({
    requestedMode: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.serverExposureMode,
    settings: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    exposure: resolveDesktopServerExposure({
      mode: DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS.serverExposureMode,
      port: 0,
      networkInterfaces: {},
    }),
    port: 0,
  });

const toContractState = (state: RuntimeState): DesktopServerExposureState => ({
  mode: state.mode,
  endpointUrl: Option.getOrNull(state.endpointUrl),
  advertisedHost: Option.getOrNull(state.advertisedHost),
  tailscaleServeEnabled: state.tailscaleServeEnabled,
  tailscaleServePort: state.tailscaleServePort,
});

const toBackendConfig = (state: RuntimeState): DesktopServerExposureBackendConfig => ({
  port: state.port,
  bindHost: state.bindHost,
  httpBaseUrl: state.httpBaseUrl,
  tailscaleServeEnabled: state.tailscaleServeEnabled,
  tailscaleServePort: state.tailscaleServePort,
});

const toResolvedExposure = (state: RuntimeState): ResolvedDesktopServerExposure => ({
  mode: state.mode,
  bindHost: state.bindHost,
  localHttpUrl: state.localHttpUrl,
  localWsUrl: state.localWsUrl,
  endpointUrl: Option.getOrNull(state.endpointUrl),
  advertisedHost: Option.getOrNull(state.advertisedHost),
});

function runtimeStateFromResolvedExposure(input: {
  readonly requestedMode: DesktopServerExposureMode;
  readonly settings: DesktopAppSettings.DesktopSettings;
  readonly exposure: ResolvedDesktopServerExposure;
  readonly port: number;
}): RuntimeState {
  return {
    requestedMode: input.requestedMode,
    mode: input.exposure.mode,
    port: input.port,
    bindHost: input.exposure.bindHost,
    localHttpUrl: input.exposure.localHttpUrl,
    localWsUrl: input.exposure.localWsUrl,
    httpBaseUrl: new URL(input.exposure.localHttpUrl),
    endpointUrl: Option.fromNullishOr(input.exposure.endpointUrl),
    advertisedHost: Option.fromNullishOr(input.exposure.advertisedHost),
    tailscaleServeEnabled: input.settings.tailscaleServeEnabled,
    tailscaleServePort: input.settings.tailscaleServePort,
  };
}

function resolveRuntimeState(input: {
  readonly requestedMode: DesktopServerExposureMode;
  readonly settings: DesktopAppSettings.DesktopSettings;
  readonly port: number;
  readonly networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces;
  readonly advertisedHostOverride: Option.Option<string>;
}): ResolvedRuntimeState {
  const advertisedHostOverride = Option.getOrUndefined(input.advertisedHostOverride);
  const exposure = resolveDesktopServerExposure({
    mode: input.requestedMode,
    port: input.port,
    networkInterfaces: input.networkInterfaces,
    ...(advertisedHostOverride ? { advertisedHostOverride } : {}),
  });
  const unavailable =
    input.requestedMode === "network-accessible" &&
    exposure.endpointUrl === null &&
    !Object.values(input.networkInterfaces).some((addresses) =>
      addresses?.some(
        (address) =>
          !address.internal && address.family === "IPv4" && isTailscaleIpv4Address(address.address),
      ),
    );

  return {
    state: runtimeStateFromResolvedExposure({
      requestedMode: input.requestedMode,
      settings: input.settings,
      exposure,
      port: input.port,
    }),
    unavailable,
  };
}

// A network-accessible backend binds every interface, so a new Wi-Fi network
// or DHCP lease changes only the address worth advertising, not the binding.
const withCurrentAdvertisedHost = (
  state: RuntimeState,
  networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
  advertisedHostOverride: Option.Option<string>,
): RuntimeState => {
  if (state.mode !== "network-accessible") {
    return state;
  }
  const override = Option.getOrUndefined(advertisedHostOverride);
  const exposure = resolveDesktopServerExposure({
    mode: state.mode,
    port: state.port,
    networkInterfaces,
    ...(override ? { advertisedHostOverride: override } : {}),
  });
  return {
    ...state,
    endpointUrl: Option.fromNullishOr(exposure.endpointUrl),
    advertisedHost: Option.fromNullishOr(exposure.advertisedHost),
  };
};

const tailscaleIpv4AddressKey = (
  networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
): string =>
  [
    ...new Set(
      Object.values(networkInterfaces)
        .flatMap((addresses) => addresses ?? [])
        .filter(
          (address) =>
            !address.internal &&
            address.family === "IPv4" &&
            isTailscaleIpv4Address(address.address),
        )
        .map((address) => address.address),
    ),
  ]
    .toSorted()
    .join(",");

/**
 * The interfaces other machines can reach a WSL backend on. A mirrored distro shares the Windows
 * ones; a NAT distro shares none and is reachable only through its own Tailscale.
 */
const reachableInWsl = (
  windowsInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
  distro: DesktopWslEnvironment.DistroAddresses,
): DesktopNetworkInterfaces.NetworkInterfaces => ({
  ...Object.fromEntries(
    Object.entries(windowsInterfaces).filter(([, addresses]) =>
      addresses?.some(({ address }) => distro.ipv4.includes(address)),
    ),
  ),
  ...(distro.tailscaleIpv4 === undefined
    ? {}
    : { tailscale0: [{ address: distro.tailscaleIpv4, family: "IPv4", internal: false }] }),
});

const requiresBackendRelaunch = (previous: RuntimeState, next: RuntimeState): boolean =>
  previous.port !== next.port ||
  previous.bindHost !== next.bindHost ||
  previous.localHttpUrl !== next.localHttpUrl;

/** @public */
export const make = Effect.gen(function* () {
  const config = yield* DesktopConfig.DesktopConfig;
  const networkInterfaces = yield* DesktopNetworkInterfaces.DesktopNetworkInterfaces;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const tailnetStore = yield* makeTailscaleServeTailnetStore(environment.stateDir).pipe(
    Effect.provideService(Path.Path, environment.path),
  );
  const stateRef = yield* Ref.make(initialRuntimeState());
  const launchedStateRef = yield* Ref.make(initialRuntimeState());
  // Turning Serve on forgets the tailnet before the launch's route is turned off.
  const forgottenTailnetRef = yield* Ref.make<string | null>(null);
  // Serialize read-persist-write changes so stale runtime state cannot overwrite another update.
  const changePermit = yield* Semaphore.make(1);

  // Key status by interface addresses so network changes bypass stale DNS and
  // identity. Cache unchanged addresses to avoid repeated macOS TCC prompts.
  const tailscaleStatusCache = yield* Cache.make({
    capacity: 1,
    timeToLive: TAILSCALE_STATUS_CACHE_TTL,
    lookup: (_addresses: string) =>
      readTailscaleStatus.pipe(
        Effect.orElseSucceed(() => null),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      ),
  });

  const readNetworkInterfaces = networkInterfaces.read;

  const wslAddressesRef = yield* Ref.make<
    Effect.Effect<Option.Option<DesktopWslEnvironment.DistroAddresses>>
  >(Effect.succeedNone);
  const setWslPrimary = Effect.fn("desktop.serverExposure.setWslPrimary")(function* (
    distro: string | null,
  ) {
    const addresses =
      distro === null
        ? Effect.succeedNone
        : yield* DesktopWslEnvironment.probeDistroAddresses(distro).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Effect.cachedWithTTL(WSL_ADDRESSES_CACHE_TTL),
          );
    yield* Ref.set(wslAddressesRef, addresses);
  });
  const readReachableInterfaces = Effect.gen(function* () {
    const windowsInterfaces = yield* readNetworkInterfaces;
    const distro = yield* yield* Ref.get(wslAddressesRef);
    return Option.isSome(distro)
      ? reachableInWsl(windowsInterfaces, distro.value)
      : windowsInterfaces;
  });

  // The server refuses to bind wider than the policy's clients allow, so network access or Serve
  // saved before the policy would keep the backend from starting. The backend runs without them;
  // the saved choice stays for when the policy allows it.
  const remoteAllowed = yield* (yield* DesktopManagedPolicy.DesktopManagedPolicy).read.pipe(
    Effect.map((found) => found?.document.limits?.clients?.includes("remote") ?? true),
    Effect.orElseSucceed(() => false),
  );
  const withinPolicy = (settings: DesktopAppSettings.DesktopSettings) =>
    remoteAllowed
      ? settings
      : { ...settings, serverExposureMode: "local-only" as const, tailscaleServeEnabled: false };

  const readCurrentState = (currentNetworkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces) =>
    Ref.get(stateRef).pipe(
      Effect.map((state) =>
        withCurrentAdvertisedHost(state, currentNetworkInterfaces, config.desktopLanHostOverride),
      ),
    );

  const getState = readReachableInterfaces.pipe(
    Effect.flatMap(readCurrentState),
    Effect.map(toContractState),
  );
  const backendConfig = Ref.get(stateRef).pipe(Effect.map(toBackendConfig));

  const configureFromSettings = Effect.fn("desktop.serverExposure.configureFromSettings")(
    function* ({ port }: { readonly port: number }) {
      yield* Effect.annotateCurrentSpan({ port });
      const settings = yield* desktopSettings.get;
      const currentNetworkInterfaces = yield* readNetworkInterfaces;
      // Binds every interface even before an address exists, so a network that connects after
      // launch works without a restart.
      const resolved = resolveRuntimeState({
        requestedMode: withinPolicy(settings).serverExposureMode,
        settings: withinPolicy(settings),
        port,
        networkInterfaces: currentNetworkInterfaces,
        advertisedHostOverride: config.desktopLanHostOverride,
      });
      yield* Ref.set(stateRef, resolved.state);
      yield* Ref.set(launchedStateRef, resolved.state);
      return toContractState(resolved.state);
    },
  );

  const setMode = Effect.fn("desktop.serverExposure.setMode")(function* (
    mode: DesktopServerExposureMode,
  ) {
    yield* Effect.annotateCurrentSpan({ mode });
    const previous = yield* Ref.get(stateRef);
    const currentSettings = yield* desktopSettings.get;
    const nextSettings = {
      ...currentSettings,
      serverExposureMode: mode,
    };
    const currentNetworkInterfaces = yield* readNetworkInterfaces;
    const resolved = resolveRuntimeState({
      requestedMode: withinPolicy(nextSettings).serverExposureMode,
      settings: withinPolicy(nextSettings),
      port: previous.port,
      networkInterfaces: currentNetworkInterfaces,
      advertisedHostOverride: config.desktopLanHostOverride,
    });

    if (resolved.unavailable) {
      return yield* new DesktopServerExposureNoNetworkAddressError({ port: previous.port });
    }

    const change = yield* desktopSettings.setServerExposureMode(mode).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopServerExposureModePersistenceError({
            mode,
            cause,
          }),
      ),
    );

    yield* Ref.set(stateRef, resolved.state);
    return {
      state: toContractState(resolved.state),
      requiresRelaunch: change.changed || requiresBackendRelaunch(previous, resolved.state),
    };
  }, changePermit.withPermit);

  // Windows force-kills the backend, so its own release of the route never runs there.
  const disableRetiredTailscaleServe = Effect.gen(function* () {
    const launched = yield* Ref.get(launchedStateRef);
    const current = yield* Ref.get(stateRef);
    const settings = yield* desktopSettings.get;
    const servePort = launched.tailscaleServePort;
    if (
      !launched.tailscaleServeEnabled ||
      (settings.localEnvironmentEnabled &&
        current.tailscaleServeEnabled &&
        current.tailscaleServePort === servePort)
    ) {
      return;
    }
    yield* disableOwnedTailscaleServe({
      servePort,
      target: { host: DESKTOP_LOOPBACK_HOST, port: launched.port },
      tailnet:
        (yield* tailnetStore.read.pipe(Effect.orElseSucceed(() => null))) ??
        (yield* Ref.get(forgottenTailnetRef)),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to disable Tailscale Serve", { cause, servePort }),
      ),
    );
  }).pipe(Effect.withSpan("desktop.serverExposure.disableRetiredTailscaleServe"));

  const setTailscaleServeEnabled = Effect.fn("desktop.serverExposure.setTailscaleServeEnabled")(
    function* (input: { readonly enabled: boolean; readonly port?: number }) {
      yield* Effect.annotateCurrentSpan({
        enabled: input.enabled,
        ...(input.port === undefined ? {} : { port: input.port }),
      });
      const previous = yield* desktopSettings.getPreferences;
      const result = yield* desktopSettings
        .setTailscaleServe({
          enabled: input.enabled,
          port: Option.fromNullishOr(input.port),
        })
        .pipe(
          // Last, so a failed save keeps the remembered tailnet.
          Effect.tap(() =>
            input.enabled
              ? tailnetStore.read.pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.flatMap((tailnet) =>
                    Ref.update(forgottenTailnetRef, (earlier) => tailnet ?? earlier),
                  ),
                  Effect.andThen(tailnetStore.forget),
                  Effect.tapError(() =>
                    desktopSettings
                      .setTailscaleServe({
                        enabled: previous.tailscaleServeEnabled,
                        port: Option.some(previous.tailscaleServePort),
                      })
                      .pipe(Effect.ignore({ log: true })),
                  ),
                )
              : Effect.void,
          ),
          Effect.mapError(
            (cause) =>
              new DesktopTailscaleServePersistenceError({
                enabled: input.enabled,
                port: input.port ?? null,
                cause,
              }),
          ),
        );

      const nextState = yield* Ref.updateAndGet(stateRef, (current) => ({
        ...current,
        tailscaleServeEnabled: withinPolicy(result.settings).tailscaleServeEnabled,
        tailscaleServePort: result.settings.tailscaleServePort,
      }));

      return {
        state: toContractState(nextState),
        // Serve runs at startup, so re-enabling an already-saved setting must still relaunch to retry.
        requiresRelaunch: result.changed || nextState.tailscaleServeEnabled,
      };
    },
    changePermit.withPermit,
  );

  const getAdvertisedEndpoints = Effect.gen(function* () {
    const currentNetworkInterfaces = yield* readReachableInterfaces;
    const state = yield* readCurrentState(currentNetworkInterfaces);
    const coreEndpoints = resolveDesktopCoreAdvertisedEndpoints({
      port: state.port,
      exposure: toResolvedExposure(state),
      customHttpsEndpointUrls: config.desktopHttpsEndpointUrls,
    });

    // Spawning Mac App Store Tailscale can prompt for TCC access even when exposure is disabled.
    if (state.mode !== "network-accessible" && !state.tailscaleServeEnabled) {
      return coreEndpoints;
    }

    const tailscaleEndpoints = yield* resolveTailscaleAdvertisedEndpoints({
      port: state.port,
      serveEnabled: state.tailscaleServeEnabled,
      servePort: state.tailscaleServePort,
      serveTailnet: state.tailscaleServeEnabled
        ? yield* tailnetStore.read.pipe(Effect.orElseSucceed(() => null))
        : null,
      networkInterfaces: currentNetworkInterfaces,
      readStatus: Cache.get(
        tailscaleStatusCache,
        tailscaleIpv4AddressKey(currentNetworkInterfaces),
      ),
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return [...coreEndpoints, ...tailscaleEndpoints];
  }).pipe(Effect.withSpan("desktop.serverExposure.getAdvertisedEndpoints"));

  return DesktopServerExposure.of({
    getState,
    backendConfig,
    configureFromSettings,
    setMode,
    setTailscaleServeEnabled,
    disableRetiredTailscaleServe,
    getAdvertisedEndpoints,
    setWslPrimary,
  });
});

export const layer = Layer.effect(DesktopServerExposure, make);
