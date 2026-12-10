import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type EnvironmentTheme,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleWelcomePayload,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  AVAILABLE_CONNECTION_STATE,
  presentConnectionState,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import {
  enabledEnvironmentIds,
  type EnvironmentCatalogState,
} from "@t3tools/client-runtime/state/connections";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createOutdatedServerUpdateCommand } from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";
import { mergeWithDefaultKeybindings } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { isConnectedWithConfig } from "../components/settings/scopedSettings";
import { environmentCatalog } from "../connection/catalog";
import {
  connectionAtomRuntime,
  WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
} from "../connection/runtime";
import { environmentAtomList } from "./environmentAtomList";
import { primaryEnvironmentIdAtom, localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import { reuseProvidersIgnoringCheckedAt } from "./serverProviders.logic";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: (environmentId) =>
    environmentSession.initialConfigValueAtom(environmentId),
  transportSessionAtom: (environmentId) => environmentSession.transportSessionAtom(environmentId),
  ...WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
  omitRefreshedProviders: true,
});
export const environmentUpdateStatesAtom = environmentAtomList(
  "web-environment-update-states",
  serverEnvironment.updateStateAtom,
);
export const updateOutdatedServer = createOutdatedServerUpdateCommand(connectionAtomRuntime);
export const environmentServerConfigsAtom = createEnvironmentServerConfigsAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

interface PrimaryServerState {
  readonly config: ServerConfig | null;
  readonly latestEvent: ServerConfigStreamEvent | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

export const EMPTY_SERVER_PROVIDERS: ReadonlyArray<ServerProvider> = [];
const EMPTY_PRIMARY_SERVER_STATE: PrimaryServerState = {
  config: null,
  latestEvent: null,
  welcome: null,
};

const primaryServerStateAtom = Atom.make((get): PrimaryServerState => {
  const environmentId = get(primaryEnvironmentIdAtom);
  if (environmentId === null) {
    return EMPTY_PRIMARY_SERVER_STATE;
  }

  const target = { environmentId, input: {} };
  const configProjection = AsyncResult.getOrElse(
    get(serverEnvironment.configProjection(target)),
    () => null,
  );
  const welcome = AsyncResult.getOrElse(get(serverEnvironment.welcome(target)), () => null);

  return {
    config: get(serverEnvironment.configValueAtom(environmentId)),
    // A cached snapshot can carry keybinding issues the user fixed while the app was closed.
    latestEvent: configProjection?.source === "live" ? configProjection.latestEvent : null,
    welcome,
  };
}).pipe(Atom.withLabel("web-primary-server-state"));

export const primaryServerConfigAtom = Atom.make(
  (get): ServerConfig | null => get(primaryServerStateAtom).config,
).pipe(Atom.withLabel("web-primary-server-config"));

function isEnvironmentRelayTracingAllowed(
  initialConfig: ServerConfig,
  liveConfig: ServerConfig | null,
): boolean {
  if (
    initialConfig.managedPolicy?.limits?.telemetry === false ||
    liveConfig?.managedPolicy?.limits?.telemetry === false
  ) {
    return false;
  }
  if (
    initialConfig.observability.telemetryDisabledByEnv !== undefined ||
    liveConfig?.observability.telemetryDisabledByEnv !== undefined
  ) {
    return false;
  }
  if (
    initialConfig.observability.relayTracingAllowed === false ||
    liveConfig?.observability.relayTracingAllowed === false
  ) {
    return false;
  }
  const telemetryEnabled =
    liveConfig?.settings?.telemetryEnabled ?? initialConfig.settings?.telemetryEnabled;
  return telemetryEnabled !== false;
}

interface RelayTracingDecisionState {
  readonly denied: ReadonlySet<EnvironmentId>;
  readonly allowed: boolean | null;
}

/**
 * Combined relay tracing permission across all active environments. Opted-out environments stay
 * denied across disconnect until reconnecting with consent or being disabled; unresolved enabled
 * environments fail closed (`null`).
 */
export function createRelayTracingAllowedAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly initialConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly liveConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const stateAtom = Atom.make((get): RelayTracingDecisionState => {
    const environmentIds = new Set<EnvironmentId>();
    const primaryId = get(input.primaryEnvironmentIdAtom);
    if (primaryId !== null) {
      environmentIds.add(primaryId);
    }
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      environmentIds.add(environmentId);
    }

    const previousDenied = Option.match(get.self<RelayTracingDecisionState>(), {
      onNone: () => undefined,
      onSome: (previous) => previous.denied,
    });
    const denied = new Set<EnvironmentId>();
    if (previousDenied !== undefined) {
      for (const environmentId of previousDenied) {
        if (environmentIds.has(environmentId)) {
          denied.add(environmentId);
        }
      }
    }

    let hasResolvedEnvironment = false;
    let hasUnresolvedEnvironment = false;
    for (const environmentId of environmentIds) {
      const initialConfig = get(input.initialConfigValueAtom(environmentId));
      if (initialConfig === null) {
        hasUnresolvedEnvironment = true;
        continue;
      }
      hasResolvedEnvironment = true;
      const liveConfig = get(input.liveConfigValueAtom(environmentId));
      if (isEnvironmentRelayTracingAllowed(initialConfig, liveConfig)) {
        denied.delete(environmentId);
      } else {
        denied.add(environmentId);
      }
    }

    const allowed =
      denied.size > 0 ? false : !hasResolvedEnvironment || hasUnresolvedEnvironment ? null : true;
    return { denied, allowed };
  }).pipe(Atom.keepAlive);

  return Atom.make((get): boolean | null => get(stateAtom).allowed);
}

