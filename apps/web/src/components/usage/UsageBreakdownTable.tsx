import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageReportingKind, UsageSummaryInput } from "@t3tools/contracts/usage";
import {
  computeMetricDelta,
  type UsageComparisonSummary,
  type UsageMetricDelta,
} from "@t3tools/shared/usageCompare";
import {
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import {
  isModelCostUnknown,
  type DailyTotals,
  type HourlyTotals,
  type MergedUsage,
} from "@t3tools/shared/usageMerge";
import { CalendarIcon, ChevronDownIcon, ClockIcon, CpuIcon } from "lucide-react";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";

import { ProviderMark } from "~/fork/usage/ProviderMark";
import { UsageDeltaBadge } from "~/fork/usage/UsageCompareBar";
import {
  ModelEfficiencyCell,
  ModelEfficiencyComparisonCell,
} from "~/fork/usage/UsageQuotaEfficiencyDisplay";
import { useClientSettings } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import type { EnvironmentQuotaHistoryStatus } from "~/state/usage";
import { UsageMeter } from "../chat/UsageMeter";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  breakdownHourLabel,
  modelShare,
  sortModelsByTokens,
  splitMinorModels,
} from "./usageBreakdown";
import { figureClass } from "./usageLayout";
import type { UsageChartMetric } from "./UsageProviderChart";
import { isNativeUsageProvider, REPORTING_PRESENTATION } from "./usageProviders";

const ROW =
  "group/row relative isolate h-10 border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums";
const FIRST_CELL =
  "text-left before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors group-hover/row:before:bg-muted/50 group-has-focus-visible/row:before:ring-2 group-has-focus-visible/row:before:ring-ring group-has-focus-visible/row:before:ring-inset";
const HEAD = "h-9 border-b border-border text-right text-xs text-muted-foreground";
/** The first column ends where the page's drawings begin. */
const NAME_COLUMN = "text-left font-normal @4xl/usage-page:w-90";

function formatSignedValue(delta: number | null, format: (value: number) => string): string {
  if (delta === null || !Number.isFinite(delta)) return "-";
  if (delta === 0 || Object.is(delta, -0)) return format(0);
  const abs = format(Math.abs(delta));
  return delta > 0 ? `+${abs}` : `-${abs}`;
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

export interface UsageBreakdownComparisonContext {
  readonly summary: UsageComparisonSummary<UsageReportingKind>;
  readonly shownWindowB: UsageSummaryInput;
  readonly mergedB: MergedUsage<UsageReportingKind>;
  readonly periodsA: readonly string[];
  readonly periodsB: readonly string[];
  readonly baselineReady: boolean;
  readonly baselineUnavailable: boolean;
  readonly currentAllUnpriced: boolean;
  readonly baselineAllUnpriced: boolean;
  readonly quotaHistoryBByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryBPending: boolean;
}

interface BreakdownProps {
  readonly merged: MergedUsage<UsageReportingKind>;
  readonly metric: UsageChartMetric;
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryPending: boolean;
  readonly comparison: UsageBreakdownComparisonContext | null;
}

interface TimeProps extends BreakdownProps {
  readonly shownWindow: UsageSummaryInput;
  readonly hours: readonly string[];
  readonly hour12: boolean;
  readonly activeProviders: readonly UsageReportingKind[];
  readonly loading: boolean;
}

export function UsageBreakdown({
  onSelectModel,
  ...props
}: TimeProps & { readonly onSelectModel: (key: string) => void }) {
  const gt = useGT();
  const [breakdown, setBreakdown] = useState<"model" | "time">("model");
  const hourly = props.shownWindow.resolution === "hour";
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Breakdown</T>
        </h2>
        <ToggleGroup
          aria-label={gt`Usage breakdown`}
          variant="segmented"
          value={[breakdown]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "model" || value === "time") setBreakdown(value);
          }}
        >
          <Toggle value="model">
            <CpuIcon className="size-3.5" aria-hidden />
            {gt`Model`}
          </Toggle>
          <Toggle value="time">
            {hourly ? (
              <ClockIcon className="size-3.5" aria-hidden />
            ) : (
              <CalendarIcon className="size-3.5" aria-hidden />
            )}
            {hourly ? gt`Hour` : gt`Day`}
          </Toggle>
        </ToggleGroup>
      </div>
      {breakdown === "model" ? (
        props.comparison ? (
          <CompareModelTable
            metric={props.metric}
            loadingProviders={props.loadingProviders}
            quotaHistoryByEnvironment={props.quotaHistoryByEnvironment}
            quotaHistoryPending={props.quotaHistoryPending}
            comparison={props.comparison}
            onSelectModel={onSelectModel}
          />
        ) : (
          <ModelTable
            merged={props.merged}
            metric={props.metric}
            loadingProviders={props.loadingProviders}
            quotaHistoryByEnvironment={props.quotaHistoryByEnvironment}
            quotaHistoryPending={props.quotaHistoryPending}
            comparison={null}
            onSelectModel={onSelectModel}
          />
        )
      ) : props.comparison ? (
        <CompareTimeTable
          merged={props.merged}
          metric={props.metric}
          shownWindow={props.shownWindow}
          hour12={props.hour12}
          loading={props.loading}
          comparison={props.comparison}
        />
      ) : (
        <TimeTable {...props} />
      )}
    </section>
  );
}

