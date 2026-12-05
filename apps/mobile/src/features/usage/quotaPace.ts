import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";

// A stale quota reading cannot be compared to a clock that continues moving.
export const QUOTA_FRESHNESS_MS = 15 * 60_000;
export const QUOTA_CLOCK_SKEW_MS = 60_000;

export function isAntigravitySource(id: string, label: string): boolean {
  return /(?:^|[^a-z0-9])antigravity(?:[^a-z0-9]|$)/i.test(`${id} ${label}`);
}

export function antigravityQuotaWindow(
  window: ServerProviderUsageWindow,
  isAntigravity: boolean,
): ServerProviderUsageWindow {
  if (!isAntigravity || window.windowDurationMins !== undefined) return window;
  if (window.kind === "weekly") return { ...window, windowDurationMins: 7 * 24 * 60 };
  if (
    window.kind === "session" &&
    /(?:\b5\s*[- ]?\s*(?:h|hr|hours?)\b|\bfive[\s-]*hours?\b)/i.test(`${window.id} ${window.label}`)
  ) {
    return { ...window, windowDurationMins: 5 * 60 };
  }
  return window;
}

export function quotaSourceRefreshFailed(
  sourceKey: string,
  sourceId: string,
  failedEnvironmentIds: ReadonlySet<string>,
): boolean {
  return [...failedEnvironmentIds].some((id) => sourceKey === `${id}:${sourceId}`);
}

export function quotaResetExpired(window: ServerProviderUsageWindow, now: number): boolean {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  return Number.isFinite(reset) && reset <= now;
}

export function quotaReadingOutdated(
  window: ServerProviderUsageWindow,
  checkedAt: string,
  now: number,
  failed: boolean,
): boolean {
  const checked = Date.parse(checkedAt);
  return (
    failed ||
    !Number.isFinite(checked) ||
    checked > now + QUOTA_CLOCK_SKEW_MS ||
    now - checked > QUOTA_FRESHNESS_MS ||
    quotaResetExpired(window, now)
  );
}

export function quotaReserve(
  window: ServerProviderUsageWindow,
  checkedAt: string,
  now: number,
  failed: boolean,
): number | null {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (
    quotaReadingOutdated(window, checkedAt, now, failed) ||
    !Number.isFinite(reset) ||
    window.windowDurationMins === undefined ||
    !Number.isFinite(window.windowDurationMins) ||
    window.windowDurationMins <= 0 ||
    !Number.isFinite(window.usedPercent) ||
    reset - now > window.windowDurationMins * 60_000 + QUOTA_CLOCK_SKEW_MS
  ) {
    return null;
  }
  const expected = paceRemainingPercent(window, now);
  return expected === null ? null : remainingPercent(window) - expected;
}
