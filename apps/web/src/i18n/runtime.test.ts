import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockState = vi.hoisted(() => ({
  uiLanguage: "en",
  useRealSettings: false,
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  getTranslationsSnapshot: async (locale: string) => ({ [locale]: { greeting: locale } }),
}));
vi.mock("../hooks/useSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks/useSettings")>();
  return {
    ...actual,
    getClientSettings: () =>
      mockState.useRealSettings ? actual.getClientSettings() : { uiLanguage: mockState.uiLanguage },
    subscribeClientSettings: (listener: () => void) =>
      mockState.useRealSettings ? actual.subscribeClientSettings(listener) : () => {},
  };
});
vi.mock("./initializeI18n", () => ({ initializeI18n: () => {} }));
vi.mock("./messages", () => ({ setActiveLocale: () => {} }));

describe("startI18n", () => {
  let languages: string[];

  beforeEach(() => {
    vi.resetModules();
    mockState.uiLanguage = "en";
    mockState.useRealSettings = false;
    languages = ["en-US"];
    const storage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const windowTarget = Object.assign(new EventTarget(), {
      localStorage: storage,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
    });
    vi.stubGlobal("window", windowTarget);
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("document", {
      documentElement: {
        lang: "en",
        dataset: {},
        classList: { toggle: () => {}, add: () => {}, remove: () => {} },
        style: { setProperty: () => {}, removeProperty: () => {} },
      },
    });
    vi.stubGlobal("navigator", {
      platform: "",
      userAgent: "",
      get languages() {
        return languages;
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    { uiLanguage: "en", locale: "en", initiallyFormatting: undefined },
    { uiLanguage: "zh-CN", locale: "zh", initiallyFormatting: "zh" },
  ])(
    "with language $uiLanguage, keeps the $locale catalog after a browser languagechange",
    async ({ uiLanguage, locale, initiallyFormatting }) => {
      mockState.uiLanguage = uiLanguage;
      const { getI18nSnapshot, startI18n, whenLocaleReady } = await import("./runtime");
      startI18n();
      await whenLocaleReady();
      expect(getI18nSnapshot()).toMatchObject({ locale, formattingLocale: initiallyFormatting });

      languages = ["fr-CA", "en-US"];
      window.dispatchEvent(new Event("languagechange"));
      await whenLocaleReady();

      expect(getI18nSnapshot()).toMatchObject({ locale, formattingLocale: locale });
      expect(document.documentElement.lang).toBe(locale);
    },
  );

  it("with empty storage at startup, defaults to the zh catalog", async () => {
    mockState.useRealSettings = true;
    const { __resetClientSettingsPersistenceForTests } = await import("../hooks/useSettings");
    __resetClientSettingsPersistenceForTests();
    const { getI18nSnapshot, startI18n, whenLocaleReady } = await import("./runtime");
    startI18n();
    await whenLocaleReady();
    // Allow empty client-settings hydration to settle too.
    await Promise.resolve();
    await whenLocaleReady();

    expect(getI18nSnapshot()).toMatchObject({ locale: "zh", formattingLocale: "zh" });
    expect(document.documentElement.lang).toBe("zh");
  });
});
