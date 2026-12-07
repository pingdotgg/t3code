import { describe, expect, it } from "vite-plus/test";

import { pointPullAction, selectedPullAction } from "./pullActionWheel.ts";
import {
  chooseThreadPullAction,
  decodeThreadPullSettings,
  DEFAULT_THREAD_PULL_SETTINGS,
  hasThreadPullActions,
  THREAD_PULL_DEFAULT_INDEX,
  threadPullSlots,
} from "./threadPullSettings.ts";

describe("thread pull settings", () => {
  it("gives an install that never saved settings the bar it had before", () => {
    expect(decodeThreadPullSettings(undefined)).toEqual(DEFAULT_THREAD_PULL_SETTINGS);
    expect(decodeThreadPullSettings({ left: null })).toEqual({
      ...DEFAULT_THREAD_PULL_SETTINGS,
      left: null,
    });
    expect(decodeThreadPullSettings({ left: "teleport" })).toEqual(DEFAULT_THREAD_PULL_SETTINGS);
  });

  it("swaps an action that another direction holds into this direction's old action", () => {
    const swapped = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "left", "snooze");
    expect(threadPullSlots(swapped)).toEqual(["snooze", "new-thread", "settle"]);
    const emptied = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "up", null);
    const moved = chooseThreadPullAction(emptied, "up", "settle");
    expect(threadPullSlots(moved)).toEqual([null, "settle", "snooze"]);
  });

  it("never swaps an empty direction", () => {
    const one = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "left", null);
    const both = chooseThreadPullAction(one, "right", null);
    expect(threadPullSlots(both)).toEqual([null, "new-thread", null]);
    expect(hasThreadPullActions(both)).toBe(true);
    expect(hasThreadPullActions(chooseThreadPullAction(both, "up", null))).toBe(false);
  });

  it("picks nothing when the finger leans into an empty direction", () => {
    const slots = threadPullSlots(
      chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "left", null),
    );
    const mask = slots.reduce((bits, slot, index) => (slot ? bits | (1 << index) : bits), 0);
    const aim = (dx: number) =>
      selectedPullAction(
        pointPullAction(dx, 150, -1, slots.length, THREAD_PULL_DEFAULT_INDEX),
        mask,
      );
    expect(aim(-150)).toBe(-1);
    expect(aim(0)).toBe(1);
    expect(aim(150)).toBe(2);
  });
});
