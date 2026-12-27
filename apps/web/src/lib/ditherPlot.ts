import { subscribeRenderedAppearance } from "../hooks/useTheme";
import { subscribeThemeCss } from "../themeCss";

import { cellAlpha, DITHER_CELL } from "./ditherCells";
import { observeResize } from "./observeResize";

/** One filled shape. Positions and levels are fractions of the plot, measured from its bottom left. */
export interface DitherSeries {
  readonly key: string;
  /** Any CSS color, theme tokens included. */
  readonly color: string;
  /**
   * Where the fill ends and starts at a position; equal levels leave the column empty. `columns` is
   * how many the plot has, for shapes that must land on whole cells.
   */
  readonly top: (x: number, columns: number) => number;
  readonly base?: (x: number, columns: number) => number;
  /** 0 to 1. Dims a series without redrawing its shape. */
  readonly strength?: number;
  /** Dashes the line along the top, and draws it at full strength. */
  readonly dashed?: boolean;
}

export interface DitherPlotOptions {
  readonly dither?: boolean;
  readonly backdrop?: string;
}

const CELL = DITHER_CELL;
/** The least height a fill fades over, as a share of the plot. */
const SHORTEST_REACH = 0.3;
/** In cells. */
const DASH = 3;
const DASH_GAP = 2;
const JUMP = 4;
/** How strong dithered cells are under the line along their top. */
const UNDER_LINE = 0.68;
/** A smooth fill's opacity at its top and its base, light enough for the line along the top to show. */
const SMOOTH = { top: 0.68, base: 0.43 } as const;
/** In CSS pixels. */
const LINE = 1.75;
/** How far to each side a smooth fade evens out its edge. In cells. */
const EVEN = 64;

interface Shape {
  readonly color: string;
  readonly strength: number;
  readonly dashed: boolean;
  readonly top: Float32Array;
  readonly base: Float32Array;
}

const DURATION = 520;
/** A change of strength alone answers a pointer, so it is quicker. */
const DIM_DURATION = 160;
const easeOut = (progress: number) => 1 - (1 - progress) ** 3;

/**
 * The edge a smooth fade hangs from. Every bump of the real one would crease the fade below it all
 * the way down. Jumps and straight slopes stay as they are.
 */
function evenOut(edge: readonly number[]) {
  const evened: number[] = [];
  for (let start = 0; start < edge.length;) {
    let end = start + 1;
    while (end < edge.length && Math.abs(edge[end]! - edge[end - 1]!) <= JUMP * CELL) end++;
    for (let index = start; index < end; index++) {
      const reach = Math.min(EVEN, index - start, end - 1 - index);
      let sum = 0;
      for (let step = -reach; step <= reach; step++)
        sum += edge[index + step]! * (reach + 1 - Math.abs(step));
      evened.push(sum / (reach + 1) ** 2);
    }
    start = end;
  }
  return evened;
}

/**
 * Fills shapes and moves between them: with dithered cells, one canvas pixel each, or with a
 * gentle fade at the display's own resolution.
 */
