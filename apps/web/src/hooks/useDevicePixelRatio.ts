import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

export function subscribeDevicePixelRatio(view: Window, onChange: () => void): () => void {
  let query: MediaQueryList | undefined;
  // The query matches one density only, so each change needs a new one.
  const watch = () => {
    query?.removeEventListener("change", handle);
    query = view.matchMedia(`(resolution: ${view.devicePixelRatio || 1}dppx)`);
    query.addEventListener("change", handle);
  };
  const handle = () => {
    watch();
    onChange();
  };
  watch();
  return () => query?.removeEventListener("change", handle);
}

/** The display density of the window that shows the caller, which a thread pop-out has its own of. */
export function useDevicePixelRatio(): number {
  const view = useOwnerWindow();
  return useSyncExternalStore(
    (onChange) => subscribeDevicePixelRatio(view, onChange),
    () => view.devicePixelRatio || 1,
  );
}
