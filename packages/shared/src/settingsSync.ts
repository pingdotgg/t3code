import {
  containsSecretReference,
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  globalIdleCompaction,
  type IdleCompactionMode,
  isSyncedServerSettingKey,
  ServerSettings,
  type ServerSettingsPatch,
  type SettingsSyncEntries,
  type SettingsSyncEntry,
  type SettingsSyncStamp,
  SYNCED_SERVER_SETTING_KEYS,
  type SyncedServerSettingKey,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { stableStringify } from "./relaySigning.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";

export interface SettingsSyncApplyOptions {
  readonly local?: boolean;
  readonly enabled?: boolean | undefined;
  readonly defaults?: ServerSettings;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
}

export interface SyncedKeyState {
  readonly localOverride: boolean;
  readonly hasFleetValue: boolean;
  readonly fleetValue: unknown;
}

/** Filters a sync map down to allowlisted, secret-free preference entries for transport. */
export function preferenceSyncEntries(entries: SettingsSyncEntries): SettingsSyncEntries {
  let filtered: Record<string, SettingsSyncEntry> | undefined;
  for (const [key, entry] of Object.entries(entries)) {
    if (isSyncedServerSettingKey(key) && !containsSecretReference(entry.value)) continue;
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

const defaultValueFor = (
  key: SyncedServerSettingKey,
  defaults = DEFAULT_SERVER_SETTINGS,
): unknown => readValue(defaults, key);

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

function withLocalSync(
  settings: ServerSettings,
  overrides: ReadonlySet<SyncedServerSettingKey>,
): ServerSettings {
  const local = { participated: true as const, overrides: [...overrides].sort() };
  return jsonEqual(local, settings.settingsSyncLocal)
    ? settings
    : { ...settings, settingsSyncLocal: local };
}

/** Strict total order on HLC stamps: wall ms, then logical counter, then environment id. */
export function compareSettingsSyncStamps(a: SettingsSyncStamp, b: SettingsSyncStamp): number {
  if (a.ms !== b.ms) return a.ms - b.ms;
  if (a.counter !== b.counter) return a.counter - b.counter;
  return a.envId === b.envId ? 0 : a.envId < b.envId ? -1 : 1;
}

function compareEntries(left: SettingsSyncEntry, right: SettingsSyncEntry): number {
  const order = compareSettingsSyncStamps(left.stamp, right.stamp);
  if (order !== 0) return order;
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

/** Compares two replicated preference maps by HLC stamp and value. */
export function sameSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): boolean {
  if (left === right) return true;
  let leftCount = 0;
  for (const [key, a] of Object.entries(left)) {
    if (!isSyncedServerSettingKey(key)) continue;
    leftCount += 1;
    const b = getEntry(right, key);
    if (b === undefined || compareEntries(a, b) !== 0) return false;
  }
  return leftCount === Object.keys(right).filter(isSyncedServerSettingKey).length;
}

/** Pure LWW-Element-Map merge for allowlisted preference entries (commutative, associative, idempotent). */
export function mergeSettingsSyncEntries(
  left: SettingsSyncEntries,
  right: SettingsSyncEntries,
): SettingsSyncEntries {
  const merged: Record<string, SettingsSyncEntry> = {};
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (!isSyncedServerSettingKey(key)) continue;
    const a = getEntry(left, key);
    const b = getEntry(right, key);
    if (a === undefined && b === undefined) continue;
    const winner = a === undefined ? b! : b === undefined || compareEntries(b, a) <= 0 ? a : b;
    merged[key] = { value: winner.value, stamp: winner.stamp };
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

/** O(1) per-key sync view for React rows, mobile settings, and MCP status. */
export function getSyncedKeyState(
  settings: ServerSettings,
  key: SyncedServerSettingKey,
): SyncedKeyState {
  const entry = getEntry(settings.syncedSettings, key);
  return {
    localOverride: settings.settingsSyncLocal.overrides.includes(key),
    hasFleetValue: entry !== undefined,
    fleetValue: entry?.value,
  };
}

/**
 * Reconciles `settings.json` read from disk against `settings.syncedSettings`.
 * First enrollment seeds custom values at `ms = 0`; paused edits become local overrides on resume;
 * hand-edits to non-overridden keys while enrolled receive fresh HLC stamps.
 */
export function reconcileDiskSyncedSettings(input: {
  readonly settings: ServerSettings;
  readonly previousSettings: ServerSettings | null;
  readonly previousResolved?: ServerSettings | undefined;
  readonly envId: EnvironmentId;
  readonly nowMs: number;
  readonly isKeyLocked?: (key: SyncedServerSettingKey) => boolean;
  readonly enabled?: boolean | undefined;
  readonly defaults?: ServerSettings;
}): { readonly settings: ServerSettings; readonly changed: boolean } {
  if (!(input.enabled ?? input.settings.syncSettingsEnabled)) {
    return { settings: input.settings, changed: false };
  }
  const previous = input.previousSettings;
  const pending =
    previous &&
    input.previousResolved &&
    previous !== input.previousResolved &&
    jsonEqual(previous.syncedSettings, input.settings.syncedSettings) &&
    jsonEqual(previous.settingsSyncLocal, input.settings.settingsSyncLocal)
      ? input.previousResolved
      : undefined;
  const base = pending ?? input.settings;
  const entries: Record<string, SettingsSyncEntry> = { ...base.syncedSettings };
  const overrides = new Set(base.settingsSyncLocal.overrides.filter(isSyncedServerSettingKey));
  let entriesChanged = pending !== undefined;
  for (const key of Object.keys(entries)) {
    if (Object.hasOwn(DEFAULT_SERVER_SETTINGS, key) && !isSyncedServerSettingKey(key)) {
      delete entries[key];
      entriesChanged = true;
    }
  }

  const nextStamp = createStampGenerator(entries, input.nowMs, input.envId);
  const resuming =
    previous?.syncSettingsEnabled === false &&
    (base.settingsSyncLocal.participated === true ||
      Object.keys(entries).some(isSyncedServerSettingKey));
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
      if (overrides.has(key)) continue;
    } else {
      if (overrides.has(key)) continue;
      const entry = getEntry(entries, key);
      const fallback = defaultValueFor(key, input.defaults);
      if (entry === undefined && !resuming) {
        if (!jsonEqual(diskValue, fallback)) {
          entries[key] = { value: diskValue, stamp: { ms: 0, counter: 0, envId: input.envId } };
          entriesChanged = true;
        }
        continue;
      }
      const desired = entry !== undefined ? entry.value : fallback;
      if (jsonEqual(diskValue, desired)) continue;
      // Apply a peer entry that was stored while policy-locked once the lock lifts and disk is still default.
      if (
        !resuming &&
        entry !== undefined &&
        entry.stamp.envId !== input.envId &&
        jsonEqual(diskValue, fallback)
      ) {
        const decoded = decodeSyncedValue(key, entry.value);
        if (Option.isSome(decoded)) nextSettings = applyValue(nextSettings, key, decoded.value);
        continue;
      }
      if (resuming) {
        overrides.add(key);
        continue;
      }
    }
    entries[key] = { value: diskValue, stamp: nextStamp() };
    entriesChanged = true;
  }

  const nextLocal = withLocalSync(nextSettings, overrides);
  if (!entriesChanged && nextLocal === input.settings) {
    return { settings: input.settings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...nextLocal, syncedSettings: entries } : nextLocal,
    changed: true,
  };
}

/**
 * Server-authoritative write rule: plain writes stamp the shared default without clobbering a local
 * override; `settingsSyncLocalOverrides` pins (`true`) or clears/rejoins (`false`) locally.
 */
export function applyLocalPatchToSyncedSettings(input: {
  readonly selfEnvId: EnvironmentId;
  readonly previousSettings: ServerSettings;
  readonly nextSettings: ServerSettings;
  readonly patch: ServerSettingsPatch;
  readonly nowMs: number;
  readonly options?: SettingsSyncApplyOptions | undefined;
}): ServerSettings {
  if (!(input.options?.enabled ?? input.nextSettings.syncSettingsEnabled)) {
    return input.nextSettings;
  }

  // On enrollment or resume, seed custom values or keep paused edits local before applying new edits.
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

  const touched = new Set(touchedSyncedKeysForPatch(input.patch));
  const overridePatch = input.patch.settingsSyncLocalOverrides ?? {};
  const affected = new Set<SyncedServerSettingKey>(touched);
  for (const key of Object.keys(overridePatch)) {
    if (isSyncedServerSettingKey(key)) affected.add(key);
  }
  if (affected.size === 0) return settings;

  const entries: Record<string, SettingsSyncEntry> = { ...settings.syncedSettings };
  const overrides = new Set(settings.settingsSyncLocal.overrides.filter(isSyncedServerSettingKey));
  const nextStamp = createStampGenerator(entries, input.nowMs, input.selfEnvId);
  let entriesChanged = false;

  for (const key of affected) {
    if (input.options?.isKeyLocked?.(key) === true) continue;
    const wasPinned = overrides.has(key);
    const intent =
      input.options?.local === true ||
      (Object.hasOwn(overridePatch, key) ? overridePatch[key] : undefined);

    if (intent === true) {
      overrides.add(key);
    } else if (intent === false) {
      overrides.delete(key);
      if (touched.has(key)) {
        entries[key] = { value: readValue(settings, key), stamp: nextStamp() };
        entriesChanged = true;
      } else {
        const entry = getEntry(entries, key);
        const target =
          entry !== undefined ? entry.value : defaultValueFor(key, input.options?.defaults);
        if (!jsonEqual(readValue(settings, key), target)) {
          settings = applyValue(settings, key, target);
        }
      }
    } else {
      const base = getEntry(entries, key);
      const fleet = wasPinned
        ? applyServerSettingsPatch(
            applyValue(
              input.previousSettings,
              key,
              base === undefined ? defaultValueFor(key, input.options?.defaults) : base.value,
            ),
            input.patch,
          )
        : settings;
      entries[key] = { value: readValue(fleet, key), stamp: nextStamp() };
      entriesChanged = true;
      if (wasPinned) {
        settings = applyValue(settings, key, readValue(input.previousSettings, key));
      }
    }
  }

  settings = withLocalSync(settings, overrides);
  return entriesChanged ? { ...settings, syncedSettings: entries } : settings;
}

/**
 * Merges incoming LWW preference entries into `currentSettings.syncedSettings` and applies eligible
 * values, preserving local overrides, policy locks, and conflicting first-enrollment values.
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
  const overrides = new Set(
    input.currentSettings.settingsSyncLocal.overrides.filter(isSyncedServerSettingKey),
  );
  let nextSettings = input.currentSettings;
  let entriesChanged = false;

  for (const [key, incoming] of Object.entries(input.incomingEntries)) {
    if (!isSyncedServerSettingKey(key)) continue;
    const existing = getEntry(entries, key);
    if (existing !== undefined && compareEntries(incoming, existing) <= 0) continue;

    const decoded = decodeSyncedValue(key, incoming.value);
    if (Option.isNone(decoded)) continue;

    const locked = input.options?.isKeyLocked?.(key) === true;
    const localValue = readValue(nextSettings, key);
    const isEnrollmentCollision =
      !locked &&
      !overrides.has(key) &&
      incoming.stamp.envId !== input.selfEnvId &&
      existing !== undefined &&
      existing.stamp.ms === 0 &&
      existing.stamp.envId === input.selfEnvId &&
      !jsonEqual(localValue, decoded.value);

    entries[key] = { value: decoded.value, stamp: incoming.stamp };
    entriesChanged = true;

    if (isEnrollmentCollision) {
      overrides.add(key);
    } else if (!locked && !overrides.has(key) && !jsonEqual(localValue, decoded.value)) {
      nextSettings = applyValue(nextSettings, key, decoded.value);
    }
  }

  const withLocal = withLocalSync(nextSettings, overrides);
  if (!entriesChanged && withLocal === input.currentSettings) {
    return { settings: input.currentSettings, changed: false };
  }
  return {
    settings: entriesChanged ? { ...withLocal, syncedSettings: entries } : withLocal,
    changed: true,
  };
}
