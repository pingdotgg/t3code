import { type LimitForecast, type LimitPoint, limitValueAt } from "@t3tools/shared/limitForecast";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { T, useGT, useLocale } from "gt-react";
import { useId } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import { useChartInspection } from "./useChartInspection";
import { UsageDitherPlot, useForcedColors } from "./UsageDitherPlot";
import { AccountName } from "./UsageLimitAccount";
import { USAGE_AXIS_COLUMN, USAGE_AXIS_GAP, USAGE_PLOT_INSET } from "./usageLayout";
import type { UsageLimitsView } from "./usagePagePreferences";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Rates round to what the figure can carry: 12, 2.4, 0.35. */
export function formatRate(rate: number, locale: string) {
  return new Intl.NumberFormat(locale, { maximumSignificantDigits: 2 }).format(rate);
}

/** "Mon 10:59 PM", with the date once a weekday alone could mean two days. */
export function useMomentFormat(now: number) {
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return (at: number, dayOnly = false) => {
    const far = Math.abs(at - now) > 6.5 * DAY;
    const day = new Intl.DateTimeFormat(
      locale,
      far ? { month: "short", day: "numeric" } : { weekday: "short" },
    ).format(at);
    return dayOnly
      ? day
      : `${day} ${formatShortTimestamp(new Date(at).toISOString(), timestampFormat)}`;
  };
}

interface Tick {
  readonly at: number;
  /** Where its label stands: under the line, or in the middle of the day it opens. */
  readonly labelAt: number;
  readonly label: string;
}

