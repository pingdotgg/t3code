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

  it.each([
    ["en", "en-CZ", "en-CZ"],
    ["en", "cs-CZ-u-hc-h12", "en-CZ-u-hc-h12"],
    ["de", "en-CH", "de-CH"],
    ["pt-BR", "en-PT", "pt-BR"],
    ["zh", "en-TW", "zh"],
    ["en", "en", undefined],
  ] as const)("%s on a desktop set to %s formats as %s", (language, regional, formatting) => {
    expect(
      resolveWebLocaleSelection(language, ["en-US"], ["en-US"], regional).formattingLocale,
    ).toBe(formatting);
  });
});
