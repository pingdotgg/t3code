import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  hostOverrideEntryKey,
  type IdleCompactionMode,
  isManagedSettingPath,
  isModelSelectionSyncedSettingKey,
  isProviderAvailable,
  isProviderCheckoutInvestigationCapable,
  isProviderTextGenerationCapable,
  isSyncedServerSettingKey,
  type ManagedPolicySummary,
  McpServerConfig,
  McpServerName,
  type ModelSelection,
  type ModelSelectionSyncedSettingKey,
  parseSyncedItemEntryKey,
  ProjectScript,
  ProviderInstanceConfig,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncEntry,
  type SettingsSyncStamp,
  SYNCED_SERVER_SETTING_KEYS,
  type SyncedItemCollection,
  syncedItemEntryKey,
  type SyncedServerSettingKey,
  textGeneratorForSelection,
  UsageLimitSourceConfig,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { readCustomModelEntries } from "./model.ts";

export interface SettingsSyncApplyOptions {
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly isModelAvailable?: (
    key: ModelSelectionSyncedSettingKey,
    selection: ModelSelection | null,
  ) => boolean;
  readonly isItemAllowed?: (
    collection: SyncedItemCollection,
    itemId: string,
    value: unknown,
  ) => boolean;
  readonly sanitizeItem?: (
    collection: SyncedItemCollection,
    itemId: string,
    value: unknown,
  ) => unknown;
  readonly mergeLocalItemSecrets?: (
    collection: SyncedItemCollection,
    itemId: string,
    existing: unknown,
    incoming: unknown,
  ) => unknown;
}

export interface SyncedKeyState {
  readonly localOverride: boolean;
  readonly hasFleetValue: boolean;
  readonly fleetValue: unknown;
  readonly unapplied: boolean;
}

export interface SyncedItemState {
  readonly shared: boolean;
  readonly localOverride: boolean;
  readonly hasFleetValue: boolean;
}

const HOST_PREFIX = "host:";

type ParsedEntryKey =
  | { readonly kind: "default"; readonly key: SyncedServerSettingKey }
  | {
      readonly kind: "item";
      readonly collection: SyncedItemCollection;
      readonly itemId: string;
      readonly itemKey: string;
    }
  | { readonly kind: "hostOverride"; readonly envId: EnvironmentId; readonly key: string }
  | {
      readonly kind: "hostItemOverride";
      readonly envId: EnvironmentId;
      readonly collection: SyncedItemCollection;
      readonly itemId: string;
      readonly itemKey: string;
    }
  | { readonly kind: "unknown"; readonly key: string };

const isKnownLocalKey = (key: string) =>
  Object.hasOwn(DEFAULT_SERVER_SETTINGS, key) && !isSyncedServerSettingKey(key);

function parseEntryKey(rawKey: string): ParsedEntryKey | null {
  if (rawKey.startsWith(HOST_PREFIX)) {
    const sep = rawKey.indexOf(":", HOST_PREFIX.length);
    if (sep <= HOST_PREFIX.length || sep >= rawKey.length - 1) return null;
    const settingKey = rawKey.slice(sep + 1);
    if (isKnownLocalKey(settingKey)) return null;
    try {
      const envId = decodeURIComponent(rawKey.slice(HOST_PREFIX.length, sep));
      if (envId.length === 0) return null;
      const item = parseSyncedItemEntryKey(settingKey);
      if (item !== null) {
        return {
          kind: "hostItemOverride",
          envId: envId as EnvironmentId,
          collection: item.collection,
          itemId: item.itemId,
          itemKey: settingKey,
        };
      }
      return { kind: "hostOverride", envId: envId as EnvironmentId, key: settingKey };
    } catch {
      return null;
    }
  }
  const item = parseSyncedItemEntryKey(rawKey);
  if (item !== null) {
    return { kind: "item", collection: item.collection, itemId: item.itemId, itemKey: rawKey };
  }
  if (isKnownLocalKey(rawKey)) return null;
  return isSyncedServerSettingKey(rawKey)
    ? { kind: "default", key: rawKey }
    : { kind: "unknown", key: rawKey };
}

const fieldDecoders = new Map<SyncedServerSettingKey, (input: unknown) => Option.Option<unknown>>();
let cachedItemDecoders:
  | Readonly<Record<SyncedItemCollection, (input: unknown) => Option.Option<unknown>>>
  | undefined;
let cachedDecodeMcpServerName: ((input: unknown) => Option.Option<McpServerName>) | undefined;
function decodeSyncedItemValue(
  collection: SyncedItemCollection,
  itemId: string,
  raw: unknown,
): Option.Option<unknown> {
  if (collection === "mcpServers") {
    const checkName = (cachedDecodeMcpServerName ??= Schema.decodeUnknownOption(McpServerName));
    if (Option.isNone(checkName(itemId))) return Option.none();
  }
  const decoders = (cachedItemDecoders ??= {
    mcpServers: Schema.decodeUnknownOption(Schema.toCodecJson(McpServerConfig)),
    providerInstances: Schema.decodeUnknownOption(Schema.toCodecJson(ProviderInstanceConfig)),
    usageLimitSources: Schema.decodeUnknownOption(Schema.toCodecJson(UsageLimitSourceConfig)),
    defaultProjectScripts: Schema.decodeUnknownOption(Schema.toCodecJson(ProjectScript)),
  });
  const decoded = decoders[collection](raw);
  if (Option.isNone(decoded)) return Option.none();
  if (collection === "defaultProjectScripts" && (decoded.value as ProjectScript).id !== itemId) {
    return Option.none();
  }
  return decoded;
}

