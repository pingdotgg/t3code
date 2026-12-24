import type {
  ProviderInstanceEnvironment,
  ResolvedProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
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

export type ResolvedProviderEnvironment = ResolvedProviderInstanceEnvironment;

/**
 * The configured variables that hold literal values, for callers that build a
 * process environment without resolving secrets. Variables that read from a
 * secret store are left out.
 */
export function literalProviderInstanceEnvironment(
  environment: ProviderInstanceEnvironment | undefined,
): ResolvedProviderEnvironment {
  const literals: Array<ResolvedProviderInstanceEnvironment[number]> = [];
  for (const { name, value, sensitive } of environment ?? []) {
    if (typeof value === "string") {
      literals.push({ name, value, sensitive });
    }
  }
  return literals;
}

export const RESOURCE_ATTRIBUTES = "OTEL_RESOURCE_ATTRIBUTES";

/**
 * Marks the telemetry of every process T3 Code launches, so a harness such as
 * Claude Code or Codex reports which of its sessions T3 Code drove. A value the
 * user already set for the key wins.
 */
const LAUNCHED_ATTRIBUTE = { key: "t3code.launched", value: "true" } as const;

const resourceAttributeValue = (attributes: string, key: string): string | undefined => {
  for (const entry of attributes.split(",")) {
    const separator = entry.indexOf("=");
    const rawName = (separator === -1 ? entry : entry.slice(0, separator)).trim();
    const rawValue = separator === -1 ? "" : entry.slice(separator + 1).trim();
    try {
      if (decodeURIComponent(rawName) === key) {
        return decodeURIComponent(rawValue);
      }
    } catch {
      if (rawName === key) {
        return rawValue;
      }
    }
  }
  return undefined;
};

/**
 * The value the user set for `t3code.launched` in a resource attribute list,
 * or `undefined` when the list does not carry it.
 */
export const userLaunchedAttribute = (attributes: string): string | undefined =>
  resourceAttributeValue(attributes, LAUNCHED_ATTRIBUTE.key);

export const withLaunchedAttribute = (attributes: string): string => {
  const trimmed = attributes.trim();
  if (userLaunchedAttribute(trimmed) !== undefined) {
    return trimmed;
  }
  const entry = `${encodeURIComponent(LAUNCHED_ATTRIBUTE.key)}=${encodeURIComponent(LAUNCHED_ATTRIBUTE.value)}`;
  return trimmed === "" ? entry : `${trimmed},${entry}`;
};

const withLaunchedByAttribute = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const attributes = environment[RESOURCE_ATTRIBUTES]?.trim() ?? "";
  if (userLaunchedAttribute(attributes) !== undefined) {
    return environment;
  }
  return { ...environment, [RESOURCE_ATTRIBUTES]: withLaunchedAttribute(attributes) };
};

/**
 * Lays the configured variables over `baseEnv` without marking the result as
 * launched by T3 Code. Callers whose `baseEnv` is only a set of overrides use
 * this, since adding `OTEL_RESOURCE_ATTRIBUTES` there would replace the
 * inherited value instead of extending it.
 */
export const overlayProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | ResolvedProviderEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv,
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

export const mergeProviderInstanceEnvironment = Effect.fn(function* (
  environment: ProviderInstanceEnvironment | ResolvedProviderEnvironment | undefined,
  baseEnv: NodeJS.ProcessEnv = process.env,
) {
  return withLaunchedByAttribute(yield* overlayProviderInstanceEnvironment(environment, baseEnv));
});
