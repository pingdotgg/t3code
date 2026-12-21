import { describe, expect, it } from "@effect/vitest";

import { m } from "../../i18n/messages.ts";
import { filterNitroLicenses, NITRO_LICENSES } from "./licenses.ts";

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

describe("filterNitroLicenses", () => {
  it("matches every word against any field of the same entry", () => {
    const keys = (query: string) =>
      filterNitroLicenses(NITRO_LICENSES, query, m).map((entry) => entry.key);
    expect(keys("  okhttp   apache ")).toEqual(["okhttp"]);
    expect(keys("okhttp mit")).toEqual([]);
  });

  it("folds case and accents the way the other searches do", () => {
    const keys = (query: string) =>
      filterNitroLicenses(NITRO_LICENSES, query, m).map((entry) => entry.key);
    // A Turkish keyboard types İ for a capital i.
    expect(keys("GİTHUB.COM/SQUARE/ÓKHTTP")).toEqual(["okhttp"]);
  });
});
