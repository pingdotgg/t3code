import { mSource, type M, type Msg } from "gt-react";

import { DEFAULT_LOCALE } from "./locales";

export type MessageResolver = M;

/** `T` as a constant table holds it: its `label` is still a `msg()` message for `m()` to resolve. */
export type Unresolved<T> = T extends unknown
  ? Omit<T, "label"> & { readonly label: string | Msg }
  : never;

let activeLocale = DEFAULT_LOCALE;

/** The runtime calls this once the locale's catalog is loaded, before React renders it. */
export function setActiveLocale(locale: string): void {
  activeLocale = locale;
}

/** The UI language for Intl formatting outside React; components use GT's `useLocale()`. */
export function getActiveLocale(): string {
  return activeLocale;
}

let currentMessages: M | undefined;
const messagesListeners = new Set<() => void>();

/** `CurrentMessages` hands over the provider's resolver in the commit that shows its language. */
export function setCurrentMessages(resolve: M | undefined): void {
  if (currentMessages === resolve) return;
  currentMessages = resolve;
  for (const listener of messagesListeners) listener();
}

/** Runs `listener` after the language on screen changes, for text set outside React. */
export function onCurrentMessagesChange(listener: () => void): () => void {
  messagesListeners.add(listener);
  return () => {
    messagesListeners.delete(listener);
  };
}

/**
 * Resolves a `msg()` message in the language on screen, at call time. For code outside React
 * (toasts, stores, announcements). Components use `useMessages()` so they re-render on a switch;
 * text set outside React is set again in an `onCurrentMessagesChange()` listener.
 * English when no I18nProvider is mounted, which is also all a unit test without one gets.
 */
export const m = ((message, values) => (currentMessages ?? mSource)(message, values)) as M;
