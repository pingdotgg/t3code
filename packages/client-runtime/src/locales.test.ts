import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection, toSystemLocaleTag, withSystemRegion } from "./locales.ts";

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

it("keeps the Apple region override and hour cycle in the locale tag", () => {
  expect(toSystemLocaleTag("en_GB")).toBe("en-GB");
  expect(toSystemLocaleTag("en_US@rg=nlzzzz")).toBe("en-NL");
  expect(toSystemLocaleTag("en-US@rg=nlzzzz", "h12")).toBe("en-NL-u-hc-h12");
});

it.each([
  ["en", "en_US@rg=czzzzz", "en-CZ"],
  ["en", "cs-CZ-u-hc-h12", "en-CZ-u-hc-h12"],
  ["pt-BR", "en-PT-u-hc-h12", "pt-BR-u-hc-h12"],
  ["zh", "en-TW", "zh"],
  ["en", "en-BR", "en-AT-u-hc-h23"],
  ["en", "es-MX", "en-GB-u-hc-h12"],
  ["en", "ko-KR-u-hc-h23", "en-CA-u-hc-h23"],
] as const)("%s on a device set to %s formats as %s", (language, regionalLocale, formatting) => {
  expect(withSystemRegion(language, regionalLocale)).toBe(formatting);
});
