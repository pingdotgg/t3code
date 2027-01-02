import type { AnyRouter } from "@tanstack/react-router";

interface MobileSidebar {
  readonly isOpen: () => boolean;
  readonly close: () => void;
}

let sidebar: MobileSidebar | null = null;

/** Lets code outside the `SidebarProvider`, like the command palette, close its narrow-window sheet. */
export function registerMobileSidebar(mounted: MobileSidebar): () => void {
  sidebar = mounted;
  return () => {
    if (sidebar === mounted) sidebar = null;
  };
}

/** Uncovers the page; does nothing unless the sidebar is open as a sheet. */
export function closeMobileSidebar(): void {
  sidebar?.close();
}

let stopWatching: (() => void) | null = null;

/** Closes an open sheet at the next navigation, which some commands start only after their promise settles. */
export function closeMobileSidebarOnNavigation(router: AnyRouter): void {
  stopWatching?.();
  stopWatching = null;
  if (!sidebar?.isOpen()) return;
  // Not onBeforeNavigate: the router stops emitting that one after a redirect.
  stopWatching = router.subscribe("onBeforeLoad", () => {
    stopWatching?.();
    stopWatching = null;
    closeMobileSidebar();
  });
}
