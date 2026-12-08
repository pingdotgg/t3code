import { getCurrentMessages, mFallback, type M } from "gt-react-native";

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

/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (alerts, stores, notifications). Components use `useMessages()` so they re-render on a switch.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => (getCurrentMessages() ?? mFallback)(message, values)) as M;
