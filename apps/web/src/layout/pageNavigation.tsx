import { defaultParseSearch, useLocation, useNavigate } from "@tanstack/react-router";
import { createContext, use } from "react";

import {
  findLayoutTabByContent,
  isLayoutPageContent,
  type LayoutPageContent,
  type LayoutPageKind,
  type LayoutTabDestination,
} from "./layoutModel";
import { useLayoutStore } from "./layoutStore";
import { WORKSPACE_PAGE_ROUTES, WORKSPACE_TAB_PAGE_KINDS, workspacePageRoute } from "./pageRoutes";

/** The page tab a URL shows in the layout. Settings and Usage open as modals over the layout instead. */
export function layoutRoutePage(location: {
  pathname: string;
  href: string;
}): LayoutPageContent | null {
  const kind = WORKSPACE_TAB_PAGE_KINDS.find(
    (tabKind) => WORKSPACE_PAGE_ROUTES[tabKind].path === location.pathname,
  );
  return kind ? { kind, href: location.href } : null;
}

export function layoutPageHref(content: LayoutPageContent): string {
  const page = workspacePageRoute(content.kind);
  const url = new URL(content.href ?? page.defaultHref(), "http://t3.invalid");
  if (page.opensAs === "modal" || !page.keepsPaneParam) url.searchParams.delete("pane");
  return `${url.pathname}${url.search}${url.hash}`;
}

export function parseLayoutPageLocation(content: LayoutPageContent) {
  const href = layoutPageHref(content);
  const url = new URL(href, "http://t3.invalid");
  return {
    href,
    pathname: url.pathname,
    hash: url.hash.slice(1),
    search: defaultParseSearch(url.search),
  };
}

export const LayoutPageLocationContext = createContext<ReturnType<
  typeof parseLayoutPageLocation
> | null>(null);

/** Page tabs read their own URL even while another pane holds the browser URL. */
export function useLayoutPageLocation(): {
  href: string;
  pathname: string;
  hash: string;
  search: Record<string, unknown>;
} {
  const location = useLocation();
  return use(LayoutPageLocationContext) ?? location;
}

/** The new-tab launcher opts into a page tab in its own pane. */
export function useOpenLayoutPage() {
  const navigate = useNavigate();
  return (kind: LayoutPageKind, destination?: LayoutTabDestination, replaceTabId?: string) => {
    if (workspacePageRoute(kind).opensAs === "modal") {
      return navigate({ href: layoutPageHref({ kind }) }).then(() => {
        if (replaceTabId) useLayoutStore.getState().closeTab(replaceTabId);
      });
    }
    const store = useLayoutStore.getState();
    const existing = findLayoutTabByContent(store.layout, { kind });
    if (existing) {
      if (replaceTabId && replaceTabId !== existing.tab.id) store.closeTab(replaceTabId);
      store.focusTab(existing.tab.id);
    } else if (replaceTabId) store.replaceTabContent(replaceTabId, { kind });
    else if (destination) store.placeContent({ kind }, destination);
    else store.openTab({ kind });
    const content = findLayoutTabByContent(useLayoutStore.getState().layout, { kind })?.tab.content;
    return navigate({
      href: layoutPageHref(content && isLayoutPageContent(content) ? content : { kind }),
    });
  };
}
