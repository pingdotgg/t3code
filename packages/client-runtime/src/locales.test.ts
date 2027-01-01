import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "de", "pt-BR", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-TW-u-nu-latn"],
    [["fi-FI"], "en", "en-FI"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });

  it.each([
    ["en", ["en-CZ"], undefined, "en-CZ"],
    ["en", ["en_GB"], undefined, "en-GB"],
    ["de", ["en-US"], undefined, "de-US"],
    ["en", ["en-US"], "cs-CZ-u-hc-h23", "en-CZ-u-hc-h23"],
    ["en", ["en-US"], "cs_CZ", "en-CZ"],
    ["de", ["de-DE"], "de-Latn-CH", "de-Latn-CH"],
    ["pt-BR", ["pt-PT"], "pt-PT-u-hc-h12", "pt-BR-u-hc-h12"],
    ["zh", ["zh-TW"], undefined, "zh"],
    ["en", [], undefined, "en"],
    // iOS keeps a region set apart from the language in the current locale, not the language list.
    ["en", ["en-US"], "en_US@rg=czzzzz", "en-CZ"],
    ["en", ["en-GB"], "en_GB@calendar=gregorian;rg=czzzzz", "en-CZ"],
    ["de", ["de-DE"], "en-US-u-hc-h23-rg-czzzzz", "de-CZ-u-hc-h23-rg-czzzzz"],
  ] as const)(
    "%s on %j with region %s formats as %s",
    (language, systemLocales, regionLocale, formattingLocale) => {
      expect(
        resolveLocaleSelection(language, systemLocales, SUPPORTED, "en", regionLocale),
      ).toEqual({ catalogLocale: language, formattingLocale });
    },
  );

  it("a chosen language formats dates and numbers the way its device region does", () => {
    const { formattingLocale } = resolveLocaleSelection("en", ["en-US"], SUPPORTED, "en", "cs-CZ");
    const day = Date.UTC(2027, 0, 1);
    expect(
      new Intl.DateTimeFormat(formattingLocale, { dateStyle: "medium", timeZone: "UTC" }).format(
        day,
      ),
    ).toBe("1 Jan 2027");
    expect(new Intl.NumberFormat(formattingLocale).format(12345)).toBe("12\u00a0345");
  });
});
