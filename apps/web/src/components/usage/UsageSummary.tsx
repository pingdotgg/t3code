import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageReportingKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import type {
  UsageComparisonSummary,
  UsageComparisonWindowsResult,
  UsageMetricDelta,
} from "@t3tools/shared/usageCompare";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { formatCacheSavings } from "@t3tools/shared/usageFormatCopy";
import { isModelCostUnknown, type MergedUsage, type ModelTotals } from "@t3tools/shared/usageMerge";
import { InfoIcon, PinIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var, plural, part } from "gt-react";
import { useState } from "react";

import { ProviderMark } from "~/fork/usage/ProviderMark";
import { UsageDeltaBadge } from "~/fork/usage/UsageCompareBar";
import { ProviderWindowEfficiencyLines } from "~/fork/usage/UsageQuotaEfficiencyDisplay";
import { cn } from "~/lib/utils";
import type { EnvironmentQuotaHistoryStatus } from "~/state/usage";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Skeleton } from "../ui/skeleton";
import { figureClass, USAGE_GRID } from "./usageLayout";
import {
  UsageProviderChart,
  type UsageChartMetric,
  type UsageProviderChartComparison,
} from "./UsageProviderChart";
import type { UsageChartView } from "./usagePagePreferences";
import {
  isNativeUsageProvider,
  LOGO_IS_CHART_KEY,
  REPORTING_PRESENTATION,
  rankProvidersByMetric,
} from "./usageProviders";

function formatSignedValue(delta: number | null, format: (value: number) => string): string {
  if (delta === null || !Number.isFinite(delta)) return "-";
  if (delta === 0 || Object.is(delta, -0)) return format(0);
  const abs = format(Math.abs(delta));
  return delta > 0 ? `+${abs}` : `-${abs}`;
}

function isProviderCostUnknown(
  models: readonly ModelTotals<UsageReportingKind>[],
  provider: UsageReportingKind,
): boolean {
  const owned = models.filter((model) => model.provider === provider);
  return owned.length > 0 && owned.every(isModelCostUnknown);
}

function withBaselineStatus(
  delta: UsageMetricDelta,
  baselineReady: boolean,
  baselineUnavailable: boolean,
): UsageMetricDelta {
  if (baselineReady && !baselineUnavailable) return delta;
  return {
    ...delta,
    state: "unavailable",
    baseline: null,
    delta: null,
    pct: null,
    pp: null,
    dailyAvgBaseline: null,
    dailyAvgDelta: null,
    dailyAvgPct: null,
  };
}

export interface UsageSummaryComparisonContext {
  readonly windows: UsageComparisonWindowsResult;
  readonly mergedB: MergedUsage<UsageReportingKind>;
  readonly summary: UsageComparisonSummary<UsageReportingKind>;
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
  readonly heroCurrentCostUnpriced: boolean;
  readonly chartCompare: UsageProviderChartComparison;
}

