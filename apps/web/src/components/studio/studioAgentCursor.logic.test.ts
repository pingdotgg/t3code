import { describe, expect, it } from "vite-plus/test";

import {
  changeClickPoint,
  changedRegion,
  StudioCursorMotion,
  type StudioFrameGrid,
} from "./studioAgentCursor.logic";

const FRAME = 1 / 60;

/** Steps `motion` at 60 fps from `from` for `seconds`, returning each frame with its time. */
function run(motion: StudioCursorMotion, from: number, seconds: number) {
  const frames = [];
  for (let time = from; time <= from + seconds; time += FRAME) {
    frames.push({ time, ...motion.evaluate(time) });
  }
  return frames;
}

describe("StudioCursorMotion", () => {
  it("rounds off with a trail mid-glide, lands quickly, then settles into a dart and stops", () => {
    const motion = new StudioCursorMotion({ x: 100, y: 100 }, 0);
    motion.moveTo({ x: 500, y: 350 }, 0);
    const glide = run(motion, 0, 0.3);
    expect(Math.max(...glide.map((frame) => frame.morph))).toBeGreaterThan(0.5);
    expect(glide.some((frame) => frame.trail.length > 0)).toBe(true);

    expect(glide.at(-1)).toMatchObject({ x: 500, y: 350 });

    // It holds the orb briefly on landing, settles into a dart, and the animation-frame loop ends.
    const settle = run(motion, 0.3, 3);
    const stopped = settle.findIndex((frame) => !frame.animating);
    expect(settle[stopped]!.time).toBeLessThan(1.2);
    expect(settle.slice(stopped).every((frame) => !frame.animating)).toBe(true);
    expect(settle.at(-1)).toMatchObject({ morph: 0, trail: [] });
  });

  it("clicks where it lands when a command returns mid-glide", () => {
    const motion = new StudioCursorMotion({ x: 0, y: 0 }, 0);
    motion.moveTo({ x: 300, y: 200 }, 0);
    motion.click(0.05);
    expect(motion.evaluate(0.06).ripples).toEqual([]);
    const ripples = run(motion, 0.07, 0.3).flatMap((frame) => frame.ripples);
    expect(ripples[0]).toMatchObject({ x: 300, y: 200 });
    expect(run(motion, 0.37, 3).at(-1)).toMatchObject({ animating: false, ripples: [] });
  });
});

/** A `width` by `height` white grid with `paint` cells set to black. */
function grid(width: number, height: number, paint: Array<[number, number]> = []): StudioFrameGrid {
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x, y] of paint) data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  return { width, height, data };
}

const block = (x0: number, y0: number, x1: number, y1: number) => {
  const cells: Array<[number, number]> = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) cells.push([x, y]);
  return cells;
};

describe("changedRegion", () => {
  it("boxes the changed cells and clicks its centre, scaled to the frame's CSS size", () => {
    const region = changedRegion(grid(40, 20), grid(40, 20, block(10, 4, 20, 8)));
    expect(region).toEqual({ left: 0.25, top: 0.2, right: 0.5, bottom: 0.4 });
    // A 2x screenshot of an 800x400 CSS frame: fractions map onto the frame, not the image.
    const point = changeClickPoint(region!, 800, 400);
    expect(point.x).toBeCloseTo(300);
    expect(point.y).toBeCloseTo(120);
  });

  it("ignores noise, faint shifts and no change", () => {
    expect(changedRegion(grid(40, 20), grid(40, 20))).toBeNull();
    expect(
      changedRegion(
        grid(40, 20),
        grid(40, 20, [
          [3, 3],
          [30, 10],
          [5, 18],
        ]),
      ),
    ).toBeNull();
    const faint = grid(40, 20);
    faint.data.fill(240);
    expect(changedRegion(grid(40, 20), faint)).toBeNull();
    expect(changedRegion(grid(40, 20), grid(40, 21, block(0, 0, 40, 21)))).toBeNull();
  });

  it("clicks the centre of the canvas when most of the app changed", () => {
    const region = changedRegion(grid(40, 20), grid(40, 20, block(0, 2, 40, 19)));
    expect(changeClickPoint(region!, 800, 400)).toEqual({ x: 400, y: 200 });
  });
});
