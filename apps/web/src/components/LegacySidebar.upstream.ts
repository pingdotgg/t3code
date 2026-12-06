// Every upstream sidebar helper the fork tree sidebar uses. Upstream reshapes these on most
// merges; keeping the coupling here makes the breakage show up in one small file.
import type { SidebarRouteReveal } from "./sidebar/routeReveal";

export {
  deleteSelectedThreadEntries,
  isSidebarNestedLinkClick,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  resolveAdjacentThreadId,
  resolveThreadLastVisitedAt,
  resolveThreadStatusPill,
  sortSidebarV2ProjectGroups,
  useSidebarRowSubscriptionLease,
  useSnoozeWakeClock,
  useThreadJumpHintsVisible,
  type ThreadStatusPill,
} from "./Sidebar.logic";
export { SidebarChromeFooter, SidebarChromeHeader } from "./sidebar/SidebarChrome";
export type { SidebarRouteReveal } from "./sidebar/routeReveal";

// Upstream made these private to its row-ref reveal; the tree sidebar still reveals by query.
export function pendingSidebarRouteReveal(
  reveal: SidebarRouteReveal,
  routeKey: string | null,
): string | null {
  if (routeKey === null) return null;
  if (reveal.observedKey !== routeKey) {
    reveal.observedKey = routeKey;
    reveal.pendingKey = routeKey;
    reveal.pendingInPlace = false;
  }
  return reveal.pendingKey;
}

export function completeSidebarRouteReveal(reveal: SidebarRouteReveal): void {
  reveal.pendingKey = null;
}
