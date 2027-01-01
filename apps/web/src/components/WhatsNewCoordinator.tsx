import { useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import * as Schema from "effect/Schema";
import { lazy, Suspense, useEffect } from "react";

import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { readLocalStorageValue, subscribeLocalStorageKey } from "~/hooks/useLocalStorage";
import { useQuietThreadShell } from "~/state/entities";
import { hadPersistedUiState } from "~/uiStateStore";
import {
  closeWhatsNewDialog,
  readWhatsNewLastSeen,
  useWhatsNewAllowed,
  WHATS_NEW_AFTER_UPDATES_KEY,
  whatsNew,
  whatsNewDialogAtom,
} from "~/whatsNew";
import {
  isRecentThreadSwitcherOpen,
  subscribeToRecentThreadSwitcherOpen,
} from "./recentThreads/recentThreadVisitsStore";

const LazyWhatsNewDialog = lazy(() =>
  import("./WhatsNewDialog").then((module) => ({ default: module.WhatsNewDialog })),
);

// keepMounted popups (and the narrow-window sidebar sheet) stay in the DOM while closed.
const OPEN_POPUP_SELECTOR = [
  "dialog-popup",
  "media-dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "sheet-popup",
  "menu-popup",
  "popover-popup",
  "select-popup",
  "combobox-popup",
  "autocomplete-popup",
]
  .map((slot) => `[data-slot="${slot}"]`)
  .concat('[data-slot="sidebar"][data-mobile="true"]')
  .map((selector) => `${selector}:is([data-open],[data-ending-style])`)
  .concat('[data-context-menu="true"]')
  .join(",");

const readAfterUpdates = () =>
  readLocalStorageValue(WHATS_NEW_AFTER_UPDATES_KEY, true, Schema.Boolean);

/**
 * Shows what changed once per version after an update. Waits until the window is visible and
 * focused, nothing else is open, and the thread on screen is loaded and not mid-turn.
 */
export function WhatsNewCoordinator() {
  const request = useAtomValue(whatsNewDialogAtom);
  const allowed = useWhatsNewAllowed();
  const routeThreadRef = useThreadRouteRef();
  const routeThread = useQuietThreadShell(routeThreadRef);
  const busy =
    routeThreadRef !== null && (routeThread === null || threadRuntimeIsActive(routeThread.runtime));
  const pending = useAtomValue(whatsNew.pendingAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads stored versions and fetches the manifest once per launch
  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    void whatsNew.check(
      {
        lastSeenAppVersion: readWhatsNewLastSeen(),
        existingInstall: hadPersistedUiState,
        enabled: readAfterUpdates(),
      },
      controller.signal,
    );
    return () => controller.abort();
  }, [allowed]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-decides on window focus, page visibility, popups, and other tabs' storage writes
  useEffect(() => {
    if (pending === null) return;
    const tryOpen = () => {
      const enabled = allowed && readAfterUpdates();
      // Let Settings merge newly published notes before another tab clears the old queue.
      if (enabled && request && request.entries !== pending.entries) return;
      const changed = enabled && whatsNew.discardSeen(readWhatsNewLastSeen());
      if ((!enabled || changed) && request?.entries === pending.entries) closeWhatsNewDialog();
      if (changed) return;
      whatsNew.presentPending(
        enabled,
        busy ||
          request !== null ||
          document.visibilityState !== "visible" ||
          !document.hasFocus() ||
          isRecentThreadSwitcherOpen() ||
          document.querySelector(OPEN_POPUP_SELECTOR) !== null,
      );
    };
    tryOpen();
    const unsubscribe = subscribeLocalStorageKey(WHATS_NEW_AFTER_UPDATES_KEY, tryOpen);
    const unsubscribeSwitcher = subscribeToRecentThreadSwitcherOpen(tryOpen);
    window.addEventListener("focus", tryOpen);
    window.addEventListener("storage", tryOpen);
    document.addEventListener("visibilitychange", tryOpen);
    // Popups mount portals under <body>; retained ones flip data-open in place.
    const portals = new MutationObserver(tryOpen);
    portals.observe(document.body, { childList: true });
    const retained = new MutationObserver(tryOpen);
    retained.observe(document.body, {
      subtree: true,
      attributeFilter: ["data-open", "data-ending-style"],
    });
    return () => {
      unsubscribe();
      unsubscribeSwitcher();
      window.removeEventListener("focus", tryOpen);
      window.removeEventListener("storage", tryOpen);
      document.removeEventListener("visibilitychange", tryOpen);
      portals.disconnect();
      retained.disconnect();
    };
  }, [pending, request, busy, allowed]);

  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhatsNewDialog request={request} />
    </Suspense>
  );
}
