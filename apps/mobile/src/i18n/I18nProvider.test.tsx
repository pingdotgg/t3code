import * as NodeModule from "node:module";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { getReactI18nCache, GTProvider, initializeGT, msg, useLocale } from "gt-react-native";
import { act, createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useFormattingLocale } from "./formattingLocale";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";
import { keepMarked, m, setActiveLocale } from "./messages";

const preference = Atom.make<AsyncResult.AsyncResult<{ language?: string }>>(AsyncResult.initial());
const native = vi.hoisted(() => ({
  platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM === "android" ? "android" : "ios" },
  get: vi.fn<() => { getNativeLocales: () => string[] } | null>(),
}));
vi.mock("../state/preferences", () => ({ mobilePreferencesAtom: preference }));
vi.mock("gt-react-native", { spy: true });
vi.mock("react-native", () => ({
  Platform: native.platform,
  TurboModuleRegistry: { get: native.get },
  View: "View",
}));

function FormattingLocale() {
  return `${useLocale()}/${useFormattingLocale()}`;
}

const requireCatalog = NodeModule.createRequire(import.meta.url);
const { I18nProvider } = await import("./I18nProvider");
const config = vi.mocked(initializeGT).mock.lastCall?.[0];
const loadTranslations = config?.loadTranslations;
if (!loadTranslations) throw new Error("The mobile provider did not register a catalog loader.");

it("loads the bundled catalog for each registered language and uses source text for English", async () => {
  vi.stubGlobal("require", requireCatalog);
  try {
    expect(config.locales).toEqual(SUPPORTED_LOCALES);
    for (const locale of SUPPORTED_LOCALES) {
      const expected =
        locale === DEFAULT_LOCALE ? {} : requireCatalog(`./translations/${locale}.json`);
      expect(await loadTranslations(locale), locale).toEqual(expected);
    }
    expect(await loadTranslations("und")).toEqual({});
  } finally {
    vi.unstubAllGlobals();
  }
});

it("starts in English, follows native locales, and applies a saved language change", async () => {
  const localeContext = createContext(DEFAULT_LOCALE);
  vi.mocked(GTProvider).mockImplementation(({ locale, children }) => {
    if (typeof locale !== "string") throw new Error("Expected a resolved mobile catalog locale.");
    return <localeContext.Provider value={locale}>{children}</localeContext.Provider>;
  });
  vi.mocked(useLocale).mockImplementation(() => useContext(localeContext));
  native.get.mockReturnValue({
    getNativeLocales: () =>
      native.platform.OS === "ios" ? ["en-US", "tr-TR"] : ["tr-TR", "en-US"],
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Provide the file-relative require Metro uses to load the bundled JSON.
  vi.stubGlobal("require", requireCatalog);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const translations = await loadTranslations("tr");
    const cache = getReactI18nCache();
    type Catalog = Parameters<typeof cache.updateTranslations>[0][string];
    cache.updateTranslations({ tr: translations as Catalog });

    const settings = msg("Settings");
    const render = (mount: string) =>
      act(async () =>
        root.render(
          <RegistryContext value={registry}>
            <I18nProvider key={mount}>
              <FormattingLocale />
            </I18nProvider>
          </RegistryContext>,
        ),
      );
    await render("native-locales-available");
    expect(container.textContent).toBe("en/en");
    expect(m(settings)).toBe("Settings");

    await act(async () => registry.set(preference, AsyncResult.success({ language: "system" })));
    expect(container.textContent).toBe("tr/tr-TR");
    expect(m(settings)).toBe("Ayarlar");
    expect(m("Untranslated {name}", { name: "T3 Code" })).toBe("Untranslated T3 Code");

    await act(async () => registry.set(preference, AsyncResult.success({})));
    expect(container.textContent).toBe("en/en");
    expect(m(settings)).toBe("Settings");

    native.get.mockReturnValue(null);
    await act(async () => registry.set(preference, AsyncResult.success({ language: "system" })));
    expect(container.textContent).toBe("en/en");

    native.get.mockImplementation(() => {
      throw new Error("Native locale module unavailable");
    });
    await render("native-read-failed");
    expect(container.textContent).toBe("en/en");

    await act(async () => registry.set(preference, AsyncResult.success({ language: "tr" })));
    expect(container.textContent).toBe("tr/tr");
    expect(m(settings)).toBe("Ayarlar");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    setActiveLocale(DEFAULT_LOCALE);
    native.get.mockReset();
    vi.unstubAllGlobals();
  }
});

it("preserves encoded message options until resolution and passes absent values through", () => {
  const marked = msg("Hello, {name}!", { name: "Ada" });
  const deferred = keepMarked(marked);
  expect(deferred).toBe(marked);
  expect(m(deferred, { name: "Grace" })).toBe("Hello, Ada!");
  expect(m(null)).toBeNull();
  expect(m(undefined)).toBeUndefined();
});
