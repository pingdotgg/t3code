import { createElement, useEffect, useState, type ReactElement } from "react";
import { Platform } from "react-native";

import { markPerfProbe } from "./connection/app-state-wakeups";
import { startLaunchConnections } from "./connection/launch";
import { waitForLaunchDialDispatched } from "./connection/launch-dial-gate";

type AppModule = typeof import("./App");

// On Android (no native early-socket pre-connect), allow an in-flight plain-HTTP descriptor
// check + WebSocket bootstrap to finish before React locks the JS thread, bounded so offline
// launches still paint cached rows promptly.
const ANDROID_LAUNCH_DIAL_WAIT_MS = 320;

let app: ReactElement | null = null;
const appListeners = new Set<() => void>();

// Start SQLite boot snapshot, relay restore, early iPad thread open, and environment sockets
// before evaluating the UI bundle.
startLaunchConnections();

// Yield one macrotask so launch I/O dispatches before App's module graph evaluates, and wait
// briefly on Android for an in-flight descriptor check to dispatch /ws before React mounts.
setTimeout(() => {
  markPerfProbe("ui-modules-start");
  const readyApp = createElement((require("./App") as AppModule).default);
  markPerfProbe("modules-evaluated");
  waitForLaunchDialDispatched(Platform.OS === "android" ? ANDROID_LAUNCH_DIAL_WAIT_MS : 0, () => {
    app = readyApp;
    for (const notify of appListeners) notify();
  });
}, 0);

/**
 * Registered while the bundle runs, as native requires. Mounts `<App />` directly without
 * `startTransition` now that bundled i18n catalogs and boot preferences resolve synchronously.
 */
export function AppRoot() {
  const [shown, setShown] = useState(app);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- App evaluates on the next task after launch connections start
  useEffect(() => {
    // Fast Refresh re-runs this module with an empty `app` until its timer runs; keep the shown tree.
    const show = () => setShown((current) => app ?? current);
    show();
    appListeners.add(show);
    return () => {
      appListeners.delete(show);
    };
  }, []);
  return shown;
}
