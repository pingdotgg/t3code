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

const getNestedPath = (tree: unknown, segments: ReadonlyArray<string>): unknown => {
  let current = tree;
  for (const segment of segments) {
    if (!isPlainRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
};

const jsonEquals = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => jsonEquals(item, right[index]))
    );
  }
  if (isPlainRecord(left) && isPlainRecord(right)) {
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) return false;
    return leftKeys.every((key) => Object.hasOwn(right, key) && jsonEquals(left[key], right[key]));
  }
  return false;
};

/**
 * Resolve effective `ClientSettings`: built-in, then policy defaults for keys still at the
 * built-in default, then the user's own values, then policy locks.
 */
export function applyManagedClientSettings(input: {
  readonly persisted: ClientSettings;
  readonly policy: Pick<ManagedPolicySummary, "clientSettings"> | undefined;
}): ClientSettings {
  const { persisted, policy } = input;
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
    groups.set(head, [...(groups.get(head) ?? []), { segments, value, locked }]);
  };

  for (const [path, setting] of Object.entries(managedEntries)) {
    if (setting.locked) continue;
    const segments = path.split(".");
    if (
      !jsonEquals(getNestedPath(currentEncoded, segments), getNestedPath(builtInEncoded, segments))
    ) {
      continue;
    }
    addOverlay(segments, setting.value, false);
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
  return Object.fromEntries(
    Object.entries(patch).filter(([key]) => !isManagedClientSettingPath(policy, key)),
  ) as ClientSettingsPatch;
}
