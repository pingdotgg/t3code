import type { UsageSummaryInput } from "@t3tools/contracts";
import { makeWindow } from "@t3tools/shared/usageFormat";

/**
 * The window a period covers now. A retained window comes back as is while its bounds still match,
 * so its query stays the same; 24h moves every minute and the day periods at midnight.
 */
export function currentUsageWindow(
  days: number,
  retained?: UsageSummaryInput,
  now = new Date(),
): UsageSummaryInput {
  const next = makeWindow(days, now, days === 1 ? "hour" : "day");
  return retained !== undefined &&
    retained.sinceDay === next.sinceDay &&
    retained.untilDay === next.untilDay &&
    retained.sinceTime === next.sinceTime &&
    retained.untilTime === next.untilTime
    ? retained
    : next;
}
