// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { type LimitForecast, type LimitPoint, limitValueAt } from "@t3tools/shared/limitForecast";
import type { LimitAccount } from "@t3tools/shared/usageLimits";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";

import { usePrimarySettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import { UsageDitherPlot } from "./UsageDitherPlot";
import { AccountName } from "./UsageLimitAccount";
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

export function UsageLimitChart({
  forecast,
  accounts,
  chart,
  showUsed,
  color,
  now,
  since,
  until,
}: {
  readonly forecast: LimitForecast;
  readonly accounts: readonly LimitAccount[];
  readonly chart: UsageLimitsView["chart"];
  readonly showUsed: boolean;
  readonly color: string;
  readonly now: number;
  readonly since: number;
  readonly until: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formatMoment = useMomentFormat(now);
  const [hovered, setHovered] = useState<number | null>(null);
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
    color,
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
  const hoveredAt = hovered === null ? null : since + hovered * (until - since);
  const hoveredValue =
    hoveredAt === null ? null : limitValueAt(hoveredAt < now ? past : future, hoveredAt);
  const nowValue = isRate ? forecast.burnPerHour : forecast.current;
  const place = (at: number, value: number) => ({
    left: `${x(at) * 100}%`,
    top: `${y(value) * 100}%`,
  });

  return (
    <div className="flex flex-col gap-1 text-xs text-muted-foreground tabular-nums">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-48 w-12 shrink-0 text-2xs">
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
          className="relative min-w-0 flex-1"
          onPointerMove={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            setHovered(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)));
          }}
          onPointerLeave={() => setHovered(null)}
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
              className="absolute top-0 -bottom-1.5 w-px -translate-x-1/2 bg-foreground/45"
              style={{ left: `${x(now) * 100}%` }}
            >
              <span className="absolute top-1 left-1.5 rounded-md bg-background/90 px-1">
                {gt`Now`}
              </span>
            </div>
            <span
              className="absolute size-3 -translate-1/2 rounded-full border-2 border-background transition-[top] duration-520 ease-out motion-reduce:transition-none"
              style={{ ...place(now, nowValue), backgroundColor: color }}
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
            {hoveredAt === null || hoveredValue === null ? null : (
              <>
                <span
                  className="absolute inset-y-0 w-px -translate-x-1/2 bg-foreground/25"
                  style={{ left: `${hovered! * 100}%` }}
                />
                <span
                  className="absolute size-2 -translate-1/2 rounded-full"
                  style={{ ...place(hoveredAt, hoveredValue), backgroundColor: color }}
                />
              </>
            )}
          </div>
          {hoveredAt === null || hoveredValue === null ? null : (
            <div
              className={cn(
                "pointer-events-none absolute top-2 z-10 min-w-44 rounded-xl border border-border/50 bg-popover px-2.5 py-2 shadow-lg",
                hovered! > 0.6 ? "-translate-x-[calc(100%+12px)]" : "translate-x-3",
              )}
              style={{ left: `${hovered! * 100}%` }}
            >
              <div className="mb-1 flex justify-between gap-4">
                <span>{formatMoment(hoveredAt)}</span>
                <span>
                  {hoveredAt > now ? gt`Forecast` : hoveredAt < measuredFrom ? gt`Estimate` : null}
                </span>
              </div>
              {!isRate && accounts.length > 1
                ? accounts.map((account) => (
                    <div key={account.key} className="flex justify-between gap-4 text-foreground">
                      <AccountName account={account} className="min-w-0 truncate" />
                      <span>
                        {Math.round(
                          ((value) => (showUsed ? 100 - value : value))(
                            limitValueAt(forecast.accounts.get(account.key) ?? [], hoveredAt) ?? 0,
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
                <span>{format(shown(hoveredValue))}</span>
              </div>
            </div>
          )}
        </div>
      </div>
      <div aria-hidden className="relative ms-14 h-4 text-2xs">
        {ticks.map(({ at, labelAt, label }, index) =>
          x(labelAt) < 0.02 || x(labelAt) > 0.96 ? null : (
            <span
              key={at}
              className={cn(
                "absolute -translate-x-1/2 whitespace-nowrap",
                index % 2 === 1 && "hidden @2xl/usage-page:block",
              )}
              style={{ left: `${x(labelAt) * 100}%` }}
            >
              {label}
            </span>
          ),
        )}
      </div>
    </div>
  );
}
