import { codexConnectionMode } from "@t3tools/shared/codexByok";
import {
  PROVIDER_DISPLAY_NAMES,
  providerInstanceConfigEnabledFlag,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironment,
  type ProviderDriverKind,
  type ResolvedProviderInstanceEnvironment,
  type SecretReference,
  secretReferencesInSettings,
  type ServerProvider,
  type SettingsSecretSlot,
  withSettingsSecrets,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";

import { buildUnavailableProviderSnapshot } from "./unavailableProviderSnapshot.ts";
import { isClaudeByok } from "@t3tools/shared/claudeByok";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import type { AnyProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderAdapterOpenSessionError } from "@t3tools/provider-core/server/ProviderAdapter";

export class ProviderInstanceRegistry extends Context.Service<
  ProviderInstanceRegistry,
  {
    readonly getInstance: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstance | undefined>;
    readonly listInstances: Effect.Effect<ReadonlyArray<ProviderInstance>>;
    readonly listUnavailable: Effect.Effect<ReadonlyArray<ServerProvider>>;
    /** streamChanges subscribes on consumption; use subscribeChanges before forking to avoid missing the next publish. */
    readonly streamChanges: Stream.Stream<void>;
    readonly subscribeChanges: Effect.Effect<PubSub.Subscription<void>, never, Scope.Scope>;
  }
>()("t3/provider/ProviderInstanceRegistry") {}

interface InstanceSecrets {
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly config: ReadonlyArray<SettingsSecretSlot & { readonly value: string }>;
}

interface RegistryScopeLifecycle {
  readonly isClosed: () => boolean;
  readonly track: (closeScope: Effect.Effect<void>) => boolean;
  readonly untrack: (closeScope: Effect.Effect<void>) => void;
}

interface LiveEntry {
  readonly instance: ProviderInstance;
  readonly scope: Scope.Closeable;
  readonly entry: ProviderInstanceConfig;
  readonly secrets: InstanceSecrets;
  readonly beginDrain: (onClosed: () => void) => boolean;
  readonly markRetired: () => void;
  readonly notifySuperseded: Effect.Effect<void>;
  readonly notifyRetired: Effect.Effect<void>;
  readonly closeScope: Effect.Effect<void>;
  readonly setPresentation: (entry: ProviderInstanceConfig) => void;
}

interface RegistryState {
  readonly entries: Ref.Ref<ReadonlyMap<ProviderInstanceId, LiveEntry>>;
  readonly unavailable: Ref.Ref<ReadonlyMap<ProviderInstanceId, ServerProvider>>;
  // Configs parked on an unreadable secret. A settings save that leaves one alone does not read
  // its vault again, so a locked vault is not prompted for on every unrelated save.
  readonly secretsUnreadable: Ref.Ref<ReadonlyMap<ProviderInstanceId, ProviderInstanceConfig>>;
  readonly changes: PubSub.PubSub<void>;
}

const entryEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(a, b);

const withoutPresentation = ({
  displayName: _displayName,
  accentColor: _accentColor,
  usageAccess: _usageAccess,
  ...runtime
}: ProviderInstanceConfig) => runtime;

// Labels and the usage access grant must not stop the instance's sessions; drivers read the grant live.
const runtimeEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(withoutPresentation(a), withoutPresentation(b));

// Only a catalog edit can leave an old provider alive. Never delay a credential,
// permission, executable, environment, disable or removal change.
function catalogOnly(a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean {
  const omitModels = (config: unknown) => {
    // The first custom model turns an implicit default instance into an explicit config.
    if (config == null) return {};
    if (typeof config !== "object" || Array.isArray(config)) return config;
    const { customModels: _models, ...rest } = config as Record<string, unknown>;
    return rest;
  };
  return (
    a.usageAccess === b.usageAccess &&
    runtimeEqual({ ...a, config: omitModels(a.config) }, { ...b, config: omitModels(b.config) })
  );
}

// Drivers stamp the presentation they were created with into every snapshot, so a renamed
// instance kept live restamps what it reports. Clients learn `investigatesCheckout` here too.
const withLivePresentation = (
  instance: ProviderInstance,
  created: ProviderInstanceConfig,
  defaultSnapshotDisplayName: string | undefined,
) => {
  let current = created;
  const restamp = <S extends ServerProvider>(snapshot: S): S => {
    const next: { -readonly [K in keyof S]: S[K] } = {
      ...snapshot,
      investigatesCheckout: instance.investigatesCheckout === true,
    };
    for (const key of ["displayName", "accentColor"] as const) {
      const value = current[key];
      if (value === created[key]) continue;
      const stamped = value || (key === "displayName" ? defaultSnapshotDisplayName : undefined);
      if (stamped) next[key] = stamped;
      else delete next[key];
    }
    return next;
  };
  const { snapshot, snapshotForCwd } = instance;
  const wrapped: ProviderInstance = {
    ...instance,
    get displayName() {
      return current.displayName;
    },
    get accentColor() {
      return current.accentColor;
    },
    snapshot: {
      ...snapshot,
      getSnapshot: Effect.suspend(() => snapshot.getSnapshot).pipe(Effect.map(restamp)),
      refresh: Effect.suspend(() => snapshot.refresh).pipe(Effect.map(restamp)),
      streamChanges: Stream.suspend(() => snapshot.streamChanges).pipe(Stream.map(restamp)),
    },
    ...(snapshotForCwd
      ? { snapshotForCwd: (cwd: string) => snapshotForCwd(cwd).pipe(Effect.map(restamp)) }
      : {}),
  };
  const setPresentation = (entry: ProviderInstanceConfig) => {
    current = entry;
  };
  return { instance: wrapped, setPresentation };
};

const secretReferencesIn = (environment: ProviderInstanceEnvironment): Array<SecretReference> =>
  environment.flatMap((variable) => (typeof variable.value === "string" ? [] : [variable.value]));

const configSecretReferences = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
) => (driver === undefined ? [] : secretReferencesInSettings(driver.configSchema, entry.config));

const secretReferencesOf = <R>(
  driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  entry: ProviderInstanceConfig,
): ReadonlyArray<SecretReference> => [
  ...secretReferencesIn(entry.environment ?? []),
  ...configSecretReferences(driversById.get(entry.driver), entry).map(({ reference }) => reference),
];

const withoutSecretReferences = (
  environment: ProviderInstanceEnvironment,
): ResolvedProviderInstanceEnvironment =>
  environment.flatMap((variable) =>
    typeof variable.value === "string" ? [{ ...variable, value: variable.value }] : [],
  );

interface CheckedSecret {
  readonly reference: SecretReference;
  readonly value: string;
}

const sameReference = (a: SecretReference, b: SecretReference) =>
  a.provider === b.provider && a.reference === b.reference;

// `checked` supplies its reference's value instead of the resolver, which a concurrent refresh
// may have re-read since the check.
const readInstanceSecrets = Effect.fn("ProviderInstanceRegistry.readInstanceSecrets")(function* <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  checked?: CheckedSecret,
) {
  const variables = entry.environment ?? [];
  const configFields = configSecretReferences(driver, entry);
  const references = [
    ...secretReferencesIn(variables),
    ...configFields.map(({ reference }) => reference),
  ];
  const isChecked = (reference: SecretReference) =>
    checked !== undefined && sameReference(reference, checked.reference);
  const toRead = references.filter((reference) => !isChecked(reference));
  const read =
    toRead.length === 0 ? [] : yield* (yield* SecretResolver.SecretResolver).read(toRead);
  let readIndex = 0;
  const values = references.map((reference) =>
    isChecked(reference) ? checked?.value : read[readIndex++],
  );
  const unreadable: Array<string> = [];
  let index = 0;
  // An empty secret reads as unreadable, so a driver cannot fall back to an inherited credential.
  const next = () => {
    const secret = values[index++];
    return secret === undefined || secret.trim() === "" ? undefined : secret;
  };
  const environment: ResolvedProviderInstanceEnvironment = variables.flatMap((variable) => {
    if (typeof variable.value === "string") return [{ ...variable, value: variable.value }];
    const secret = next();
    if (secret === undefined) {
      unreadable.push(variable.name);
      return [];
    }
    return [{ ...variable, value: secret, sensitive: true }];
  });
  const config = configFields.flatMap(({ field, key }) => {
    const secret = next();
    if (secret !== undefined) return [{ field, key, value: secret }];
    unreadable.push(field);
    return [];
  });
  const secrets: InstanceSecrets = { environment, config };
  return { secrets, unreadable };
});

