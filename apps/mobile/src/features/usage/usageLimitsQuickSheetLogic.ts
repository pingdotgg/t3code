import { QUOTA_CLOCK_SKEW_MS } from "./quotaPace";
import type { UsageLimitSection } from "./usageLimitsPreferences";

export const RECENT_USAGE_REFRESH_MS = 2 * 60_000;

/**
 * Returns true when visible usage limits were checked within the past 2 minutes, so the sheet can
 * refresh in the background without dimming cards or showing the spinner pill.
 */
export function isUsageRecentlyUpdated(
  sections: ReadonlyArray<UsageLimitSection>,
  nowMs: number,
): boolean {
  let latestCheckedAt = Number.NEGATIVE_INFINITY;
  for (const section of sections) {
    if (section.kind === "http") {
      const checkedAt = Date.parse(section.source.checkedAt);
      if (Number.isFinite(checkedAt) && checkedAt > latestCheckedAt) {
        latestCheckedAt = checkedAt;
      }
      continue;
    }
    for (const window of section.windows) {
      for (const member of window.members) {
        const checkedAt = Date.parse(member.account.limits.checkedAt);
        if (Number.isFinite(checkedAt) && checkedAt > latestCheckedAt) {
          latestCheckedAt = checkedAt;
        }
      }
    }
  }
  if (!Number.isFinite(latestCheckedAt)) return false;
  return (
    latestCheckedAt <= nowMs + QUOTA_CLOCK_SKEW_MS &&
    nowMs - latestCheckedAt <= RECENT_USAGE_REFRESH_MS
  );
}

/**
 * On iOS, `ScrollView` with `contentInsetAdjustmentBehavior="automatic"` already applies the
 * sheet's bottom safe-area inset; adding `insets.bottom` again leaves excess space below the footer.
 */
export function usageLimitsQuickSheetBottomPadding(
  platformOS: string,
  bottomInset: number,
): number {
  if (platformOS === "ios") {
    return bottomInset > 0 ? 0 : 8;
  }
  return Math.max(bottomInset, 12) + 8;
}
