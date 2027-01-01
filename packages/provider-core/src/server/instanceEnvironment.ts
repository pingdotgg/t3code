import type { ProviderInstanceEnvironment } from "@t3tools/contracts/providerInstance";
import { stripAppImageRuntimeEnv } from "@t3tools/shared/appImageRuntimeEnv";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vendorCliInstallDirectories } from "@t3tools/shared/vendorCliInstall";
import * as Effect from "effect/Effect";

import { expandHomeVariable } from "./pathExpansion.ts";

// Git passes -c settings to child processes as shell-quoted entries in GIT_CONFIG_PARAMETERS.
const agentGitParameters = "'maintenance.auto=false' 'gc.auto=0'";

export function agentGitOverrides(
  env: NodeJS.ProcessEnv = process.env,
  windows = HostProcess.Platform.defaultValue() === "win32",
): NodeJS.ProcessEnv {
  const key = "GIT_CONFIG_PARAMETERS";
  const names = windows
    ? Object.keys(env)
        .filter((name) => name.toUpperCase() === key)
        .sort()
    : [];
  const inherited = env[names[0] ?? key] ?? "";
  const alreadySet =
    inherited === agentGitParameters || inherited.endsWith(" " + agentGitParameters);
  const value = alreadySet ? inherited : [inherited, agentGitParameters].filter(Boolean).join(" ");
  const overrides: NodeJS.ProcessEnv = { [key]: value };
  for (const name of names) overrides[name] = value;
  return overrides;
}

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
  // Drivers keep this copy for the instance's lifetime, while the server re-reads its own PATH
  // when a CLI is installed. An inherited PATH stays live so the instance finds that CLI too.
  if (windows && !environment.some((variable) => variable.name.toUpperCase() === "PATH")) {
    const key = Object.keys(next).find((name) => name.toUpperCase() === "PATH");
    if (key !== undefined) {
      Object.defineProperty(next, key, {
        configurable: true,
        enumerable: true,
        get: () => hostEnv.PATH ?? hostEnv[key],
      });
    }
  }
  return next;
});
