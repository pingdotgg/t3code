import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import { extensionHomePath, WEB_EXTENSION } from "../../extensions/webExtension";
import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Dedicated Bots workspace routes share the main sidebar in Bots mode. */
function isBotsPage(pathname: string) {
  return pathname === "/bots" || pathname.startsWith("/bots/");
}

function isMessagingPage(pathname: string) {
  return pathname === "/messaging" || pathname.startsWith("/messaging/");
}

/** The top-level sections, in the switcher's fixed order. `extension` exists only in a build with one. */
export const APP_SECTIONS = ["code", "messaging", "bots", "extension"] as const;
export type AppSection = (typeof APP_SECTIONS)[number];

export function appSectionForPath(pathname: string): AppSection {
  if (isMessagingPage(pathname)) return "messaging";
  if (isBotsPage(pathname)) return "bots";
  if ((pathname === "/x" || pathname.startsWith("/x/")) && isAppSectionAvailable("extension")) {
    return "extension";
  }
  return "code";
}

const SECTION_HOME_HREFS = {
  code: "/",
  messaging: "/messaging/chat",
  bots: "/bots",
  extension: extensionHomePath(WEB_EXTENSION) ?? "/",
} as const satisfies Record<AppSection, string>;

/** Whether `section` can be shown: the extension's only in a build whose extension has a mode. */
export function isAppSectionAvailable(section: AppSection): boolean {
  return section !== "extension" || extensionHomePath(WEB_EXTENSION) !== null;
}

const LAST_SECTION_STORAGE_KEY = "trucode:last-app-section:v1";

/** The section the last session ended in; Code when unknown or storage is off. */
function readLastAppSection(): AppSection {
  try {
    const stored = localStorage.getItem(LAST_SECTION_STORAGE_KEY);
    const section = APP_SECTIONS.find((candidate) => candidate === stored);
    return section !== undefined && isAppSectionAvailable(section) ? section : "code";
  } catch {
    return "code";
  }
}

function storeLastAppSection(section: AppSection) {
  try {
    localStorage.setItem(LAST_SECTION_STORAGE_KEY, section);
  } catch {}
}

/** Settings and Usage open as modals over the last main-app view. */
export function isAppModalPage(pathname: string) {
  return (
    pathname === "/settings" ||
    pathname.startsWith("/settings/") ||
    pathname === "/usage" ||
    pathname === "/usage/"
  );
}

