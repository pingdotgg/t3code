import { describe, expect, it } from "@effect/vitest";

import { NITRO_LICENSES } from "./licenses.ts";

describe("NITRO_LICENSES", () => {
  it("provides unique keys and non-empty notice text for every entry", () => {
    const keys = new Set(NITRO_LICENSES.map((entry) => entry.key));
    expect(keys.size).toBe(NITRO_LICENSES.length);
    for (const entry of NITRO_LICENSES) {
      expect(entry.noticeText.trim().length).toBeGreaterThan(20);
      expect(entry.source).toMatch(/^https:\/\//);
    }
  });
});
