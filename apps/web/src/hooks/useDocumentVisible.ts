import { useSyncExternalStore } from "react";

function subscribe(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

const readVisible = () => typeof document === "undefined" || document.visibilityState !== "hidden";

/** False while the tab or window is hidden, so live views can stop polling. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, readVisible, () => true);
}
