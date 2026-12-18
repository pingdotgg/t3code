import {
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  isRuntimeModeAbove,
  type ManagedPolicySetting,
  ModelSelection,
  ProjectSettingsOverrides,
  type RuntimeMode,
  ServerSettings,
  withIdleCompaction,
} from "@t3tools/contracts";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { mapSettingsSecrets } from "../settingsSecrets.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodeSettingsExit = Schema.decodeUnknownExit(ServerSettings);
const decodeModelSelectionExit = Schema.decodeUnknownExit(ModelSelection);

/** Project overrides mirror these top-level keys, so a lock on one applies inside each project. */
const PROJECT_OVERRIDE_KEYS: ReadonlySet<string> = new Set(
  Object.keys(ProjectSettingsOverrides.fields),
);
/** Per-project stores; admins lock the top-level key and the lock reaches every project. */
const UNMANAGEABLE_KEYS: ReadonlySet<string> = new Set([
  "projectSettingsOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectAutoPullOverrides",
  "projectScriptOverrides",
]);

/**
 * Startup resolves OTLP endpoints from the settings file and desktop bootstrap input before the policy
 * loads, and the user's OTLP environment variables outrank them, so a managed value would look
 * enforced without being.
 */
const ENVIRONMENT_OVERRIDDEN_KEYS: ReadonlySet<string> = new Set(["observability"]);

/** Legacy settings the server derives from another on every write; manage that one instead. */
const DERIVED_FROM: ReadonlyMap<string, string> = new Map([
  ["compactIdleThreads", "idleCompaction"],
]);

/**
 * Settings another one overrides when it is set: `worktreeCleanup`, also per project, wins over
 * the worktree rules in `storageCleanup`. A lock on the first alone would look enforced without
 * being, so the second must be locked too.
 */
const OVERRIDDEN_BY: ReadonlyArray<readonly [overridden: string, by: string]> = [
  ["storageCleanup.worktree", "worktreeCleanup"],
];

type Segments = ReadonlyArray<string>;

/**
 * The server derives the legacy switch from `idleCompaction` on every write, and shipped clients
 * still read it, so values the policy sets carry the matching switch.
 */
const syncIdleCompaction = (settings: ServerSettings): ServerSettings =>
  settings.idleCompaction === undefined
    ? settings
    : withIdleCompaction(settings, settings.idleCompaction);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const getPath = (tree: unknown, segments: Segments): unknown => {
  let current = tree;
  for (const segment of segments) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
};

const setPath = (tree: unknown, segments: Segments, value: unknown): unknown => {
  const [head, ...rest] = segments;
  if (head === undefined) return value;
  const record = isRecord(tree) ? tree : {};
  if (value === undefined && rest.length === 0) {
    const { [head]: _removed, ...remaining } = record;
    return remaining;
  }
  return { ...record, [head]: setPath(record[head], rest, value) };
};

/**
 * Top-level settings replaced whole rather than merged or stripped key-by-key, including nullable
 * unions and structs that start empty so a host default or managed policy can set them as a unit.
 */
export const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "fallbackModelSelection",
  "fallbackModelSelections",
  "pullRequestMergeMethod",
  ...Object.entries(DEFAULT_SERVER_SETTINGS).flatMap(([key, value]) =>
    value === null ? [key] : [],
  ),
]);

/**
 * Fills keys `target` lacks from `defaults`, recursing into objects except conflicting unions
 * or complete `ModelSelection` objects (so one provider's model options never leak into another).
 */
