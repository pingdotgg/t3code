import { describe, expect, it } from "vite-plus/test";

import { nativeLanguageName, resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "pt-BR", "tr", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["tr-TR", "en-US"], "tr", "tr-TR"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });

  it("returns native language name for Turkish", () => {
    expect(nativeLanguageName("tr")).toBe("Türkçe");
  });
});
