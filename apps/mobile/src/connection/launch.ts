import { perfProbe } from "../features/development/perf-probe-hooks";
import { readLaunchLink } from "../features/layout/workspace/workspace-selection-store";
import { appAtomRegistry } from "../state/atom-registry";
import { shellCachesReadAtom } from "../state/shell";
import { environmentCatalog } from "./catalog";

// Storage answers in a fraction of this. The limit covers a locked device, where startup storage
// stays unreadable, and a storage failure.
const CONNECTIONS_START_WAIT_MS = 150;

// index.ts imports this before the UI modules, so the saved environments load and start to
// connect before those modules evaluate, not after the first render. The splash screen reads
// this atom for the app's lifetime too, so the mount adds no work and is never released.
perfProbe?.mark("connections-start");
appAtomRegistry.mount(shellCachesReadAtom);
// The navigation tree waits for this answer, so it is asked for now, not at the first render.
void readLaunchLink().catch(() => undefined);

function whenCatalogLoaded(onLoaded: () => void): void {
  if (appAtomRegistry.get(environmentCatalog.catalogValueAtom).isReady) {
    onLoaded();
    return;
  }
  const unsubscribe = appAtomRegistry.subscribe(environmentCatalog.catalogValueAtom, (catalog) => {
    if (!catalog.isReady) return;
    unsubscribe();
    onLoaded();
  });
}

// Calls `run` once the saved environments have started to connect, or after the wait limit. Each
// storage read before the first request needs a turn of the event loop, so work that holds the
// JS thread goes in `run`. A timer calls `run`: a promise would swallow an error it throws,
// which must stay fatal like one thrown while the bundle loads.
export function afterConnectionsStart(run: () => void): void {
  let ran = false;
  const runOnce = () => {
    if (ran) return;
    ran = true;
    run();
  };
  const limit = setTimeout(runOnce, CONNECTIONS_START_WAIT_MS);
  whenCatalogLoaded(() => {
    perfProbe?.mark("catalog-loaded");
    clearTimeout(limit);
    // The environments start to connect before the catalog reports ready. One more turn lets
    // the work they have queued run before `run` holds the thread.
    setTimeout(runOnce, 0);
  });
}
