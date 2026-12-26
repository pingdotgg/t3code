import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";

import type { CopilotQuota } from "./sdk.ts";

// Copilot also reports editor completions, which the CLI never spends.
const QUOTAS = [
  { id: "premium_interactions", label: "Monthly" },
  { id: "chat", label: "Monthly chat" },
];

/** The quotas an account can run out of; a plan with none has no limits to show. */
export function copilotUsageLimits(
  { quotaSnapshots }: CopilotQuota,
  checkedAt: string,
  accountReset?: string,
): ServerProviderUsageLimits | undefined {
  const windows = QUOTAS.flatMap(({ id, label }) => {
    const quota = quotaSnapshots[id];
    // A plan that includes none of these would show as used up.
    if (quota === undefined || quota.isUnlimitedEntitlement || quota.entitlementRequests === 0) {
      return [];
    }
    // Older CLIs put the snapshot timestamp in resetDate.
    const reset = [quota.resetDate, accountReset].find(
      (date) => date !== undefined && Date.parse(date) > Date.parse(checkedAt),
    );
    const end = reset === undefined ? undefined : DateTime.makeUnsafe(reset);
    return [
      {
        id,
        kind: "monthly" as const,
        label,
        usedPercent: clampPercent(100 - quota.remainingPercentage),
        ...(end === undefined
          ? {}
          : {
              resetsAt: DateTime.formatIso(end),
              windowDurationMins: Duration.toMinutes(
                DateTime.distance(DateTime.subtract(end, { months: 1 }), end),
              ),
            }),
        ...(quota.usageAllowedWithExhaustedQuota || quota.overageAllowedWithExhaustedQuota
          ? { overageAllowed: true }
          : {}),
      },
    ];
  });
  return windows.length === 0 ? undefined : makeUsageLimits({ checkedAt, windows });
}