// Replaces only the checked reference's value in the secrets a live instance already holds, so
// another reference whose read failed earlier is not read again and does not park the instance.
const carryCheckedSecret = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  current: InstanceSecrets,
  { reference: checked, value }: CheckedSecret,
): InstanceSecrets => {
  const matches = (reference: SecretReference) => sameReference(reference, checked);
  // A live instance resolved every variable in order, so slots line up with the entry's variables
  // by position; names may repeat.
  const variables = entry.environment ?? [];
  const replacedSlots = configSecretReferences(driver, entry).filter(({ reference }) =>
    matches(reference),
  );
  return {
    environment: current.environment.map((variable, index) => {
      const source = variables[index]?.value;
      return source !== undefined && typeof source !== "string" && matches(source)
        ? { ...variable, value }
        : variable;
    }),
    config: current.config.map((slot) =>
      replacedSlots.some(({ field, key }) => field === slot.field && key === slot.key)
        ? { ...slot, value }
        : slot,
    ),
  };
};

/** Conflicting saved flags must preserve any explicit disable. */
const resolveEntryEnabled = (entry: ProviderInstanceConfig, typedConfig: unknown): boolean => {
  const rawConfigEnabled = providerInstanceConfigEnabledFlag(entry.config);
  if (entry.enabled === false || rawConfigEnabled === false) {
    return false;
  }
  return entry.enabled ?? providerInstanceConfigEnabledFlag(typedConfig) ?? true;
};

