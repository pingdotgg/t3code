import { describe, expect, it } from "vite-plus/test";

import { normalizeTouchPressure } from "./tactileInkPressure";

describe("normalizeTouchPressure", () => {
  it("uses Pencil force with or without a hardware maximum", () => {
    const pencil = { isPencil: true, force: 1.5, maximumPossibleForce: 4, majorRadius: 27 };
    expect(normalizeTouchPressure(pencil)).toBe(0.375);
    expect(normalizeTouchPressure({ isPencil: true, force: 0.4 })).toBe(0.4);
    expect(normalizeTouchPressure({ ...pencil, force: 0.01 })).toBe(0.02);
    expect(normalizeTouchPressure({ ...pencil, force: 5 })).toBe(1);
  });

  it("prefers 3D Touch to radius and ignores uncalibrated finger force", () => {
    const finger = { force: 1, maximumPossibleForce: 4, majorRadius: 20 };
    expect(normalizeTouchPressure(finger)).toBe(0.25);
    expect(normalizeTouchPressure({ ...finger, maximumPossibleForce: 0 })).toBe(0.5);
    expect(normalizeTouchPressure({ ...finger, force: 0 })).toBe(0.5);
  });

  it("keeps light finger contact above the velocity fallback and caps firm pressure", () => {
    expect(normalizeTouchPressure({ majorRadius: 12 })).toBe(0.02);
    expect(normalizeTouchPressure({ majorRadius: 13 })).toBe(0.02);
    expect(normalizeTouchPressure({ majorRadius: 20 })).toBe(0.5);
    expect(normalizeTouchPressure({ majorRadius: 27 })).toBe(1);
    expect(normalizeTouchPressure({ majorRadius: 32 })).toBe(1);
  });

  it("adapts to small fingertips without raising the baseline for larger ones", () => {
    expect(normalizeTouchPressure({ baselineRadius: 9, majorRadius: 12 })).toBeCloseTo(1 / 6);
    expect(normalizeTouchPressure({ baselineRadius: 18, majorRadius: 20 })).toBe(0.5);
  });

  it("discards synthetic simulator radii but accepts measured force", () => {
    const touch = { isSimulator: true, majorRadius: 20 };
    expect(normalizeTouchPressure(touch)).toBeUndefined();
    expect(normalizeTouchPressure({ ...touch, force: 1, maximumPossibleForce: 4 })).toBe(0.25);
  });

  it("leaves pressure absent when there is no usable measurement", () => {
    expect(normalizeTouchPressure({})).toBeUndefined();
    for (const value of [0, -1, NaN, Infinity]) {
      expect(normalizeTouchPressure({ majorRadius: value })).toBeUndefined();
      expect(normalizeTouchPressure({ force: value, maximumPossibleForce: 4 })).toBeUndefined();
      expect(normalizeTouchPressure({ force: 1, maximumPossibleForce: value })).toBeUndefined();
      expect(
        normalizeTouchPressure({ isPencil: true, force: value, majorRadius: 18 }),
      ).toBeUndefined();
    }
  });
});
