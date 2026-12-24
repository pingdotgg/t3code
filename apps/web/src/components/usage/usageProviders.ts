import {
  USAGE_PROVIDER_BRAND_COLORS,
  USAGE_PROVIDER_ORDER,
} from "@t3tools/client-runtime/state/usage-providers";
import type { UsageProviderKind } from "@t3tools/contracts/usage";

import type { UsageMetric } from "./usageShortcuts";

export const PROVIDER_COLORS = {
  ...USAGE_PROVIDER_BRAND_COLORS,
  codex: "var(--contrast-foreground)",
  grok: "color-mix(in oklab, var(--contrast-foreground) 72%, var(--background))",
} satisfies Record<UsageProviderKind, string>;

export function providersWithUsage(
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
): readonly UsageProviderKind[] {
  const active = new Set(
    totals
      .filter((entry) => entry.totalTokens > 0 || entry.costUsd > 0)
      .map((entry) => entry.provider),
  );
  return USAGE_PROVIDER_ORDER.filter((provider) => active.has(provider));
}

export function rankProvidersByMetric(
  providers: readonly UsageProviderKind[],
  totals: readonly {
    readonly provider: UsageProviderKind;
    readonly costUsd: number;
    readonly totalTokens: number;
  }[],
  metric: UsageMetric,
): readonly UsageProviderKind[] {
  const field = metric === "cost" ? "costUsd" : "totalTokens";
  const value = (provider: UsageProviderKind) =>
    totals.find((entry) => entry.provider === provider)?.[field] ?? 0;
  return providers.toSorted((left, right) => value(right) - value(left));
}
