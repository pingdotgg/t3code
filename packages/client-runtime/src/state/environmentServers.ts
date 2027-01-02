import { type EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  isProviderWorkspaceSnapshotPending,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerLifecycleReadyPayload,
  type ServerLifecycleWelcomePayload,
  type ServerSelfUpdateOutcome,
  type ServerProviderWorkspaceSnapshot,
} from "@t3tools/contracts/server";
import { SERVER_SETTINGS_DEFAULTS_DIGEST } from "@t3tools/contracts/settings";
import { KEYBINDINGS_DEFAULTS_DIGEST } from "@t3tools/shared/keybindings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import type { ConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  hasStoredServerConfigDigest,
  keepsServerConfigDigest,
} from "../platform/serverConfigDigest.ts";
import { resolveProviderSkillSourceKind } from "../providerSkills.ts";
import { subscribe, subscribeDynamicWithSession } from "../rpc/client.ts";
import { type RpcSession, ServerConfigSubscription } from "../rpc/session.ts";
import { runCachePersistence, SAVE_AFTER_LAUNCH } from "./cachePersistence.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import {
  environmentRegistration,
  followStreamInEnvironment,
  removedEnvironmentIds,
} from "./environmentStreams.ts";
import { persistQuery } from "./queryPersistence.ts";
import {
  applyServerConfigProjection,
  reuseUnchanged,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "./serverConfigProjection.ts";

const cachedConfigSnapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

export interface ServerConfigSubscriptionOptions {
  readonly omitKeybindings?: boolean;
  readonly keybindingsOverridesOnly?: boolean;
  readonly sparseSettings?: boolean;
  readonly environmentThemes?: boolean | ((target: ConnectionTarget) => boolean);
  readonly usageLimitSources?: boolean;
  readonly hostPressure?: boolean;
  readonly usageLimitsCommand?: boolean;
  readonly providerCatalogsOnDemand?: boolean;
  readonly providerCatalogDigests?: boolean;
  readonly providerStatusDeltas?: boolean;
  readonly modelCapabilityProfiles?: boolean;
}

type ServerProviderEntry = ServerConfig["providers"][number];

/** Machine slash commands and skills a cwd snapshot reply carried, with the digest they belong to. */
export interface FetchedMachineCatalog {
  readonly instanceId: ProviderInstanceId;
  readonly digest: string;
  readonly slashCommands: ServerProviderEntry["slashCommands"];
  readonly skills: ServerProviderEntry["skills"];
}

function withFetchedMachineCatalogs(
  projection: ServerConfigProjection,
  catalogs: ReadonlyArray<FetchedMachineCatalog>,
): ServerConfigProjection {
  let changed = false;
  const providers = projection.config.providers.map((provider) => {
    const catalog = catalogs.find((entry) => entry.instanceId === provider.instanceId);
    // Only the lists of the live catalog apply. A reply for an older one is dropped, and a
    // reply that lands before the config names its digest applies when the config does.
    if (
      catalog === undefined ||
      catalog.digest !== provider.catalogDigest ||
      provider.loadedCatalogDigest === catalog.digest
    ) {
      return provider;
    }
    changed = true;
    return {
      ...provider,
      slashCommands: catalog.slashCommands,
      skills: catalog.skills,
      loadedCatalogDigest: catalog.digest,
    };
  });
  return changed ? { ...projection, config: { ...projection.config, providers } } : projection;
}

// Configs are JSON-shaped. Missing and undefined object fields persist identically.
// `ignoreCheckStamps` treats `checkedAt` fields as equal.
function sameCacheValue(previous: unknown, next: unknown, ignoreCheckStamps = false): boolean {
  if (previous === next) return true;
  if (
    previous === null ||
    next === null ||
    typeof previous !== "object" ||
    typeof next !== "object"
  ) {
    return false;
  }
  if (Array.isArray(previous) || Array.isArray(next)) {
    if (!Array.isArray(previous) || !Array.isArray(next) || previous.length !== next.length) {
      return false;
    }
    for (let index = 0; index < previous.length; index += 1) {
      if (!sameCacheValue(previous[index], next[index], ignoreCheckStamps)) return false;
    }
    return true;
  }
  if (
    Object.getPrototypeOf(previous) !== Object.prototype ||
    Object.getPrototypeOf(next) !== Object.prototype
  ) {
    return false;
  }
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  return (
    Object.keys(before).every(
      (key) =>
        (ignoreCheckStamps && key === "checkedAt") ||
        sameCacheValue(
          before[key],
          Object.hasOwn(after, key) ? after[key] : undefined,
          ignoreCheckStamps,
        ),
    ) && Object.keys(after).every((key) => Object.hasOwn(before, key) || after[key] === undefined)
  );
}

const CHECK_STAMP_SAVE_INTERVAL_MS = 5 * 60_000;

export const makeEnvironmentServerConfigState = Effect.fn("EnvironmentServerConfigState.make")(
  function* (
    subscription: ServerConfigSubscriptionOptions,
    // Merged into the state, so the cache keeps the lists for the next launch and for offline.
    machineCatalogs: Stream.Stream<ReadonlyArray<FetchedMachineCatalog>> = Stream.empty,
  ) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const cache = yield* Persistence.EnvironmentCacheStore;
    const wakeups = yield* Effect.serviceOption(ConnectionWakeups.ConnectionWakeups);
    const environmentId = supervisor.target.environmentId;
    const isEnvironmentRegistered = yield* environmentRegistration(environmentId);
    const cachedConfig = yield* cache.loadServerConfig(environmentId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not load cached server configuration.").pipe(
          Effect.annotateLogs({
            environmentId,
            ...safeErrorLogAttributes(error),
          }),
          Effect.as(Option.none<ServerConfig>()),
        ),
      ),
    );
    const state = yield* SubscriptionRef.make<Option.Option<ServerConfigProjection>>(
      Option.map(cachedConfig, (cached) => ({
        config: withoutEnvironmentThemes(cached),
        latestEvent: cachedConfigSnapshotEvent(withoutEnvironmentThemes(cached)),
        source: "cache" as const,
      })),
    );
    const persistence = yield* Queue.sliding<ServerConfig>(1);
    const pendingPersistence = yield* Ref.make<Option.Option<ServerConfig>>(Option.none());
    let lastPersisted = Option.getOrUndefined(cachedConfig);
    let lastPersistedAt = 0;

    const persist = Effect.fn("EnvironmentServerConfigState.persist")(function* (
      config: ServerConfig,
    ) {
      // The flush of a removed environment would bring its cleared config back.
      if (!(yield* isEnvironmentRegistered)) return true;
      // A cached stall would read as a fresh freeze on the next launch, and
      // serverTime changes every connect, which would rewrite the cache each time.
      // Pressure is live-only.
      const {
        environmentThemes: _themes,
        usageLimitSources: _sources,
        lastEventLoopStall: _stall,
        hostPressure: _pressure,
        serverTime: _serverTime,
        ...cacheable
      } = config;
      if (
        lastPersisted !== undefined &&
        hasStoredServerConfigDigest(lastPersisted) &&
        sameCacheValue(lastPersisted, cacheable) &&
        keepsServerConfigDigest(lastPersisted, cacheable)
      ) {
        return true;
      }
      // Hosts re-stamp every provider's `checkedAt` each status check, every few seconds across
      // several hosts, and each save re-encodes the whole config with its model lists.
      const now = yield* Clock.currentTimeMillis;
      if (
        lastPersisted !== undefined &&
        now - lastPersistedAt < CHECK_STAMP_SAVE_INTERVAL_MS &&
        sameCacheValue(lastPersisted, cacheable, true) &&
        keepsServerConfigDigest(lastPersisted, cacheable)
      ) {
        return true;
      }
      const saved = yield* cache.saveServerConfig(environmentId, cacheable).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.logWarning("Could not persist cached server configuration.").pipe(
            Effect.annotateLogs({
              environmentId,
              ...safeErrorLogAttributes(error),
            }),
            Effect.as(false),
          ),
        ),
      );
      if (saved) {
        lastPersisted = cacheable;
        lastPersistedAt = now;
      }
      return saved;
    });

    const persistPending = Effect.fn("EnvironmentServerConfigState.persistPending")(function* (
      config: ServerConfig,
    ) {
      if (!(yield* persist(config))) {
        return;
      }
      yield* Ref.update(pendingPersistence, (pending) =>
        Option.isSome(pending) && pending.value === config ? Option.none() : pending,
      );
    });

    yield* Effect.addFinalizer(() =>
      Ref.get(pendingPersistence).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (config) => persist(config).pipe(Effect.asVoid),
          }),
        ),
      ),
    );

    yield* runCachePersistence(persistence, persistPending, "10 seconds", {
      after: SAVE_AFTER_LAUNCH,
      orOnce: ConnectionWakeups.awaitAppClosed(Option.getOrUndefined(wakeups)?.appState),
    }).pipe(Effect.forkScoped);

    type Update = (
      current: Option.Option<ServerConfigProjection>,
    ) => Option.Option<ServerConfigProjection>;
    // Written and read inside the one update loop below.
    let fetchedCatalogs: ReadonlyArray<FetchedMachineCatalog> = [];
    const keybindingsOverridesOnly =
      subscription.omitKeybindings !== true && subscription.keybindingsOverridesOnly === true;
    const environmentThemes =
      typeof subscription.environmentThemes === "function"
        ? subscription.environmentThemes(supervisor.target)
        : subscription.environmentThemes === true;
    const configUpdates = subscribe(WS_METHODS.subscribeServerConfig, {
      ...(subscription.omitKeybindings === true ? { omitKeybindings: true } : {}),
      ...(keybindingsOverridesOnly
        ? {
            keybindingsOverridesOnly: true,
            keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          }
        : {}),
      ...(subscription.sparseSettings === true
        ? {
            sparseSettings: true,
            settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          }
        : {}),
      ...(environmentThemes ? { environmentThemes: true } : {}),
      ...(subscription.usageLimitSources === true ? { usageLimitSources: true } : {}),
      ...(subscription.hostPressure === true ? { hostPressure: true } : {}),
      ...(subscription.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
      ...(subscription.providerCatalogsOnDemand === true ? { providerCatalogsOnDemand: true } : {}),
      ...(subscription.providerCatalogDigests === true ? { providerCatalogDigests: true } : {}),
      ...(subscription.providerStatusDeltas === true ? { providerStatusDeltas: true } : {}),
      ...(subscription.modelCapabilityProfiles === true ? { modelCapabilityProfiles: true } : {}),
    }).pipe(
      Stream.map((event): Update => (current) => {
        const next = applyServerConfigProjection(current, event);
        return fetchedCatalogs.length === 0
          ? next
          : Option.map(next, (projection) =>
              withFetchedMachineCatalogs(projection, fetchedCatalogs),
            );
      }),
    );
    const catalogUpdates = machineCatalogs.pipe(
      Stream.map((catalogs): Update => (current) => {
        fetchedCatalogs = catalogs;
        return Option.map(current, (projection) =>
          withFetchedMachineCatalogs(projection, catalogs),
        );
      }),
    );

    // One loop for both sources, so a fetched catalog never overwrites a newer config event.
    yield* Stream.merge(configUpdates, catalogUpdates).pipe(
      Stream.runForEach((update) =>
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          const next = update(current);
          if (Option.isNone(next) || next.value === Option.getOrUndefined(current)) {
            return;
          }
          yield* Ref.set(pendingPersistence, Option.some(next.value.config));
          yield* SubscriptionRef.set(state, next);
          yield* Queue.offer(persistence, next.value.config);
        }),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

export interface EnvironmentServerWelcomeState {
  readonly currentSession: RpcSession | null;
  readonly welcomeSession: RpcSession | null;
  readonly welcome: ServerLifecycleWelcomePayload | null;
}

export interface EnvironmentServerLifecycleState extends EnvironmentServerWelcomeState {
  readonly updateOutcome: Option.Option<ServerSelfUpdateOutcome>;
  readonly legacyThreadMigration: Option.Option<ServerLifecycleLegacyThreadMigrationPayload>;
}

export const EMPTY_SERVER_LIFECYCLE_STATE: EnvironmentServerLifecycleState = {
  currentSession: null,
  welcomeSession: null,
  welcome: null,
  updateOutcome: Option.none(),
  legacyThreadMigration: Option.none(),
};

function applyServerLifecycleEvent(
  current: EnvironmentServerLifecycleState,
  session: RpcSession,
  event: {
    readonly type: "welcome" | "ready" | "legacyThreadMigration";
    readonly payload: unknown;
  },
): EnvironmentServerLifecycleState {
  if (current.currentSession !== session) return current;
  switch (event.type) {
    case "welcome":
      return {
        ...current,
        welcomeSession: session,
        welcome: event.payload as ServerLifecycleWelcomePayload,
      };
    case "ready": {
      const updateOutcome = (event.payload as ServerLifecycleReadyPayload).updateOutcome;
      return updateOutcome === undefined
        ? current
        : {
            ...current,
            updateOutcome: Option.some(updateOutcome),
          };
    }
    case "legacyThreadMigration":
      return {
        ...current,
        legacyThreadMigration: Option.some(
          event.payload as ServerLifecycleLegacyThreadMigrationPayload,
        ),
      };
  }
}

export function resolveServerWelcomeState(
  state: EnvironmentServerWelcomeState,
): ServerLifecycleWelcomePayload | null {
  return state.currentSession === state.welcomeSession ? state.welcome : null;
}

const makeEnvironmentServerWelcomeState = Effect.fn("EnvironmentServerLifecycleState.make")(
  function* () {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const initialSession = Option.getOrNull(yield* SubscriptionRef.get(supervisor.session));
    const state = yield* SubscriptionRef.make<EnvironmentServerLifecycleState>({
      ...EMPTY_SERVER_LIFECYCLE_STATE,
      currentSession: initialSession,
    });

    const updateWithCurrentSession = Effect.fn(
      "EnvironmentServerLifecycleState.updateWithCurrentSession",
    )(function* (
      update: (
        current: EnvironmentServerLifecycleState,
        currentSession: RpcSession | null,
      ) => EnvironmentServerLifecycleState,
    ) {
      return yield* SubscriptionRef.modifyEffect(state, (current) =>
        SubscriptionRef.get(supervisor.session).pipe(
          Effect.map(
            (latestSession) =>
              [undefined, update(current, Option.getOrNull(latestSession))] as const,
          ),
        ),
      );
    });

    yield* SubscriptionRef.changes(supervisor.session).pipe(
      Stream.runForEach(() =>
        updateWithCurrentSession((current, currentSession) =>
          current.currentSession === currentSession ? current : { ...current, currentSession },
        ),
      ),
      Effect.forkScoped,
    );

    yield* subscribeDynamicWithSession(
      WS_METHODS.subscribeServerLifecycle,
      Effect.fn("EnvironmentServerLifecycleState.makeSubscribeInput")(function* (session) {
        yield* updateWithCurrentSession((current, currentSession) =>
          currentSession === session
            ? {
                ...current,
                currentSession,
                welcomeSession: session,
                welcome: null,
              }
            : current.currentSession === currentSession
              ? current
              : { ...current, currentSession },
        );
        return {};
      }),
    ).pipe(
      Stream.runForEach(([session, event]) =>
        updateWithCurrentSession((current, currentSession) =>
          applyServerLifecycleEvent(
            current.currentSession === currentSession ? current : { ...current, currentSession },
            session,
            event,
          ),
        ),
      ),
      Effect.forkScoped,
    );

    return state;
  },
);

export function resolveServerConfigValue(
  projection: ServerConfigProjection | null,
  initialConfig: ServerConfig | null,
): ServerConfig | null {
  if (
    projection?.source === "live" &&
    (initialConfig === null ||
      projection.config.environment.serverVersion === initialConfig.environment.serverVersion)
  ) {
    return projection.config;
  }
  return initialConfig ?? projection?.config ?? null;
}

/**
 * The provider-wide fields a workspace snapshot builds on. A live session, a sign-out, a
 * /usage-limits change, or a server rescan that changed the skills shows up here, so a snapshot
 * fetched before it no longer applies.
 */
const snapshotBasis = (provider: ServerProviderEntry | undefined) =>
  provider && {
    enabled: provider.enabled,
    models: provider.models,
    // The digest stands for the lists, which load with a snapshot and must not unseat it.
    ...(provider.catalogDigest === undefined
      ? { slashCommands: provider.slashCommands, skills: provider.skills }
      : { catalogDigest: provider.catalogDigest }),
    ...(provider.workspaceRescannedAt === undefined
      ? {}
      : { workspaceRescannedAt: provider.workspaceRescannedAt }),
  };

export interface FetchedWorkspaceSnapshot {
  readonly instanceId: ProviderInstanceId;
  readonly snapshot: ServerProviderWorkspaceSnapshot;
  readonly basis: ReturnType<typeof snapshotBasis>;
}

const MAX_FETCHED_WORKSPACE_SNAPSHOTS = 32;

/**
 * Servers with `providerWorkspaceSnapshotsOnDemand` leave per-cwd snapshots out of the config,
 * so the ones this client fetched are merged back in. Older servers send every snapshot and
 * their drops, so their config is used as is.
 */
export function withFetchedWorkspaceSnapshots(
  config: ServerConfig,
  fetched: ReadonlyArray<FetchedWorkspaceSnapshot>,
): ServerConfig {
  if (
    fetched.length === 0 ||
    config.environment.capabilities.providerWorkspaceSnapshotsOnDemand !== true
  ) {
    return config;
  }
  return {
    ...config,
    providers: config.providers.map((provider) => {
      // A dropped snapshot reads as lost, and the composer fetches it again.
      const own = fetched.filter(
        (entry) =>
          entry.instanceId === provider.instanceId &&
          Equal.equals(entry.basis, snapshotBasis(provider)),
      );
      return own.length === 0
        ? provider
        : { ...provider, workspaceSnapshots: own.map((entry) => entry.snapshot) };
    }),
  };
}

export function recordFetchedWorkspaceSnapshot(
  current: ReadonlyArray<FetchedWorkspaceSnapshot>,
  input: { readonly instanceId: ProviderInstanceId; readonly cwd: string; readonly fresh: boolean },
  providers: ServerConfig["providers"],
  configProvider: ServerProviderEntry | undefined,
): ReadonlyArray<FetchedWorkspaceSnapshot> {
  const basis = snapshotBasis(configProvider);
  const snapshot = providers
    .find((provider) => provider.instanceId === input.instanceId)
    ?.workspaceSnapshots?.find((candidate) => candidate.cwd === input.cwd);
  const stored = current.find(
    (entry) => entry.instanceId === input.instanceId && entry.snapshot.cwd === input.cwd,
  );
  // A cached answer from the server would otherwise re-render every config reader.
  if (
    !input.fresh &&
    snapshot &&
    stored &&
    Equal.equals(stored.snapshot, snapshot) &&
    Equal.equals(stored.basis, basis)
  ) {
    return current;
  }
  // A fresh scan drops the cwd's snapshots for every provider, as the server does.
  const kept = current.filter(
    (entry) =>
      entry.snapshot.cwd !== input.cwd || (!input.fresh && entry.instanceId !== input.instanceId),
  );
  if (!snapshot) return kept.length === current.length ? current : kept;
  return [...kept, { instanceId: input.instanceId, snapshot, basis }].slice(
    -MAX_FETCHED_WORKSPACE_SNAPSHOTS,
  );
}

/**
 * The config readers see: `resolveServerConfigValue` with the fetched workspace snapshots merged
 * in. Each resolver keeps provider identities across calls, so one resolver per reader of an
 * environment keeps unchanged providers stable.
 */
export function makeServerConfigValueResolver() {
  let previousProviders: ServerConfig["providers"] | undefined;
  return (
    projection: ServerConfigProjection | null,
    initialConfig: ServerConfig | null,
    fetched: ReadonlyArray<FetchedWorkspaceSnapshot>,
  ): ServerConfig | null => {
    const config = resolveServerConfigValue(projection, initialConfig);
    if (config === null) return null;
    const merged = withFetchedWorkspaceSnapshots(config, fetched);
    if (merged === config) return config;
    // Keep provider identities stable across config events; the projection already reuses the rest.
    previousProviders = reuseUnchanged(previousProviders, merged.providers);
    return { ...merged, providers: previousProviders };
  };
}

/**
 * The personal skills one provider instance listed in this client's newest folder scan, by name
 * only. Sent messages keep their chips with these while a folder has no scan of its own, which
 * is every folder after a restart. A folder can override a personal skill, so the description
 * and the file wait for that folder's scan.
 */
const RetainedSkillMentions = Schema.Struct({
  instanceId: ProviderInstanceId,
  /** When the server ran the scan these names come from. It answers from older scans too. */
  checkedAt: Schema.String,
  skills: Schema.Array(Schema.Struct({ name: TrimmedNonEmptyString })),
});
export type RetainedSkillMentions = typeof RetainedSkillMentions.Type;

const skillMentionsPersistence = persistQuery(Schema.Array(RetainedSkillMentions));
const SKILL_MENTIONS_KEY = "provider-skill-mentions";

const comparablePath = (pathValue: string) => pathValue.replaceAll("\\", "/").toLowerCase();

function recordSkillMentions(
  current: ReadonlyArray<RetainedSkillMentions>,
  instanceId: ProviderInstanceId,
  scanned: ServerProviderWorkspaceSnapshot,
): ReadonlyArray<RetainedSkillMentions> {
  // The server reuses a folder's scan for a while, so a reply can be older than what is held.
  const held = current.find((entry) => entry.instanceId === instanceId);
  if (held !== undefined && !(Date.parse(scanned.checkedAt) > Date.parse(held.checkedAt))) {
    return current;
  }
  // A config or plugin directory given relative to the folder reports user scope from inside it.
  const folders = [scanned.cwd, scanned.fallbackCwd].flatMap((folder) =>
    folder === undefined ? [] : [`${comparablePath(folder).replace(/\/+$/, "")}/`],
  );
  const names = new Set<string>();
  for (const skill of scanned.skills) {
    const kind = resolveProviderSkillSourceKind(skill);
    const skillPath = comparablePath(skill.path);
    if (
      (kind === "personal" || kind === "system") &&
      !folders.some((folder) => skillPath.startsWith(folder))
    ) {
      names.add(skill.name);
    }
  }
  return [
    ...current.filter((entry) => entry.instanceId !== instanceId),
    { instanceId, checkedAt: scanned.checkedAt, skills: Array.from(names, (name) => ({ name })) },
  ];
}

/** What a provider refresh for one cwd brought back, to merge into the environment's config. */
export interface ProviderRefreshReply {
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly fresh: boolean;
  readonly providers: ServerConfig["providers"];
  /** The config's provider entry when the refresh started. */
  readonly startedProvider: ServerProviderEntry | undefined;
  /** Token from `registrationToken` when the refresh started, so late replies cannot refill a removed env. */
  readonly registrationToken?: number;
}

/**
 * Every environment's server config and lifecycle state, each synced once per environment and
 * shared by everyone reading it. The config subscription takes the session's own options, so the
 * session's subscription is the only one.
 */
export class EnvironmentServers extends Context.Service<
  EnvironmentServers,
  {
    /** The options the config subscription was opened with, matching the session's. */
    readonly subscription: ServerConfigSubscriptionOptions;
    /**
     * The config projection, from the cache and then live. The first value comes once the cache is
     * read: none if nothing was saved.
     */
    readonly projection: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<Option.Option<ServerConfigProjection>>;
    /** The current config (`makeServerConfigValueResolver`), or null before any loads. */
    readonly config: (environmentId: EnvironmentId) => Stream.Stream<ServerConfig | null>;
    /** The current session's welcome, the last update outcome, and any legacy migration. */
    readonly lifecycle: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<EnvironmentServerLifecycleState>;
    /** Workspace snapshots this client fetched, which servers that omit them merge back in. */
    readonly workspaceSnapshots: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<ReadonlyArray<FetchedWorkspaceSnapshot>>;
    /** Skill names kept from this client's folder scans, restored from the last launch. */
    readonly skillMentions: (
      environmentId: EnvironmentId,
    ) => Stream.Stream<ReadonlyArray<RetainedSkillMentions>>;
    /** Monotonic token bumped on explicit environment removal to reject late refresh replies. */
    readonly registrationToken: (environmentId: EnvironmentId) => Effect.Effect<number>;
    /** Keeps the machine lists, workspace snapshot and skill names a cwd refresh loaded. */
    readonly recordProviderRefresh: (
      environmentId: EnvironmentId,
      reply: ProviderRefreshReply,
    ) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/state/environmentServers") {}

// Matches the idle TTL the config and welcome atoms had.
const IDLE_TIME_TO_LIVE = "5 minutes";

const make = Effect.fn("EnvironmentServers.make")(function* (
  explicitSubscription?: ServerConfigSubscriptionOptions,
) {
  const subscription = explicitSubscription ?? (yield* ServerConfigSubscription);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  const registrationTokens = new Map<EnvironmentId, number>();
  interface FetchedLists {
    readonly machineCatalogs: SubscriptionRef.SubscriptionRef<ReadonlyArray<FetchedMachineCatalog>>;
    readonly workspaceSnapshots: SubscriptionRef.SubscriptionRef<
      ReadonlyArray<FetchedWorkspaceSnapshot>
    >;
    readonly skillMentions: SubscriptionRef.SubscriptionRef<ReadonlyArray<RetainedSkillMentions>>;
    /** Reads the saved names once. Only an open thread shows them, so the config does not wait. */
    readonly restoreSkillMentions: Effect.Effect<void>;
    holders: number;
  }
  const activeFetched = new Map<EnvironmentId, FetchedLists>();
  // Lists and snapshots outlive readers across disconnects, but clear on explicit removal.
  const fetched = yield* RcMap.make({
    lookup: (environmentId: EnvironmentId) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const registration = registrationTokens.get(environmentId);
          const skillMentions = yield* SubscriptionRef.make<ReadonlyArray<RetainedSkillMentions>>(
            [],
          );
          const scope = yield* Effect.scope;
          const restored = yield* Deferred.make<void>();
          let restoring = false;
          // In the scope of the lists, so a reader that leaves does not end the one read, and the
          // next reader does not start another.
          const startRestore = Effect.suspend(() => {
            if (restoring) return Effect.void;
            restoring = true;
            return skillMentionsPersistence.load(environmentId, SKILL_MENTIONS_KEY).pipe(
              Effect.flatMap((saved) =>
                Option.isSome(saved) && registrationTokens.get(environmentId) === registration
                  ? // Names that are there came from a scan, which is newer than any saved one.
                    SubscriptionRef.update(skillMentions, (held) =>
                      held.length > 0 ? held : saved.value,
                    )
                  : Effect.void,
              ),
              Effect.ensuring(Deferred.succeed(restored, undefined)),
              Effect.forkIn(scope, { startImmediately: true }),
            );
          }).pipe(Effect.uninterruptible);
          const lists: FetchedLists = {
            machineCatalogs: yield* SubscriptionRef.make<ReadonlyArray<FetchedMachineCatalog>>([]),
            workspaceSnapshots: yield* SubscriptionRef.make<
              ReadonlyArray<FetchedWorkspaceSnapshot>
            >([]),
            skillMentions,
            restoreSkillMentions: Effect.andThen(startRestore, Deferred.await(restored)),
            holders: 0,
          };
          activeFetched.set(environmentId, lists);
          return lists;
        }),
        (lists) =>
          Effect.sync(() => {
            if (activeFetched.get(environmentId) === lists) activeFetched.delete(environmentId);
          }),
      ),
    idleTimeToLive: Duration.infinity,
  });
  const acquireFetched = (environmentId: EnvironmentId) =>
    Effect.acquireRelease(
      Effect.map(RcMap.get(fetched, environmentId), (lists) => {
        lists.holders += 1;
        return lists;
      }),
      (lists) =>
        Effect.gen(function* () {
          lists.holders -= 1;
          if (lists.holders > 0 || activeFetched.get(environmentId) !== lists) return;
          const entries = yield* SubscriptionRef.get(registry.entries);
          if (!entries.has(environmentId)) {
            yield* RcMap.invalidate(fetched, environmentId);
          }
        }),
    );
  yield* removedEnvironmentIds(registry).pipe(
    Stream.runForEach((environmentId) =>
      Effect.gen(function* () {
        registrationTokens.set(environmentId, (registrationTokens.get(environmentId) ?? 0) + 1);
        const lists = activeFetched.get(environmentId);
        if (lists !== undefined) {
          yield* SubscriptionRef.set(lists.machineCatalogs, []);
          yield* SubscriptionRef.set(lists.workspaceSnapshots, []);
          yield* SubscriptionRef.set(lists.skillMentions, []);
          // Keep the cleared refs shared while any config or snapshot reader still holds them;
          // the last holder evicts `fetched` on release if the environment is still unregistered.
          if (lists.holders === 0) {
            yield* RcMap.invalidate(fetched, environmentId);
          }
        }
      }),
    ),
    Effect.forkScoped,
  );
  const configs = yield* RcMap.make({
    lookup: Effect.fn("EnvironmentServers.syncConfig")(function* (environmentId: EnvironmentId) {
      const lists = yield* acquireFetched(environmentId);
      const projection = yield* SubscriptionRef.make(Option.none<ServerConfigProjection>());
      const cacheRead = yield* Deferred.make<void>();
      yield* followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          makeEnvironmentServerConfigState(
            subscription,
            SubscriptionRef.changes(lists.machineCatalogs),
          ).pipe(Effect.map(SubscriptionRef.changes)),
        ),
        { onRemoved: Stream.make(Option.none<ServerConfigProjection>()) },
      ).pipe(
        Stream.runForEach((next) =>
          SubscriptionRef.set(projection, next).pipe(
            Effect.andThen(Deferred.succeed(cacheRead, undefined)),
          ),
        ),
        Effect.forkScoped,
      );
      const config = yield* SubscriptionRef.make<ServerConfig | null>(null);
      const resolve = makeServerConfigValueResolver();
      yield* Stream.zipLatestAll(
        SubscriptionRef.changes(projection),
        sessions.initialConfig(environmentId),
        SubscriptionRef.changes(lists.workspaceSnapshots),
      ).pipe(
        Stream.map(([current, initial, snapshots]) =>
          resolve(Option.getOrNull(current), Option.getOrNull(initial), snapshots),
        ),
        // The resolver returns the same object when nothing changed. A deep comparison of whole
        // configs costs more than the updates it would drop.
        Stream.changesWith((a, b) => a === b),
        Stream.runForEach((next) => SubscriptionRef.set(config, next)),
        Effect.forkScoped,
      );
      return { projection, cacheRead, config };
    }),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });
  const lifecycles = yield* RcMap.make({
    lookup: Effect.fn("EnvironmentServers.syncLifecycle")(function* (environmentId: EnvironmentId) {
      const lifecycle = yield* SubscriptionRef.make(EMPTY_SERVER_LIFECYCLE_STATE);
      yield* followStreamInEnvironment(
        environmentId,
        Stream.unwrap(
          makeEnvironmentServerWelcomeState().pipe(Effect.map(SubscriptionRef.changes)),
        ),
        { onRemoved: Stream.make(EMPTY_SERVER_LIFECYCLE_STATE) },
      ).pipe(
        Stream.changesWith((a, b) => a === b),
        Stream.runForEach((next) => SubscriptionRef.set(lifecycle, next)),
        Effect.forkScoped({ startImmediately: true }),
      );
      return lifecycle;
    }),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });

  const registrationToken = (environmentId: EnvironmentId) =>
    Effect.sync(() => registrationTokens.get(environmentId) ?? 0);

  const recordProviderRefresh = Effect.fn("EnvironmentServers.recordProviderRefresh")(function* (
    environmentId: EnvironmentId,
    reply: ProviderRefreshReply,
  ) {
    const token = registrationTokens.get(environmentId) ?? 0;
    const isStillRegistered = SubscriptionRef.get(registry.entries).pipe(
      Effect.map(
        (entries) =>
          entries.has(environmentId) && token === (registrationTokens.get(environmentId) ?? 0),
      ),
    );
    if (!(yield* isStillRegistered)) return;
    if (reply.registrationToken !== undefined && reply.registrationToken !== token) return;
    const lists = yield* RcMap.get(fetched, environmentId);
    const refreshed = reply.providers.find((provider) => provider.instanceId === reply.instanceId);
    if (refreshed?.catalogDigest !== undefined) {
      const catalog: FetchedMachineCatalog = {
        instanceId: reply.instanceId,
        digest: refreshed.catalogDigest,
        slashCommands: refreshed.slashCommands,
        skills: refreshed.skills,
      };
      yield* SubscriptionRef.update(lists.machineCatalogs, (current) => [
        ...current.filter((entry) => entry.instanceId !== reply.instanceId),
        catalog,
      ]);
    }
    yield* SubscriptionRef.update(lists.workspaceSnapshots, (current) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId: reply.instanceId, cwd: reply.cwd, fresh: reply.fresh },
        reply.providers,
        reply.startedProvider,
      ),
    );
    const scanned = refreshed?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === reply.cwd);
    // A pending snapshot is rescanned, and its skills can still be incomplete.
    if (scanned === undefined || isProviderWorkspaceSnapshotPending(scanned)) return;
    yield* lists.restoreSkillMentions;
    // A removal during that read has cleared what this would write back.
    if (!(yield* isStillRegistered)) return;
    const changed = yield* SubscriptionRef.modify(lists.skillMentions, (held) => {
      const next = recordSkillMentions(held, reply.instanceId, scanned);
      return [next === held ? undefined : next, next];
    });
    if (changed !== undefined) {
      yield* skillMentionsPersistence.save(environmentId, SKILL_MENTIONS_KEY, changed);
    }
  }, Effect.scoped);

  return EnvironmentServers.of({
    subscription,
    projection: (environmentId) =>
      Stream.unwrap(
        Effect.flatMap(RcMap.get(configs, environmentId), (entry) =>
          Effect.as(Deferred.await(entry.cacheRead), SubscriptionRef.changes(entry.projection)),
        ),
      ),
    config: (environmentId) =>
      Stream.unwrap(
        Effect.map(RcMap.get(configs, environmentId), (entry) =>
          SubscriptionRef.changes(entry.config),
        ),
      ),
    lifecycle: (environmentId) =>
      Stream.unwrap(Effect.map(RcMap.get(lifecycles, environmentId), SubscriptionRef.changes)),
    workspaceSnapshots: (environmentId) =>
      Stream.unwrap(
        Effect.map(acquireFetched(environmentId), (lists) =>
          SubscriptionRef.changes(lists.workspaceSnapshots),
        ),
      ),
    skillMentions: (environmentId) =>
      Stream.unwrap(
        Effect.flatMap(acquireFetched(environmentId), (lists) =>
          Effect.as(lists.restoreSkillMentions, SubscriptionRef.changes(lists.skillMentions)),
        ),
      ),
    registrationToken,
    recordProviderRefresh,
  });
});

/** Inherits `ServerConfigSubscription` from `Connection.layerWithOptions` unless overridden. */
export const layer = (subscription?: ServerConfigSubscriptionOptions) =>
  Layer.effect(EnvironmentServers, make(subscription)).pipe(
    Layer.provideMerge(EnvironmentSessions.layer),
  );
