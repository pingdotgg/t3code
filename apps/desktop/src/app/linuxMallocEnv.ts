import {
  LINUX_MALLOC_ENV_DEFAULTS,
  STRIP_INJECTED_MALLOC_ENV_KEY,
  type LinuxMallocEnvKey,
} from "@t3tools/shared/linuxMallocEnv";

const LINUX_MALLOC_ENV_ENTRIES = Object.entries(LINUX_MALLOC_ENV_DEFAULTS) as ReadonlyArray<
  readonly [LinuxMallocEnvKey, string]
>;

/**
 * Injects Linux glibc malloc defaults into the backend child env only when unset, and records the
 * injected key names in `T3CODE_STRIP_INJECTED_MALLOC_ENV` so the server strips only T3-supplied
 * keys (preserving any user-specified malloc env vars) before spawning user terminals or agent tools.
 * Desktop main's own env stays untouched, so programs it launches never inherit them.
 */
export function resolveLinuxBackendMallocEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const patch: Record<string, string> = {};
  const injectedKeys: Array<LinuxMallocEnvKey> = [];
  for (const [key, value] of LINUX_MALLOC_ENV_ENTRIES) {
    const existing = hostEnv[key];
    if (existing === undefined || existing === "") {
      patch[key] = value;
      injectedKeys.push(key);
    }
  }
  if (injectedKeys.length > 0) {
    patch[STRIP_INJECTED_MALLOC_ENV_KEY] = injectedKeys.join(",");
  }
  return patch;
}
