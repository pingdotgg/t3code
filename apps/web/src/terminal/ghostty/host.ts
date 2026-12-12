import type { GhosttyHost } from "@t3tools/terminal-ghostty/host";
import { msg, onCurrentMessagesChange } from "gt-react";

import { isMonospaceFamily } from "../../appearanceFonts";
import { m } from "../../i18n/messages";
import { SELECTION_MULTI_CLICK_INTERVAL_MS } from "../../lib/selectionActions";
import { observeResize } from "../../lib/observeResize";

/** The web app's translations, resize batching and font probe, for every surface it creates. */
export const webGhosttyHost: GhosttyHost = {
  observeResize: (element, callback) => observeResize(element, () => callback()),
  isMonospaceFamily,
  labels: () => ({
    input: m(msg("Terminal input")),
    scrollback: m(msg("Terminal scrollback")),
  }),
  subscribeLabels: onCurrentMessagesChange,
  selectionMultiClickIntervalMs: SELECTION_MULTI_CLICK_INTERVAL_MS,
  primaryPasteEnabled: () => window.desktopBridge?.getPrimaryPasteEnabled?.() !== false,
};
