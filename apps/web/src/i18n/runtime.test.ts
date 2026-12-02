import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { settings, loadCatalog, subscribeSettings } = vi.hoisted(() => ({
  settings: { language: "system" },
  loadCatalog: vi.fn<(locale: string) => Promise<unknown>>(),
  subscribeSettings: vi.fn<(listener: () => void) => () => void>(),
}));

vi.mock("gt-react", () => ({
  getTranslationsSnapshot: loadCatalog,
}));
vi.mock("../hooks/useSettings", () => ({
  getClientSettings: () => settings,
  subscribeClientSettings: subscribeSettings,
}));
vi.mock("./initializeI18n", () => ({ initializeI18n: () => {} }));

describe("startI18n", () => {
  let languages: string[];
  let changeSettings: () => void;

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    settings.language = "system";
    loadCatalog.mockResolvedValue({});
    subscribeSettings.mockImplementation((listener) => {
      changeSettings = listener;
      return () => {};
    });
    languages = ["en-US"];
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("navigator", {
      get languages() {
        return languages;
      },
    });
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
    },
  );

  it("keeps English if Turkish finishes loading after the saved language changes", async () => {
    const pending = Promise.withResolvers<unknown>();
    loadCatalog.mockImplementation((locale) =>
      locale === "tr" ? pending.promise : Promise.resolve({}),
    );
    settings.language = "tr";
    const runtime = await import("./runtime");
    runtime.startI18n();
    const loading = runtime.whenLocaleReady();
    settings.language = "en";
    changeSettings();
    await runtime.whenLocaleReady();

    pending.resolve({});
    await loading;
    expect(runtime.getI18nSnapshot().locale).toBe("en");
  });

  it("activates Turkish when GT rejects a catalog and notifies only on a change", async () => {
    loadCatalog.mockRejectedValue(new Error("Catalog unavailable"));
    settings.language = "tr";
    const runtime = await import("./runtime");
    const { getActiveLocale } = await import("./messages");
    const listener = vi.fn();
    const unsubscribe = runtime.subscribeI18n(listener);
    runtime.startI18n();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().locale).toBe("tr");
    expect(getActiveLocale()).toBe("tr");
    expect(runtime.getFormattingLocale()).toBe("tr");
    expect(listener).toHaveBeenCalledOnce();

    await runtime.whenLocaleReady();
    expect(listener).toHaveBeenCalledOnce();
    unsubscribe();
    loadCatalog.mockResolvedValue({});
    settings.language = "en";
    changeSettings();
    await runtime.whenLocaleReady();
    expect(runtime.getI18nSnapshot().locale).toBe("en");
    expect(getActiveLocale()).toBe("en");
    expect(runtime.getFormattingLocale()).toBeUndefined();
    expect(listener).toHaveBeenCalledOnce();
  });
});
