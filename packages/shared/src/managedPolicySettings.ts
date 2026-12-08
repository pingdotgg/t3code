import {
  ClientSettingsSchema,
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  isRuntimeModeAbove,
  ServerSettings,
  type ManagedPolicySetting,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

const encodeClientSettingsSync = Schema.encodeSync(ClientSettingsSchema);
const decodeClientSettingsExit = Schema.decodeUnknownExit(ClientSettingsSchema);
const encodeServerSettingsSync = Schema.encodeSync(ServerSettings);
const decodeServerSettingsExit = Schema.decodeUnknownExit(ServerSettings);

/** Per-project stores; admins lock the top-level key and the lock reaches every project. */
export const UNMANAGEABLE_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "projectSettingsOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
]);

/** Startup resolves OTLP endpoints before policy loads, so a policy cannot enforce them. */
export const ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS: ReadonlySet<string> = new Set([
  "observability",
]);

/** Legacy settings derived from another key on every write; manage the source key instead. */
export const DERIVED_SERVER_SETTING_KEYS: ReadonlyMap<string, string> = new Map([
  ["compactIdleThreads", "idleCompaction"],
]);

/** Settings another key overrides when set; locking the first requires locking the second. */
const OVERRIDDEN_BY_SERVER_SETTING_KEYS: ReadonlyArray<readonly [overridden: string, by: string]> =
  [["storageCleanup.worktree", "worktreeCleanup"]];

export interface ValidatedManagedSettingEntry {
  readonly path: string;
  readonly segments: ReadonlyArray<string>;
  readonly value: unknown;
}

export const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const getNestedPath = (tree: unknown, segments: ReadonlyArray<string>): unknown => {
  let current = tree;
  for (const segment of segments) {
    if (!isPlainRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
};

export const setNestedPath = (
  tree: unknown,
  segments: ReadonlyArray<string>,
  value: unknown,
): unknown => {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const record = isPlainRecord(tree) ? tree : {};
  return { ...record, [head]: setNestedPath(record[head], rest, value) };
};

const addsNestedKeys = (existing: unknown, value: unknown): boolean =>
  isPlainRecord(existing) &&
  isPlainRecord(value) &&
  Object.entries(value).some(([key, child]) =>
    Object.hasOwn(existing, key) ? addsNestedKeys(existing[key], child) : true,
  );

const jsonValuesEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => jsonValuesEqual(item, right[index]))
    );
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => Object.hasOwn(right, key) && jsonValuesEqual(left[key], right[key]))
  );
};

/**
 * Server-settings policy validator shared by managed hosts, the Plana policy service and its admin UI.
 * Enforces manageability, override pairs, nullable parents, round-trip types, credential hygiene,
 * record-adding defaults, and runtime-mode ceiling constraints.
 */
export function validateManagedServerSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
  maxRuntimeMode: RuntimeMode | undefined,
  options: {
    /** Whether `decoded` holds a plaintext credential, such as `mapSettingsSecrets` or `settingsHoldCredential` finds. */
    readonly hasCredential: (decoded: ServerSettings) => boolean;
  },
):
  | {
      readonly _tag: "Valid";
      readonly entries: Readonly<Record<string, ManagedPolicySetting>>;
      readonly defaults: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly locks: ReadonlyArray<ValidatedManagedSettingEntry>;
      readonly decoded: ServerSettings;
      readonly builtIn: unknown;
    }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const defaults: Array<ValidatedManagedSettingEntry> = [];
  const locks: Array<ValidatedManagedSettingEntry> = [];

  for (const [path, setting] of Object.entries(settings)) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ServerSettings.fields, head) || UNMANAGEABLE_SERVER_SETTING_KEYS.has(head)) {
      return { _tag: "Invalid", reason: `"${path}" is not a setting this version can manage` };
    }
    if (ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS.has(head)) {
      return {
        _tag: "Invalid",
        reason: `"${path}" is resolved at startup from each user's environment, settings file and desktop bootstrap input, which a policy cannot override`,
      };
    }
    const source = DERIVED_SERVER_SETTING_KEYS.get(head);
    if (source !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${head}" follows "${source}"; manage "${source}" instead`,
      };
    }
    (setting.locked ? locks : defaults).push({ path, segments, value: setting.value });
  }

  for (const lock of locks) {
    const unheld = OVERRIDDEN_BY_SERVER_SETTING_KEYS.find(
      ([overridden, by]) =>
        (lock.path.startsWith(overridden) || overridden.startsWith(`${lock.path}.`)) &&
        !locks.some((other) => other.path === by),
    );
    if (unheld !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" can be overridden by "${unheld[1]}"; lock "${unheld[1]}" too`,
      };
    }
    const [head, instanceId] = lock.segments;
    if (head === "providerInstances" && instanceId !== undefined && lock.segments.length > 2) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" is one field of a provider instance whose fields override each other; lock "providerInstances.${instanceId}" as a whole, or pin fields with limits.providers.instances`,
      };
    }
  }

  const builtIn = encodeServerSettingsSync(DEFAULT_SERVER_SETTINGS);
  const all = [...defaults, ...locks];
  if (all.length === 0) {
    return {
      _tag: "Valid",
      entries: settings,
      defaults,
      locks,
      decoded: DEFAULT_SERVER_SETTINGS,
      builtIn,
    };
  }

  const insideNullable = all.find((entry) =>
    entry.segments
      .slice(0, -1)
      .some((_, index) =>
        Exit.isSuccess(
          decodeServerSettingsExit(
            setNestedPath(builtIn, entry.segments.slice(0, index + 1), null),
          ),
        ),
      ),
  );
  if (insideNullable !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${insideNullable.path}" is inside a setting that can be empty; manage "${insideNullable.segments[0]}" as a whole`,
    };
  }

  const applied = all.reduce<unknown>(
    (tree, entry) => setNestedPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const decoded = decodeServerSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed setting has a value of the wrong type" };
  }
  const roundTrip = encodeServerSettingsSync(decoded.value);
  const lost = all.find(
    (entry) => !jsonValuesEqual(getNestedPath(roundTrip, entry.segments), entry.value),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${lost.path}" is not a setting this version can manage, or its value is invalid`,
    };
  }
  if (options.hasCredential(decoded.value)) {
    return {
      _tag: "Invalid",
      reason:
        "a managed setting holds a credential, which every user can read in the policy; deploy credentials another way",
    };
  }
  const addsEntry = defaults.find((entry) => {
    const existing = getNestedPath(builtIn, entry.segments);
    return existing === undefined
      ? entry.segments.length > 1
      : addsNestedKeys(existing, entry.value);
  });
  if (addsEntry !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${addsEntry.path}" adds entries users could not remove; lock it instead`,
    };
  }
  if (
    all.some((entry) => entry.path === "defaultRuntimeMode") &&
    isRuntimeModeAbove(decoded.value.defaultRuntimeMode, maxRuntimeMode)
  ) {
    return {
      _tag: "Invalid",
      reason: `"defaultRuntimeMode" is above "limits.maxRuntimeMode"`,
    };
  }
  return {
    _tag: "Valid",
    entries: settings,
    defaults,
    locks,
    decoded: decoded.value,
    builtIn,
  };
}

