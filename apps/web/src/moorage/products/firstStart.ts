import { useSyncExternalStore } from "react";

import type { ProjectEntry } from "./data";
import type { ProjectScope } from "./scope";

/** The Projects the open "Start work on" dialog offers, from whichever page or shortcut asked. */
let starting: ReadonlyArray<ProjectEntry> | null = null;
const listeners = new Set<() => void>();

export function setFirstStart(projects: ReadonlyArray<ProjectEntry> | null) {
  starting = projects;
  for (const listener of listeners) listener();
}

export function useFirstStart(): ReadonlyArray<ProjectEntry> | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => starting,
    () => null,
  );
}

/**
 * A new thread under a Project or Product that has no checkout yet first needs one. True when it asked for
 * that, so no thread starts in another repository instead.
 */
export function startFirstCheckout(scope: ProjectScope | null): boolean {
  if (scope === null || scope.checkouts.length > 0) return false;
  setFirstStart(scope.projects);
  return true;
}
