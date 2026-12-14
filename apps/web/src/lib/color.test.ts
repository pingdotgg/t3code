import { describe, expect, it } from "vite-plus/test";

import { hexToHsv, hsvToHex } from "./color";

describe("picker color conversion", () => {
  it.each(["#000000", "#ff0000", "#00ff00", "#2563eb"])(
    "round trips %s through HSV without changing the persisted color",
    (hex) => {
      const { h, s, v } = hexToHsv(hex);
      expect(hsvToHex(h, s, v)).toBe(hex);
    },
  );
});
