import { appThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import {
  createThreadVisitTracker,
  createWakeAwareShellAtom,
} from "@t3tools/client-runtime/state/thread-visits";
import * as Atom from "effect/reactivity/Atom";

import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { environmentCatalog } from "./environments.ts";
import { environmentThreadShells, threadEnvironment } from "./threads.ts";

// The thread stays mounted in the background, where a result that lands is still unread.
const viewingAtom = Atom.make((get) => {
  const isViewed = () => currentAppState() === "active";
  get.addFinalizer(onAppStateChange(() => get.setSelf(isViewed())));
  return isViewed();
}).pipe(Atom.withLabel("nitro:app-viewed"));

/** While mounted, records the open, then marks each result read as it lands. */
export const threadVisitTracker = createThreadVisitTracker({
  threadOpens: appThreadOpens,
  threadShellAtom: createWakeAwareShellAtom(environmentThreadShells.threadShellAtom),
  sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
  visit: threadEnvironment.visit,
  viewingAtom,
});
