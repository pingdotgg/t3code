import { gtFallback } from "gt-react";
import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";
import ru from "./translations/ru.json";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["de-DE"], "en", "en"],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });
});

describe("Russian catalog", () => {
  it("refers to every unlisted machine when Russian picks the one form for 21", () => {
    const message = ru["641c3b24cbc7d86b"];
    expect(gtFallback(message, { count: 1, $locale: "ru" })).toContain("её нет в списке");
    expect(gtFallback(message, { count: 21, $locale: "ru" })).toContain("их нет в списке");
  });
});
