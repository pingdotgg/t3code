import { browserZoomFactor, type GhosttyHost } from "@t3tools/terminal-ghostty/host";
import { getLocale, getMessages, type M, mSource, msg, onLocaleChange } from "gt-react";

import { isMonospaceFamily } from "../../appearanceFonts";
import { SELECTION_MULTI_CLICK_INTERVAL_MS } from "../../lib/selectionActions";
import { observeResize } from "../../lib/observeResize";
import { isPressMove } from "../../lib/pressPointer";

type TerminalLabels = ReturnType<GhosttyHost["labels"]>;

const terminalLabels = (resolve: M): TerminalLabels => ({
  input: resolve(msg("Terminal input")),
  scrollback: resolve(msg("Terminal scrollback")),
});

// Labels are read synchronously, so the active locale's labels are kept here once loaded.
let loadedLabels: { readonly locale: string; readonly labels: TerminalLabels } | null = null;

function subscribeLabels(listener: () => void): () => void {
  const refresh = async () => {
    const locale = getLocale();
    const next = await getMessages();
    if (locale !== getLocale()) return;
    loadedLabels = { locale, labels: terminalLabels(next) };
    listener();
  };
  void refresh();
  return onLocaleChange(() => void refresh());
}

/** The web app's translations, resize batching and font probe, for every surface it creates. */
export const webGhosttyHost: GhosttyHost = {
  observeResize: (element, callback) => observeResize(element, () => callback()),
  isMonospaceFamily,
  labels: () =>
    loadedLabels?.locale === getLocale() ? loadedLabels.labels : terminalLabels(mSource),
  subscribeLabels,
  selectionMultiClickIntervalMs: SELECTION_MULTI_CLICK_INTERVAL_MS,
  primaryPasteEnabled: () => window.desktopBridge?.getPrimaryPasteEnabled?.() !== false,
  windowZoomFactor: () => window.desktopBridge?.getWindowZoomFactor() ?? browserZoomFactor(),
  isPressMove,
};
