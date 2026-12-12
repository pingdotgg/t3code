import {
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceEnvironment,
  ProviderInstanceId,
  type ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { DEFAULT_SECRET_READ_HINT, type SecretReference } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import { providerInstanceConfigEnabledFlag } from "@t3tools/contracts/settings";
import {
  secretReferencesInSettings,
  type SettingsSecretSlot,
  withSettingsSecrets,
} from "@t3tools/contracts/settingsSecretValue";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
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
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import type {
  AnyProviderDriver,
  ProviderInstance,
  ProviderOptionalSecretIssue,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";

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

/** Accounts on one provider home share its plugins and MCP servers, so a change reaches them all. */
export function instancesSharingHome(
  instances: ReadonlyArray<ProviderInstance>,
  instanceId: ProviderInstanceId,
): ReadonlyArray<ProviderInstanceId> {
  const changed = instances.find((instance) => instance.instanceId === instanceId);
  if (changed === undefined) return [instanceId];
  const { driverKind, continuationKey } = changed.continuationIdentity;
  return instances
    .filter(
      (instance) =>
        instance.continuationIdentity.driverKind === driverKind &&
        instance.continuationIdentity.continuationKey === continuationKey,
    )
    .map((instance) => instance.instanceId);
}

interface InstanceSecrets {
  readonly environment: ResolvedProviderInstanceEnvironment;
  readonly config: ReadonlyArray<SettingsSecretSlot & { readonly value: string }>;
}

type OptionalSecretIssuesMap = Readonly<Record<string, ProviderOptionalSecretIssue>>;

interface CarriedInstanceSecrets {
  readonly secrets: InstanceSecrets;
  readonly optionalSecretIssues: OptionalSecretIssuesMap | undefined;
}

interface LiveEntry {
  readonly instance: ProviderInstance;
  readonly scope: Scope.Closeable;
  readonly entry: ProviderInstanceConfig;
  readonly secrets: InstanceSecrets;
  readonly optionalSecretIssues: OptionalSecretIssuesMap | undefined;
  readonly deferredOptionalSecrets: boolean;
  readonly setPresentation: (entry: ProviderInstanceConfig) => void;
  readonly setOptionalSecretIssues: (issues: OptionalSecretIssuesMap | undefined) => void;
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
  ...runtime
}: ProviderInstanceConfig) => runtime;

// Display name and accent colour are only labels; changing them must not stop the instance's sessions.
const runtimeEqual = (a: ProviderInstanceConfig, b: ProviderInstanceConfig): boolean =>
  Equal.equals(withoutPresentation(a), withoutPresentation(b));

// Drivers stamp the presentation they were created with into every snapshot, so a renamed
// instance kept live restamps what it reports. Optional secret issues also update live without
// tearing down running sessions when a deferred startup read fails.
const withLivePresentation = (
  instance: ProviderInstance,
  created: ProviderInstanceConfig,
  defaultSnapshotDisplayName: string | undefined,
  initialOptionalSecretIssues: OptionalSecretIssuesMap | undefined,
) => {
  let current = created;
  let currentOptionalSecretIssues = initialOptionalSecretIssues;
  const restamp = <S extends ServerProvider>(snapshot: S): S => {
    const next: { -readonly [K in keyof S]: S[K] } = { ...snapshot };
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
    get optionalSecretIssues() {
      return currentOptionalSecretIssues;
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
  const setOptionalSecretIssues = (issues: OptionalSecretIssuesMap | undefined) => {
    currentOptionalSecretIssues = issues;
  };
  return { instance: wrapped, setPresentation, setOptionalSecretIssues };
};

interface ClassifiedConfigSecretReference {
  readonly field: string;
  readonly key: string | undefined;
  readonly reference: SecretReference;
  readonly requirement: "required" | "optional";
}

const secretReferencesIn = (environment: ProviderInstanceEnvironment): Array<SecretReference> =>
  environment.flatMap((variable) => (typeof variable.value === "string" ? [] : [variable.value]));

const classifiedConfigSecretReferences = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  typedConfig: unknown,
): ReadonlyArray<ClassifiedConfigSecretReference> => {
  if (driver === undefined) return [];
  return secretReferencesInSettings(driver.configSchema, entry.config, typedConfig).filter(
    (slot): slot is ClassifiedConfigSecretReference => slot.requirement !== "unused",
  );
};

const activeSecretReferencesForDecoded = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  typedConfig: unknown,
): ReadonlyArray<SecretReference> => [
  ...secretReferencesIn(entry.environment ?? []),
  ...classifiedConfigSecretReferences(driver, entry, typedConfig).map(({ reference }) => reference),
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

const buildOptionalSecretIssues = Effect.fn("ProviderInstanceRegistry.buildOptionalSecretIssues")(
  function* (
    status: ProviderOptionalSecretIssue["status"],
    entries: ReadonlyArray<{ readonly field: string; readonly reference: SecretReference }>,
  ): Effect.fn.Return<OptionalSecretIssuesMap | undefined, never, SecretResolver.SecretResolver> {
    if (entries.length === 0) return undefined;
    const resolver = yield* SecretResolver.SecretResolver;
    const pairs = yield* Effect.forEach(entries, ({ field, reference }) =>
      Effect.gen(function* () {
        const { provider, ...hint } =
          status === "unreadable"
            ? yield* SecretResolver.failureDetails(resolver, reference)
            : { provider: yield* resolver.label(reference.provider) };
        return [field, { status, providerLabel: provider, ...hint }] as const;
      }),
    );
    return Object.fromEntries(pairs);
  },
);

// `checked` supplies its reference's value instead of the resolver, which a concurrent refresh
// may have re-read since the check.
const readInstanceSecrets = Effect.fn("ProviderInstanceRegistry.readInstanceSecrets")(function* <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  typedConfig: unknown,
  checked?: CheckedSecret,
) {
  const variables = entry.environment ?? [];
  const configFields = classifiedConfigSecretReferences(driver, entry, typedConfig);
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
  const materialized = materializeInstanceSecrets(variables, configFields, values);
  const optionalSecretIssues = yield* buildOptionalSecretIssues(
    "unreadable",
    materialized.optionalUnreadable,
  );
  return { ...materialized, optionalSecretIssues };
});

function materializeInstanceSecrets(
  variables: ProviderInstanceEnvironment,
  configFields: ReadonlyArray<ClassifiedConfigSecretReference>,
  values: ReadonlyArray<string | undefined>,
) {
  const requiredUnreadable: Array<{ field: string; reference: SecretReference }> = [];
  const optionalUnreadable: Array<{
    readonly field: string;
    readonly key: string | undefined;
    readonly reference: SecretReference;
  }> = [];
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
      requiredUnreadable.push({ field: variable.name, reference: variable.value });
      return [];
    }
    return [{ ...variable, value: secret, sensitive: true }];
  });
  const config = configFields.flatMap(({ field, key, reference, requirement }) => {
    const secret = next();
    if (secret !== undefined) return [{ field, key, value: secret }];
    if (requirement === "optional") {
      optionalUnreadable.push({ field, key, reference });
    } else {
      requiredUnreadable.push({ field, reference });
    }
    return [];
  });
  const secrets: InstanceSecrets = { environment, config };
  return { secrets, requiredUnreadable, optionalUnreadable };
}

