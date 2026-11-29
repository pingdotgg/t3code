import { useSyncExternalStore } from "react";

function subscribe(listener: () => void) {
  document.addEventListener("visibilitychange", listener);
  return () => document.removeEventListener("visibilitychange", listener);
}

const isVisible = () => !document.hidden;

export function useVisibility() {
  return useSyncExternalStore(subscribe, isVisible, () => false);
}
