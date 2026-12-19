import { describe, expect, it } from "vite-plus/test";

import { MARKUP_STROKE_WEIGHT_WIDTHS } from "../../../lib/markupPreferences";
import { beginMark, buildPressureRibbonPath, moveMark } from "./scrawlInk";

const start = { x: 0, y: 0, t: 0 };
const end = { x: 24, y: 0, t: 20 };

// The first arc caps the end of the ribbon. Its radius is half the rendered width.
function endWidth(path: string) {
  return 2 * Number(/A([\d.]+) /.exec(path)?.[1]);
}

describe("pressure ribbon", () => {
  it.each([
    ["fine", 2.4, 3.5, 5],
    ["medium", 4.2, 5.6, 7.8],
    ["bold", 6.4, 8.2, 11.2],
  ] as const)("keeps %s widths from touch down through movement", (weight, min, base, max) => {
    const widths = MARKUP_STROKE_WEIGHT_WIDTHS[weight];
    const dot = beginMark(1, "pen", start, 1, start, widths);
    expect(endWidth(dot.fillPath!)).toBeCloseTo(base);
    const draw = (force: number) => {
      const mark = beginMark(1, "pen", start, 1, { t: 0, force }, widths);
      return endWidth(moveMark(mark, end, { t: end.t, force }).fillPath!);
    };
    const light = draw(0.001);
    const regular = draw(0.5);
    expect(light).toBeCloseTo(min, 1);
    expect(regular).toBeGreaterThan(light);
    expect(regular).toBeLessThan(max);
    expect(draw(1)).toBeCloseTo(max);
  });

  it("tapers faster movement without force and keeps the default weight constant on screen at zoom", () => {
    const slow = buildPressureRibbonPath([start, { ...end, t: 200 }]);
    const fast = buildPressureRibbonPath([start, { ...end, t: 10 }]);
    expect(endWidth(slow)).toBeGreaterThan(5.6);
    expect(endWidth(fast)).toBeLessThan(5.6);
    expect(endWidth(buildPressureRibbonPath([start], 2))).toBeCloseTo(2.8);
  });
});
