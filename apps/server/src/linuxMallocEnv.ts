import {
  LINUX_MALLOC_ENV_DEFAULTS,
  STRIP_INJECTED_MALLOC_ENV_KEY,
} from "@t3tools/shared/linuxMallocEnv";

export const T3CODE_STRIP_INJECTED_MALLOC_ENV = STRIP_INJECTED_MALLOC_ENV_KEY;

const SERVER_INJECTED_MALLOC_DEFAULTS: ReadonlyMap<string, string> = new Map(
  Object.entries(LINUX_MALLOC_ENV_DEFAULTS),
);

/**
 * Returns the Linux glibc malloc keys injected by T3 (marked via `T3CODE_STRIP_INJECTED_MALLOC_ENV`)
 * whose current values still match the injected defaults, preserving any user-provided settings.
 */
export function resolveServerInjectedMallocKeysToStrip(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlySet<string> {
  if (platform !== "linux") return new Set();
  const rawMarker = env[T3CODE_STRIP_INJECTED_MALLOC_ENV];
  if (!rawMarker) return new Set();
  const listedKeys = new Set(rawMarker.split(",").map((key) => key.trim()));
  const keysToStrip = new Set<string>();
  for (const [key, defaultValue] of SERVER_INJECTED_MALLOC_DEFAULTS) {
    if (listedKeys.has(key) && env[key] === defaultValue) {
      keysToStrip.add(key);
    }
  }
  return keysToStrip;
}

/**
 * Strips only T3-injected Linux glibc malloc tuning keys (and the internal marker variable) from
 * `env` in place, preserving any user-specified values.
 */
export function stripServerInjectedMallocEnvInPlace(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): void {
  const keysToStrip = resolveServerInjectedMallocKeysToStrip(env, platform);
  if (env[T3CODE_STRIP_INJECTED_MALLOC_ENV] !== undefined) {
    delete env[T3CODE_STRIP_INJECTED_MALLOC_ENV];
  }
  for (const key of keysToStrip) {
    delete env[key];
  }
}