/** The total and each provider beside the chart they key. */
export function UsageSummary({
  pinned,
  setPinned,
  chartView,
  onChartViewChange,
  merged,
  metric,
  shownWindow,
  days,
  hours,
  hour12,
  activeProviders,
  providersWithDataA,
  providersWithDataB,
  loadingProviders,
  loading,
  showChatGptSharing,
  quotaHistoryByEnvironment,
  comparison,
}: {
  readonly pinned: UsageReportingKind | null;
  readonly setPinned: (value: UsageReportingKind | null) => void;
  readonly chartView: UsageChartView;
  readonly onChartViewChange: (view: UsageChartView) => void;
  readonly merged: MergedUsage<UsageReportingKind>;
  readonly metric: UsageChartMetric;
  readonly shownWindow: UsageSummaryInput;
  readonly days: readonly string[];
  readonly hours: readonly string[];
  readonly hour12: boolean;
  readonly activeProviders: readonly UsageReportingKind[];
  readonly providersWithDataA: ReadonlySet<UsageReportingKind>;
  readonly providersWithDataB: ReadonlySet<UsageReportingKind>;
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly loading: boolean;
  readonly showChatGptSharing: boolean;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly comparison: UsageSummaryComparisonContext | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [pointed, setPointed] = useState<UsageReportingKind | null>(null);

  const front = pinned && activeProviders.includes(pinned) ? pinned : pointed;
  // One provider has nothing to stand out from.
  const highlighted =
    comparison === null &&
    front !== null &&
    activeProviders.length > 1 &&
    activeProviders.includes(front)
      ? front
      : null;
  const rankedProviders = rankProvidersByMetric(activeProviders, merged.providers, metric);
  const unpricedShare = formatPercent(merged.costQuality.unpricedShare, undefined, locale);
  const sessionsLabel = (count: number) => {
    const formatted = formatCount(count, locale);
    return gt`${plural(
      { count },
      { one: part`${{ formatted }} session`, other: part`${{ formatted }} sessions` },
    )}`;
  };
  const formatMetric = (value: number) =>
    metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale);

  const baselineReady = comparison?.baselineReady ?? false;
  const baselineUnavailable = comparison?.baselineUnavailable ?? false;
  const heroDelta =
    comparison === null
      ? null
      : metric === "cost"
        ? comparison.summary.costUsd
        : comparison.summary.totalTokens;
  const heroCurrentCostUnpriced =
    metric === "cost" &&
    (comparison?.heroCurrentCostUnpriced === true ||
      (merged.records > 0 && merged.costQuality.unpricedShare >= 1));

  return (
    <section className={cn(USAGE_GRID, "gap-y-8")}>
      <div className="flex min-w-0 flex-col gap-4">
        {/* Raised by its line's empty top, so the figures reach the plot's top line. */}
        <div className="-mt-1 flex flex-col gap-1">
          <p
            className={cn(
              "text-4xl leading-none font-semibold text-foreground tabular-nums",
              figureClass(loading),
            )}
          >
            {metric === "cost"
              ? heroCurrentCostUnpriced
                ? gt`Unpriced`
                : formatUsd(merged.costUsd, locale)
              : formatTokens(merged.totalTokens, locale)}
          </p>
          {comparison && heroDelta ? (
            !baselineReady ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Skeleton className="h-4 w-28" />
                <span>{gt`Loading baseline…`}</span>
              </div>
            ) : baselineUnavailable ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <UsageDeltaBadge
                  delta={heroDelta}
                  metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                />
                <span>{gt`Baseline unavailable`}</span>
              </div>
            ) : heroDelta.state === "unpriced" ? (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                <UsageDeltaBadge
                  delta={heroDelta}
                  metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                />
                <span>
                  {gt`vs ${{
                    value:
                      heroDelta.baseline === null
                        ? gt`Unpriced`
                        : comparison.windows.isUnequalSpan
                          ? `${formatMetric(heroDelta.baseline / comparison.windows.spanDaysB)}${gt`/day`}`
                          : formatMetric(heroDelta.baseline),
                  }}`}
                </span>
              </div>
            ) : comparison.windows.isUnequalSpan ? (
              <div className="flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
                <span>
                  {gt`${{ current: formatMetric(heroDelta.current ?? 0) }} (${{ daysA: comparison.windows.spanDaysA }}d) vs ${{ baseline: formatMetric(heroDelta.baseline ?? 0) }} (${{ daysB: comparison.windows.spanDaysB }}d) · ${{ diff: formatSignedValue(heroDelta.delta, formatMetric) }}`}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>
                    {gt`${{ avgA: formatMetric(heroDelta.dailyAvgCurrent ?? 0) }}/day vs ${{ avgB: formatMetric(heroDelta.dailyAvgBaseline ?? 0) }}/day`}
                  </span>
                  <UsageDeltaBadge
                    delta={heroDelta}
                    mode="dailyAvg"
                    metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                    showNewBaselineHint
                  />
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                <UsageDeltaBadge
                  delta={heroDelta}
                  metricLabel={metric === "cost" ? gt`Cost` : gt`Tokens`}
                  showNewBaselineHint
                />
                <span>
                  {gt`${{ diff: formatSignedValue(heroDelta.delta, formatMetric) }} vs ${{ baseline: formatMetric(heroDelta.baseline ?? 0) }}`}
                </span>
              </div>
            )
          ) : null}
          <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <span>
              <span className={figureClass(loading)}>{sessionsLabel(merged.sessions)}</span>
              {comparison && baselineReady && !baselineUnavailable
                ? ` (${gt`${{ diff: formatSignedValue(comparison.summary.sessions.delta, (value) => formatCount(value, locale)) }} vs ${{ baseline: formatCount(comparison.summary.sessions.baseline ?? 0, locale) }}`})`
                : null}
              {metric === "cost" && `, ${gt`API estimate`}`}
            </span>
            {metric === "cost" &&
            (merged.costQuality.unpricedShare > 0 ||
              (comparison && baselineReady && comparison.mergedB.costQuality.unpricedShare > 0)) ? (
              <Popover>
                <PopoverTrigger
                  openOnHover
                  render={<InlineButton tone="muted" />}
                  aria-label={gt`Unpriced usage details`}
                >
                  <InfoIcon className="size-3" aria-hidden />
                </PopoverTrigger>
                <PopoverPopup side="top" tooltipStyle>
                  {comparison && baselineReady ? (
                    <T>
                      API estimate excludes <Var>{unpricedShare}</Var> unpriced current records (
                      <Var>
                        {formatPercent(
                          comparison.mergedB.costQuality.unpricedShare,
                          undefined,
                          locale,
                        )}
                      </Var>{" "}
                      baseline).
                    </T>
                  ) : (
                    <T>
                      API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
                    </T>
                  )}
                </PopoverPopup>
              </Popover>
            ) : null}
          </p>
          {comparison === null ? (
            <p className={cn("flex text-xs", figureClass(loading))}>
              <Popover>
                <PopoverTrigger
                  openOnHover
                  nativeButton={false}
                  render={
                    <span className="-mx-1 cursor-default rounded-xs px-1 text-muted-foreground tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" />
                  }
                >
                  {gt`Cache savings`} {formatCacheSavings(merged.costQuality, m, locale)}
                </PopoverTrigger>
                <PopoverPopup side="bottom" tooltipStyle>
                  {gt`Saved by cached input, at API prices`}
                </PopoverPopup>
              </Popover>
            </p>
          ) : null}
        </div>

        {showChatGptSharing ? (
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              <T>ChatGPT shared usage</T>
            </span>
            <ChatGptUsageButton size="xs" />
          </div>
        ) : null}

        {/* The last row ends on the plot's baseline. */}
        <ul
          className={cn(
            "-mx-2 flex flex-col @4xl/usage-page:mb-2",
            rankedProviders.length > 1 && "@4xl/usage-page:mt-auto",
          )}
        >
          {rankedProviders.map((provider) => {
            const totals = merged.providers.find((entry) => entry.provider === provider);
            const baselineTotals = comparison?.mergedB.providers.find(
              (entry) => entry.provider === provider,
            );
            const share = metric === "cost" ? (totals?.costShare ?? 0) : (totals?.tokenShare ?? 0);
            const providerLoading = loadingProviders.has(provider);
            const awaitingData =
              providerLoading &&
              !providersWithDataA.has(provider) &&
              !providersWithDataB.has(provider);
            const rawProviderDelta = comparison?.summary.providers.find(
              (entry) => entry.provider === provider,
            );
            const providerDelta =
              rawProviderDelta && comparison
                ? withBaselineStatus(
                    metric === "cost" ? rawProviderDelta.cost : rawProviderDelta.tokens,
                    baselineReady,
                    baselineUnavailable,
                  )
                : null;
            const currentProviderCostUnpriced =
              (providerDelta?.state === "unpriced" && providerDelta.current === null) ||
              (totals !== undefined && isProviderCostUnknown(merged.models, provider));
            const baselineProviderCostUnpriced =
              metric === "cost" &&
              providerDelta?.state === "unpriced" &&
              providerDelta.baseline === null;
            const unpricedProviderBaselineText = baselineProviderCostUnpriced
              ? gt`Unpriced`
              : comparison && comparison.windows.isUnequalSpan
                ? `${formatMetric((metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) / comparison.windows.spanDaysB)}${gt`/day`}`
                : formatMetric(
                    metric === "cost"
                      ? (baselineTotals?.costUsd ?? 0)
                      : (baselineTotals?.totalTokens ?? 0),
                  );
            const detailClass = cn(
              "text-xs text-muted-foreground tabular-nums",
              figureClass(providerLoading),
              awaitingData && "invisible",
            );
            return (
              <li key={provider} className="flex flex-col">
                <button
                  type="button"
                  aria-pressed={pinned === provider}
                  disabled={activeProviders.length < 2 || comparison !== null}
                  onClick={() => {
                    setPointed(null);
                    setPinned(pinned === provider ? null : provider);
                  }}
                  onPointerEnter={(event) => {
                    if (comparison === null && pinned === null && event.pointerType === "mouse") {
                      setPointed(provider);
                    }
                  }}
                  onPointerLeave={() => setPointed(null)}
                  onFocus={(event) => {
                    if (
                      comparison === null &&
                      pinned === null &&
                      event.currentTarget.matches(":focus-visible")
                    ) {
                      setPointed(provider);
                    }
                  }}
                  onBlur={() => setPointed(null)}
                  className={cn(
                    "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2 gap-y-0.5 rounded-md px-2 py-3 text-start outline-none transition-[opacity,background-color] enabled:cursor-pointer enabled:hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-border aria-pressed:ring-inset",
                    highlighted !== null && highlighted !== provider && "opacity-50",
                  )}
                >
                  <ProviderMark provider={provider} className="size-4" />
                  <span className="flex min-w-0 items-center gap-2 pe-2 text-sm text-foreground">
                    <span className="truncate">{REPORTING_PRESENTATION[provider].label}</span>
                    {pinned === provider ? (
                      <PinIcon aria-hidden className="size-3 shrink-0" />
                    ) : null}
                    {LOGO_IS_CHART_KEY.has(provider) ? null : (
                      <span
                        aria-hidden
                        className="size-2 shrink-0 rounded-xs"
                        style={{ backgroundColor: REPORTING_PRESENTATION[provider].color }}
                      />
                    )}
                  </span>
                  <span
                    className={cn(
                      "flex items-center justify-end gap-1.5 text-end text-sm font-medium text-foreground tabular-nums",
                      figureClass(providerLoading),
                    )}
                  >
                    {awaitingData
                      ? "-"
                      : metric === "cost" && currentProviderCostUnpriced
                        ? gt`Unpriced`
                        : formatMetric(
                            metric === "cost" ? (totals?.costUsd ?? 0) : (totals?.totalTokens ?? 0),
                          )}
                    {comparison && providerDelta ? (
                      !baselineReady ? (
                        <Skeleton className="h-4 w-12" />
                      ) : (
                        <UsageDeltaBadge
                          delta={providerDelta}
                          mode={providerDelta.suppressRawTotalPct ? "dailyAvg" : "total"}
                          metricLabel={REPORTING_PRESENTATION[provider].label}
                          compact
                        />
                      )
                    ) : null}
                  </span>
                  <span className={cn("col-start-2", detailClass)}>
                    {comparison
                      ? !baselineReady
                        ? gt`Loading baseline…`
                        : baselineUnavailable
                          ? gt`Baseline: Unavailable`
                          : providerDelta?.state === "unpriced"
                            ? baselineProviderCostUnpriced || comparison.windows.isUnequalSpan
                              ? gt`vs ${{ value: unpricedProviderBaselineText }}`
                              : gt`vs ${{ baseline: unpricedProviderBaselineText }} · ${{ share: formatPercent(share, undefined, locale) }}`
                            : comparison.windows.isUnequalSpan
                              ? gt`${{ avgA: formatMetric((metric === "cost" ? (totals?.costUsd ?? 0) : (totals?.totalTokens ?? 0)) / comparison.windows.spanDaysA) }}/day vs ${{ avgB: formatMetric((metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) / comparison.windows.spanDaysB) }}/day`
                              : gt`vs ${{ baseline: formatMetric(metric === "cost" ? (baselineTotals?.costUsd ?? 0) : (baselineTotals?.totalTokens ?? 0)) }} · ${{ share: formatPercent(share, undefined, locale) }}`
                      : sessionsLabel(totals?.sessions ?? 0)}
                  </span>
                  <span className={cn("text-end", detailClass)}>
                    {comparison ? null : formatPercent(share, undefined, locale)}
                  </span>
                </button>
                {metric === "tokens" && !awaitingData && isNativeUsageProvider(provider) ? (
                  <div className="px-2 pb-1">
                    <ProviderWindowEfficiencyLines
                      provider={provider}
                      quotaHistoryByEnvironment={quotaHistoryByEnvironment}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>

      {/* Moved into the gap so the plot, not its axis labels, starts on the shared line. */}
      <div className="min-w-0 @4xl/usage-page:-ms-14">
        <UsageProviderChart
          providers={rankedProviders}
          view={chartView}
          onViewChange={onChartViewChange}
          highlighted={highlighted}
          loadingProviders={
            new Set(activeProviders.filter((provider) => loadingProviders.has(provider)))
          }
          days={days}
          daily={merged.daily}
          hours={hours}
          hourly={merged.hourly}
          metric={metric}
          referenceTime={shownWindow.untilTime}
          resolution={shownWindow.resolution === "hour" ? "hour" : "day"}
          timeZone={shownWindow.timeZone}
          hour12={hour12}
          compare={comparison?.chartCompare}
        />
      </div>
    </section>
  );
}