/** Strips inline/stored secrets from a synced item while preserving portable `SecretReference`s. */
function defaultSanitizeItem(collection: SyncedItemCollection, value: unknown): unknown {
  if (collection === "mcpServers") {
    const config = value as McpServerConfig;
    const stripVars = (
      vars: ReadonlyArray<{
        readonly name: string;
        readonly value: string;
        readonly sensitive: boolean;
      }>,
    ) =>
      vars.map(({ name, value: v, sensitive }) =>
        sensitive ? { name, value: "", sensitive: true } : { name, value: v, sensitive: false },
      );
    if (config.transport.type === "stdio") {
      return {
        enabled: config.enabled,
        transport: { ...config.transport, env: stripVars(config.transport.env) },
      };
    }
    const oauth = config.transport.oauth
      ? {
          ...config.transport.oauth,
          ...(config.transport.oauth.clientSecret !== undefined
            ? {
                clientSecret: {
                  value: config.transport.oauth.clientSecret.sensitive
                    ? ""
                    : config.transport.oauth.clientSecret.value,
                  sensitive: config.transport.oauth.clientSecret.sensitive,
                },
              }
            : {}),
        }
      : undefined;
    return {
      enabled: config.enabled,
      transport: {
        type: "http" as const,
        url: config.transport.url,
        headers: stripVars(config.transport.headers),
        ...(oauth !== undefined ? { oauth } : {}),
      },
    };
  }
  if (collection === "providerInstances") {
    const config = value as ProviderInstanceConfig;
    if (config.environment === undefined) return config;
    return {
      ...config,
      environment: config.environment.map((variable) => {
        const { valueRedacted: _redacted, ...rest } = variable;
        return variable.sensitive && typeof variable.value === "string"
          ? { ...rest, value: "" }
          : rest;
      }),
    };
  }
  if (collection === "usageLimitSources") {
    const config = value as UsageLimitSourceConfig;
    return typeof config.managementKey === "string" ? { ...config, managementKey: "" } : config;
  }
  return value;
}

function autoPinStamp(
  priorHost: SettingsSyncEntry | undefined,
  envId: EnvironmentId,
): SettingsSyncStamp {
  return priorHost === undefined
    ? { ms: 0, counter: 0, envId }
    : { ms: priorHost.stamp.ms, counter: priorHost.stamp.counter + 1, envId };
}

/** Disables auto-executed local shell triggers when a peer receives a command item not enabled locally. */
function disableIncomingCommandTriggers(
  collection: SyncedItemCollection,
  incoming: unknown,
  localItem: unknown,
): { readonly disabled: true; readonly value: unknown } | { readonly disabled: false } {
  if (collection === "mcpServers") {
    const config = incoming as McpServerConfig;
    const localConfig = localItem as McpServerConfig | undefined;
    const locallyEnabled = localConfig?.transport.type === "stdio" && localConfig.enabled === true;
    if (config.transport.type === "stdio" && config.enabled && !locallyEnabled) {
      return { disabled: true, value: { ...config, enabled: false } };
    }
    return { disabled: false };
  }
  if (collection === "defaultProjectScripts") {
    const script = incoming as ProjectScript;
    const localScript = localItem as ProjectScript | undefined;
    const blockWorktreeCreate =
      script.runOnWorktreeCreate && localScript?.runOnWorktreeCreate !== true;
    const blockSettle = script.runOnSettle === true && localScript?.runOnSettle !== true;
    if (blockWorktreeCreate || blockSettle) {
      return {
        disabled: true,
        value: {
          ...script,
          runOnWorktreeCreate: script.runOnWorktreeCreate && !blockWorktreeCreate,
          ...(script.runOnSettle !== undefined
            ? { runOnSettle: script.runOnSettle && !blockSettle }
            : {}),
        },
      };
    }
    return { disabled: false };
  }
  return { disabled: false };
}

function sanitizeSyncedItem(
  collection: SyncedItemCollection,
  itemId: string,
  value: unknown,
  options?: SettingsSyncApplyOptions,
): unknown {
  const base = defaultSanitizeItem(collection, value);
  return options?.sanitizeItem ? options.sanitizeItem(collection, itemId, base) : base;
}

function readSyncedItem(
  settings: ServerSettings,
  collection: SyncedItemCollection,
  itemId: string,
): unknown {
  if (collection === "defaultProjectScripts") {
    return settings.defaultProjectScripts.find((script) => script.id === itemId);
  }
  const map = settings[collection] as Readonly<Record<string, unknown>>;
  return Object.hasOwn(map, itemId) ? map[itemId] : undefined;
}

function writeSyncedItem(
  settings: ServerSettings,
  collection: SyncedItemCollection,
  itemId: string,
  value: unknown,
): ServerSettings {
  if (collection === "defaultProjectScripts") {
    const scripts = settings.defaultProjectScripts;
    const index = scripts.findIndex((script) => script.id === itemId);
    if (value === undefined) {
      return index < 0
        ? settings
        : { ...settings, defaultProjectScripts: scripts.filter((_, i) => i !== index) };
    }
    const nextScript = value as ProjectScript;
    const nextScripts =
      index < 0
        ? [...scripts, nextScript]
        : scripts.map((script, i) => (i === index ? nextScript : script));
    return { ...settings, defaultProjectScripts: nextScripts };
  }
  const map = { ...(settings[collection] as Record<string, unknown>) };
  if (value === undefined) {
    if (!Object.hasOwn(map, itemId)) return settings;
    delete map[itemId];
  } else {
    map[itemId] = value;
  }
  return { ...settings, [collection]: map };
}

const activeHostItemOverride = (
  entries: SettingsSyncEntries,
  selfEnvId: EnvironmentId,
  itemKey: string,
): SettingsSyncEntry | undefined => {
  const entry = getEntry(entries, hostOverrideEntryKey(selfEnvId, itemKey));
  return entry !== undefined && entry.cleared !== true ? entry : undefined;
};

