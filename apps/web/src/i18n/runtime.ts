import { onLocaleChange, setLocale } from "gt-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { timestampLocale } from "../timestampFormat";
import { DEFAULT_LOCALE, resolveWebLocaleSelection } from "./locales";

type FormatLocales = Pick<
  ReturnType<typeof resolveWebLocaleSelection>,
  "formattingLocale" | "wordLocale"
>;

const listeners = new Set<() => void>();
let formattingLocale: string | undefined;
let wordLocale: string | undefined;
let requested: ReturnType<typeof resolveWebLocaleSelection> | undefined;
let pending = Promise.resolve();
let started = false;

async function activate(selection: ReturnType<typeof resolveWebLocaleSelection>): Promise<void> {
  let next: FormatLocales = selection;
  try {
    await setLocale(selection.catalogLocale);
  } catch (error) {
    if (requested !== selection) return;
    console.warn("Could not load language", selection.catalogLocale, error);
    // A failed switch keeps the working catalog. On startup a stale cookie isn't a loaded catalog.
    if (started) return;
    await setLocale(DEFAULT_LOCALE);
    next = { formattingLocale: undefined, wordLocale: undefined };
  }
  if (requested !== selection) return;
  started = true;
  applyFormatting(next);
}

function applyFormatting(next: FormatLocales) {
  if (formattingLocale === next.formattingLocale && wordLocale === next.wordLocale) return;
  formattingLocale = next.formattingLocale;
  wordLocale = next.wordLocale;
  for (const listener of listeners) listener();
}

function applyLanguageSetting(): void {
  // timestampLocale is the desktop's region, not the UI language: it only decides formatting.
  const selection = resolveWebLocaleSelection(
    getClientSettings().language,
    navigator.languages,
    window.desktopBridge?.getPreferredSystemLanguages(),
    timestampLocale,
  );
  if (
    requested?.catalogLocale === selection.catalogLocale &&
    requested.formattingLocale === selection.formattingLocale
  )
    return;
  requested = selection;
  pending = activate(selection);
}

export function startI18n(): void {
  // GT notifies the provider before setLocale resolves; the same catalog can also change region without notifying.
  onLocaleChange((locale) => {
    if (requested?.catalogLocale === locale) applyFormatting(requested);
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

/** For plain numbers and numeric dates. Its language can differ from the UI's. */
export function getFormattingLocale(): string | undefined {
  return formattingLocale;
}

/** For formats that contain words, such as month and weekday names or "1.2M". */
export function getWordLocale(): string | undefined {
  return wordLocale;
}