const fillMissing = (target: unknown, defaults: unknown, depth = 0): unknown => {
  if (!isRecord(target) || !isRecord(defaults)) return target;
  const next: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(defaults)) {
    if (key in target && target[key] !== undefined) {
      const targetValue = target[key];
      const keepTargetWhole =
        (depth === 0 && key === "worktreeCleanup") ||
        (isRecord(targetValue) &&
          isRecord(value) &&
          (("mode" in targetValue && "mode" in value && targetValue.mode !== value.mode) ||
            (Exit.isSuccess(decodeModelSelectionExit(targetValue)) &&
              Exit.isSuccess(decodeModelSelectionExit(value)))));
      next[key] = keepTargetWhole ? targetValue : fillMissing(targetValue, value, depth + 1);
    } else {
      next[key] = value;
    }
  }
  return next;
};

const jsonEqual = (left: unknown, right: unknown): boolean => {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((item, index) => jsonEqual(item, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) return false;
  const leftKeys = Object.keys(left).filter((key) => left[key] !== undefined);
  const rightKeys = Object.keys(right).filter((key) => right[key] !== undefined);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((key) => jsonEqual(left[key], right[key]))
  );
};

/**
 * Whether `value` agrees with a lock on every key it holds. Patches and project overrides carry
 * only some of a locked object's keys, such as `{ enabled }` for a provider instance.
 */
const matchesLock = (value: unknown, lock: unknown): boolean =>
  isRecord(value) && isRecord(lock)
    ? Object.entries(value).every(
        ([key, child]) => child === undefined || matchesLock(child, lock[key]),
      )
    : jsonEqual(value, lock);

/**
 * Whether `readBack` holds everything `written` does. It can hold more: the decoder fills the
 * fields an object leaves out, such as one a later version added.
 */
const survivesRoundTrip = (written: unknown, readBack: unknown): boolean => {
  if (Array.isArray(written) && Array.isArray(readBack)) {
    return (
      written.length === readBack.length &&
      written.every((item, index) => survivesRoundTrip(item, readBack[index]))
    );
  }
  return isRecord(written) && isRecord(readBack)
    ? Object.entries(written).every(
        ([key, child]) => child === undefined || survivesRoundTrip(child, readBack[key]),
      )
    : jsonEqual(written, readBack);
};

/** Whether `value` holds a key `existing` does not, at any depth. */
const addsKeys = (existing: unknown, value: unknown): boolean =>
  isRecord(existing) &&
  isRecord(value) &&
  Object.entries(value).some(([key, child]) =>
    key in existing ? addsKeys(existing[key], child) : true,
  );

/**
 * How a policy's `settings` shape the server's settings. Policy values are never written to
 * the user's settings file: defaults fill keys the file leaves out, and locks are laid over the
 * result on every read, so removing the policy brings the user's own settings back.
 */
export interface ManagedSettings {
  /** Fill policy defaults into a parsed settings file before it is decoded. */
  readonly withDefaults: (persisted: unknown) => unknown;
  /** Built-in defaults with the policy's defaults applied; the settings file omits values equal to these. */
  readonly defaults: ServerSettings;
  /** Encoded default entries carried by this layer, applied onto built-in defaults when composing layers. */
  readonly defaultEntries: ReadonlyArray<Entry>;
  /**
   * Lay locked values over settings, including inside each project's overrides, and lower
   * default runtime modes above the policy's ceiling to it.
   */
  readonly applyLocks: (settings: ServerSettings) => ServerSettings;
  /**
   * Vet a write from `current` to `next`. It is refused when it tries to move a locked path off
   * its locked value, whether set in `patch` or changed by another route such as a legacy patch
   * key. An allowed write keeps the user's stored values at locked paths, so a client re-sending
   * the locked value does not overwrite what applies once the policy is gone.
   */
  readonly vetWrite: (
    current: ServerSettings,
    next: ServerSettings,
    patch: unknown,
  ) =>
    | { readonly _tag: "Allowed"; readonly settings: ServerSettings }
    | { readonly _tag: "Locked"; readonly path: string };
  readonly lockedPaths: ReadonlyArray<string>;
  /**
   * Put back into a stripped settings file the values `stored`, the file before this write, held
   * at or under paths the policy defaults: equal to the policy's default, they are still the
   * user's choice. A key `isAtomic` names comes back whole or not at all. Undefined without
   * policy defaults, so writers can skip reading the file.
   */
  readonly keepStored:
    | ((
        stripped: unknown,
        settings: ServerSettings,
        stored: unknown,
        isAtomic: (key: string) => boolean,
      ) => unknown)
    | undefined;
}

