import { keepThreadUndoShortcut } from "./hooks/showThreadUndoNotice";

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

/** Uncovers the page a command just opened; does nothing unless the sidebar is open as a sheet. */
export function closeMobileSidebar(): void {
  if (!sidebar?.isOpen()) return;
  sidebar.close();
  // The sheet takes the Undo notice with it. The action is still the last thing the user did.
  keepThreadUndoShortcut();
}
