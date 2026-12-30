import { describe, expect, it } from "vite-plus/test";

import {
  getCustomMobileThemeVariables,
  getMobileThemeColors,
  getMobileThemeVariables,
  isDarkThemeColor,
  themeColorWithAlpha,
} from "./mobileTheme.ts";

describe("themeColorWithAlpha", () => {
  it.each([
    ["#ff8000", "rgba(255, 128, 0, 0.5)"],
    ["#FF8000", "rgba(255, 128, 0, 0.5)"],
    // An opacity the colour already has is replaced, not multiplied.
    ["#ff800033", "rgba(255, 128, 0, 0.5)"],
    ["#f80", "rgba(255, 136, 0, 0.5)"],
    ["#f803", "rgba(255, 136, 0, 0.5)"],
    ["rgb(255, 128, 0)", "rgba(255, 128, 0, 0.5)"],
    ["rgba(255, 128, 0, 0.2)", "rgba(255, 128, 0, 0.5)"],
    ["rgb(255 128 0)", "rgba(255, 128, 0, 0.5)"],
    ["rgb(255 128 0 / 20%)", "rgba(255, 128, 0, 0.5)"],
    ["rgb(100%, 50%, 0%)", "rgba(255, 128, 0, 0.5)"],
    ["tomato", "rgba(255, 99, 71, 0.5)"],
    ["Tomato", "rgba(255, 99, 71, 0.5)"],
    [" #ff8000 ", "rgba(255, 128, 0, 0.5)"],
    ["oklch(1 0 0)", "rgba(255, 255, 255, 0.5)"],
    ["oklch(1 0 0 / 0.3)", "rgba(255, 255, 255, 0.5)"],
  ])("gives %s at half opacity as %s", (color, expected) => {
    expect(themeColorWithAlpha(color, 0.5)).toBe(expected);
  });

  it("returns a colour it cannot read unchanged, never an invalid string", () => {
    expect(themeColorWithAlpha("transparent", 0.5)).toBe("transparent");
    expect(themeColorWithAlpha("hsl(30 100% 50%)", 0.5)).toBe("hsl(30 100% 50%)");
  });

  it("keeps the exact opacity of a two-digit hex alpha", () => {
    const tinted = themeColorWithAlpha("#336699", 0x26 / 255);
    const alpha = Number(/, ([\d.]+)\)$/.exec(tinted)?.[1]);
    expect(Math.round(alpha * 255)).toBe(0x26);
  });
});

describe("isDarkThemeColor", () => {
  it("recognizes dark rgba sheet colors", () => {
    expect(isDarkThemeColor(getMobileThemeVariables("t3-code", "dark")["--color-sheet"])).toBe(
      true,
    );
  });
});

describe("getCustomMobileThemeVariables", () => {
  it("keeps text light on a dark theme with a translucent white surface", () => {
    const colors = { ...getMobileThemeColors("t3-code", "dark"), surface: "oklch(1 0 0 / 0.08)" };
    const variables = getCustomMobileThemeVariables(colors, "dark");
    expect(isDarkThemeColor(variables["--color-foreground-muted"])).toBe(false);
  });
});
