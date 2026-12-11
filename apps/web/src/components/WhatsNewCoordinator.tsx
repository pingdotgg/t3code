import { useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { decideWhatsNewLaunch, decideWhatsNewOpen } from "@t3tools/shared/whatsNew";
import * as Schema from "effect/Schema";
import { lazy, Suspense, useEffect } from "react";

import { APP_VERSION, WHATS_NEW_URL } from "~/branding";
import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { readLocalStorageValue } from "~/hooks/useLocalStorage";
import { useQuietThreadShell } from "~/state/entities";
import {
  fetchWhatsNewManifest,
  markWhatsNewSeen,
  openWhatsNewDialog,
  readWhatsNewLastSeen,
  setPendingWhatsNew,
  useWhatsNewPolicy,
  WHATS_NEW_AFTER_UPDATES_KEY,
  WHATS_NEW_EXISTING_INSTALL,
  WHATS_NEW_SURFACE,
  whatsNewDialogAtom,
  whatsNewPendingAtom,
} from "~/whatsNew";

const LazyWhatsNewDialog = lazy(() =>
  import("./WhatsNewDialog").then((module) => ({ default: module.WhatsNewDialog })),
);

// keepMounted popups (and the narrow-window sidebar sheet) stay in the DOM while closed.
const OPEN_POPUP_SELECTOR = [
  "dialog-popup",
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
  const policy = useWhatsNewPolicy();
  const routeThreadRef = useThreadRouteRef();
  const routeThread = useQuietThreadShell(routeThreadRef);
  const thread =
    routeThreadRef === null
      ? "none"
      : routeThread === null
        ? "loading"
        : threadRuntimeIsActive(routeThread.runtime)
          ? "busy"
          : "idle";
  const pending = useAtomValue(whatsNewPendingAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads stored versions and fetches the manifest once per launch
  useEffect(() => {
    if (WHATS_NEW_URL === null || !policy.known || policy.off) return;
    const lastSeen = readWhatsNewLastSeen();
    if (lastSeen === null && !WHATS_NEW_EXISTING_INSTALL) {
      markWhatsNewSeen();
      return;
    }
    if (!readAfterUpdates()) return;
    let cancelled = false;
    void fetchWhatsNewManifest(WHATS_NEW_URL).then((manifest) => {
      if (cancelled) return;
      const decision = decideWhatsNewLaunch({
        lastSeen,
        existingInstall: WHATS_NEW_EXISTING_INSTALL,
        current: APP_VERSION,
        manifest,
        surface: WHATS_NEW_SURFACE,
      });
      if (decision.kind === "show" && manifest) {
        setPendingWhatsNew({ ...decision.selection, releasesUrl: manifest.releasesUrl });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [policy.known, policy.off]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-decides on window focus, page visibility, popups, and other tabs' storage writes
  useEffect(() => {
    if (pending === null) return;
    const tryOpen = () => {
      const decision = decideWhatsNewOpen({
        enabled: !policy.off && readAfterUpdates(),
        lastSeen: readWhatsNewLastSeen(),
        current: APP_VERSION,
        appFocused: document.visibilityState === "visible" && document.hasFocus(),
        // The dialog itself may still be loading, so its atom counts before its popup mounts.
        popupOpen: request !== null || document.querySelector(OPEN_POPUP_SELECTOR) !== null,
        thread,
      });
      if (decision === "wait") return;
      setPendingWhatsNew(null);
      if (decision === "drop") return;
      markWhatsNewSeen();
      openWhatsNewDialog(pending);
    };
    tryOpen();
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
      window.removeEventListener("focus", tryOpen);
      window.removeEventListener("storage", tryOpen);
      document.removeEventListener("visibilitychange", tryOpen);
      portals.disconnect();
      retained.disconnect();
    };
  }, [pending, request, thread, policy.off]);

  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhatsNewDialog request={request} />
    </Suspense>
  );
}
