import {
  containsSecretReference,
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
  type ModelSelection,
  type ModelSelectionSyncedSettingKey,
  resolveProjectProviderInstanceEnabled,
  resolveTextGenerationSelectionEnabled,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncEntry,
  type SettingsSyncStamp,
  SYNCED_SERVER_SETTING_KEYS,
  type SyncedServerSettingKey,
  textGeneratorForSelection,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { stableStringify } from "./relaySigning.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import { readCustomModelEntries } from "./model.ts";

export interface SettingsSyncApplyOptions {
  readonly local?: boolean;
  readonly enabled?: boolean | undefined;
  readonly defaults?: ServerSettings;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly isModelAvailable?: (
    key: ModelSelectionSyncedSettingKey,
    selection: ModelSelection | null,
    settings: ServerSettings,
  ) => boolean;
}

export interface SyncedKeyState {
  readonly localOverride: boolean;
  readonly hasFleetValue: boolean;
  readonly fleetValue: unknown;
  readonly unapplied: boolean;
}

const HOST_PREFIX = "host:";

type ParsedEntryKey =
  | { readonly kind: "default"; readonly key: SyncedServerSettingKey }
  | { readonly kind: "hostOverride"; readonly envId: EnvironmentId; readonly key: string }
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
      return envId.length > 0 && hostOverrideEntryKey(envId as EnvironmentId, settingKey) === rawKey
        ? { kind: "hostOverride", envId: envId as EnvironmentId, key: settingKey }
        : null;
    } catch {
      return null;
    }
  }
  if (isKnownLocalKey(rawKey)) return null;
  return isSyncedServerSettingKey(rawKey)
    ? { kind: "default", key: rawKey }
    : { kind: "unknown", key: rawKey };
}

/** Preserve newer entries on disk without carrying unrecognized data to another server. */
export function preferenceSyncEntries(entries: SettingsSyncEntries): SettingsSyncEntries {
  let filtered: Record<string, SettingsSyncEntry> | undefined;
  for (const [key, entry] of Object.entries(entries)) {
    const parsed = parseEntryKey(key);
    if (parsed && isSyncedServerSettingKey(parsed.key) && !containsSecretReference(entry.value))
      continue;
    filtered ??= { ...entries };
    delete filtered[key];
  }
  return filtered ?? entries;
}

const fieldDecoders = new Map<SyncedServerSettingKey, (input: unknown) => Option.Option<unknown>>();
function decodeSyncedValue(key: SyncedServerSettingKey, raw: unknown): Option.Option<unknown> {
  if (raw === undefined || containsSecretReference(raw)) return Option.none();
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

function withSyncState(
  settings: ServerSettings,
  deferred: ReadonlySet<SyncedServerSettingKey>,
  legacy?: ReadonlySet<string>,
): ServerSettings {
  const keys = [...deferred].sort();
  const local = {
    participated: true as const,
    legacyKeys: legacy ? [...legacy].sort() : settings.settingsSyncLocal.legacyKeys,
    deferredModels: Object.fromEntries(
      keys.filter(isModelSelectionSyncedSettingKey).map((key) => [key, settings[key]]),
    ),
  };
  return jsonEqual(keys, settings.deferredSyncedKeys) &&
    jsonEqual(local, settings.settingsSyncLocal)
    ? settings
    : { ...settings, deferredSyncedKeys: keys, settingsSyncLocal: local };
}

/** Strict total order on HLC stamps: wall ms, then logical counter, then environment id. */
export function compareSettingsSyncStamps(a: SettingsSyncStamp, b: SettingsSyncStamp): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.counter !== b.counter) return a.counter - b.counter;
  return a.envId === b.envId ? 0 : a.envId < b.envId ? -1 : 1;
}

