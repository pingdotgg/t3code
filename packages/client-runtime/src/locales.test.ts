import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "es", "pt-BR", "zh"];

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
    ["en", ["fi_FI"], "en", "en-FI"],
    ["system", ["fi-FI"], "en", "en-FI"],
    ["es", ["en-US", "es-ES"], "es", "es-ES"],
    ["pt-BR", ["en-GB"], "pt-BR", "pt-BR"],
    ["zh", ["zh-TW"], "zh", "zh"],
  ] as const)(
    "language %s takes the region of %j",
    (language, systemLocales, catalogLocale, formattingLocale) => {
      expect(resolveLocaleSelection(language, systemLocales, SUPPORTED, "en")).toEqual({
        catalogLocale,
        formattingLocale,
      });
    },
  );
});
