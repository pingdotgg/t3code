import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  EnvironmentTheme,
  ServerConfig,
  ServerConfigStreamEvent,
  ServerLifecycleLegacyThreadMigrationPayload,
  ServerLifecycleWelcomePayload,
  ServerProvider,
} from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import {
  AVAILABLE_CONNECTION_STATE,
  presentConnectionState,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { createServerEnvironmentAtoms } from "@t3tools/client-runtime/state/server";
import { createIssueAutoFixEnvironmentAtoms } from "@t3tools/client-runtime/issueAutoFix";
import { createOutdatedServerUpdateCommand } from "@t3tools/client-runtime/state/outdatedServerUpdate";
import { createEnvironmentServerConfigsAtom } from "@t3tools/client-runtime/state/shell";
import { mergeWithDefaultKeybindings } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { isConnectedWithConfig } from "../components/settings/scopedSettings";
import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  brandProviderInstanceEntries,
  deriveProviderInstanceEntries,
  hasInstanceBadge,
} from "../providerInstances";
import { environmentAtomList } from "./environmentAtomList";
import { primaryEnvironmentIdAtom, localEnvironmentIdAtom } from "./primaryEnvironment";
import { environmentSession } from "./session";
import { reuseProvidersIgnoringCheckedAt } from "./serverProviders.logic";
import {
  type ProviderUpdateCandidate,
  uncheckedProviderNames,
} from "@t3tools/client-runtime/provider-update-all";
import { reuseProviderUpdateCandidates } from "../components/ProviderUpdateLaunchNotification.logic";

export const issueAutoFixCommands = createIssueAutoFixEnvironmentAtoms(connectionAtomRuntime);
export const serverEnvironment = createServerEnvironmentAtoms(connectionAtomRuntime, {
  initialConfigValueAtom: environmentSession.initialConfigValueAtom,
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

// The config cache can outlive the session and predate an opt-out, so nothing is allowed until
// this session has its own config. From then on the server's current permission counts, so a
// host that goes from Off to Minimal resumes tracing without a reload.
const primaryRelayTracingSessionAtom = Atom.make((get) => {
  const environmentId = get(primaryEnvironmentIdAtom);
  const initial =
    environmentId === null ? null : get(environmentSession.initialConfigValueAtom(environmentId));
  // Only the observability part counts: other parts of the config change without a new session.
  const live = get(primaryServerConfigAtom)?.observability ?? null;
  const previous = Option.getOrNull(
    get.self<{
      readonly initial: ServerConfig | null;
      readonly staleLive: ServerConfig["observability"] | null;
      readonly allowed: boolean | null;
    }>(),
  );
  if (initial === null) return { initial, staleLive: live, allowed: null };
  // A new session starts from its own config. The live config it finds can be the last value of
  // the session before, so it counts only after it changes.
  if (previous?.initial !== initial) {
    return {
      initial,
      staleLive: live,
      // A live Off counts at once, also when it may be the last value of the session before.
      allowed:
        initial.observability.relayTracingAllowed !== false && live?.relayTracingAllowed !== false,
    };
  }
  if (live === null || live === previous.staleLive) return previous;
  return { initial, staleLive: null, allowed: live.relayTracingAllowed !== false };
}).pipe(Atom.withLabel("web-primary-relay-tracing-session"));

export const primaryRelayTracingAllowedAtom = Atom.make(
  (get): boolean | null => get(primaryRelayTracingSessionAtom).allowed,
).pipe(Atom.withLabel("web-primary-relay-tracing-allowed"));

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
  readonly localEnvironmentIdAtom: Atom.Atom<EnvironmentId | null>;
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
    const environments = get(input.environmentsAtom);
    const localEnvironmentId = get(input.localEnvironmentIdAtom);
    const local = localEnvironmentId === null ? undefined : environments.get(localEnvironmentId);
    const source =
      local !== undefined && isConnectedWithConfig(local)
        ? local
        : [...environments.values()].find(isConnectedWithConfig);
    return source?.serverConfig?.keybindings ?? null;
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
  localEnvironmentIdAtom,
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

function sameProviderMaps<T>(
  left: ReadonlyMap<EnvironmentId, T>,
  right: ReadonlyMap<EnvironmentId, T>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [environmentId, providers] of left) {
    if (right.get(environmentId) !== providers) return false;
  }
  return true;
}

export const environmentProvidersIgnoringCheckedAtAtom = Atom.family(
  (environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<ServerProvider> | null => {
      const providers = get(serverEnvironment.providersValueAtom(environmentId));
      if (providers === null) return null;
      return reuseProvidersIgnoringCheckedAt(
        Option.getOrNull(get.self<ReadonlyArray<ServerProvider> | null>()),
        providers,
      );
    }).pipe(Atom.withLabel(`web-environment-providers-ignoring-checked-at:${environmentId}`)),
);

export const providersIgnoringCheckedAtAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get): ReadonlyArray<ServerProvider> =>
      get(environmentProvidersIgnoringCheckedAtAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
  ).pipe(Atom.withLabel(`web-providers-ignoring-checked-at:${environmentId}`)),
);