function timeTicks(since: number, until: number, locale: string): readonly Tick[] {
  const days = (until - since) / DAY;
  const ticks: Tick[] = [];
  const at = new Date(since);
  if (days > 3) {
    const step = Math.ceil(days / 12);
    const format = new Intl.DateTimeFormat(
      locale,
      days > 14 ? { month: "short", day: "numeric" } : { weekday: "short", day: "numeric" },
    );
    for (at.setHours(0, 0, 0, 0); at.getTime() < until; at.setDate(at.getDate() + step)) {
      const middle = at.getTime() + (step * DAY) / 2;
      ticks.push({
        at: at.getTime(),
        labelAt: days > 14 ? at.getTime() : middle,
        label: format.format(at),
      });
    }
    return ticks;
  }
  const format = new Intl.DateTimeFormat(locale, { hour: "numeric" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  at.setMinutes(0, 0, 0);
  at.setHours(Math.floor(at.getHours() / 3) * 3);
  for (; at.getTime() < until; at.setHours(at.getHours() + 3)) {
    ticks.push({
      at: at.getTime(),
      labelAt: at.getTime(),
      label: at.getHours() === 0 ? weekday.format(at) : format.format(at),
    });
  }
  return ticks;
}

function ceilingFor(peak: number) {
  const step = 10 ** Math.floor(Math.log10(Math.max(peak, 1e-3)));
  return [1, 2, 4, 5, 10].map((nice) => nice * step).find((nice) => nice >= peak) ?? peak;
}

/** Keyboard and finger positions across the chart, as fine as a pointer needs. */
const STEPS = 96;

export function UsageLimitChart({
  forecast,
  accounts,
  chart,
  showUsed,
  color,
  now,
  since,
  until,
  label,
}: {
  readonly forecast: LimitForecast;
  readonly accounts: readonly LimitAccount[];
  readonly chart: UsageLimitsView["chart"];
  readonly showUsed: boolean;
  readonly color: string;
  readonly now: number;
  readonly since: number;
  readonly until: number;
  /** Names the chart for screen readers. */
  readonly label: string;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formatMoment = useMomentFormat(now);
  const forced = useForcedColors();
  const describedBy = useId();
  const isRate = chart === "rate";
  const past = isRate ? forecast.historyRate : forecast.history;
  const future = isRate ? forecast.projectedRate : forecast.projected;
  const max = isRate
    ? ceilingFor(Math.max(...[...past, ...future].map(({ value }) => value), 0.1))
    : forecast.capacity;
  const shown = (value: number) => (!isRate && showUsed ? forecast.capacity - value : value);
  const x = (at: number) => (at - since) / (until - since);
  const y = (value: number) => 1 - shown(value) / max;
  const format = (value: number) =>
    isRate ? gt`${{ rate: formatRate(value, locale) }}%/h` : `${Math.round(value)}%`;
  const { tooltipRef, active, selected, plotProps } = useChartInspection({
    count: STEPS + 1,
    initial: Math.round(Math.min(1, Math.max(0, x(now))) * STEPS),
    indexAt: (fraction) => Math.round(fraction * STEPS),
    positionOf: (index) => index / STEPS,
  });

  // The first few readings would be a sliver of their own beside the estimate.
  const measuredFrom =
    now - forecast.measuredFrom < (until - since) * 0.02
      ? now
      : Math.max(since, forecast.measuredFrom);
  const fill = (points: readonly LimitPoint[], from: number, to: number) => (position: number) => {
    const at = since + position * (until - since);
    const value = at < from || at >= to ? null : limitValueAt(points, at);
    return value === null ? 0 : shown(value) / max;
  };
  // Less certain, less ink: what was read, what is worked out from activity, what may come.
  const series = [
    { key: "estimated", from: since, to: Math.min(now, measuredFrom), strength: 0.72 },
    { key: "measured", from: measuredFrom, to: now, strength: 1 },
    { key: "ahead", from: now, to: until, strength: 0.34 },
  ].map(({ key, from, to, strength }) => ({
    key,
    color: forced ? "CanvasText" : color,
    strength,
    dashed: key === "ahead",
    top: fill(key === "ahead" ? future : past, from, to),
  }));
  const version = JSON.stringify([
    color,
    chart,
    showUsed,
    max,
    since,
    until,
    measuredFrom,
    past,
    future,
  ]);
  const ticks = timeTicks(since, until, locale);
  const emptyAt =
    !isRate && forecast.emptyAt !== null && forecast.emptyAt < until ? forecast.emptyAt : null;
  const emptyLabel =
    emptyAt === null
      ? null
      : emptyAt <= now
        ? gt`Empty now`
        : gt`Empty ${{ moment: formatMoment(emptyAt) }}`;
  const momentAt = (index: number) => since + (index / STEPS) * (until - since);
  const valueAt = (at: number) => limitValueAt(at < now ? past : future, at);
  const kindAt = (at: number) =>
    at > now ? gt`Forecast` : at < measuredFrom ? gt`Estimate` : null;
  const measure = isRate ? gt`Drain rate` : showUsed ? gt`Used` : gt`Left`;
  const activeAt = active === null ? null : momentAt(active);
  const activeValue = activeAt === null ? null : valueAt(activeAt);
  const describe = (index: number) => {
    const at = momentAt(index);
    const value = valueAt(at);
    const kind = kindAt(at);
    return [formatMoment(at), value === null ? null : `${measure} ${format(shown(value))}`, kind]
      .filter(Boolean)
      .join(", ");
  };
  const nowValue = isRate ? forecast.burnPerHour : forecast.current;
  const place = (at: number, value: number) => ({
    left: `${x(at) * 100}%`,
    top: `${y(value) * 100}%`,
  });
  // The figures the drawing carries, at each labelled time, now, and when it runs out.
  const rows = [
    ...new Set([...ticks.map(({ at }) => at), now, ...(emptyAt === null ? [] : [emptyAt])]),
  ]
    .filter((at) => at >= since && at <= until)
    .toSorted((a, b) => a - b);
  // Forced colors would paint a dot's fill in the background color.
  const dot = "forced-color-adjust-none";
  const dotColor = forced ? "CanvasText" : color;

  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
      <div className={cn("flex", USAGE_AXIS_GAP)}>
        <div aria-hidden className={cn("relative h-64 text-2xs", USAGE_AXIS_COLUMN)}>
          {[1, 0.5, 0].map((share) => (
            <span
              key={share}
              className="absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: `${(1 - share) * 100}%` }}
            >
              {format(share * max)}
            </span>
          ))}
        </div>
        <div
          {...plotProps}
          aria-label={label}
          aria-describedby={describedBy}
          aria-valuetext={
            selected === null ? gt`Use the arrow keys to read each moment` : describe(selected)
          }
          className="relative min-w-0 flex-1 touch-pan-y rounded-sm outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          {[0, 0.5, 1].map((share) => (
            <div
              key={share}
              aria-hidden
              className="absolute inset-x-0 border-t border-border"
              style={{ top: `${share * 100}%` }}
            />
          ))}
          <UsageDitherPlot series={series} version={version} />
          <div aria-hidden className="pointer-events-none absolute inset-0">
            <div
              className="absolute top-0 -bottom-1.5 w-0 border-s border-foreground/45"
              style={{ left: `${x(now) * 100}%` }}
            >
              <span className="absolute top-1 left-1.5 rounded-md bg-background/90 px-1">
                {gt`Now`}
              </span>
            </div>
            <span
              className={cn(
                "absolute size-3 -translate-1/2 rounded-full border-2 border-background transition-[top] duration-520 ease-out motion-reduce:transition-none",
                dot,
              )}
              style={{ ...place(now, nowValue), backgroundColor: dotColor }}
            />
            {emptyAt === null ? null : (
              <span
                className="absolute transition-opacity delay-300 duration-200 motion-reduce:transition-none starting:opacity-0"
                style={place(emptyAt, 0)}
              >
                <span className="absolute size-3 -translate-1/2 rounded-full border-2 border-foreground bg-background" />
                <span
                  className={cn(
                    "absolute rounded-md bg-background/90 px-1 whitespace-nowrap text-foreground",
                    showUsed ? "top-3" : "bottom-3",
                    x(emptyAt) > 0.85
                      ? "right-0"
                      : x(emptyAt) - x(now) < 0.12
                        ? "left-0"
                        : "-translate-x-1/2",
                  )}
                >
                  {emptyLabel}
                </span>
              </span>
            )}
            {activeAt === null || activeValue === null ? null : (
              <>
                <span
                  className={cn(
                    "absolute inset-y-0 w-0 border-s",
                    active === selected ? "border-foreground/60" : "border-foreground/25",
                  )}
                  style={{ left: `${x(activeAt) * 100}%` }}
                />
                <span
                  className={cn("absolute size-2 -translate-1/2 rounded-full", dot)}
                  style={{ ...place(activeAt, activeValue), backgroundColor: dotColor }}
                />
              </>
            )}
          </div>
          {activeAt === null || activeValue === null ? null : (
            <div
              ref={tooltipRef}
              aria-hidden
              className="pointer-events-none absolute z-10 max-w-full min-w-44 rounded-xl border border-border/50 bg-popover px-2.5 py-2 shadow-lg"
              style={{
                left: "var(--usage-tooltip-left, 0px)",
                top: "var(--usage-tooltip-top, 0px)",
              }}
            >
              <div className="mb-1 flex justify-between gap-4">
                <span>{formatMoment(activeAt)}</span>
                <span>{kindAt(activeAt)}</span>
              </div>
              {!isRate && accounts.length > 1
                ? accounts.map((account) => (
                    <div key={account.key} className="flex justify-between gap-4 text-foreground">
                      <AccountName account={account} className="min-w-0 truncate" />
                      <span>
                        {Math.round(
                          ((value) => (showUsed ? 100 - value : value))(
                            limitValueAt(forecast.accounts.get(account.key) ?? [], activeAt) ?? 0,
                          ),
                        )}
                        %
                      </span>
                    </div>
                  ))
                : null}
              <div
                className={cn(
                  "flex justify-between gap-4 text-foreground",
                  !isRate && accounts.length > 1 && "mt-1 border-t border-border pt-1",
                )}
              >
                <span className="text-muted-foreground">
                  {isRate ? gt`Drain rate` : showUsed ? <T>Used</T> : <T>Left</T>}
                </span>
                <span>{format(shown(activeValue))}</span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div aria-hidden className={cn("relative h-4 text-2xs", USAGE_PLOT_INSET)}>
        {ticks.map(({ at, labelAt, label: tickLabel }, index) =>
          x(labelAt) < 0.02 || x(labelAt) > 0.96 ? null : (
            <span
              key={at}
              className={cn(
                "absolute -translate-x-1/2 whitespace-nowrap",
                index % 2 === 1 && "hidden @2xl/usage-page:block",
              )}
              style={{ left: `${x(labelAt) * 100}%` }}
            >
              {tickLabel}
            </span>
          ),
        )}
      </div>
      {/* The axes are drawn for the eye; this carries the figures for screen readers.
          sr-only sits on a wrapper: Firefox does not clip a table's caption by the table's own box. */}
      <div className="sr-only">
        <p id={describedBy}>
          {gt`Values from ${{ min: format(0) }} to ${{ max: format(max) }}, from ${{
            first: formatMoment(since),
          }} to ${{ last: formatMoment(until) }}.`}
        </p>
        <table>
          <caption>{label}</caption>
          <thead>
            <tr>
              <th scope="col">
                <T>Time</T>
              </th>
              <th scope="col">{measure}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((at) => {
              const value = valueAt(at);
              const kind = at === now ? gt`Now` : kindAt(at);
              return (
                <tr key={at}>
                  <th scope="row">{kind ? `${formatMoment(at)}, ${kind}` : formatMoment(at)}</th>
                  <td>{value === null ? "-" : format(shown(value))}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
