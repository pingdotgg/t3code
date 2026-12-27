import { useRouter, type AnyRouter } from "@tanstack/react-router";

import { getCommandPaletteOpener } from "../../commandPaletteStore";
import { GUEST_PAGE_PATH } from "../../guestPage";
import { focusFirstSettingsPageTitle } from "../settings/settingsPageTitle";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { requestWorkspaceContentFocus, requestWorkspaceFocus } from "../../lib/workspaceFocus";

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

let lastSettingsPane = "/settings/general";
export function previousSettingsPane() {
  return lastSettingsPane;
}

let mainAppHref: string | null = null;
let settingsOrigin: { href: string; index: number } | null = null;
let settingsOpener: { element: HTMLElement; area: string | undefined } | null = null;

/** Remembers the page the utility pages lead back to. */
export function startMainAppLocationTracking(router: AnyRouter): () => void {
  lastSettingsPane = "/settings/general";
  settingsOrigin = null;
  settingsOpener = null;
  const record = () => {
    const { pathname, href } = router.state.location;
    if (isSettingsPage(pathname)) {
      if (pathname.startsWith("/settings/") && pathname !== "/settings/")
        lastSettingsPane = pathname.replace(/\/+$/, "");
      return;
    }
    if (isShellLessPage(pathname)) return;
    settingsOpener = null;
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
  const unsubscribeLoad = router.subscribe("onBeforeLoad", ({ fromLocation, toLocation }) => {
    if (!isSettingsPage(toLocation.pathname)) return;
    if (fromLocation && isSettingsPage(fromLocation.pathname)) return;
    const element = getCommandPaletteOpener() ?? document.activeElement;
    // The redirect to a first page loads again, after the opener has left the page.
    if (element instanceof HTMLElement && element !== document.body) {
      settingsOpener = {
        element,
        area: element.closest<HTMLElement>("[data-workspace-area]")?.dataset.workspaceArea,
      };
    }
    // After a click this moves the focus without drawing a ring.
    focusFirstSettingsPageTitle();
  });
  const unsubscribeResolved = router.subscribe("onResolved", record);
  return () => {
    unsubscribeLoad();
    unsubscribeResolved();
  };
}

/**
 * Once Settings is left, gives focus back to what opened it, else to its part of the window.
 * Outside the hook, where React Compiler would read `settingsOpener` only after it is cleared.
 */
function restoreSettingsOpenerFocus(router: AnyRouter) {
  const opener = settingsOpener;
  const unsubscribe = router.subscribe("onResolved", () => {
    unsubscribe();
    window.requestAnimationFrame(() => focusSettingsOpener(opener));
  });
}

function focusSettingsOpener(opener: typeof settingsOpener) {
  if (!opener?.area) return requestWorkspaceContentFocus();
  const { element, area } = opener;
  const label = element.getAttribute("aria-label");
  // The sidebar's own Settings button gives way to Back there, and returns as a new element.
  const target =
    element.isConnected || !label
      ? element
      : document.querySelector<HTMLElement>(
          `[data-workspace-area="${CSS.escape(area)}"] ${element.localName}[aria-label="${CSS.escape(label)}"]`,
        );
  target?.focus({ preventScroll: true });
  if (target && document.activeElement === target) return;
  requestWorkspaceFocus({ area });
}

export function useNavigateToMainApp() {
  const router = useRouter();
  return (options?: { readonly fromKeyboard?: boolean }) => navigateToMainApp(router, options);
}

export function navigateToMainApp(
  router: AnyRouter,
  { fromKeyboard = false }: { readonly fromKeyboard?: boolean } = {},
) {
  const { pathname, state } = router.state.location;
  if (!isSettingsPage(pathname)) return router.navigate({ href: mainAppHref ?? "/" });
  // After a click this would draw a focus ring nobody asked for.
  if (fromKeyboard) restoreSettingsOpenerFocus(router);
  // Settings can open from another utility page and push several detail entries.
  if (settingsOrigin && settingsOrigin.index >= 0 && settingsOrigin.index < state.__TSR_index) {
    return router.history.go(settingsOrigin.index - state.__TSR_index);
  }
  return router.navigate({ href: settingsOrigin?.href ?? "/", replace: true });
}