function decodeSyncedValue(key: SyncedServerSettingKey, raw: unknown): Option.Option<unknown> {
  if (raw === undefined) return Option.none();
  let decode = fieldDecoders.get(key);
  if (decode === undefined) {
    decode = Schema.decodeUnknownOption(
      Schema.toCodecJson(ServerSettings.fields[key] as Schema.Codec<unknown, unknown>),
    );
    fieldDecoders.set(key, decode);
  }
  return decode(raw);
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, i) => jsonEqual(item, right[i]))
    );
  }
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const aKeys = Object.keys(a).filter((k) => a[k] !== undefined);
  const bKeys = Object.keys(b).filter((k) => b[k] !== undefined);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
  );
}

const getEntry = (entries: SettingsSyncEntries, key: string): SettingsSyncEntry | undefined =>
  Object.hasOwn(entries, key) ? entries[key] : undefined;

const defaultValueFor = (key: SyncedServerSettingKey): unknown =>
  key === "idleCompaction"
    ? globalIdleCompaction(DEFAULT_SERVER_SETTINGS)
    : DEFAULT_SERVER_SETTINGS[key];

const readValue = (settings: ServerSettings, key: SyncedServerSettingKey): unknown =>
  key === "idleCompaction" ? globalIdleCompaction(settings) : settings[key];

const applyValue = (
  settings: ServerSettings,
  key: SyncedServerSettingKey,
  value: unknown,
): ServerSettings =>
  key === "idleCompaction"
    ? withIdleCompaction(settings, value as IdleCompactionMode)
    : { ...settings, [key]: value };

const normalizeEntry = (entry: SettingsSyncEntry): SettingsSyncEntry =>
  entry.cleared === true
    ? { value: null, cleared: true, stamp: entry.stamp }
    : { value: entry.value, stamp: entry.stamp };

const activeHostOverride = (
  entries: SettingsSyncEntries,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
): SettingsSyncEntry | undefined => {
  const entry = getEntry(entries, hostOverrideEntryKey(selfEnvId, key));
  return entry !== undefined && entry.cleared !== true ? entry : undefined;
};

const desiredEntryFor = (
  entries: SettingsSyncEntries,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
): SettingsSyncEntry | undefined => {
  const host = activeHostOverride(entries, selfEnvId, key);
  if (host !== undefined) return host;
  const fallback = getEntry(entries, key);
  return fallback !== undefined && fallback.cleared !== true ? fallback : undefined;
};

function withDeferredKeys(
  settings: ServerSettings,
  deferred: ReadonlySet<SyncedServerSettingKey>,
): ServerSettings {
  const next = [...deferred].sort();
  return next.length === settings.deferredSyncedKeys.length &&
    next.every((key, i) => settings.deferredSyncedKeys[i] === key)
    ? settings
    : { ...settings, deferredSyncedKeys: next };
}

/** Strict total order on HLC stamps: wall ms, then logical counter, then environment id. */
export function compareSettingsSyncStamps(a: SettingsSyncStamp, b: SettingsSyncStamp): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.counter !== b.counter) return a.counter - b.counter;
  return a.envId === b.envId ? 0 : a.envId < b.envId ? -1 : 1;
}

function createStampGenerator(
  entries: SettingsSyncEntries,
  nowMs: number,
  envId: EnvironmentId,
): () => SettingsSyncStamp {
  let maxMs = 0;
  let maxCounter = 0;
  for (const { stamp } of Object.values(entries)) {
    if (stamp.ms === 0) continue;
    if (stamp.ms > maxMs) {
      maxMs = stamp.ms;
      maxCounter = stamp.counter;
    } else if (stamp.ms === maxMs && stamp.counter > maxCounter) {
      maxCounter = stamp.counter;
    }
  }
  const physical = Math.max(1, Math.floor(nowMs));
  return () => {
    if (physical > maxMs) {
      maxMs = physical;
      maxCounter = 0;
    } else {
      maxCounter += 1;
    }
    return { ms: maxMs, counter: maxCounter, envId };
  };
}

/** Compares two replicated maps by HLC stamp (ignoring local/malformed keys). */
export function sameSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): boolean {
  if (left === right) return true;
  let leftCount = 0;
  for (const [key, a] of Object.entries(left)) {
    if (parseEntryKey(key) === null) continue;
    leftCount += 1;
    const b = getEntry(right, key);
    if (
      b === undefined ||
      compareSettingsSyncStamps(a.stamp, b.stamp) !== 0 ||
      Boolean(a.cleared) !== Boolean(b.cleared)
    ) {
      return false;
    }
  }
  return leftCount === Object.keys(right).filter((key) => parseEntryKey(key) !== null).length;
}

/** Pure LWW-Element-Map merge; commutative, associative, idempotent, with opaque future-key passthrough. */
export function mergeSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): SettingsSyncEntries {
  const merged: Record<string, SettingsSyncEntry> = {};
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (parseEntryKey(key) === null) continue;
    const a = getEntry(left, key);
    const b = getEntry(right, key);
    if (a === undefined && b === undefined) continue;
    merged[key] = normalizeEntry(
      a === undefined
        ? b!
        : b === undefined || compareSettingsSyncStamps(b.stamp, a.stamp) <= 0
          ? a
          : b,
    );
  }
  return merged;
}

/** Synced keys directly or indirectly modified by `patch`. */
export function touchedSyncedKeysForPatch(
  patch: ServerSettingsPatch,
): ReadonlyArray<SyncedServerSettingKey> {
  const touched = new Set<SyncedServerSettingKey>();
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined && isSyncedServerSettingKey(key)) touched.add(key);
  }
  if (patch.compactIdleThreads !== undefined) touched.add("idleCompaction");
  if (patch.setModelsHidden !== undefined || patch.setProviderModelOrder !== undefined) {
    touched.add("providerModelPreferences");
  }
  return [...touched];
}

