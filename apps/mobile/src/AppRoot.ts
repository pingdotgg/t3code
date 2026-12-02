import { createElement, useEffect, useState, type ReactElement } from "react";

import { markPerfProbe } from "./connection/app-state-wakeups";
import { startLaunchConnections } from "./connection/launch";

type AppModule = typeof import("./App");

let app: ReactElement | null = null;
const appListeners = new Set<() => void>();

// Start SQLite boot snapshot, relay restore, early iPad thread open, and environment sockets
// before evaluating the UI bundle.
startLaunchConnections();

// Yield one macrotask so launch I/O dispatches before App's module graph evaluates, and one more
// after evaluation so completed descriptor checks can open the WebSocket before React mounts.
setTimeout(() => {
  markPerfProbe("ui-modules-start");
  app = createElement((require("./App") as AppModule).default);
  markPerfProbe("modules-evaluated");
  setTimeout(() => {
    for (const notify of appListeners) notify();
  }, 0);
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
