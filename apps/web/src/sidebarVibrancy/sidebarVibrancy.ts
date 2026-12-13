import { isMacPlatform } from "../lib/utils";
import { productSurface } from "../product/productFlags";

export const SIDEBAR_VIBRANCY_ATTRIBUTE = "data-cue-sidebar-vibrancy";

/** Whether the Electron renderer on `platform` sits in a vibrant window. */
export function showsSidebarVibrancy(platform: string): boolean {
  return productSurface("sidebarVibrancy") === "cue" && isMacPlatform(platform);
}

// A document-wide :has() makes streaming chat edits invalidate the whole page.
export function attachSidebarVibrancy(sidebar: HTMLDivElement | null) {
  if (!sidebar || !showsSidebarVibrancy(navigator.platform)) return;
  const root = sidebar.ownerDocument.documentElement;
  root.setAttribute(SIDEBAR_VIBRANCY_ATTRIBUTE, "");
  return () => {
    root.removeAttribute(SIDEBAR_VIBRANCY_ATTRIBUTE);
  };
}
