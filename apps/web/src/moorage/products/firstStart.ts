import { useSyncExternalStore } from "react";

import type { ProjectEntry } from "./data";
import type { ProjectScope } from "./scope";

/** The Project whose "Start work on" dialog is open, from whichever page or shortcut asked. */
let starting: ProjectEntry | null = null;
const listeners = new Set<() => void>();

export function setFirstStart(project: ProjectEntry | null) {
  starting = project;
  for (const listener of listeners) listener();
}

export function useFirstStart(): ProjectEntry | null {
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
 * A new thread under a Project that has no checkout yet first needs one. True when it asked for
 * that, so no thread starts in another repository instead.
 */
export function startFirstCheckout(scope: ProjectScope | null): boolean {
  if (scope === null || scope.checkouts.length > 0) return false;
  setFirstStart(scope.project);
  return true;
}
