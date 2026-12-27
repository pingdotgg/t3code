import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageSpan } from "@t3tools/shared/limitForecast";
import { makeWindow } from "@t3tools/shared/usageFormat";
import { useState } from "react";

import { useUsage } from "../../state/usage";
import { LIMIT_HISTORY_DAYS } from "./UsageLimitPool";
import { isNativeUsageProvider, PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";

const HOUR = 3_600_000;

export type LimitUsage = ReadonlyMap<ServerProvider["driver"], readonly UsageSpan[]>;

/**
 * What each provider spent, by the hour for the last day and by the day before that: the server
 * reads no more than a day by the hour.
 */
export function useLimitUsage(environmentIds: ReadonlySet<EnvironmentId> | null): LimitUsage {
  const [windows] = useState(() => ({
    days: makeWindow(LIMIT_HISTORY_DAYS),
    hours: makeWindow(1, undefined, "hour"),
  }));
  const { daily } = useUsage(windows.days, environmentIds).merged;
  const { hourly } = useUsage(windows.hours, environmentIds).merged;
  const hoursFrom = Date.parse(windows.hours.sinceTime ?? "");
  const now = Date.parse(windows.hours.untilTime ?? "");
  return new Map(
    PROVIDER_ORDER.filter(isNativeUsageProvider).map((provider) => {
      const recent = hourly.flatMap((entry): UsageSpan[] => {
        const from = Math.max(hoursFrom, Date.parse(entry.hourStart));
        const to = Math.min(now, Date.parse(entry.hourStart) + HOUR);
        const amount = entry.byProvider.get(provider)?.costUsd ?? 0;
        return amount > 0 && to > from ? [{ from, to, amount }] : [];
      });
      const older = daily.flatMap((entry): UsageSpan[] => {
        const start = new Date(`${entry.day}T00:00:00`);
        const from = start.getTime();
        const dayEnd = new Date(start).setDate(start.getDate() + 1);
        const to = Math.min(hoursFrom, dayEnd);
        const alreadyByHour = recent
          .filter((span) => span.from >= from && span.from < dayEnd)
          .reduce((sum, span) => sum + span.amount, 0);
        const amount = (entry.byProvider.get(provider)?.costUsd ?? 0) - alreadyByHour;
        return amount > 0 && to > from ? [{ from, to, amount }] : [];
      });
      return [PROVIDER_PRESENTATION[provider].driverKind, [...older, ...recent]] as const;
    }),
  );
}
