import { create } from "zustand";

/**
 * Where a page can draw its own navigation in place of the thread sidebar, the way Capy's
 * Settings swaps the sidebar for its section list. The app sidebar registers the element.
 */
export const useCapySidebarSlot = create<{ readonly element: HTMLElement | null }>(() => ({
  element: null,
}));

export function isCapySidebarPage(pathname: string): boolean {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

/** A stable ref callback, so re-renders of the sidebar never detach and reattach the slot. */
export function registerCapySidebarSlot(element: HTMLElement | null): () => void {
  useCapySidebarSlot.setState({ element });
  return () => useCapySidebarSlot.setState({ element: null });
}
