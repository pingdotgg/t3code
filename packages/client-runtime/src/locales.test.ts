import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "pt-BR", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["pt-PT", "en-GB"], "pt-BR", "pt-PT"],
    [["pt-AO", "en-GB"], "pt-BR", "pt-AO"],
    [["pt", "en-GB"], "pt-BR", "pt"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, SUPPORTED, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });
});
