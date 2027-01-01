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
    ["en", "en", undefined],
  ] as const)("%s on a desktop set to %s formats as %s", (language, regional, formatting) => {
    expect(
      resolveWebLocaleSelection(language, ["en-US"], ["en-US"], regional).formattingLocale,
    ).toBe(formatting);
  });

  it.each([
    ["en", "cs-CZ", "en-CZ"],
    ["en", "cs", "en-CZ"],
    ["es", "en-US", "es"],
    ["system", "cs-CZ", undefined],
  ] as const)("%s in a browser set to %s formats as %s", (language, host, formatting) => {
    expect(
      resolveWebLocaleSelection(language, [host], undefined, undefined, host).formattingLocale,
    ).toBe(formatting);
  });
});
