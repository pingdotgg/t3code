import { useSyncExternalStore } from "react";

import { useOwnerWindow } from "~/lib/ownerWindow";

import { resolveBrowserLayoutZoomFactor } from "./browserViewportLayout";

// App zoom changes the CSS viewport, so resize also signals zoom changes.
export function useBrowserLayoutZoomFactor(previewZoomFactor: number) {
  const view = useOwnerWindow();
  const windowZoomFactor = useSyncExternalStore(
    (onChange) => {
      view.addEventListener("resize", onChange);
      return () => view.removeEventListener("resize", onChange);
    },
    () =>
      view.desktopBridge?.getWindowZoomFactor() ?? window.desktopBridge?.getWindowZoomFactor() ?? 1,
  );
  return resolveBrowserLayoutZoomFactor(previewZoomFactor, windowZoomFactor);
}
