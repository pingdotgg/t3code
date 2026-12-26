import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { T, useGT } from "gt-react";

import { useClientSettings } from "../../hooks/useSettings";
import { formatBytes, formatFixed } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { formatShortTimestamp } from "../../timestampFormat";
import { axisPeriods, focusMask, niceScale, periodAt } from "../usage/periodPlot";
import { UsageDitherPlot } from "../usage/UsageDitherPlot";
import { formatCpuPercent } from "./ResourceTelemetryDiagnostics.logic";

const TICK_COUNT = 3;
/** How the two parts of a bar look, from the baseline up. */
const PARTS = [
  { color: "var(--foreground)", strength: 1, swatch: "bg-foreground" },
  { color: "var(--muted-foreground)", strength: 0.5, swatch: "bg-muted-foreground/50" },
] as const;

interface ResourceBucket {
  readonly startedAt: DateTime.Utc;
}

interface ResourcePart {
  readonly label: string;
  /** Where this part of the bar ends, counted from the baseline. */
  readonly end: number;
  readonly value: number;
}

function ResourceHistoryChart<Bucket extends ResourceBucket>({
  title,
  buckets,
  parts,
  format,
  unit = 1,
  unitLabel,
}: {
  readonly title: string;
  readonly buckets: readonly Bucket[];
  readonly parts: (bucket: Bucket) => readonly [ResourcePart, ResourcePart];
  readonly format: (value: number) => string;
  /** What the scale counts in, so its steps are round numbers of it. */
  readonly unit?: number;
  readonly unitLabel: string;
}) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [hover, setHover] = useState<{ index: number; width: number } | null>(null);
  const bars = buckets.map((bucket) => ({
    period: DateTime.formatIso(bucket.startedAt),
    parts: parts(bucket),
  }));
  const first = bars[0];
  if (first === undefined) return null;
  const count = bars.length;
  const peak = Math.max(...bars.map((bar) => bar.parts[1].end));
  const nice = niceScale(peak / unit, TICK_COUNT, unit === 1 ? 0.1 : 1);
  const max = nice.max * unit;
  const tickDigits = nice.ticks.every(Number.isInteger) ? 0 : 1;
  const top = (tick: number) => `${nice.max === 0 ? 100 : (1 - tick / nice.max) * 100}%`;
  const formatPeriod = (period: string) => formatShortTimestamp(period, timestampFormat);
  const hovered = hover === null ? undefined : bars[hover.index];
  const edge = (part: number) => (x: number, columns: number) => {
    const index = periodAt(x, columns, count);
    return index === null || max === 0 ? 0 : (bars[index]?.parts[part]?.end ?? 0) / max;
  };

  return (
    <figure className="@container/resource-chart flex min-w-0 flex-col gap-1 py-4 text-xs text-muted-foreground tabular-nums">
      <figcaption className="mb-3 flex items-center justify-between gap-4">
        <span className="font-medium text-foreground">{title}</span>
        <span className="flex items-center gap-4" aria-hidden>
          {first.parts.map((part, index) => (
            <span key={part.label} className="flex items-center gap-1.5">
              <span className={cn("size-2 rounded-xs", PARTS[index]!.swatch)} />
              {part.label}
            </span>
          ))}
        </span>
      </figcaption>
      <div aria-hidden className="flex h-36 gap-2">
        <div className="relative w-14 shrink-0 text-2xs">
          {nice.ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 -translate-y-1/2 whitespace-nowrap"
              style={{ top: top(tick) }}
            >
              {tick === 0 ? "0" : `${formatFixed(tick, tickDigits)}${unitLabel}`}
            </span>
          ))}
        </div>
        <div
          className="relative min-w-0 flex-1"
          onPointerMove={(event) => {
            const { left, width } = event.currentTarget.getBoundingClientRect();
            const index = Math.floor(((event.clientX - left) / width) * count);
            setHover({ index: Math.min(count - 1, Math.max(0, index)), width });
          }}
          onPointerLeave={() => setHover(null)}
        >
          {nice.ticks.map((tick) => (
            <div
              key={tick}
              className="absolute inset-x-0 border-t border-border"
              style={{ top: top(tick) }}
            />
          ))}
          <div
            className="absolute inset-0"
            style={
              hover === null
                ? undefined
                : { maskImage: focusMask(Math.min(hover.index, count - 1), count, hover.width) }
            }
          >
            <UsageDitherPlot
              version={JSON.stringify([max, bars])}
              series={PARTS.map(({ color, strength }, index) => ({
                key: String(index),
                color,
                strength,
                top: edge(index),
                ...(index === 0 ? {} : { base: edge(index - 1) }),
              }))}
            />
          </div>
          {hover === null || hovered === undefined ? null : (
            <div
              className={cn(
                "pointer-events-none absolute top-2 z-10 min-w-36 rounded-xl border border-border/50 bg-popover px-2.5 py-2 shadow-lg",
                hover.index > count * 0.6 ? "-translate-x-[calc(100%+12px)]" : "translate-x-3",
              )}
              style={{ left: `${((hover.index + 0.5) / count) * 100}%` }}
            >
              <div className="mb-1">{formatPeriod(hovered.period)}</div>
              {hovered.parts.map((part, index) => (
                <div key={part.label} className="flex items-center justify-between gap-4">
                  <span className="flex items-center gap-1.5">
                    <span className={cn("size-2 rounded-xs", PARTS[index]!.swatch)} />
                    {part.label}
                  </span>
                  <span className="text-foreground">{format(part.value)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div aria-hidden className="relative ms-16 h-4 text-2xs">
        {axisPeriods(bars.map((bar) => bar.period)).map(({ period, back, at, isLast }) => (
          <span
            key={period}
            className={cn(
              "absolute top-0 whitespace-nowrap",
              isLast ? "-translate-x-full" : "-translate-x-1/2",
              back % 2 === 1 && "hidden @xl/resource-chart:block",
            )}
            style={{ left: `${at * 100}%` }}
          >
            {formatPeriod(period)}
          </span>
        ))}
      </div>
      {/* The plot answers a pointer only; this carries the same figures for screen readers. */}
      <div className="sr-only">
        <table>
          <caption>{title}</caption>
          <thead>
            <tr>
              <th scope="col">
                <T>Time</T>
              </th>
              {first.parts.map((part) => (
                <th key={part.label} scope="col">
                  {part.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bars.map((bar) => (
              <tr key={bar.period}>
                <th scope="row">{formatPeriod(bar.period)}</th>
                {bar.parts.map((part) => (
                  <td key={part.label}>{format(part.value)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;
const formatPercent = (value: number) => `${formatCpuPercent(value)}%`;

export function CpuHistoryChart({
  buckets,
}: {
  readonly buckets: ReadonlyArray<
    ResourceBucket & { readonly avgCpuPercent: number; readonly maxCpuPercent: number }
  >;
}) {
  const gt = useGT();
  return (
    <ResourceHistoryChart
      title={gt`CPU`}
      buckets={buckets}
      parts={({ avgCpuPercent, maxCpuPercent }) => [
        { label: gt`Average`, value: avgCpuPercent, end: avgCpuPercent },
        {
          label: gt`Peak`,
          value: maxCpuPercent,
          end: Math.max(avgCpuPercent, maxCpuPercent),
        },
      ]}
      format={formatPercent}
      unitLabel="%"
    />
  );
}

export function DiskHistoryChart({
  buckets,
}: {
  readonly buckets: ReadonlyArray<
    ResourceBucket & { readonly ioReadBytes: number; readonly ioWriteBytes: number }
  >;
}) {
  const gt = useGT();
  const peak = Math.max(1, ...buckets.map((bucket) => bucket.ioReadBytes + bucket.ioWriteBytes));
  const power = Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log(peak) / Math.log(1024)));
  return (
    <ResourceHistoryChart
      title={gt`Disk activity`}
      buckets={buckets}
      parts={({ ioReadBytes, ioWriteBytes }) => [
        { label: gt`Read`, value: ioReadBytes, end: ioReadBytes },
        { label: gt`Write`, value: ioWriteBytes, end: ioReadBytes + ioWriteBytes },
      ]}
      format={formatBytes}
      unit={1024 ** power}
      unitLabel={` ${BYTE_UNITS[power]}`}
    />
  );
}