export const unmanagedSettings: ManagedSettings = {
  keepStored: undefined,
  withDefaults: (persisted) => persisted,
  defaults: DEFAULT_SERVER_SETTINGS,
  defaultEntries: [],
  applyLocks: (settings) => settings,
  vetWrite: (_current, next) => ({ _tag: "Allowed", settings: next }),
  lockedPaths: [],
};

/**
 * Build the sparse encoded defaults tree from `entries`, materializing complete objects from
 * `applied` for touched top-level atomic keys so a sparse default (such as
 * `textGenerationModelSelection.model`) never injects an incomplete object into `settings.json`.
 */
const buildDefaultsTree = (
  entries: ReadonlyArray<Entry>,
  applied: unknown,
): Record<string, unknown> => {
  const tree = entries.reduce<unknown>(
    (current, entry) => setPath(current, entry.segments, entry.value),
    {},
  );
  const record = isRecord(tree) ? { ...tree } : {};
  for (const key of Object.keys(record)) {
    if (ATOMIC_SETTINGS_KEYS.has(key)) {
      const fullValue = getPath(applied, [key]);
      if (fullValue !== undefined) {
        record[key] = fullValue;
      }
    }
  }
  return record;
};

/**
 * Drop defaults whose legacy key is already present in `persisted`, so an older settings file's
 * choice in the legacy key is not overridden by a default for the replacement key.
 */
const withoutLegacyChoicesFor = (
  persisted: unknown,
  defaultsTree: Record<string, unknown>,
): Record<string, unknown> => {
  if (!isRecord(persisted)) return defaultsTree;
  const kept = { ...defaultsTree };
  for (const [legacy, source] of DERIVED_FROM) {
    if (persisted[legacy] !== undefined && persisted[source] === undefined) delete kept[source];
  }
  return kept;
};

/**
 * Layer a defaults-only base (such as host-level `settings-defaults.json`) underneath an overlay
 * (such as an enterprise `ManagedPolicy`). Precedence is:
 * built-in defaults < base defaults < overlay defaults < persisted settings.json < overlay locks.
 */
export function composeManagedSettings(
  base: ManagedSettings,
  overlay: ManagedSettings,
): ManagedSettings {
  if (base === unmanagedSettings) return overlay;
  if (overlay === unmanagedSettings) return base;

  const builtIn = encodeSettings(DEFAULT_SERVER_SETTINGS);
  const combinedEntries = [...base.defaultEntries, ...overlay.defaultEntries];
  const applied = combinedEntries.reduce<unknown>(
    (tree, entry) => setPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const decoded = decodeSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return overlay;
  }
  // Build one defaults tree from `combinedEntries` so missing and empty `{}` settings files agree.
  const composedDefaultsTree = buildDefaultsTree(combinedEntries, applied);

  const keepStored: ManagedSettings["keepStored"] =
    overlay.keepStored === undefined
      ? base.keepStored
      : base.keepStored === undefined
        ? overlay.keepStored
        : (stripped, settings, stored, isAtomic) =>
            base.keepStored!(
              overlay.keepStored!(stripped, settings, stored, isAtomic),
              settings,
              stored,
              isAtomic,
            );

  return {
    keepStored,
    withDefaults: (persisted) =>
      fillMissing(persisted, withoutLegacyChoicesFor(persisted, composedDefaultsTree)),
    defaults: syncIdleCompaction(decoded.value),
    defaultEntries: combinedEntries,
    applyLocks: overlay.applyLocks,
    vetWrite: overlay.vetWrite,
    lockedPaths: overlay.lockedPaths,
  };
}

