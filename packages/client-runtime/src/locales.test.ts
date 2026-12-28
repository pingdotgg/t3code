import { describe, expect, it } from "vite-plus/test";

import { localeWithRegion, resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "pt-BR", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });
});

describe("localeWithRegion", () => {
  it.each([
    ["fr", "de-CH-u-hc-h12", "fr-CH-u-hc-h12"],
    ["en", "ar-EG", "en-EG-u-nu-arab"],
    ["de", "de-CH-u-hc-h12", "de-CH-u-hc-h12"],
  ] as const)("%s on a %s computer", (language, regionalLocale, expected) => {
    expect(localeWithRegion(language, regionalLocale)).toBe(expected);
  });
});
