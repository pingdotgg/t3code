import type { M } from "gt-react-native";

import { DEFAULT_LOCALE } from "./locales";

export type MessageResolver = M;

let activeLocale = DEFAULT_LOCALE;
const activeLocaleListeners = new Set<() => void>();

/** I18nProvider calls this once the displayed locale commits. */
export function setActiveLocale(locale: string): void {
  if (locale === activeLocale) return;
  activeLocale = locale;
  for (const listener of activeLocaleListeners) listener();
}

/** The language on screen, for text written outside the app such as relay pushes. */
export function getActiveLocale(): string {
  return activeLocale;
}

export function subscribeActiveLocale(listener: () => void): () => void {
  activeLocaleListeners.add(listener);
  return () => activeLocaleListeners.delete(listener);
}
