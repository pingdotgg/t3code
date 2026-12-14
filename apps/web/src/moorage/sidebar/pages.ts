import { useLocation } from "@tanstack/react-router";

import { pageAt } from "../products/PageCrumb";

/** The pages that put their own choices on the left; every other page keeps the thread list. */
const PAGES = /^\/(products\/.+|pull-requests|issues|workflows)\/?$/;

/** The page whose choices the sidebar shows, by name; null while it shows the threads. */
export function usePageSidebarName(): string | null {
  return useLocation({
    select: ({ pathname, search }) =>
      PAGES.test(pathname) ? pageAt(pathname, (search as { view?: unknown }).view).label : null,
  });
}
