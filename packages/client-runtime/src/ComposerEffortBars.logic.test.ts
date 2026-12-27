// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { describe, expect, it } from "vite-plus/test";
import {
  accumulateEffortWheel,
  INITIAL_EFFORT_WHEEL_STATE,
  stepEffortLadderIndex,
} from "./ComposerEffortBars.logic.ts";

describe("effort wheel", () => {
  it("accumulates a trackpad gesture but discards a reversal or a pause", () => {
    let state = INITIAL_EFFORT_WHEEL_STATE;
    function wheel(deltaY: number, timeStamp: number, deltaMode = 0) {
      const result = accumulateEffortWheel(state, { deltaY, timeStamp, deltaMode });
      state = result.state;
      return result.direction;
    }
    expect([
      wheel(-20, 0),
      wheel(-20, 12),
      wheel(30, 15),
      wheel(-10, 18),
      wheel(-30, 600),
      wheel(-10, 605),
    ]).toEqual([null, 1, null, null, null, 1]);
    expect(wheel(3, 610, 1)).toBe(-1);
    expect(wheel(-1, 620, 2)).toBe(1);
    expect(wheel(-1, 630)).toBeNull();
  });
  it("never wraps from the highest effort to the lowest on a wheel", () => {
    expect(stepEffortLadderIndex(3, 1, 4)).toBe(3);
    expect(stepEffortLadderIndex(0, -1, 4)).toBe(0);
    expect(stepEffortLadderIndex(0, 1, 0)).toBeNull();
  });
});
