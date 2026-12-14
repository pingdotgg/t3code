/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { useEffect, useRef, useState, type PointerEvent } from "react";

import { curvePath, smoothCurve } from "~/components/usage/UsageProviderChart";
import { cn } from "~/lib/utils";
import { itemName } from "../panel/workItem";
import type { Goal } from "../products/data";
import {
  ago,
  amount,
  hasShortUnit,
  meets,
  targetOf,
  targetSteps,
  type FinishedWork,
  type NumberMeasure,
} from "./goal";

const WIDTH = 960;
const HEIGHT = 200;
/** As a share of the chart's width on a phone, where a mark is widest. */
const MARK = 0.08;

/** Round steps around the values: a Goal that moves between 91 and 97 % would be flat from zero. */
function scaleOf(values: ReadonlyArray<number>, target: number) {
  const low = Math.min(...values);
  const high = Math.max(...values);
  const raw = (high - low || Math.abs(high) || 1) / 3;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((size) => size * magnitude).find((size) => size >= raw)!;
  const lowest = Math.floor(low / step);
  // Room for the name of a target that would lie on the lowest line.
  const first = lowest > 0 && target <= lowest * step ? lowest - 1 : lowest;
  const last = Math.max(Math.ceil(high / step), lowest + 1);
  const ticks = Array.from({ length: last - first + 1 }, (_, index) =>
    Number(((first + index) * step).toPrecision(12)),
  );
  return { ticks, min: ticks[0]!, max: ticks[ticks.length - 1]! };
}

const percent = (share: number) => `${share * 100}%`;

interface Point {
  readonly x: number;
  readonly y: number;
}

/**
 * Where on the target's newest line its name covers the least of what was measured: how far along
 * the line, and whether above it.
 */
function labelPlace(line: ReadonlyArray<Point>, target: Point, label: string) {
  const height = 0.13;
  // Measured on a phone: on a wider chart the name covers less.
  const width = (label.length * 6.5) / 270;
  const free = 1 - target.x - width;
  const valueAt = (x: number) => {
    const next = line.findIndex((point) => point.x >= x);
    const right = line[next === -1 ? line.length - 1 : next]!;
    const left = line[Math.max(0, (next === -1 ? line.length : next) - 1)]!;
    return right.x === left.x
      ? right.y
      : left.y + ((right.y - left.y) * (x - left.x)) / (right.x - left.x);
  };
  const places = (free > 0 ? [1, 0.75, 0.5, 0.25, 0] : [1]).flatMap((along) =>
    [true, false].map((above) => {
      const top = above ? target.y - height : target.y;
      const start = Math.max(0, target.x + free * along);
      const room = Array.from({ length: 13 }, (_, index) => {
        const value = valueAt(start + (width * index) / 12);
        return Math.max(top - value, value - (top + height));
      });
      return { along, above, room: top + height > 1.02 ? -1 : Math.min(...room) };
    }),
  );
  return places.reduce((best, place) => (place.room > best.room ? place : best));
}

/** Marks that would cover each other become one, such as "2–3". */
function joinedMarks(marks: ReadonlyArray<{ readonly number: number; readonly x: number }>) {
  const groups: (typeof marks)[] = [];
  for (const mark of marks.toSorted((left, right) => left.x - right.x)) {
    const group = groups[groups.length - 1];
    if (group && mark.x - group[group.length - 1]!.x < MARK)
      groups[groups.length - 1] = [...group, mark];
    else groups.push([mark]);
  }
  return groups.map((group) => {
    const first = group[0]!;
    const last = group[group.length - 1]!;
    return {
      x: (first.x + last.x) / 2,
      label: first === last ? `${first.number}` : `${first.number}–${last.number}`,
    };
  });
}

