import type { UsageProviderKind, UsageSummaryInput } from "@t3tools/contracts/usage";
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
import { ChevronDownIcon } from "lucide-react";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";

import { UsageMeter } from "../chat/UsageMeter";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  breakdownHourLabel,
  modelShare,
  sortModelsByTokens,
  splitMinorModels,
} from "./usageBreakdown";
import { figureClass, USAGE_NAME_COLUMN } from "./usageLayout";
import type { UsageChartMetric } from "./UsageProviderChart";
import { UsageProviderMark } from "./UsageProviderMark";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const ROW =
  "group/row relative isolate h-10 border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums";
/**
 * The row's first cell. Text starts on the page's edge, so the row's hover fill reaches a little past
 * it. The fill hangs off a cell because a row's own pseudo-element would take a column.
 */
const FIRST_CELL =
  "text-left before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors group-hover/row:before:bg-muted/50 group-has-focus-visible/row:before:ring-2 group-has-focus-visible/row:before:ring-ring group-has-focus-visible/row:before:ring-inset";
const HEAD = "h-9 border-b border-border text-right text-xs text-muted-foreground";
/** The first column ends where the page's drawings begin. */
const NAME_COLUMN = cn("text-left font-normal", USAGE_NAME_COLUMN);

interface BreakdownProps {
  readonly merged: MergedUsage;
  readonly metric: UsageChartMetric;
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
}

interface TimeProps extends BreakdownProps {
  readonly shownWindow: UsageSummaryInput;
  readonly hours: readonly string[];
  readonly hour12: boolean;
  readonly activeProviders: readonly UsageProviderKind[];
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
          <Toggle value="model">{gt`Model`}</Toggle>
          <Toggle value="time">{hourly ? gt`Hour` : gt`Day`}</Toggle>
        </ToggleGroup>
      </div>
      {breakdown === "model" ? (
        <ModelTable
          merged={props.merged}
          metric={props.metric}
          loadingProviders={props.loadingProviders}
          onSelectModel={onSelectModel}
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
  onSelectModel,
}: BreakdownProps & { readonly onSelectModel: (key: string) => void }) {
  const gt = useGT();
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const { main, minor } = splitMinorModels(
    metric === "tokens" ? sortModelsByTokens(merged.models) : merged.models,
  );
  const peak = Math.max(...merged.models.map((model) => modelShare(model, metric) ?? 0));
  // A narrow page keeps only the tab's own figure, so names that differ at the end stay apart.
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
                      color={PROVIDER_PRESENTATION[model.provider].color}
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
              </tr>
            );
          })}
        </tbody>
      </table>
      {/* Below the table: a cell spanning columns a narrow page hides would bring them back. */}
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
          className="relative isolate flex h-10 w-full items-center gap-2 border-b border-border/50 text-sm text-muted-foreground outline-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-md before:transition-colors hover:before:bg-muted/50 focus-visible:before:ring-2 focus-visible:before:ring-ring focus-visible:before:ring-inset"
        >
          <ChevronDownIcon aria-hidden className={cn("size-4", expanded && "rotate-180")} />
          {expanded ? gt`Show less` : gt`Show ${{ count: minor.length }} more`}
        </button>
      ) : null}
    </div>
  );
}

function ModelButton({
  provider,
  name,
  onClick,
}: {
  readonly provider: UsageProviderKind;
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
          className="flex max-w-full items-center gap-2 pr-3 text-left text-foreground outline-none after:absolute after:-inset-x-2 after:inset-y-0 @4xl/usage-page:pr-8"
        />
      }
      label={name}
      align="start"
      disabled={!cutOff}
    >
      <UsageProviderMark provider={provider} className="size-4" />
      <span
        ref={(label) => {
          if (label === null) return;
          return observeResize(label, () => setCutOff(label.scrollWidth > label.clientWidth));
        }}
        // A touch screen has no hover to show the rest, so there the name wraps instead.
        className="truncate pointer-coarse:line-clamp-2 pointer-coarse:whitespace-normal pointer-coarse:[overflow-wrap:anywhere]"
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
      {share > 0 ? (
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
  const periods: readonly (DailyTotals | HourlyTotals)[] = (
    hourly ? merged.hourly : merged.daily
  ).toReversed();
  // Every column but the last follows the tab; the last one is the other measure.
  const format = (totals: { costUsd: number; totalTokens: number } | undefined, tokens: boolean) =>
    tokens
      ? formatTokens(totals?.totalTokens ?? 0, locale)
      : formatUsd(totals?.costUsd ?? 0, locale);
  const byTokens = metric === "tokens";

  return (
    <div
      className="-mx-2 overflow-x-auto px-2 outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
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
                {PROVIDER_PRESENTATION[provider].label}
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
