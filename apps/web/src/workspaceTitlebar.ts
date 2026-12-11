// Match the sidebar gap during a drag, before pointer-up commits its visibility.
export const COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS =
  "[[data-sidebar-side=left][data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:pl-[var(--workspace-titlebar-content-left)] [[data-sidebar-side=left][data-sidebar-drag-state=collapsed]_&]:pl-[var(--workspace-titlebar-content-left)] max-md:[[data-sidebar-side=left][data-sidebar-state=expanded]_&]:pl-[var(--workspace-titlebar-content-left)] [[data-sidebar-side=right][data-window-controls-left=true]_&]:pl-[var(--workspace-controls-left)] [[data-sidebar-drag-state]_&]:transition-none!";

export const COLLAPSED_RIGHT_SIDEBAR_TITLEBAR_INSET_CLASS =
  "[[data-sidebar-side=right][data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:pr-[var(--workspace-titlebar-content-right)] [[data-sidebar-side=right][data-sidebar-drag-state=collapsed]_&]:pr-[var(--workspace-titlebar-content-right)] max-md:[[data-sidebar-side=right]_&]:pr-[var(--workspace-titlebar-content-right)] [[data-sidebar-drag-state]_&]:transition-none!";
