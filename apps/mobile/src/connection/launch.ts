import { restoreRelaySession } from "../features/cloud/relaySessionRestore";
import { perfProbe } from "../features/development/perf-probe-hooks";
import { readLaunchLink } from "../features/layout/workspace/workspace-selection-store";
import { appAtomRegistry } from "../state/atom-registry";
import { shellCachesReadAtom } from "../state/shell";

// index.ts imports this before the UI modules, so the saved environments load and start to
// connect before those modules evaluate, not after the first render. The splash screen reads
// this atom for the app's lifetime too, so the mount adds no work and is never released.
perfProbe?.mark("connections-start");
// Before the registry starts, so relay environments connect without waiting for Clerk.
restoreRelaySession();
appAtomRegistry.mount(shellCachesReadAtom);
// The navigation tree waits for this answer, so it is asked for now, not at the first render.
void readLaunchLink().catch(() => undefined);

// The UI modules hold the JS thread while they evaluate, so they load one task after the
// launch requests above are made, not in the same one. A timer calls `run`: a promise would
// swallow an error it throws, which must stay fatal like one thrown while the bundle loads.
export function afterConnectionsStart(run: () => void): void {
  setTimeout(run, 0);
}