interface Entry {
  readonly path: string;
  readonly segments: Segments;
  /** As written in the policy, the encoded form. */
  readonly value: unknown;
}

interface Lock extends Entry {
  /** The policy's value with the fields the decoder filled in, as a full write stores it. */
  readonly value: unknown;
  /** The decoded form, which is what patches carry. */
  readonly decodedValue: unknown;
}

/** Locked paths as stored in the top level and in each project's overrides of `encoded`. */
const lockTargets = (encoded: unknown, entry: Entry): ReadonlyArray<Segments> => {
  const [head] = entry.segments;
  if (head === undefined || !PROJECT_OVERRIDE_KEYS.has(head)) return [entry.segments];
  const projects = getPath(encoded, ["projectSettingsOverrides"]);
  const projectTargets = isRecord(projects)
    ? Object.entries(projects)
        .filter(([, overrides]) => isRecord(overrides) && overrides[head] !== undefined)
        .map(([projectId]) => ["projectSettingsOverrides", projectId, ...entry.segments])
    : [];
  return [entry.segments, ...projectTargets];
};

/**
 * A user's stored default runtime mode can sit above a ceiling deployed after it was chosen, and
 * the built-in default is the broadest mode. Every new thread would then be refused, so the
 * effective default is the ceiling instead. The stored value is untouched and returns with the
 * policy's removal; existing threads keep their modes and are refused turns instead.
 */
const clampDefaultRuntimeModes = (
  settings: ServerSettings,
  ceiling: RuntimeMode,
): ServerSettings => {
  const projectsAbove = Object.entries(settings.projectSettingsOverrides).filter(
    ([, overrides]) =>
      overrides.defaultRuntimeMode !== undefined &&
      isRuntimeModeAbove(overrides.defaultRuntimeMode, ceiling),
  );
  if (!isRuntimeModeAbove(settings.defaultRuntimeMode, ceiling) && projectsAbove.length === 0) {
    return settings;
  }
  return {
    ...settings,
    defaultRuntimeMode: isRuntimeModeAbove(settings.defaultRuntimeMode, ceiling)
      ? ceiling
      : settings.defaultRuntimeMode,
    projectSettingsOverrides: {
      ...settings.projectSettingsOverrides,
      ...Object.fromEntries(
        projectsAbove.map(([projectId, overrides]) => [
          projectId,
          { ...overrides, defaultRuntimeMode: ceiling },
        ]),
      ),
    },
  };
};

/**
 * Every path a policy can manage, with its built-in default. Fields come from the schema, since
 * optional ones have no default to find; keys from the default cover records.
 */
export function listManageableSettings() {
  const builtIn = encodeSettings(DEFAULT_SERVER_SETTINGS);
  const leaves = (
    path: string,
    value: unknown,
    ast: SchemaAST.AST | undefined,
  ): ReadonlyArray<readonly [string, unknown]> => {
    const fields = new Map(
      ast !== undefined && SchemaAST.isObjects(ast)
        ? ast.propertySignatures.map(({ name, type }) => [String(name), type])
        : [],
    );
    const children = isRecord(value) ? value : {};
    const keys = new Set([...fields.keys(), ...Object.keys(children)]);
    return keys.size > 0
      ? [...keys].flatMap((key) => leaves(`${path}.${key}`, children[key], fields.get(key)))
      : [[path, value]];
  };
  return Object.entries(ServerSettings.fields)
    .filter(
      ([key]) =>
        !UNMANAGEABLE_KEYS.has(key) &&
        !ENVIRONMENT_OVERRIDDEN_KEYS.has(key) &&
        !DERIVED_FROM.has(key),
    )
    .flatMap(([key, field]) => leaves(key, getPath(builtIn, [key]), field.ast))
    .toSorted(([left], [right]) => left.localeCompare(right));
}

