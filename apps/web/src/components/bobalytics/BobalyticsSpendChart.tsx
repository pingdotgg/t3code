import { formatCount, formatDayShort, formatHourShort } from "@t3tools/shared/usageFormat";
import { formatRelativeHourShort } from "@t3tools/shared/usageFormatCopy";
import { T, useGT, useLocale, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { niceScale, UsageChartPlot } from "../usage/UsageProviderChart";
import { formatCoins, type BobalyticsColumn, type BobalyticsWindow } from "./bobalytics.logic";

const TICK_COUNT = 4;

export function BobalyticsSpendChart({
  columns,
  window,
  costUnit,
  referenceTime,
  hour12,
}: {
  readonly columns: readonly BobalyticsColumn[];
  readonly window: BobalyticsWindow;
  readonly costUnit: string;
  readonly referenceTime: string;
  readonly hour12: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const hourly = window.resolution === "hour";
  const repliesLabel = gt({ context: "count of model replies" })`Replies`;
  // Figures show two decimals, so finer steps would repeat a label.
  const scale = niceScale(
    columns.reduce((peak, column) => Math.max(peak, column.cost), 0),
    TICK_COUNT,
    0.01,
  );
  const heightOf = (value: number) => (scale.max === 0 ? 0 : (value / scale.max) * 100);
  const formatPeriod = (period: string) =>
    hourly
      ? formatHourShort(period, window.timeZone, hour12, locale)
      : formatDayShort(period, locale);
  const formatTooltipPeriod = (period: string) =>
    hourly
      ? formatRelativeHourShort(period, referenceTime, window.timeZone, hour12, m, locale)
      : formatPeriod(period);
  const middle = columns[Math.floor(columns.length / 2)];

  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-2">
        <div aria-hidden className="relative h-56 w-14 shrink-0">
          <div className="absolute inset-x-0 top-2 bottom-0">
            {scale.ticks.map((tick) => (
              <span
                key={tick}
                className="absolute right-0 translate-y-1/2 text-3xs text-muted-foreground tabular-nums"
                style={{ bottom: `${heightOf(tick)}%` }}
              >
                {tick === 0 ? "0" : formatCoins(tick, locale)}
              </span>
            ))}
          </div>
        </div>

        <UsageChartPlot
          periodCount={columns.length}
          hoverIndexAt={(fraction) => Math.floor(fraction * columns.length)}
          renderTooltip={(hoverIndex) => {
            const column = columns[hoverIndex];
            return (
              <>
                <div className="mb-1 text-muted-foreground">
                  {formatTooltipPeriod(column?.period ?? "")}
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{costUnit}</span>
                  <span className="text-foreground tabular-nums">
                    {formatCoins(column?.cost ?? 0, locale)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground">{repliesLabel}</span>
                  <span className="text-foreground tabular-nums">
                    {formatCount(column?.replies ?? 0, locale)}
                  </span>
                </div>
              </>
            );
          }}
        >
          {(hoverIndex) => (
            <div aria-hidden className="absolute inset-x-0 top-2 bottom-0">
              {scale.ticks.map((tick) => (
                <div
                  key={tick}
                  className="absolute inset-x-0 border-t border-border"
                  style={{ bottom: `${heightOf(tick)}%` }}
                />
              ))}
              <div
                className={cn(
                  "absolute inset-0 flex items-end",
                  columns.length <= 48 ? "gap-0.5" : columns.length <= 150 ? "gap-px" : "gap-0",
                )}
              >
                {columns.map((column, index) => (
                  <div
                    key={column.period}
                    className={cn(
                      "flex h-full min-w-0 flex-1 items-end justify-center",
                      hoverIndex === index && "bg-muted/60",
                    )}
                  >
                    <div
                      className={cn(
                        "w-full max-w-8 rounded-t-sm bg-primary",
                        column.cost > 0 && "min-h-0.5",
                      )}
                      style={{ height: `${heightOf(column.cost)}%` }}
                    />
                  </div>
                ))}
              </div>
              {scale.max === 0 ? (
                <p className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground">
                  <T>No spend in this range.</T>
                </p>
              ) : null}
            </div>
          )}
        </UsageChartPlot>
      </div>

      <div aria-hidden className="flex justify-between pl-16 text-3xs text-muted-foreground">
        <span>{columns[0] === undefined ? "" : formatPeriod(columns[0].period)}</span>
        <span>{middle === undefined ? "" : formatPeriod(middle.period)}</span>
        <span>
          {columns.at(-1) === undefined ? "" : formatPeriod(columns.at(-1)?.period ?? "")}
        </span>
      </div>

      {/* The plot is hover-only; this carries the same figures for screen readers.
          sr-only sits on a wrapper: Firefox does not clip a table's caption by the table's own box. */}
      <div className="sr-only">
        <table>
          <caption>
            {hourly
              ? gt`${{ unit: costUnit }} and replies by hour`
              : gt`${{ unit: costUnit }} and replies by day`}
          </caption>
          <thead>
            <tr>
              <th scope="col">{hourly ? gt`Hour` : gt`Day`}</th>
              <th scope="col">{costUnit}</th>
              <th scope="col">{repliesLabel}</th>
            </tr>
          </thead>
          <tbody>
            {columns.map((column) => (
              <tr key={column.period}>
                <th scope="row">{formatTooltipPeriod(column.period)}</th>
                <td>{formatCoins(column.cost, locale)}</td>
                <td>{formatCount(column.replies, locale)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
