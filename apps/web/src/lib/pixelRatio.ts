import { useSyncExternalStore } from "react";
import { useOwnerWindow } from "./ownerWindow";

export const readPixelRatio = (view: Window): number => view.devicePixelRatio || 1;

/** Reports each change of the window's display scale or page zoom. */
export function observePixelRatio(view: Window, onChange: () => void): () => void {
  let query: MediaQueryList;
  // A resolution query matches one ratio only, so each change needs a query for the new one.
  const observe = () => {
    query = view.matchMedia(`(resolution: ${readPixelRatio(view)}dppx)`);
    query.addEventListener("change", change);
  };
  const change = () => {
    query.removeEventListener("change", change);
    observe();
    onChange();
  };
  observe();
  return () => query.removeEventListener("change", change);
}

/** The pixel ratio of the window that shows this component, which can be a thread pop-out. */
export function useOwnerPixelRatio(): number {
  const view = useOwnerWindow();
  return useSyncExternalStore(
    (onChange) => observePixelRatio(view, onChange),
    () => readPixelRatio(view),
  );
}
