import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { settings, loadCatalog, subscribeSettings, updateSettings, initialize, activate } =
  vi.hoisted(() => ({
    settings: { language: "system" },
    loadCatalog: vi.fn<(locale: string) => Promise<Record<string, Record<string, string>>>>(),
    subscribeSettings: vi.fn<(listener: () => void) => () => void>(),
    updateSettings: vi.fn<(patch: { language: string }) => Promise<void>>(),
    initialize: vi.fn<(request: (locale: string) => void) => void>(),
    activate: vi.fn<(locale: string) => void>(),
  }));

vi.mock("gt-react", () => ({
  getTranslationsSnapshot: loadCatalog,
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => settings,
  subscribeClientSettings: subscribeSettings,
  updateClientSettings: updateSettings,
}));
vi.mock("./initializeI18n", () => ({ initializeI18n: initialize }));
vi.mock("./messages", () => ({ setActiveLocale: activate }));

describe("startI18n", () => {
  let languages: string[];
  let changeSettings: () => void;

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    settings.language = "system";
    loadCatalog.mockImplementation(async (locale) => ({ [locale]: { greeting: locale } }));
    subscribeSettings.mockImplementation((listener) => {
      changeSettings = listener;
      return () => {};
    });
    updateSettings.mockResolvedValue(undefined);
    languages = ["en-US"];
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {
      get languages() {
        return languages;
      },
    });
    vi.stubGlobal("document", { documentElement: { lang: "en" } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A fixed language keeps its catalog, but its formatting locale still follows the browser.
  it.each([
    ["system", "fr", undefined],
    ["en", "en", "en"],
  ])(
    "with language %s, browser languagechange selects %s",
    async (language, locale, formatting) => {
      settings.language = language;
      const { getI18nSnapshot, startI18n, whenLocaleReady } = await import("./runtime");
      startI18n();
      await whenLocaleReady();
      expect(getI18nSnapshot()).toMatchObject({ locale: "en", formattingLocale: undefined });

      languages = ["fr-CA", "en-US"];
      window.dispatchEvent(new Event("languagechange"));
      await whenLocaleReady();

      expect(getI18nSnapshot()).toMatchObject({ locale, formattingLocale: formatting });
      expect(document.documentElement.lang).toBe(locale);
    },
  );

  it("deduplicates a Turkish catalog load and ignores it after switching back to English", async () => {
    const pending = Promise.withResolvers<Record<string, Record<string, string>>>();
    loadCatalog.mockReturnValueOnce(pending.promise);
    settings.language = "tr";
    const runtime = await import("./runtime");
    runtime.startI18n();
    const loading = runtime.whenLocaleReady();
    expect(loadCatalog).toHaveBeenCalledExactlyOnceWith("tr");

    settings.language = "en";
    changeSettings();
    await runtime.whenLocaleReady();
    pending.resolve({ tr: { greeting: "Merhaba" } });
    await loading;
    expect(runtime.getI18nSnapshot().locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(activate).not.toHaveBeenCalledWith("tr");

    settings.language = "tr";
    changeSettings();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().translations.tr).toEqual({ greeting: "Merhaba" });
    expect(loadCatalog).toHaveBeenCalledExactlyOnceWith("tr");
  });

  it.each([{}, { tr: {} }])("retries when GT returns an unavailable catalog: %j", async (empty) => {
    loadCatalog.mockResolvedValueOnce(empty).mockResolvedValueOnce({ tr: { greeting: "Merhaba" } });
    settings.language = "tr";
    const runtime = await import("./runtime");
    const listener = vi.fn();
    const unsubscribe = runtime.subscribeI18n(listener);
    runtime.startI18n();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().translations).not.toHaveProperty("tr");

    changeSettings();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot()).toMatchObject({
      locale: "tr",
      translations: { tr: { greeting: "Merhaba" } },
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(activate).toHaveBeenLastCalledWith("tr");
    expect(document.documentElement.lang).toBe("tr");
    await runtime.whenLocaleReady();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(loadCatalog.mock.calls).toEqual([["tr"], ["tr"]]);

    unsubscribe();
    settings.language = "en";
    changeSettings();
    await runtime.whenLocaleReady();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("uses the desktop preference for Turkish and persists requests made by GT", async () => {
    Object.assign(window, { desktopBridge: { getPreferredSystemLanguages: () => ["tr-TR"] } });
    const runtime = await import("./runtime");
    runtime.startI18n();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().locale).toBe("tr");
    expect(runtime.getFormattingLocale()).toBeUndefined();
    const call = initialize.mock.lastCall;
    if (!call) throw new Error("Expected GT to be initialized");
    const [onLocaleRequest] = call;
    onLocaleRequest("en");
    expect(updateSettings).toHaveBeenCalledExactlyOnceWith({ language: "en" });

    languages = ["tr-TR"];
    settings.language = "en";
    changeSettings();
    await runtime.whenLocaleReady();
    expect(runtime.getFormattingLocale()).toBe("en");
  });
});
