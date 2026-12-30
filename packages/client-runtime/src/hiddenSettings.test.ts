import { describe, expect, it } from "vite-plus/test";

import { hiddenSettingsVisible, isHiddenSettingsPhrase } from "./hiddenSettings.ts";

describe("hidden settings", () => {
  it("opens for the whole phrase only, in any case", () => {
    expect(isHiddenSettingsPhrase("I LOVE SLOP")).toBe(true);
    expect(isHiddenSettingsPhrase("  i love  slop ")).toBe(true);
    expect(isHiddenSettingsPhrase("i love slo")).toBe(false);
    expect(isHiddenSettingsPhrase("slop")).toBe(false);
  });

  it("stays visible while a hidden setting is on, so it can be turned off", () => {
    const locked = { hiddenSettingsUnlocked: false, foldBackgroundUpdates: false };
    expect(hiddenSettingsVisible(locked)).toBe(false);
    expect(hiddenSettingsVisible({ ...locked, hiddenSettingsUnlocked: true })).toBe(true);
    expect(hiddenSettingsVisible({ ...locked, foldBackgroundUpdates: true })).toBe(true);
  });
});
