import { describe, expect, it } from "vite-plus/test";

import { tandemCursorPalette } from "./tandemCursorPalette.ts";

// Expected values come from derivePalette in the Antigravity cursor prototype, which the macOS
// helper's CursorStyle.swift also matches.
const cases = [
  ["#6366f1", "#999bf8", "#d6d7fa", "#1217f1", "#1418b1", "#965ef2", "#7ce2f3"],
  ["#0ea5e9", "#3dbdf7", "#84d0f3", "#0570a0", "#084560", "#1354f3", "#78f7b5"],
  ["#10b981", "#17efa8", "#5eeabc", "#077450", "#084531", "#0fbcc9", "#8ff47c"],
  ["#f43f5e", "#fa768d", "#f8bac5", "#db062b", "#980d24", "#f7734c", "#f778f7"],
  ["#f59e0b", "#fbb642", "#f5cd8a", "#ac6d02", "#6a4507", "#f1f817", "#f97691"],
  ["#64748b", "#8493a8", "#acb5c2", "#414c5c", "#292f38", "#6a6a94", "#89e6cf"],
  ["#808080", "#9f9f9f", "#c0c0c0", "#575757", "#393939", "#888888", "#e2e8f0"],
] as const;

describe("tandemCursorPalette", () => {
  it.each(cases)("derives every shade from %s", (main, hi, pale, deep, rimDark, bounce, dot) => {
    expect(tandemCursorPalette(main)).toEqual({ main, hi, pale, deep, rimDark, bounce, dot });
  });

  it("reads upper case and falls back to indigo for anything that is not #rrggbb", () => {
    expect(tandemCursorPalette("#6366F1").deep).toBe("#1217f1");
    expect(tandemCursorPalette("indigo").main).toBe("#6366f1");
  });
});
