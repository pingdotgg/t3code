import { secondTick } from "@t3tools/client-runtime/clock";
import { use, useSyncExternalStore } from "react";

import { useAppActive } from "../../lib/appState";
import { useIsFocusedWhile } from "../../lib/useIsFocusedWhile";
import { usePaneRole } from "../../components/ui/Pane";
import { NativeWorkspaceTabActivityContext } from "../../native/v5-workspace-context";

const subscribeNever = () => () => undefined;
const readNow = (nowMs: number) => nowMs;

/** Epoch ms of the shared second tick while visible; see useVisibleSecondClockValue. */
export function useVisibleSecondClock(enabled: boolean): number {
  return useVisibleSecondClockValue(enabled, readNow);
}

/**
 * Retained routes stay mounted when hidden, so an ungated tick would keep
 * re-rendering them. Every visible label shares one module-level tick and
 * re-renders only when `read` of it changes, so a label showing minutes
 * renders once a minute.
 */
export function useVisibleSecondClockValue<A>(enabled: boolean, read: (nowMs: number) => A): A {
  // The sidebar's route stays unfocused under the page beside it.
  const inSidebar = usePaneRole() === "sidebar";
  const appActive = useAppActive();
  // A hidden Android tab keeps its routes mounted and focused.
  const tabActive = use(NativeWorkspaceTabActivityContext)?.active ?? true;
  const focused = useIsFocusedWhile(enabled && !inSidebar && appActive && tabActive);
  const ticking = enabled && (focused || inSidebar) && appActive && tabActive;
  // While paused the snapshot still reads the shared tick, so resuming shows
  // the current second rather than the one the clock stopped on.
  const getSnapshot = () => read(secondTick.getSnapshot());
  return useSyncExternalStore(
    ticking ? secondTick.subscribe : subscribeNever,
    getSnapshot,
    getSnapshot,
  );
}
