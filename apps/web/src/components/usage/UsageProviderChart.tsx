import { ProviderMark } from "~/fork/usage/ProviderMark";
import type { UsageReportingKind } from "@t3tools/contracts/usage";
import { computeMetricDelta, type UsageMetricDelta } from "@t3tools/shared/usageCompare";
import {
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatDeltaPercent, formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { BarChart3Icon, LayersIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import type { DailyTotals, HourlyTotals } from "@t3tools/shared/usageMerge";
import type { DitherSeries } from "~/lib/ditherPlot";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { UsageDitherPlot } from "./UsageDitherPlot";
import { axisPeriods, focusMask, niceScale, periodAt } from "./periodPlot";
import type { UsageChartView } from "./usagePagePreferences";
import { PROVIDER_ORDER, REPORTING_PRESENTATION } from "./usageProviders";

const VIEW_WIDTH = 960;
const VIEW_HEIGHT = 260;
const TICK_COUNT = 4;
const PLOT_TOP = 8;
const NONE_LOADING: ReadonlySet<UsageReportingKind> = new Set();
/** Below this share of the busiest period, the split between providers says nothing. */
const QUIET = 0.002;
const PLACEHOLDER_TICKS = Array.from({ length: TICK_COUNT + 1 }, (_, index) => index);
const FOCUS = "--usage-focus";

export type UsageChartMetric = "tokens" | "cost";

export interface UsageProviderChartComparison {
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals<UsageReportingKind>[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals<UsageReportingKind>[];
  readonly referenceTime: string | undefined;
  readonly loading?: boolean;
  readonly baselineUnavailable?: boolean;
  readonly currentUnpriced?: boolean;
  readonly baselineUnpriced?: boolean;
  readonly currentLabel: string;
  readonly baselineLabel: string;
}

interface UsageProviderChartProps {
  readonly providers: readonly UsageReportingKind[];
  readonly view?: UsageChartView;
  /** Shows the switch between Share and Amount views when multiple providers are present. */
  readonly onViewChange?: (view: UsageChartView) => void;
  /** Dims every other provider. */
  readonly highlighted?: UsageReportingKind | null;
  readonly loadingProviders?: ReadonlySet<UsageReportingKind>;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals<UsageReportingKind>[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals<UsageReportingKind>[];
  readonly metric: UsageChartMetric;
  readonly referenceTime: string | undefined;
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly compare?: UsageProviderChartComparison | undefined;
}

export interface DayColumn {
  readonly bands: readonly {
    readonly provider: UsageReportingKind;
    readonly value: number;
  }[];
  readonly total: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface CurveSegment {
  readonly from: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly to: Point;
}

interface ProviderValues {
  readonly provider: UsageReportingKind;
  readonly values: readonly number[];
  readonly loading: boolean;
}

function valueFor(
  totals: DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind> | undefined,
  provider: UsageReportingKind,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

function buildPeriodColumns(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>>,
  metric: UsageChartMetric,
): readonly DayColumn[] {
  return periods.map((period) => {
    const entry = byPeriod.get(period);
    const bands = PROVIDER_ORDER.map((provider) => ({
      provider,
      value: valueFor(entry, provider, metric),
    }));
    return { bands, total: bands.reduce((sum, band) => sum + band.value, 0) };
  });
}

function monotoneTangents(points: readonly Point[]): readonly number[] {
  const count = points.length;
  if (count < 2) return [0];

  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    const dx = (points[index + 1]?.x ?? 0) - (points[index]?.x ?? 0);
    const dy = (points[index + 1]?.y ?? 0) - (points[index]?.y ?? 0);
    slopes.push(dx === 0 ? 0 : dy / dx);
  }

  const tangents: number[] = Array.from({ length: count }, () => 0);
  tangents[0] = slopes[0] ?? 0;
  tangents[count - 1] = slopes[count - 2] ?? 0;
  for (let index = 1; index < count - 1; index += 1) {
    const previous = slopes[index - 1] ?? 0;
    const next = slopes[index] ?? 0;
    tangents[index] = previous * next <= 0 ? 0 : (previous + next) / 2;
  }

  for (let index = 0; index < count - 1; index += 1) {
    const slope = slopes[index] ?? 0;
    if (slope === 0) {
      tangents[index] = 0;
      tangents[index + 1] = 0;
      continue;
    }
    const a = (tangents[index] ?? 0) / slope;
    const b = (tangents[index + 1] ?? 0) / slope;
    const magnitude = a * a + b * b;
    if (magnitude > 9) {
      const scale = 3 / Math.sqrt(magnitude);
      tangents[index] = scale * a * slope;
      tangents[index + 1] = scale * b * slope;
    }
  }

  return tangents;
}

function smoothCurve(points: readonly Point[]): readonly CurveSegment[] {
  if (points.length < 2) return [];
  const tangents = monotoneTangents(points);
  const segments: CurveSegment[] = [];

  for (let index = 0; index < points.length - 1; index += 1) {
    const from = points[index];
    const to = points[index + 1];
    if (from === undefined || to === undefined) continue;
    const dx = to.x - from.x;
    segments.push({
      from,
      c1: { x: from.x + dx / 3, y: from.y + ((tangents[index] ?? 0) * dx) / 3 },
      c2: { x: to.x - dx / 3, y: to.y - ((tangents[index + 1] ?? 0) * dx) / 3 },
      to,
    });
  }
  return segments;
}

/** The curve's height at a position. Control points sit at thirds, so x runs evenly along a segment. */
function curveAt(segments: readonly CurveSegment[], x: number): number {
  const position = x * segments.length;
  const index = Math.min(segments.length - 1, Math.floor(position));
  const segment = segments[index];
  if (segment === undefined) return 0;
  const t = position - index;
  const u = 1 - t;
  return (
    u ** 3 * segment.from.y +
    3 * u * u * t * segment.c1.y +
    3 * u * t * t * segment.c2.y +
    t ** 3 * segment.to.y
  );
}

/** Reads a smooth line through the middle of every period, flat before the first and after the last. */
function smoothValues(values: readonly number[]) {
  const curve = smoothCurve(values.map((y, x) => ({ x, y })));
  const last = values.length - 1;
  return (x: number) =>
    curve.length === 0
      ? (values[0] ?? 0)
      : Math.max(0, curveAt(curve, Math.min(1, Math.max(0, (x * values.length - 0.5) / last))));
}

function buildDitherSeries(
  view: UsageChartView,
  providers: readonly ProviderValues[],
  totals: readonly number[],
  max: number,
): readonly Omit<DitherSeries, "strength">[] {
  const count = totals.length;
  const peak = Math.max(...totals, 0);
  const color = (provider: UsageReportingKind) => REPORTING_PRESENTATION[provider].color;

  if (view === "share") {
    const curves = providers.map((entry) => smoothValues(entry.values));
    // The amounts are smoothed, then split, so the bands always fill the square exactly.
    const edge = (x: number, upTo: number) => {
      const amounts = curves.map((curve) => curve(x));
      const total = amounts.reduce((sum, amount) => sum + amount, 0);
      if (total <= peak * QUIET) return 0;
      return amounts.slice(0, upTo).reduce((sum, amount) => sum + amount, 0) / total;
    };
    return providers.map(({ provider }, index) => ({
      key: provider,
      color: color(provider),
      base: (x) => edge(x, index),
      top: (x) => edge(x, index + 1),
    }));
  }

  return providers.map(({ provider }, index) => {
    const upTo = (x: number, columns: number, end: number) => {
      const period = periodAt(x, columns, count);
      if (period === null || max === 0) return 0;
      return (
        providers.slice(0, end).reduce((sum, entry) => sum + (entry.values[period] ?? 0), 0) / max
      );
    };
    return {
      key: provider,
      color: color(provider),
      base: (x, columns) => upTo(x, columns, index),
      top: (x, columns) => upTo(x, columns, index + 1),
    };
  });
}

/** Whole amounts need no cents; "$0.50" keeps them. */
function formatAxisUsd(ticks: readonly number[], locale: string) {
  if (!ticks.every(Number.isInteger)) return (value: number) => formatUsd(value, locale);
  const whole = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  return (value: number) => whole.format(value);
}

/** What the hovered period stands out of. */
function Focusable({ children }: { readonly children: React.ReactNode }) {
  return (
    <div className="absolute inset-0" style={{ maskImage: `var(${FOCUS}, none)` }}>
      {children}
    </div>
  );
}

function DitherChartTooltip({
  tooltipRef,
  label,
  column,
  providers,
  loadingProviders,
  pointed,
  format,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly label: string;
  readonly column: DayColumn | undefined;
  readonly providers: readonly UsageReportingKind[];
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  /** The band under the pointer. Its row stands out. */
  readonly pointed: UsageReportingKind | null;
  readonly format: (value: number) => string;
}) {
  const locale = useLocale();
  const partial = providers.some((provider) => loadingProviders.has(provider));
  const valueOf = (provider: UsageReportingKind) =>
    column?.bands.find((band) => band.provider === provider)?.value ?? 0;
  return (
    <div
      ref={tooltipRef}
      className="pointer-events-none absolute z-10 min-w-36 max-w-full rounded-xl border border-border/50 bg-popover px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1 text-muted-foreground">{label}</div>
      {providers.map((provider) => {
        const { label: providerLabel } = REPORTING_PRESENTATION[provider];
        return (
          <div
            key={provider}
            className={cn(
              "flex items-center justify-between gap-3",
              pointed !== null && pointed !== provider && "opacity-50",
            )}
          >
            <span className="flex items-center gap-1.5 text-foreground">
              <ProviderMark provider={provider} className="size-3" />
              {providerLabel}
            </span>
            <span
              className={cn(
                "flex gap-2 tabular-nums",
                loadingProviders.has(provider) ? "text-muted-foreground" : "text-foreground",
              )}
            >
              {format(valueOf(provider))}
              {providers.length > 1 ? (
                <span className="w-9 text-end text-muted-foreground">
                  {column && column.total > 0
                    ? formatPercent(valueOf(provider) / column.total, 0, locale)
                    : "-"}
                </span>
              ) : null}
            </span>
          </div>
        );
      })}
      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
        <span className="text-muted-foreground">
          <T>Total</T>
        </span>
        <span className={cn("tabular-nums", partial ? "text-muted-foreground" : "text-foreground")}>
          {format(column?.total ?? 0)}
          {providers.length > 1 ? <span className="inline-block w-11" /> : null}
        </span>
      </div>
    </div>
  );
}

function DitherChartPlot({
  periods,
  columns,
  providers,
  loadingProviders,
  pointed,
  format,
  formatTooltipPeriod,
  children,
}: {
  readonly periods: readonly string[];
  readonly columns: readonly DayColumn[];
  readonly providers: readonly UsageReportingKind[];
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly pointed: UsageReportingKind | null;
  readonly format: (value: number) => string;
  readonly formatTooltipPeriod: (period: string) => string;
  readonly children: React.ReactNode;
}) {
  const [hover, setHover] = useState<{ fraction: number; width: number } | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);
  const hoverIndex =
    hover === null || periods.length === 0
      ? null
      : Math.min(periods.length - 1, Math.floor(hover.fraction * periods.length));

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the hover tooltip through plot CSS variables before paint and on ResizeObserver
  useLayoutEffect(() => {
    if (hoverIndex === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverIndex, positionTooltip]);

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || periods.length === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    setHover({ fraction: localX / bounds.width, width: bounds.width });
  };

  const hoveredPeriod = hoverIndex === null ? undefined : periods[hoverIndex];

  return (
    <div
      ref={plotRef}
      className="relative flex min-w-0 flex-1 flex-col gap-4"
      style={
        hover === null || hoverIndex === null
          ? undefined
          : ({ [FOCUS]: focusMask(hoverIndex, periods.length, hover.width) } as React.CSSProperties)
      }
      onMouseMove={handleMove}
      onMouseLeave={() => {
        hoverPositionRef.current = null;
        setHover(null);
      }}
    >
      {children}
      {hoverIndex === null || hoveredPeriod === undefined ? null : (
        <DitherChartTooltip
          tooltipRef={tooltipRef}
          label={formatTooltipPeriod(hoveredPeriod)}
          column={columns[hoverIndex]}
          providers={providers}
          loadingProviders={loadingProviders}
          pointed={pointed}
          format={format}
        />
      )}
    </div>
  );
}

function UsageProviderDitherChart({
  providers,
  view: preferredView = "daily",
  onViewChange,
  highlighted = null,
  loadingProviders = NONE_LOADING,
  days,
  daily,
  hours,
  hourly,
  metric,
  referenceTime,
  resolution,
  timeZone,
  hour12,
}: Omit<UsageProviderChartProps, "compare">) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [pointed, setPointed] = useState<UsageReportingKind | null>(null);
  const periods = resolution === "hour" ? hours : days;
  const totals: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    resolution === "hour" ? hourly : daily;
  const byPeriod = new Map(
    totals.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]),
  );
  const columns = buildPeriodColumns(periods, byPeriod, metric);
  const totalValues = columns.map((column) => column.total);
  // The largest stands on the baseline.
  const stacked: readonly ProviderValues[] = providers
    .map((provider) => {
      const slot = PROVIDER_ORDER.indexOf(provider);
      return {
        provider,
        values: columns.map((column) => column.bands[slot]?.value ?? 0),
        loading: loadingProviders.has(provider),
      };
    })
    .filter((entry) => entry.values.some((value) => value > 0))
    .toSorted((a, b) => providers.indexOf(a.provider) - providers.indexOf(b.provider));
  const view = stacked.length > 1 ? preferredView : "daily";
  const peak = Math.max(...totalValues, 0);
  const waiting = peak === 0 && loadingProviders.size > 0;
  const scale =
    view === "share"
      ? { max: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }
      : waiting
        ? { max: TICK_COUNT, ticks: PLACEHOLDER_TICKS }
        : niceScale(peak, TICK_COUNT, metric === "tokens" ? 1 : 0.01);
  const strength = ({ provider, loading }: ProviderValues) =>
    (loading ? 0.4 : 1) * (highlighted === null || highlighted === provider ? 1 : 0.16);
  // Under the square, how much there was to split: everyone's, or the highlighted provider's.
  const strip = stacked.find((entry) => entry.provider === highlighted);
  const stripValues = strip?.values ?? totalValues;
  const stripPeak = Math.max(...stripValues, 0);
  const series = buildDitherSeries(view, stacked, totalValues, scale.max);
  const pointAt = (event: React.MouseEvent<HTMLDivElement>) => {
    const { left, bottom, width, height } = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - left) / width;
    const level = (bottom - event.clientY) / height;
    const band = series.findIndex((entry) => level < entry.top(x, width));
    setPointed(stacked[band]?.provider ?? null);
  };
  const version = JSON.stringify([view, metric, periods, stacked, scale.max, highlighted]);

  const format = (value: number) =>
    metric === "tokens" ? formatTokens(value, locale) : formatUsd(value, locale);
  const formatTick =
    view === "share"
      ? (value: number) => formatPercent(value, 0, locale)
      : metric === "tokens"
        ? format
        : formatAxisUsd(scale.ticks, locale);
  const formatPeriod = (period: string) =>
    resolution === "hour"
      ? formatHourShort(period, timeZone, hour12, locale)
      : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string) =>
    resolution === "hour" && referenceTime !== undefined
      ? formatRelativeHourShort(period, referenceTime, timeZone, hour12, m, locale)
      : formatPeriod(period);

  return (
    <div className="@container/usage-chart flex h-full flex-col gap-1">
      {onViewChange && stacked.length > 1 ? (
        <div className="ms-14 mb-3 flex min-h-8 items-center justify-between gap-3">
          <p className="hidden min-w-0 text-xs text-muted-foreground @xl/usage-chart:block">
            {view === "share"
              ? gt`How each period splits between providers`
              : gt`What each period adds up to`}
          </p>
          <ToggleGroup
            className="ms-auto"
            aria-label={gt`Chart view`}
            variant="segmented"
            value={[view]}
            onValueChange={(next) => {
              const value = next[0];
              if (value === "share" || value === "daily") onViewChange(value);
            }}
          >
            <Toggle value="share">
              <LayersIcon className="size-3.5" aria-hidden />
              {gt`Share`}
            </Toggle>
            <Toggle value="daily">
              <BarChart3Icon className="size-3.5" aria-hidden />
              {gt`Amount`}
            </Toggle>
          </ToggleGroup>
        </div>
      ) : null}
      {/* Grows with a longer list beside it, so both end on one line. */}
      <div className="flex max-h-96 min-h-64 flex-1 gap-2">
        <div aria-hidden className="flex w-12 shrink-0 flex-col gap-4">
          <div className="relative flex-1">
            {waiting
              ? null
              : scale.ticks.map((tick) => (
                  <span
                    key={tick}
                    className="absolute right-0 -translate-y-1/2 text-2xs text-muted-foreground tabular-nums"
                    style={{ top: `${scale.max === 0 ? 100 : (1 - tick / scale.max) * 100}%` }}
                  >
                    {tick === 0 ? "0" : formatTick(tick)}
                  </span>
                ))}
          </div>
          {view === "share" ? (
            <div className="flex h-12 items-start justify-end text-2xs text-muted-foreground tabular-nums">
              {metric === "tokens"
                ? format(stripPeak)
                : formatAxisUsd([Math.round(stripPeak)], locale)(stripPeak)}
            </div>
          ) : null}
        </div>

        <DitherChartPlot
          periods={periods}
          columns={columns}
          providers={providers}
          loadingProviders={loadingProviders}
          pointed={pointed}
          format={format}
          formatTooltipPeriod={formatTooltipPeriod}
        >
          <div
            className="relative min-h-0 flex-1"
            onMouseMove={view === "share" ? pointAt : undefined}
            onMouseLeave={() => setPointed(null)}
          >
            {view === "daily"
              ? scale.ticks.map((tick) => (
                  <div
                    key={tick}
                    aria-hidden
                    className="absolute inset-x-0 border-t border-border"
                    style={{ top: `${scale.max === 0 ? 100 : (1 - tick / scale.max) * 100}%` }}
                  />
                ))
              : null}
            <Focusable>
              <UsageDitherPlot
                version={version}
                series={series.map((entry, index) => ({
                  ...entry,
                  strength: strength(stacked[index]!),
                }))}
              />
            </Focusable>
          </div>
          {view === "share" ? (
            <div className="relative h-12 border-b border-border">
              <Focusable>
                <UsageDitherPlot
                  version={version}
                  series={[
                    {
                      key: "total",
                      color: strip
                        ? REPORTING_PRESENTATION[strip.provider].color
                        : "var(--muted-foreground)",
                      top: (x, plotColumns) => {
                        const period = periodAt(x, plotColumns, periods.length);
                        return period === null || stripPeak === 0
                          ? 0
                          : (stripValues[period] ?? 0) / stripPeak;
                      },
                    },
                  ]}
                />
              </Focusable>
            </div>
          ) : null}
        </DitherChartPlot>
      </div>

      <div aria-hidden className="relative ms-14 h-4 text-2xs text-muted-foreground">
        {axisPeriods(periods).map(({ period, back, at, isLast }) => (
          <span
            key={period}
            className={cn(
              "absolute top-0 whitespace-nowrap",
              isLast ? "-translate-x-full" : "-translate-x-1/2",
              back % 2 === 1 && "hidden @xl/usage-chart:block",
            )}
            style={{ left: `${at * 100}%` }}
          >
            {formatPeriod(period)}
          </span>
        ))}
      </div>

      {/* The plot and its axes are hover-only; this carries the same figures for screen readers. */}
      <div className="sr-only">
        <table>
          <caption>
            {resolution === "hour"
              ? metric === "tokens"
                ? gt`Hourly processed tokens by provider`
                : gt`Hourly cost by provider`
              : metric === "tokens"
                ? gt`Daily processed tokens by provider`
                : gt`Daily cost by provider`}
          </caption>
          <thead>
            <tr>
              <th scope="col">{resolution === "hour" ? gt`Hour` : gt`Day`}</th>
              {providers.map((provider) => (
                <th key={provider} scope="col">
                  {REPORTING_PRESENTATION[provider].label}
                </th>
              ))}
              {providers.length > 1 ? (
                <th scope="col">
                  <T>Total</T>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody>
            {periods.map((period, index) => {
              const column = columns[index];
              return (
                <tr key={period}>
                  <th scope="row">{formatTooltipPeriod(period)}</th>
                  {providers.map((provider) => (
                    <td key={provider}>
                      {format(column?.bands.find((band) => band.provider === provider)?.value ?? 0)}
                    </td>
                  ))}
                  {providers.length > 1 ? <td>{format(column?.total ?? 0)}</td> : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function curvePath(segments: readonly CurveSegment[]): string {
  const first = segments[0];
  if (first === undefined) return "";
  let path = `M${first.from.x.toFixed(2)},${first.from.y.toFixed(2)}`;
  for (const segment of segments) {
    path += ` C${segment.c1.x.toFixed(2)},${segment.c1.y.toFixed(2)} ${segment.c2.x.toFixed(2)},${segment.c2.y.toFixed(2)} ${segment.to.x.toFixed(2)},${segment.to.y.toFixed(2)}`;
  }
  return path;
}

function areaPath(line: string, startX = 0, endX = VIEW_WIDTH) {
  return line === ""
    ? ""
    : `${line} L${endX.toFixed(2)},${VIEW_HEIGHT} L${startX.toFixed(2)},${VIEW_HEIGHT} Z`;
}

function columnBandPeak(columns: readonly DayColumn[]): number {
  return columns.reduce(
    (max, column) => column.bands.reduce((inner, band) => Math.max(inner, band.value), max),
    0,
  );
}

function columnTotalPeak(columns: readonly DayColumn[]): number {
  return columns.reduce((max, column) => Math.max(max, column.total), 0);
}

function chartScale(
  peak: number,
  loadingProviders: ReadonlySet<UsageReportingKind>,
  minStep: number,
) {
  return peak === 0 && loadingProviders.size > 0
    ? { max: TICK_COUNT, ticks: PLACEHOLDER_TICKS, labeled: false }
    : { ...niceScale(peak, TICK_COUNT, minStep), labeled: true };
}

function valueToY(value: number, max: number) {
  return max === 0 ? VIEW_HEIGHT : VIEW_HEIGHT - (value / max) * (VIEW_HEIGHT - PLOT_TOP);
}

function formatSignedMetricValue(delta: number, format: (value: number) => string): string {
  if (delta === 0 || Object.is(delta, -0)) return format(0);
  const absFormatted = format(Math.abs(delta));
  return delta > 0 ? `+${absFormatted}` : `-${absFormatted}`;
}

function bucketDeltaSummary(
  valueA: number | null,
  valueB: number | null,
  metric: UsageChartMetric,
  format: (value: number) => string,
  locale: string,
  m: ReturnType<typeof useMessages>,
  gt: ReturnType<typeof useGT>,
  unavailableLabel?: string,
  unpricedOptions?: {
    readonly currentUnpriced?: boolean;
    readonly baselineUnpriced?: boolean;
  },
): { readonly text: string; readonly delta: UsageMetricDelta } {
  const delta = computeMetricDelta(valueA, valueB, metric === "tokens" ? "tokens" : "currency", {
    ...(unpricedOptions?.currentUnpriced ? { currentUnpriced: true } : {}),
    ...(unpricedOptions?.baselineUnpriced ? { baselineUnpriced: true } : {}),
  });
  if (delta.state === "unpriced") {
    return { text: gt`Unpriced`, delta };
  }
  if (delta.state === "unavailable") {
    return { text: unavailableLabel ?? "-", delta };
  }
  const signedAbs = formatSignedMetricValue(delta.delta ?? 0, format);
  if (delta.state === "new") {
    return { text: `${signedAbs} (${gt`New`})`, delta };
  }
  if (delta.state === "zero") {
    return { text: "-", delta };
  }
  const pct = formatDeltaPercent(delta.pct, { state: delta.state, locale }, m);
  return { text: `${signedAbs} (${pct})`, delta };
}

function buildCompareChart({
  periodsA,
  periodsB,
  byPeriodA,
  byPeriodB,
  metric,
  providers,
  loadingProviders,
  totalOverlay,
  baselineReady,
}: {
  readonly periodsA: readonly string[];
  readonly periodsB: readonly string[];
  readonly byPeriodA: ReadonlyMap<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >;
  readonly byPeriodB: ReadonlyMap<
    string,
    DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>
  >;
  readonly metric: UsageChartMetric;
  readonly providers: readonly UsageReportingKind[];
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly totalOverlay: boolean;
  readonly baselineReady: boolean;
}) {
  const columnsA = buildPeriodColumns(periodsA, byPeriodA, metric);
  const columnsB = baselineReady ? buildPeriodColumns(periodsB, byPeriodB, metric) : [];
  const peakA = totalOverlay ? columnTotalPeak(columnsA) : columnBandPeak(columnsA);
  const peakB = totalOverlay ? columnTotalPeak(columnsB) : columnBandPeak(columnsB);
  const peak = Math.max(peakA, peakB);
  const scale = chartScale(peak, loadingProviders, metric === "tokens" ? 1 : 0.01);
  const slotCount = Math.max(periodsA.length, periodsB.length);
  const stepX = slotCount < 2 ? 0 : VIEW_WIDTH / (slotCount - 1);

  const buildTotalSeries = (columns: readonly DayColumn[]) => {
    const points = columns.map((column, periodIndex) => ({
      x: periodIndex * stepX,
      y: valueToY(column.total, scale.max),
    }));
    const line = curvePath(smoothCurve(points));
    const endX = points.at(-1)?.x ?? 0;
    return {
      total: columns.reduce((sum, column) => sum + column.total, 0),
      points,
      line,
      area: areaPath(line, points[0]?.x ?? 0, endX),
    };
  };

  const buildProviderPaths = (columns: readonly DayColumn[]) =>
    providers.map((provider) => {
      const slot = PROVIDER_ORDER.indexOf(provider);
      const points = columns.map((column, periodIndex) => ({
        x: periodIndex * stepX,
        y: valueToY(column.bands[slot]?.value ?? 0, scale.max),
      }));
      const line = curvePath(smoothCurve(points));
      const endX = points.at(-1)?.x ?? 0;
      return {
        provider,
        loading: loadingProviders.has(provider),
        total: columns.reduce((sum, column) => sum + (column.bands[slot]?.value ?? 0), 0),
        points,
        line,
        area: areaPath(line, points[0]?.x ?? 0, endX),
      };
    });

  const pathsA = buildProviderPaths(columnsA).toSorted((a, b) => b.total - a.total);
  const pathsBByProvider = new Map(
    buildProviderPaths(columnsB).map((entry) => [entry.provider, entry] as const),
  );

  return {
    columnsA,
    columnsB,
    slotCount,
    scale,
    stepX,
    totalA: buildTotalSeries(columnsA),
    totalB: buildTotalSeries(columnsB),
    pathsA,
    pathsBByProvider,
  };
}

function CompareChartTooltip({
  tooltipRef,
  label,
  baselinePeriodLabel,
  columnA,
  columnB,
  baselineLoading,
  baselineUnavailable,
  currentSlotUnpriced = false,
  baselineSlotUnpriced = false,
  splitByProvider,
  providers,
  loadingProviders,
  metric,
  format,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly label: string;
  readonly baselinePeriodLabel: string | null;
  readonly columnA: DayColumn | undefined;
  readonly columnB: DayColumn | undefined;
  readonly baselineLoading: boolean;
  readonly baselineUnavailable: boolean;
  readonly currentSlotUnpriced?: boolean;
  readonly baselineSlotUnpriced?: boolean;
  readonly splitByProvider: boolean;
  readonly providers: readonly UsageReportingKind[];
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly metric: UsageChartMetric;
  readonly format: (value: number) => string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const partial = providers.some((provider) => loadingProviders.has(provider));
  const valA = columnA !== undefined ? columnA.total : null;
  const valB =
    !baselineLoading && !baselineUnavailable && columnB !== undefined ? columnB.total : null;
  const summary = bucketDeltaSummary(valA, valB, metric, format, locale, m, gt, undefined, {
    currentUnpriced: currentSlotUnpriced,
    baselineUnpriced: baselineSlotUnpriced,
  });
  const showProviders = splitByProvider || providers.length === 1;
  return (
    <div
      ref={tooltipRef}
      className="pointer-events-none absolute z-10 min-w-52 max-w-full rounded-xl border border-border/50 bg-popover px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1 flex flex-col gap-0.5 text-muted-foreground">
        <div className="flex items-center justify-between gap-3">
          <span>{gt`Current (${{ period: label }})`}</span>
          <span
            className={cn("tabular-nums", partial ? "text-muted-foreground" : "text-foreground")}
          >
            {valA === null ? "-" : currentSlotUnpriced ? gt`Unpriced` : format(valA)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-3">
          <span>
            {baselinePeriodLabel ? gt`Baseline (${{ period: baselinePeriodLabel }})` : gt`Baseline`}
          </span>
          <span className="text-muted-foreground tabular-nums">
            {baselineLoading
              ? gt`Loading…`
              : baselineUnavailable
                ? gt`Unavailable`
                : valB === null
                  ? "-"
                  : baselineSlotUnpriced
                    ? gt`Unpriced`
                    : format(valB)}
          </span>
        </div>
      </div>

      {showProviders
        ? providers.map((provider) => {
            const { label: providerLabel } = REPORTING_PRESENTATION[provider];
            const pA =
              columnA !== undefined
                ? (columnA.bands.find((band) => band.provider === provider)?.value ?? 0)
                : null;
            const pB =
              !baselineLoading && !baselineUnavailable && columnB !== undefined
                ? (columnB.bands.find((band) => band.provider === provider)?.value ?? 0)
                : null;
            return (
              <div key={provider} className="mt-1 flex items-center justify-between gap-3 text-2xs">
                <span className="flex items-center gap-1.5 text-muted-foreground">
                  <ProviderMark provider={provider} className="size-3" />
                  {providerLabel}
                </span>
                <span className="text-foreground tabular-nums">
                  {pA === null ? "-" : format(pA)}
                  <span className="text-muted-foreground">
                    {" / "}
                    {pB === null ? "-" : format(pB)}
                  </span>
                </span>
              </div>
            );
          })
        : null}

      <div className="mt-1 flex items-center justify-between gap-3 border-t border-border pt-1">
        <span className="text-muted-foreground">
          <T>Delta</T>
        </span>
        <span className="text-foreground tabular-nums">
          {baselineLoading ? gt`Loading…` : baselineUnavailable ? gt`Unavailable` : summary.text}
        </span>
      </div>
    </div>
  );
}

function CompareChartPlot({
  slotCount,
  periodsA,
  periodsB,
  columnsA,
  columnsB,
  stepX,
  baselineLoading,
  baselineUnavailable,
  baselineReferenceTime,
  currentSlotUnpricedByPeriod,
  baselineSlotUnpricedByPeriod,
  splitByProvider,
  providers,
  loadingProviders,
  metric,
  format,
  formatTooltipPeriod,
  children,
}: {
  readonly slotCount: number;
  readonly periodsA: readonly string[];
  readonly periodsB: readonly string[];
  readonly columnsA: readonly DayColumn[];
  readonly columnsB: readonly DayColumn[];
  readonly stepX: number;
  readonly baselineLoading: boolean;
  readonly baselineUnavailable: boolean;
  readonly baselineReferenceTime: string | undefined;
  readonly currentSlotUnpricedByPeriod?: ReadonlySet<string> | undefined;
  readonly baselineSlotUnpricedByPeriod?: ReadonlySet<string> | undefined;
  readonly splitByProvider: boolean;
  readonly providers: readonly UsageReportingKind[];
  readonly loadingProviders: ReadonlySet<UsageReportingKind>;
  readonly metric: UsageChartMetric;
  readonly format: (value: number) => string;
  readonly formatTooltipPeriod: (period: string, refTime?: string) => string;
  readonly children: React.ReactNode;
}) {
  const [hoverFraction, setHoverFraction] = useState<number | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverPositionRef = useRef<{ x: number; y: number } | null>(null);
  const hoverIndex =
    hoverFraction === null || slotCount === 0
      ? null
      : Math.min(slotCount - 1, Math.round(hoverFraction * (slotCount - 1)));

  const positionTooltip = () => {
    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    const hoverPosition = hoverPositionRef.current;
    if (plot === null || tooltip === null || hoverPosition === null) return;

    const gap = 12;
    const tooltipWidth = tooltip.offsetWidth;
    const tooltipHeight = tooltip.offsetHeight;
    const plotWidth = plot.clientWidth;
    const plotHeight = plot.clientHeight;
    const preferredLeft =
      hoverPosition.x + gap + tooltipWidth <= plotWidth
        ? hoverPosition.x + gap
        : hoverPosition.x - gap - tooltipWidth;
    const preferredTop =
      hoverPosition.y + gap + tooltipHeight <= plotHeight
        ? hoverPosition.y + gap
        : hoverPosition.y - gap - tooltipHeight;
    const left = Math.min(Math.max(0, preferredLeft), Math.max(0, plotWidth - tooltipWidth));
    const top = Math.min(Math.max(0, preferredTop), Math.max(0, plotHeight - tooltipHeight));
    plot.style.setProperty("--usage-tooltip-left", `${left}px`);
    plot.style.setProperty("--usage-tooltip-top", `${top}px`);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions the hover tooltip through plot CSS variables before paint and on ResizeObserver
  useLayoutEffect(() => {
    if (hoverIndex === null) return;
    positionTooltip();

    const plot = plotRef.current;
    const tooltip = tooltipRef.current;
    if (plot === null || tooltip === null) return;

    return observeResize([plot, tooltip], positionTooltip);
  }, [hoverIndex, positionTooltip]);

  const handleMove = (event: React.MouseEvent<HTMLDivElement>) => {
    const plot = plotRef.current;
    if (plot === null || slotCount === 0) return;
    const bounds = plot.getBoundingClientRect();
    if (bounds.width === 0) return;
    const localX = Math.min(bounds.width, Math.max(0, event.clientX - bounds.left));
    const localY = Math.min(bounds.height, Math.max(0, event.clientY - bounds.top));
    hoverPositionRef.current = { x: localX, y: localY };
    positionTooltip();
    setHoverFraction(localX / bounds.width);
  };

  const hoveredPeriodA = hoverIndex === null ? undefined : periodsA[hoverIndex];
  const hoveredPeriodB = hoverIndex === null ? undefined : periodsB[hoverIndex];

  return (
    <div
      ref={plotRef}
      className="relative h-56 flex-1"
      onMouseMove={handleMove}
      onMouseLeave={() => {
        hoverPositionRef.current = null;
        setHoverFraction(null);
      }}
    >
      <svg
        className="h-full w-full"
        viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
        preserveAspectRatio="none"
        aria-hidden
      >
        {children}
        {hoverIndex === null ? null : (
          <line
            x1={hoverIndex * stepX}
            x2={hoverIndex * stepX}
            y1={PLOT_TOP}
            y2={VIEW_HEIGHT}
            stroke="currentColor"
            strokeWidth={1}
            className="text-muted-foreground"
            vectorEffect="non-scaling-stroke"
          />
        )}
      </svg>

      {hoverIndex === null ||
      (hoveredPeriodA === undefined && hoveredPeriodB === undefined) ? null : (
        <CompareChartTooltip
          tooltipRef={tooltipRef}
          label={hoveredPeriodA !== undefined ? formatTooltipPeriod(hoveredPeriodA) : "-"}
          baselinePeriodLabel={
            hoveredPeriodB !== undefined
              ? formatTooltipPeriod(hoveredPeriodB, baselineReferenceTime)
              : null
          }
          columnA={columnsA[hoverIndex]}
          columnB={columnsB[hoverIndex]}
          baselineLoading={baselineLoading}
          baselineUnavailable={baselineUnavailable}
          currentSlotUnpriced={
            hoveredPeriodA !== undefined &&
            currentSlotUnpricedByPeriod?.has(hoveredPeriodA) === true
          }
          baselineSlotUnpriced={
            hoveredPeriodB !== undefined &&
            baselineSlotUnpricedByPeriod?.has(hoveredPeriodB) === true
          }
          splitByProvider={splitByProvider}
          providers={providers}
          loadingProviders={loadingProviders}
          metric={metric}
          format={format}
        />
      )}
    </div>
  );
}

function SingleBucketComparisonBars({
  labelA,
  labelB,
  valueA,
  valueB,
  baselineLoading,
  baselineUnavailable,
  currentUnpriced = false,
  baselineUnpriced = false,
  barColor,
  format,
}: {
  readonly labelA: string;
  readonly labelB: string;
  readonly valueA: number;
  readonly valueB: number | null;
  readonly baselineLoading: boolean;
  readonly baselineUnavailable: boolean;
  readonly currentUnpriced?: boolean;
  readonly baselineUnpriced?: boolean;
  readonly barColor: string;
  readonly format: (value: number) => string;
}) {
  const gt = useGT();
  const peak = Math.max(valueA, valueB ?? 0);
  const widthA = peak > 0 ? Math.max(valueA > 0 ? 2 : 0, (valueA / peak) * 100) : 0;
  const widthB =
    valueB !== null && peak > 0 ? Math.max(valueB > 0 ? 2 : 0, (valueB / peak) * 100) : 0;

  return (
    <div
      data-slot="single-bucket-comparison-bars"
      className="flex flex-col gap-3 rounded-lg border border-border/60 bg-muted/20 p-4"
    >
      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3 text-xs">
          <span className="font-medium text-foreground">{labelA}</span>
          <span className="font-medium text-foreground tabular-nums">
            {currentUnpriced ? gt`Unpriced` : format(valueA)}
          </span>
        </div>
        <div className="h-3 w-full overflow-hidden rounded-full bg-muted">
          <div
            className="h-full rounded-full transition-[width]"
            style={{ width: `${widthA}%`, backgroundColor: barColor }}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="flex items-baseline justify-between gap-3 text-xs">
          <span className="text-muted-foreground">{labelB}</span>
          <span className="text-muted-foreground tabular-nums">
            {baselineLoading ? (
              <Skeleton className="inline-block h-3.5 w-16 align-middle" />
            ) : baselineUnavailable || valueB === null ? (
              gt`Unavailable`
            ) : baselineUnpriced ? (
              gt`Unpriced`
            ) : (
              format(valueB)
            )}
          </span>
        </div>
        {baselineLoading ? (
          <Skeleton shape="pill" className="h-3 w-full" />
        ) : (
          <div className="h-3 w-full overflow-hidden rounded-full bg-muted">
            {baselineUnavailable || valueB === null ? null : (
              <div
                className="h-full rounded-full border border-dashed border-muted-foreground/70 bg-muted-foreground/30 transition-[width]"
                style={{ width: `${widthB}%` }}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function UsageProviderCompareChart({
  providers,
  loadingProviders = NONE_LOADING,
  days,
  daily,
  hours,
  hourly,
  metric,
  referenceTime,
  resolution,
  timeZone,
  hour12,
  compare,
}: Omit<UsageProviderChartProps, "compare"> & {
  readonly compare: UsageProviderChartComparison;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [splitByProvider, setSplitByProvider] = useState(false);

  const baselineLoading = compare.loading === true;
  const baselineUnavailable = compare.baselineUnavailable === true;
  const baselineReady = !baselineLoading && !baselineUnavailable;
  const totalOverlay = providers.length > 1 && !splitByProvider;

  const periodsA = resolution === "hour" ? hours : days;
  const totalsA: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    resolution === "hour" ? hourly : daily;
  const byPeriodA = new Map(
    totalsA.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]),
  );

  const periodsB = resolution === "hour" ? compare.hours : compare.days;
  const totalsB: readonly (DailyTotals<UsageReportingKind> | HourlyTotals<UsageReportingKind>)[] =
    resolution === "hour" ? compare.hourly : compare.daily;
  const byPeriodB = new Map(
    totalsB.map((entry) => ["hourStart" in entry ? entry.hourStart : entry.day, entry]),
  );

  const { columnsA, columnsB, slotCount, scale, stepX, totalA, totalB, pathsA, pathsBByProvider } =
    buildCompareChart({
      periodsA,
      periodsB,
      byPeriodA,
      byPeriodB,
      metric,
      providers,
      loadingProviders,
      totalOverlay,
      baselineReady,
    });

  const toY = (value: number) => valueToY(value, scale.max);
  const seriesClassName = (loading: boolean) =>
    cn("transition-opacity", loading && "opacity-40 delay-150");
  const format = (value: number) =>
    metric === "tokens" ? formatTokens(value, locale) : formatUsd(value, locale);
  const formatPeriod = (period: string) =>
    resolution === "hour"
      ? formatHourShort(period, timeZone, hour12, locale)
      : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string, refTime = referenceTime) =>
    resolution === "hour" && refTime !== undefined
      ? formatRelativeHourShort(period, refTime, timeZone, hour12, m, locale)
      : formatPeriod(period);

  const singleBucketComparison = slotCount < 2;
  const currentSlotUnpricedByPeriod = new Set(
    metric === "cost" && compare.currentUnpriced === true
      ? periodsA.filter((period) => (byPeriodA.get(period)?.totalTokens ?? 0) > 0)
      : [],
  );
  const baselineSlotUnpricedByPeriod = new Set(
    metric === "cost" && baselineReady && compare.baselineUnpriced === true
      ? periodsB.filter((period) => (byPeriodB.get(period)?.totalTokens ?? 0) > 0)
      : [],
  );
  const singleProviderColor =
    providers.length === 1 ? REPORTING_PRESENTATION[providers[0]!].color : "var(--primary)";
  const slotIndices = Array.from({ length: slotCount }, (_, index) => index);

  return (
    <div className="flex flex-col gap-2">
      <div className="ms-14 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <span
              aria-hidden
              className="h-0.5 w-4 rounded-full"
              style={{
                backgroundColor: totalOverlay ? "var(--primary)" : singleProviderColor,
              }}
            />
            {totalOverlay ? gt`Current Total` : compare.currentLabel}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden
              className="h-0 w-4 border-t-2 border-dashed border-muted-foreground"
            />
            {totalOverlay ? gt`Baseline Total` : compare.baselineLabel}
            {baselineLoading ? (
              <span className="text-2xs text-muted-foreground">{gt`Loading…`}</span>
            ) : baselineUnavailable ? (
              <span className="text-2xs text-muted-foreground">{gt`Unavailable`}</span>
            ) : null}
          </span>
        </div>
        {providers.length > 1 && !singleBucketComparison ? (
          <Toggle
            variant="outline"
            size="xs"
            pressed={splitByProvider}
            onPressedChange={(pressed) => setSplitByProvider(Boolean(pressed))}
          >
            <LayersIcon className="size-3.5" aria-hidden />
            {gt`Split by provider`}
          </Toggle>
        ) : null}
      </div>

      {singleBucketComparison ? (
        <div className="ms-14">
          <SingleBucketComparisonBars
            labelA={
              periodsA[0] !== undefined ? formatTooltipPeriod(periodsA[0]) : compare.currentLabel
            }
            labelB={
              periodsB[0] !== undefined
                ? formatTooltipPeriod(periodsB[0], compare.referenceTime)
                : compare.baselineLabel
            }
            valueA={columnsA[0]?.total ?? 0}
            valueB={baselineReady ? (columnsB[0]?.total ?? 0) : null}
            baselineLoading={baselineLoading}
            baselineUnavailable={baselineUnavailable}
            currentUnpriced={
              periodsA[0] !== undefined && currentSlotUnpricedByPeriod.has(periodsA[0])
            }
            baselineUnpriced={
              periodsB[0] !== undefined && baselineSlotUnpricedByPeriod.has(periodsB[0])
            }
            barColor={singleProviderColor}
            format={format}
          />
        </div>
      ) : (
        <>
          <div className="flex gap-2">
            <div aria-hidden className="relative h-56 w-12 shrink-0">
              {scale.labeled
                ? scale.ticks.map((tick) => (
                    <span
                      key={tick}
                      className="absolute right-0 -translate-y-1/2 text-2xs text-muted-foreground tabular-nums"
                      style={{ top: `${(toY(tick) / VIEW_HEIGHT) * 100}%` }}
                    >
                      {tick === 0 ? "0" : format(tick)}
                    </span>
                  ))
                : null}
            </div>

            <CompareChartPlot
              slotCount={slotCount}
              periodsA={periodsA}
              periodsB={periodsB}
              columnsA={columnsA}
              columnsB={columnsB}
              stepX={stepX}
              baselineLoading={baselineLoading}
              baselineUnavailable={baselineUnavailable}
              baselineReferenceTime={compare.referenceTime}
              currentSlotUnpricedByPeriod={currentSlotUnpricedByPeriod}
              baselineSlotUnpricedByPeriod={baselineSlotUnpricedByPeriod}
              splitByProvider={splitByProvider}
              providers={providers}
              loadingProviders={loadingProviders}
              metric={metric}
              format={format}
              formatTooltipPeriod={formatTooltipPeriod}
            >
              {scale.ticks.map((tick) => {
                const y = toY(tick);
                return (
                  <line
                    key={tick}
                    x1={0}
                    x2={VIEW_WIDTH}
                    y1={y}
                    y2={y}
                    stroke="currentColor"
                    strokeWidth={1}
                    className="text-border"
                    vectorEffect="non-scaling-stroke"
                  />
                );
              })}

              {totalOverlay ? (
                <>
                  {totalA.area ? (
                    <path d={totalA.area} fill="var(--primary)" fillOpacity={0.12} />
                  ) : null}
                  {baselineReady && totalB.line ? (
                    <path
                      d={totalB.line}
                      fill="none"
                      stroke="var(--muted-foreground)"
                      strokeWidth={1.75}
                      strokeDasharray="4 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : baselineReady && totalB.points.length === 1 ? (
                    <line
                      x1={totalB.points[0]!.x}
                      x2={Math.min(VIEW_WIDTH, totalB.points[0]!.x + 12)}
                      y1={totalB.points[0]!.y}
                      y2={totalB.points[0]!.y}
                      stroke="var(--muted-foreground)"
                      strokeWidth={3}
                      strokeDasharray="4 4"
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}
                  {totalA.line ? (
                    <path
                      d={totalA.line}
                      fill="none"
                      stroke="var(--primary)"
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : totalA.points.length === 1 ? (
                    <line
                      x1={totalA.points[0]!.x}
                      x2={Math.min(VIEW_WIDTH, totalA.points[0]!.x + 12)}
                      y1={totalA.points[0]!.y}
                      y2={totalA.points[0]!.y}
                      stroke="var(--primary)"
                      strokeWidth={3}
                      vectorEffect="non-scaling-stroke"
                    />
                  ) : null}
                </>
              ) : (
                <>
                  {pathsA.map(({ provider, loading, area }) => (
                    <path
                      key={provider}
                      d={area}
                      className={seriesClassName(loading)}
                      fill={REPORTING_PRESENTATION[provider].color}
                      fillOpacity={0.12}
                    />
                  ))}
                  {baselineReady
                    ? pathsA.map(({ provider }) => {
                        const baselineSeries = pathsBByProvider.get(provider);
                        if (!baselineSeries?.line) return null;
                        return (
                          <path
                            key={`${provider}:baseline`}
                            d={baselineSeries.line}
                            fill="none"
                            stroke={REPORTING_PRESENTATION[provider].color}
                            strokeOpacity={0.55}
                            strokeWidth={1.75}
                            strokeDasharray="4 4"
                            vectorEffect="non-scaling-stroke"
                          />
                        );
                      })
                    : null}
                  {pathsA.map(({ provider, loading, line }) => (
                    <path
                      key={provider}
                      d={line}
                      className={seriesClassName(loading)}
                      fill="none"
                      stroke={REPORTING_PRESENTATION[provider].color}
                      strokeWidth={2}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </>
              )}
            </CompareChartPlot>
          </div>

          <div aria-hidden className="flex justify-between ps-14 text-2xs text-muted-foreground">
            <span>{periodsA[0] === undefined ? "" : formatPeriod(periodsA[0])}</span>
            <span>
              {periodsA[Math.floor(periodsA.length / 2)] === undefined
                ? ""
                : formatPeriod(periodsA[Math.floor(periodsA.length / 2)] ?? "")}
            </span>
            <span>
              {periodsA[periodsA.length - 1] === undefined
                ? ""
                : formatPeriod(periodsA[periodsA.length - 1] ?? "")}
            </span>
          </div>
        </>
      )}

      <div className="sr-only">
        <table>
          <caption>
            {resolution === "hour"
              ? metric === "tokens"
                ? gt`Hourly processed tokens comparison`
                : gt`Hourly cost comparison`
              : metric === "tokens"
                ? gt`Daily processed tokens comparison`
                : gt`Daily cost comparison`}
          </caption>
          <thead>
            <tr>
              <th scope="col">
                <T>Period A</T>
              </th>
              <th scope="col">
                <T>Current</T>
              </th>
              <th scope="col">
                <T>Period B</T>
              </th>
              <th scope="col">
                <T>Baseline</T>
              </th>
              <th scope="col">
                <T>Delta</T>
              </th>
            </tr>
          </thead>
          <tbody>
            {slotIndices.map((index) => {
              const periodA = periodsA[index];
              const periodB = periodsB[index];
              const colA = periodA !== undefined ? columnsA[index] : undefined;
              const colB = baselineReady && periodB !== undefined ? columnsB[index] : undefined;
              const valA = colA !== undefined ? colA.total : null;
              const valB = colB !== undefined ? colB.total : null;
              const slotAUnpriced =
                periodA !== undefined && currentSlotUnpricedByPeriod.has(periodA);
              const slotBUnpriced =
                periodB !== undefined && baselineSlotUnpricedByPeriod.has(periodB);
              const summary = bucketDeltaSummary(
                valA,
                valB,
                metric,
                format,
                locale,
                m,
                gt,
                baselineLoading ? gt`Loading…` : baselineUnavailable ? gt`Unavailable` : "-",
                {
                  currentUnpriced: slotAUnpriced,
                  baselineUnpriced: slotBUnpriced,
                },
              );
              return (
                <tr key={`${periodA ?? `missing-a-${index}`}:${periodB ?? `missing-b-${index}`}`}>
                  <th scope="row">{periodA !== undefined ? formatTooltipPeriod(periodA) : "-"}</th>
                  <td>{valA !== null ? (slotAUnpriced ? gt`Unpriced` : format(valA)) : "-"}</td>
                  <td>
                    {periodB !== undefined
                      ? formatTooltipPeriod(periodB, compare.referenceTime)
                      : "-"}
                  </td>
                  <td>
                    {baselineLoading
                      ? gt`Loading…`
                      : baselineUnavailable
                        ? gt`Unavailable`
                        : valB !== null
                          ? slotBUnpriced
                            ? gt`Unpriced`
                            : format(valB)
                          : "-"}
                  </td>
                  <td>{summary.text}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function UsageProviderChart(props: UsageProviderChartProps) {
  if (props.compare !== undefined) {
    return <UsageProviderCompareChart {...props} compare={props.compare} />;
  }
  return <UsageProviderDitherChart {...props} />;
}
