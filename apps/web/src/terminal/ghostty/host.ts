import type { GhosttyHost } from "@t3tools/terminal-ghostty/host";
import { getLocale, getMessages, type M, mSource, msg, onLocaleChange } from "gt-react";

import { isMonospaceFamily } from "../../appearanceFonts";
import { SELECTION_MULTI_CLICK_INTERVAL_MS } from "../../lib/selectionActions";
import { observeResize } from "../../lib/observeResize";

// Labels are read synchronously, so the active catalog is kept here once it has loaded.
let labelMessages: M = mSource;

function subscribeLabels(listener: () => void): () => void {
  const refresh = async () => {
    const locale = getLocale();
    const next = await getMessages();
    if (locale !== getLocale()) return;
    labelMessages = next;
    listener();
  };
  void refresh();
  return onLocaleChange(() => void refresh());
}

/** The web app's translations, resize batching and font probe, for every surface it creates. */
export const webGhosttyHost: GhosttyHost = {
  observeResize: (element, callback) => observeResize(element, () => callback()),
  isMonospaceFamily,
  labels: () => ({
    input: labelMessages(msg("Terminal input")),
    scrollback: labelMessages(msg("Terminal scrollback")),
  }),
  subscribeLabels,
  selectionMultiClickIntervalMs: SELECTION_MULTI_CLICK_INTERVAL_MS,
  primaryPasteEnabled: () => window.desktopBridge?.getPrimaryPasteEnabled?.() !== false,
};
