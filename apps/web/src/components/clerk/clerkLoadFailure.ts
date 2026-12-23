import { useClerk } from "@clerk/react";
import { useSyncExternalStore } from "react";

// The bound Clerk's own script loaders had before the `@clerk/shared` patch let a late script
// still finish loading.
const CLERK_LOAD_DEADLINE_MS = 15_000;

let deadlineStarted = false;
let deadlinePassed = false;
const deadlineListeners = new Set<() => void>();

/** Starts the one deadline of this page's Clerk load. Later calls do nothing. */
export function startClerkLoadDeadline() {
  if (deadlineStarted) return;
  deadlineStarted = true;
  setTimeout(() => {
    deadlinePassed = true;
    for (const listener of deadlineListeners) listener();
  }, CLERK_LOAD_DEADLINE_MS);
}

function subscribeToDeadline(listener: () => void) {
  deadlineListeners.add(listener);
  return () => {
    deadlineListeners.delete(listener);
  };
}

/** True once Clerk failed to load, or is still loading past the deadline; false again if it then loads. */
export function useClerkLoadFailed() {
  const status = useClerk().status;
  const overdue = useSyncExternalStore(subscribeToDeadline, () => deadlinePassed);
  return status === "error" || (overdue && status === "loading");
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
