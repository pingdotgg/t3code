// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageSpan } from "@t3tools/shared/limitForecast";
import { makeWindow } from "@t3tools/shared/usageFormat";

import { useUsage } from "../../state/usage";
import { LIMIT_HISTORY_DAYS, limitUsageSpans } from "@t3tools/client-runtime/state/limitHistory";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";

export type LimitUsage = ReadonlyMap<ServerProvider["driver"], readonly UsageSpan[]>;

/**
 * What each provider spent, by the hour for the last day and by the day before that: the server
 * reads no more than a day by the hour.
 */
export function useLimitUsage(
  environmentIds: ReadonlySet<EnvironmentId> | null,
  at: number,
): LimitUsage {
  const windows = {
    days: makeWindow(LIMIT_HISTORY_DAYS, new Date(at)),
    hours: makeWindow(1, new Date(at), "hour"),
  };
  const { daily } = useUsage(windows.days, environmentIds).merged;
  const { hourly } = useUsage(windows.hours, environmentIds).merged;
  const hoursFrom = Date.parse(windows.hours.sinceTime ?? "");
  const now = Date.parse(windows.hours.untilTime ?? "");
  return new Map(
    PROVIDER_ORDER.map((provider) => {
      return [
        PROVIDER_PRESENTATION[provider].driverKind,
        limitUsageSpans(provider, daily, hourly, hoursFrom, now),
      ] as const;
    }),
  );
}
