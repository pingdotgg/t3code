import { useSyncExternalStore } from "react";

import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";

// Element fullscreen grows the viewport to the screen. Switching layout then would remount
// the panel, and removing the fullscreen element (e.g. a video) makes the browser exit fullscreen.
let sheetLayoutBeforeFullscreen = false;

function subscribe(callback: () => void) {
  const mql = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY);
  mql.addEventListener("change", callback);
  document.addEventListener("fullscreenchange", callback);
  return () => {
    mql.removeEventListener("change", callback);
    document.removeEventListener("fullscreenchange", callback);
  };
}

export function readRightPanelSheetLayout() {
  if (document.fullscreenElement) return sheetLayoutBeforeFullscreen;
  sheetLayoutBeforeFullscreen = window.matchMedia(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches;
  return sheetLayoutBeforeFullscreen;
}

function getServerSnapshot() {
  return false;
}

export function useRightPanelSheetLayout(): boolean {
  return useSyncExternalStore(subscribe, readRightPanelSheetLayout, getServerSnapshot);
}