/**
 * Validate `clientSettings` against `ClientSettingsSchema` with a round-trip check so unknown
 * nested keys or wrong types fail policy validation instead of silently dropping on clients.
 */
export function validateManagedClientSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
):
  | { readonly _tag: "Valid"; readonly entries: Readonly<Record<string, ManagedPolicySetting>> }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const entries = Object.entries(settings);
  if (entries.length === 0) return { _tag: "Valid", entries: {} };

  const parsed: Array<{
    readonly path: string;
    readonly segments: ReadonlyArray<string>;
    readonly setting: ManagedPolicySetting;
  }> = [];

  for (const [path, setting] of entries) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"clientSettings.${path}" is not a settings path` };
    }
    if (!Object.hasOwn(ClientSettingsSchema.fields, head)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${path}" is not a client setting this version can manage`,
      };
    }
    parsed.push({ path, segments, setting });
  }

  const builtIn = encodeClientSettingsSync(DEFAULT_CLIENT_SETTINGS);
  const applied = parsed.reduce<unknown>(
    (tree, entry) => setNestedPath(tree, entry.segments, entry.setting.value),
    builtIn,
  );
  const decoded = decodeClientSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed client setting has a value of the wrong type" };
  }
  const roundTrip = encodeClientSettingsSync(decoded.value);
  const lost = parsed.find(
    (entry) => !jsonValuesEqual(getNestedPath(roundTrip, entry.segments), entry.setting.value),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"clientSettings.${lost.path}" is not a client setting this version can manage, or its value is invalid`,
    };
  }
  const lockedByHead = new Map<string, Array<(typeof parsed)[number]>>();
  for (const entry of parsed) {
    if (!entry.setting.locked) continue;
    const head = entry.segments[0];
    if (head === undefined) continue;
    const group = lockedByHead.get(head);
    if (group === undefined) {
      lockedByHead.set(head, [entry]);
    } else {
      group.push(entry);
    }
  }
  for (const [head, group] of lockedByHead) {
    if (!group.some((entry) => entry.segments.length > 1)) continue;
    const lockedApplied = group.reduce<unknown>(
      (tree, entry) => setNestedPath(tree, entry.segments, entry.setting.value),
      builtIn,
    );
    const lockedDecoded = decodeClientSettingsExit(lockedApplied);
    if (Exit.isFailure(lockedDecoded)) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
    const lockedRoundTrip = encodeClientSettingsSync(lockedDecoded.value);
    const dropped = group.find(
      (entry) =>
        !jsonValuesEqual(getNestedPath(lockedRoundTrip, entry.segments), entry.setting.value),
    );
    if (dropped !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"clientSettings.${head}" locks nested fields that depend on unlocked siblings; lock the required fields or "${head}" as a whole`,
      };
    }
  }
  return { _tag: "Valid", entries: settings };
}
