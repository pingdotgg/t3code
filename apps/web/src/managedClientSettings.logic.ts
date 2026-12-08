import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  isManagedClientSettingPath,
  type ClientSettings,
  type ClientSettingsPatch,
  type ManagedPolicySummary,
} from "@t3tools/contracts";
import { isPlainRecord, setNestedPath } from "@t3tools/shared/managedPolicySettings";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);

const isExplicitlyPersistedKey = (
  persistedKeys: ReadonlySet<string> | undefined,
  path: string,
): boolean => {
  if (persistedKeys === undefined) return false;
  const head = path.split(".")[0];
  return persistedKeys.has(path) || (head !== undefined && persistedKeys.has(head));
};

/**
 * Resolve effective `ClientSettings`: built-in, then policy defaults for keys the user has not
 * saved, then the user's own values, then policy locks.
 */
export function applyManagedClientSettings(input: {
  readonly persisted: ClientSettings;
  readonly persistedKeys?: ReadonlySet<string> | undefined;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
}): ClientSettings {
  const { persisted, persistedKeys, policy } = input;
  const managedEntries = policy?.clientSettings;
  if (managedEntries === undefined || Object.keys(managedEntries).length === 0) {
    return persisted;
  }

  const builtInEncoded: unknown = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  let currentEncoded: unknown = encodeClientSettingsSync(persisted);
  let currentDecoded: ClientSettings = persisted;
  let changed = false;

  interface GroupedOverlay {
    readonly segments: ReadonlyArray<string>;
    readonly value: unknown;
    readonly locked: boolean;
  }

  // Group overlays by top-level key so related fields (e.g. a tagged union's `_tag` + dimensions)
  // validate together while a conflicting group still cannot discard unrelated locks.
  const groups = new Map<string, Array<GroupedOverlay>>();
  const addOverlay = (segments: ReadonlyArray<string>, value: unknown, locked: boolean) => {
    const head = segments[0];
    if (head === undefined) return;
    const list = groups.get(head);
    if (list === undefined) {
      groups.set(head, [{ segments, value, locked }]);
    } else {
      list.push({ segments, value, locked });
    }
  };

  for (const [path, setting] of Object.entries(managedEntries)) {
    if (setting.locked || isExplicitlyPersistedKey(persistedKeys, path)) continue;
    addOverlay(path.split("."), setting.value, false);
  }
  for (const [path, setting] of Object.entries(managedEntries)) {
    if (!setting.locked) continue;
    addOverlay(path.split("."), setting.value, true);
  }

  const tryApply = (base: unknown, entries: ReadonlyArray<GroupedOverlay>): boolean => {
    const candidate = entries.reduce<unknown>(
      (tree, entry) => setNestedPath(tree, entry.segments, entry.value),
      base,
    );
    const decoded = decodeClientSettingsExit(candidate);
    if (Exit.isSuccess(decoded)) {
      currentEncoded = candidate;
      currentDecoded = decoded.value;
      changed = true;
      return true;
    }
    return false;
  };

  for (const [head, entries] of groups) {
    if (tryApply(currentEncoded, entries)) continue;
    const lockedEntries = entries.filter((entry) => entry.locked);
    if (lockedEntries.length === 0) continue;
    if (
      isPlainRecord(builtInEncoded) &&
      tryApply(setNestedPath(currentEncoded, [head], builtInEncoded[head]), entries)
    ) {
      continue;
    }
    if (lockedEntries.length < entries.length) {
      if (tryApply(currentEncoded, lockedEntries)) continue;
      if (isPlainRecord(builtInEncoded)) {
        tryApply(setNestedPath(currentEncoded, [head], builtInEncoded[head]), lockedEntries);
      }
    }
  }

  return changed ? currentDecoded : persisted;
}

/** Drop locked client setting keys so user writes cannot override a locked policy value. */
export function filterUnlockedClientSettingsPatch(
  patch: ClientSettingsPatch,
  policy: ManagedPolicySummary | undefined,
): ClientSettingsPatch {
  if (policy?.clientSettings === undefined) return patch;
  const allowed: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!isManagedClientSettingPath(policy, key)) {
      allowed[key] = value;
    }
  }
  return allowed as ClientSettingsPatch;
}