type BlockedReason = (driver: ProviderDriverKind) => string | undefined;

// The enabled state `buildEntry` decodes, so a disabled instance never reads its secrets.
const isEntryEnabled = Effect.fn("ProviderInstanceRegistry.isEntryEnabled")(function* <R>(
  driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  entry: ProviderInstanceConfig,
) {
  const driver = driversById.get(entry.driver);
  if (!driver) return false;
  const decoder = Schema.decodeUnknownEffect(driver.configSchema);
  const decoded = yield* decoder(entry.config ?? driver.defaultConfig()).pipe(Effect.option);
  return Option.isSome(decoded) && resolveEntryEnabled(entry, decoded.value);
});

const buildEntry = Effect.fn("ProviderInstanceRegistry.buildEntry")(function* <R>(input: {
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly scopeLifecycle: RegistryScopeLifecycle;
  readonly instanceId: ProviderInstanceId;
  readonly rawInstanceId: string;
  readonly entry: ProviderInstanceConfig;
  readonly deferSecrets: boolean;
  readonly carriedSecrets?: InstanceSecrets | undefined;
}): Effect.fn.Return<
  | { readonly kind: "live"; readonly live: LiveEntry }
  | {
      readonly kind: "unavailable";
      readonly snapshot: ServerProvider;
      readonly secretsUnreadable?: true;
      readonly secrets?: InstanceSecrets;
    },
  never,
  R | SecretResolver.SecretResolver
> {
  const {
    driversById,
    scopeLifecycle,
    instanceId,
    rawInstanceId,
    entry,
    deferSecrets,
    carriedSecrets,
  } = input;
  const blocked = input.blockedReason(entry.driver);
  if (blocked !== undefined) {
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: blocked,
      }),
    };
  }
  const driver = driversById.get(entry.driver);
  if (!driver) {
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName ?? PROVIDER_DISPLAY_NAMES[entry.driver],
        accentColor: entry.accentColor,
        reason:
          entry.driver === "grok"
            ? "The legacy Grok Build ACP integration was retired. You can read existing threads and start new work with Grok Build."
            : `Driver '${entry.driver}' is not registered in this build.`,
      }),
    };
  }

  const decoder = Schema.decodeUnknownEffect(driver.configSchema);
  const decodeResult = yield* decoder(entry.config ?? driver.defaultConfig()).pipe(Effect.result);
  if (decodeResult._tag === "Failure") {
    const issue = decodeResult.failure;
    const detail = issue.message ?? String(issue);
    yield* Effect.logError("Failed to decode provider instance config", {
      instanceId: rawInstanceId,
      driver: entry.driver,
      detail,
    });
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Invalid config for instance '${rawInstanceId}': ${detail}`,
      }),
    };
  }

  const typedConfig = decodeResult.success;
  const enabled = resolveEntryEnabled(entry, typedConfig);
  if (deferSecrets && enabled && secretReferencesOf(driversById, entry).length > 0) {
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: "Reading secrets…",
      }),
    };
  }
  const { secrets, unreadable } = carriedSecrets
    ? { secrets: carriedSecrets, unreadable: [] }
    : enabled
      ? yield* readInstanceSecrets(driver, entry)
      : {
          secrets: { environment: withoutSecretReferences(entry.environment ?? []), config: [] },
          unreadable: [],
        };
  // Starting with a blank credential would fail later with a less useful error, or fall back to
  // whatever the server inherited.
  if (unreadable.length > 0) {
    return {
      kind: "unavailable" as const,
      secretsUnreadable: true as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Could not read ${unreadable.join(", ")} from its secret provider. Unlock it, then refresh.`,
      }),
    };
  }

  const childScope = yield* Scope.make();
  const retired = yield* Deferred.make<void>();
  const superseded = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  let isRetired = false;
  let isSuperseded = false;
  let closing = false;
  let sessions = 0;
  let onDrained: (() => void) | undefined;
  const markRetired = () => {
    isRetired = true;
    onDrained = undefined;
  };
  const notifyRetired = Deferred.done(retired, Exit.void).pipe(Effect.asVoid);
  const notifySuperseded = Deferred.done(superseded, Exit.void).pipe(Effect.asVoid);
  // Single-flight close shared by reconcile, natural drain, and parentScope teardown.
  const closeScope: Effect.Effect<void> = Effect.suspend(() => {
    if (closing) return Deferred.await(closed);
    closing = true;
    return Effect.uninterruptible(
      Scope.close(childScope, Exit.void).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Failed to close retired provider scope", {
            instanceId: rawInstanceId,
            cause,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => scopeLifecycle.untrack(closeScope)).pipe(
            Effect.andThen(Deferred.done(closed, Exit.void)),
          ),
        ),
      ),
    );
  });
  if (!scopeLifecycle.track(closeScope)) {
    yield* closeScope;
    return {
      kind: "unavailable" as const,
      secrets,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: "Provider registry is shutting down.",
      }),
    };
  }
  let usageAccess = entry.usageAccess === "allowed";

  const createResult = yield* driver
    .create({
      instanceId,
      displayName: entry.displayName,
      accentColor: entry.accentColor,
      environment: secrets.environment,
      enabled,
      usageAccess: Effect.sync(() => usageAccess),
      config:
        secrets.config.length === 0
          ? typedConfig
          : withSettingsSecrets(typedConfig, secrets.config),
    })
    .pipe(
      Effect.provideService(Scope.Scope, childScope),
      Effect.result,
      Effect.onError(() => closeScope),
    );
  if (createResult._tag === "Failure") {
    yield* Effect.logError("Failed to create provider instance", {
      instanceId: rawInstanceId,
      driver: entry.driver,
      detail: createResult.failure.detail,
    });
    yield* closeScope;
    return {
      kind: "unavailable" as const,
      secrets,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Driver '${entry.driver}' failed to create instance: ${createResult.failure.detail}`,
      }),
    };
  }

  // Added after the driver's finalizers so it runs first: sessions learn of teardown before
  // their processes are stopped.
  yield* Scope.addFinalizer(
    childScope,
    Effect.suspend(() => {
      markRetired();
      return notifyRetired;
    }),
  );
  if (scopeLifecycle.isClosed()) {
    markRetired();
    yield* notifyRetired;
    yield* closeScope;
    return {
      kind: "unavailable" as const,
      secrets,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: "Provider registry is shutting down.",
      }),
    };
  }
  const created = createResult.success;
  const lease = Effect.acquireRelease(
    Effect.sync(() => {
      if (onDrained || isRetired) return false;
      sessions++;
      return true;
    }),
    (acquired) =>
      Effect.suspend(() => {
        if (!acquired) return Effect.void;
        sessions--;
        if (sessions !== 0 || !onDrained || isRetired) return Effect.void;
        const onClosed = onDrained;
        markRetired();
        return notifyRetired.pipe(
          Effect.andThen(closeScope),
          Effect.ensuring(Effect.sync(onClosed)),
        );
      }),
  );
  const { instance, setPresentation } = withLivePresentation(
    {
      ...created,
      orchestrationAdapter: {
        ...created.orchestrationAdapter,
        retired: Deferred.await(retired),
        isRetired: Effect.sync(() => isRetired),
        superseded: Deferred.await(superseded),
        isSuperseded: Effect.sync(() => isSuperseded),
        openSession: Effect.fn("ProviderInstanceRegistry.openSession")(function* (
          input: Parameters<typeof created.orchestrationAdapter.openSession>[0],
        ) {
          if (!(yield* lease) || isRetired) {
            return yield* new ProviderAdapterOpenSessionError({
              driver: entry.driver,
              providerSessionId: input.providerSessionId,
              cause: "Provider configuration changed before session start.",
            });
          }
          return yield* created.orchestrationAdapter.openSession(input);
        }),
      },
    },
    entry,
    driver.metadata.snapshotOmitsDisplayName ? undefined : driver.metadata.displayName,
  );
  const setLiveEntry = (next: ProviderInstanceConfig) => {
    setPresentation(next);
    usageAccess = next.usageAccess === "allowed";
  };
  return {
    kind: "live" as const,
    live: {
      instance,
      scope: childScope,
      entry,
      secrets,
      setPresentation: setLiveEntry,
      beginDrain: (onClosed) => {
        if (isRetired || sessions === 0) return false;
        onDrained = onClosed;
        isSuperseded = true;
        return true;
      },
      markRetired,
      notifySuperseded,
      notifyRetired,
      closeScope,
    },
  };
});

const makeReconcile = <R>(input: {
  readonly state: RegistryState;
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly scopeLifecycle: RegistryScopeLifecycle;
}): ((
  configMap: ProviderInstanceConfigMap,
  rebuild?: ReadonlySet<ProviderInstanceId>,
  deferSecrets?: boolean,
  carried?: ReadonlyMap<ProviderInstanceId, InstanceSecrets>,
) => Effect.Effect<void, never, R | SecretResolver.SecretResolver>) => {
  const { state, driversById, blockedReason, scopeLifecycle } = input;
  const draining = new Set<LiveEntry>();
  const closeEntries = (entries: ReadonlyArray<LiveEntry>) =>
    Effect.forEach(entries, (live) => live.closeScope, { discard: true });
  return (configMap, rebuild = new Set(), deferSecrets = false, carried = new Map()) =>
    Effect.gen(function* () {
      const previousEntries = yield* Ref.get(state.entries);
      const previousUnavailable = yield* Ref.get(state.unavailable);
      const previousSecretsUnreadable = yield* Ref.get(state.secretsUnreadable);
      const nextRaw = Object.entries(configMap);
      const nextKeys = new Set<ProviderInstanceId>(
        nextRaw.map(([raw]) => ProviderInstanceId.make(raw)),
      );

      // New sessions see the replacement while open sessions finish on the old catalog.
      const removedIds: Array<ProviderInstanceId> = [];
      const replacedIds = new Set<ProviderInstanceId>();
      const catalogChanges = new Map<ProviderInstanceId, LiveEntry>();
      for (const [instanceId, live] of previousEntries) {
        if (!nextKeys.has(instanceId)) {
          removedIds.push(instanceId);
          continue;
        }
        const nextEntry = configMap[instanceId];
        if (
          rebuild.has(instanceId) ||
          (nextEntry !== undefined && !runtimeEqual(live.entry, nextEntry))
        ) {
          replacedIds.add(instanceId);
          if (nextEntry && !rebuild.has(instanceId) && catalogOnly(live.entry, nextEntry)) {
            catalogChanges.set(instanceId, live);
          }
        }
      }
      // Keep the published catalog available until its replacement is ready.
      const retiredIds = [...removedIds, ...replacedIds].filter((id) => !catalogChanges.has(id));
      yield* Effect.gen(function* () {
        // Retire current entries and invalidated draining leases together before notifying waiters.
        const retiredEntries = yield* Ref.modify(state.entries, (current) => {
          const removed: Array<LiveEntry> = [];
          let nextEntries = current;
          if (retiredIds.length > 0) {
            const remaining = new Map(current);
            for (const id of retiredIds) {
              const live = remaining.get(id);
              if (live !== undefined) {
                live.markRetired();
                removed.push(live);
                remaining.delete(id);
              }
            }
            nextEntries = remaining;
          }
          // A failed replacement has no current entry. Compare each lease against its own config.
          for (const live of draining) {
            const id = live.instance.instanceId;
            const next = configMap[id];
            if (next && !rebuild.has(id) && catalogOnly(live.entry, next)) continue;
            draining.delete(live);
            live.markRetired();
            removed.push(live);
          }
          return [removed, nextEntries] as const;
        });
        for (const live of retiredEntries) yield* live.notifyRetired;
        yield* closeEntries(retiredEntries);
      }).pipe(Effect.uninterruptible);

      const parkedSnapshot = (instanceId: ProviderInstanceId, entry: ProviderInstanceConfig) => {
        const parked = previousSecretsUnreadable.get(instanceId);
        return !rebuild.has(instanceId) && parked !== undefined && entryEqual(parked, entry)
          ? previousUnavailable.get(instanceId)
          : undefined;
      };

      // Read every secret the builds below need in one go, so a vault unlocks once.
      const references = yield* Effect.forEach(nextRaw, ([rawInstanceId, entry]) =>
        Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make(rawInstanceId);
          const kept = previousEntries.has(instanceId) && !replacedIds.has(instanceId);
          return kept ||
            carried.has(instanceId) ||
            parkedSnapshot(instanceId, entry) !== undefined ||
            !(yield* isEntryEnabled(driversById, entry))
            ? []
            : secretReferencesOf(driversById, entry);
        }),
      ).pipe(Effect.map((perEntry) => perEntry.flat()));
      if (references.length > 0 && !deferSecrets) {
        yield* (yield* SecretResolver.SecretResolver).read(references);
      }

      const builtEntries = new Map<ProviderInstanceId, LiveEntry>();
      const builtUnavailable = new Map<ProviderInstanceId, ServerProvider>();
      const builtSecretsUnreadable = new Map<ProviderInstanceId, ProviderInstanceConfig>();
      const failedSecrets = new Map<ProviderInstanceId, InstanceSecrets>();
      let orderChanged = false;
      let presentationChanged = false;
      const previousOrder = [...previousEntries.keys()];
      const nextOrder: Array<ProviderInstanceId> = [];

      for (const [rawInstanceId, entry] of nextRaw) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);
        nextOrder.push(instanceId);

        const existing = previousEntries.get(instanceId);
        if (existing !== undefined && !replacedIds.has(instanceId)) {
          if (entryEqual(existing.entry, entry)) {
            builtEntries.set(instanceId, existing);
          } else {
            existing.setPresentation(entry);
            builtEntries.set(instanceId, { ...existing, entry });
            presentationChanged = true;
            if (existing.entry.usageAccess !== entry.usageAccess) {
              const { snapshot } = existing.instance;
              // The user changed access, so read now instead of waiting out a provider's interval.
              yield* (snapshot.refreshUsage?.({ fresh: true }) ?? snapshot.refresh).pipe(
                Effect.ignore,
                Effect.forkIn(existing.scope),
              );
            }
          }
          continue;
        }
        const parked = parkedSnapshot(instanceId, entry);
        if (parked !== undefined) {
          builtUnavailable.set(instanceId, parked);
          builtSecretsUnreadable.set(instanceId, entry);
          continue;
        }

        const result = yield* buildEntry({
          driversById,
          blockedReason,
          scopeLifecycle,
          instanceId,
          rawInstanceId,
          entry,
          deferSecrets,
          carriedSecrets: carried.get(instanceId),
        });
        if (result.kind === "live") {
          builtEntries.set(instanceId, result.live);
        } else {
          builtUnavailable.set(
            instanceId,
            (entry.driver === "claudeAgent" && isClaudeByok(entry.config)) ||
              (entry.driver === "codex" && codexConnectionMode(entry.config) === "byok")
              ? { ...result.snapshot, customModelsOnly: true }
              : result.snapshot,
          );
          if (result.secretsUnreadable) builtSecretsUnreadable.set(instanceId, entry);
          if (result.secrets) failedSecrets.set(instanceId, result.secrets);
        }
      }

      if (previousOrder.length === nextOrder.length) {
        for (let i = 0; i < previousOrder.length; i++) {
          if (previousOrder[i] !== nextOrder[i]) {
            orderChanged = true;
            break;
          }
        }
      } else {
        orderChanged = true;
      }

      const entriesChanged =
        presentationChanged ||
        orderChanged ||
        removedIds.length > 0 ||
        replacedIds.size > 0 ||
        builtEntries.size !== previousEntries.size;
      const unavailableChanged =
        builtUnavailable.size !== previousUnavailable.size ||
        [...builtUnavailable].some(([id, snapshot]) => {
          const prev = previousUnavailable.get(id);
          return prev === undefined || !Equal.equals(prev, snapshot);
        }) ||
        [...previousUnavailable].some(([id]) => !builtUnavailable.has(id));

      yield* Effect.gen(function* () {
        // Commit entries, unavailable snapshots, and flags before notifying waiters or closing scopes.
        const { supersededEntries, retiredEntries } = yield* Ref.modify(state.entries, () => {
          const supersededList: Array<LiveEntry> = [];
          const retiredList: Array<LiveEntry> = [];
          if (scopeLifecycle.isClosed()) {
            const allClosing = new Set<LiveEntry>([
              ...previousEntries.values(),
              ...builtEntries.values(),
              ...catalogChanges.values(),
              ...draining,
            ]);
            draining.clear();
            for (const live of allClosing) {
              live.markRetired();
              retiredList.push(live);
            }
            return [
              { supersededEntries: supersededList, retiredEntries: retiredList },
              new Map<ProviderInstanceId, LiveEntry>(),
            ] as const;
          }
          const secretsRotated = (live: LiveEntry) => {
            const id = live.instance.instanceId;
            const secrets = builtEntries.get(id)?.secrets ?? failedSecrets.get(id);
            return secrets !== undefined && !Equal.equals(live.secrets, secrets);
          };
          for (const live of catalogChanges.values()) {
            // A secret can rotate behind the same reference even if driver creation fails.
            if (!secretsRotated(live) && live.beginDrain(() => draining.delete(live))) {
              draining.add(live);
              supersededList.push(live);
            } else {
              live.markRetired();
              retiredList.push(live);
            }
          }
          for (const live of draining) {
            if (!secretsRotated(live)) continue;
            draining.delete(live);
            live.markRetired();
            retiredList.push(live);
          }
          return [
            { supersededEntries: supersededList, retiredEntries: retiredList },
            builtEntries,
          ] as const;
        });
        yield* Ref.set(state.unavailable, builtUnavailable);
        yield* Ref.set(state.secretsUnreadable, builtSecretsUnreadable);
        for (const live of retiredEntries) yield* live.notifyRetired;
        for (const live of supersededEntries) yield* live.notifySuperseded;
        yield* closeEntries(retiredEntries);
        if (entriesChanged || unavailableChanged) {
          yield* PubSub.publish(state.changes, undefined);
        }
      }).pipe(Effect.uninterruptible);
    });
};

export const makeProviderInstanceRegistry = Effect.fn(
  "ProviderInstanceRegistry.makeProviderInstanceRegistry",
)(function* <R>(input: {
  readonly drivers: ReadonlyArray<AnyProviderDriver<R>>;
  readonly configMap: ProviderInstanceConfigMap;
  /** A reason to show instead of running a driver, such as an administrator's policy. */
  readonly blockedReason?: BlockedReason | undefined;
}): Effect.fn.Return<
  {
    readonly registry: ProviderInstanceRegistry["Service"];
    readonly mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape;
  },
  never,
  R | SecretResolver.SecretResolver | Scope.Scope
> {
  const driversById = new Map<ProviderDriverKind, AnyProviderDriver<R>>(
    input.drivers.map((driver) => [driver.driverKind, driver]),
  );

  // Capture the enclosing scope so per-instance child scopes can be
  // attached to it at `reconcile` time. Without this, `reconcile`
  // called later (e.g. from the hydration layer) would attach child
  // scopes to the *caller's* scope instead of the registry's.
  const parentScope = yield* Scope.Scope;

  const driverContext = yield* Effect.context<R | SecretResolver.SecretResolver>();

  const entries = yield* Ref.make<ReadonlyMap<ProviderInstanceId, LiveEntry>>(new Map());
  const unavailable = yield* Ref.make<ReadonlyMap<ProviderInstanceId, ServerProvider>>(new Map());
  const secretsUnreadable = yield* Ref.make<
    ReadonlyMap<ProviderInstanceId, ProviderInstanceConfig>
  >(new Map());
  const changes = yield* PubSub.unbounded<void>();
  yield* Effect.addFinalizer(() => PubSub.shutdown(changes));

  let parentClosed = false;
  const activeCloseScopes = new Set<Effect.Effect<void>>();
  const scopeLifecycle: RegistryScopeLifecycle = {
    isClosed: () => parentClosed,
    track: (closeScope) => {
      if (parentClosed) return false;
      activeCloseScopes.add(closeScope);
      return true;
    },
    untrack: (closeScope) => {
      activeCloseScopes.delete(closeScope);
    },
  };
  // Close every live or in-flight draining scope through the same single-flight latch on teardown.
  yield* Scope.addFinalizer(
    parentScope,
    Effect.suspend(() => {
      parentClosed = true;
      return Effect.forEach([...activeCloseScopes].reverse(), (close) => close, {
        discard: true,
      });
    }),
  );

  const state: RegistryState = { entries, unavailable, secretsUnreadable, changes };
  const reconcileWithR = makeReconcile({
    state,
    driversById,
    blockedReason: input.blockedReason ?? (() => undefined),
    scopeLifecycle,
  });
  const configMapRef = yield* Ref.make(input.configMap);
  const semaphore = yield* Semaphore.make(1);
  const reconcile: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reconcile"] =
    (configMap) =>
      semaphore.withPermits(1)(
        Ref.set(configMapRef, configMap).pipe(
          Effect.andThen(reconcileWithR(configMap)),
          Effect.provideContext(driverContext),
        ),
      );

  // Rebuilds an instance only when it was unavailable or its secrets changed, so a refresh does
  // not restart providers whose credentials are the same. Without `checked` the cached values are
  // dropped first; with it, only that reference takes the checked value and the rest carry over.
  const reloadWhere = Effect.fn("ProviderInstanceRegistry.reloadWhere")(
    function* (
      select: (rawInstanceId: string, entry: ProviderInstanceConfig) => boolean,
      checked?: CheckedSecret,
    ) {
      const configMap = yield* Ref.get(configMapRef);
      const targets = yield* Effect.filter(Object.entries(configMap), ([rawInstanceId, entry]) =>
        select(rawInstanceId, entry) && secretReferencesOf(driversById, entry).length > 0
          ? isEntryEnabled(driversById, entry)
          : Effect.succeed(false),
      );
      if (targets.length === 0) return [];
      if (checked === undefined) {
        const resolver = yield* SecretResolver.SecretResolver;
        const references = targets.flatMap(([, entry]) => secretReferencesOf(driversById, entry));
        yield* resolver.invalidate(references);
        yield* resolver.read(references);
      }
      const live = yield* Ref.get(entries);
      const rebuild = new Set<ProviderInstanceId>();
      const carried = new Map<ProviderInstanceId, InstanceSecrets>();
      for (const [rawInstanceId, entry] of targets) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);
        const current = live.get(instanceId);
        if (current === undefined) {
          rebuild.add(instanceId);
          if (checked !== undefined) {
            const { secrets, unreadable } = yield* readInstanceSecrets(
              driversById.get(entry.driver),
              entry,
              checked,
            );
            if (unreadable.length === 0) carried.set(instanceId, secrets);
          }
          continue;
        }
        if (checked !== undefined) {
          const secrets = carryCheckedSecret(
            driversById.get(entry.driver),
            current.entry,
            current.secrets,
            checked,
          );
          if (!Equal.equals(secrets, current.secrets)) {
            rebuild.add(current.instance.instanceId);
            carried.set(current.instance.instanceId, secrets);
          }
          continue;
        }
        const { secrets, unreadable } = yield* readInstanceSecrets(
          driversById.get(entry.driver),
          entry,
        );
        // A failed re-read keeps the working instance and the value it already holds.
        if (unreadable.length === 0 && !Equal.equals(secrets, current.secrets)) {
          rebuild.add(current.instance.instanceId);
        }
      }
      yield* reconcileWithR(configMap, rebuild, false, carried);
      return targets.map(([rawInstanceId]) => ProviderInstanceId.make(rawInstanceId));
    },
    (effect) => semaphore.withPermits(1)(effect),
    Effect.provideContext(driverContext),
  );
  const reloadSecrets: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reloadSecrets"] =
    (instanceId) =>
      reloadWhere(
        (rawInstanceId) => instanceId === undefined || rawInstanceId === instanceId,
        undefined,
      ).pipe(Effect.asVoid);
  const rebuild: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["rebuild"] = (
    instanceIds,
  ) =>
    semaphore.withPermits(1)(
      Ref.get(configMapRef).pipe(
        Effect.flatMap((configMap) => reconcileWithR(configMap, new Set(instanceIds))),
        Effect.provideContext(driverContext),
      ),
    );
  const applySecret: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["applySecret"] =
    (reference, value) =>
      reloadWhere(
        (_, entry) =>
          secretReferencesOf(driversById, entry).some((candidate) =>
            sameReference(candidate, reference),
          ),
        { reference, value },
      );
  // Reading secrets can wait on a vault unlock, so the server does not wait for it to start.
  yield* semaphore.withPermits(1)(
    Ref.set(configMapRef, input.configMap).pipe(
      Effect.andThen(reconcileWithR(input.configMap, new Set(), true)),
      Effect.provideContext(driverContext),
    ),
  );
  const startupReferences = yield* Effect.filter(Object.entries(input.configMap), ([, entry]) =>
    secretReferencesOf(driversById, entry).length > 0
      ? isEntryEnabled(driversById, entry)
      : Effect.succeed(false),
  ).pipe(
    Effect.map((targets) => targets.flatMap(([, entry]) => secretReferencesOf(driversById, entry))),
  );
  if (startupReferences.length > 0) {
    // The read waits outside the lock so other mutations are not held for a vault prompt; a
    // configuration saved meanwhile has already reconciled itself.
    yield* Effect.gen(function* () {
      yield* (yield* SecretResolver.SecretResolver).read(startupReferences);
      yield* semaphore.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* Ref.get(configMapRef);
          if (current === input.configMap) yield* reconcileWithR(current);
        }),
      );
    }).pipe(Effect.provideContext(driverContext), Effect.forkScoped);
  }

  const registry: ProviderInstanceRegistry["Service"] = {
    getInstance: (id) => Ref.get(entries).pipe(Effect.map((map) => map.get(id)?.instance)),
    listInstances: Ref.get(entries).pipe(
      Effect.map(
        (map) =>
          Array.from(map.values(), (live) => live.instance) as ReadonlyArray<ProviderInstance>,
      ),
    ),
    listUnavailable: Ref.get(unavailable).pipe(
      Effect.map((map) => Array.from(map.values()) as ReadonlyArray<ServerProvider>),
    ),
    get streamChanges() {
      return Stream.fromPubSub(changes);
    },
    get subscribeChanges() {
      return PubSub.subscribe(changes);
    },
  };

  const mutator: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape = {
    reconcile,
    reloadSecrets,
    rebuild,
    applySecret,
  };

  return { registry, mutator };
});

export const layerEmpty: Layer.Layer<ProviderInstanceRegistry> = Layer.effect(
  ProviderInstanceRegistry,
  Effect.map(PubSub.unbounded<void>(), (changes) =>
    ProviderInstanceRegistry.of({
      getInstance: Effect.fn("ProviderInstanceRegistry.getInstance")(() => Effect.undefined),
      listInstances: Effect.succeed([]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(changes),
      subscribeChanges: PubSub.subscribe(changes),
    }),
  ),
);

export const layer = <R>(input: {
  readonly drivers: ReadonlyArray<AnyProviderDriver<R>>;
  readonly configMap: ProviderInstanceConfigMap;
  readonly blockedReason?: BlockedReason | undefined;
}): Layer.Layer<
  ProviderInstanceRegistry | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  R | SecretResolver.SecretResolver
> =>
  Layer.effectContext(
    makeProviderInstanceRegistry(input).pipe(
      Effect.map(({ registry, mutator }) =>
        Context.make(ProviderInstanceRegistry, registry).pipe(
          Context.add(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, mutator),
        ),
      ),
    ),
  ) as Layer.Layer<
    ProviderInstanceRegistry | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
    never,
    R | SecretResolver.SecretResolver
  >;
