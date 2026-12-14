import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";

import type { WorkRowView } from "../products/model";

const PAGE = "products-panel";

/**
 * The ref a page gives its lists, in the place of a thread's. T3 Code's pull request list has a
 * fixed ref like it.
 */
export const pagePanelRef = (slug: string) =>
  scopeThreadRef(EnvironmentId.make(PAGE), ThreadId.make(`project:${slug}`));

let opener: ((row: WorkRowView) => void) | null = null;

/** The page on screen keeps its open item in its address, so it opens items itself. */
export function registerPageOpener(open: (row: WorkRowView) => void) {
  opener = open;
  return () => {
    if (opener === open) opener = null;
  };
}

/** False where the ref is a thread's. */
export function openOnPage(ref: ScopedThreadRef, row: WorkRowView): boolean {
  if (ref.environmentId !== PAGE) return false;
  opener?.(row);
  return true;
}
