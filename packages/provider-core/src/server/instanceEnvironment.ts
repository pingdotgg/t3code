import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vendorCliInstallDirectories } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

/**
 * Appends the vendor CLI install folders after PATH's own entries, so a CLI T3 Code just installed
 * resolves by name without a restart and never shadows the user's copy. A PATH-less env stays so.
 * Only for envs that run those CLIs. `installEnv` locates the folders when `env` is an overlay.
 */
export const withVendorCliInstallPath = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  installEnv: NodeJS.ProcessEnv = env,
) {
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const key = windows
    ? Object.keys(env).findLast((name) => name.toUpperCase() === "PATH")
    : "PATH" in env
      ? "PATH"
      : undefined;
  const current = key === undefined ? undefined : env[key];
  if (key === undefined || current === undefined) return env;
  const delimiter = windows ? ";" : ":";
  const normalize = (entry: string) => {
    const trimmed = entry.replace(/[\\/]+$/u, "");
    return windows ? trimmed.toLowerCase() : trimmed;
  };
  const present = new Set(current.split(delimiter).map(normalize));
  const missing = vendorCliInstallDirectories({
    platform,
    home: yield* HostProcess.HomeDirectory,
    env: installEnv,
  }).filter((directory) => !present.has(normalize(directory)));
  if (missing.length === 0) return env;
  return { ...env, [key]: [current, ...missing].join(delimiter) };
});

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  // Commands the agent runs inherit this env; the AppImage mount's libraries would shadow the system's.
  const hostEnv = stripAppImageRuntimeEnv(baseEnv);
  if (!environment || environment.length === 0) {
    return hostEnv;
  }

  const home = yield* HostProcess.HomeDirectory;
  const windows = (yield* HostProcess.Platform) === "win32";
  const next: NodeJS.ProcessEnv = { ...hostEnv };
  for (const variable of environment) {
    // Windows reads names without regard to case, and a child gets the first spelling in sort
    // order. Upper case sorts first, so the configured value wins even where a spawn merges the
    // parent environment back in.
    const name = windows ? variable.name.toUpperCase() : variable.name;
    if (windows) {
      for (const inherited of Object.keys(next)) {
        if (inherited.toUpperCase() === name) delete next[inherited];
      }
    }
    // An unresolved secret reference carries no value (the registry resolves it for the
    // provider), and an inherited value of the same name must not stand in for it.
    if (typeof variable.value !== "string") delete next[name];
    else next[name] = expandHomeVariable(name, variable.value, home);
  }
  return next;
});

const readEffectiveEnv = (
  env: NodeJS.ProcessEnv,
  canonical: string,
  isWin: boolean,
): string | undefined => {
  if (!isWin) return env[canonical];
  // Node/libuv on Windows sorts env keys by code unit and delivers the first defined match.
  let bestKey: string | undefined;
  for (const name of Object.keys(env)) {
    if (env[name] === undefined || name.toUpperCase() !== canonical) continue;
    if (bestKey === undefined || name < bestKey) bestKey = name;
  }
  return bestKey === undefined ? undefined : env[bestKey];
};

const parseGitConfigCount = (inherited: string | undefined): number | null => {
  if (inherited === undefined || inherited === "") return 0;
  // Match Git's strtoul count syntax, including whitespace, signs and non-negative -0.
  if (/^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited) return null;
  const count = Number.parseInt(inherited, 10);
  return count > 0x7fff_ffff ? null : count;
};

export const mergeProcessEnv = (
  base: NodeJS.ProcessEnv,
  overlay: NodeJS.ProcessEnv | undefined,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv => {
  if (overlay === undefined) return base;
  if (platform !== "win32") return { ...base, ...overlay };
  const merged: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of Object.entries(overlay)) {
    const upper = name.toUpperCase();
    for (const existing of Object.keys(merged)) {
      if (existing.toUpperCase() === upper) delete merged[existing];
    }
    if (value !== undefined) merged[name] = value;
  }
  return merged;
};

/**
 * Append after inherited entries without changing argv or the user's config.
 * Windows env keys ignore case: read the first ASCII-sorted defined spelling (matching libuv),
 * then update every defined spelling so no inherited variant can shadow the new value.
 * Leave invalid counts untouched so Git reports them; return {} when trailing entries already match.
 */
export const gitConfigEntriesEnv = (
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): Record<string, string> => {
  if (entries.length === 0) return {};
  const isWin = platform === "win32";
  const count = parseGitConfigCount(readEffectiveEnv(env, "GIT_CONFIG_COUNT", isWin));
  if (count === null) return {};
  if (
    count >= entries.length &&
    entries.every(
      ([key, value], index) =>
        readEffectiveEnv(env, `GIT_CONFIG_KEY_${count - entries.length + index}`, isWin) === key &&
        readEffectiveEnv(env, `GIT_CONFIG_VALUE_${count - entries.length + index}`, isWin) ===
          value,
    )
  ) {
    return {};
  }
  if (count > 0x7fff_ffff - entries.length) return {};
  const result: Record<string, string> = { GIT_CONFIG_COUNT: String(count + entries.length) };
  for (let i = 0; i < entries.length; i++) {
    const [key, value] = entries[i]!;
    result[`GIT_CONFIG_KEY_${count + i}`] = key;
    result[`GIT_CONFIG_VALUE_${count + i}`] = value;
  }
  if (isWin) {
    for (const name of Object.keys(env)) {
      if (env[name] === undefined) continue;
      const canonical = name.toUpperCase();
      if (Object.hasOwn(result, canonical)) result[name] = result[canonical]!;
    }
  }
  return result;
};

export const hasExactGitConfigEntries = (
  env: NodeJS.ProcessEnv,
  entries: ReadonlyArray<readonly [string, string]>,
  platform: NodeJS.Platform,
): boolean => {
  const isWin = platform === "win32";
  const count = parseGitConfigCount(readEffectiveEnv(env, "GIT_CONFIG_COUNT", isWin));
  if (count !== entries.length) return false;
  return entries.every(
    ([key, value], index) =>
      readEffectiveEnv(env, `GIT_CONFIG_KEY_${index}`, isWin) === key &&
      readEffectiveEnv(env, `GIT_CONFIG_VALUE_${index}`, isWin) === value,
  );
};

// A lazy fetch during commit-graph maintenance can start another detached maintenance run.
// Guard the whole process tree: a shell can change repositories and servers can serve many.
export const GIT_MAINTENANCE_CONFIG = [
  ["maintenance.auto", "false"],
  ["gc.auto", "0"],
] as const;

export const gitMaintenanceEnv = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) =>
  gitConfigEntriesEnv(env, GIT_MAINTENANCE_CONFIG, platform);
