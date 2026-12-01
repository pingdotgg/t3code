import { createElement, startTransition, useEffect, useState, type ReactElement } from "react";

import { afterConnectionsStart } from "./connection/launch";
import { perfProbe } from "./features/development/perf-probe-hooks";

type AppModule = typeof import("./App");

let app: ReactElement | null = null;
const appListeners = new Set<() => void>();

// The UI modules load in a later task than the bundle, after the saved environments have sent
// their first requests. Loaded with the bundle, their evaluation would hold the storage answers
// those requests wait for.
afterConnectionsStart(() => {
  perfProbe?.mark("ui-modules-start");
  app = createElement((require("./App") as AppModule).default);
  // Every module the first screen needs has run by here; what follows is the first render.
  perfProbe?.mark("modules-evaluated");
  for (const notify of appListeners) notify();
});

/** Registered while the bundle runs, as native requires. Renders nothing until App has loaded. */
export function AppRoot() {
  const [shown, setShown] = useState(app);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- App loads in a later task than this first render
  useEffect(() => {
    // A transition yields while GTProvider suspends on its catalog; a committed fallback reveals
    // the tree in a retry that restarts on every launch update for about 280 ms. Fast Refresh
    // runs this module again and empties `app` until its timer runs, so keep the shown tree.
    const show = () => startTransition(() => setShown((current) => app ?? current));
    show();
    appListeners.add(show);
    return () => {
      appListeners.delete(show);
    };
  }, []);
  return shown;
}