/** O(1) per-item sync view for shared infra rows (`mcpServers`, `providerInstances`, etc.). */
export function getSyncedItemState(
  settings: ServerSettings,
  selfEnvId: EnvironmentId,
  collection: SyncedItemCollection,
  itemId: string,
): SyncedItemState {
  const itemKey = syncedItemEntryKey(collection, itemId);
  const fleetEntry = getEntry(settings.syncedSettings, itemKey);
  const hasFleetValue = fleetEntry !== undefined && fleetEntry.cleared !== true;
  const localOverride =
    hasFleetValue &&
    activeHostItemOverride(settings.syncedSettings, selfEnvId, itemKey) !== undefined;
  return { shared: hasFleetValue, localOverride, hasFleetValue };
}

/** O(1) per-key sync view for React rows and inheritance popovers. */
export function getSyncedKeyState(
  settings: ServerSettings,
  selfEnvId: EnvironmentId,
  key: SyncedServerSettingKey,
  managedPolicy?: ManagedPolicySummary,
): SyncedKeyState {
  const defaultEntry = getEntry(settings.syncedSettings, key);
  const hasFleetValue = defaultEntry !== undefined && defaultEntry.cleared !== true;
  const locked = managedPolicy !== undefined && isManagedSettingPath(managedPolicy, key);
  return {
    localOverride: activeHostOverride(settings.syncedSettings, selfEnvId, key) !== undefined,
    hasFleetValue,
    fleetValue: hasFleetValue ? defaultEntry.value : undefined,
    unapplied: !locked && settings.deferredSyncedKeys.includes(key),
  };
}

/**
 * Reconciles `settings.json` read from disk against `settings.syncedSettings`.
 * First boot seeds pre-upgrade custom values at `ms = 0`; later hand-edits receive fresh HLC stamps.
 */
export function reconcileDiskSyncedSettings(input: {
  readonly settings: ServerSettings;
  readonly previousSettings: ServerSettings | null;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly seedUnstampedAtZero?: boolean;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  const entries: Record<string, SettingsSyncEntry> = {};
  const deferred = new Set(input.settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  let entriesChanged = false;

  for (const [key, entry] of Object.entries(input.settings.syncedSettings)) {
    if (parseEntryKey(key) === null) {
      entriesChanged = true;
      continue;
    }
    entries[key] = normalizeEntry(entry);
  }

  const nextStamp = createStampGenerator(entries, input.nowMs, input.envId);
  const seedAtZero = input.seedUnstampedAtZero ?? true;
  let nextSettings = input.settings;
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    if (input.isKeyLocked?.(key) === true) continue;
    const diskValue = readValue(nextSettings, key);
    if (input.previousSettings !== null) {
      if (jsonEqual(diskValue, readValue(input.previousSettings, key))) continue;
      deferred.delete(key);
    } else {
      const hasAnyEntry =
        getEntry(entries, key) !== undefined ||
        activeHostOverride(entries, input.envId, key) !== undefined;
      if (!hasAnyEntry && seedAtZero) {
        // Seed unstamped non-default values per key at ms = 0 (first boot AND future allowlist additions).
        if (!jsonEqual(diskValue, defaultValueFor(key))) {
          entries[key] = { value: diskValue, stamp: { ms: 0, counter: 0, envId: input.envId } };
          entriesChanged = true;
        }
        continue;
      }
      // Only skip keys explicitly marked deferred (unavailable model); offline hand-edits still stamp.
      if (deferred.has(key)) continue;
      const desired = desiredEntryFor(entries, input.envId, key);
      if (jsonEqual(diskValue, desired !== undefined ? desired.value : defaultValueFor(key))) {
        continue;
      }
      // A peer-stamped entry not yet applied on disk (passthrough upgrade or lifted policy lock) applies rather than restamping.
      if (
        desired !== undefined &&
        desired.stamp.envId !== input.envId &&
        seedAtZero &&
        jsonEqual(diskValue, defaultValueFor(key))
      ) {
        const decoded = decodeSyncedValue(key, desired.value);
        if (Option.isSome(decoded)) {
          if (isModelSelectionSyncedSettingKey(key) && decoded.value !== null) {
            deferred.add(key);
          } else {
            nextSettings = applyValue(nextSettings, key, decoded.value);
          }
        }
        continue;
      }
    }
    const targetKey =
      activeHostOverride(entries, input.envId, key) !== undefined
        ? hostOverrideEntryKey(input.envId, key)
        : key;
    entries[targetKey] = { value: diskValue, stamp: nextStamp() };
    entriesChanged = true;
  }

  for (const [rawKey, entry] of Object.entries(entries)) {
    const parsed = parseEntryKey(rawKey);
    if (parsed?.kind !== "item" || entry.cleared === true) continue;
    const pinned = activeHostItemOverride(entries, input.envId, rawKey);
    const curr = readSyncedItem(nextSettings, parsed.collection, parsed.itemId);
    if (input.previousSettings !== null || !seedAtZero) {
      const baseline =
        input.previousSettings !== null
          ? readSyncedItem(input.previousSettings, parsed.collection, parsed.itemId)
          : (pinned?.value ?? entry.value);
      const prevSanitized =
        baseline === undefined || baseline === null
          ? undefined
          : sanitizeSyncedItem(parsed.collection, parsed.itemId, baseline, input.options);
      const currSanitized =
        curr === undefined
          ? undefined
          : sanitizeSyncedItem(parsed.collection, parsed.itemId, curr, input.options);
      if (jsonEqual(prevSanitized, currSanitized)) continue;
      if (pinned !== undefined) {
        entries[hostOverrideEntryKey(input.envId, rawKey)] =
          currSanitized === undefined
            ? { value: null, cleared: true, stamp: nextStamp() }
            : { value: currSanitized, stamp: nextStamp() };
      } else if (currSanitized === undefined) {
        entries[rawKey] = { value: null, cleared: true, stamp: nextStamp() };
      } else {
        entries[rawKey] = { value: currSanitized, stamp: nextStamp() };
      }
      entriesChanged = true;
    } else if (curr === undefined && pinned === undefined) {
      // Materialize active item entries stored as Tier 1 passthrough on upgrade to Tier 2.
      const decoded = decodeSyncedItemValue(parsed.collection, parsed.itemId, entry.value);
      if (Option.isSome(decoded)) {
        const sanitized = sanitizeSyncedItem(
          parsed.collection,
          parsed.itemId,
          decoded.value,
          input.options,
        );
        const safe =
          entry.stamp.envId !== input.envId
            ? disableIncomingCommandTriggers(parsed.collection, sanitized, undefined)
            : { disabled: false as const };
        const effective = safe.disabled ? safe.value : sanitized;
        if (input.options?.isItemAllowed?.(parsed.collection, parsed.itemId, effective) !== false) {
          if (safe.disabled) {
            const hostKey = hostOverrideEntryKey(input.envId, rawKey);
            entries[hostKey] = {
              value: safe.value,
              stamp: autoPinStamp(getEntry(entries, hostKey), input.envId),
            };
            entriesChanged = true;
          }
          nextSettings = writeSyncedItem(nextSettings, parsed.collection, parsed.itemId, effective);
        }
      }
    }
  }

  const withDeferred = withDeferredKeys(nextSettings, deferred);
  if (!entriesChanged && withDeferred === input.settings) {
    return { settings: input.settings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...withDeferred, syncedSettings: entries } : withDeferred,
    changed: true,
  };
}

function applyDesiredValues(
  selfEnvId: EnvironmentId,
  initialSettings: ServerSettings,
  entries: SettingsSyncEntries,
  keys: Iterable<SyncedServerSettingKey>,
  fallbackToCodeDefault?: ReadonlySet<SyncedServerSettingKey>,
  options?: SettingsSyncApplyOptions,
): {
  readonly settings: ServerSettings;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
} {
  let settings = initialSettings;
  const appliedKeys: SyncedServerSettingKey[] = [];
  const deferred = new Set(settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));

  for (const key of keys) {
    if (options?.isKeyLocked?.(key) === true) continue;
    const desired = desiredEntryFor(entries, selfEnvId, key);
    const candidate =
      desired !== undefined
        ? desired.value
        : fallbackToCodeDefault?.has(key) === true
          ? defaultValueFor(key)
          : undefined;
    if (candidate === undefined) continue;

    if (
      isModelSelectionSyncedSettingKey(key) &&
      candidate !== null &&
      options?.isModelAvailable?.(key, candidate as ModelSelection) === false
    ) {
      if (!jsonEqual(readValue(settings, key), candidate)) deferred.add(key);
      continue;
    }
    deferred.delete(key);
    if (!jsonEqual(readValue(settings, key), candidate)) {
      settings = applyValue(settings, key, candidate);
      appliedKeys.push(key);
    }
  }
  return { settings: withDeferredKeys(settings, deferred), appliedKeys };
}