export function createDitherPlot(
  canvas: HTMLCanvasElement,
  { dither = true, backdrop }: DitherPlotOptions = {},
) {
  const view = canvas.ownerDocument.defaultView;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const reducedMotion = view?.matchMedia("(prefers-reduced-motion: reduce)");
  const fadeCanvas = canvas.ownerDocument.createElement("canvas");
  const fadeContext = dither ? null : fadeCanvas.getContext("2d", { willReadFrequently: true });
  const colors = new Map<string, readonly [number, number, number]>();
  let series: readonly DitherSeries[] = [];
  let version: string | null = null;
  let columns = 0;
  let rows = 0;
  let from = new Map<string, Shape>();
  let to = new Map<string, Shape>();
  let current = new Map<string, Shape>();
  let frame = 0;
  let last: number | null = null;
  let elapsed = 0;
  let duration = DURATION;

  // The canvas itself resolves tokens and color-mix(); one painted pixel turns any color into RGB.
  const resolveColor = (color: string) => {
    const known = colors.get(color);
    if (known) return known;
    if (!context || !view) return [0, 0, 0] as const;
    canvas.style.color = color;
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalAlpha = 1;
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = view.getComputedStyle(canvas).color;
    context.fillRect(0, 0, 1, 1);
    const [red = 0, green = 0, blue = 0] = context.getImageData(0, 0, 1, 1).data;
    context.clearRect(0, 0, 1, 1);
    const resolved = [red, green, blue] as const;
    colors.set(color, resolved);
    return resolved;
  };

  const drawCells = (shapes: readonly Shape[]) => {
    if (!context) return;
    const background = backdrop ? resolveColor(backdrop) : null;
    const palette = shapes.map((shape) => resolveColor(shape.color));
    const image = context.createImageData(columns, rows);
    const { data } = image;
    shapes.forEach((shape, index) => {
      const [red, green, blue] = palette[index]!;
      const paint = (column: number, row: number, alpha: number) => {
        const pixel = ((rows - 1 - row) * columns + column) * 4;
        data[pixel] = background ? red * alpha + background[0] * (1 - alpha) : red;
        data[pixel + 1] = background ? green * alpha + background[1] * (1 - alpha) : green;
        data[pixel + 2] = background ? blue * alpha + background[2] * (1 - alpha) : blue;
        data[pixel + 3] = background ? 255 : alpha * 255;
      };
      let edge: number | null = null;
      let walked = 0;
      const line = (column: number, row: number) => {
        if (!shape.dashed) paint(column, row, shape.strength);
        else if (walked++ % (DASH + DASH_GAP) < DASH) paint(column, row, 1);
      };
      let floor = 0;
      for (let column = 0; column < columns; column++) {
        const from = shape.base[column] ?? 0;
        const to = shape.top[column] ?? 0;
        if (to <= from) {
          edge = null;
          continue;
        }
        const base = Math.round(from * rows);
        // A small amount still gets a cell.
        const top = Math.min(rows, Math.max(Math.round(to * rows), base + 1));
        // A short fill is the end of a tall one, so small amounts stay solid.
        const reach = Math.max(top - base, rows * SHORTEST_REACH);
        for (let row = base; row < top; row++) {
          paint(
            column,
            row,
            cellAlpha(top - 1 - row, reach, column, row) * shape.strength * UNDER_LINE,
          );
        }
        // A drop is drawn on the taller column, so the line never leaves the fill.
        if (edge !== null) {
          for (let row = edge - 1; row >= Math.max(top, floor); row--) line(column - 1, row);
          for (let row = Math.max(edge, base); row < top - 1; row++) line(column, row);
        }
        line(column, top - 1);
        edge = top - 1;
        floor = base;
      }
    });
    context.putImageData(image, 0, 0);
  };

  const drawSmooth = (shapes: readonly Shape[]) => {
    if (!context || !fadeContext) return;
    const width = columns * CELL;
    const height = rows * CELL;
    // Read each time: moving to another display changes the ratio without a resize.
    const ratio = view?.devicePixelRatio ?? 1;
    if (
      canvas.width !== Math.floor(width * ratio) ||
      canvas.height !== Math.floor(height * ratio)
    ) {
      canvas.width = width * ratio;
      canvas.height = height * ratio;
    }
    if (fadeCanvas.width !== columns || fadeCanvas.height !== rows) {
      fadeCanvas.width = columns;
      fadeCanvas.height = rows;
    }
    const background = backdrop ? resolveColor(backdrop) : null;
    const palette = shapes.map((shape) => resolveColor(shape.color));
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const baseY = (shape: Shape, column: number) => height * (1 - (shape.base[column] ?? 0));
    const topY = (shape: Shape, column: number) =>
      Math.min(height * (1 - (shape.top[column] ?? 0)), baseY(shape, column) - 1);
    const traceTop = (shape: Shape, start: number, end: number, highest = 0) => {
      let previous: number | null = null;
      for (let column = start; column <= end; column++) {
        const y = Math.max(topY(shape, column), highest);
        // A jump rises straight up between two columns instead of leaning across them.
        if (shape.dashed && previous !== null && Math.abs(y - previous) > JUMP * CELL) {
          context.lineTo(column * CELL, previous);
          context.lineTo(column * CELL, y);
        }
        context.lineTo((column + 0.5) * CELL, y);
        previous = y;
      }
    };
    shapes.forEach((shape, index) => {
      const [red, green, blue] = palette[index]!;
      const runs: { readonly start: number; readonly end: number }[] = [];
      const filled = (column: number) =>
        column < columns && (shape.top[column] ?? 0) > (shape.base[column] ?? 0);
      context.beginPath();
      for (let start = 0; start < columns; start++) {
        if (!filled(start)) continue;
        let end = start;
        while (filled(end + 1)) end++;
        context.moveTo(start * CELL, baseY(shape, start));
        context.lineTo(start * CELL, topY(shape, start));
        traceTop(shape, start, end);
        context.lineTo((end + 1) * CELL, topY(shape, end));
        context.lineTo((end + 1) * CELL, baseY(shape, end));
        for (let column = end; column >= start; column--)
          context.lineTo((column + 0.5) * CELL, baseY(shape, column));
        context.closePath();
        runs.push({ start, end });
        start = end;
      }
      if (runs.length === 0) return;

      // The fade is soft, so a pixel a cell is enough. It runs past the edge, which the clip cuts.
      const image = fadeContext.createImageData(columns, rows);
      const { data } = image;
      for (const { start, end } of runs) {
        const run = Array.from({ length: end - start + 1 }, (_, offset) => start + offset);
        const tops = evenOut(run.map((column) => topY(shape, column)));
        const bases = evenOut(run.map((column) => baseY(shape, column)));
        run.forEach((column, offset) => {
          const top = tops[offset]!;
          const reach = Math.max(bases[offset]! - top, height * SHORTEST_REACH);
          for (let row = 0; row < rows; row++) {
            const near = Math.min(1, Math.max(0, 1 - ((row + 0.5) * CELL - top) / reach));
            const pixel = (row * columns + column) * 4;
            data[pixel] = red;
            data[pixel + 1] = green;
            data[pixel + 2] = blue;
            data[pixel + 3] = 255 * (SMOOTH.base + (SMOOTH.top - SMOOTH.base) * near);
          }
        });
      }
      fadeContext.putImageData(image, 0, 0);
      context.save();
      context.clip();
      if (background) {
        context.fillStyle = `rgb(${background.join(" ")})`;
        context.fillRect(0, 0, width, height);
      }
      context.globalAlpha = shape.strength;
      // One run at a time: stretching the whole image would blur the gaps into their sides.
      for (const { start, end } of runs) {
        const count = end - start + 1;
        context.drawImage(fadeCanvas, start, 0, count, rows, start * CELL, 0, count * CELL, height);
      }
      context.strokeStyle = `rgb(${red} ${green} ${blue})`;
      context.lineJoin = "round";
      if (!shape.dashed) {
        // The clip keeps the lower half, so the line never covers the neighbor above.
        context.lineWidth = LINE * 2;
        for (const { start, end } of runs) {
          context.beginPath();
          context.moveTo(start * CELL, topY(shape, start));
          traceTop(shape, start, end);
          context.lineTo((end + 1) * CELL, topY(shape, end));
          context.stroke();
        }
      }
      context.restore();

      if (!shape.dashed) return;
      context.globalAlpha = 1;
      context.strokeStyle = `rgb(${red} ${green} ${blue})`;
      context.lineWidth = CELL;
      context.lineJoin = "round";
      context.setLineDash([DASH * CELL, DASH_GAP * CELL]);
      for (const { start, end } of runs) {
        context.beginPath();
        traceTop(shape, start, end, CELL / 2);
        context.stroke();
      }
    });
  };

  const draw = () => {
    if (columns === 0 || rows === 0) return;
    (dither ? drawCells : drawSmooth)([...current.values()]);
  };

  const sample = () => {
    const next = new Map<string, Shape>();
    for (const { key, color, top, base, strength = 1, dashed = false } of series) {
      const read = (at: (x: number, columns: number) => number) =>
        Float32Array.from({ length: columns }, (_, column) =>
          at((column + 0.5) / columns, columns),
        );
      next.set(key, {
        color,
        strength,
        dashed,
        top: read(top),
        base: base ? read(base) : new Float32Array(columns),
      });
    }
    return next;
  };

  const stop = () => {
    if (frame) view?.cancelAnimationFrame(frame);
    frame = 0;
    last = null;
  };

  const settle = () => {
    stop();
    current = from = to;
    draw();
  };

  const blend = (progress: number) => {
    const mix = (start: Float32Array, end: Float32Array) =>
      end.map((value, column) => {
        const origin = start[column] ?? 0;
        return origin + (value - origin) * progress;
      });
    current = new Map(
      Array.from(to, ([key, shape]) => {
        const origin = from.get(key);
        // One that was not there fades in where it belongs.
        const strength = origin?.strength ?? 0;
        return [
          key,
          {
            color: shape.color,
            dashed: shape.dashed,
            strength: strength + (shape.strength - strength) * progress,
            top: origin ? mix(origin.top, shape.top) : shape.top,
            base: origin ? mix(origin.base, shape.base) : shape.base,
          },
        ];
      }),
    );
  };

  const step = (now: number) => {
    // Capped, so motion waits for a hidden window instead of finishing unseen.
    elapsed += last === null ? 0 : Math.min(now - last, 50);
    last = now;
    if (elapsed >= duration) return settle();
    blend(easeOut(elapsed / duration));
    draw();
    frame = view?.requestAnimationFrame(step) ?? 0;
  };

  const unobserveSize = observeResize(canvas.parentElement ?? canvas, ([entry]) => {
    if (!entry) return;
    const nextColumns = Math.ceil(entry.contentRect.width / CELL);
    const nextRows = Math.floor(entry.contentRect.height / CELL);
    if (nextColumns === columns && nextRows === rows) return;
    columns = nextColumns;
    rows = nextRows;
    if (dither) {
      canvas.width = columns;
      canvas.height = rows;
    }
    canvas.style.width = `${columns * CELL}px`;
    canvas.style.height = `${rows * CELL}px`;
    to = sample();
    settle();
  });

  const keepsShape = () =>
    from.size === to.size &&
    Array.from(to).every(([key, { top, base }]) => {
      const origin = from.get(key);
      return (
        origin !== undefined &&
        top.every((level, column) => level === origin.top[column]) &&
        base.every((value, column) => value === origin.base[column])
      );
    });

  const isBlank = () =>
    Array.from(from.values()).every(({ top, base }) =>
      top.every((level, column) => level <= (base[column] ?? 0)),
    );

  const start = () => {
    stop();
    from = current;
    to = sample();
    // The first drawing is simply there. Only a change from one to the next moves.
    if (!view || reducedMotion?.matches || columns === 0 || isBlank()) return settle();
    elapsed = 0;
    duration = keepsShape() ? DIM_DURATION : DURATION;
    frame = view.requestAnimationFrame(step);
  };

  const recolor = () => {
    colors.clear();
    draw();
  };
  const unsubscribeAppearance = subscribeRenderedAppearance(recolor);
  const unsubscribeThemeCss = subscribeThemeCss(recolor);

  return {
    /** The version names the data: the same one again draws nothing. */
    setSeries(next: readonly DitherSeries[], nextVersion: string) {
      if (nextVersion === version) return;
      version = nextVersion;
      series = next;
      if (columns > 0) start();
    },
    destroy() {
      stop();
      unobserveSize();
      unsubscribeAppearance();
      unsubscribeThemeCss();
    },
  };
}
