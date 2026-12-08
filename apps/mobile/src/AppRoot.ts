import { createElement, useEffect, useState, type ReactElement } from "react";

import { startLaunchConnections } from "./connection/launch";

type AppModule = typeof import("./App");

let app: ReactElement | null = null;
const appListeners = new Set<() => void>();

// Saved environments start to connect before the UI modules evaluate.
startLaunchConnections();

// Yield one macrotask so launch I/O dispatches before App's module graph evaluates.
setTimeout(() => {
  app = createElement((require("./App") as AppModule).default);
  for (const notify of appListeners) notify();
}, 0);

/** The registered root. Renders nothing until `App` has evaluated, then renders `<App />`. */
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
