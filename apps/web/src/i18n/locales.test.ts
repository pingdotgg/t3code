import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["de", ["en-US"], "de", "de-US"],
    ["en", ["fi-FI"], "en", "en-FI"],
    ["system", ["fi-FI"], "en", "en-FI"],
    ["system", ["fi"], "en", "en"],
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
      formattingLocale: "de-FR",
    });
  });

  it("desktop English follows the OS languages over the pinned browser list", () => {
    expect(resolveWebLocaleSelection("en", ["en-US"], ["fi-FI"])).toEqual({
      catalogLocale: "en",
      formattingLocale: "en-FI",
    });
    // The OS region setting can differ from its English tag, so the host locale decides.
    expect(resolveWebLocaleSelection("en", ["en-US"], ["en-US"])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
  });
});
