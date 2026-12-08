/**
 * Host-level settings defaults (`settings-defaults.json`, outside `userdata/`).
 * Never locks UI edits and degrades to built-in defaults with a warning when invalid.
 */
import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicySetting,
  ServerSettings,
} from "@t3tools/contracts";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import * as ManagedSettings from "./policy/managedSettings.ts";

const encodeServerSettings = Schema.encodeSync(ServerSettings);
const decodeLenientJsonExit = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));

const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Server-maintained flags, migration sentinels, and nullable collections that a host defaults
 * file must not set (either because they skip one-time migrations or add unremovable records).
 */
const HOST_DEFAULT_DISALLOWED_KEYS: ReadonlySet<string> = new Set([
  "projectSettingsFolded",
  "providerDisplayNamesMigrated",
  "previousWorktreesDirectories",
  "homes",
  "defaultThemeSetAt",
  "defaultAppearanceSetAt",
  "deviceOnboardingCompleted",
  "githubStarPromptDismissed",
  "favorites",
  "providerModelPreferences",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Reject prototype-pollution keys anywhere in the parsed JSON, including inside atomic values. */
const findForbiddenKey = (value: unknown): string | undefined => {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findForbiddenKey(item);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) return key;
    const found = findForbiddenKey(child);
    if (found !== undefined) return found;
  }
  return undefined;
};

export interface LoadedHostSettingsDefaults {
  readonly settings: ManagedSettings.ManagedSettings;
  readonly paths: ReadonlyArray<string>;
}

const EMPTY_HOST_SETTINGS_DEFAULTS: LoadedHostSettingsDefaults = {
  settings: ManagedSettings.unmanagedSettings,
  paths: [],
};

export type ParseHostSettingsDefaultsResult =
  | {
      readonly _tag: "Valid";
      readonly settings: ManagedSettings.ManagedSettings;
      readonly paths: ReadonlyArray<string>;
    }
  | { readonly _tag: "Invalid"; readonly reason: string };

/**
 * Parse a sparse `ServerSettings` JSON object into an unlocked `ManagedSettings` defaults overlay.
 * Validates every key and value with the same round-trip, credential, and record checks used for
 * managed policy defaults.
 */
export function parseHostSettingsDefaults(raw: string): ParseHostSettingsDefaultsResult {
  const parsed = decodeLenientJsonExit(raw);
  if (Exit.isFailure(parsed)) {
    const error = Cause.squash(parsed.cause);
    const detail = error instanceof Error ? error.message : String(error);
    return { _tag: "Invalid", reason: `invalid JSON (${detail})` };
  }
  if (!isRecord(parsed.value)) {
    return { _tag: "Invalid", reason: "host settings defaults must be a JSON object" };
  }
  const forbidden = findForbiddenKey(parsed.value);
  if (forbidden !== undefined) {
    return { _tag: "Invalid", reason: `invalid setting key "${forbidden}"` };
  }

  const builtIn = encodeServerSettings(DEFAULT_SERVER_SETTINGS) as Record<string, unknown>;
  const entries: Record<string, ManagedPolicySetting> = {};

  const collect = (
    node: Record<string, unknown>,
    prefix: ReadonlyArray<string>,
    builtInNode: unknown,
  ): string | undefined => {
    for (const [key, value] of Object.entries(node)) {
      if (key.length === 0 || key.includes(".") || FORBIDDEN_KEYS.has(key)) {
        return `invalid setting key "${key}"`;
      }
      if (value === undefined) continue;

      if (prefix.length === 0) {
        if (HOST_DEFAULT_DISALLOWED_KEYS.has(key)) {
          return `"${key}" cannot be set in host settings defaults`;
        }
        // Fields encoded as absent when reset to their built-in value (such as OmittedWhenNull
        // fields) cannot persist a user reset in settings.json over a host default.
        if (key in ServerSettings.fields && !(key in builtIn) && key !== "idleCompaction") {
          return `"${key}" omits its built-in value on disk, so a host default could not be reset in settings.json`;
        }
      }

      const segments = [...prefix, key];
      const builtInChild = isRecord(builtInNode) ? builtInNode[key] : undefined;
      // Recurse into non-empty fixed structs; keep discriminated unions (`worktreeCleanup`) and
      // dynamic records (`{}`) whole so ManagedSettings validates them intact.
      const shouldRecurse =
        isRecord(value) &&
        !(prefix.length === 0 && key === "worktreeCleanup") &&
        isRecord(builtInChild) &&
        Object.keys(builtInChild).length > 0;

      if (shouldRecurse) {
        const error = collect(value, segments, builtInChild);
        if (error !== undefined) return error;
      } else {
        entries[segments.join(".")] = { value, locked: false };
      }
    }
    return undefined;
  };

  const collectError = collect(parsed.value, [], builtIn);
  if (collectError !== undefined) {
    return { _tag: "Invalid", reason: collectError };
  }

  const paths = Object.keys(entries).toSorted((left, right) => left.localeCompare(right));
  if (paths.length === 0) {
    return { _tag: "Valid", settings: ManagedSettings.unmanagedSettings, paths: [] };
  }

  const built = ManagedSettings.makeManagedSettings(entries);
  if (built._tag === "Invalid") {
    return { _tag: "Invalid", reason: built.reason };
  }
  return { _tag: "Valid", settings: built.settings, paths };
}

/**
 * Read and parse host-level defaults from `settingsDefaultsPath`. A missing file silently returns
 * empty defaults; any read error or invalid document logs a warning and falls back to empty defaults.
 */
export const readHostSettingsDefaults = Effect.fn("hostSettingsDefaults.read")(function* (
  settingsDefaultsPath: string | undefined,
): Effect.fn.Return<LoadedHostSettingsDefaults, never, FileSystem.FileSystem> {
  if (settingsDefaultsPath === undefined || settingsDefaultsPath.trim().length === 0) {
    return EMPTY_HOST_SETTINGS_DEFAULTS;
  }

  const fs = yield* FileSystem.FileSystem;
  const raw = yield* fs.readFileString(settingsDefaultsPath).pipe(
    Effect.matchEffect({
      onSuccess: (contents) => Effect.succeed<string | undefined>(contents),
      onFailure: (error) => {
        if (error.reason._tag === "NotFound") {
          return Effect.succeed<string | undefined>(undefined);
        }
        return Effect.logWarning("ignoring unreadable host settings defaults", {
          path: settingsDefaultsPath,
          cause: error,
        }).pipe(Effect.as<string | undefined>(undefined));
      },
    }),
  );

  if (raw === undefined) {
    return EMPTY_HOST_SETTINGS_DEFAULTS;
  }

  const parsed = parseHostSettingsDefaults(raw);
  if (parsed._tag === "Invalid") {
    yield* Effect.logWarning("ignoring invalid host settings defaults", {
      path: settingsDefaultsPath,
      reason: parsed.reason,
    });
    return EMPTY_HOST_SETTINGS_DEFAULTS;
  }

  return { settings: parsed.settings, paths: parsed.paths };
});
