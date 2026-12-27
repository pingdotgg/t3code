import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "../lib/ownerWindow";

/** The window's CSS viewport, re-read on every resize. */
export function useViewportSize() {
  const view = useOwnerWindow();
  const subscribe = (onChange: () => void) => {
    view.addEventListener("resize", onChange);
    return () => view.removeEventListener("resize", onChange);
  };
  const width = useSyncExternalStore(subscribe, () => view.innerWidth);
  const height = useSyncExternalStore(subscribe, () => view.innerHeight);
  return { width, height };
}
