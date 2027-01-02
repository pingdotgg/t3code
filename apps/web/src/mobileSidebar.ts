import type { AnyRouter } from "@tanstack/react-router";

let close: (() => void) | null = null;

/** Lets code outside the `SidebarProvider`, like the command palette, close its narrow-window sheet. */
export function registerMobileSidebarClose(closeSheet: () => void): () => void {
  close = closeSheet;
  return () => {
    if (close === closeSheet) close = null;
  };
}

/** Uncovers the page; does nothing unless the sidebar is open as a sheet. */
export function closeMobileSidebar(): void {
  close?.();
}

let stopWatching: (() => void) | null = null;

/** Closes it at the next navigation, which some commands start only after their promise settles. */
export function closeMobileSidebarOnNavigation(router: AnyRouter): void {
  stopWatching?.();
  // Not onBeforeNavigate: the router stops emitting that one after a redirect.
  stopWatching = router.subscribe("onBeforeLoad", () => {
    stopWatching?.();
    stopWatching = null;
    closeMobileSidebar();
  });
}
