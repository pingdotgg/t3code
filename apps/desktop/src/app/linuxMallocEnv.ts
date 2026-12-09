const DEFAULT_LINUX_MALLOC_ENV = {
  MALLOC_ARENA_MAX: "2",
  MALLOC_TRIM_THRESHOLD_: "131072",
  MALLOC_MMAP_THRESHOLD_: "131072",
} as const;

type DefaultLinuxMallocEnvKey = keyof typeof DEFAULT_LINUX_MALLOC_ENV;

const DEFAULT_LINUX_MALLOC_ENV_ENTRIES = Object.entries(DEFAULT_LINUX_MALLOC_ENV) as ReadonlyArray<
  readonly [DefaultLinuxMallocEnvKey, string]
>;

const injectedLinuxMallocEnvKeys = new Set<DefaultLinuxMallocEnvKey>();

/**
 * Bounds glibc malloc arenas and trim thresholds before Chromium helper processes spawn,
 * recording which keys were unset so the backend can strip T3-injected defaults before
 * spawning user terminals or agent subprocesses.
 */
export function applyDefaultLinuxMallocEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of DEFAULT_LINUX_MALLOC_ENV_ENTRIES) {
    if (env[key] === undefined) {
      env[key] = value;
      injectedLinuxMallocEnvKeys.add(key);
    }
  }
}

/**
 * Injects Linux glibc malloc defaults only when unset and records the exact injected key names in
 * `T3CODE_STRIP_INJECTED_MALLOC_ENV` so the server strips only T3-supplied keys (preserving any
 * user-specified malloc env vars) before spawning user terminals or agent tools.
 */
export function resolveLinuxBackendMallocEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const patch: Record<string, string> = {};
  const injectedKeys: Array<DefaultLinuxMallocEnvKey> = [];
  for (const [key, value] of DEFAULT_LINUX_MALLOC_ENV_ENTRIES) {
    const existing = hostEnv[key];
    if (existing === undefined || existing === "") {
      patch[key] = value;
      injectedKeys.push(key);
    } else if (injectedLinuxMallocEnvKeys.has(key) && existing === value) {
      injectedKeys.push(key);
    }
  }
  if (injectedKeys.length > 0) {
    patch.T3CODE_STRIP_INJECTED_MALLOC_ENV = injectedKeys.join(",");
  }
  return patch;
}
