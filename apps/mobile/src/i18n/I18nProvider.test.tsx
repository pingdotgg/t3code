import * as NodeModule from "node:module";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import { getReactI18nCache, GTProvider, initializeGT, msg, useLocale } from "gt-react-native";
import { act, createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useFormattingLocale } from "./formattingLocale";
import { DEFAULT_LOCALE } from "./locales";
import { m, setActiveLocale } from "./messages";

const preference = Atom.make(AsyncResult.success({ language: "system" }));
vi.mock("../state/preferences", () => ({ mobilePreferencesAtom: preference }));
vi.mock("gt-react-native", { spy: true });
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  TurboModuleRegistry: { get: () => ({ getNativeLocales: () => ["en-US", "tr-TR"] }) },
  View: "View",
}));

function FormattingLocale() {
  return useFormattingLocale();
}

it("loads Turkish for an iOS system preference and updates messages when the preference changes", async () => {
  const localeContext = createContext(DEFAULT_LOCALE);
  vi.mocked(GTProvider).mockImplementation(({ locale, children }) => {
    if (typeof locale !== "string") throw new Error("Expected a resolved mobile catalog locale.");
    return <localeContext.Provider value={locale}>{children}</localeContext.Provider>;
  });
  vi.mocked(useLocale).mockImplementation(() => useContext(localeContext));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Provide the file-relative require Metro uses to load the bundled JSON.
  vi.stubGlobal("require", NodeModule.createRequire(import.meta.url));
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const { I18nProvider } = await import("./I18nProvider");
    const config = vi.mocked(initializeGT).mock.lastCall?.[0];
    if (!config?.loadTranslations)
      throw new Error("The mobile provider did not register a catalog loader.");
    expect(config.locales).toContain("tr");
    const translations = await config.loadTranslations("tr");
    const cache = getReactI18nCache();
    type Catalog = Parameters<typeof cache.updateTranslations>[0][string];
    cache.updateTranslations({ tr: translations as Catalog });

    const settings = msg("Settings");
    await act(async () =>
      root.render(
        <RegistryContext value={registry}>
          <I18nProvider>
            <FormattingLocale />
          </I18nProvider>
        </RegistryContext>,
      ),
    );
    expect(container.textContent).toBe("tr-TR");
    expect(m(settings)).toBe("Ayarlar");
    expect(m("Untranslated {name}", { name: "T3 Code" })).toBe("Untranslated T3 Code");

    await act(async () => registry.set(preference, AsyncResult.success({ language: "en" })));
    expect(container.textContent).toBe("en");
    expect(m(settings)).toBe("Settings");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    setActiveLocale(DEFAULT_LOCALE);
    vi.unstubAllGlobals();
  }
});
