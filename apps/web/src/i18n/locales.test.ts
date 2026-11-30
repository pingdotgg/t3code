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

describe("Russian remove-project warning", () => {
  it.each([21, 31, 101])("covers the threads of all %i checkouts", (count) => {
    const text = gtFallback(ru.e3332e8a849ddce3, { count, $locale: "ru" });
    expect(text).toContain(String(count));
    expect(text).toContain("их треды");
  });
});
