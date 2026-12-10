import { describe, expect, it } from "vite-plus/test";

import { clampHexLightness, parseProjectIconHexColor } from "./projectIconColor.ts";

describe("parseProjectIconHexColor", () => {
  it("accepts six or three digits with or without #", () => {
    expect(parseProjectIconHexColor("FF6B35")).toBe("#ff6b35");
    expect(parseProjectIconHexColor(" #ff6b35 ")).toBe("#ff6b35");
    expect(parseProjectIconHexColor("#F63")).toBe("#ff6633");
  });

  it("rejects anything else", () => {
    for (const input of ["", "#", "#FF6B3", "#GGGGGG", "#ff6b355", "red"]) {
      expect(parseProjectIconHexColor(input)).toBeNull();
    }
  });
});

describe("clampHexLightness", () => {
  it("leaves colours inside the range alone", () => {
    expect(clampHexLightness("#ff6b35", { min: 0.5, max: 0.8 })).toBe("#ff6b35");
  });

  it("lifts very dark and lowers very light greys without adding a hue", () => {
    const lifted = clampHexLightness("#111111", { min: 0.72 });
    const lowered = clampHexLightness("#f5f5f5", { max: 0.58 });
    for (const hex of [lifted, lowered]) {
      const [r, g, b] = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)];
      expect(r).toBe(g);
      expect(g).toBe(b);
    }
    expect(Number.parseInt(lifted.slice(1, 3), 16)).toBeGreaterThan(0x90);
    expect(Number.parseInt(lowered.slice(1, 3), 16)).toBeLessThan(0x80);
  });

  it("keeps a saturated colour red while staying in sRGB", () => {
    const dark = clampHexLightness("#ff0000", { max: 0.5 });
    expect(dark).toMatch(/^#[0-9a-f]{6}$/);
    const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(dark.slice(i, i + 2), 16));
    expect(r).toBeGreaterThan(g! + 80);
    expect(r).toBeGreaterThan(b! + 80);
  });
});