// Replaces only the checked reference's value in the secrets a live instance already holds, so
// another reference whose read failed earlier is not read again and does not park the instance.
const carryCheckedSecret = <R>(
  driver: AnyProviderDriver<R> | undefined,
  entry: ProviderInstanceConfig,
  typedConfig: unknown,
  current: InstanceSecrets,
  currentOptionalSecretIssues: OptionalSecretIssuesMap | undefined,
  { reference: checked, value }: CheckedSecret,
): CarriedInstanceSecrets => {
  const matches = (reference: SecretReference) => sameReference(reference, checked);
  // A live instance resolved every variable in order, so slots line up with the entry's variables
  // by position; names may repeat.
  const variables = entry.environment ?? [];
  const replacedSlots = classifiedConfigSecretReferences(driver, entry, typedConfig).filter(
    ({ reference }) => matches(reference),
  );
  const existingConfig = current.config.map((slot) =>
    replacedSlots.some(({ field, key }) => field === slot.field && key === slot.key)
      ? { ...slot, value }
      : slot,
  );
  // A previously unreadable optional config secret was absent from `current.config`; insert it now.
  const addedConfig = replacedSlots
    .filter(
      ({ field, key }) => !current.config.some((slot) => slot.field === field && slot.key === key),
    )
    .map(({ field, key }) => ({ field, key, value }));
  const nextConfig = [...existingConfig, ...addedConfig];
  const allOptionalConfig = classifiedConfigSecretReferences(driver, entry, typedConfig).filter(
    (slot) => slot.requirement === "optional",
  );
  const nextOptionalIssues =
    currentOptionalSecretIssues === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(currentOptionalSecretIssues).filter(([field]) =>
            allOptionalConfig.some(
              (slot) =>
                slot.field === field &&
                !nextConfig.some(
                  (resolved) => resolved.field === slot.field && resolved.key === slot.key,
                ),
            ),
          ),
        );
  return {
    secrets: {
      environment: current.environment.map((variable, index) => {
        const source = variables[index]?.value;
        return source !== undefined && typeof source !== "string" && matches(source)
          ? { ...variable, value }
          : variable;
      }),
      config: nextConfig,
    },
    optionalSecretIssues:
      nextOptionalIssues && Object.keys(nextOptionalIssues).length > 0
        ? nextOptionalIssues
        : undefined,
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

// Decodes an entry once so disabled instances and unused config secrets never prompt a vault.
const decodeEnabledEntry = Effect.fn("ProviderInstanceRegistry.decodeEnabledEntry")(function* <R>(
  driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
  entry: ProviderInstanceConfig,
) {
  const driver = driversById.get(entry.driver);
  if (!driver) return undefined;
  const decoder = Schema.decodeUnknownEffect(driver.configSchema);
  const decoded = yield* decoder(entry.config ?? driver.defaultConfig()).pipe(Effect.option);
  if (Option.isNone(decoded) || !resolveEntryEnabled(entry, decoded.value)) return undefined;
  return { driver, typedConfig: decoded.value };
});

const activeSecretReferencesOf = Effect.fn("ProviderInstanceRegistry.activeSecretReferencesOf")(
  function* <R>(
    driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>,
    entry: ProviderInstanceConfig,
  ) {
    const decoded = yield* decodeEnabledEntry(driversById, entry);
    return decoded === undefined
      ? []
      : activeSecretReferencesForDecoded(decoded.driver, entry, decoded.typedConfig);
  },
);

const hasReadingOptionalSecretIssue = (issues: OptionalSecretIssuesMap | undefined): boolean =>
  issues !== undefined && Object.values(issues).some((issue) => issue.status === "reading");

const buildEntry = Effect.fn("ProviderInstanceRegistry.buildEntry")(function* <R>(input: {
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly parentScope: Scope.Scope;
  readonly instanceId: ProviderInstanceId;
  readonly rawInstanceId: string;
  readonly entry: ProviderInstanceConfig;
  readonly deferSecrets: boolean;
  readonly carriedSecrets?: CarriedInstanceSecrets | undefined;
}): Effect.fn.Return<
  | { readonly kind: "live"; readonly live: LiveEntry }
  | {
      readonly kind: "unavailable";
      readonly snapshot: ServerProvider;
      readonly secretsUnreadable?: true;
    },
  never,
  R | SecretResolver.SecretResolver
> {
  const {
    driversById,
    parentScope,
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
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Driver '${entry.driver}' is not registered in this build.`,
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
  const classifiedConfigRefs = classifiedConfigSecretReferences(driver, entry, typedConfig);
  const requiredConfigRefs = classifiedConfigRefs.filter((ref) => ref.requirement === "required");
  const optionalConfigRefs = classifiedConfigRefs.filter((ref) => ref.requirement === "optional");
  const hasRequiredSecrets =
    secretReferencesIn(entry.environment ?? []).length > 0 || requiredConfigRefs.length > 0;
  if (deferSecrets && enabled && hasRequiredSecrets) {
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
  const deferringOptionalOnly =
    deferSecrets && enabled && !hasRequiredSecrets && optionalConfigRefs.length > 0;
  const resolved = carriedSecrets
    ? {
        secrets: carriedSecrets.secrets,
        requiredUnreadable: [],
        optionalSecretIssues: carriedSecrets.optionalSecretIssues,
      }
    : deferringOptionalOnly
      ? {
          secrets: {
            environment: withoutSecretReferences(entry.environment ?? []),
            config: [],
          },
          requiredUnreadable: [],
          optionalSecretIssues: yield* buildOptionalSecretIssues("reading", optionalConfigRefs),
        }
      : enabled
        ? yield* readInstanceSecrets(driver, entry, typedConfig)
        : {
            secrets: {
              environment: withoutSecretReferences(entry.environment ?? []),
              config: [],
            },
            requiredUnreadable: [],
            optionalSecretIssues: undefined,
          };
  // Starting with a blank required credential would fail later with a less useful error, or fall
  // back to whatever the server inherited. Optional config secrets keep the instance live.
  if (resolved.requiredUnreadable.length > 0) {
    const resolver = yield* SecretResolver.SecretResolver;
    const fields = resolved.requiredUnreadable.map(({ field }) => field);
    const hints = new Set<string>();
    for (const { reference } of resolved.requiredUnreadable) {
      const hint = resolver.readFailureHint
        ? yield* resolver.readFailureHint(reference)
        : undefined;
      hints.add(hint ?? DEFAULT_SECRET_READ_HINT);
    }
    return {
      kind: "unavailable" as const,
      secretsUnreadable: true as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Could not read ${fields.join(", ")} from its secret provider. ${[...hints].join(" ")} Then refresh.`,
      }),
    };
  }
  const { secrets, optionalSecretIssues } = resolved;

  const childScope = yield* Scope.fork(parentScope);

  // Drivers receive only literals. Keep unresolved slots out of the held secrets so a refresh
  // can distinguish an unread key from a working value that it must preserve.
  const configSlots = secretReferencesInSettings(
    driver.configSchema,
    entry.config,
    typedConfig,
  ).map(({ field, key }) => ({
    field,
    key,
    value: secrets.config.find((slot) => slot.field === field && slot.key === key)?.value ?? "",
  }));
  const createResult = yield* driver
    .create({
      instanceId,
      displayName: entry.displayName,
      accentColor: entry.accentColor,
      environment: secrets.environment,
      enabled,
      config: configSlots.length ? withSettingsSecrets(typedConfig, configSlots) : typedConfig,
    })
    .pipe(Effect.provideService(Scope.Scope, childScope), Effect.result);
  if (createResult._tag === "Failure") {
    yield* Effect.logError("Failed to create provider instance", {
      instanceId: rawInstanceId,
      driver: entry.driver,
      detail: createResult.failure.detail,
    });
    yield* Scope.close(childScope, Exit.void).pipe(Effect.ignore);
    return {
      kind: "unavailable" as const,
      snapshot: yield* buildUnavailableProviderSnapshot({
        driverKind: entry.driver,
        instanceId,
        displayName: entry.displayName,
        accentColor: entry.accentColor,
        reason: `Driver '${entry.driver}' failed to create instance: ${createResult.failure.detail}`,
      }),
    };
  }

  // Attach default shellEnvironment and sharesAddedAccounts before wrapping with live getters so
  // property spread never flattens dynamic `displayName`, `accentColor`, or `optionalSecretIssues`.
  const sharesAddedAccounts = driver.metadata.privateAccountHomes === true;
  const createdInstance: ProviderInstance = {
    ...createResult.success,
    ...(createResult.success.shellEnvironment === undefined
      ? {
          shellEnvironment: (_cwd, inherited) =>
            mergeProviderInstanceEnvironment(secrets.environment, inherited),
        }
      : {}),
    ...(sharesAddedAccounts ? { sharesAddedAccounts } : {}),
  };
  const { instance, setPresentation, setOptionalSecretIssues } = withLivePresentation(
    createdInstance,
    entry,
    driver.metadata.snapshotOmitsDisplayName ? undefined : driver.metadata.displayName,
    optionalSecretIssues,
  );
  return {
    kind: "live" as const,
    live: {
      instance,
      scope: childScope,
      entry,
      secrets,
      optionalSecretIssues,
      deferredOptionalSecrets:
        deferringOptionalOnly || hasReadingOptionalSecretIssue(optionalSecretIssues),
      setPresentation,
      setOptionalSecretIssues,
    },
  };
});

