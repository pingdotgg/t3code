import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["zh-TW", "en-GB"], "en", undefined, true],
    ["de", ["en-US"], "de", "de", false],
    ["en", ["en-GB"], "en", undefined, false],
  ] as const)(
    "%s with browser languages %j",
    (language, browserLocales, catalogLocale, formattingLocale, followsSystem) => {
      expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
        catalogLocale,
        formattingLocale,
        followsSystem,
      });
    },
  );

  it("system follows the desktop OS languages over the pinned browser list", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "fr",
      formattingLocale: undefined,
      followsSystem: true,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
      followsSystem: true,
    });
    expect(resolveWebLocaleSelection("de", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "de",
      formattingLocale: "de",
      followsSystem: false,
    });
  });
});
