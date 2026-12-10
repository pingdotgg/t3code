import { useAtomValue } from "@effect/atom-react";
import { threadRuntimeIsActive } from "@t3tools/client-runtime/state/shell";
import { decideWhatsNewLaunch } from "@t3tools/shared/whatsNew";
import * as Schema from "effect/Schema";
import { lazy, Suspense, useEffect, useState } from "react";

import { APP_VERSION, WHATS_NEW_URL } from "~/branding";
import { useThreadRouteRef } from "~/hooks/useThreadRouteTarget";
import { readLocalStorageValue } from "~/hooks/useLocalStorage";
import { useQuietThreadShell, useServerConfigs } from "~/state/entities";
import { usePrimaryEnvironmentId } from "~/state/environments";
import {
  fetchWhatsNewManifest,
  markWhatsNewSeen,
  openWhatsNewDialog,
  readWhatsNewLastSeen,
  WHATS_NEW_AFTER_UPDATES_KEY,
  WHATS_NEW_SURFACE,
  whatsNewDialogAtom,
  type WhatsNewDialogRequest,
} from "~/whatsNew";

const LazyWhatsNewDialog = lazy(() =>
  import("./WhatsNewDialog").then((module) => ({ default: module.WhatsNewDialog })),
);

const OPEN_POPUP_SELECTOR = [
  "dialog-popup",
  "alert-dialog-popup",
  "command-dialog-popup",
  "sheet-popup",
  "menu-popup",
  "popover-popup",
  "select-popup",
  "combobox-popup",
]
  .map((slot) => `[data-slot="${slot}"]`)
  .join(",");

/**
 * Shows what changed once per version after an update. Waits until the window is visible and
 * focused, nothing else is open, and the thread on screen is not mid-turn.
 */
export function WhatsNewCoordinator() {
  const request = useAtomValue(whatsNewDialogAtom);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  // An administrator who turns updates off also turns this fetch off, so wait for the policy.
  const primaryConfig =
    primaryEnvironmentId === null ? null : serverConfigs.get(primaryEnvironmentId);
  const policyKnown = primaryConfig !== undefined;
  const updatesOff = primaryConfig?.managedPolicy?.limits?.updates?.mode === "off";
  const routeThreadRef = useThreadRouteRef();
  const routeThread = useQuietThreadShell(routeThreadRef);
  const midTurn = threadRuntimeIsActive(routeThread?.runtime);
  const [pending, setPending] = useState<WhatsNewDialogRequest | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads stored versions and fetches the manifest once per launch
  useEffect(() => {
    if (WHATS_NEW_URL === null || !policyKnown || updatesOff) return;
    const lastSeen = readWhatsNewLastSeen();
    if (lastSeen === null) {
      markWhatsNewSeen();
      return;
    }
    if (!readLocalStorageValue(WHATS_NEW_AFTER_UPDATES_KEY, true, Schema.Boolean)) return;
    let cancelled = false;
    void fetchWhatsNewManifest(WHATS_NEW_URL).then((manifest) => {
      if (cancelled) return;
      const decision = decideWhatsNewLaunch({
        lastSeen,
        current: APP_VERSION,
        manifest,
        surface: WHATS_NEW_SURFACE,
      });
      if (decision.kind === "show" && manifest) {
        setPending({ ...decision.selection, releasesUrl: manifest.releasesUrl });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [policyKnown, updatesOff]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits on window focus, page visibility, and other popups closing
  useEffect(() => {
    if (pending === null || midTurn) return;
    const tryOpen = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      if (document.querySelector(OPEN_POPUP_SELECTOR)) return;
      markWhatsNewSeen();
      openWhatsNewDialog(pending);
      setPending(null);
    };
    tryOpen();
    window.addEventListener("focus", tryOpen);
    document.addEventListener("visibilitychange", tryOpen);
    // Popups mount and unmount portals as children of <body>.
    const observer = new MutationObserver(tryOpen);
    observer.observe(document.body, { childList: true });
    return () => {
      window.removeEventListener("focus", tryOpen);
      document.removeEventListener("visibilitychange", tryOpen);
      observer.disconnect();
    };
  }, [pending, midTurn]);

  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyWhatsNewDialog request={request} />
    </Suspense>
  );
}
