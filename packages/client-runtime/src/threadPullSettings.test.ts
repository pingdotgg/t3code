import { describe, expect, it } from "vite-plus/test";

import {
  chooseThreadPullAction,
  decodeThreadPullSettings,
  DEFAULT_THREAD_PULL_SETTINGS,
  threadPullSlots,
} from "./threadPullSettings.ts";

describe("thread pull settings", () => {
  it("gives an install that never saved settings the bar it had before", () => {
    expect(decodeThreadPullSettings(undefined)).toEqual(DEFAULT_THREAD_PULL_SETTINGS);
    expect(decodeThreadPullSettings({ left: "archive" })).toEqual({
      ...DEFAULT_THREAD_PULL_SETTINGS,
      enabled: true,
      left: "archive",
    });
    expect(decodeThreadPullSettings({ enabled: false })).toEqual({
      ...DEFAULT_THREAD_PULL_SETTINGS,
      enabled: false,
    });
    expect(decodeThreadPullSettings({ left: null })).toEqual(DEFAULT_THREAD_PULL_SETTINGS);
    expect(decodeThreadPullSettings({ left: "teleport" })).toEqual(DEFAULT_THREAD_PULL_SETTINGS);
  });

  it("swaps an action that another direction holds into this direction's old action", () => {
    const swapped = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "left", "snooze");
    expect(threadPullSlots(swapped)).toEqual(["snooze", "new-thread", "settle"]);
    const replaced = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "up", "archive");
    expect(threadPullSlots(replaced)).toEqual(["settle", "archive", "snooze"]);
  });
});
