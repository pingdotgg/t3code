import { useClerk } from "@clerk/react";
import { useSyncExternalStore } from "react";

// The window each of Clerk's script loaders had before the `@clerk/shared` patch let a late
// script still finish loading.
const CLERK_SCRIPT_DEADLINE_MS = 15_000;

let deadlineStarted = false;
let scriptOverdue = false;
const overdueListeners = new Set<() => void>();

function setScriptOverdue(overdue: boolean) {
  scriptOverdue = overdue;
  for (const listener of overdueListeners) listener();
}

/**
 * Watches `scripts[index]` for one deadline, then the script after it. Clerk loads its scripts one
 * after the other, so a script's window opens when the one before it has run.
 */
function watchScript(scripts: ReadonlyArray<() => boolean>, index: number) {
  const arrived = scripts[index];
  if (!arrived) return;
  if (arrived()) {
    watchScript(scripts, index + 1);
    return;
  }
  const isLast = index === scripts.length - 1;
  let overdue = false;
  // `load` does not bubble, so capture it; Clerk's loader may retry with a new script element.
  const onLoad = () => {
    if (!arrived()) return;
    document.removeEventListener("load", onLoad, true);
    clearTimeout(timer);
    if (overdue) setScriptOverdue(false);
    watchScript(scripts, index + 1);
  };
  const timer = setTimeout(() => {
    if (arrived()) return;
    overdue = true;
    setScriptOverdue(true);
    if (isLast) document.addEventListener("load", onLoad, true);
  }, CLERK_SCRIPT_DEADLINE_MS);
  // Only a script with one after it needs its arrival time; the last is looked at when its
  // window ends, and listened for only if it is still missing then.
  if (!isLast) document.addEventListener("load", onLoad, true);
}

/**
 * Starts the deadlines for this page's Clerk scripts; later calls do nothing. Each entry says
 * whether one script has run, in the order Clerk loads them. Only scripts count: Clerk stays
 * "loading" after them while it fetches its client, and that is not a stalled script.
 */
export function startClerkScriptDeadline(scripts: ReadonlyArray<() => boolean>) {
  if (deadlineStarted) return;
  deadlineStarted = true;
  watchScript(scripts, 0);
}

function subscribeToOverdue(listener: () => void) {
  overdueListeners.add(listener);
  return () => {
    overdueListeners.delete(listener);
  };
}

/** True once Clerk failed to load, or while a Clerk script is still missing past its deadline. */
export function useClerkLoadFailed() {
  const status = useClerk().status;
  const overdue = useSyncExternalStore(subscribeToOverdue, () => scriptOverdue);
  return status === "error" || overdue;
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
