import { useClerk } from "@clerk/react";
import { useSyncExternalStore } from "react";

// The bound Clerk's own script loaders had before the `@clerk/shared` patch let a late script
// still finish loading.
const CLERK_SCRIPT_DEADLINE_MS = 15_000;

let deadlineStarted = false;
let scriptsOverdue = false;
const overdueListeners = new Set<() => void>();

function setScriptsOverdue(overdue: boolean) {
  scriptsOverdue = overdue;
  for (const listener of overdueListeners) listener();
}

/**
 * Starts the one deadline for this page's Clerk scripts; later calls do nothing. `scriptsArrived`
 * says whether every script the shell loads has run. Only scripts count: Clerk stays "loading"
 * after them while it fetches its client, and that is not a stalled script.
 */
export function startClerkScriptDeadline(scriptsArrived: () => boolean) {
  if (deadlineStarted) return;
  deadlineStarted = true;
  setTimeout(() => {
    if (scriptsArrived()) return;
    setScriptsOverdue(true);
    // `load` does not bubble, so capture it; Clerk's loader may retry with a new script element.
    const onLoad = () => {
      if (!scriptsArrived()) return;
      document.removeEventListener("load", onLoad, true);
      setScriptsOverdue(false);
    };
    document.addEventListener("load", onLoad, true);
  }, CLERK_SCRIPT_DEADLINE_MS);
}

function subscribeToOverdue(listener: () => void) {
  overdueListeners.add(listener);
  return () => {
    overdueListeners.delete(listener);
  };
}

/** True once Clerk failed to load, or while a Clerk script is still missing past the deadline. */
export function useClerkLoadFailed() {
  const status = useClerk().status;
  const overdue = useSyncExternalStore(subscribeToOverdue, () => scriptsOverdue);
  return status === "error" || overdue;
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
