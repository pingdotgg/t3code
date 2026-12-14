/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useState, type PointerEvent } from "react";

import { curvePath, smoothCurve } from "~/components/usage/UsageProviderChart";
import { cn } from "~/lib/utils";
import { itemName } from "../panel/workItem";
import { amount, meets, targetOf, type FinishedWork, type NumberMeasure } from "./goal";

const WIDTH = 960;
const HEIGHT = 200;
const WEEK = 7 * 24;

function weeksAgo(hours: number) {
  const weeks = Math.round(hours / WEEK);
  return weeks === 0 ? "This week" : weeks === 1 ? "1 week ago" : `${weeks} weeks ago`;
}

/** Round steps around the values: a Goal that moves between 91 and 97 % would be flat from zero. */
function scaleOf(values: ReadonlyArray<number>) {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const raw = (high - low || Math.abs(high) || 1) / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((size) => size * magnitude).find((size) => size >= raw)!;
  const first = Math.floor(low / step);
  const last = Math.max(Math.ceil(high / step), first + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
  return { ticks, min: ticks[0]!, max: ticks[ticks.length - 1]! };
}

const percent = (share: number) => `${share * 100}%`;

function Mark({ number }: { readonly number: number }) {
  return (
    <span className="grid size-4 place-items-center rounded-full border border-foreground/60 bg-background text-3xs text-foreground tabular-nums">
      {number}
    </span>
  );
}

/** What was measured in the last weeks, against the target. */
export function GoalChart({
  name,
  measure,
  finished,
}: {
  readonly name: string;
  readonly measure: NumberMeasure;
  readonly finished: ReadonlyArray<FinishedWork>;
}) {
  const [pointed, setPointed] = useState<number | null>(null);
  const { readings, target } = measure;
  const start = readings[0]!.hoursAgo;
  const { ticks, min, max } = scaleOf([target, ...readings.map((reading) => reading.value)]);
  const left = (hoursAgo: number) => (start === 0 ? 1 : 1 - hoursAgo / start);
  const top = (value: number) => (max - value) / (max - min);
  const marks = finished.filter((work) => work.landed <= start);
  const last = readings[readings.length - 1]!;
  const reading = pointed === null ? undefined : readings[pointed];

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = (event.clientX - box.left) / box.width;
    const away = (index: number) => Math.abs(left(readings[index]!.hoursAgo) - share);
    setPointed(readings.reduce((best, _, index) => (away(index) < away(best) ? index : best), 0));
  };

  return (
    <figure aria-label={`${name}: the last weeks`}>
      <div aria-hidden>
        <div className="flex gap-2">
          <div className="relative h-44 w-12 shrink-0">
            {ticks.map((tick) => (
              <span
                key={tick}
                className="absolute right-0 -translate-y-1/2 text-3xs whitespace-nowrap text-muted-foreground tabular-nums"
                style={{ top: percent(top(tick)) }}
              >
                {amount(measure, tick)}
              </span>
            ))}
          </div>
          <div
            className="relative h-44 min-w-0 flex-1"
            onPointerMove={point}
            onPointerDown={point}
            onPointerLeave={() => setPointed(null)}
          >
            <svg
              className="h-full w-full overflow-visible"
              viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
              preserveAspectRatio="none"
            >
              {ticks.map((tick) => (
                <line
                  key={tick}
                  x1={0}
                  x2={WIDTH}
                  y1={top(tick) * HEIGHT}
                  y2={top(tick) * HEIGHT}
                  stroke="currentColor"
                  className="text-border"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {marks.map((work) => (
                <line
                  key={work.number}
                  x1={left(work.landed) * WIDTH}
                  x2={left(work.landed) * WIDTH}
                  y1={0}
                  y2={HEIGHT}
                  stroke="currentColor"
                  className="text-muted-foreground/60"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              <line
                x1={0}
                x2={WIDTH}
                y1={top(target) * HEIGHT}
                y2={top(target) * HEIGHT}
                stroke="currentColor"
                strokeWidth={1.5}
                strokeDasharray="6 5"
                className="text-foreground/70"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={curvePath(
                  smoothCurve(
                    readings.map((entry) => ({
                      x: left(entry.hoursAgo) * WIDTH,
                      y: top(entry.value) * HEIGHT,
                    })),
                  ),
                )}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                className="text-info"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
            {marks.map((work) => (
              <span
                key={work.number}
                className="absolute top-full -translate-x-1/2"
                style={{ left: percent(left(work.landed)) }}
              >
                <Mark number={work.number} />
              </span>
            ))}
            <span
              className="absolute size-2 -translate-1/2 rounded-full bg-info ring-2 ring-background"
              style={{
                left: percent(left((reading ?? last).hoursAgo)),
                top: percent(top((reading ?? last).value)),
              }}
            />
            {reading ? (
              <div
                className="surface-glass pointer-events-none absolute top-1 z-10 rounded-lg border border-border/50 px-2 py-1 text-xs whitespace-nowrap shadow-lg"
                style={
                  left(reading.hoursAgo) < 0.5
                    ? { left: `calc(${percent(left(reading.hoursAgo))} + 0.75rem)` }
                    : { right: `calc(${percent(1 - left(reading.hoursAgo))} + 0.75rem)` }
                }
              >
                <span className="text-muted-foreground">{weeksAgo(reading.hoursAgo)}</span>{" "}
                <span className="tabular-nums">{amount(measure, reading.value)}</span>
              </div>
            ) : null}
          </div>
        </div>
        <div
          className={cn(
            "flex justify-between pl-14 text-3xs text-muted-foreground",
            marks.length > 0 ? "mt-5" : "mt-2",
          )}
        >
          <span>{weeksAgo(start)}</span>
          <span>This week</span>
        </div>
        <figcaption className="mt-2 flex flex-wrap gap-x-4 gap-y-1 pl-14 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t-2 border-info" />
            Measured
          </span>
          <span className="flex items-center gap-1.5">
            <span className="w-4 border-t-2 border-dashed border-foreground/70" />
            Target
          </span>
          {marks.length > 0 ? (
            <span className="flex items-center gap-1.5">
              <Mark number={1} />
              Finished work landed
            </span>
          ) : null}
        </figcaption>
      </div>
      <div className="sr-only">
        <table>
          <caption>
            {name}: the last weeks, target {targetOf(measure)}
          </caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Measured</th>
              <th scope="col">Target</th>
              <th scope="col">Landed since the one before</th>
            </tr>
          </thead>
          <tbody>
            {readings.map((entry, index) => {
              const before = readings[index - 1]?.hoursAgo ?? start;
              const since = marks.filter(
                (work) => work.landed < before && work.landed >= entry.hoursAgo,
              );
              return (
                <tr key={entry.hoursAgo}>
                  <th scope="row">{weeksAgo(entry.hoursAgo)}</th>
                  <td>{amount(measure, entry.value)}</td>
                  <td>{meets(measure, entry.value) ? "Met" : "Missed"}</td>
                  <td>{since.map((work) => itemName(work.row)).join(", ") || "Nothing"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </figure>
  );
}
