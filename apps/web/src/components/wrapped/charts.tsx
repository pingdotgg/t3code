import type { WrappedModel, WrappedSummary, WrappedTrend, WrappedUnit } from "@t3tools/contracts";
import { T } from "gt-react";
import { type ReactNode, type SVGProps, useState } from "react";

import { cn } from "../../lib/utils";
import { observeResize } from "../../lib/observeResize";
import type { WrappedFormat } from "./format";
import { FAMILY_COLORS, FAMILY_NAMES, FamilyIcon, NAMED_FAMILIES } from "./models";

const INK = "var(--wrapped-ink)";
const SOFT = "var(--wrapped-soft)";
const MUTED = "var(--wrapped-muted)";
const LINE = "var(--wrapped-line)";
const HIGHLIGHT = "var(--wrapped-highlight)";
const ON_COLOR = "#1c2024";

const MIN_CHART_WIDTH = 340;
const MIN_CHART_HEIGHT = 200;

interface Size {
  readonly width: number;
  readonly height: number;
}

/** Gives a chart the pixels it has, so labels keep their size on every screen. */
export function Chart({
  label,
  children,
}: {
  readonly label: string;
  readonly children: (size: Size) => ReactNode;
}) {
  const [size, setSize] = useState<Size | null>(null);
  const measure = (element: HTMLDivElement | null) => {
    if (!element) return;
    return observeResize(element, ([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      // Labels need this much room. A smaller chart is drawn larger and shrinks to fit.
      const scale = Math.max(1, MIN_CHART_WIDTH / width, MIN_CHART_HEIGHT / height);
      setSize({ width: width * scale, height: height * scale });
    });
  };
  return (
    <div ref={measure} className="relative min-h-0 flex-1">
      {size && size.width > 0 && size.height > 0 ? (
        <svg
          role="img"
          aria-label={label}
          viewBox={`0 0 ${size.width} ${size.height}`}
          className="absolute inset-0 size-full overflow-visible tabular-nums"
        >
          {children(size)}
        </svg>
      ) : null}
    </div>
  );
}

type Tone = "plain" | "strong" | "highlight" | "onColor";

const TEXT_SIZES = {
  small: "text-xs",
  label: "text-sm",
  number: "text-base",
  large: "text-xl",
  share: "font-wrapped text-2xl",
} as const;

function ChartText({
  tone = "plain",
  size,
  anchor = "middle",
  ...props
}: {
  readonly tone?: Tone | undefined;
  readonly size?: keyof typeof TEXT_SIZES;
  readonly anchor?: "start" | "middle" | "end";
} & Omit<SVGProps<SVGTextElement>, "className">) {
  return (
    <text
      textAnchor={anchor}
      fill={{ plain: SOFT, strong: INK, highlight: HIGHLIGHT, onColor: ON_COLOR }[tone]}
      className={cn(
        "transition-opacity delay-300 duration-500 starting:opacity-0 motion-reduce:transition-none",
        tone === "plain" || size === "share" ? "font-medium" : "font-semibold",
        TEXT_SIZES[size ?? (tone === "plain" ? "label" : "number")],
      )}
      {...props}
    />
  );
}

/** A bar that grows once, from its base or from the left. */
function Bar({
  from = "bottom",
  delay = 0,
  width,
  height,
  radius = 5,
  ...props
}: {
  readonly from?: "bottom" | "left" | "none";
  readonly delay?: number;
  readonly width: number;
  readonly height: number;
  readonly radius?: number;
} & Omit<SVGProps<SVGRectElement>, "width" | "height" | "from">) {
  return (
    <rect
      width={Math.max(0, width)}
      height={Math.max(0, height)}
      rx={Math.min(radius, Math.max(0, width) / 2, Math.max(0, height) / 2)}
      style={{ transitionDelay: `${Math.round(delay)}ms` }}
      className={cn(
        "transition-[scale] duration-700 ease-out [transform-box:fill-box] motion-reduce:transition-none",
        from === "bottom" && "origin-bottom starting:scale-y-0",
        from === "left" && "origin-left starting:scale-x-0",
      )}
      {...props}
    />
  );
}

/** A model's name with its logo in front, or behind it when the label ends at `x`. */
function ModelLabel({
  model,
  text,
  x,
  y,
  tone,
  anchor = "start",
}: {
  readonly model: WrappedModel;
  readonly text?: string;
  readonly x: number;
  readonly y: number;
  readonly tone?: Tone | undefined;
  readonly anchor?: "start" | "end";
}) {
  const icon = model.family === "other" ? 0 : 24;
  return (
    <>
      <FamilyIcon
        family={model.family}
        x={anchor === "end" ? x - 17 : x}
        y={y - 14}
        width={17}
        height={17}
      />
      <ChartText x={anchor === "end" ? x - icon : x + icon} y={y} anchor={anchor} tone={tone}>
        {text ?? model.name}
      </ChartText>
    </>
  );
}

/** Places bars in columns and names as many as fit, the highlighted ones first. */
function placeColumns(
  size: Size,
  labels: ReadonlyArray<string>,
  highlighted: ReadonlyArray<number>,
) {
  const step = Math.min(size.width / labels.length, 130);
  const start = (size.width - step * labels.length) / 2;
  const gap = step > 60 ? 10 : step > 34 ? 6 : 3;
  const needed = Math.max(...labels.map((label) => label.length)) * 8.4 + 8;
  const named: number[] = [];
  for (const index of [...highlighted, ...labels.keys()]) {
    if (named.every((other) => other !== index && Math.abs(other - index) * step >= needed)) {
      named.push(index);
    }
  }
  return {
    step,
    width: step - gap,
    base: size.height - 30,
    x: (index: number) => start + index * step + gap / 2,
    names: named.map((index) => (
      <ChartText
        key={index}
        x={start + (index + 0.5) * step}
        y={size.height - 6}
        tone={highlighted.includes(index) ? "strong" : "plain"}
      >
        {labels[index]}
      </ChartText>
    )),
  };
}

const periodLabels = (
  bars: ReadonlyArray<{ readonly start: string }>,
  unit: WrappedUnit,
  format: WrappedFormat,
  width: number,
) =>
  bars.map(({ start }) =>
    format.period(start, unit, unit === "month" && width / bars.length > 92 ? "long" : "short"),
  );

function EmptyBar({ x, base, width }: { x: number; base: number; width: number }) {
  return <rect x={x} y={base - 3} width={width} height={3} rx={1.5} fill={LINE} />;
}

export function FamiliesChart({
  families,
  unit,
  format,
  size,
}: {
  readonly families: NonNullable<WrappedSummary["families"]>;
  readonly unit: WrappedUnit;
  readonly format: WrappedFormat;
  readonly size: Size;
}) {
  const columns = placeColumns(size, periodLabels(families, unit, format, size.width), []);
  return (
    <>
      {families.map(({ start, shares }, index) => {
        const x = columns.x(index);
        if (!shares)
          return <EmptyBar key={start} x={x} base={columns.base} width={columns.width} />;
        const lead = NAMED_FAMILIES.reduce((top, family) =>
          shares[family] > shares[top] ? family : top,
        );
        let top = columns.base;
        return NAMED_FAMILIES.map((family) => {
          const height = shares[family] * columns.base;
          if (height < 2.5) return null;
          top -= height;
          const center = { x: x + columns.width / 2, y: top + height / 2 };
          const share = format.percent(shares[family]);
          return (
            <g key={`${start}-${family}`}>
              <Bar
                x={x}
                y={top + 1}
                width={columns.width}
                height={height - 2}
                fill={FAMILY_COLORS[family]}
                delay={(index * 400) / families.length}
              />
              {family !== lead || columns.width <= 30 ? null : columns.width > 72 ? (
                <>
                  <ChartText
                    x={center.x}
                    y={center.y - 5}
                    tone="onColor"
                    size="label"
                    opacity={0.72}
                  >
                    {FAMILY_NAMES[family]}
                  </ChartText>
                  <ChartText x={center.x} y={center.y + 21} tone="onColor" size="share">
                    {share}
                  </ChartText>
                </>
              ) : (
                <ChartText x={center.x} y={center.y + 5} tone="onColor" size="small">
                  {share}
                </ChartText>
              )}
            </g>
          );
        });
      })}
      {columns.names}
    </>
  );
}

export function TrendChart({
  trend,
  highlighted,
  unit,
  format,
  show,
  size,
}: {
  readonly trend: WrappedTrend;
  readonly highlighted: ReadonlyArray<number>;
  readonly unit: WrappedUnit;
  readonly format: WrappedFormat;
  readonly show: (value: number) => string;
  readonly size: Size;
}) {
  const columns = placeColumns(
    size,
    periodLabels(trend.bars, unit, format, size.width),
    highlighted,
  );
  const most = Math.max(...trend.bars.map((bar) => bar.value ?? 0), 0.001);
  const longest = Math.max(
    ...trend.bars.map(({ value }) => (value === null ? 0 : show(value).length)),
  );
  const numberSize = columns.step > longest * 9 + 8 ? "number" : "small";
  return (
    <>
      {trend.bars.map(({ start, value }, index) => {
        const x = columns.x(index);
        if (value === null) {
          return <EmptyBar key={start} x={x} base={columns.base} width={columns.width} />;
        }
        const named = highlighted.includes(index);
        const height = Math.max(3, (value / most) * (columns.base - 34));
        const text = show(value);
        return (
          <g key={start}>
            <Bar
              x={x}
              y={columns.base - height}
              width={columns.width}
              height={height}
              fill={named ? HIGHLIGHT : MUTED}
              delay={(index * 400) / trend.bars.length}
            />
            {named || columns.step > text.length * 7 + 4 ? (
              <ChartText
                x={x + columns.width / 2}
                y={columns.base - height - 10}
                tone={named ? "highlight" : "strong"}
                size={numberSize}
              >
                {text}
              </ChartText>
            ) : null}
          </g>
        );
      })}
      {columns.names}
    </>
  );
}

const DAY_MS = 86_400_000;

/** One lane per model, with a mark on each day it was the main one. */
export function MainModelChart({
  mainModel: { days, ranking },
  format,
  daysLabel,
  size: { width, height },
}: {
  readonly mainModel: NonNullable<WrappedSummary["mainModel"]>;
  readonly format: WrappedFormat;
  readonly daysLabel: (days: number) => string;
  readonly size: Size;
}) {
  const lanes = ranking.slice(0, Math.min(7, Math.floor((height - 30) / 34)));
  const lane = Math.min(74, (height - 30) / lanes.length);
  const mark = Math.max(12, Math.min(26, lane - 34));
  const dayIndex = (day: string) => Math.round(Date.parse(day) / DAY_MS);
  const first = dayIndex(days[0]!.day);
  const span = dayIndex(days.at(-1)!.day) - first + 1;
  const x = (index: number) => (index / span) * width;
  const ticks = width > 500 ? 4 : 3;
  const dates = Array.from({ length: ticks + 1 }, (_, index) =>
    Math.round((index * (span - 1)) / ticks),
  );
  return (
    <>
      {lanes.map(({ model, days: count }, index) => {
        const top = (index + 1) * lane - mark - 4;
        return (
          <g key={model.name}>
            <ModelLabel model={model} x={0} y={top - 9} tone={index === 0 ? "strong" : "plain"} />
            <ChartText
              x={width}
              y={top - 9}
              anchor="end"
              tone={index === 0 ? "highlight" : "plain"}
            >
              {daysLabel(count)}
            </ChartText>
            <rect y={top} width={width} height={mark} rx={4} fill={LINE} opacity={0.4} />
            {days.map(({ day, model: name }) =>
              name === model.name ? (
                <rect
                  key={day}
                  x={x(dayIndex(day) - first)}
                  y={top}
                  width={width / span + 0.6}
                  height={mark}
                  fill={FAMILY_COLORS[model.family]}
                  className="transition-opacity duration-500 starting:opacity-0 motion-reduce:transition-none"
                  style={{ transitionDelay: `${((dayIndex(day) - first) / span) * 600}ms` }}
                />
              ) : null,
            )}
          </g>
        );
      })}
      {[...new Set(dates)].map((offset, index, { length }) => (
        <ChartText
          key={offset}
          x={index === length - 1 && length > 1 ? width : x(offset)}
          y={lanes.length * lane + 24}
          anchor={index === 0 ? "start" : index === length - 1 ? "end" : "middle"}
        >
          {format.period(
            new Date((first + offset) * DAY_MS).toISOString().slice(0, 10),
            "day",
            "short",
          )}
        </ChartText>
      ))}
    </>
  );
}

/** Left hands work to right. A line is as wide as its share of the tasks. */
export function HandoffsChart({
  handoffs,
  format,
  tasksLabel,
  size: { width, height },
}: {
  readonly handoffs: NonNullable<WrappedSummary["handoffs"]>;
  readonly format: WrappedFormat;
  readonly tasksLabel: (tasks: number) => string;
  readonly size: Size;
}) {
  const wide = width > 500;
  const labelWidth = wide ? 168 : 124;
  const top = 34;
  const total = handoffs.reduce((sum, pair) => sum + pair.tasks, 0);
  const side = (end: "from" | "to") => {
    const totals = new Map<string, { readonly model: WrappedModel; readonly tasks: number }>();
    for (const pair of handoffs) {
      const model = pair[end];
      const tasks = (totals.get(model.name)?.tasks ?? 0) + pair.tasks;
      totals.set(model.name, { model, tasks });
    }
    return Array.from(totals.values()).sort((a, b) => b.tasks - a.tasks);
  };
  const sides = [side("from"), side("to")] as const;
  const room = height - top - 10;
  const gap = Math.min(22, room / 2 / Math.max(...sides.map((nodes) => nodes.length)));
  const scale = Math.min(...sides.map((nodes) => (room - gap * (nodes.length - 1)) / total));
  const place = (nodes: (typeof sides)[number]) => {
    let y = top + (room - total * scale - gap * (nodes.length - 1)) / 2;
    return new Map(
      nodes.map(({ model, tasks }) => {
        const node = { model, tasks, y, height: tasks * scale };
        y += node.height + gap;
        return [model.name, node] as const;
      }),
    );
  };
  const from = place(sides[0]);
  const to = place(sides[1]);
  const left = labelWidth + 8;
  const right = width - labelWidth - 8;
  const middle = (left + right) / 2;
  const [most] = handoffs;
  const used = new Map<string, number>();
  const attach = (key: string, node: { readonly y: number }, lineHeight: number) => {
    const offset = used.get(key) ?? 0;
    used.set(key, offset + lineHeight);
    return node.y + offset + lineHeight / 2;
  };
  // Lines leave and arrive in the order of the models across from them, so they cross less.
  const leaving = new Map(
    handoffs
      .toSorted((a, b) => to.get(a.to.name)!.y - to.get(b.to.name)!.y)
      .map((pair) => [
        pair,
        attach(`from ${pair.from.name}`, from.get(pair.from.name)!, pair.tasks * scale),
      ]),
  );
  const lines = handoffs
    .toSorted((a, b) => leaving.get(a)! - leaving.get(b)!)
    .map((pair) => ({
      pair,
      height: pair.tasks * scale,
      start: leaving.get(pair)!,
      end: attach(`to ${pair.to.name}`, to.get(pair.to.name)!, pair.tasks * scale),
    }))
    .sort((a, b) => Number(a.pair === most) - Number(b.pair === most));
  const nodes = (placed: typeof from, end: "start" | "end") => {
    const atLeft = end === "end";
    return Array.from(placed.values(), ({ model, tasks, y, height: nodeHeight }) => {
      const x = atLeft ? labelWidth - 2 : width - labelWidth + 8;
      const center = y + nodeHeight / 2;
      const named = model.name === (atLeft ? most?.from.name : most?.to.name);
      const icon = model.family === "other" ? 0 : 24;
      return (
        <g key={model.name}>
          <rect
            x={atLeft ? left : right}
            y={y}
            width={7}
            height={Math.max(3, nodeHeight)}
            rx={3}
            fill={FAMILY_COLORS[model.family]}
          />
          <ModelLabel
            model={model}
            text={wide ? model.name : model.name.replace("Gemini", "Gem.")}
            x={x}
            y={center + (nodeHeight > 30 ? 0 : 5)}
            anchor={end}
            tone={named ? "strong" : "plain"}
          />
          {nodeHeight > 30 ? (
            <ChartText x={atLeft ? x - icon : x + icon} y={center + 20} anchor={end}>
              {tasksLabel(tasks)}
            </ChartText>
          ) : null}
        </g>
      );
    });
  };
  const best = lines.at(-1)!;
  return (
    <>
      <ChartText x={0} y={14} anchor="start" tone="strong">
        <T context="chart column: models that give tasks to other models">Hands off</T>
      </ChartText>
      <ChartText x={width} y={14} anchor="end" tone="strong">
        <T context="chart column: models that receive tasks">Does the work</T>
      </ChartText>
      <g fill="none">
        {lines.map(({ pair, height: lineHeight, start, end }) => (
          <path
            key={`${pair.from.name}-${pair.to.name}`}
            d={`M${left + 7} ${start}C${middle} ${start} ${middle} ${end} ${right} ${end}`}
            stroke={FAMILY_COLORS[pair.from.family]}
            strokeWidth={Math.max(1.5, lineHeight)}
            className={cn(
              "transition-opacity delay-150 duration-700 starting:opacity-0 motion-reduce:transition-none",
              pair === most ? "opacity-95" : "opacity-35",
            )}
          />
        ))}
      </g>
      {best.height > 24 ? (
        <ChartText x={middle} y={(best.start + best.end) / 2 + 6} tone="onColor">
          {format.count(best.pair.tasks)}
        </ChartText>
      ) : null}
      {nodes(from, "end")}
      {nodes(to, "start")}
    </>
  );
}

/** Every model against its own launch day. */
export function LaunchesChart({
  launches,
  daysLabel,
  size: { width, height },
}: {
  readonly launches: NonNullable<WrappedSummary["launches"]>;
  readonly daysLabel: (daysAfter: number) => string;
  readonly size: Size;
}) {
  const wide = width > 500;
  const head = 34;
  const shown = launches.slice(-Math.floor((height - head) / 18));
  const row = Math.min(44, (height - head) / shown.length);
  const left = wide ? 182 : 156;
  const right = wide ? 146 : 118;
  const days = shown.map((launch) => launch.daysAfter);
  const earliest = Math.min(-1, ...days);
  const latest = Math.max(1, ...days);
  const x = (day: number) =>
    left + ((day - earliest) / (latest - earliest)) * (width - left - right);
  return (
    <>
      <ChartText x={x(0)} y={16} tone="strong">
        <T context="the day an AI model was released">Launch day</T>
      </ChartText>
      <path d={`M${x(0)} ${head - 8}V${head + shown.length * row}`} stroke={LINE} strokeWidth={2} />
      {shown.map(({ model, daysAfter }, index) => {
        const y = head + (index + 0.5) * row;
        const onTime = daysAfter <= 0;
        return (
          <g key={model.name}>
            <ModelLabel model={model} x={0} y={y + 5} tone={onTime ? "strong" : "plain"} />
            {daysAfter === 0 ? null : (
              <path
                d={`M${x(0)} ${y}H${x(daysAfter)}`}
                stroke={FAMILY_COLORS[model.family]}
                strokeWidth={3}
                opacity={onTime ? 1 : 0.6}
              />
            )}
            <circle
              cx={x(daysAfter)}
              cy={y}
              r={row > 34 ? 8 : 6.5}
              fill={FAMILY_COLORS[model.family]}
              className="transition-opacity duration-500 starting:opacity-0 motion-reduce:transition-none"
              style={{ transitionDelay: `${index * 50}ms` }}
            />
            <ChartText x={width} y={y + 5} anchor="end" tone={onTime ? "highlight" : "plain"}>
              {daysLabel(daysAfter)}
            </ChartText>
          </g>
        );
      })}
    </>
  );
}

export function ModelTurnsChart({
  models,
  highlighted,
  format,
  size: { width, height },
}: {
  readonly models: NonNullable<WrappedSummary["modelTurns"]>["models"];
  readonly highlighted: ReadonlyArray<number>;
  readonly format: WrappedFormat;
  readonly size: Size;
}) {
  const row = Math.min(76, height / models.length);
  const bar = Math.max(4, Math.min(30, row - 32));
  const longest = models[0]!.minutes;
  const top = Math.max(0, (height - models.length * row) / 2 - 20);
  return models.map(({ model, minutes }, index) => {
    const named = highlighted.includes(index);
    const y = top + index * row;
    const length = Math.max(5, (minutes / longest) * (width - 86));
    return (
      <g key={model.name}>
        <ModelLabel model={model} x={0} y={y + 18} tone={named ? "strong" : "plain"} />
        <Bar
          from="left"
          y={y + 27}
          width={length}
          height={bar}
          fill={FAMILY_COLORS[model.family]}
          delay={index * 60}
        />
        <ChartText
          x={length + 12}
          y={y + 27 + bar / 2 + 6}
          anchor="start"
          tone={named ? "highlight" : "plain"}
        >
          {format.duration(minutes, "short")}
        </ChartText>
      </g>
    );
  });
}

export function HoursChart({
  hours: { prompts, busiest, quiet },
  format,
  busiestLabel,
  quietLabel,
  size: { width, height },
}: {
  readonly hours: NonNullable<WrappedSummary["hours"]>;
  readonly format: WrappedFormat;
  readonly busiestLabel: string;
  readonly quietLabel: string;
  readonly size: Size;
}) {
  const step = width / 24;
  const gap = width > 500 ? 5 : 2;
  const base = height - 30;
  const top = 58;
  const most = Math.max(...prompts, 1);
  const end = quiet.from + quiet.length;
  const spans = (
    end > 24
      ? [
          [quiet.from, 24],
          [0, end - 24],
        ]
      : [[quiet.from, end]]
  ) as ReadonlyArray<readonly [number, number]>;
  const widest = spans.toSorted((a, b) => b[1] - b[0] - (a[1] - a[0]))[0]!;
  const inside = (x: number, margin: number) => Math.min(width - margin, Math.max(margin, x));
  const center = (hour: number) => inside((hour + 0.5) * step, 30);
  return (
    <>
      {spans.map(([from, to]) => (
        <rect
          key={from}
          x={from * step + 1}
          y={top - 26}
          width={(to - from) * step - 2}
          height={base - top + 26}
          rx={8}
          fill={LINE}
          opacity={0.5}
        />
      ))}
      {prompts.map((count, hour) => {
        const barHeight = Math.max(3, (count / most) * (base - top));
        const isQuiet = (hour - quiet.from + 24) % 24 < quiet.length;
        return (
          <Bar
            // oxlint-disable-next-line react/no-array-index-key -- the index is the hour
            key={hour}
            x={hour * step + gap / 2}
            y={base - barHeight}
            width={step - gap}
            height={barHeight}
            fill={hour === busiest ? HIGHLIGHT : isQuiet ? INK : MUTED}
            delay={hour * 18}
          />
        );
      })}
      <ChartText x={inside(((widest[0] + widest[1]) / 2) * step, 70)} y={top - 38} tone="strong">
        {quietLabel}
      </ChartText>
      <ChartText x={inside((busiest + 0.5) * step, 46)} y={top - 11} tone="highlight">
        {busiestLabel}
      </ChartText>
      {[0, 6, 12, 18].map((hour) =>
        Math.abs(hour - busiest) < 3 ? null : (
          <ChartText key={hour} x={center(hour)} y={height - 6}>
            {format.clock(hour)}
          </ChartText>
        ),
      )}
      <ChartText x={center(busiest)} y={height - 6} tone="highlight">
        {format.clock(busiest)}
      </ChartText>
    </>
  );
}

/** One bar for everyone, with the part up to and including the viewer marked. */
export function StartedChart({
  share,
  you,
  others,
  size: { width, height },
}: {
  readonly share: number;
  readonly you: string;
  readonly others: string;
  readonly size: Size;
}) {
  const bar = Math.min(96, height * 0.2);
  const y = height / 2 - bar / 2;
  const marked = Math.max(6, width * share);
  return (
    <>
      <Bar from="left" y={y} width={width} height={bar} radius={10} fill={MUTED} />
      <Bar from="none" y={y} width={marked} height={bar} radius={10} fill={HIGHLIGHT} />
      <path d={`M${marked / 2} ${y - 8}V${y - 30}`} stroke={HIGHLIGHT} strokeWidth={2} />
      <ChartText x={0} y={y - 42} anchor="start" tone="highlight">
        {you}
      </ChartText>
      <ChartText x={width} y={y + bar + 32} anchor="end" tone="strong">
        {others}
      </ChartText>
    </>
  );
}

export function CompareChart({
  value,
  typical,
  show,
  size: { width, height },
}: {
  readonly value: number;
  readonly typical: number;
  readonly show: (value: number) => string;
  readonly size: Size;
}) {
  const bar = Math.min(96, height * 0.2);
  const top = Math.max(34, height / 2 - bar - 34);
  const most = Math.max(value, typical);
  const rows = [
    { key: "you", amount: value, fill: HIGHLIGHT, label: <T>You</T>, y: top },
    {
      key: "typical",
      amount: typical,
      fill: SOFT,
      label: <T>Typical person</T>,
      y: top + bar + 74,
    },
  ];
  return rows.map(({ key, amount, fill, label, y }) => {
    const length = Math.max(5, (amount / most) * width);
    const inside = length > width / 2;
    return (
      <g key={key}>
        <ChartText x={0} y={y - 14} anchor="start" tone="strong">
          {label}
        </ChartText>
        <rect y={y} width={width} height={bar} rx={10} fill={LINE} opacity={0.45} />
        <Bar from="left" y={y} width={length} height={bar} radius={10} fill={fill} />
        <ChartText
          x={inside ? length - 18 : length + 14}
          y={y + bar / 2 + 8}
          anchor={inside ? "end" : "start"}
          tone={inside ? "onColor" : "strong"}
          size="large"
        >
          {show(amount)}
        </ChartText>
      </g>
    );
  });
}
