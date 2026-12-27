// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import type { MergedUsage } from "@t3tools/shared/usageMerge";
import { useGT, useLocale } from "gt-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { costTypeSegments, speedCostSegments, tokenTypeSegments } from "./usageBreakdown";
import { figureClass, USAGE_GRID } from "./usageLayout";
import { SpeedPremium } from "./UsageModelDialog";
import type { UsageChartMetric } from "./UsageProviderChart";
import { UsageShareLegend, UsageShareTrack, type ShareSegment } from "./UsageShareBar";

/** What the tokens and the cost are made of, one row each on the page's grid. */
export function UsageTotals({
  merged,
  metric,
  loading,
}: {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly loading: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const cached = gt`${{ cached: formatPercent(merged.cachedInputTokens / merged.totalTokens, undefined, locale) }} read from cache`;
  const usd = (value: number) => formatUsd(value, locale);
  return (
    <section className={cn("flex flex-col gap-8", figureClass(loading))}>
      <TotalsRow
        label={gt`Tokens by type`}
        // On the Tokens tab the total is already the headline.
        detail={
          metric === "tokens" ? cached : `${formatTokens(merged.totalTokens, locale)}, ${cached}`
        }
        segments={tokenTypeSegments(merged)}
        format={(value) => formatTokens(value, locale)}
      />
      <TotalsRow
        label={gt`Cost by type`}
        segments={costTypeSegments(merged.categoryCost)}
        format={usd}
      />
      {merged.speedCost.fast + merged.speedCost.ultrafast > 0 ? (
        <TotalsRow
          label={gt`Cost by speed`}
          detail={<SpeedPremium premiumUsd={merged.speedCost.premium} />}
          segments={speedCostSegments(merged.speedCost)}
          format={usd}
        />
      ) : null}
    </section>
  );
}

function TotalsRow({
  label,
  detail,
  segments,
  format,
}: {
  readonly label: string;
  readonly detail?: ReactNode;
  readonly segments: readonly ShareSegment[];
  readonly format: (value: number) => string;
}) {
  if (!segments.some((segment) => segment.value > 0)) return null;
  return (
    <div className={USAGE_GRID}>
      <div className="flex min-w-0 flex-col gap-1">
        <h2 className="text-sm font-medium text-foreground">{label}</h2>
        {detail ? <p className="text-xs text-muted-foreground tabular-nums">{detail}</p> : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 @4xl/usage-page:pt-1.5">
        <UsageShareTrack segments={segments} format={format} />
        <UsageShareLegend label={label} segments={segments} format={format} />
      </div>
    </div>
  );
}