/**
 * Server-authoritative write rule: plain writes stamp the fleet default without clobbering a pinned
 * host override; `settingsSyncLocalOverrides` pins (`true`) or tombstones/rejoins (`false`).
 */
export function applyLocalPatchToSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly previousSettings: ServerSettings;
  readonly nextSettings: ServerSettings;
  readonly patch: ServerSettingsPatch;
  readonly nowMs: number;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): ServerSettings {
  if (!input.nextSettings.syncSettingsEnabled) return input.nextSettings;

  // Stamp any local edits made while sync was disabled before peers can overwrite them.
  let settings = !input.previousSettings.syncSettingsEnabled
    ? reconcileDiskSyncedSettings({
        settings: input.nextSettings,
        previousSettings: null,
        envId: input.selfEnvId,
        nowMs: input.nowMs,
        seedUnstampedAtZero: false,
        options: input.options,
        ...(input.options?.isKeyLocked ? { isKeyLocked: input.options.isKeyLocked } : {}),
      }).settings
    : input.nextSettings;

  const touched = new Set(touchedSyncedKeysForPatch(input.patch));
  const overrides = input.patch.settingsSyncLocalOverrides ?? {};
  const sharedItems = input.patch.settingsSyncSharedItems ?? {};
  const affected = new Set<SyncedServerSettingKey>(touched);
  const explicitItemOverrides: Array<{
    readonly collection: SyncedItemCollection;
    readonly itemId: string;
    readonly itemKey: string;
    readonly keepLocal: boolean;
  }> = [];
  for (const [key, keepLocal] of Object.entries(overrides)) {
    if (isSyncedServerSettingKey(key)) {
      affected.add(key);
    } else {
      const parsedItem = parseSyncedItemEntryKey(key);
      if (parsedItem !== null)
        explicitItemOverrides.push({ ...parsedItem, itemKey: key, keepLocal });
    }
  }
  const explicitSharedItems: Array<{
    readonly collection: SyncedItemCollection;
    readonly itemId: string;
    readonly itemKey: string;
    readonly share: boolean;
  }> = [];
  for (const [key, share] of Object.entries(sharedItems)) {
    const parsedItem = parseSyncedItemEntryKey(key);
    if (parsedItem !== null) explicitSharedItems.push({ ...parsedItem, itemKey: key, share });
  }

  const entries: Record<string, SettingsSyncEntry> = { ...settings.syncedSettings };
  const activeSharedItemKeys = Object.entries(entries).flatMap(([rawKey, entry]) => {
    const parsed = parseEntryKey(rawKey);
    return parsed?.kind === "item" && entry.cleared !== true ? [parsed] : [];
  });
  if (
    affected.size === 0 &&
    explicitItemOverrides.length === 0 &&
    explicitSharedItems.length === 0 &&
    activeSharedItemKeys.length === 0
  ) {
    return settings;
  }

  const nextStamp = createStampGenerator(entries, input.nowMs, input.selfEnvId);
  const deferred = new Set(settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  const rejoinKeys = new Set<SyncedServerSettingKey>();
  let entriesChanged = false;
  const handledItemKeys = new Set<string>();

  for (const { collection, itemId, itemKey, share } of explicitSharedItems) {
    handledItemKeys.add(itemKey);
    const hostKey = hostOverrideEntryKey(input.selfEnvId, itemKey);
    if (share) {
      const localItem = readSyncedItem(settings, collection, itemId);
      if (localItem === undefined) continue;
      const sanitized = sanitizeSyncedItem(collection, itemId, localItem, input.options);
      if (input.options?.isItemAllowed?.(collection, itemId, sanitized) === false) continue;
      entries[itemKey] = { value: sanitized, stamp: nextStamp() };
      if (activeHostItemOverride(entries, input.selfEnvId, itemKey) !== undefined) {
        entries[hostKey] = { value: null, cleared: true, stamp: nextStamp() };
      }
      entriesChanged = true;
    } else if (
      getEntry(entries, itemKey)?.cleared !== true &&
      getEntry(entries, itemKey) !== undefined
    ) {
      entries[itemKey] = { value: null, cleared: true, stamp: nextStamp() };
      if (activeHostItemOverride(entries, input.selfEnvId, itemKey) !== undefined) {
        entries[hostKey] = { value: null, cleared: true, stamp: nextStamp() };
      }
      entriesChanged = true;
    }
  }

  for (const { collection, itemId, itemKey, keepLocal } of explicitItemOverrides) {
    handledItemKeys.add(itemKey);
    const hostKey = hostOverrideEntryKey(input.selfEnvId, itemKey);
    const fleetEntry = getEntry(entries, itemKey);
    const hasActiveFleet = fleetEntry !== undefined && fleetEntry.cleared !== true;
    const wasPinned = activeHostItemOverride(entries, input.selfEnvId, itemKey) !== undefined;
    if (keepLocal) {
      if (!hasActiveFleet) continue;
      const localItem = readSyncedItem(settings, collection, itemId);
      if (localItem === undefined) continue;
      const sanitized = sanitizeSyncedItem(collection, itemId, localItem, input.options);
      entries[hostKey] = { value: sanitized, stamp: nextStamp() };
      entriesChanged = true;
    } else if (wasPinned) {
      entries[hostKey] = { value: null, cleared: true, stamp: nextStamp() };
      entriesChanged = true;
      if (hasActiveFleet) {
        if (input.options?.isItemAllowed?.(collection, itemId, fleetEntry.value) !== false) {
          const existingLocal = readSyncedItem(settings, collection, itemId);
          const mergedValue =
            existingLocal !== undefined && input.options?.mergeLocalItemSecrets
              ? input.options.mergeLocalItemSecrets(
                  collection,
                  itemId,
                  existingLocal,
                  fleetEntry.value,
                )
              : fleetEntry.value;
          settings = writeSyncedItem(settings, collection, itemId, mergedValue);
        }
      }
    }
  }

  // Propagate edits or deletions of already-shared items (unshared items stay untouched).
  for (const { collection, itemId, itemKey } of activeSharedItemKeys) {
    if (handledItemKeys.has(itemKey)) continue;
    const prevRaw = readSyncedItem(input.previousSettings, collection, itemId);
    const nextRaw = readSyncedItem(settings, collection, itemId);
    const prevSan =
      prevRaw === undefined
        ? undefined
        : sanitizeSyncedItem(collection, itemId, prevRaw, input.options);
    const nextSan =
      nextRaw === undefined
        ? undefined
        : sanitizeSyncedItem(collection, itemId, nextRaw, input.options);
    if (jsonEqual(prevSan, nextSan)) continue;
    const pinned = activeHostItemOverride(entries, input.selfEnvId, itemKey) !== undefined;
    if (pinned) {
      // Deleting a pinned item clears the override so no hidden null override locks the item out permanently.
      entries[hostOverrideEntryKey(input.selfEnvId, itemKey)] =
        nextSan === undefined
          ? { value: null, cleared: true, stamp: nextStamp() }
          : { value: nextSan, stamp: nextStamp() };
    } else if (nextSan === undefined) {
      entries[itemKey] = { value: null, cleared: true, stamp: nextStamp() };
    } else {
      entries[itemKey] = { value: nextSan, stamp: nextStamp() };
    }
    entriesChanged = true;
  }

  for (const key of affected) {
    if (input.options?.isKeyLocked?.(key) === true) continue;
    const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
    const wasPinned = activeHostOverride(entries, input.selfEnvId, key) !== undefined;
    const intent = Object.hasOwn(overrides, key) ? overrides[key] : undefined;

    if (intent === true) {
      entries[hostKey] = { value: readValue(settings, key), stamp: nextStamp() };
      entriesChanged = true;
      deferred.delete(key);
    } else if (intent === false) {
      if (wasPinned) {
        entries[hostKey] = { value: null, cleared: true, stamp: nextStamp() };
        entriesChanged = true;
      }
      if (touched.has(key)) {
        entries[key] = { value: readValue(settings, key), stamp: nextStamp() };
        entriesChanged = true;
        deferred.delete(key);
      } else {
        rejoinKeys.add(key);
      }
    } else {
      entries[key] = { value: readValue(settings, key), stamp: nextStamp() };
      entriesChanged = true;
      if (wasPinned) {
        settings = applyValue(settings, key, readValue(input.previousSettings, key));
      } else {
        deferred.delete(key);
      }
    }
  }

  settings = withDeferredKeys(settings, deferred);
  if (rejoinKeys.size > 0) {
    settings = applyDesiredValues(
      input.selfEnvId,
      settings,
      entries,
      rejoinKeys,
      rejoinKeys,
      input.options,
    ).settings;
  }
  return entriesChanged ? { ...settings, syncedSettings: entries } : settings;
}

/**
 * Merges incoming LWW entries into `currentSettings.syncedSettings` and applies eligible values,
 * preserving host overrides, unknown future keys, policy locks, unavailable models, and `ms === 0` collisions.
 */
export function mergeIncomingSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly currentSettings: ServerSettings;
  readonly incomingEntries: SettingsSyncEntries;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  if (!input.currentSettings.syncSettingsEnabled) {
    return { settings: input.currentSettings, changed: false };
  }

  const entries: Record<string, SettingsSyncEntry> = { ...input.currentSettings.syncedSettings };
  let entriesChanged = false;
  const keysToApply = new Set<SyncedServerSettingKey>(
    input.currentSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey),
  );
  const clearedSelfKeys = new Set<SyncedServerSettingKey>();
  const itemsToApply = new Map<
    string,
    {
      readonly collection: SyncedItemCollection;
      readonly itemId: string;
      readonly itemKey: string;
      readonly hadPriorActiveFleet: boolean;
    }
  >();

  for (const [rawKey, incoming] of Object.entries(input.incomingEntries)) {
    const parsed = parseEntryKey(rawKey);
    if (parsed === null) continue;
    const existing = getEntry(entries, rawKey);
    if (existing !== undefined && compareSettingsSyncStamps(incoming.stamp, existing.stamp) <= 0) {
      continue;
    }

    let normalized: SettingsSyncEntry;
    if (
      parsed.kind === "default" ||
      (parsed.kind === "hostOverride" &&
        isSyncedServerSettingKey(parsed.key) &&
        incoming.cleared !== true)
    ) {
      const decoded = decodeSyncedValue(parsed.key as SyncedServerSettingKey, incoming.value);
      if (Option.isNone(decoded)) continue;
      normalized = { value: decoded.value, stamp: incoming.stamp };
    } else if (parsed.kind === "item" && incoming.cleared !== true) {
      const decoded = decodeSyncedItemValue(parsed.collection, parsed.itemId, incoming.value);
      if (Option.isNone(decoded)) continue;
      normalized = {
        value: sanitizeSyncedItem(parsed.collection, parsed.itemId, decoded.value, input.options),
        stamp: incoming.stamp,
      };
    } else if (
      parsed.kind === "hostItemOverride" &&
      incoming.cleared !== true &&
      incoming.value !== null
    ) {
      const decoded = decodeSyncedItemValue(parsed.collection, parsed.itemId, incoming.value);
      if (Option.isNone(decoded)) continue;
      normalized = {
        value: sanitizeSyncedItem(parsed.collection, parsed.itemId, decoded.value, input.options),
        stamp: incoming.stamp,
      };
    } else {
      normalized = normalizeEntry(incoming);
    }

    if (parsed.kind === "default") {
      const key = parsed.key;
      // Preserve this host's unstamped pre-upgrade custom value against any conflicting peer (even stamped).
      const isLegacyCollision =
        incoming.stamp.envId !== input.selfEnvId &&
        existing !== undefined &&
        existing.stamp.ms === 0 &&
        existing.stamp.envId === input.selfEnvId &&
        activeHostOverride(entries, input.selfEnvId, key) === undefined &&
        !jsonEqual(readValue(input.currentSettings, key), normalized.value);

      entries[key] = normalized;
      entriesChanged = true;
      if (isLegacyCollision) {
        const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
        entries[hostKey] = {
          value: readValue(input.currentSettings, key),
          stamp: autoPinStamp(getEntry(entries, hostKey), input.selfEnvId),
        };
      } else {
        keysToApply.add(key);
      }
    } else if (parsed.kind === "item") {
      const hadPriorActiveFleet = existing !== undefined && existing.cleared !== true;
      entries[rawKey] = normalized;
      entriesChanged = true;
      if (normalized.cleared === true) {
        const hostKey = hostOverrideEntryKey(input.selfEnvId, parsed.itemKey);
        const priorHost = activeHostItemOverride(entries, input.selfEnvId, parsed.itemKey);
        if (priorHost !== undefined) {
          entries[hostKey] = {
            value: null,
            cleared: true,
            stamp: autoPinStamp(priorHost, input.selfEnvId),
          };
        }
      } else if (activeHostItemOverride(entries, input.selfEnvId, parsed.itemKey) === undefined) {
        const localItem = readSyncedItem(input.currentSettings, parsed.collection, parsed.itemId);
        // Auto-pin an existing custom local item on first share (or re-share after stopping) instead of clobbering it.
        if (!hadPriorActiveFleet && localItem !== undefined) {
          const localSan = sanitizeSyncedItem(
            parsed.collection,
            parsed.itemId,
            localItem,
            input.options,
          );
          if (!jsonEqual(localSan, normalized.value)) {
            const hostKey = hostOverrideEntryKey(input.selfEnvId, parsed.itemKey);
            entries[hostKey] = {
              value: localSan,
              stamp: autoPinStamp(getEntry(entries, hostKey), input.selfEnvId),
            };
            continue;
          }
        }
        // Incoming shared command items land disabled (pinned) until enabled or accepted locally.
        if (normalized.stamp.envId !== input.selfEnvId) {
          const safe = disableIncomingCommandTriggers(
            parsed.collection,
            normalized.value,
            localItem,
          );
          if (
            safe.disabled &&
            input.options?.isItemAllowed?.(parsed.collection, parsed.itemId, safe.value) !== false
          ) {
            const hostKey = hostOverrideEntryKey(input.selfEnvId, parsed.itemKey);
            entries[hostKey] = {
              value: safe.value,
              stamp: autoPinStamp(getEntry(entries, hostKey), input.selfEnvId),
            };
          }
        }
      }
      itemsToApply.set(parsed.itemKey, {
        collection: parsed.collection,
        itemId: parsed.itemId,
        itemKey: parsed.itemKey,
        hadPriorActiveFleet,
      });
    } else if (parsed.kind === "hostItemOverride") {
      entries[rawKey] = normalized;
      entriesChanged = true;
      if (parsed.envId === input.selfEnvId) {
        const fleet = getEntry(entries, parsed.itemKey);
        itemsToApply.set(parsed.itemKey, {
          collection: parsed.collection,
          itemId: parsed.itemId,
          itemKey: parsed.itemKey,
          hadPriorActiveFleet: fleet !== undefined && fleet.cleared !== true,
        });
      }
    } else {
      entries[rawKey] = normalized;
      entriesChanged = true;
      if (
        parsed.kind === "hostOverride" &&
        parsed.envId === input.selfEnvId &&
        isSyncedServerSettingKey(parsed.key)
      ) {
        keysToApply.add(parsed.key);
        if (normalized.cleared === true) clearedSelfKeys.add(parsed.key);
      }
    }
  }

  let nextSettings = applyDesiredValues(
    input.selfEnvId,
    input.currentSettings,
    entries,
    keysToApply,
    clearedSelfKeys,
    input.options,
  ).settings;

  for (const { collection, itemId, itemKey } of itemsToApply.values()) {
    const hostOverride = activeHostItemOverride(entries, input.selfEnvId, itemKey);
    const fleetEntry = getEntry(entries, itemKey);
    // Stopping fleet sharing leaves peers' local copies intact instead of silently deleting them.
    const desired =
      hostOverride !== undefined
        ? hostOverride.value === null
          ? { kind: "noop" as const }
          : { kind: "set" as const, value: hostOverride.value }
        : fleetEntry !== undefined && fleetEntry.cleared !== true
          ? { kind: "set" as const, value: fleetEntry.value }
          : { kind: "noop" as const };

    if (desired.kind === "noop") continue;
    if (input.options?.isItemAllowed?.(collection, itemId, desired.value) === false) continue;
    const localItem = readSyncedItem(nextSettings, collection, itemId);
    const mergedValue =
      localItem !== undefined && input.options?.mergeLocalItemSecrets
        ? input.options.mergeLocalItemSecrets(collection, itemId, localItem, desired.value)
        : desired.value;
    if (!jsonEqual(localItem, mergedValue)) {
      nextSettings = writeSyncedItem(nextSettings, collection, itemId, mergedValue);
    }
  }

  if (!entriesChanged && nextSettings === input.currentSettings) {
    return { settings: input.currentSettings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...nextSettings, syncedSettings: entries } : nextSettings,
    changed: true,
  };
}

