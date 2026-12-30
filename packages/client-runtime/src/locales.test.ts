import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection } from "./locales.ts";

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

  it.each([
    ["en", ["fi-FI", "en-US"], "en-FI"],
    ["en", ["fi_FI"], "en-FI"],
    ["pt-BR", ["en-GB"], "pt-BR"],
    ["en", ["en"], "en"],
    ["en", [], "en"],
    ["zh", ["zh-TW"], "zh"],
  ] as const)(
    "keeps the system region for language %s with %j",
    (language, systemLocales, expected) => {
      expect(resolveLocaleSelection(language, systemLocales, SUPPORTED, "en")).toEqual({
        catalogLocale: language,
        formattingLocale: expected,
      });
    },
  );

  it("keeps the system region when the system language has no catalog", () => {
    expect(resolveLocaleSelection("system", ["fi-FI"], SUPPORTED, "en")).toEqual({
      catalogLocale: "en",
      formattingLocale: "en-FI",
    });
  });
});