const SECOND_FIGURE = "hidden @xl/usage-page:table-cell";

function ModelTable({
  merged,
  metric,
  loadingProviders,
  quotaHistoryByEnvironment,
  quotaHistoryPending,
  onSelectModel,
}: BreakdownProps & { readonly onSelectModel: (key: string) => void }) {
  const gt = useGT();
  const locale = useLocale();
  const quotaEfficiencyScale = useClientSettings((settings) => settings.usageQuotaEfficiencyScale);
  const [expanded, setExpanded] = useState(false);
  const { main, minor } = splitMinorModels(
    metric === "tokens" ? sortModelsByTokens(merged.models) : merged.models,
  );
  const peak = Math.max(...merged.models.map((model) => modelShare(model, metric) ?? 0), 0);
  const costClass = metric === "cost" ? "text-foreground" : SECOND_FIGURE;
  const tokensClass = metric === "tokens" ? "text-foreground" : SECOND_FIGURE;

  return (
    <div>
      <table className="w-full table-fixed text-sm">
        <thead>
          <tr className={HEAD}>
            <th className={NAME_COLUMN}>
              <T>Model</T>
            </th>
            <th className="w-14 font-normal @xl/usage-page:w-2/5 @xl/usage-page:text-left @4xl/usage-page:w-auto">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th
              className={cn(
                "w-22 font-normal @xl/usage-page:w-24 @4xl/usage-page:w-32",
                metric !== "cost" && SECOND_FIGURE,
              )}
            >
              <T>Cost</T>
            </th>
            <th
              className={cn(
                "w-16 font-normal @xl/usage-page:w-18 @4xl/usage-page:w-28",
                metric !== "tokens" && SECOND_FIGURE,
              )}
            >
              <T>Tokens</T>
            </th>
            {metric === "tokens" ? (
              <th className="w-40 pl-4 font-normal">
                {quotaEfficiencyScale === "per_100_percent" ? (
                  <T>Tokens / 100%</T>
                ) : (
                  <T>Tokens / 1%</T>
                )}
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {[...main, ...(expanded ? minor : [])].map((model) => {
            const key = `${model.provider}:${model.model}`;
            const share = modelShare(model, metric);
            const rowFigures = figureClass(loadingProviders.has(model.provider));
            return (
              <tr key={key} className={ROW}>
                <td className={FIRST_CELL}>
                  <ModelButton
                    provider={model.provider}
                    name={model.model}
                    onClick={() => onSelectModel(key)}
                  />
                </td>
                <td className={rowFigures}>
                  {share === null ? null : (
                    <ShareBar
                      share={share}
                      peak={peak}
                      color={REPORTING_PRESENTATION[model.provider].color}
                    />
                  )}
                </td>
                <td className={cn(costClass, rowFigures)}>
                  {isModelCostUnknown(model) ? (
                    <span className="text-muted-foreground">
                      <T>Unpriced</T>
                    </span>
                  ) : (
                    formatUsd(model.costUsd, locale)
                  )}
                </td>
                <td className={cn(tokensClass, rowFigures)}>
                  {formatTokens(model.totalTokens, locale)}
                </td>
                {metric === "tokens" ? (
                  <td className={cn("pl-4 text-right", rowFigures)}>
                    {isNativeUsageProvider(model.provider) ? (
                      <ModelEfficiencyCell
                        provider={model.provider}
                        model={model.model}
                        quotaHistoryByEnvironment={quotaHistoryByEnvironment}
                        isPending={quotaHistoryPending}
                      />
                    ) : (
                      "-"
                    )}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      {merged.models.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          <T>No activity in this window.</T>
        </p>
      ) : null}
      {minor.length > 0 ? (
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="relative isolate flex h-10 w-full cursor-pointer items-center gap-2 border-b border-border/50 text-sm text-muted-foreground outline-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors hover:before:bg-muted/50 focus-visible:before:ring-2 focus-visible:before:ring-ring focus-visible:before:ring-inset"
        >
          <ChevronDownIcon aria-hidden className={cn("size-4", expanded && "rotate-180")} />
          {expanded ? gt`Show less` : gt`Show ${{ count: minor.length }} more`}
        </button>
      ) : null}
    </div>
  );
}

function CompareModelTable({
  metric,
  loadingProviders,
  quotaHistoryByEnvironment,
  quotaHistoryPending,
  comparison,
  onSelectModel,
}: {
  readonly metric: UsageChartMetric;
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly quotaHistoryByEnvironment: ReadonlyMap<EnvironmentId, EnvironmentQuotaHistoryStatus>;
  readonly quotaHistoryPending: boolean;
  readonly comparison: UsageBreakdownComparisonContext;
  readonly onSelectModel: (key: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const quotaEfficiencyScale = useClientSettings((settings) => settings.usageQuotaEfficiencyScale);
  const { baselineReady, baselineUnavailable } = comparison;
  const formatMetric = (value: number) =>
    metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale);

  const compareModels = [...comparison.summary.models].toSorted((left, right) => {
    if (metric === "tokens") {
      return (
        (right.current?.totalTokens ?? 0) - (left.current?.totalTokens ?? 0) ||
        (right.baseline?.totalTokens ?? 0) - (left.baseline?.totalTokens ?? 0) ||
        (right.current?.costUsd ?? 0) - (left.current?.costUsd ?? 0)
      );
    }
    return (
      (right.current?.costUsd ?? 0) - (left.current?.costUsd ?? 0) ||
      (right.baseline?.costUsd ?? 0) - (left.baseline?.costUsd ?? 0) ||
      (right.current?.totalTokens ?? 0) - (left.current?.totalTokens ?? 0)
    );
  });
  const compareModelsPeak = compareModels.reduce(
    (peak, entry) =>
      Math.max(
        peak,
        metric === "tokens"
          ? Math.max(entry.current?.totalTokens ?? 0, entry.baseline?.totalTokens ?? 0)
          : Math.max(entry.current?.costUsd ?? 0, entry.baseline?.costUsd ?? 0),
      ),
    0,
  );

  return (
    <div
      className="-mx-2 overflow-x-auto px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      role="region"
      aria-label={gt`Usage comparison by model`}
      tabIndex={0}
    >
      <table className="w-full text-sm">
        <thead>
          <tr className={HEAD}>
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th className="w-full py-2 text-left font-normal">
              <T>Model</T>
            </th>
            <th className="py-2 pl-4 font-normal">
              <T>Cost</T>
            </th>
            <th className="hidden py-2 pl-4 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th className="py-2 pl-4 font-normal">
              <T>Tokens</T>
            </th>
            <th className="py-2 pl-4 font-normal">
              <T>Baseline</T>
            </th>
            <th className={cn("py-2 pl-4 font-normal", metric !== "tokens" && "pr-2")}>
              <T>Delta</T>
            </th>
            {metric === "tokens" ? (
              <th className="py-2 pr-2 pl-4 font-normal">
                {quotaEfficiencyScale === "per_100_percent" ? (
                  <T>Tokens / 100%</T>
                ) : (
                  <T>Tokens / 1%</T>
                )}
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {compareModels.length === 0 ? (
            <tr>
              <td
                colSpan={metric === "tokens" ? 8 : 7}
                className="py-6 text-center text-muted-foreground"
              >
                <T>No activity in either window.</T>
              </td>
            </tr>
          ) : (
            compareModels.map((entry, index) => {
              const key = `${entry.provider}:${entry.model}`;
              const cur = entry.current;
              const base = entry.baseline;
              const currentVal =
                metric === "tokens" ? (cur?.totalTokens ?? 0) : (cur?.costUsd ?? 0);
              const hasBar = currentVal > 0 && compareModelsPeak > 0;
              const curShare = cur ? modelShare(cur, metric) : 0;
              const baseShare = base ? modelShare(base, metric) : 0;
              const shareDelta =
                curShare !== null && baseShare !== null
                  ? withBaselineStatus(
                      computeMetricDelta(curShare * 100, baseShare * 100, "percent"),
                      baselineReady,
                      baselineUnavailable,
                    )
                  : null;
              const activeDelta = withBaselineStatus(
                metric === "tokens" ? entry.tokens : entry.cost,
                baselineReady,
                baselineUnavailable,
              );
              const rowFigures = figureClass(loadingProviders.has(entry.provider));
              const currentCostUnknown = cur !== null && isModelCostUnknown(cur);
              const baselineCostUnknown = base !== null && isModelCostUnknown(base);
              return (
                <tr
                  key={key}
                  className="relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50"
                >
                  <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                  <td className="py-2.5 text-left whitespace-normal">
                    <button
                      type="button"
                      onClick={() => onSelectModel(key)}
                      className={cn(
                        "flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0",
                        !hasBar && "py-1",
                      )}
                    >
                      <ProviderMark provider={entry.provider} className="size-3.5" />
                      {entry.model}
                    </button>
                    {hasBar ? (
                      <div
                        aria-hidden
                        className={cn("relative mt-1.5 h-1.5 max-w-48 rounded-xs", rowFigures)}
                        style={{ color: REPORTING_PRESENTATION[entry.provider].color }}
                      >
                        <UsageMeter fill={(currentVal / compareModelsPeak) * 100} />
                      </div>
                    ) : null}
                  </td>
                  <td className={cn("py-2.5 pl-4 text-foreground", rowFigures)}>
                    {currentCostUnknown ? (
                      <span className="text-muted-foreground">
                        <T>Unpriced</T>
                      </span>
                    ) : (
                      formatUsd(cur?.costUsd ?? 0, locale)
                    )}
                  </td>
                  <td className={cn("hidden py-2.5 pl-4 sm:table-cell", rowFigures)}>
                    {curShare === null ? (
                      ""
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <span>{formatPercent(curShare, undefined, locale)}</span>
                        {shareDelta && baselineReady && !baselineUnavailable ? (
                          <UsageDeltaBadge delta={shareDelta} compact />
                        ) : null}
                      </span>
                    )}
                  </td>
                  <td className={cn("py-2.5 pl-4", rowFigures)}>
                    {formatTokens(cur?.totalTokens ?? 0, locale)}
                  </td>
                  <td className={cn("py-2.5 pl-4", rowFigures)}>
                    {!baselineReady ? (
                      <Skeleton className="ms-auto h-4 w-16" />
                    ) : baselineUnavailable ? (
                      gt`Unavailable`
                    ) : metric === "cost" && baselineCostUnknown ? (
                      gt`Unpriced`
                    ) : metric === "cost" ? (
                      formatUsd(base?.costUsd ?? 0, locale)
                    ) : (
                      formatTokens(base?.totalTokens ?? 0, locale)
                    )}
                  </td>
                  <td className={cn("py-2.5 pl-4", metric !== "tokens" && "pr-2", rowFigures)}>
                    {!baselineReady ? (
                      <Skeleton className="ms-auto h-4 w-14" />
                    ) : (
                      <span className="inline-flex items-center justify-end gap-1.5">
                        {baselineReady &&
                        !baselineUnavailable &&
                        activeDelta.state !== "unpriced" ? (
                          <span className="text-xs text-muted-foreground">
                            {formatSignedValue(
                              activeDelta.suppressRawTotalPct
                                ? activeDelta.dailyAvgDelta
                                : activeDelta.delta,
                              formatMetric,
                            )}
                          </span>
                        ) : null}
                        <UsageDeltaBadge
                          delta={activeDelta}
                          mode={activeDelta.suppressRawTotalPct ? "dailyAvg" : "total"}
                          metricLabel={entry.model}
                          compact
                        />
                      </span>
                    )}
                  </td>
                  {metric === "tokens" ? (
                    <td className={cn("py-2.5 pr-2 pl-4 text-right", rowFigures)}>
                      {isNativeUsageProvider(entry.provider) ? (
                        <ModelEfficiencyComparisonCell
                          provider={entry.provider}
                          model={entry.model}
                          quotaHistoryA={quotaHistoryByEnvironment}
                          quotaHistoryB={comparison.quotaHistoryBByEnvironment}
                          pendingA={quotaHistoryPending}
                          pendingB={comparison.quotaHistoryBPending}
                          baselineReady={baselineReady}
                          baselineUnavailable={baselineUnavailable}
                        />
                      ) : (
                        "-"
                      )}
                    </td>
                  ) : null}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

function ModelButton({
  provider,
  name,
  onClick,
}: {
  readonly provider: UsageReportingKind;
  readonly name: string;
  readonly onClick: () => void;
}) {
  const [cutOff, setCutOff] = useState(false);
  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={onClick}
          className="flex max-w-full cursor-pointer items-center gap-2 pr-3 text-left text-foreground outline-none after:absolute after:-inset-x-2 after:inset-y-0 @4xl/usage-page:pr-8"
        />
      }
      label={name}
      align="start"
      disabled={!cutOff}
    >
      <ProviderMark provider={provider} className="size-4" />
      <span
        ref={(label) => {
          if (label === null) return;
          return observeResize(label, () => setCutOff(label.scrollWidth > label.clientWidth));
        }}
        className="truncate"
      >
        {name}
      </span>
    </SharedTooltipTrigger>
  );
}

/** A piece of the chart on its side: its dithered fill, its line at the tip, then the share. */
function ShareBar({
  share,
  peak,
  color,
}: {
  readonly share: number;
  /** The largest share, which gets the longest bar. */
  readonly peak: number;
  readonly color: string;
}) {
  const locale = useLocale();
  return (
    <div className="flex items-center justify-end gap-2 @xl/usage-page:justify-start">
      {share > 0 && peak > 0 ? (
        <span
          aria-hidden
          className="relative hidden h-2.5 shrink-0 rounded-xs @xl/usage-page:block"
          style={{ color, width: `max(2px, calc(min(100% - 4rem, 300px) * ${share / peak}))` }}
        >
          <UsageMeter fill={100} />
        </span>
      ) : null}
      {formatPercent(share, undefined, locale)}
    </div>
  );
}

function CompareTimeTable({
  merged,
  metric,
  shownWindow,
  hour12,
  loading,
  comparison,
}: {
  readonly merged: MergedUsage<UsageReportingKind>;
  readonly metric: UsageChartMetric;
  readonly shownWindow: UsageSummaryInput;
  readonly hour12: boolean;
  readonly loading: boolean;
  readonly comparison: UsageBreakdownComparisonContext;
}) {
  const gt = useGT();
  const locale = useLocale();
  const shownHourly = shownWindow.resolution === "hour";
  const formatMetric = (value: number) =>
    metric === "cost" ? formatUsd(value, locale) : formatTokens(value, locale);
  const {
    periodsA,
    periodsB,
    baselineReady,
    baselineUnavailable,
    currentAllUnpriced,
    baselineAllUnpriced,
    mergedB,
    shownWindowB,
  } = comparison;
  const entriesA: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    shownHourly ? merged.hourly : merged.daily;
  const entriesB: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    baselineReady && !baselineUnavailable ? (shownHourly ? mergedB.hourly : mergedB.daily) : [];
  const byPeriodA = new Map<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >(entriesA.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]));
  const byPeriodB = new Map<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >(entriesB.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]));
  const alignedSlotIndices = Array.from(
    { length: Math.max(periodsA.length, periodsB.length) },
    (_, index) => index,
  );

  return (
    <div
      className="-mx-2 overflow-x-auto px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      role="region"
      aria-label={gt`Usage comparison by time`}
      tabIndex={0}
    >
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="py-2 pl-2 font-normal">
              <T>Period A</T>
            </th>
            <th className="py-2 pl-4 text-right font-normal">
              {metric === "tokens" ? gt`Current (Tokens)` : gt`Current (USD)`}
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Period B</T>
            </th>
            <th className="py-2 pl-4 text-right font-normal">
              {metric === "tokens" ? gt`Baseline (Tokens)` : gt`Baseline (USD)`}
            </th>
            <th className="py-2 pr-2 pl-4 text-right font-normal">
              <T>Delta</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {alignedSlotIndices.length === 0 ? (
            <tr>
              <td colSpan={5} className="py-6 text-center text-muted-foreground">
                <T>No activity in either window.</T>
              </td>
            </tr>
          ) : (
            alignedSlotIndices.map((index) => {
              const periodA = periodsA[index];
              const periodB = periodsB[index];
              const entryA = periodA !== undefined ? byPeriodA.get(periodA) : undefined;
              const entryB =
                baselineReady && !baselineUnavailable && periodB !== undefined
                  ? byPeriodB.get(periodB)
                  : undefined;
              const valA =
                periodA !== undefined
                  ? metric === "tokens"
                    ? (entryA?.totalTokens ?? 0)
                    : (entryA?.costUsd ?? 0)
                  : null;
              const valB =
                baselineReady && !baselineUnavailable && periodB !== undefined
                  ? metric === "tokens"
                    ? (entryB?.totalTokens ?? 0)
                    : (entryB?.costUsd ?? 0)
                  : null;
              const slotAUnpriced =
                metric === "cost" && currentAllUnpriced && (entryA?.totalTokens ?? 0) > 0;
              const slotBUnpriced =
                metric === "cost" && baselineAllUnpriced && (entryB?.totalTokens ?? 0) > 0;
              const rowDelta =
                valA !== null && valB !== null
                  ? computeMetricDelta(valA, valB, metric === "tokens" ? "tokens" : "currency", {
                      currentUnpriced: slotAUnpriced,
                      baselineUnpriced: slotBUnpriced,
                    })
                  : null;
              const formatSlotLabel = (
                period: string | undefined,
                allPeriods: readonly string[],
                tz: string,
              ) => {
                if (period === undefined) return "-";
                return shownHourly
                  ? breakdownHourLabel(period, allPeriods, tz, hour12, locale)
                  : formatDayShort(period, locale);
              };
              return (
                <tr
                  key={`${periodA ?? `missing-a-${index}`}:${periodB ?? `missing-b-${index}`}`}
                  className="border-b border-border/50 transition-colors hover:bg-muted/50"
                >
                  <td className="py-2 pl-2 text-foreground">
                    {formatSlotLabel(periodA, periodsA, shownWindow.timeZone)}
                  </td>
                  <td
                    className={cn(
                      "py-2 pl-4 text-right text-foreground tabular-nums",
                      figureClass(loading),
                    )}
                  >
                    {valA !== null ? (slotAUnpriced ? gt`Unpriced` : formatMetric(valA)) : "-"}
                  </td>
                  <td className="py-2 pl-6 text-muted-foreground">
                    {formatSlotLabel(periodB, periodsB, shownWindowB.timeZone)}
                  </td>
                  <td
                    className={cn(
                      "py-2 pl-4 text-right text-muted-foreground tabular-nums",
                      figureClass(loading),
                    )}
                  >
                    {!baselineReady ? (
                      <Skeleton className="ms-auto h-4 w-16" />
                    ) : baselineUnavailable ? (
                      gt`Unavailable`
                    ) : valB !== null ? (
                      slotBUnpriced ? (
                        gt`Unpriced`
                      ) : (
                        formatMetric(valB)
                      )
                    ) : (
                      "-"
                    )}
                  </td>
                  <td className="py-2 pr-2 pl-4 text-right tabular-nums">
                    {!baselineReady ? (
                      <Skeleton className="ms-auto h-4 w-14" />
                    ) : baselineUnavailable ? (
                      <span className="text-xs text-muted-foreground">{gt`Unavailable`}</span>
                    ) : rowDelta === null ? (
                      <span className="text-muted-foreground">-</span>
                    ) : (
                      <span className="inline-flex items-center justify-end gap-1.5">
                        <span className="text-xs text-muted-foreground">
                          {formatSignedValue(rowDelta.delta, formatMetric)}
                        </span>
                        <UsageDeltaBadge delta={rowDelta} compact />
                      </span>
                    )}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}

function TimeTable({
  merged,
  metric,
  shownWindow,
  hours,
  hour12,
  activeProviders,
  loadingProviders,
  loading,
}: TimeProps) {
  const gt = useGT();
  const locale = useLocale();
  const hourly = shownWindow.resolution === "hour";
  const periods: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] = (
    hourly ? merged.hourly : merged.daily
  ).toReversed();
  const format = (totals: { costUsd: number; totalTokens: number } | undefined, tokens: boolean) =>
    tokens
      ? formatTokens(totals?.totalTokens ?? 0, locale)
      : formatUsd(totals?.costUsd ?? 0, locale);
  const byTokens = metric === "tokens";

  return (
    <div
      className="-mx-2 overflow-x-auto px-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      role="region"
      aria-label={gt`Usage breakdown by time`}
      tabIndex={0}
    >
      <table className="w-full text-sm whitespace-nowrap">
        <thead>
          <tr className={HEAD}>
            <th className={NAME_COLUMN}>{hourly ? gt`Hour` : gt`Day`}</th>
            {activeProviders.map((provider) => (
              <th key={provider} className="pl-6 font-normal">
                {REPORTING_PRESENTATION[provider].label}
              </th>
            ))}
            <th className="pl-6 font-normal">
              <T>Total</T>
            </th>
            <th className="pl-6 font-normal">{byTokens ? gt`Cost` : gt`Tokens`}</th>
          </tr>
        </thead>
        <tbody>
          {periods.length === 0 ? (
            <tr>
              <td
                colSpan={activeProviders.length + 3}
                className="py-6 text-center text-muted-foreground"
              >
                <T>No activity in this window.</T>
              </td>
            </tr>
          ) : (
            periods.map((period) => (
              <tr key={"hourStart" in period ? period.hourStart : period.day} className={ROW}>
                <td className={cn(FIRST_CELL, "text-foreground")}>
                  {"hourStart" in period
                    ? breakdownHourLabel(
                        period.hourStart,
                        hours,
                        shownWindow.timeZone,
                        hour12,
                        locale,
                      )
                    : formatDayShort(period.day, locale)}
                </td>
                {activeProviders.map((provider) => (
                  <td
                    key={provider}
                    className={cn("pl-6", figureClass(loadingProviders.has(provider)))}
                  >
                    {format(period.byProvider.get(provider), byTokens)}
                  </td>
                ))}
                <td className={cn("pl-6 text-foreground", figureClass(loading))}>
                  {format(period, byTokens)}
                </td>
                <td className={cn("pl-6", figureClass(loading))}>{format(period, !byTokens)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}