/** Build the overlay for a policy's settings, or describe the first entry this build cannot apply. */
export function makeManagedSettings(
  settings: Readonly<Record<string, ManagedPolicySetting>>,
  maxRuntimeMode?: RuntimeMode,
):
  | { readonly _tag: "Valid"; readonly settings: ManagedSettings }
  | { readonly _tag: "Invalid"; readonly reason: string } {
  const defaults: Entry[] = [];
  const locks: Entry[] = [];
  for (const [path, setting] of Object.entries(settings)) {
    const segments = path.split(".");
    const [head] = segments;
    if (head === undefined || segments.some((segment) => segment.length === 0)) {
      return { _tag: "Invalid", reason: `"${path}" is not a settings path` };
    }
    if (!(head in ServerSettings.fields) || UNMANAGEABLE_KEYS.has(head)) {
      return { _tag: "Invalid", reason: `"${path}" is not a setting this version can manage` };
    }
    if (ENVIRONMENT_OVERRIDDEN_KEYS.has(head)) {
      return {
        _tag: "Invalid",
        reason: `"${path}" is resolved at startup from each user's environment, settings file and desktop bootstrap input, which a policy cannot override`,
      };
    }
    const source = DERIVED_FROM.get(head);
    if (source !== undefined) {
      return {
        _tag: "Invalid",
        reason: `"${head}" follows "${source}"; manage "${source}" instead`,
      };
    }
    (setting.locked ? locks : defaults).push({ path, segments, value: setting.value });
  }

  for (const lock of locks) {
    const unheld = OVERRIDDEN_BY.find(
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
    // An instance's fields override each other: a variable replaces launch arguments, a home
    // path rewrites a home variable, and a setup mode brings its own runtime.
    const [head, instanceId] = lock.segments;
    if (head === "providerInstances" && instanceId !== undefined && lock.segments.length > 2) {
      return {
        _tag: "Invalid",
        reason: `"${lock.path}" is one field of a provider instance whose fields override each other; lock "providerInstances.${instanceId}" as a whole, or pin fields with limits.providers.instances`,
      };
    }
  }

  // Apply every entry to the built-in defaults at once, and read each value back: a typo in a
  // nested key or a value of the wrong type does not survive the round trip. A field the policy
  // leaves out of an object is not a failure, or each field a new version adds would stop the
  // server for every policy written before it.
  const builtIn = encodeSettings(DEFAULT_SERVER_SETTINGS);
  const all = [...defaults, ...locks];
  // A user's stored null would leave a nested lock building a partial object, so lock the whole
  // setting instead.
  const insideNullable = all.find((entry) =>
    entry.segments
      .slice(0, -1)
      .some((_, index) =>
        Exit.isSuccess(
          decodeSettingsExit(setPath(builtIn, entry.segments.slice(0, index + 1), null)),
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
    (tree, entry) => setPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const decoded = decodeSettingsExit(applied);
  if (Exit.isFailure(decoded)) {
    return { _tag: "Invalid", reason: "a managed setting has a value of the wrong type" };
  }
  const roundTrip = encodeSettings(decoded.value);
  const lost = all.find(
    (entry) => !survivesRoundTrip(entry.value, getPath(roundTrip, entry.segments)),
  );
  if (lost !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${lost.path}" is not a setting this version can manage, or its value is invalid`,
    };
  }
  // The server moves a credential it finds in settings into the user's secret store, where a
  // policy's would outlive the policy. Built-in defaults hold none, so any found is the policy's.
  let holdsCredential = false;
  mapSettingsSecrets(decoded.value, (secret) => {
    if (secret.sensitive && !secret.redacted && secret.value.length > 0) holdsCredential = true;
    return secret;
  });
  if (holdsCredential) {
    return {
      _tag: "Invalid",
      reason:
        "a managed setting holds a credential, which every user can read in the policy; deploy credentials another way",
    };
  }
  // Defaults fill in what the file leaves out, so an entry a default adds to a record such as
  // `providerInstances` would come back each time the user removed it.
  const addsEntry = defaults.find((entry) => {
    const existing = getPath(builtIn, entry.segments);
    return existing === undefined ? entry.segments.length > 1 : addsKeys(existing, entry.value);
  });
  if (addsEntry !== undefined) {
    return {
      _tag: "Invalid",
      reason: `"${addsEntry.path}" adds entries users could not remove; lock it instead`,
    };
  }
  // A managed default above the ceiling would start every thread in a mode the policy refuses.
  if (
    all.some((entry) => entry.path === "defaultRuntimeMode") &&
    isRuntimeModeAbove(decoded.value.defaultRuntimeMode, maxRuntimeMode)
  ) {
    return {
      _tag: "Invalid",
      reason: `"defaultRuntimeMode" is above "limits.maxRuntimeMode"`,
    };
  }

  const appliedDefaults = defaults.reduce<unknown>(
    (tree, entry) => setPath(tree, entry.segments, entry.value),
    builtIn,
  );
  const defaultsTree = buildDefaultsTree(defaults, appliedDefaults);
  const lockEntries: ReadonlyArray<Lock> = locks.map((entry) => ({
    ...entry,
    value: getPath(roundTrip, entry.segments),
    decodedValue: getPath(decoded.value, entry.segments),
  }));
  const lockedPaths = locks.map((entry) => entry.path);
  const idleCompactionLocked = lockedPaths.includes("idleCompaction");
  const lockCache = new WeakMap<ServerSettings, ServerSettings>();

  const applyLocks = (current: ServerSettings): ServerSettings => {
    if (locks.length === 0 && maxRuntimeMode === undefined) return current;
    const cached = lockCache.get(current);
    if (cached !== undefined) return cached;
    const locked =
      locks.length === 0
        ? current
        : // Validated against the built-in defaults above, so a failure here is a bug, not bad input.
          decodeSettings(
            locks.reduce<unknown>(
              (tree, entry) =>
                lockTargets(tree, entry).reduce<unknown>(
                  (next, target) => setPath(next, target, entry.value),
                  tree,
                ),
              encodeSettings(current),
            ),
          );
    const derived = idleCompactionLocked ? syncIdleCompaction(locked) : locked;
    const result =
      maxRuntimeMode === undefined ? derived : clampDefaultRuntimeModes(derived, maxRuntimeMode);
    lockCache.set(current, result);
    return result;
  };

  const vetWrite: ManagedSettings["vetWrite"] = (current, next, patch) => {
    if (locks.length === 0) return { _tag: "Allowed", settings: next };
    const before = encodeSettings(current);
    const after = encodeSettings(next);
    const changed = lockEntries.find(
      (entry) =>
        // Re-sending a stored value the lock overrides changes nothing on disk, but it is still
        // an attempt to change what the user sees.
        lockTargets(patch, entry).some((target) => {
          const value = getPath(patch, target);
          return value !== undefined && !matchesLock(value, entry.decodedValue);
        }) ||
        lockTargets(after, entry).some((target) => {
          const value = getPath(after, target);
          // Removing a project's override of a locked key is harmless; the lock applies either way.
          return (
            value !== undefined &&
            !jsonEqual(value, getPath(before, target)) &&
            !matchesLock(value, entry.value)
          );
        }),
    );
    if (changed !== undefined) return { _tag: "Locked", path: changed.path };
    const kept = locks.reduce<unknown>(
      (tree, entry) =>
        lockTargets(tree, entry).reduce<unknown>((result, target) => {
          // A parent the write adds holds the locked value already; removing only the locked key
          // inside it would leave a partial object.
          const added = target
            .slice(0, -1)
            .some((_, index) => getPath(before, target.slice(0, index + 1)) === undefined);
          return added ? result : setPath(result, target, getPath(before, target));
        }, tree),
      after,
    );
    return { _tag: "Allowed", settings: decodeSettings(kept) };
  };

  // The paths keepStored puts back: each default, cut at an atomic setting, and the legacy key a
  // defaulted setting replaced, which an older file holds the user's choice in.
  const restoredPaths = (isAtomic: (key: string) => boolean): ReadonlyArray<Segments> => [
    ...defaults.map((entry) => {
      const atomicAt = entry.segments.findIndex(isAtomic);
      return atomicAt === -1 ? entry.segments : entry.segments.slice(0, atomicAt + 1);
    }),
    ...[...DERIVED_FROM]
      .filter(([, source]) => defaults.some((entry) => entry.path === source))
      .map(([legacy]) => [legacy]),
  ];

  const keepStored: ManagedSettings["keepStored"] =
    defaults.length === 0
      ? undefined
      : (stripped, settings, stored, isAtomic) => {
          const encoded = encodeSettings(settings);
          const legacyKeyFor = (segments: Segments): string | undefined => {
            if (segments.length !== 1) return undefined;
            for (const [legacy, source] of DERIVED_FROM) {
              if (source === segments[0]) return legacy;
            }
            return undefined;
          };
          // Normalize one top-level key at a time so an unrelated legacy key in `stored`
          // (such as retired `responseStreamingMode: "token"`) cannot fail decoding this field.
          const normalizedStoredField = (topKey: string, legacyKey?: string): unknown => {
            if (!isRecord(stored)) return undefined;
            const probe: Record<string, unknown> = {};
            if (stored[topKey] !== undefined) probe[topKey] = stored[topKey];
            if (legacyKey !== undefined && stored[legacyKey] !== undefined) {
              probe[legacyKey] = stored[legacyKey];
            }
            if (Object.keys(probe).length === 0) return undefined;
            const decodedField = decodeSettingsExit(probe);
            if (Exit.isFailure(decodedField)) return undefined;
            const normalized = withIdleCompaction(
              decodedField.value,
              globalIdleCompaction(decodedField.value),
            );
            return encodeSettings(normalized);
          };
          const restore = (tree: unknown, segments: Segments): unknown => {
            const previous = getPath(stored, segments);
            const legacyKey = previous === undefined ? legacyKeyFor(segments) : undefined;
            const hasLegacyStored =
              legacyKey !== undefined && getPath(stored, [legacyKey]) !== undefined;
            if (previous === undefined && !hasLegacyStored) return tree;
            if (previous !== undefined && isRecord(previous) && !isAtomic(segments.at(-1) ?? "")) {
              return Object.keys(previous).reduce<unknown>(
                (next, key) => restore(next, [...segments, key]),
                tree,
              );
            }
            if (getPath(tree, segments) !== undefined) return tree;
            const currentEncoded = getPath(encoded, segments);
            const matchesDirect = previous !== undefined && jsonEqual(previous, currentEncoded);
            const [topKey] = segments;
            const normalized =
              !matchesDirect && topKey !== undefined
                ? normalizedStoredField(topKey, legacyKey)
                : undefined;
            const matchesNormalized =
              normalized !== undefined && jsonEqual(getPath(normalized, segments), currentEncoded);
            return matchesDirect || matchesNormalized
              ? setPath(tree, segments, getPath(settings, segments))
              : tree;
          };
          // A default inside an atomic setting restores that whole setting, never part of it.
          return restoredPaths(isAtomic).reduce<unknown>(restore, stripped);
        };

  return {
    _tag: "Valid",
    settings: {
      keepStored,
      withDefaults: (persisted) =>
        fillMissing(persisted, withoutLegacyChoicesFor(persisted, defaultsTree)),
      defaults: syncIdleCompaction(decodeSettings(appliedDefaults)),
      defaultEntries: defaults,
      applyLocks,
      vetWrite,
      lockedPaths,
    },
  };
}
