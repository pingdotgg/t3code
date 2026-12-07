import { createContext, use } from "react";

import { DEFAULT_LOCALE } from "./locales";

export const FormattingLocaleContext = createContext(DEFAULT_LOCALE);

export function useFormattingLocale(): string {
  return use(FormattingLocaleContext);
}

let displayedFormattingLocale: string = DEFAULT_LOCALE;

/** Written by I18nProvider once the language is on screen. */
export function setDisplayedFormattingLocale(locale: string): void {
  displayedFormattingLocale = locale;
}

/** Non-hook snapshot of `useFormattingLocale()` for code outside React (link handlers, alerts). */
export function currentFormattingLocale(): string {
  return displayedFormattingLocale;
}
