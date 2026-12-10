import { describe, expect, it } from "@effect/vitest";

import { m } from "../../i18n/messages.ts";
import { filterNitroLicenses, findNitroLicense, NITRO_LICENSES } from "./licenses.ts";

describe("NITRO_LICENSES", () => {
  it("provides unique keys and non-empty notice text for every entry", () => {
    const keys = new Set(NITRO_LICENSES.map((entry) => entry.key));
    expect(keys.size).toBe(NITRO_LICENSES.length);
    for (const entry of NITRO_LICENSES) {
      expect(entry.noticeText.trim().length).toBeGreaterThan(20);
      expect(entry.source).toMatch(/^https:\/\//);
    }
  });

  it("filters by package name, license, or source", () => {
    expect(filterNitroLicenses(NITRO_LICENSES, "", m).length).toBe(NITRO_LICENSES.length);
    expect(filterNitroLicenses(NITRO_LICENSES, "ghostty", m).map((e) => e.key)).toEqual([
      "ghostty",
    ]);
    expect(filterNitroLicenses(NITRO_LICENSES, "OFL-1.1", m).map((e) => e.key)).toEqual([
      "dm-sans",
    ]);
  });

  it("finds entries by key", () => {
    expect(findNitroLicense(NITRO_LICENSES, "react@19.3.0")?.name).toBe("React");
    expect(findNitroLicense(NITRO_LICENSES, "missing")).toBeUndefined();
  });
});
