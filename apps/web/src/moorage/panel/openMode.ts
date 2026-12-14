import { useSyncExternalStore } from "react";

/** Where a Work item opens: docked beside, as a modal, or using the whole area. */
export type OpenMode = "panel" | "modal" | "full";

const KEY = "moorage:work-item-open-mode";
const listeners = new Set<() => void>();

export function readOpenMode(): OpenMode {
  const value = globalThis.localStorage?.getItem(KEY);
  return value === "modal" || value === "full" ? value : "panel";
}

export function setOpenMode(mode: OpenMode) {
  globalThis.localStorage?.setItem(KEY, mode);
  for (const listener of listeners) listener();
}

export function useOpenMode(): OpenMode {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readOpenMode,
    () => "panel" as const,
  );
}