export const primaryServerProvidersIgnoringCheckedAtAtom = Atom.make(
  (get): ReadonlyArray<ServerProvider> => {
    const environmentId = get(primaryEnvironmentIdAtom);
    return environmentId === null
      ? EMPTY_SERVER_PROVIDERS
      : get(providersIgnoringCheckedAtAtom(environmentId));
  },
).pipe(Atom.withLabel("web-primary-server-providers-ignoring-checked-at"));

const environmentProviderUpdateCandidatesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProviderUpdateCandidate> =>
    reuseProviderUpdateCandidates(
      Option.getOrNull(get.self<ReadonlyArray<ProviderUpdateCandidate>>()),
      get(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    ),
  ).pipe(Atom.withLabel(`web-provider-update-candidates:${environmentId}`)),
);

export const providerUpdateCandidatesByEnvironmentAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ProviderUpdateCandidate>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    next.set(environmentId, get(environmentProviderUpdateCandidatesAtom(environmentId)));
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ProviderUpdateCandidate>>>(),
  );
  return previous !== null && sameProviderMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-provider-update-candidates-by-environment"));

// A string per environment, so usage, model and progress pushes do not re-render its readers.
const environmentUncheckedProvidersAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): string =>
    uncheckedProviderNames(
      get(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS,
    ),
  ).pipe(Atom.withLabel(`web-unchecked-providers:${environmentId}`)),
);

/** Providers T3 Code could update, by environment, whose latest version it could not look up. */
export const uncheckedProvidersByEnvironmentAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, string>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const names = get(environmentUncheckedProvidersAtom(environmentId));
    if (names !== "") next.set(environmentId, names);
  }
  const previous = Option.getOrNull(get.self<ReadonlyMap<EnvironmentId, string>>());
  return previous !== null && sameProviderMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-unchecked-providers-by-environment"));

export const providersByEnvironmentIgnoringCheckedAtAtom = Atom.make((get) => {
  const next = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  for (const environmentId of get(environmentCatalog.catalogValueAtom).entries.keys()) {
    const providers = get(environmentProvidersIgnoringCheckedAtAtom(environmentId));
    if (providers !== null) {
      next.set(environmentId, providers);
    }
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<EnvironmentId, ReadonlyArray<ServerProvider>>>(),
  );
  return previous !== null && sameProviderMaps(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-providers-by-environment-ignoring-checked-at"));

/** Environments with an instance that draws a badge, by the same branded entries the icons use. */
export const environmentsWithInstanceBadgeAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  const badged = new Set<EnvironmentId>();
  for (const [environmentId, providers] of get(providersByEnvironmentIgnoringCheckedAtAtom)) {
    const entries = deriveProviderInstanceEntries(providers);
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    if (hasInstanceBadge(settings ? brandProviderInstanceEntries(entries, settings) : entries)) {
      badged.add(environmentId);
    }
  }
  return badged;
}).pipe(
  Atom.withEquality(
    (a: ReadonlySet<EnvironmentId>, b: ReadonlySet<EnvironmentId>) =>
      a.size === b.size && [...a].every((environmentId) => b.has(environmentId)),
  ),
  Atom.withLabel("web-environments-with-instance-badge"),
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
