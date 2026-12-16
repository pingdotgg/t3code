import { onLocaleChange, setLocale } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { initializeI18n } from "./initializeI18n";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";

export interface I18nSnapshot {
  readonly locale: string;
  readonly formattingLocale: string | undefined;
}

const listeners = new Set<() => void>();
let activeLocale = DEFAULT_LOCALE;
let formattingLocale: string | undefined;
let requested: ReturnType<typeof resolveWebLocaleSelection> | undefined;
let pending = Promise.resolve();
let started = false;

async function activate(selection: ReturnType<typeof resolveWebLocaleSelection>): Promise<void> {
  let next = selection.formattingLocale;
  let locale = selection.catalogLocale;
  try {
    await setLocale(selection.catalogLocale);
  } catch (error) {
    if (requested !== selection) return;
    console.warn("Could not load language", selection.catalogLocale, error);
    // A failed switch keeps the working catalog. On startup a stale cookie isn't a loaded catalog.
    if (started) return;
    await setLocale(DEFAULT_LOCALE);
    next = undefined;
    locale = DEFAULT_LOCALE;
  }
  if (requested !== selection) return;
  started = true;
  activeLocale = locale;
  if (typeof document !== "undefined") document.documentElement.lang = locale;
  applyFormatting(next);
}

function applyFormatting(next: string | undefined) {
  if (formattingLocale === next) return;
  formattingLocale = next;
  for (const listener of listeners) listener();
}

function applyLanguageSetting(): void {
  // Not desktopBridge.getSystemLocale(): that is the regional/time locale, not the UI language.
  const language = getClientSettings().uiLanguage === "zh-CN" ? "zh" : "en";
  const selection = resolveWebLocaleSelection(language, navigator.languages);
  if (
    requested?.catalogLocale === selection.catalogLocale &&
    requested.formattingLocale === selection.formattingLocale
  )
    return;
  requested = selection;
  pending = activate(selection);
}

export function startI18n(): void {
  initializeI18n();
  // GT notifies the provider before setLocale resolves; the same catalog can also change region without notifying.
  onLocaleChange((locale) => {
    if (requested?.catalogLocale === locale) applyFormatting(requested.formattingLocale);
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

export function getI18nSnapshot(): I18nSnapshot {
  return { locale: activeLocale, formattingLocale };
}

export function getFormattingLocale(): string | undefined {
  return formattingLocale;
}
