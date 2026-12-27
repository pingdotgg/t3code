// Adapted from Better T3 by Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { DITHER_CELL } from "~/lib/ditherCells";

export function niceScale(
  peak: number,
  count: number,
  minStep: number,
): { max: number; ticks: readonly number[] } {
  if (peak <= 0) return { max: 0, ticks: [0] };

  // One step more than asked for beats a coarser step: a peak of 205 ends at 250, not at 300.
  const rawStep = Math.max(peak / (count + 1), minStep);
  const magnitude = 10 ** Math.floor(Math.log10(rawStep));
  const step =
    [1, 2, 2.5, 5, 10]
      .map((nice) => nice * magnitude)
      .find(
        (nice) =>
          nice >= rawStep * (1 - 1e-9) &&
          // Finer than the labels can show, 2.5 would repeat or skip one.
          Math.abs(nice / minStep - Math.round(nice / minStep)) < 1e-6,
      ) ?? 10 * magnitude;

  const max = Math.ceil(peak / step) * step;
  const ticks: number[] = [];
  for (let value = 0; value <= max + step * 1e-6; value += step) ticks.push(value);
  return { max, ticks };
}

/** The plot columns a period fills. Its first ones stay empty, so periods stand apart. */
function periodCells(index: number, columns: number, count: number) {
  const width = columns / count;
  const gap = index === 0 || width < 3 ? 0 : width < 10 ? 1 : 2;
  return {
    start: Math.round((index / count) * columns) + gap,
    end: Math.round(((index + 1) / count) * columns),
  };
}

export function periodAt(x: number, columns: number, count: number): number | null {
  const index = Math.min(count - 1, Math.floor(x * count));
  return Math.floor(x * columns) < periodCells(index, columns, count).start ? null : index;
}

/** Softens every period but the hovered one, cut on the same cells as the bars. */
export function focusMask(index: number, count: number, width: number) {
  const { start, end } = periodCells(index, Math.ceil(width / DITHER_CELL), count);
  const [from, to] = [`${start * DITHER_CELL}px`, `${end * DITHER_CELL}px`];
  const soft = "rgb(0 0 0 / 0.6)";
  return `linear-gradient(to right, ${soft} ${from}, black ${from}, black ${to}, ${soft} ${to})`;
}

/** Evenly spaced periods counted back from the latest one, so today always has its label. */
export function axisPeriods(periods: readonly string[]) {
  const last = periods.length - 1;
  const step = periods.length <= 7 ? 1 : Math.ceil(periods.length / 6);
  return periods.flatMap((period, index) => {
    const back = (last - index) / step;
    return Number.isInteger(back)
      ? [{ period, back, at: (index + 0.5) / periods.length, isLast: last > 6 && index === last }]
      : [];
  });
}
