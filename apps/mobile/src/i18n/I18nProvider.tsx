import { resolveLocaleSelection } from "@t3tools/client-runtime/locales";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { getNativeLocales, GTProvider, initializeGT, useLocale } from "gt-react-native";
import { useMemo, useState, type ReactNode } from "react";
import { View } from "react-native";

import { readBootSnapshotSync } from "../persistence/boot-snapshot";
import { mobilePreferencesAtom } from "../state/preferences";
import { FormattingLocaleContext } from "./formattingLocale";
import { ensurePluralRulesLocaleData } from "./intl-polyfills";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// Committed catalogs, so forks and offline installs never reach GT's CDN. English is the source.
// Required on demand: Metro runs every statically imported module at startup, and only one
// locale's catalog is ever used.
const CATALOGS: Readonly<Record<string, () => unknown>> = {
  es: () => require("./translations/es.json"),
  zh: () => require("./translations/zh.json"),
  "pt-BR": () => require("./translations/pt-BR.json"),
  fr: () => require("./translations/fr.json"),
  de: () => require("./translations/de.json"),
  ja: () => require("./translations/ja.json"),
  ko: () => require("./translations/ko.json"),
  pl: () => require("./translations/pl.json"),
  ru: () => require("./translations/ru.json"),
  sv: () => require("./translations/sv.json"),
};

type TranslationCatalog = Record<string, unknown>;
/** Loads the bundled catalog and matching FormatJS plural rules synchronously. */
export function loadBundledCatalogSync(locale: string): TranslationCatalog {
  ensurePluralRulesLocaleData(locale);
  const loader = CATALOGS[locale];
  if (!loader) return {};
  const loaded = loader();
  return loaded && typeof loaded === "object" ? (loaded as TranslationCatalog) : {};
}

initializeGT({
  defaultLocale: DEFAULT_LOCALE,
  locales: [...SUPPORTED_LOCALES],
  loadTranslations: async (locale: string) => loadBundledCatalogSync(locale),
});

export function useLanguagePreference(): string {
  const preferences = useAtomValue(mobilePreferencesAtom);
  if (AsyncResult.isSuccess(preferences)) {
    return preferences.value.language ?? DEFAULT_LOCALE;
  }
  return readBootSnapshotSync()?.preferences?.language ?? DEFAULT_LOCALE;
}

/** Translates the app into the saved language; "system" follows the device. Mounted once in App. */
export function I18nProvider(props: { readonly children: ReactNode }) {
  const language = useLanguagePreference();
  const { catalogLocale, formattingLocale } = useMemo(() => {
    const resolved = resolveLocaleSelection(
      language,
      // The device languages, not GT's getLocale(): that answers with the language on screen.
      getNativeLocales(),
      SUPPORTED_LOCALES,
      DEFAULT_LOCALE,
    );
    ensurePluralRulesLocaleData(resolved.catalogLocale);
    return resolved;
  }, [language]);
  return (
    <GTProvider locale={catalogLocale} fallback={<View className="flex-1 bg-screen" />}>
      <DisplayedLocale catalogLocale={catalogLocale} formattingLocale={formattingLocale}>
        {props.children}
      </DisplayedLocale>
    </GTProvider>
  );
}

/**
 * GT keeps the current language on screen while another one's catalog loads, or when it fails to.
 * Dates follow the language on screen, not the one that was asked for.
 */
function DisplayedLocale(props: {
  readonly catalogLocale: string;
  readonly formattingLocale: string;
  readonly children: ReactNode;
}) {
  const displayedLocale = useLocale();
  const [formattingLocale, setFormattingLocale] = useState(props.formattingLocale);
  if (displayedLocale === props.catalogLocale && formattingLocale !== props.formattingLocale) {
    setFormattingLocale(props.formattingLocale);
  }
  return (
    <FormattingLocaleContext value={formattingLocale}>{props.children}</FormattingLocaleContext>
  );
}
