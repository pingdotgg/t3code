import { describe, expect, it } from "vite-plus/test";

import {
  isMarkupFadeHoldPreset,
  isMarkupInkColorPreset,
  isMarkupStrokeWeight,
  resolveMarkupBadgeForeground,
  resolveMarkupInkColor,
  resolveMarkupPreferences,
} from "./markupPreferences";

describe("markup preferences", () => {
  it("uses crimson medium ink, haptics and a normal hold for existing installs", () => {
    expect(resolveMarkupPreferences()).toEqual({
      inkColorPreset: "crimson",
      inkColor: "#E62440",
      strokeWeight: "medium",
      strokeWidths: { min: 4.2, base: 5.6, max: 7.8 },
      fadeHold: "normal",
      fadeHoldMs: 1_100,
      hapticsEnabled: true,
    });
  });

  it.each([
    ["crimson", "#E62440", "#FFFFFF"],
    ["amber", "#F59E0B", "#0B0C10"],
    ["cyan", "#06B6D4", "#0B0C10"],
    ["lime", "#84CC16", "#0B0C10"],
    ["magenta", "#EC4899", "#0B0C10"],
  ] as const)(
    "pairs %s ink with contrasting numerals regardless of the theme",
    (preset, ink, foreground) => {
      expect(resolveMarkupInkColor(preset, "#ffffff")).toBe(ink);
      expect(resolveMarkupBadgeForeground(ink)).toBe(foreground);
    },
  );

  it("resolves the current accent each time and falls back to crimson without one", () => {
    const stored = { markupInkColor: "theme", markupHapticsEnabled: false } as const;
    expect(resolveMarkupPreferences(stored, "#123")).toMatchObject({
      inkColor: "#123",
      hapticsEnabled: false,
    });
    expect(resolveMarkupPreferences(stored, " #abcdef ").inkColor).toBe("#abcdef");
    for (const empty of [undefined, null, "", "   "]) {
      expect(resolveMarkupInkColor("theme", empty)).toBe("#E62440");
    }
  });

  it("reads theme channel values independently of their alpha", () => {
    for (const light of [
      "#fff",
      "#FFEC99",
      "#FFEC9980",
      "rgb(255, 236, 153)",
      "rgba(255, 236, 153, 0.5)",
    ]) {
      expect(resolveMarkupBadgeForeground(light)).toBe("#0B0C10");
    }
    for (const dark of [
      "#123",
      "#2C1B99",
      "#2C1B9980",
      "rgb(44,27,153)",
      "rgba(44, 27, 153, 0.8)",
    ]) {
      expect(resolveMarkupBadgeForeground(dark)).toBe("#FFFFFF");
    }
  });

  it("resolves custom widths and hold durations", () => {
    expect(
      resolveMarkupPreferences({ markupStrokeWeight: "fine", markupFadeHold: "quick" }),
    ).toMatchObject({
      strokeWidths: { min: 2.4, base: 3.5, max: 5 },
      fadeHoldMs: 650,
    });
    expect(
      resolveMarkupPreferences({ markupStrokeWeight: "bold", markupFadeHold: "long" }),
    ).toMatchObject({
      strokeWidths: { min: 6.4, base: 8.2, max: 11.2 },
      fadeHoldMs: 2_400,
    });
  });

  it("accepts only known stored presets for each setting", () => {
    const values = [
      "crimson",
      "amber",
      "cyan",
      "lime",
      "magenta",
      "theme",
      "fine",
      "medium",
      "bold",
      "quick",
      "normal",
      "long",
      "unknown",
      null,
      undefined,
      0,
      false,
    ];
    expect(values.filter(isMarkupInkColorPreset)).toEqual([
      "crimson",
      "amber",
      "cyan",
      "lime",
      "magenta",
      "theme",
    ]);
    expect(values.filter(isMarkupStrokeWeight)).toEqual(["fine", "medium", "bold"]);
    expect(values.filter(isMarkupFadeHoldPreset)).toEqual(["quick", "normal", "long"]);
  });
});
