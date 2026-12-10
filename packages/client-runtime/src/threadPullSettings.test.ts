import { describe, expect, it } from "vite-plus/test";

import {
  applySideChatPullPrefix,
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
    expect(
      decodeThreadPullSettings({ enabled: false, left: "back", up: "archive", right: "pin" }),
    ).toEqual({
      ...DEFAULT_THREAD_PULL_SETTINGS,
      enabled: false,
      left: "settle",
      up: "archive",
      right: "pin",
    });
    expect(decodeThreadPullSettings({ left: "back", up: "settle", right: "pin" })).toEqual({
      ...DEFAULT_THREAD_PULL_SETTINGS,
      left: "new-thread",
      up: "settle",
      right: "pin",
    });
  });

  it("swaps an action that another direction holds into this direction's old action", () => {
    const swapped = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "left", "snooze");
    expect(threadPullSlots(swapped)).toEqual(["snooze", "new-thread", "settle"]);
    const replaced = chooseThreadPullAction(DEFAULT_THREAD_PULL_SETTINGS, "up", "archive");
    expect(threadPullSlots(replaced)).toEqual(["settle", "archive", "snooze"]);
  });

  it("prefixes /side without destroying an existing draft or stacking slash commands", () => {
    expect(applySideChatPullPrefix("")).toBe("/side ");
    expect(applySideChatPullPrefix("   ")).toBe("/side ");
    expect(applySideChatPullPrefix("check this")).toBe("/side check this");
    expect(applySideChatPullPrefix("/side already")).toBe("/side already");
    expect(applySideChatPullPrefix("/compact")).toBe("/compact");
    expect(applySideChatPullPrefix("/src/app.ts")).toBe("/side /src/app.ts");
  });
});