export function Mark({
  label,
  className,
}: {
  readonly label: string | number;
  readonly className?: string;
}) {
  return (
    <span
      className={cn(
        "grid h-4 min-w-4 place-items-center rounded-full border border-muted-foreground bg-background px-0.5 text-3xs whitespace-nowrap text-foreground tabular-nums",
        className,
      )}
    >
      {label}
    </span>
  );
}

/** What was measured in the last weeks, against the target. */
export function GoalChart({
  goal,
  measure,
  finished,
}: {
  readonly goal: Goal;
  readonly measure: NumberMeasure;
  readonly finished: ReadonlyArray<FinishedWork>;
}) {
  const [pointed, setPointed] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const { readings } = measure;
  const start = readings[0]!.hoursAgo;
  const targets = targetSteps(goal, measure, start);
  const { ticks, min, max } = scaleOf(
    [...targets.map((step) => step.value), ...readings.map((reading) => reading.value)],
    measure.target,
  );
  const left = (hoursAgo: number) => 1 - hoursAgo / start;
  const top = (value: number) => (max - value) / (max - min);
  const line = readings.map((entry) => ({ x: left(entry.hoursAgo), y: top(entry.value) }));
  const steps = targets.map((step) => ({ x: left(step.hoursAgo), y: top(step.value) }));
  const marks = finished.flatMap((work) =>
    work.number === null ? [] : [{ ...work, number: work.number, x: left(work.landed) }],
  );
  const reading = pointed === null ? undefined : readings[pointed];
  const shownAt = reading ?? readings[readings.length - 1]!;
  const targetName = `Target ${targetOf(measure)}`;
  const newest = steps[steps.length - 1]!;
  const place = labelPlace(line, newest, targetName);
  const path = curvePath(
    smoothCurve(line.map((point) => ({ x: point.x * WIDTH, y: point.y * HEIGHT }))),
  );
  const shortUnit = hasShortUnit(measure);
  const middle = start >= 28 * 24 ? Math.round(start / 2 / 168) * 168 : null;

  const open = reading !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a tapped value stays until a press anywhere else in the document
  useEffect(() => {
    const document = plot.current?.ownerDocument;
    if (!open || !document) return;
    const clear = (event: Event) => {
      if (!plot.current?.contains(event.target as Node)) setPointed(null);
    };
    document.addEventListener("pointerdown", clear);
    return () => document.removeEventListener("pointerdown", clear);
  }, [open]);

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const share = (event.clientX - box.left) / box.width;
    const away = (index: number) => Math.abs(line[index]!.x - share);
    setPointed(line.reduce((best, _, index) => (away(index) < away(best) ? index : best), 0));
  };

  return (
    <figure aria-label={`${goal.name}: the last weeks`} className="@container/chart">
      <div aria-hidden>
        {shortUnit ? null : <p className="mb-3 text-3xs text-muted-foreground">In{measure.unit}</p>}
        <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
          {/* Every label sits in the same cell, so the widest one sets the width of the axis. */}
          <div className="grid h-44">
            {ticks.map((tick) => (
              <span
                key={tick}
                className="relative col-start-1 row-start-1 h-fit -translate-y-1/2 justify-self-end text-3xs whitespace-nowrap text-muted-foreground tabular-nums"
                style={{ top: percent(top(tick)) }}
              >
                {tick.toLocaleString("en", { notation: "compact", maximumFractionDigits: 3 })}
                {shortUnit ? measure.unit : null}
              </span>
            ))}
          </div>
          <div
            ref={plot}
            className="relative h-44 min-w-0 touch-pan-y"
            onPointerMove={point}
            onPointerDown={point}
            onPointerLeave={(event) => {
              if (event.pointerType === "mouse") setPointed(null);
            }}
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
              <path
                d={`${path} L${line[line.length - 1]!.x * WIDTH},${HEIGHT} L0,${HEIGHT} Z`}
                fill="currentColor"
                fillOpacity={0.12}
                className="text-foreground"
              />
              {marks.map((mark) => (
                <line
                  key={mark.number}
                  x1={mark.x * WIDTH}
                  x2={mark.x * WIDTH}
                  y1={0}
                  y2={HEIGHT}
                  stroke="currentColor"
                  className="text-muted-foreground"
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              <path
                d={steps
                  .map(({ x, y }, index) =>
                    index === 0 ? `M${x * WIDTH},${y * HEIGHT}` : `H${x * WIDTH} V${y * HEIGHT}`,
                  )
                  .concat(`H${WIDTH}`)
                  .join(" ")}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.5}
                strokeDasharray="6 5"
                className="text-foreground"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={path}
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                className="text-foreground"
                vectorEffect="non-scaling-stroke"
              />
              {reading ? (
                <line
                  x1={left(reading.hoursAgo) * WIDTH}
                  x2={left(reading.hoursAgo) * WIDTH}
                  y1={0}
                  y2={HEIGHT}
                  stroke="currentColor"
                  className="text-foreground"
                  vectorEffect="non-scaling-stroke"
                />
              ) : null}
            </svg>
            <span
              className={cn(
                "pointer-events-none absolute rounded-sm bg-background/85 px-1 text-xs leading-4 whitespace-nowrap tabular-nums",
                place.above ? "-mt-0.5" : "mt-0.5",
              )}
              style={{
                top: percent(newest.y),
                left: percent(newest.x + (1 - newest.x) * place.along),
                translate: `${percent(-place.along)} ${place.above ? "-100%" : "0"}`,
              }}
            >
              {targetName}
            </span>
            {joinedMarks(marks).map((mark) => (
              <span
                key={mark.label}
                className="absolute top-full -translate-x-1/2"
                style={{ left: percent(mark.x) }}
              >
                <Mark label={mark.label} />
              </span>
            ))}
            <span
              className="absolute size-2 -translate-1/2 rounded-full bg-foreground ring-2 ring-background"
              style={{
                left: percent(left(shownAt.hoursAgo)),
                top: percent(top(shownAt.value)),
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
                <span className="text-muted-foreground">{ago(reading.hoursAgo)}</span>{" "}
                <span className="tabular-nums">{amount(measure, reading.value)}</span>
              </div>
            ) : null}
          </div>
          <div
            className={cn(
              "relative col-start-2 flex justify-between text-3xs whitespace-nowrap text-muted-foreground",
              marks.length > 0 ? "mt-5" : "mt-2",
            )}
          >
            <span>{ago(start)}</span>
            {middle === null ? null : (
              <span
                className="absolute -translate-x-1/2 @max-[16rem]/chart:hidden"
                style={{ left: percent(left(middle)) }}
              >
                {ago(middle)}
              </span>
            )}
            <span>Now</span>
          </div>
        </div>
      </div>
      <div className="sr-only">
        <table>
          <caption>
            {goal.name}: the last weeks, target {targetOf(measure)}
          </caption>
          <thead>
            <tr>
              <th scope="col">When</th>
              <th scope="col">Measured</th>
              <th scope="col">Target then</th>
              <th scope="col">Met</th>
              <th scope="col">Landed since the one before</th>
            </tr>
          </thead>
          <tbody>
            {readings.map((entry, index) => {
              const before = readings[index - 1]?.hoursAgo ?? start;
              const since = marks.filter(
                (work) => work.landed < before && work.landed >= entry.hoursAgo,
              );
              const target = targets.findLast((step) => step.hoursAgo >= entry.hoursAgo)?.value;
              const then = target === undefined ? null : { ...measure, target };
              return (
                <tr key={entry.hoursAgo}>
                  <th scope="row">{ago(entry.hoursAgo)}</th>
                  <td>{amount(measure, entry.value)}</td>
                  <td>{then ? targetOf(then) : "Not known"}</td>
                  <td>{then ? (meets(then, entry.value) ? "Yes" : "No") : "Not known"}</td>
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
