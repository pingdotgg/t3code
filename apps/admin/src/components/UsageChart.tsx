import { Toggle } from "@base-ui/react/toggle";
import { ToggleGroup } from "@base-ui/react/toggle-group";
import type { CabriCodeAnalyticsSummary } from "@t3tools/contracts/cabricodeAdmin";
import { useState } from "react";

import { axisTicks, formatCount, formatDay, METRICS, type Metric } from "../lib/usageFormat";
import { SEGMENTED_CHOICE, SEGMENTED_LIST } from "./ui/segmented";
import { Cell, Table } from "./ui/table";

type Day = CabriCodeAnalyticsSummary["daily"][number];

const PLOT_HEIGHT = 200;
const CORNER = 4;
/** Days between two dates under the bars, so they fit next to each other on a phone. */
const LABEL_EVERY: Record<CabriCodeAnalyticsSummary["days"], number> = { 7: 1, 30: 7, 90: 18 };

function Bars({
  days,
  metric,
  top,
  active,
}: {
  readonly days: ReadonlyArray<Day>;
  readonly metric: Metric;
  readonly top: number;
  readonly active: number | null;
}) {
  const band = 100 / days.length;
  return (
    // Cuts off what reaches below the baseline, which leaves only the upper corners round.
    <svg aria-hidden width="100%" height={PLOT_HEIGHT} className="absolute inset-x-0 top-0">
      {days.map((day, index) => {
        const height = (day[metric.key] / top) * PLOT_HEIGHT;
        return (
          <svg key={day.date} x={`${index * band}%`} width={`${band}%`} height={PLOT_HEIGHT}>
            {index === active && (
              <rect width="100%" height={PLOT_HEIGHT} className="fill-foreground/6" />
            )}
            {height > 0 && (
              <rect
                // No thicker than 24px, however few days share the width.
                style={{ x: "max(10%, 50% - 12px)", width: "min(80%, 24px)" }}
                // The slightest use still shows.
                y={PLOT_HEIGHT - Math.max(2, height)}
                height={Math.max(2, height) + CORNER}
                rx={CORNER}
                className="fill-primary forced-colors:fill-[CanvasText]"
              />
            )}
          </svg>
        );
      })}
    </svg>
  );
}

function Tooltip({
  days,
  index,
  metric,
}: {
  readonly days: ReadonlyArray<Day>;
  readonly index: number;
  readonly metric: Metric;
}) {
  const day = days[index]!;
  const at = ((index + 0.5) / days.length) * 100;
  return (
    <div
      aria-hidden
      // Shifted by its own share of the way, so it never leaves the plot on either side.
      style={{ left: `${at}%`, transform: `translateX(-${at}%)` }}
      className="dropdown-glass pointer-events-none absolute top-0 z-10 rounded-lg px-2.5 py-1.5 text-xs whitespace-nowrap shadow-lg shadow-black/10"
    >
      <p className="text-sm font-semibold text-foreground">{metric.format(day[metric.key])}</p>
      <p className="text-muted-foreground">
        {metric.label}, {formatDay(day.date)}
      </p>
      <p className="text-muted-foreground">
        {formatCount(day.activeUsers)} active {day.activeUsers === 1 ? "user" : "users"}
      </p>
    </div>
  );
}