// The config cache can outlive the session and predate an opt-out.
export const relayTracingAllowedAtom = createRelayTracingAllowedAtom({
  primaryEnvironmentIdAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  initialConfigValueAtom: (environmentId) =>
    environmentSession.initialConfigValueAtom(environmentId),
  liveConfigValueAtom: (environmentId) => serverEnvironment.configValueAtom(environmentId),
}).pipe(Atom.withLabel("web-relay-tracing-allowed"));

export const primaryServerConfigEventAtom = Atom.make(
  (get): ServerConfigStreamEvent | null => get(primaryServerStateAtom).latestEvent,
).pipe(Atom.withLabel("web-primary-server-config-event"));

export const primaryServerWelcomeAtom = Atom.make(
  (get): ServerLifecycleWelcomePayload | null => get(primaryServerStateAtom).welcome,
).pipe(Atom.withLabel("web-primary-server-welcome"));

export const primaryServerLegacyThreadMigrationAtom = Atom.make(
  (get): ServerLifecycleLegacyThreadMigrationPayload | null => {
    const environmentId = get(primaryEnvironmentIdAtom);
    if (environmentId === null) {
      return null;
    }
    return AsyncResult.getOrElse(
      get(serverEnvironment.legacyThreadMigration({ environmentId, input: {} })),
      () => null,
    );
  },
).pipe(Atom.withLabel("web-primary-server-legacy-thread-migration"));

export const primaryServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(primaryServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-primary-server-settings"));

export const primaryServerProvidersAtom = Atom.make(
  (get): ReadonlyArray<ServerProvider> =>
    get(primaryServerConfigAtom)?.providers ?? EMPTY_SERVER_PROVIDERS,
).pipe(Atom.withLabel("web-primary-server-providers"));

/** Without a primary, global shortcuts follow unscoped Settings. */
export function createShortcutKeybindingsAtom(input: {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly primaryConfigAtom: Atom.Atom<ServerConfig | null>;
  readonly environmentsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection" | "serverConfig">>
  >;
}) {
  // Selected before merging, so unrelated config updates keep the merged array.
  const customAtom = Atom.make((get) => {
    if (get(input.primaryEnvironmentIdAtom) !== null) {
      // A primary stays authoritative while its config loads.
      return get(input.primaryConfigAtom)?.keybindings ?? null;
    }
    const environments = [...get(input.environmentsAtom).values()];
    return environments.find(isConnectedWithConfig)?.serverConfig?.keybindings ?? null;
  });
  return Atom.make((get): ServerConfig["keybindings"] =>
    mergeWithDefaultKeybindings(get(customAtom) ?? []),
  );
}

// Settings' presentations import this module; mirror their catalog order and
// connection presentation here to avoid a cycle.
const environmentConnectionsAtom = Atom.make((get) => {
  const environments = new Map<
    EnvironmentId,
    Pick<EnvironmentPresentation, "connection" | "serverConfig">
  >();
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    const state = AsyncResult.getOrElse(
      get(environmentCatalog.stateAtom(environmentId)),
      () => AVAILABLE_CONNECTION_STATE,
    );
    environments.set(environmentId, {
      connection:
        entry.unsupportedReason === undefined
          ? presentConnectionState(state)
          : { phase: "unsupported", error: entry.unsupportedReason, traceId: null },
      serverConfig: get(serverEnvironment.configValueAtom(environmentId)),
    });
  }
  return environments;
});

