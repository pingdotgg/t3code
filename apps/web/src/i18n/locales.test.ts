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
    });
  });

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
    });
  });

  it("desktop formats with the OS region instead of the pinned host locale", () => {
    const pinned = ["en-US"];
    // English keeps an English region and its clock, as it does in a regional English browser.
    expect(resolveWebLocaleSelection("en", pinned, ["en-US"], "en-CZ-u-hc-h23")).toEqual({
      catalogLocale: "en",
      formattingLocale: "en-CZ-u-hc-h23",
    });
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR"], "fr-CH")).toEqual({
      catalogLocale: "fr",
      formattingLocale: "fr-CH",
    });
    // A chosen language still formats as itself when the OS region speaks another one.
    expect(resolveWebLocaleSelection("en", pinned, ["fr-FR"], "fr-FR").formattingLocale).toBe("en");
    expect(resolveWebLocaleSelection("de", pinned, ["en-US"], "en-CZ").formattingLocale).toBe("de");
  });
});
