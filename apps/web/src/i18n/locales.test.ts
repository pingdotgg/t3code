import { getCurrentMessages, initializeGT, msg, part, plural } from "gt-react/testing";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection } from "./locales";
import ru from "./translations/ru.json";

describe("resolveWebLocaleSelection", () => {
  it.each([
    ["system", ["en-GB"], "en", undefined],
    ["system", ["zh-TW", "en-GB"], "en", undefined],
    ["en", ["en-GB"], "en", undefined],
    ["en", ["de-DE"], "en", "en"],
    ["en", [], "en", "en"],
    ["de", ["en-US"], "de", "de"],
    ["tr", ["en-US"], "tr", "tr"],
    ["system", ["tr-TR", "en-US"], "tr", undefined],
    ["unknown", ["nl-NL", "tr-TR"], "tr", undefined],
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
});

describe("ru catalog", () => {
  // The testing entry renders this catalog with no provider.
  beforeAll(() => initializeGT({ defaultLocale: "en", locale: "ru", translations: { ru } }));
  afterAll(() => initializeGT());

  it.each([
    [
      1,
      "Промпт восстановлен или удалён до сохранения 1 изображения. Прикрепите его снова, если оно ещё нужно.",
    ],
    [
      21,
      "Промпт восстановлен или удалён до сохранения 21 изображения. Прикрепите их снова, если они ещё нужны.",
    ],
  ])("asks to reattach the stash images that did not save (%i)", (count, expected) => {
    // The stash toast's sentence, as useComposerStash writes it.
    expect(
      getCurrentMessages()(
        msg`${plural(
          { count },
          {
            one: part`That prompt was restored or deleted before ${{ count }} image finished saving. Re-attach it if you still need it.`,
            other: part`That prompt was restored or deleted before ${{ count }} images finished saving. Re-attach them if you still need them.`,
          },
        )}`,
      ),
    ).toBe(expected);
  });
});