export const primaryServerKeybindingsAtom = createShortcutKeybindingsAtom({
  primaryEnvironmentIdAtom,
  primaryConfigAtom: primaryServerConfigAtom,
  environmentsAtom: environmentConnectionsAtom,
}).pipe(Atom.withLabel("web-primary-server-keybindings"));

const EMPTY_ENVIRONMENT_THEMES: ReadonlyArray<EnvironmentTheme> = [];

const themeServerConfigAtom = Atom.make((get): ServerConfig | null => {
  const environmentId = get(localEnvironmentIdAtom);
  return environmentId === null ? null : get(serverEnvironment.configValueAtom(environmentId));
}).pipe(Atom.withLabel("web-theme-server-config"));

/**
 * Null until the theme environment says what it publishes. Cached configs and
 * snapshots never carry themes, so a capable server has none until its theme
 * event lands.
 */
export const themeServerEnvironmentThemesAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentTheme> | null => {
    const config = get(themeServerConfigAtom);
    if (config === null) return null;
    if (config.environmentThemes !== undefined) return config.environmentThemes;
    return config.environment.capabilities.environmentThemes === true
      ? null
      : EMPTY_ENVIRONMENT_THEMES;
  },
).pipe(Atom.withLabel("web-theme-server-environment-themes"));

export const themeServerSettingsAtom = Atom.make(
  (get): ServerSettings => get(themeServerConfigAtom)?.settings ?? DEFAULT_SERVER_SETTINGS,
).pipe(Atom.withLabel("web-theme-server-settings"));

export const providersIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ServerProvider> =>
    reuseProvidersIgnoringCheckedAt(
      Option.getOrNull(get.self<ReadonlyArray<ServerProvider>>()),
      get(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    ),
  ).pipe(Atom.withLabel(`web-providers-ignoring-checked-at:${environmentId}`)),
);

export function latestProviderCheckedAt(
  providers: ReadonlyArray<Pick<ServerProvider, "checkedAt">>,
): string | null {
  if (providers.length === 0) return null;
  return providers.reduce(
    (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
    providers[0]!.checkedAt,
  );
}

export const providerManualRefreshStampAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`web-provider-manual-refresh-stamp:${environmentId}`),
  ),
);

export function createProviderLastCheckedAtAtom(
  providersAtom: Atom.Atom<ReadonlyArray<Pick<ServerProvider, "checkedAt">> | null>,
  manualRefreshStampAtom: Atom.Atom<{
    readonly refreshedAt: string;
    readonly serverCheckedAt: string | null;
  } | null>,
) {
  return Atom.make((get): string | null => {
    const serverCheckedAt = latestProviderCheckedAt(get(providersAtom) ?? EMPTY_SERVER_PROVIDERS);
    if (serverCheckedAt === null) return null;
    const manualRefresh = get(manualRefreshStampAtom);
    return manualRefresh !== null &&
      manualRefresh.serverCheckedAt === serverCheckedAt &&
      manualRefresh.refreshedAt > serverCheckedAt
      ? manualRefresh.refreshedAt
      : serverCheckedAt;
  });
}

export const providerLastCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  createProviderLastCheckedAtAtom(
    serverEnvironment.providersValueAtom(environmentId),
    providerManualRefreshStampAtom(environmentId),
  ).pipe(Atom.withLabel(`web-provider-last-checked-at:${environmentId}`)),
);
