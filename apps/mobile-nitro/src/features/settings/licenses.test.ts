import { describe, expect, it } from "@effect/vitest";
import { mFallback } from "gt-i18n";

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

  it("matches license labels independently of the device locale", () => {
    const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
    String.prototype.toLocaleLowerCase = function (locale) {
      return locale === undefined
        ? toLocaleLowerCase.call(this, "tr")
        : toLocaleLowerCase.call(this, locale);
    };
    try {
      expect(filterNitroLicenses(NITRO_LICENSES, "mit", mFallback)).toHaveLength(10);
    } finally {
      String.prototype.toLocaleLowerCase = toLocaleLowerCase;
    }
  });
});
