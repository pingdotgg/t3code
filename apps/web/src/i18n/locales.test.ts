import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "zh-TW", "en", "en-TW"],
    ["de", ["en-US"], "en-US", "de", "de-US"],
    ["en", ["en-GB"], "en-GB", "en", "en-GB"],
  ] as const)(
    "%s with browser languages %j in region %s",
    (language, browserLocales, region, catalogLocale, formattingLocale) => {
      expect(resolveWebLocaleSelection(language, browserLocales, [], region)).toEqual({
        catalogLocale,
        formattingLocale,
      });
    },
  );

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(
      resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"], "fr-FR").catalogLocale,
    ).toBe("fr");
    expect(resolveWebLocaleSelection("system", pinned, [], "en-US").catalogLocale).toBe("en");
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"], "fr-FR").catalogLocale).toBe("de");
  });

  it.each([
    // macOS names the region in the language's own tag; Windows and Linux in the region's language.
    ["en", ["en-US"], "en-CZ-u-hc-h23", "en-CZ-u-hc-h23"],
    ["en", ["en-US"], "cs-CZ", "en-CZ"],
    ["system", ["en-US"], "cs-CZ", "en-CZ"],
    ["system", ["fi-FI"], "fi-FI", "en-FI"],
    ["de", ["de-DE"], "de-CH", "de-CH"],
  ] as const)(
    "desktop %s with OS languages %j and region %s formats as %s",
    (language, systemLocales, region, formattingLocale) => {
      expect(
        resolveWebLocaleSelection(language, ["en-US"], systemLocales, region).formattingLocale,
      ).toBe(formattingLocale);
    },
  );
});
