import type { ThreadListTab } from "@t3tools/client-runtime/state/thread-list";
import { createContext, use } from "react";

import type { ThreadRouteTarget } from "~/threadRoutes";

export interface SidebarScrollAnchor {
  readonly rowKey: string | null;
  /** How far the anchor row's top sits below the viewport's top. */
  readonly offset: number;
  readonly scrollTop: number;
}

export type ThreadTabViews = Partial<Record<ThreadListTab, ThreadRouteTarget>>;

/**
 * Where each thread list tab was left: the row at the top of the list and the page the tab
 * showed. AppSidebarLayout owns it, so drawer and Settings remounts keep it. The chat layout
 * records the pages it keeps mounted, and a tab switch goes back to the one its tab holds.
 */
export interface SidebarThreadTabMemory {
  readonly scroll: Partial<Record<ThreadListTab, SidebarScrollAnchor>>;
  views: ThreadTabViews;
}

export const ThreadTabMemoryContext = createContext<SidebarThreadTabMemory | null>(null);

export function useThreadTabMemory(): SidebarThreadTabMemory {
  const memory = use(ThreadTabMemoryContext);
  if (memory === null) throw new Error("AppSidebarLayout provides the thread tab memory.");
  return memory;
}

export function createSidebarThreadTabMemory(): SidebarThreadTabMemory {
  return { scroll: {}, views: {} };
}

export function rememberThreadTabViews(
  memory: SidebarThreadTabMemory,
  views: ThreadTabViews,
): void {
  memory.views = views;
}

export function rememberSidebarTabScroll(
  memory: SidebarThreadTabMemory,
  tab: ThreadListTab,
  viewport: HTMLElement,
): void {
  memory.scroll[tab] = readSidebarScrollAnchor(viewport);
}

export function sidebarScrollViewport(content: HTMLElement | null): HTMLElement | null {
  return content?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null;
}

// A thread row skips offscreen rendering inside its list item, whose own box stays laid out.
function rowBox(row: Element): DOMRect {
  return (row.closest("li") ?? row).getBoundingClientRect();
}

function readSidebarScrollAnchor(viewport: HTMLElement): SidebarScrollAnchor {
  const top = viewport.getBoundingClientRect().top;
  let anchor: SidebarScrollAnchor = { rowKey: null, offset: 0, scrollTop: viewport.scrollTop };
  for (const row of viewport.querySelectorAll<HTMLElement>("[data-sidebar-row]")) {
    const box = rowBox(row);
    if (box.height === 0) continue;
    const offset = box.top - top;
    if (offset > 0 && anchor.rowKey !== null) break;
    anchor = { rowKey: row.dataset.sidebarRow ?? null, offset, scrollTop: viewport.scrollTop };
  }
  return anchor;
}

/** Puts the anchor row back where it was, or the list at the top for a tab not seen yet. */
export function restoreSidebarScrollAnchor(
  viewport: HTMLElement,
  anchor: SidebarScrollAnchor | undefined,
): void {
  if (anchor === undefined) {
    viewport.scrollTo({ top: 0, behavior: "instant" });
    return;
  }
  const row =
    anchor.rowKey === null
      ? null
      : viewport.querySelector(`[data-sidebar-row="${CSS.escape(anchor.rowKey)}"]`);
  const box = row === null ? null : rowBox(row);
  const top =
    box === null || box.height === 0
      ? anchor.scrollTop
      : viewport.scrollTop + box.top - viewport.getBoundingClientRect().top - anchor.offset;
  viewport.scrollTo({ top, behavior: "instant" });
}
