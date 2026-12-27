import { appThreadOpens } from "@t3tools/client-runtime/state/thread-search";
import {
  createThreadVisitTracker,
  createWakeAwareShellAtom,
} from "@t3tools/client-runtime/state/thread-visits";
import * as Atom from "effect/reactivity/Atom";

import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";
import { environmentCatalog } from "./environments.ts";
import { environmentThreadDetails, environmentThreadShells, threadEnvironment } from "./threads.ts";

const wakeAwareShellAtom = createWakeAwareShellAtom(
  environmentThreadShells.threadShellAtom,
  environmentThreadDetails.stateAtom,
);

interface ScreenFocus {
  readonly isFocused: () => boolean;
  readonly addListener: (type: "focus" | "blur", listener: () => void) => () => void;
}

/**
 * One screen's tracker. While mounted, it records the open, then marks each result read as it
 * lands. The screen stays mounted in the background and under other screens, where a result is
 * still unread, so the tracker hears of a blur itself instead of waiting to be unmounted.
 */
export function createScreenVisitTracker(screen: ScreenFocus) {
  return createThreadVisitTracker({
    threadOpens: appThreadOpens,
    threadShellAtom: wakeAwareShellAtom,
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit: threadEnvironment.visit,
    visitWhileStreaming: false,
    viewingAtom: Atom.make((get) => {
      const isViewed = () => screen.isFocused() && currentAppState() === "active";
      const update = () => get.setSelf(isViewed());
      get.addFinalizer(onAppStateChange(update));
      get.addFinalizer(screen.addListener("focus", update));
      get.addFinalizer(screen.addListener("blur", update));
      return isViewed();
    }).pipe(Atom.withLabel("nitro:thread-viewed")),
  });
}
