import { browserZoomFactor, type GhosttyHost } from "@t3tools/terminal-ghostty/host";
import { msg } from "gt-i18n";

import { messagesFor } from "../../i18n/messages.ts";
import { desktopBridge } from "../../lib/desktop.ts";
import { isPressMove } from "../../lib/pressPointer.ts";

/**
 * One surface's host: its accessible names follow the locale it was last given.
 * Linux can turn off middle-click PRIMARY paste; only the desktop app can read that setting.
 */
export const makeTerminalHost = (initialLocale: string | undefined) => {
  let locale = initialLocale;
  const listeners = new Set<() => void>();
  const host: Partial<GhosttyHost> = {
    labels: () => {
      const m = messagesFor(locale);
      return { input: m(msg("Terminal input")), scrollback: m(msg("Terminal scrollback")) };
    },
    subscribeLabels: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    primaryPasteEnabled: () => desktopBridge?.getPrimaryPasteEnabled?.() !== false,
    // Chromium scales a wheel notch's legacy delta by page zoom, which mouse reports count by.
    windowZoomFactor: () => desktopBridge?.getWindowZoomFactor?.() ?? browserZoomFactor(),
    isPressMove,
  };
  const setLocale = (next: string) => {
    if (next === locale) return;
    locale = next;
    for (const listener of listeners) listener();
  };
  return { host, setLocale, locale: () => locale };
};
