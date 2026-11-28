import { describe, expect, it } from "vite-plus/test";

import {
  overscrollPastEnd,
  pointPullAction,
  selectedPullAction,
  shouldRunPullAction,
  trackPull,
} from "./pull-action-wheel";

function scroll(offsetY: number, contentHeight: number, inset = { top: 0, bottom: 0 }) {
  return {
    contentOffset: { y: offsetY },
    contentSize: { height: contentHeight },
    layoutMeasurement: { height: 800 },
    contentInset: inset,
  };
}

describe("overscrollPastEnd", () => {
  it("counts only the bounce past the end, from the bottom inset or a short feed's top inset", () => {
    const inset = { top: 0, bottom: 120 };
    expect(overscrollPastEnd(scroll(1060, 1700, inset))).toBe(40);
    expect(overscrollPastEnd(scroll(-60, 300, { top: 100, bottom: 0 }))).toBe(40);
    expect(overscrollPastEnd(scroll(-80, 3000))).toBe(0);
  });
});

describe("pull release", () => {
  function pull(moves: ReadonlyArray<readonly [time: number, distance: number]>) {
    return moves.reduce<number | null>(
      (armedAt, [time, distance]) => trackPull(armedAt, distance, 72, time),
      null,
    );
  }

  it("runs only for a pull held armed and let go slowly, not a flick or a cancel", () => {
    const held = pull([
      [1000, 40],
      [1050, 80],
      [1150, 95],
      [1250, 90],
    ]);
    expect(shouldRunPullAction(held, 1260, true, 0.2)).toBe(true);
    expect(shouldRunPullAction(held, 1260, true, -3)).toBe(false);
    expect(shouldRunPullAction(pull([[1000, 120]]), 1070, true, 0)).toBe(false);
    expect(
      shouldRunPullAction(
        pull([
          [1000, 90],
          [1200, 50],
        ]),
        1300,
        true,
        0,
      ),
    ).toBe(false);
  });
});

describe("pull wheel selection", () => {
  const pick = (dx: number, dy: number, previous = 1, armed = true) =>
    pointPullAction(dx, dy, armed, previous, 3, 1);
  const tilted = (degrees: number, previous = 1) =>
    pick(
      Math.sin((degrees * Math.PI) / 180) * 150,
      Math.cos((degrees * Math.PI) / 180) * 150,
      previous,
    );

  it("keeps New for a straight pull and leaves it for a small sideways drift", () => {
    expect(tilted(0)).toBe(1);
    expect(tilted(-20)).toBe(0);
    expect(tilted(20)).toBe(2);
  });

  it("holds the current action a little past either side of its edge", () => {
    expect(tilted(14)).toBe(1);
    expect(tilted(-14)).toBe(1);
    expect(tilted(10, 2)).toBe(2);
    expect(tilted(6, 2)).toBe(1);
    expect(tilted(-10, 0)).toBe(0);
    expect(tilted(-6, 0)).toBe(1);
  });

  it("holds the outer action past the fan's edge, and the default until armed", () => {
    expect(pick(400, 10)).toBe(2);
    expect(pick(-400, 10)).toBe(0);
    expect(pick(-150, 150, 1, false)).toBe(1);
    expect(selectedPullAction(tilted(-45), 0b110)).toBe(-1);
  });
});