function Plot({
  summary: { daily, days },
  metric,
}: {
  readonly summary: CabriCodeAnalyticsSummary;
  readonly metric: Metric;
}) {
  const [active, setActive] = useState<number | null>(null);
  const [lastRead, setLastRead] = useState(daily.length - 1);
  const ticks = axisTicks(Math.max(...daily.map((day) => day[metric.key])));
  const top = ticks.at(-1)!;
  const every = LABEL_EVERY[days];
  const slider = Math.min(lastRead, daily.length - 1);
  const read = daily[slider]!;
  const show = (index: number) => {
    setActive(index);
    setLastRead(index);
  };
  if (top === 0) {
    return (
      <p
        style={{ height: PLOT_HEIGHT }}
        className="flex items-center justify-center text-center text-muted-foreground"
      >
        No usage was reported in these {days} days.
      </p>
    );
  }
  return (
    <div className="flex gap-2 text-xs text-muted-foreground">
      <div aria-hidden className="grid" style={{ height: PLOT_HEIGHT }}>
        {ticks.map((tick) => (
          <span
            key={tick}
            style={{ transform: `translateY(${(1 - tick / top) * PLOT_HEIGHT - 8}px)` }}
            className="col-start-1 row-start-1 h-4 text-right leading-4 tabular-nums"
          >
            {metric.tick(tick)}
          </span>
        ))}
      </div>
      <div className="relative min-w-0 flex-1 rounded-sm has-focus-visible:ring-2 has-focus-visible:ring-ring has-focus-visible:ring-offset-4 has-focus-visible:ring-offset-card">
        {/* Reads the chart day by day with the arrow keys, by itself or to a screen reader. */}
        <input
          type="range"
          className="sr-only"
          min={0}
          max={daily.length - 1}
          value={slider}
          aria-label={`${metric.label} by day`}
          aria-valuetext={`${formatDay(read.date)}: ${metric.format(read[metric.key])}`}
          onChange={(event) => show(event.target.valueAsNumber)}
          onFocus={() => setActive(slider)}
          onBlur={() => setActive(null)}
        />
        <div
          className="relative touch-pan-y"
          style={{ height: PLOT_HEIGHT }}
          onPointerMove={(event) => {
            const { left, width } = event.currentTarget.getBoundingClientRect();
            const index = Math.floor(((event.clientX - left) / width) * daily.length);
            setActive(Math.min(daily.length - 1, Math.max(0, index)));
          }}
          onPointerLeave={() => setActive(null)}
        >
          {ticks.map((tick) => (
            <div
              key={tick}
              style={{ top: (1 - tick / top) * PLOT_HEIGHT }}
              className={`absolute inset-x-0 border-t ${tick === 0 ? "border-input" : "border-border"}`}
            />
          ))}
          <Bars days={daily} metric={metric} top={top} active={active} />
          {active !== null && daily[active] && (
            <Tooltip days={daily} index={active} metric={metric} />
          )}
        </div>
        <div aria-hidden className="relative mt-1.5 h-4">
          {daily.map(({ date }, index) =>
            (daily.length - 1 - index) % every === Math.floor(every / 2) ? (
              <span
                key={date}
                style={{ left: `${((index + 0.5) / daily.length) * 100}%` }}
                className="absolute -translate-x-1/2 leading-4 whitespace-nowrap tabular-nums"
              >
                {formatDay(date)}
              </span>
            ) : null,
          )}
        </div>
      </div>
    </div>
  );
}

export function UsageChart({ summary }: { readonly summary: CabriCodeAnalyticsSummary }) {
  const [key, setKey] = useState<Metric["key"]>("turnCount");
  const metric = METRICS.find((candidate) => candidate.key === key)!;
  return (
    <section
      aria-label="Daily usage"
      className="flex flex-col gap-4 rounded-xl border bg-card p-4 shadow-xs/5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h2 className="text-base font-semibold">{metric.label} per day</h2>
        <ToggleGroup<Metric["key"]>
          aria-label="Shown in the chart"
          className={SEGMENTED_LIST}
          value={[key]}
          onValueChange={([next]) => {
            if (next) setKey(next);
          }}
        >
          {METRICS.map(({ key: value, label }) => (
            <Toggle key={value} value={value} className={SEGMENTED_CHOICE}>
              {label}
            </Toggle>
          ))}
        </ToggleGroup>
      </div>
      <Plot summary={summary} metric={metric} />
      <details className="text-xs">
        <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          Show as a table
        </summary>
        <div className="mt-3 max-h-80 overflow-y-auto">
          <Table label="Usage by day" columns={["Date (UTC)", "Active users", ...METRIC_LABELS]}>
            {summary.daily.toReversed().map((day) => (
              <tr key={day.date}>
                <Cell className="whitespace-nowrap tabular-nums">{day.date}</Cell>
                <Cell className="tabular-nums">{formatCount(day.activeUsers)}</Cell>
                {METRICS.map(({ key: value, format }) => (
                  <Cell key={value} className="tabular-nums">
                    {format(day[value])}
                  </Cell>
                ))}
              </tr>
            ))}
          </Table>
        </div>
      </details>
    </section>
  );
}

const METRIC_LABELS = METRICS.map(({ label }) => label);
