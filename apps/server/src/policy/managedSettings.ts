import {
  DEFAULT_SERVER_SETTINGS,
  isRuntimeModeAbove,
  type ManagedPolicySetting,
  ProjectSettingsOverrides,
  type RuntimeMode,
  ServerSettings,
  withIdleCompaction,
} from "@t3tools/contracts";
import {
  DERIVED_SERVER_SETTING_KEYS,
  ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS,
  UNMANAGEABLE_SERVER_SETTING_KEYS,
  validateManagedServerSettings,
  type ValidatedManagedSettingEntry,
} from "@t3tools/shared/managedPolicySettings";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import { mapSettingsSecrets } from "../settingsSecrets.ts";

const encodeSettings = Schema.encodeSync(ServerSettings);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);

/** Project overrides mirror these top-level keys, so a lock on one applies inside each project. */
const PROJECT_OVERRIDE_KEYS: ReadonlySet<string> = new Set(
  Object.keys(ProjectSettingsOverrides.fields),
);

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

/** Fills keys `target` lacks from `defaults`, recursing into objects both sides hold. */
const fillMissing = (target: unknown, defaults: unknown): unknown => {
  if (!isRecord(target) || !isRecord(defaults)) return target;
  const next: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(defaults)) {
    next[key] = key in target ? fillMissing(target[key], value) : value;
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
 * How a policy's `settings` shape the server's settings. Policy values are never written to
 * the user's settings file: defaults fill keys the file leaves out, and locks are laid over the
 * result on every read, so removing the policy brings the user's own settings back.
 */
export interface ManagedSettings {
  /** Fill policy defaults into a parsed settings file before it is decoded. */
  readonly withDefaults: (persisted: unknown) => unknown;
  /** Built-in defaults with the policy's defaults applied; the settings file omits values equal to these. */
  readonly defaults: ServerSettings;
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
  applyLocks: (settings) => settings,
  vetWrite: (_current, next) => ({ _tag: "Allowed", settings: next }),
  lockedPaths: [],
};

type Entry = ValidatedManagedSettingEntry;

interface Lock extends Entry {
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
        !UNMANAGEABLE_SERVER_SETTING_KEYS.has(key) &&
        !ENVIRONMENT_OVERRIDDEN_SERVER_SETTING_KEYS.has(key) &&
        !DERIVED_SERVER_SETTING_KEYS.has(key),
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
  const validated = validateManagedServerSettings(settings, maxRuntimeMode, {
    hasCredential: (decoded) => {
      let holdsCredential = false;
      mapSettingsSecrets(decoded, (secret) => {
        if (secret.sensitive && !secret.redacted && secret.value.length > 0) holdsCredential = true;
        return secret;
      });
      return holdsCredential;
    },
  });
  if (validated._tag === "Invalid") return validated;
  const { defaults, locks, decoded, builtIn } = validated;

  const defaultsTree = defaults.reduce<unknown>(
    (tree, entry) => setPath(tree, entry.segments, entry.value),
    {},
  );
  const lockEntries: ReadonlyArray<Lock> = locks.map((entry) => ({
    ...entry,
    decodedValue: getPath(decoded, entry.segments),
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

  // A file from before a setting replaced its legacy key holds the user's choice in that key, which
  // a default for the new setting would otherwise override.
  const withoutLegacyChoices = (persisted: unknown): unknown => {
    if (!isRecord(persisted) || !isRecord(defaultsTree)) return defaultsTree;
    const kept = { ...defaultsTree };
    for (const [legacy, source] of DERIVED_SERVER_SETTING_KEYS) {
      if (persisted[legacy] !== undefined && persisted[source] === undefined) delete kept[source];
    }
    return kept;
  };

  // The paths keepStored puts back: each default, cut at an atomic setting, and the legacy key a
  // defaulted setting replaced, which an older file holds the user's choice in.
  const restoredPaths = (isAtomic: (key: string) => boolean): ReadonlyArray<Segments> => [
    ...defaults.map((entry) => {
      const atomicAt = entry.segments.findIndex(isAtomic);
      return atomicAt === -1 ? entry.segments : entry.segments.slice(0, atomicAt + 1);
    }),
    ...[...DERIVED_SERVER_SETTING_KEYS]
      .filter(([, source]) => defaults.some((entry) => entry.path === source))
      .map(([legacy]) => [legacy]),
  ];

  const keepStored: ManagedSettings["keepStored"] =
    defaults.length === 0
      ? undefined
      : (stripped, settings, stored, isAtomic) => {
          const encoded = encodeSettings(settings);
          const restore = (tree: unknown, segments: Segments): unknown => {
            const previous = getPath(stored, segments);
            if (previous === undefined) return tree;
            if (isRecord(previous) && !isAtomic(segments.at(-1) ?? "")) {
              return Object.keys(previous).reduce<unknown>(
                (next, key) => restore(next, [...segments, key]),
                tree,
              );
            }
            return getPath(tree, segments) === undefined &&
              jsonEqual(previous, getPath(encoded, segments))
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
      withDefaults: (persisted) => fillMissing(persisted, withoutLegacyChoices(persisted)),
      defaults: syncIdleCompaction(
        decodeSettings(
          defaults.reduce<unknown>(
            (tree, entry) => setPath(tree, entry.segments, entry.value),
            builtIn,
          ),
        ),
      ),
      applyLocks,
      vetWrite,
      lockedPaths,
    },
  };
}
