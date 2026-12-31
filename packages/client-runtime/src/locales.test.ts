import { describe, expect, it } from "vite-plus/test";

import { createMessageTimeFormatter } from "@t3tools/shared/messageTimestamp";

import { deviceFormattingLocale, resolveLocaleSelection } from "./locales.ts";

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

describe("deviceFormattingLocale", () => {
  it.each([
    [["fi_FI", "en-US"], "fi-FI"],
    [["pt-BR-u-nu-latn"], "pt-BR-u-nu-latn"],
    [["not a tag", "en-US"], undefined],
    [[], undefined],
  ] as const)("device languages %j", (systemLocales, expected) => {
    expect(deviceFormattingLocale(systemLocales)).toBe(expected);
  });

  // T3 stays in English here: the second language matches a catalog, the first has none.
  it.each([
    [["fi-FI", "en-US"], "29.12. 18.38"],
    [["pt-BR"], "29/12 18:38"],
    [["en-US", "fi-FI"], /^12\/29 6:38\sPM$/],
  ] as const)("message times follow the device's first language %j", (systemLocales, expected) => {
    expect(resolveLocaleSelection("en", systemLocales, SUPPORTED, "en").catalogLocale).toBe("en");
    const format = createMessageTimeFormatter(undefined, deviceFormattingLocale(systemLocales));
    // oxlint-disable-next-line effecttsgo/global-date -- Fixed local instants keep the date order assertion deterministic.
    const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute);
    expect(format(at(29, 18, 38).toISOString(), at(31, 18, 38).getTime())).toMatch(expected);
  });
});
