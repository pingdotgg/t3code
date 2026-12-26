import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";

export function isSettingsPage(pathname: string) {
  return pathname === "/settings" || pathname.startsWith("/settings/");
}

/** Full pages reached from the sidebar. Usage and Settings are too, laid out like Pull requests. */
export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") ||
    isSettingsPage(pathname) ||
    /^\/(pull-requests|issues|workflows|usage|wrapped)\/?$/.test(pathname)
  );
}

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set([
  "/pair",
  "/connect",
  "/connect-agent",
  "/approve-agent",
  GUEST_PAGE_PATH,
]);

export function isShellLessPage(pathname: string) {
  return SHELL_LESS_PATHS.has(pathname);
}

let mainAppHref: string | null = null;
let settingsOrigin: { href: string; index: number } | null = null;

/** Remembers the page the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  settingsOrigin = null;
  const record = () => {
    const { pathname, href } = router.state.location;
    if (isShellLessPage(pathname) || isSettingsPage(pathname)) return;
    // The importer opened from Settings leads back to Settings, not the other way around.
    if (/^\/welcome\/?$/.test(pathname)) return;
    const cleanHref = withoutAssistantCitationHash(href);
    settingsOrigin = {
      href: cleanHref,
      index: cleanHref === href ? router.state.location.state.__TSR_index : -1,
    };
    if (!isSidebarUtilityPage(pathname)) mainAppHref = cleanHref;
  };
  record();
  return router.subscribe("onResolved", record);
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const { pathname, state } = router.state.location;
    if (!isSettingsPage(pathname)) return navigate({ href: mainAppHref ?? "/" });
    // Settings can open from another utility page and push several detail entries.
    if (settingsOrigin && settingsOrigin.index >= 0 && settingsOrigin.index < state.__TSR_index) {
      return router.history.go(settingsOrigin.index - state.__TSR_index);
    }
    return navigate({ href: settingsOrigin?.href ?? "/", replace: true });
  };
}