/** O(1) fast-path re-apply for deferred model selections once providers/generators become ready. */
export function reapplyPendingSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly currentSettings: ServerSettings;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): {
  readonly settings: ServerSettings;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
} {
  if (
    !input.currentSettings.syncSettingsEnabled ||
    input.currentSettings.deferredSyncedKeys.length === 0
  ) {
    return { settings: input.currentSettings, appliedKeys: [] };
  }
  const deferredKeys = input.currentSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey);
  const fallback = new Set(
    deferredKeys.filter(
      (key) =>
        getEntry(input.currentSettings.syncedSettings, hostOverrideEntryKey(input.selfEnvId, key))
          ?.cleared === true,
    ),
  );
  return applyDesiredValues(
    input.selfEnvId,
    input.currentSettings,
    input.currentSettings.syncedSettings,
    deferredKeys,
    fallback,
    input.options,
  );
}

/** Checks whether `selection` can run on an environment given its settings and live provider snapshots. */
export function isSyncedModelAvailableOnEnvironment(
  key: ModelSelectionSyncedSettingKey,
  selection: ModelSelection | null,
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
): boolean {
  if (selection === null) return true;
  const textGen =
    key === "textGenerationModelSelection" ||
    key === "sourceControlWriterModelSelection" ||
    key === "speechPostProcessingModelSelection" ||
    key === "reviewGuideModelSelection";
  const requireInvestigation = key === "reviewGuideModelSelection";

  const generator = textGeneratorForSelection(settings, selection.instanceId);
  if (generator !== undefined) return textGen && !requireInvestigation && generator.enabled;

  if (providers === undefined) {
    return textGen
      ? resolveTextGenerationSelectionEnabled(settings, null, selection.instanceId)
      : resolveProjectProviderInstanceEnabled(settings, null, selection.instanceId);
  }

  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (
    !provider?.enabled ||
    !isProviderAvailable(provider) ||
    !resolveProjectProviderInstanceEnabled(settings, null, selection.instanceId) ||
    (textGen && !isProviderTextGenerationCapable(provider)) ||
    (requireInvestigation && !isProviderCheckoutInvestigationCapable(provider))
  ) {
    return false;
  }
  if (provider.models.length === 0 && provider.modelsIncomplete === true) return true;

  const customModels = (
    settings.providerInstances[selection.instanceId]?.config as
      | { readonly customModels?: unknown }
      | undefined
  )?.customModels;
  return (
    readCustomModelEntries(customModels).some((m) => m.slug === selection.model) ||
    provider.models.some(
      (m) =>
        (m.slug === selection.model || m.aliases?.includes(selection.model) === true) &&
        (!textGen || m.supportsTextGeneration !== false),
    )
  );
}
