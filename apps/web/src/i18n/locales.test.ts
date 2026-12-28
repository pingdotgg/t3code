import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["de", ["en-US"], "de", "de"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
      wordLocale: formatting,
    });
  });

  it("system follows the desktop OS languages and region over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"], "de-CH-u-hc-h12")).toEqual({
      catalogLocale: "fr",
      formattingLocale: "de-CH-u-hc-h12",
      wordLocale: "fr-CH-u-hc-h12",
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
      wordLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"], "de-CH")).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
      wordLocale: "de",
    });
  });
});
