import {
  resolveLocale,
  resolveLocaleSelection,
  toSystemLocaleTag,
} from "@t3tools/client-runtime/locales";
import { requireNativeModule } from "expo";
import { getNativeLocales } from "gt-react-native";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

let cachedRegionalLocale: string | undefined;

/** The device's own locale, whose region a chosen language formats with. */
function regionalLocale(): string {
  // Read once: launch waits for it, and the i18n provider asks on every render.
  cachedRegionalLocale ??= toSystemLocaleTag(
    requireNativeModule<{ regionalLocale(): string }>("T3NativeControls").regionalLocale(),
  );
  return cachedRegionalLocale;
}

const isChosen = (language: string) => SUPPORTED_LOCALES.includes(language);

/** The catalog for the saved `language`; unset means English. */
export const savedCatalogLocale = (language = DEFAULT_LOCALE) =>
  resolveLocale(
    language,
    isChosen(language) ? [] : getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );

/** The catalog and regional formats for the saved `language`; unset means English. */
export const savedLanguageLocales = (language = DEFAULT_LOCALE) =>
  resolveLocaleSelection(
    language,
    isChosen(language) ? [] : getNativeLocales(),
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
    isChosen(language) ? regionalLocale() : undefined,
  );
