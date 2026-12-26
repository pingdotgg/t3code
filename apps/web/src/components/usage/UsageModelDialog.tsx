import type { UsageReportingKind } from "@t3tools/contracts/usage";
import { T, useGT, useLocale, Var, plural, part } from "gt-react";
import {
  computeMetricDelta,
  type UsageComparisonWindowsResult,
  type UsageMetricDelta,
} from "@t3tools/shared/usageCompare";
import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";

import { mergeAnsweredUsage, type EnvironmentUsageStatus } from "../../state/usage";
import { ProviderMark } from "~/fork/usage/ProviderMark";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Skeleton } from "../ui/skeleton";
import { UsageDeltaBadge } from "~/fork/usage/UsageCompareBar";
import { UsageProviderChart, type UsageChartMetric } from "./UsageProviderChart";
import { UsageShareBar } from "./UsageShareBar";
import {
  cacheHitRate,
  costPerMillionTokens,
  costTypeSegments,
  speedCostSegments,
  tokenTypeSegments,
} from "./usageBreakdown";
import { REPORTING_PRESENTATION } from "./usageProviders";

export interface UsageChartWindow {
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly referenceTime: string | undefined;
  readonly hour12: boolean;
}

export interface UsageModelComparisonContext {
  readonly environmentsB: readonly EnvironmentUsageStatus[];
  readonly chartWindowB: UsageChartWindow;
  readonly windows: UsageComparisonWindowsResult;
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
  readonly baselineModel: ModelTotals<UsageReportingKind> | null;
}

