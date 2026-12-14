import { getTranslationsSnapshot } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";
import { setActiveLocale } from "./messages";

export interface I18nSnapshot {
  readonly locale: string;
  readonly formattingLocale: string | undefined;
}

const listeners = new Set<() => void>();
let snapshot: I18nSnapshot = { locale: DEFAULT_LOCALE, formattingLocale: undefined };
let requestedLocale: ReturnType<typeof resolveWebLocaleSelection> = {
  catalogLocale: DEFAULT_LOCALE,
  formattingLocale: undefined,
};

function activateLocale(locale: string): void {
  if (requestedLocale.catalogLocale !== locale) return;
  const { formattingLocale } = requestedLocale;
  if (snapshot.locale === locale && snapshot.formattingLocale === formattingLocale) return;
  snapshot = { locale, formattingLocale };
  setActiveLocale(locale);
  for (const listener of listeners) listener();
}

function applyLanguageSetting(): void {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  requestedLocale = resolveWebLocaleSelection(
    getClientSettings().language,
    navigator.languages,
    window.desktopBridge?.getPreferredSystemLanguages(),
  );
  void whenLocaleReady();
}

export function startI18n(): void {
  subscribeClientSettings(applyLanguageSetting);
  window.addEventListener("languagechange", applyLanguageSetting);
  applyLanguageSetting();
}

/**
 * Resolves once the requested locale's catalog is in GT's cache; immediate for English. The
 * language, dates and call-time formatting then switch together, without GT's fallback first.
 * A catalog that fails to load does not activate: GT keeps the language on screen.
 */
export function whenLocaleReady(): Promise<void> {
  const locale = requestedLocale.catalogLocale;
  return getTranslationsSnapshot(locale).then((translations: Record<string, object>) => {
    // GT never rejects: a failed load is a missing or empty entry. English has no catalog.
    const loaded = Object.keys(translations[locale] ?? {}).length > 0;
    if (loaded || locale === DEFAULT_LOCALE) activateLocale(locale);
  });
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getI18nSnapshot(): I18nSnapshot {
  return snapshot;
}

export function getFormattingLocale(): string | undefined {
  return snapshot.formattingLocale;
}
