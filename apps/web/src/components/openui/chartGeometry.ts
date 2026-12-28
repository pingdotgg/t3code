export const CHART_MAX_POINTS = 200;
export const CHART_MAX_SERIES = 8;
const VALUE_LIMIT = 1e12;
const MAX_X_LABELS = 8;
const MAX_LABEL_LENGTH = 10;

export const CHART_WIDTH = 320;
export const CHART_HEIGHT = 160;
const PAD_LEFT = 40;
const PAD_RIGHT = 8;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;

interface ChartSeriesInput {
  readonly name: string;
  readonly values: ReadonlyArray<unknown>;
}

interface ChartBar {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly series: number;
}

interface ChartLine {
  readonly series: number;
  /** Runs of consecutive valid points as `x,y x,y`, so a missing value leaves a gap. */
  readonly runs: ReadonlyArray<string>;
  readonly dots: ReadonlyArray<{ readonly x: number; readonly y: number }>;
}

interface ChartModel {
  readonly kind: "bar" | "line";
  readonly count: number;
  readonly labels: ReadonlyArray<string>;
  readonly series: ReadonlyArray<{
    readonly name: string;
    /** One entry per point; null where the model sent something that is not a finite number. */
    readonly values: ReadonlyArray<number | null>;
  }>;
  readonly min: number;
  readonly max: number;
  readonly zeroY: number;
  readonly bars: ReadonlyArray<ChartBar>;
  readonly lines: ReadonlyArray<ChartLine>;
  readonly yTicks: ReadonlyArray<{ readonly y: number; readonly text: string }>;
  readonly xTicks: ReadonlyArray<{ readonly x: number; readonly text: string }>;
  readonly plot: { readonly left: number; readonly right: number; readonly bottom: number };
  readonly truncated: boolean;
}

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const formatChartNumber = (value: number): string => compact.format(value);

function cleanValue(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(-VALUE_LIMIT, Math.min(VALUE_LIMIT, value));
}

const shortLabel = (label: string): string =>
  label.length <= MAX_LABEL_LENGTH ? label : `${label.slice(0, MAX_LABEL_LENGTH - 1)}…`;

const round = (value: number): number => Math.round(value * 100) / 100;

/**
 * Lays a chart out in a fixed 320x160 box that the page scales. Empty, NaN, infinite and huge
 * input all produce a drawable (possibly empty) model; nothing here throws.
 */
export function buildChartModel(input: {
  readonly kind: "bar" | "line";
  readonly labels: ReadonlyArray<string>;
  readonly series: ReadonlyArray<ChartSeriesInput>;
}): ChartModel {
  const seriesInput = input.series.slice(0, CHART_MAX_SERIES);
  const longest = Math.max(input.labels.length, ...seriesInput.map((s) => s.values.length), 0);
  const count = Math.min(longest, CHART_MAX_POINTS);
  const truncated = longest > CHART_MAX_POINTS || input.series.length > CHART_MAX_SERIES;

  const labels = Array.from(
    { length: count },
    (_, index) => input.labels[index] ?? String(index + 1),
  );
  const series = seriesInput.map((entry) => ({
    name: entry.name,
    values: Array.from({ length: count }, (_, index) => cleanValue(entry.values[index])),
  }));

  const all = series.flatMap((entry) => entry.values.filter((value) => value !== null));
  const min = Math.min(0, ...all);
  const rawMax = Math.max(0, ...all);
  const max = rawMax === min ? min + 1 : rawMax;

  const left = PAD_LEFT;
  const right = CHART_WIDTH - PAD_RIGHT;
  const top = PAD_TOP;
  const bottom = CHART_HEIGHT - PAD_BOTTOM;
  const yOf = (value: number) => round(bottom - ((value - min) / (max - min)) * (bottom - top));
  const zeroY = yOf(0);
  const group = count === 0 ? 0 : (right - left) / count;

  const bars: ChartBar[] = [];
  const lines: ChartLine[] = [];
  if (input.kind === "bar") {
    const barWidth = series.length === 0 ? 0 : (group * 0.8) / series.length;
    series.forEach((entry, seriesIndex) => {
      entry.values.forEach((value, index) => {
        if (value === null) return;
        const y = yOf(value);
        bars.push({
          x: round(left + index * group + group * 0.1 + seriesIndex * barWidth),
          y: Math.min(y, zeroY),
          width: round(Math.max(barWidth - 0.5, 0.5)),
          height: round(Math.abs(y - zeroY)),
          series: seriesIndex,
        });
      });
    });
  } else {
    series.forEach((entry, seriesIndex) => {
      const runs: string[] = [];
      const dots: { x: number; y: number }[] = [];
      let run: string[] = [];
      for (const [index, value] of entry.values.entries()) {
        if (value === null) {
          if (run.length > 0) runs.push(run.join(" "));
          run = [];
          continue;
        }
        const x = round(left + (index + 0.5) * group);
        const y = yOf(value);
        run.push(`${x},${y}`);
        dots.push({ x, y });
      }
      if (run.length > 0) runs.push(run.join(" "));
      lines.push({ series: seriesIndex, runs, dots });
    });
  }

  const step = Math.max(1, Math.ceil(count / MAX_X_LABELS));
  const xTicks = labels.flatMap((label, index) =>
    index % step === 0 ? [{ x: round(left + (index + 0.5) * group), text: shortLabel(label) }] : [],
  );
  const yTicks = [...new Set([min, 0, max])].map((value) => ({
    y: yOf(value),
    text: formatChartNumber(value),
  }));

  return {
    kind: input.kind,
    count,
    labels,
    series,
    min,
    max,
    zeroY,
    bars,
    lines,
    yTicks,
    xTicks,
    plot: { left, right, bottom },
    truncated,
  };
}