// Restoring a host can reuse its zero-time stamp with different contents.
function compareEntries(left: SettingsSyncEntry, right: SettingsSyncEntry): number {
  const order = compareSettingsSyncStamps(left.stamp, right.stamp);
  if (order !== 0) return order;
  if (left.cleared || right.cleared)
    return Number(Boolean(left.cleared)) - Number(Boolean(right.cleared));
  if (jsonEqual(left.value, right.value)) return 0;
  const a = stableStringify(left.value);
  const b = stableStringify(right.value);
  return a === b ? 0 : a < b ? -1 : 1;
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
    if (b === undefined || compareEntries(a, b) !== 0) {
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
      a === undefined ? b! : b === undefined || compareEntries(b, a) <= 0 ? a : b,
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
  return [...touched];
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
  readonly previousResolved?: ServerSettings | undefined;
  readonly resumeFromPause?: boolean;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly enabled?: boolean | undefined;
  readonly defaults?: ServerSettings;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  if (!(input.enabled ?? input.settings.syncSettingsEnabled))
    return { settings: input.settings, changed: false };
  const previous = input.previousSettings;
  const pending =
    previous &&
    input.previousResolved &&
    previous !== input.previousResolved &&
    jsonEqual(previous.syncedSettings, input.settings.syncedSettings) &&
    jsonEqual(previous.deferredSyncedKeys, input.settings.deferredSyncedKeys) &&
    jsonEqual(previous.settingsSyncLocal, input.settings.settingsSyncLocal)
      ? input.previousResolved
      : undefined;
  const entries: Record<string, SettingsSyncEntry> = {};
  const deferred = new Set(
    (pending ?? input.settings).deferredSyncedKeys.filter(isSyncedServerSettingKey),
  );
  const baseline = (pending ?? input.settings).settingsSyncLocal;
  const legacy = new Set(baseline.legacyKeys.filter(isSyncedServerSettingKey));
  let entriesChanged = pending !== undefined;

  for (const [key, entry] of Object.entries((pending ?? input.settings).syncedSettings)) {
    if (parseEntryKey(key) === null) {
      entriesChanged = true;
      continue;
    }
    entries[key] = normalizeEntry(entry);
  }

  const nextStamp = createStampGenerator(entries, input.nowMs, input.envId);
  // Older versions only recorded participation when the first value was shared.
  const resuming =
    input.resumeFromPause ||
    (previous?.syncSettingsEnabled === false &&
      (baseline.participated || Object.keys(entries).length > 0));
  let nextSettings = input.settings;
  for (const key of SYNCED_SERVER_SETTING_KEYS) {
    if (input.isKeyLocked?.(key) === true) continue;
    const diskValue = readValue(nextSettings, key);
    if (previous !== null && (input.enabled ?? previous.syncSettingsEnabled)) {
      if (jsonEqual(diskValue, readValue(previous, key))) {
        if (pending && !jsonEqual(diskValue, readValue(pending, key))) {
          nextSettings = applyValue(nextSettings, key, readValue(pending, key));
        }
        continue;
      }
      deferred.delete(key);
    } else {
      const hasAnyEntry =
        getEntry(entries, key) !== undefined ||
        getEntry(entries, hostOverrideEntryKey(input.envId, key)) !== undefined;
      if (!hasAnyEntry && !resuming) {
        // Seed unstamped non-default values per key at ms = 0 (first boot AND future allowlist additions).
        if (!jsonEqual(diskValue, readValue(input.defaults ?? DEFAULT_SERVER_SETTINGS, key))) {
          entries[key] = { value: diskValue, stamp: { ms: 0, counter: 0, envId: input.envId } };
          entriesChanged = true;
        }
        continue;
      }
      const desired = desiredEntryFor(entries, input.envId, key);
      if (deferred.has(key) && isModelSelectionSyncedSettingKey(key)) {
        if (
          !Object.hasOwn(baseline.deferredModels, key) ||
          jsonEqual(diskValue, baseline.deferredModels[key])
        )
          continue;
        deferred.delete(key);
      } else if (deferred.has(key)) {
        deferred.delete(key);
        if (desired !== undefined) {
          const decoded = decodeSyncedValue(key, desired.value);
          if (Option.isSome(decoded)) nextSettings = applyValue(nextSettings, key, decoded.value);
        }
        continue;
      }
      if (
        jsonEqual(
          diskValue,
          desired !== undefined
            ? desired.value
            : readValue(input.defaults ?? DEFAULT_SERVER_SETTINGS, key),
        )
      )
        continue;
    }
    legacy.delete(key);
    const targetKey =
      resuming || activeHostOverride(entries, input.envId, key) !== undefined
        ? hostOverrideEntryKey(input.envId, key)
        : key;
    entries[targetKey] = { value: diskValue, stamp: nextStamp() };
    entriesChanged = true;
  }

  const withDeferred = withSyncState(nextSettings, deferred, legacy);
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
  legacy?: ReadonlySet<string>,
): {
  readonly settings: ServerSettings;
  readonly appliedKeys: ReadonlyArray<SyncedServerSettingKey>;
} {
  let settings = initialSettings;
  const appliedKeys: SyncedServerSettingKey[] = [];
  const deferred = new Set(settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));

  for (const key of keys) {
    if (options?.isKeyLocked?.(key) === true) {
      deferred.add(key);
      continue;
    }
    const desired = desiredEntryFor(entries, selfEnvId, key);
    const candidate =
      desired !== undefined
        ? desired.value
        : fallbackToCodeDefault?.has(key) === true
          ? readValue(options?.defaults ?? DEFAULT_SERVER_SETTINGS, key)
          : undefined;
    if (candidate === undefined) continue;

    if (
      isModelSelectionSyncedSettingKey(key) &&
      candidate !== null &&
      options?.isModelAvailable?.(key, candidate as ModelSelection, settings) === false
    ) {
      if (!jsonEqual(readValue(settings, key), candidate)) deferred.add(key);
      else deferred.delete(key);
      continue;
    }
    deferred.delete(key);
    if (!jsonEqual(readValue(settings, key), candidate)) {
      settings = applyValue(settings, key, candidate);
      appliedKeys.push(key);
    }
  }
  return { settings: withSyncState(settings, deferred, legacy), appliedKeys };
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
  const touched = new Set(touchedSyncedKeysForPatch(input.patch));
  if (!(input.options?.enabled ?? input.nextSettings.syncSettingsEnabled)) {
    if (input.nextSettings.deferredSyncedKeys.length === 0) return input.nextSettings;
    const pending = new Set(input.nextSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
    for (const key of touched) pending.delete(key);
    return withSyncState(input.nextSettings, pending);
  }

  // On rejoin, preserve edits made during the pause as local choices.
  let settings = !(input.options?.enabled ?? input.previousSettings.syncSettingsEnabled)
    ? reconcileDiskSyncedSettings({
        settings: input.nextSettings,
        previousSettings: input.previousSettings,
        envId: input.selfEnvId,
        nowMs: input.nowMs,
        ...(input.options?.defaults ? { defaults: input.options.defaults } : {}),
        ...(input.options?.isKeyLocked ? { isKeyLocked: input.options.isKeyLocked } : {}),
      }).settings
    : input.nextSettings;

  const overrides = input.patch.settingsSyncLocalOverrides ?? {};
  const affected = new Set<SyncedServerSettingKey>(touched);
  for (const key of Object.keys(overrides)) {
    if (isSyncedServerSettingKey(key)) affected.add(key);
  }
  if (affected.size === 0) return settings;

  const entries: Record<string, SettingsSyncEntry> = { ...settings.syncedSettings };
  const nextStamp = createStampGenerator(entries, input.nowMs, input.selfEnvId);
  const deferred = new Set(settings.deferredSyncedKeys.filter(isSyncedServerSettingKey));
  const legacy = new Set(settings.settingsSyncLocal.legacyKeys);
  const rejoinKeys = new Set<SyncedServerSettingKey>();
  let entriesChanged = false;

  for (const key of affected) {
    if (input.options?.isKeyLocked?.(key) === true) continue;
    legacy.delete(key);
    const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
    const wasPinned = activeHostOverride(entries, input.selfEnvId, key) !== undefined;
    const intent =
      input.options?.local === true || (Object.hasOwn(overrides, key) ? overrides[key] : undefined);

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
      // A partial update to the fleet starts from its own value. Pinned fields stay local.
      const base = getEntry(entries, key);
      const fleet = wasPinned
        ? applyServerSettingsPatch(
            applyValue(
              input.previousSettings,
              key,
              base === undefined ? defaultValueFor(key) : base.value,
            ),
            input.patch,
          )
        : settings;
      entries[key] = { value: readValue(fleet, key), stamp: nextStamp() };
      entriesChanged = true;
      if (wasPinned) {
        settings = applyValue(settings, key, readValue(input.previousSettings, key));
      } else {
        deferred.delete(key);
      }
    }
  }

  settings = withSyncState(settings, deferred, legacy);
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
  if (!(input.options?.enabled ?? input.currentSettings.syncSettingsEnabled)) {
    return { settings: input.currentSettings, changed: false };
  }

  const entries: Record<string, SettingsSyncEntry> = { ...input.currentSettings.syncedSettings };
  let entriesChanged = false;
  const keysToApply = new Set<SyncedServerSettingKey>(
    input.currentSettings.deferredSyncedKeys.filter(isSyncedServerSettingKey),
  );
  const legacy = new Set(input.currentSettings.settingsSyncLocal.legacyKeys);
  const clearedSelfKeys = new Set<SyncedServerSettingKey>();

  for (const [rawKey, incoming] of Object.entries(input.incomingEntries)) {
    const parsed = parseEntryKey(rawKey);
    if (parsed === null) continue;
    const existing = getEntry(entries, rawKey);
    if (existing !== undefined && compareEntries(incoming, existing) <= 0) continue;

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
    } else {
      normalized = normalizeEntry(incoming);
    }

    if (parsed.kind === "default") {
      const key = parsed.key;
      // Preserve this host's unstamped pre-upgrade custom value against any conflicting peer (even stamped).
      const ownsSeed =
        input.options?.isKeyLocked?.(key) !== true &&
        incoming.stamp.envId !== input.selfEnvId &&
        existing !== undefined &&
        existing.stamp.ms === 0 &&
        (existing.stamp.envId === input.selfEnvId || legacy.has(key)) &&
        getEntry(entries, hostOverrideEntryKey(input.selfEnvId, key)) === undefined;
      const isLegacyCollision =
        ownsSeed && !jsonEqual(readValue(input.currentSettings, key), normalized.value);
      if (ownsSeed && !isLegacyCollision && normalized.stamp.ms === 0) legacy.add(key);
      else legacy.delete(key);

      entries[key] = normalized;
      entriesChanged = true;
      if (isLegacyCollision) {
        const hostKey = hostOverrideEntryKey(input.selfEnvId, key);
        entries[hostKey] = {
          value: readValue(input.currentSettings, key),
          stamp: { ms: 0, counter: 0, envId: input.selfEnvId },
        };
      } else {
        keysToApply.add(key);
      }
    } else {
      entries[rawKey] = normalized;
      entriesChanged = true;
      if (
        parsed.kind === "hostOverride" &&
        parsed.envId === input.selfEnvId &&
        isSyncedServerSettingKey(parsed.key)
      ) {
        legacy.delete(parsed.key);
        keysToApply.add(parsed.key);
        if (normalized.cleared === true) clearedSelfKeys.add(parsed.key);
      }
    }
  }

  const applied = applyDesiredValues(
    input.selfEnvId,
    input.currentSettings,
    entries,
    keysToApply,
    clearedSelfKeys,
    input.options,
    legacy,
  );
  if (!entriesChanged && applied.settings === input.currentSettings) {
    return { settings: input.currentSettings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...applied.settings, syncedSettings: entries } : applied.settings,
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
    !(input.options?.enabled ?? input.currentSettings.syncSettingsEnabled) ||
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
