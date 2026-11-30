import { describe, expect, it } from "vite-plus/test";

import { nativeLanguageName, resolveLocaleSelection, SYSTEM_LANGUAGE } from "./locales.ts";

const supported = ["en", "tr", "zh", "pt-BR"];

describe("resolveLocaleSelection", () => {
  it.each([
    [["pt-BR-u-nu-latn", "en-GB"], "pt-BR", "pt-BR-u-nu-latn"],
    [["PT_br-u-nu-latn"], "pt-BR", "PT-br-u-nu-latn"],
    [["zh-TW-u-nu-latn", "en-US"], "en", "en-US"],
  ] as const)("system languages %j", (systemLocales, catalogLocale, formattingLocale) => {
    expect(resolveLocaleSelection("system", systemLocales, supported, "en")).toEqual({
      catalogLocale,
      formattingLocale,
    });
  });

  it("honors an explicit Turkish preference over the device languages", () => {
    expect(resolveLocaleSelection("tr", ["en-US"], supported, "en")).toEqual({
      catalogLocale: "tr",
      formattingLocale: "tr",
    });
  });

  it("keeps the first supported device region for formatting", () => {
    expect(
      resolveLocaleSelection(SYSTEM_LANGUAGE, ["zh-Hant", " tr_TR ", "en"], supported, "en"),
    ).toEqual({ catalogLocale: "tr", formattingLocale: "tr-TR" });
  });

  it("recovers from an unsupported saved preference using the device language order", () => {
    expect(resolveLocaleSelection("unknown", ["nl", "pt-br", "tr"], supported, "en")).toEqual({
      catalogLocale: "pt-BR",
      formattingLocale: "pt-br",
    });
  });

  it("uses the fallback when no device language has a suitable catalog", () => {
    expect(resolveLocaleSelection(SYSTEM_LANGUAGE, ["zh-TW", "nl"], supported, "en")).toEqual({
      catalogLocale: "en",
      formattingLocale: "en",
    });
  });
});

it("shows Türkçe in the language picker and preserves unrecognized locale codes", () => {
  expect(nativeLanguageName("tr")).toBe("Türkçe");
  expect(nativeLanguageName("nl")).toBe("nl");
});
