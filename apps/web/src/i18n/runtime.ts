import { DEFAULT_LOCALE } from "./locales";

/** Undefined formats dates and numbers for the browser's own English region, such as en-GB. */
export function getFormattingLocale(): string | undefined {
  return /^en(?:-|$)/i.test(navigator.languages[0] ?? "") ? undefined : DEFAULT_LOCALE;
}
