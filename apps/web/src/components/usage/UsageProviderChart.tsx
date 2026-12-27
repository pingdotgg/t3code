import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { useId, useState } from "react";

import type { DailyTotals, HourlyTotals } from "@t3tools/shared/usageMerge";
import {
  formatDayShort,
  formatHourShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { cn } from "~/lib/utils";
import { PROVIDER_ORDER, PROVIDER_PRESENTATION } from "./usageProviders";
import type { DitherSeries } from "~/lib/ditherPlot";
import type { UsageChartView } from "./usagePagePreferences";
import { axisPeriods, focusMask, niceScale, periodAt } from "./periodPlot";
import { forcedSeriesColor, UsageDitherPlot, useForcedColors } from "./UsageDitherPlot";
import { useChartInspection } from "./useChartInspection";
import { USAGE_AXIS_COLUMN, USAGE_AXIS_GAP, USAGE_PLOT_INSET } from "./usageLayout";

const TICK_COUNT = 4;
const NONE_LOADING: ReadonlySet<UsageProviderKind> = new Set();
/** Below this share of the busiest period, the split between providers says nothing. */
const QUIET = 0.002;

export type UsageChartMetric = "tokens" | "cost";

interface UsageProviderChartProps {
  readonly providers: readonly UsageProviderKind[];
  readonly view?: UsageChartView;
  /** Dims every other provider. */
  readonly highlighted?: UsageProviderKind | null;
  readonly loadingProviders?: ReadonlySet<UsageProviderKind>;
  readonly days: readonly string[];
  readonly daily: readonly DailyTotals[];
  readonly hours: readonly string[];
  readonly hourly: readonly HourlyTotals[];
  readonly metric: UsageChartMetric;
  readonly referenceTime: string | undefined;
  readonly resolution: "day" | "hour";
  readonly timeZone: string;
  readonly hour12: boolean;
}

export interface DayColumn {
  readonly bands: readonly {
    readonly provider: UsageProviderKind;
    readonly value: number;
  }[];
  readonly total: number;
}

interface Point {
  readonly x: number;
  readonly y: number;
}

function valueFor(
  totals: DailyTotals | HourlyTotals | undefined,
  provider: UsageProviderKind,
  metric: UsageChartMetric,
): number {
  const entry = totals?.byProvider.get(provider);
  if (entry === undefined) return 0;
  return metric === "tokens" ? entry.totalTokens : entry.costUsd;
}

function buildPeriodColumns(
  periods: readonly string[],
  byPeriod: ReadonlyMap<string, DailyTotals | HourlyTotals>,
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

interface CurveSegment {
  readonly from: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly to: Point;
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

const PLACEHOLDER_TICKS = Array.from({ length: TICK_COUNT + 1 }, (_, index) => index);

interface ProviderValues {
  readonly provider: UsageProviderKind;
  readonly values: readonly number[];
  readonly loading: boolean;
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

function buildSeries(
  view: UsageChartView,
  providers: readonly ProviderValues[],
  totals: readonly number[],
  max: number,
  color: (provider: UsageProviderKind) => string,
): readonly Omit<DitherSeries, "strength">[] {
  const count = totals.length;
  const peak = Math.max(...totals, 0);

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

function UsageChartTooltip({
  tooltipRef,
  label,
  column,
  providers,
  loadingProviders,
  pointed,
  format,
  forcedColor,
}: {
  readonly tooltipRef: React.Ref<HTMLDivElement>;
  readonly label: string;
  readonly column: DayColumn | undefined;
  readonly providers: readonly UsageProviderKind[];
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  /** The band under the pointer. Its row stands out. */
  readonly pointed: UsageProviderKind | null;
  readonly format: (value: number) => string;
  /** Under forced colors, the system color each provider's band is drawn in. */
  readonly forcedColor: ((provider: UsageProviderKind) => string) | null;
}) {
  const locale = useLocale();
  const partial = providers.some((provider) => loadingProviders.has(provider));
  const valueOf = (provider: UsageProviderKind) =>
    column?.bands.find((band) => band.provider === provider)?.value ?? 0;
  return (
    <div
      ref={tooltipRef}
      aria-hidden
      className="pointer-events-none absolute z-10 bg-popover min-w-36 max-w-full rounded-xl border border-border/50 px-2.5 py-2 text-xs shadow-lg"
      style={{
        left: "var(--usage-tooltip-left, 0px)",
        top: "var(--usage-tooltip-top, 0px)",
      }}
    >
      <div className="mb-1 text-muted-foreground">{label}</div>
      {providers.map((provider) => {
        const { label: providerLabel, driverKind } = PROVIDER_PRESENTATION[provider];
        return (
          <div
            key={provider}
            className={cn(
              "flex items-center justify-between gap-3",
              pointed !== null && pointed !== provider && "opacity-50",
            )}
          >
            <span className="flex min-w-0 items-center gap-1.5 text-foreground">
              {forcedColor && providers.length > 1 ? (
                <span
                  className="size-2.5 shrink-0 rounded-xs forced-color-adjust-none"
                  style={{ backgroundColor: forcedColor(provider) }}
                />
              ) : null}
              <ProviderInstanceIcon
                driverKind={driverKind}
                displayName={providerLabel}
                iconClassName="size-3"
              />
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

const FOCUS = "--usage-focus";

/** What the inspected period stands out of. */
function Focusable({ children }: { readonly children: React.ReactNode }) {
  return (
    <div className="absolute inset-0" style={{ maskImage: `var(${FOCUS}, none)` }}>
      {children}
    </div>
  );
}

function UsageChartPlot({
  periods,
  columns,
  providers,
  loadingProviders,
  pointed,
  format,
  formatTooltipPeriod,
  forcedColor,
  label,
  describedBy,
  children,
}: {
  readonly periods: readonly string[];
  readonly columns: readonly DayColumn[];
  readonly providers: readonly UsageProviderKind[];
  readonly loadingProviders: ReadonlySet<UsageProviderKind>;
  readonly pointed: UsageProviderKind | null;
  readonly format: (value: number) => string;
  readonly formatTooltipPeriod: (period: string) => string;
  readonly forcedColor: ((provider: UsageProviderKind) => string) | null;
  readonly label: string;
  readonly describedBy: string;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const count = periods.length;
  const { tooltipRef, active, selected, hovered, width, plotProps } = useChartInspection({
    count,
    initial: count - 1,
    indexAt: (fraction) => Math.floor(fraction * count),
    positionOf: (index) => (index + 0.5) / count,
  });
  const activePeriod = active === null ? undefined : periods[active];
  const describe = (index: number) => {
    const period = periods[index];
    const column = columns[index];
    if (period === undefined) return "";
    const parts = providers.map(
      (provider) =>
        `${PROVIDER_PRESENTATION[provider].label} ${format(
          column?.bands.find((band) => band.provider === provider)?.value ?? 0,
        )}`,
    );
    if (providers.length > 1) parts.push(`${gt`Total`} ${format(column?.total ?? 0)}`);
    return `${formatTooltipPeriod(period)}: ${parts.join(", ")}`;
  };

  return (
    <div
      {...plotProps}
      aria-label={label}
      aria-describedby={describedBy}
      aria-valuetext={
        selected === null ? gt`Use the arrow keys to read each period` : describe(selected)
      }
      className="relative flex min-w-0 flex-1 flex-col gap-4 touch-pan-y rounded-sm outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      style={{
        ...(active === null || width === 0
          ? undefined
          : ({ [FOCUS]: focusMask(active, count, width) } as React.CSSProperties)),
      }}
    >
      {children}
      {active === null ? null : (
        // Forced colors drop the mask's softening, so the period gets an outline there instead.
        <div
          aria-hidden
          className="pointer-events-none absolute inset-y-0 hidden border-x border-foreground forced-colors:block"
          style={{ left: `${(active / count) * 100}%`, width: `${100 / count}%` }}
        />
      )}
      {active === null || activePeriod === undefined ? null : (
        <UsageChartTooltip
          tooltipRef={tooltipRef}
          label={formatTooltipPeriod(activePeriod)}
          column={columns[active]}
          providers={providers}
          loadingProviders={loadingProviders}
          pointed={hovered === null ? null : pointed}
          format={format}
          forcedColor={forcedColor}
        />
      )}
    </div>
  );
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

export function UsageProviderChart({
  providers,
  view: preferredView = "daily",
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
}: UsageProviderChartProps) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const [pointed, setPointed] = useState<UsageProviderKind | null>(null);
  const periods = resolution === "hour" ? hours : days;
  const totals: readonly (DailyTotals | HourlyTotals)[] = resolution === "hour" ? hourly : daily;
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
  // Labels show whole tokens or whole cents, so finer steps would repeat a label.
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
  const forced = useForcedColors();
  const forcedColor = forced
    ? (provider: UsageProviderKind) => forcedSeriesColor(providers.indexOf(provider))
    : null;
  const series = buildSeries(
    view,
    stacked,
    totalValues,
    scale.max,
    forcedColor ?? ((provider) => PROVIDER_PRESENTATION[provider].color),
  );
  const pointAt = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    const { left, bottom, width, height } = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - left) / width;
    const level = (bottom - event.clientY) / height;
    const band = series.findIndex((entry) => level < entry.top(x, width));
    setPointed(stacked[band]?.provider ?? null);
  };
  const version = JSON.stringify([view, metric, periods, stacked, scale.max, highlighted]);
  const describedBy = useId();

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
  const caption =
    resolution === "hour"
      ? metric === "tokens"
        ? gt`Hourly processed tokens by provider`
        : gt`Hourly cost by provider`
      : metric === "tokens"
        ? gt`Daily processed tokens by provider`
        : gt`Daily cost by provider`;
  const firstPeriod = periods[0];
  const lastPeriod = periods.at(-1);

  return (
    <div className="@container/usage-chart flex h-full flex-col gap-1">
      {/* Grows with a longer list beside it, so both end on one line. */}
      <div className={cn("flex min-h-64 flex-1", USAGE_AXIS_GAP)}>
        <div aria-hidden className={cn("flex flex-col gap-4", USAGE_AXIS_COLUMN)}>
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

        <UsageChartPlot
          periods={periods}
          columns={columns}
          providers={providers}
          loadingProviders={loadingProviders}
          pointed={pointed}
          format={format}
          formatTooltipPeriod={formatTooltipPeriod}
          forcedColor={forcedColor}
          label={caption}
          describedBy={describedBy}
        >
          <div
            className="relative min-h-0 flex-1"
            onPointerMove={view === "share" ? pointAt : undefined}
            onPointerLeave={() => setPointed(null)}
          >
            {view === "daily"
              ? scale.ticks.map((tick) => (
                  <div
                    key={tick}
                    aria-hidden
                    className="absolute inset-x-0 border-t border-border/45"
                    style={{ top: `${scale.max === 0 ? 100 : (1 - tick / scale.max) * 100}%` }}
                  />
                ))
              : null}
            <Focusable>
              <UsageDitherPlot
                backdrop="var(--background)"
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
                      color: forcedColor
                        ? strip
                          ? forcedColor(strip.provider)
                          : "CanvasText"
                        : strip
                          ? PROVIDER_PRESENTATION[strip.provider].color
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
        </UsageChartPlot>
      </div>

      <div
        aria-hidden
        className={cn("relative h-4 text-2xs text-muted-foreground", USAGE_PLOT_INSET)}
      >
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

      {/* The axes are drawn for the eye; this carries every figure for screen readers.
          sr-only sits on a wrapper: Firefox does not clip a table's caption by the table's own box. */}
      <div className="sr-only">
        <p id={describedBy}>
          {waiting || firstPeriod === undefined || lastPeriod === undefined
            ? null
            : gt`Values from 0 to ${{ max: formatTick(scale.max) }}, from ${{
                first: formatPeriod(firstPeriod),
              }} to ${{ last: formatPeriod(lastPeriod) }}.`}
        </p>
        <table>
          <caption>{caption}</caption>
          <thead>
            <tr>
              <th scope="col">{resolution === "hour" ? gt`Hour` : gt`Day`}</th>
              {providers.map((provider) => (
                <th key={provider} scope="col">
                  {PROVIDER_PRESENTATION[provider].label}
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
