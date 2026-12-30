import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { clampPercent, makeUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";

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
): ServerProviderUsageLimits | undefined {
  const windows = QUOTAS.flatMap(({ id, label }) => {
    const quota = quotaSnapshots[id];
    if (quota === undefined || quota.isUnlimitedEntitlement) return [];
    // Copilot can keep reporting a reset that has passed.
    const resetsAt =
      quota.resetDate !== undefined && Date.parse(quota.resetDate) > Date.parse(checkedAt)
        ? DateTime.formatIso(DateTime.makeUnsafe(quota.resetDate))
        : undefined;
    return [
      {
        id,
        kind: "monthly" as const,
        label,
        usedPercent: clampPercent(100 - quota.remainingPercentage),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(quota.usageAllowedWithExhaustedQuota || quota.overageAllowedWithExhaustedQuota
          ? { overageAllowed: true }
          : {}),
      },
    ];
  });
  return windows.length === 0 ? undefined : makeUsageLimits({ checkedAt, windows });
}
