import {
  DEFAULT_SERVER_SETTINGS,
  isManagedSettingPath,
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
import { withoutHiddenKeybindings } from "../uiSurfaces.logic";

export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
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

// The config cache can outlive the session and predate an opt-out.
export const primaryRelayTracingAllowedAtom = Atom.make((get): boolean | null => {
  const environmentId = get(primaryEnvironmentIdAtom);
  const config =
    environmentId === null ? null : get(environmentSession.initialConfigValueAtom(environmentId));
  return config === null ? null : config.observability.relayTracingAllowed !== false;
}).pipe(Atom.withLabel("web-primary-relay-tracing-allowed"));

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
interface GlobalConfigSources {
  readonly primaryEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
  readonly primaryConfigAtom: Atom.Atom<ServerConfig | null>;
  readonly environmentsAtom: Atom.Atom<
    ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "connection" | "serverConfig">>
  >;
}

/** The config app-wide UI follows: the primary's, else the first connected environment's. */
function createGlobalConfigAtom(input: GlobalConfigSources) {
  return Atom.make((get) => {
    if (get(input.primaryEnvironmentIdAtom) !== null) {
      // A primary stays authoritative while its config loads.
      return get(input.primaryConfigAtom);
    }
    const environments = [...get(input.environmentsAtom).values()];
    return environments.find(isConnectedWithConfig)?.serverConfig ?? null;
  });
}

export function createShortcutKeybindingsAtom(input: GlobalConfigSources) {
  const sourceConfigAtom = createGlobalConfigAtom(input);
  // Selected before merging, so unrelated config updates keep the merged array.
  const customAtom = Atom.make((get) => get(sourceConfigAtom)?.keybindings ?? null);
  const uiAtom = Atom.make((get) => get(sourceConfigAtom)?.managedPolicy?.ui);
  return Atom.make((get): ServerConfig["keybindings"] =>
    withoutHiddenKeybindings(mergeWithDefaultKeybindings(get(customAtom) ?? []), get(uiAtom)),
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

const globalConfigSources: GlobalConfigSources = {
  primaryEnvironmentIdAtom,
  primaryConfigAtom: primaryServerConfigAtom,
  environmentsAtom: environmentConnectionsAtom,
};

export const primaryServerKeybindingsAtom = createShortcutKeybindingsAtom(globalConfigSources).pipe(
  Atom.withLabel("web-primary-server-keybindings"),
);

const globalConfigAtom = createGlobalConfigAtom(globalConfigSources);

export const globalManagedPolicyAtom = Atom.make(
  (get) => get(globalConfigAtom)?.managedPolicy,
).pipe(Atom.withLabel("web-global-managed-policy"));

/** The environment app-wide UI follows: the primary, else the first connected one with a config. */
export const globalEnvironmentIdAtom = Atom.make(
  (get): EnvironmentId | null =>
    get(primaryEnvironmentIdAtom) ??
    [...get(environmentConnectionsAtom)].find(([, environment]) =>
      isConnectedWithConfig(environment),
    )?.[0] ??
    null,
).pipe(Atom.withLabel("web-global-environment-id"));

export const globalUiPolicyAtom = Atom.make((get) => get(globalManagedPolicyAtom)?.ui).pipe(
  Atom.withLabel("web-global-ui-policy"),
);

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

/** The theme environment, else the one app-wide UI follows, so hosted clients see a policy too. */
const managedThemeConfigAtom = Atom.make((get): ServerConfig | null => {
  const environmentId = get(localEnvironmentIdAtom) ?? get(globalEnvironmentIdAtom);
  return environmentId === null ? null : get(serverEnvironment.configValueAtom(environmentId));
}).pipe(Atom.withLabel("web-managed-theme-config"));

const lockingThemeConfigAtom = Atom.make((get): ServerConfig | null => {
  const config = get(managedThemeConfigAtom);
  return config?.managedPolicy !== undefined &&
    isManagedSettingPath(config.managedPolicy, "defaultTheme")
    ? config
    : null;
}).pipe(Atom.withLabel("web-locking-theme-config"));

/** The organization whose policy locks the default theme. */
export const themeLockedByAtom = Atom.make(
  (get): string | null => get(lockingThemeConfigAtom)?.managedPolicy?.organization ?? null,
).pipe(Atom.withLabel("web-theme-locked-by"));

export const lockedDefaultThemeAtom = Atom.make(
  (get): string | null => get(lockingThemeConfigAtom)?.settings.defaultTheme ?? null,
).pipe(Atom.withLabel("web-locked-default-theme"));

/** What the locking environment publishes, so its locked palette resolves from there. */
export const lockedThemeEnvironmentThemesAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentTheme> =>
    get(lockingThemeConfigAtom)?.environmentThemes ?? EMPTY_ENVIRONMENT_THEMES,
).pipe(Atom.withLabel("web-locked-theme-environment-themes"));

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
