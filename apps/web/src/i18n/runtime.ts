import { localeWithRegion } from "@t3tools/client-runtime/locales";
import { onLocaleChange, setLocale } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";
import { getRegionalLocale } from "./regionalLocale";

interface Formatting {
  /** A chosen language; `undefined` formats with the host locale. */
  readonly locale: string | undefined;
  /** Set for "system": the catalog whose words go with the desktop's region. */
  readonly systemCatalog: string | undefined;
}

function formattingOf(selection: ReturnType<typeof resolveWebLocaleSelection>): Formatting {
  return {
    locale: selection.formattingLocale,
    systemCatalog: selection.followsSystem ? selection.catalogLocale : undefined,
  };
}

const listeners = new Set<() => void>();
const wordLocales = new Map<string, string>();
let formatting: Formatting = { locale: undefined, systemCatalog: undefined };
let requested: ReturnType<typeof resolveWebLocaleSelection> | undefined;
let pending = Promise.resolve();
let started = false;

async function activate(selection: ReturnType<typeof resolveWebLocaleSelection>): Promise<void> {
  let next = formattingOf(selection);
  try {
    await setLocale(selection.catalogLocale);
  } catch (error) {
    if (requested !== selection) return;
    console.warn("Could not load language", selection.catalogLocale, error);
    // A failed switch keeps the working catalog. On startup a stale cookie isn't a loaded catalog.
    if (started) return;
    await setLocale(DEFAULT_LOCALE);
    next = {
      locale: undefined,
      systemCatalog: selection.followsSystem ? DEFAULT_LOCALE : undefined,
    };
  }
  if (requested !== selection) return;
  started = true;
  applyFormatting(next);
}

function applyFormatting(next: Formatting) {
  if (formatting.locale === next.locale && formatting.systemCatalog === next.systemCatalog) return;
  formatting = next;
  for (const listener of listeners) listener();
}

function applyLanguageSetting(): void {
  // Not the regional locale: that decides formats, not the UI language.
  const selection = resolveWebLocaleSelection(
    getClientSettings().language,
    navigator.languages,
    window.desktopBridge?.getPreferredSystemLanguages(),
  );
  if (
    requested?.catalogLocale === selection.catalogLocale &&
    requested.formattingLocale === selection.formattingLocale &&
    requested.followsSystem === selection.followsSystem
  )
    return;
  requested = selection;
  pending = activate(selection);
}

export function startI18n(): void {
  // GT notifies the provider before setLocale resolves; the same catalog can also change region without notifying.
  onLocaleChange((locale) => {
    if (requested?.catalogLocale === locale) applyFormatting(formattingOf(requested));
  });
  subscribeClientSettings(applyLanguageSetting);
  window.addEventListener("languagechange", applyLanguageSetting);
  applyLanguageSetting();
}

export async function whenLocaleReady(): Promise<void> {
  // Settings hydration can supersede the initial selection while its catalog loads.
  let current;
  do {
    current = pending;
    await current;
  } while (current !== pending);
}

export function subscribeI18n(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * For plain numbers and numeric dates. With "system" on desktop it is the computer's region, whose
 * language can differ from the UI's.
 */
export function getFormattingLocale(): string | undefined {
  return formatting.systemCatalog === undefined ? formatting.locale : getRegionalLocale();
}

/** For formats that contain words: month and weekday names, or a compact "1.2M". */
export function getWordLocale(): string | undefined {
  const { systemCatalog } = formatting;
  if (systemCatalog === undefined) return formatting.locale;
  const regional = getRegionalLocale();
  if (regional === undefined) return undefined;
  let locale = wordLocales.get(systemCatalog);
  if (locale === undefined) {
    locale = localeWithRegion(systemCatalog, regional);
    wordLocales.set(systemCatalog, locale);
  }
  return locale;
}
