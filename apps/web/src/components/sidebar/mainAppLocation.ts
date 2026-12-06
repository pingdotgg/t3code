import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return isSettingsPage(pathname) || pathname === "/usage";
}

export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") ||
    pathname === "/pull-requests" ||
    pathname === "/issues" ||
    pathname === "/workflows"
  );
}

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set(["/pair", "/connect", "/connect-agent", GUEST_PAGE_PATH]);

let mainAppHref: string | null = null;
let appModalReturnHref: string | null = null;
let appModalReturnHistoryIndex: number | null = null;
let appModalReturnThreadTarget: ThreadRouteTarget | null = null;
let initialHistoryIndex = 0;

declare module "@tanstack/react-router" {
  interface HistoryState {
    settingsResumeScrollTop?: number;
  }
}

const settingsLocations = new WeakMap<
  AnyRouter,
  { href: string; sourceHref: string; scrollTop: number }
>();

function isSettingsPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

export function openSettings(router: AnyRouter) {
  if (isSettingsPage(router.state.location.pathname)) return;
  const location = settingsLocations.get(router);
  return location
    ? router.navigate({
        href: location.href,
        state: { settingsResumeScrollTop: location.scrollTop },
      })
    : router.navigate({ to: "/settings" });
}

export function recordSettingsScroll(router: AnyRouter, href: string, scrollTop: number) {
  const location = settingsLocations.get(router);
  if (location?.sourceHref === href) location.scrollTop = scrollTop;
}

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = (fromHref?: string) => {
    const location = router.state.location;
    const { pathname } = location;
    if (pathname.startsWith("/settings/")) {
      // Keep the section and its selected scope without replaying a one-time setting link.
      const search = new URLSearchParams(location.searchStr);
      const selection = new URLSearchParams();
      for (const key of [
        "project",
        "machine",
        "checkout",
        "environmentId",
        "instanceId",
        "taskId",
      ]) {
        const value = search.get(key);
        if (value !== null) selection.set(key, value);
      }
      const href = selection.size > 0 ? `${pathname}?${selection}` : pathname;
      const previous = settingsLocations.get(router);
      settingsLocations.set(router, {
        href,
        sourceHref: location.href,
        scrollTop:
          previous?.href === href && previous.sourceHref === fromHref
            ? previous.scrollTop
            : (location.state.settingsResumeScrollTop ?? 0),
      });
      return;
    }
    if (isAppModalPage(pathname) || SHELL_LESS_PATHS.has(pathname)) return;
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnHref = href;
    // Only an entry that is exactly the return location can be stepped back to.
    appModalReturnHistoryIndex =
      href === router.state.location.href ? router.state.location.state.__TSR_index : null;
    appModalReturnThreadTarget = resolveThreadRouteTarget(
      router.state.matches.at(-1)?.params ?? {},
    );
    if (!isSidebarUtilityPage(pathname)) mainAppHref = href;
  };
  record();
  return router.subscribe("onResolved", ({ fromLocation }) => record(fromLocation?.href));
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  return appModalReturnThreadTarget;
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const href = appModalReturnHref ?? mainAppHref ?? "/";
    const returnIndex = appModalReturnHistoryIndex ?? 0;
    const steps = router.state.location.state.__TSR_index - returnIndex;
    // Stepping back past this document's first entry reloads the page. Written as a negated
    // comparison so a missing (NaN) history index also falls back to client navigation.
    if (!(returnIndex > initialHistoryIndex && steps > 0)) return navigate({ href, replace: true });
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    const unsubscribe = router.history.subscribe(() => {
      unsubscribe();
      void navigate({ href });
    });
    router.history.go(-(steps + 1));
  };
}
