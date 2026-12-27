import type { ServerProvider } from "@t3tools/contracts/server";
import {
  antigravityUsagePool,
  paceRemainingPercent,
  planUsageWindows,
  remainingPercent,
  usageLimitDisplayPercent,
  windowLimitsModel,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { msg, type M } from "gt-i18n";

export function modelPickerUsage(
  provider: Pick<ServerProvider, "driver" | "usageLimits"> | undefined,
  now: number,
  showUsed: boolean,
  resolve: M,
) {
  const limits = provider?.usageLimits;
  if (!limits || limits.needsUsageAccess || limits.unavailable) return [];

  // Like Usage, keep the last reported balance at reset until the provider refreshes it.
  const windows = planUsageWindows(provider.driver, limits.windows).filter(
    (window) =>
      window.modelIds === undefined &&
      !window.providerIds?.length &&
      windowLimitsModel(window, null) &&
      !(provider.driver === "opencode" && window.id.startsWith("go_")) &&
      !(
        provider.driver === "cursor" &&
        (window.id === "apiPercentUsed" || window.id === "autoPercentUsed")
      ),
  );
  const poolOf = (id: string) =>
    provider.driver === "antigravity" ? antigravityUsagePool(id) : undefined;
  const readings = [];
  for (const pool of new Set(windows.map((window) => poolOf(window.id)))) {
    let count = 0;
    for (const kind of ["session", "weekly", "monthly", "other"] as const) {
      const window = windows.find((entry) => entry.kind === kind && poolOf(entry.id) === pool);
      if (!window) continue;
      const remaining = remainingPercent(window);
      const percent = usageLimitDisplayPercent(remaining, showUsed);
      const value = showUsed
        ? resolve(msg`${{ used: percent }}% used`)
        : resolve(msg`${{ remaining }}% left`);
      const reset = formatResetsIn(window, now, resolve);
      const timeLeft = paceRemainingPercent(window, now);
      const label =
        pool === "gemini" && !/^gemini\b/i.test(window.label)
          ? "Gemini " + window.label
          : window.label;
      readings.push({
        pool,
        id: window.id,
        pace: timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
        refill: formatResetsIn(window, now, resolve, "refill"),
        hatch: reset ? 100 - remaining : 0,
        showUsed,
        label,
        percent,
        value,
        reset,
        low: remaining <= 20,
        description: [label, value, reset].filter(Boolean).join(" · "),
      });
      if (++count === 2) break;
    }
  }
  return readings;
}

export type ModelPickerUsage = ReturnType<typeof modelPickerUsage>;

// An unlabeled bar under an account icon must apply to every model.
export function accountUsageBars(readings: ModelPickerUsage = []) {
  return readings.filter((reading) => !reading.pool);
}