export function UsageModelDialog({
  model,
  environments,
  metric,
  chartWindow,
  comparison,
  onSetPrice,
  onClose,
}: {
  readonly model: ModelTotals<UsageReportingKind>;
  readonly environments: readonly EnvironmentUsageStatus[];
  readonly metric: UsageChartMetric;
  readonly chartWindow: UsageChartWindow;
  readonly comparison?: UsageModelComparisonContext | undefined;
  readonly onSetPrice: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const usage = mergeAnsweredUsage(
    environments,
    (bucket) => bucket.provider === model.provider && bucket.model === model.model,
  );
  const baselineReady = comparison?.baselineReady ?? false;
  const baselineUnavailable = comparison?.baselineUnavailable ?? false;
  const usageB =
    comparison && baselineReady && !baselineUnavailable
      ? mergeAnsweredUsage(
          comparison.environmentsB,
          (bucket) => bucket.provider === model.provider && bucket.model === model.model,
        )
      : null;
  const baselineModel = comparison?.baselineModel ?? null;

  const providers = [model.provider];
  const presentation = REPORTING_PRESENTATION[model.provider];
  const costUnknown = isModelCostUnknown(model);
  const baselineCostUnknown = baselineModel !== null && isModelCostUnknown(baselineModel);
  const hitRate = cacheHitRate(model);
  const baselineHitRate = baselineModel !== null ? cacheHitRate(baselineModel) : null;
  const perMillion = costPerMillionTokens(model);
  const baselinePerMillion = baselineModel !== null ? costPerMillionTokens(baselineModel) : null;

  const spanOptions = comparison
    ? {
        spanDaysA: comparison.windows.spanDaysA,
        spanDaysB: comparison.windows.spanDaysB,
        isUnequalSpan: comparison.windows.isUnequalSpan,
        unavailable: !baselineReady || baselineUnavailable,
      }
    : undefined;

  const costDelta: UsageMetricDelta | null = comparison
    ? computeMetricDelta(model.costUsd, baselineModel?.costUsd ?? 0, "currency", {
        ...spanOptions,
        currentUnpriced: costUnknown,
        baselineUnpriced: baselineCostUnknown,
      })
    : null;
  const tokensDelta: UsageMetricDelta | null = comparison
    ? computeMetricDelta(model.totalTokens, baselineModel?.totalTokens ?? 0, "tokens", spanOptions)
    : null;
  const perMillionDelta: UsageMetricDelta | null = comparison
    ? computeMetricDelta(perMillion, baselinePerMillion, "currency", {
        ...spanOptions,
        unavailable:
          !baselineReady ||
          baselineUnavailable ||
          perMillion === null ||
          baselinePerMillion === null,
      })
    : null;
  const cacheHitDelta: UsageMetricDelta | null = comparison
    ? computeMetricDelta(
        hitRate !== null ? hitRate * 100 : null,
        baselineHitRate !== null ? baselineHitRate * 100 : null,
        "percent",
        {
          ...spanOptions,
          unavailable:
            !baselineReady || baselineUnavailable || hitRate === null || baselineHitRate === null,
        },
      )
    : null;

  const stats = [
    {
      label: gt`Cost`,
      value: costUnknown ? gt`Unpriced` : formatUsd(model.costUsd, locale),
      baselineValue:
        baselineModel === null
          ? formatUsd(0, locale)
          : baselineCostUnknown
            ? gt`Unpriced`
            : formatUsd(baselineModel.costUsd, locale),
      delta: costDelta,
    },
    {
      label: gt`Tokens`,
      value: formatTokens(model.totalTokens, locale),
      baselineValue: formatTokens(baselineModel?.totalTokens ?? 0, locale),
      delta: tokensDelta,
    },
    perMillion === null && baselinePerMillion === null
      ? null
      : {
          label: gt`Per 1M tokens`,
          value: perMillion === null ? gt`Unpriced` : formatUsd(perMillion, locale),
          baselineValue:
            baselinePerMillion === null ? gt`Unavailable` : formatUsd(baselinePerMillion, locale),
          delta: perMillionDelta,
        },
    hitRate === null && baselineHitRate === null
      ? null
      : {
          label: gt`Cache hit`,
          value: hitRate === null ? "-" : formatPercent(hitRate, undefined, locale),
          baselineValue:
            baselineHitRate === null ? "-" : formatPercent(baselineHitRate, undefined, locale),
          delta: cacheHitDelta,
        },
  ].filter((stat) => stat !== null);

  const anyUnpriced =
    model.unpricedTokens > 0 || (baselineModel !== null && baselineModel.unpricedTokens > 0);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <ProviderMark provider={model.provider} className="size-5" />
            <DialogTitle>{model.model}</DialogTitle>
          </div>
          <DialogDescription>
            {presentation.label}
            {costUnknown
              ? ""
              : ` · ${gt`${{ share: formatPercent(model.costShare, undefined, locale) }} of cost`}`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-8">
            <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
              {stats.map((stat) => (
                <div key={stat.label} className="flex min-w-0 flex-col gap-1">
                  <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                  <dd className="text-2xl font-semibold text-foreground tabular-nums">
                    {stat.value}
                  </dd>
                  {comparison && stat.delta ? (
                    !baselineReady ? (
                      <Skeleton className="h-4 w-20" />
                    ) : baselineUnavailable ? (
                      <span className="text-xs text-muted-foreground">
                        {gt`Baseline: Unavailable`}
                      </span>
                    ) : (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
                        <span>{gt`vs ${{ value: stat.baselineValue }}`}</span>
                        <UsageDeltaBadge
                          delta={stat.delta}
                          metricLabel={stat.label}
                          mode={stat.delta.suppressRawTotalPct ? "dailyAvg" : "total"}
                          compact
                        />
                      </div>
                    )
                  ) : null}
                </div>
              ))}
            </dl>

            {/* Unpriced cost is unknown, not zero, so its trend shows tokens. */}
            <UsageProviderChart
              providers={providers}
              days={chartWindow.days}
              daily={usage.daily}
              hours={chartWindow.hours}
              hourly={usage.hourly}
              metric={
                costUnknown ||
                (comparison && baselineReady && !baselineUnavailable && baselineCostUnknown)
                  ? "tokens"
                  : metric
              }
              referenceTime={chartWindow.referenceTime}
              resolution={chartWindow.resolution}
              timeZone={chartWindow.timeZone}
              hour12={chartWindow.hour12}
              compare={
                comparison
                  ? {
                      days: comparison.chartWindowB.days,
                      daily: usageB?.daily ?? [],
                      hours: comparison.chartWindowB.hours,
                      hourly: usageB?.hourly ?? [],
                      referenceTime: comparison.chartWindowB.referenceTime,
                      loading: !baselineReady,
                      baselineUnavailable,
                      currentLabel: gt`Current`,
                      baselineLabel: gt`Baseline`,
                    }
                  : undefined
              }
            />

            <div className="grid gap-x-10 gap-y-8 sm:grid-cols-2">
              {costUnknown ? null : (
                <UsageShareBar
                  label={gt`Cost by type`}
                  segments={costTypeSegments(usage.categoryCost)}
                  format={(value: number) => formatUsd(value, locale)}
                />
              )}
              <UsageShareBar
                label={gt`Tokens by type`}
                segments={tokenTypeSegments(model.tokens)}
                format={(value) => formatTokens(value, locale)}
              />
              {usage.speedCost.fast + usage.speedCost.ultrafast > 0 ? (
                <UsageShareBar
                  label={gt`Cost by speed`}
                  segments={speedCostSegments(usage.speedCost)}
                  format={(value: number) => formatUsd(value, locale)}
                  aside={<SpeedPremium premiumUsd={usage.speedCost.premium} />}
                />
              ) : null}
            </div>
          </div>
        </DialogPanel>
        {anyUnpriced ? (
          <DialogFooter variant="bare" className="items-center sm:justify-between">
            <span className="text-xs text-muted-foreground sm:flex-1">
              {model.unpricedTokens > 0
                ? gt`${plural(
                    { n: Math.round(model.unpricedTokens) },
                    {
                      one: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} token has no known price`,
                      other: part`${{ tokens: formatTokens(model.unpricedTokens, locale) }} tokens have no known price`,
                    },
                  )}`
                : gt`Some baseline tokens had no known price`}
            </span>
            <Button onClick={onSetPrice}>
              <T>Set price</T>
            </Button>
          </DialogFooter>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

export function SpeedPremium({ premiumUsd }: { readonly premiumUsd: number }) {
  const locale = useLocale();
  return (
    <span className="text-xs text-muted-foreground">
      <T>
        Premium{" "}
        <span className="text-foreground tabular-nums">
          <Var>{formatUsd(premiumUsd, locale)}</Var>
        </span>
      </T>
    </span>
  );
}
