import * as NodeModule from "node:module";
import { RegistryContext } from "@effect/atom-react";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import {
  getCurrentMessages,
  getNativeLocales,
  GTProvider,
  initializeGT,
  msg,
  useLocale,
} from "gt-react-native";
import { initializeGT as initializeTestGT } from "gt-react-native/testing";
import { act, createContext, useContext } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { useFormattingLocale } from "./formattingLocale";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";
import { m } from "./messages";

const preference = Atom.make<AsyncResult.AsyncResult<{ language?: string }>>(AsyncResult.initial());
vi.mock("../state/preferences", () => ({ mobilePreferencesAtom: preference }));
vi.mock("gt-react-native", { spy: true });
vi.mock("react-native", () => ({ View: "View" }));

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

it("uses the device locale once the Turkish catalog is displayed", async () => {
  const localeContext = createContext(DEFAULT_LOCALE);
  let displayedTurkish = false;
  vi.mocked(GTProvider).mockImplementation(({ locale, children }) => {
    if (typeof locale !== "string") throw new Error("Expected a resolved mobile catalog locale.");
    const displayed = locale === "tr" && !displayedTurkish ? DEFAULT_LOCALE : locale;
    return <localeContext.Provider value={displayed}>{children}</localeContext.Provider>;
  });
  vi.mocked(useLocale).mockImplementation(() => useContext(localeContext));
  vi.mocked(getNativeLocales).mockReturnValue(["tr-TR", "en-US"]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const registry = AtomRegistry.make();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const render = () =>
      act(async () =>
        root.render(
          <RegistryContext value={registry}>
            <I18nProvider>
              <FormattingLocale />
            </I18nProvider>
          </RegistryContext>,
        ),
      );
    await render();
    expect(container.textContent).toBe("en/en");

    await act(async () => registry.set(preference, AsyncResult.success({ language: "system" })));
    expect(container.textContent).toBe("en/en");

    displayedTurkish = true;
    await render();
    expect(container.textContent).toBe("tr/tr-TR");

    await act(async () => registry.set(preference, AsyncResult.success({ language: "tr" })));
    expect(container.textContent).toBe("tr/tr");

    await act(async () => registry.set(preference, AsyncResult.success({})));
    expect(container.textContent).toBe("en/en");

    vi.mocked(getNativeLocales).mockReturnValue([]);
    await act(async () => registry.set(preference, AsyncResult.success({ language: "system" })));
    expect(container.textContent).toBe("en/en");
  } finally {
    act(() => root.unmount());
    registry.dispose();
    vi.mocked(getNativeLocales).mockRestore();
    vi.mocked(GTProvider).mockRestore();
    vi.mocked(useLocale).mockRestore();
    vi.unstubAllGlobals();
  }
});

it("resolves call-time messages with the Turkish catalog or the English source", async () => {
  vi.stubGlobal("require", requireCatalog);
  try {
    const settings = msg("Settings");
    expect(m(settings)).toBe("Settings");
    const name = "T3 Code";
    const unlisted = msg`Untranslated ${{ name }}`;
    vi.mocked(getCurrentMessages).mockReturnValueOnce(undefined);
    expect(m(unlisted)).toBe("Untranslated T3 Code");

    const translations = await loadTranslations("tr");
    type Catalog = NonNullable<Parameters<typeof initializeTestGT>[0]>["translations"];
    initializeTestGT({
      defaultLocale: DEFAULT_LOCALE,
      locale: "tr",
      translations: { tr: translations } as Catalog,
    });
    expect(m(settings)).toBe("Ayarlar");

    expect(m(unlisted)).toBe("Untranslated T3 Code");
    expect(m(null)).toBeNull();
    expect(m(undefined)).toBeUndefined();

    initializeTestGT();
    expect(m(settings)).toBe("Settings");
  } finally {
    initializeTestGT();
    vi.unstubAllGlobals();
  }
});