const makeReconcile = <R>(input: {
  readonly state: RegistryState;
  readonly driversById: ReadonlyMap<ProviderDriverKind, AnyProviderDriver<R>>;
  readonly blockedReason: BlockedReason;
  readonly parentScope: Scope.Scope;
}): ((
  configMap: ProviderInstanceConfigMap,
  rebuild?: ReadonlySet<ProviderInstanceId>,
  deferSecrets?: boolean,
  carried?: ReadonlyMap<ProviderInstanceId, CarriedInstanceSecrets>,
  unattended?: boolean,
  inPlaceIssues?: ReadonlyMap<ProviderInstanceId, OptionalSecretIssuesMap | undefined>,
) => Effect.Effect<void, never, R | SecretResolver.SecretResolver>) => {
  const { state, driversById, blockedReason, parentScope } = input;
  return (
    configMap,
    rebuild = new Set(),
    deferSecrets = false,
    carried = new Map(),
    unattended = false,
    inPlaceIssues,
  ) =>
    Effect.gen(function* () {
      const previousEntries = yield* Ref.get(state.entries);
      const previousUnavailable = yield* Ref.get(state.unavailable);
      const previousSecretsUnreadable = yield* Ref.get(state.secretsUnreadable);
      const nextRaw = Object.entries(configMap);
      const nextKeys = new Set<ProviderInstanceId>(
        nextRaw.map(([raw]) => ProviderInstanceId.make(raw)),
      );

      // Resolve deferred optional secrets from startup in one batched vault read before deciding
      // which live instances rebuild.
      const resolvedCarried = new Map(carried);
      const settledOptionalIssues = new Map<
        ProviderInstanceId,
        OptionalSecretIssuesMap | undefined
      >(inPlaceIssues);
      const deferredRebuild = new Set<ProviderInstanceId>();
      if (!deferSecrets && !unattended) {
        const deferredCandidates: Array<{
          readonly instanceId: ProviderInstanceId;
          readonly live: LiveEntry;
          readonly nextEntry: ProviderInstanceConfig;
          readonly driver: AnyProviderDriver<R>;
          readonly typedConfig: unknown;
        }> = [];
        for (const [instanceId, live] of previousEntries) {
          const nextEntry = configMap[instanceId];
          if (
            !live.deferredOptionalSecrets ||
            nextEntry === undefined ||
            rebuild.has(instanceId) ||
            settledOptionalIssues.has(instanceId) ||
            !runtimeEqual(live.entry, nextEntry)
          ) {
            continue;
          }
          const decoded = yield* decodeEnabledEntry(driversById, nextEntry);
          if (decoded === undefined) continue;
          deferredCandidates.push({
            instanceId,
            live,
            nextEntry,
            driver: decoded.driver,
            typedConfig: decoded.typedConfig,
          });
        }
        const deferredBatchReferences = deferredCandidates.flatMap(
          ({ driver, nextEntry, typedConfig }) =>
            activeSecretReferencesForDecoded(driver, nextEntry, typedConfig),
        );
        if (deferredBatchReferences.length > 0) {
          yield* (yield* SecretResolver.SecretResolver).read(deferredBatchReferences);
        }
        for (const { instanceId, live, nextEntry, driver, typedConfig } of deferredCandidates) {
          const read = yield* readInstanceSecrets(driver, nextEntry, typedConfig);
          if (!Equal.equals(read.secrets, live.secrets)) {
            deferredRebuild.add(instanceId);
            resolvedCarried.set(instanceId, {
              secrets: read.secrets,
              optionalSecretIssues: read.optionalSecretIssues,
            });
          } else {
            settledOptionalIssues.set(instanceId, read.optionalSecretIssues);
          }
        }
      }

      // Close changed/removed scopes before replacements to preserve one live scope per id.
      const removedIds: Array<ProviderInstanceId> = [];
      const replacedIds = new Set<ProviderInstanceId>();
      for (const [instanceId, live] of previousEntries) {
        if (!nextKeys.has(instanceId)) {
          removedIds.push(instanceId);
          continue;
        }
        const nextEntry = configMap[instanceId];
        if (
          rebuild.has(instanceId) ||
          deferredRebuild.has(instanceId) ||
          (nextEntry !== undefined && !runtimeEqual(live.entry, nextEntry))
        ) {
          replacedIds.add(instanceId);
        }
      }
      const retiredIds = [...removedIds, ...replacedIds];
      if (retiredIds.length > 0) {
        const remaining = new Map(previousEntries);
        for (const id of retiredIds) remaining.delete(id);
        yield* Ref.set(state.entries, remaining);
      }
      for (const id of retiredIds) {
        const live = previousEntries.get(id);
        if (live) {
          yield* Scope.close(live.scope, Exit.void).pipe(Effect.ignore);
        }
      }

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
            resolvedCarried.has(instanceId) ||
            parkedSnapshot(instanceId, entry) !== undefined
            ? []
            : yield* activeSecretReferencesOf(driversById, entry);
        }),
      ).pipe(Effect.map((perEntry) => perEntry.flat()));
      if (references.length > 0 && !deferSecrets && !unattended) {
        yield* (yield* SecretResolver.SecretResolver).read(references);
      }

      const builtEntries = new Map<ProviderInstanceId, LiveEntry>();
      const builtUnavailable = new Map<ProviderInstanceId, ServerProvider>();
      const builtSecretsUnreadable = new Map<ProviderInstanceId, ProviderInstanceConfig>();
      let orderChanged = false;
      let presentationChanged = false;
      let optionalSecretsChanged = false;
      const previousOrder = [...previousEntries.keys()];
      const nextOrder: Array<ProviderInstanceId> = [];

      for (const [rawInstanceId, entry] of nextRaw) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);
        nextOrder.push(instanceId);

        const existing = previousEntries.get(instanceId);
        if (existing !== undefined && !replacedIds.has(instanceId)) {
          let updated = existing;
          if (settledOptionalIssues.has(instanceId)) {
            const nextIssues = settledOptionalIssues.get(instanceId);
            if (!Equal.equals(existing.optionalSecretIssues, nextIssues)) {
              existing.setOptionalSecretIssues(nextIssues);
              optionalSecretsChanged = true;
            }
            updated = {
              ...updated,
              optionalSecretIssues: nextIssues,
              deferredOptionalSecrets: hasReadingOptionalSecretIssue(nextIssues),
            };
          }
          if (entryEqual(existing.entry, entry)) {
            builtEntries.set(instanceId, updated);
          } else {
            existing.setPresentation(entry);
            builtEntries.set(instanceId, { ...updated, entry });
            presentationChanged = true;
          }
          continue;
        }
        const parked = parkedSnapshot(instanceId, entry);
        if (parked !== undefined) {
          builtUnavailable.set(instanceId, parked);
          builtSecretsUnreadable.set(instanceId, entry);
          continue;
        }

        if (unattended && !resolvedCarried.has(instanceId)) {
          const prior = previousUnavailable.get(instanceId);
          if (prior !== undefined) builtUnavailable.set(instanceId, prior);
          continue;
        }

        const result = yield* buildEntry({
          driversById,
          blockedReason,
          parentScope,
          instanceId,
          rawInstanceId,
          entry,
          deferSecrets,
          carriedSecrets: resolvedCarried.get(instanceId),
        });
        // Clients say which removals reach the other machines that follow shared settings.
        const sharesAddedAccounts =
          driversById.get(entry.driver)?.metadata.privateAccountHomes === true;
        if (result.kind === "live") {
          builtEntries.set(instanceId, result.live);
        } else {
          builtUnavailable.set(
            instanceId,
            sharesAddedAccounts ? { ...result.snapshot, sharesAddedAccounts } : result.snapshot,
          );
          if (result.secretsUnreadable) builtSecretsUnreadable.set(instanceId, entry);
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
        optionalSecretsChanged ||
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

      yield* Ref.set(state.entries, builtEntries);
      yield* Ref.set(state.unavailable, builtUnavailable);
      yield* Ref.set(state.secretsUnreadable, builtSecretsUnreadable);

      if (entriesChanged || unavailableChanged) {
        yield* PubSub.publish(state.changes, undefined);
      }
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

  const state: RegistryState = { entries, unavailable, secretsUnreadable, changes };
  const reconcileWithR = makeReconcile({
    state,
    driversById,
    blockedReason: input.blockedReason ?? (() => undefined),
    parentScope,
  });
  const configMapRef = yield* Ref.make(input.configMap);
  const semaphore = yield* Semaphore.make(1);
  // A reconcile retires instances before it builds their replacements, so a caller that goes away
  // must not cut it, such as a secret reload whose request closed.
  const inRegistryScope = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(Effect.forkIn(parentScope), Effect.flatMap(Fiber.join));
  const reconcile: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["reconcile"] =
    (configMap) =>
      inRegistryScope(
        semaphore.withPermits(1)(
          Ref.set(configMapRef, configMap).pipe(
            Effect.andThen(reconcileWithR(configMap)),
            Effect.provideContext(driverContext),
          ),
        ),
      );

  // Rebuilds an instance only when it was unavailable or its secrets changed, so a refresh does
  // not restart providers whose credentials are the same. Without `checked` the cached values are
  // dropped first; with it, only that reference takes the checked value and the rest carry over.
  const reloadWhere = Effect.fn("ProviderInstanceRegistry.reloadWhere")(
    function* (
      select: (
        rawInstanceId: string,
        entry: ProviderInstanceConfig,
        references: ReadonlyArray<SecretReference>,
      ) => boolean,
      checked?: CheckedSecret,
    ) {
      const configMap = yield* Ref.get(configMapRef);
      const decodedTargets = yield* Effect.forEach(
        Object.entries(configMap),
        ([rawInstanceId, entry]) =>
          Effect.gen(function* () {
            const decoded = yield* decodeEnabledEntry(driversById, entry);
            if (decoded === undefined) return undefined;
            const references = activeSecretReferencesForDecoded(
              decoded.driver,
              entry,
              decoded.typedConfig,
            );
            if (references.length === 0 || !select(rawInstanceId, entry, references)) {
              return undefined;
            }
            return {
              rawInstanceId,
              entry,
              driver: decoded.driver,
              typedConfig: decoded.typedConfig,
              references,
            };
          }),
      );
      const targets = decodedTargets.filter(
        (target): target is NonNullable<typeof target> => target !== undefined,
      );
      if (targets.length === 0) return [];
      if (checked === undefined) {
        const resolver = yield* SecretResolver.SecretResolver;
        const references = targets.flatMap((target) => target.references);
        yield* resolver.invalidate(references);
        yield* resolver.read(references);
      }
      const live = yield* Ref.get(entries);
      const rebuild = new Set<ProviderInstanceId>();
      const carried = new Map<ProviderInstanceId, CarriedInstanceSecrets>();
      const inPlaceIssues = new Map<ProviderInstanceId, OptionalSecretIssuesMap | undefined>();
      for (const { rawInstanceId, entry, driver, typedConfig } of targets) {
        const instanceId = ProviderInstanceId.make(rawInstanceId);
        const current = live.get(instanceId);
        if (current === undefined) {
          rebuild.add(instanceId);
          if (checked !== undefined) {
            const { secrets, requiredUnreadable, optionalSecretIssues } =
              yield* readInstanceSecrets(driver, entry, typedConfig, checked);
            if (requiredUnreadable.length === 0) {
              carried.set(instanceId, { secrets, optionalSecretIssues });
            }
          }
          continue;
        }
        if (checked !== undefined) {
          const next = carryCheckedSecret(
            driver,
            current.entry,
            typedConfig,
            current.secrets,
            current.optionalSecretIssues,
            checked,
          );
          if (!Equal.equals(next.secrets, current.secrets)) {
            rebuild.add(current.instance.instanceId);
            carried.set(current.instance.instanceId, next);
          } else if (!Equal.equals(next.optionalSecretIssues, current.optionalSecretIssues)) {
            inPlaceIssues.set(current.instance.instanceId, next.optionalSecretIssues);
          }
          continue;
        }
        const { secrets, requiredUnreadable, optionalUnreadable, optionalSecretIssues } =
          yield* readInstanceSecrets(driver, entry, typedConfig);
        const heldOptionalLost = optionalUnreadable.some(({ field, key }) =>
          current.secrets.config.some((slot) => slot.field === field && slot.key === key),
        );
        // A failed re-read keeps the working instance and any resolved value it already holds.
        if (requiredUnreadable.length === 0 && !heldOptionalLost) {
          if (!Equal.equals(secrets, current.secrets)) {
            rebuild.add(current.instance.instanceId);
            carried.set(current.instance.instanceId, { secrets, optionalSecretIssues });
          } else if (
            !Equal.equals(optionalSecretIssues, current.optionalSecretIssues) ||
            current.deferredOptionalSecrets
          ) {
            inPlaceIssues.set(current.instance.instanceId, optionalSecretIssues);
          }
        }
      }
      yield* reconcileWithR(configMap, rebuild, false, carried, false, inPlaceIssues);
      return targets.map(({ rawInstanceId }) => ProviderInstanceId.make(rawInstanceId));
    },
    (effect) => semaphore.withPermits(1)(effect),
    Effect.provideContext(driverContext),
    inRegistryScope,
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
        (_rawInstanceId, _entry, references) =>
          references.some((candidate) => sameReference(candidate, reference)),
        { reference, value },
      );

  const refreshUnattendedSecrets: ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutatorShape["refreshUnattendedSecrets"] =
    Effect.fn("ProviderInstanceRegistry.refreshUnattendedSecrets")(function* (reserve) {
      const configured = yield* Ref.get(configMapRef);
      yield* Effect.forEach(
        Object.keys(configured),
        (rawId) =>
          Effect.gen(function* () {
            const instanceId = ProviderInstanceId.make(rawId);
            const entry = configured[instanceId];
            if (entry === undefined || input.blockedReason?.(entry.driver) !== undefined) return;
            const decoded = yield* decodeEnabledEntry(driversById, entry);
            if (decoded === undefined) return;
            const configFields = classifiedConfigSecretReferences(
              decoded.driver,
              entry,
              decoded.typedConfig,
            );
            const references = [
              ...secretReferencesIn(entry.environment ?? []),
              ...configFields.map(({ reference }) => reference),
            ];
            if (references.length === 0) return;
            const before = (yield* Ref.get(entries)).get(instanceId);
            const resolver = yield* SecretResolver.SecretResolver;
            const values = yield* resolver.refreshUnattended(references);
            if (Option.isNone(values)) return;
            const { secrets, requiredUnreadable, optionalUnreadable } = materializeInstanceSecrets(
              entry.environment ?? [],
              configFields,
              values.value,
            );
            if (requiredUnreadable.length > 0) return;
            const optionalSecretIssues = yield* buildOptionalSecretIssues(
              "unreadable",
              optionalUnreadable,
            );
            yield* semaphore.withPermits(1)(
              Effect.scoped(
                Effect.gen(function* () {
                  // A settings edit may have replaced the instance while the vault was being read.
                  if ((yield* Ref.get(configMapRef)) !== configured) return;
                  const currentMap = yield* Ref.get(entries);
                  const current = currentMap.get(instanceId);
                  if (current !== before) return;
                  if (
                    current !== undefined &&
                    optionalUnreadable.some(({ field, key }) =>
                      current.secrets.config.some(
                        (slot) => slot.field === field && slot.key === key,
                      ),
                    )
                  ) {
                    return;
                  }
                  if (current !== undefined && Equal.equals(current.secrets, secrets)) {
                    if (
                      !Equal.equals(current.optionalSecretIssues, optionalSecretIssues) ||
                      current.deferredOptionalSecrets
                    ) {
                      const changed = !Equal.equals(
                        current.optionalSecretIssues,
                        optionalSecretIssues,
                      );
                      current.setOptionalSecretIssues(optionalSecretIssues);
                      const nextLive = new Map(currentMap);
                      nextLive.set(instanceId, {
                        ...current,
                        optionalSecretIssues,
                        deferredOptionalSecrets:
                          hasReadingOptionalSecretIssue(optionalSecretIssues),
                      });
                      yield* Ref.set(entries, nextLive);
                      if (changed) yield* PubSub.publish(changes, undefined);
                    }
                    return;
                  }
                  if (!(yield* reserve(instanceId))) return;
                  yield* reconcileWithR(
                    configured,
                    new Set([instanceId]),
                    false,
                    new Map([[instanceId, { secrets, optionalSecretIssues }]]),
                    true,
                  );
                }).pipe(Effect.uninterruptible),
              ),
            );
          }).pipe(Effect.provideContext(driverContext)),
        { discard: true },
      );
    });

  // Reading secrets can wait on a vault unlock, so the server does not wait for it to start.
  yield* semaphore.withPermits(1)(
    Ref.set(configMapRef, input.configMap).pipe(
      Effect.andThen(reconcileWithR(input.configMap, new Set(), true)),
      Effect.provideContext(driverContext),
    ),
  );
  const startupReferences = yield* Effect.forEach(Object.entries(input.configMap), ([, entry]) =>
    activeSecretReferencesOf(driversById, entry),
  ).pipe(Effect.map((perEntry) => perEntry.flat()));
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
    refreshUnattendedSecrets,
  };

  return { registry, mutator };
});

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