export function isSidebarUtilityPage(pathname: string) {
  return (
    pathname.startsWith("/projects/") || /^\/(pull-requests|issues|workflows)\/?$/.test(pathname)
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
const lastSectionHrefs: Record<AppSection, string | null> = {
  code: null,
  messaging: null,
  bots: null,
  extension: null,
};
let appModalReturnHref: string | null = null;
let appModalReturnHistoryIndex: number | null = null;
let appModalReturnThreadTarget: ThreadRouteTarget | null = null;
let initialHistoryIndex = 0;
let appModalEntryKeys: string[] = [];
// Modal entries left as forward history when a modal closed on the document's first entry. Kept
// in session storage because going Back past that entry and Forward again reloads the document.
const DISMISSED_APP_MODAL_ENTRIES_KEY = "t3code:dismissed-app-modal-entries";

function readDismissedAppModalEntryKeys(): string[] {
  try {
    const keys: unknown = JSON.parse(
      sessionStorage.getItem(DISMISSED_APP_MODAL_ENTRIES_KEY) ?? "[]",
    );
    return Array.isArray(keys) ? keys.filter((key) => typeof key === "string") : [];
  } catch {
    return [];
  }
}

function dismissAppModalEntries(keys: readonly string[]) {
  const dismissed = [...readDismissedAppModalEntryKeys(), ...keys].slice(-50);
  try {
    sessionStorage.setItem(DISMISSED_APP_MODAL_ENTRIES_KEY, JSON.stringify(dismissed));
  } catch {}
}

/** Remembers where Settings, Usage, and the utility pages lead back to. */
export function startMainAppLocationTracking(
  router: AnyRouter,
  options?: { readonly onInitialSection?: (section: AppSection) => void },
): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const record = () => {
    const { pathname } = router.state.location;
    if (isAppModalPage(pathname)) {
      const key = router.state.location.state.__TSR_key;
      if (key) appModalEntryKeys.push(key);
      return;
    }
    if (isShellLessPage(pathname)) return;
    appModalEntryKeys = [];
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnHref = href;
    // Only an entry that is exactly the return location can be stepped back to.
    appModalReturnHistoryIndex =
      href === router.state.location.href ? router.state.location.state.__TSR_index : null;
    appModalReturnThreadTarget = resolveThreadRouteTarget(
      router.state.matches.at(-1)?.params ?? {},
    );
    if (!isSidebarUtilityPage(pathname)) {
      mainAppHref = href;
      // First-run setup is not a place a section switch should return to.
      if (pathname !== "/welcome") {
        const section = appSectionForPath(pathname);
        lastSectionHrefs[section] = href;
        storeLastAppSection(section);
      }
    }
  };
  // A launch on the bare home page reopens the section the last session ended in; any other
  // URL is a deep link and wins.
  const restored = readLastAppSection();
  const initialPathname = router.state.location.pathname;
  if (initialPathname === "/" && restored !== "code") {
    options?.onInitialSection?.(restored);
    void router.navigate({ href: SECTION_HOME_HREFS[restored], replace: true });
  } else {
    record();
    if (
      initialPathname !== "/welcome" &&
      !isAppModalPage(initialPathname) &&
      !isShellLessPage(initialPathname) &&
      !isSidebarUtilityPage(initialPathname)
    ) {
      options?.onInitialSection?.(appSectionForPath(initialPathname));
    }
  }
  // Forward onto a dismissed modal returns to the page it closed to instead of reopening it.
  const unsubscribeLoad = router.subscribe("onBeforeLoad", ({ fromLocation, toLocation }) => {
    const key = toLocation.state.__TSR_key;
    if (fromLocation && key && readDismissedAppModalEntryKeys().includes(key)) {
      router.history.go(fromLocation.state.__TSR_index - toLocation.state.__TSR_index);
    }
  });
  const unsubscribeResolved = router.subscribe("onResolved", record);
  return () => {
    unsubscribeLoad();
    unsubscribeResolved();
  };
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  return appModalReturnThreadTarget;
}

/** The section the current Settings or Usage modal opened over. */
export function appModalReturnSection(): AppSection {
  if (!appModalReturnHref) return "code";
  return appSectionForPath(appModalReturnHref.split(/[?#]/, 1)[0] ?? "");
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Where a section opens: where it was left this session, else its home. */
export function appSectionHref(section: AppSection): string {
  return lastSectionHrefs[section] ?? SECTION_HOME_HREFS[section];
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const href = appModalReturnHref ?? mainAppHref ?? "/";
    const returnIndex = appModalReturnHistoryIndex ?? Number.NaN;
    const steps = router.state.location.state.__TSR_index - returnIndex;
    // Written as a negated comparison so a missing (NaN) history index also falls back to
    // client navigation.
    if (!(returnIndex >= initialHistoryIndex && steps > 0))
      return navigate({ href, replace: true });
    // Stepping back past this document's first entry reloads the page, so return to that entry
    // itself: the modal stays a forward stop rather than becoming a duplicate back stop.
    if (returnIndex === initialHistoryIndex) {
      dismissAppModalEntries(appModalEntryKeys);
      return router.history.go(-steps);
    }
    // Go back to the entry before the return page and push it again: only a push drops the
    // modal's entries from forward history, and reusing the old entry avoids a duplicate stop.
    const unsubscribe = router.history.subscribe(() => {
      unsubscribe();
      void navigate({ href });
    });
    router.history.go(-(steps + 1));
  };
}
