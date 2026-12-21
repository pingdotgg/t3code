import { providerUsageSummary } from "@t3tools/shared/usageLimits";
import type {
  EnvironmentId,
  ProviderInstanceId,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../providerInstances";

export { providerUsageSummary };

export function collectProviderWeeklyUsage(
  providers: ReadonlyArray<ProviderInstanceEntry>,
  sources: UsageLimitSourceSnapshots = [],
) {
  return providers
    .filter((provider) => provider.enabled)
    .map((provider) => ({
      instanceId: provider.instanceId,
      displayName: provider.displayName,
      accentColor: provider.accentColor,
      ...providerUsageSummary(provider.instanceId, provider.snapshot.usageLimits, sources),
    }));
}

export interface RememberedComposerUsage {
  readonly remaining: number;
  readonly quotaWindow?: ServerProviderUsageWindow | undefined;
  readonly savedAt: number;
}

const COMPOSER_USAGE_CACHE_STORAGE_KEY = "t3code:composer-context-usage:v1";
export const COMPOSER_USAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const COMPOSER_USAGE_CACHE_REFRESH_WRITE_MS = 5 * 60 * 1000;
const COMPOSER_USAGE_CACHE_MAX_ENTRIES = 128;

const rememberedUsageCache = new Map<string, RememberedComposerUsage>();
let usageCacheHydrated = false;

function usageCacheKey(environmentId: EnvironmentId, instanceId: ProviderInstanceId): string {
  return JSON.stringify([environmentId, instanceId]);
}

function readStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

function isValidUsageWindow(value: unknown): value is ServerProviderUsageWindow {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { kind?: unknown }).kind === "string" &&
    typeof (value as { label?: unknown }).label === "string"
  );
}

function hydrateUsageCache(): void {
  if (usageCacheHydrated) return;
  usageCacheHydrated = true;
  const storage = readStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(COMPOSER_USAGE_CACHE_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== "object" || value === null) continue;
      const candidate = value as {
        remaining?: unknown;
        quotaWindow?: unknown;
        savedAt?: unknown;
      };
      if (
        typeof candidate.remaining !== "number" ||
        !Number.isFinite(candidate.remaining) ||
        typeof candidate.savedAt !== "number" ||
        !Number.isFinite(candidate.savedAt)
      ) {
        continue;
      }
      rememberedUsageCache.set(key, {
        remaining: candidate.remaining,
        ...(isValidUsageWindow(candidate.quotaWindow)
          ? { quotaWindow: candidate.quotaWindow }
          : {}),
        savedAt: candidate.savedAt,
      });
      if (rememberedUsageCache.size >= COMPOSER_USAGE_CACHE_MAX_ENTRIES) break;
    }
  } catch {
    // Ignore corrupted storage entries.
  }
}

function persistUsageCache(): void {
  const storage = readStorage();
  if (!storage) return;
  try {
    if (rememberedUsageCache.size === 0) {
      storage.removeItem(COMPOSER_USAGE_CACHE_STORAGE_KEY);
      return;
    }
    storage.setItem(
      COMPOSER_USAGE_CACHE_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(rememberedUsageCache)),
    );
  } catch {
    // Ignore quota or privacy-mode storage errors.
  }
}

function sameQuotaWindow(
  left: ServerProviderUsageWindow | undefined,
  right: ServerProviderUsageWindow | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.label === right.label &&
    left.usedPercent === right.usedPercent
  );
}

export function recallComposerUsage(
  environmentId: EnvironmentId | null,
  instanceId: ProviderInstanceId | null,
  now = Date.now(),
): RememberedComposerUsage | null {
  if (environmentId === null || instanceId === null) return null;
  hydrateUsageCache();
  const key = usageCacheKey(environmentId, instanceId);
  const entry = rememberedUsageCache.get(key);
  if (!entry) return null;
  if (now - entry.savedAt > COMPOSER_USAGE_CACHE_TTL_MS) {
    rememberedUsageCache.delete(key);
    persistUsageCache();
    return null;
  }
  return entry;
}

export function rememberComposerUsage(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  usage: {
    readonly remaining: number;
    readonly quotaWindow?: ServerProviderUsageWindow | undefined;
  },
  now = Date.now(),
): void {
  hydrateUsageCache();
  const key = usageCacheKey(environmentId, instanceId);
  const existing = rememberedUsageCache.get(key);
  if (
    existing &&
    existing.remaining === usage.remaining &&
    sameQuotaWindow(existing.quotaWindow, usage.quotaWindow) &&
    now - existing.savedAt < COMPOSER_USAGE_CACHE_REFRESH_WRITE_MS
  ) {
    return;
  }
  rememberedUsageCache.delete(key);
  rememberedUsageCache.set(key, {
    remaining: usage.remaining,
    ...(usage.quotaWindow !== undefined ? { quotaWindow: usage.quotaWindow } : {}),
    savedAt: now,
  });
  if (rememberedUsageCache.size > COMPOSER_USAGE_CACHE_MAX_ENTRIES) {
    const oldestKey = rememberedUsageCache.keys().next().value;
    if (oldestKey !== undefined) rememberedUsageCache.delete(oldestKey);
  }
  persistUsageCache();
}

export function forgetComposerUsage(
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
): void {
  hydrateUsageCache();
  const key = usageCacheKey(environmentId, instanceId);
  if (!rememberedUsageCache.delete(key)) return;
  persistUsageCache();
}

export function resetComposerUsageCacheForTests(): void {
  rememberedUsageCache.clear();
  usageCacheHydrated = false;
  readStorage()?.removeItem(COMPOSER_USAGE_CACHE_STORAGE_KEY);
}

export function resolveComposerContextUsage(input: {
  readonly live: {
    readonly remaining: number;
    readonly quotaWindow?: ServerProviderUsageWindow | undefined;
  } | null;
  readonly remembered: RememberedComposerUsage | null;
  readonly configIsLive: boolean;
  readonly refreshPending: boolean;
}): {
  readonly remaining: number;
  readonly quotaWindow?: ServerProviderUsageWindow | undefined;
  readonly fromCache: boolean;
} | null {
  if (input.live !== null) {
    return {
      remaining: input.live.remaining,
      ...(input.live.quotaWindow !== undefined ? { quotaWindow: input.live.quotaWindow } : {}),
      fromCache: false,
    };
  }
  if (input.remembered !== null && (!input.configIsLive || input.refreshPending)) {
    return {
      remaining: input.remembered.remaining,
      ...(input.remembered.quotaWindow !== undefined
        ? { quotaWindow: input.remembered.quotaWindow }
        : {}),
      fromCache: true,
    };
  }
  return null;
}
