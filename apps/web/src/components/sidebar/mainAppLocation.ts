import { useNavigate, useRouter, type AnyRouter } from "@tanstack/react-router";

import {
  extensionHomePath,
  subscribeWebExtension,
  webExtension,
} from "../../extensions/webExtension";
import { GUEST_PAGE_PATH } from "../../guestPage";
import { withoutAssistantCitationHash } from "../../lib/assistantCitationNavigation";
import { resolveThreadRouteTarget, type ThreadRouteTarget } from "../../threadRoutes";

/** Dedicated Bots workspace routes share the main sidebar in Bots mode. */
function isBotsPage(pathname: string) {
  return pathname === "/bots" || pathname.startsWith("/bots/");
}

function isMessagingPage(pathname: string) {
  return (
    pathname === "/ping" ||
    pathname.startsWith("/ping/") ||
    pathname === "/messaging" ||
    pathname.startsWith("/messaging/")
  );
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

// The extension's home is read when asked: a runtime add-on arrives after startup.
const sectionHomeHref = (section: AppSection): string => {
  switch (section) {
    case "code":
      return "/";
    case "messaging":
      return "/ping/chat";
    case "bots":
      return "/bots";
    case "extension":
      return extensionHomePath(webExtension()) ?? "/";
  }
};

/** Whether `section` can be shown: the extension's only while an extension with a mode is loaded. */
export function isAppSectionAvailable(section: AppSection): boolean {
  return section !== "extension" || extensionHomePath(webExtension()) !== null;
}

const LAST_SECTION_STORAGE_KEY = "trucode:last-app-section:v1";

/**
 * The section the last session ended in; Code when unknown or storage is off. The extension's may
 * not be available yet: a runtime add-on loads after startup.
 */
function readLastAppSection(): AppSection {
  try {
    const stored = localStorage.getItem(LAST_SECTION_STORAGE_KEY);
    return APP_SECTIONS.find((candidate) => candidate === stored) ?? "code";
  } catch {
    return "code";
  }
}

function storeLastAppSection(section: AppSection) {
  try {
    localStorage.setItem(LAST_SECTION_STORAGE_KEY, section);
  } catch {}
}

// Threads on the HubRail opens the last thread, also in a session that started in another section.
const LAST_THREAD_HREF_STORAGE_KEY = "trucode:last-thread-href:v1";

function readLastThreadHref(): string | null {
  try {
    const href = localStorage.getItem(LAST_THREAD_HREF_STORAGE_KEY);
    return href?.startsWith("/") && !href.startsWith("//") ? href : null;
  } catch {
    return null;
  }
}

function storeLastThreadHref(href: string) {
  try {
    localStorage.setItem(LAST_THREAD_HREF_STORAGE_KEY, href);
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
    pathname.startsWith("/projects/") ||
    /^\/(all-threads|pull-requests|issues|workflows|wrapped)\/?$/.test(pathname)
  );
}

const STUDIO_WINDOW_PATH = "/studio";

// Pages the root route always renders without the app shell, so they are never
// a page to return to. Other paths seen before auth or on a prompt-link landing
// are still recorded; they are real app URLs, so returning to one is harmless.
const SHELL_LESS_PATHS = new Set([
  "/pair",
  "/connect",
  "/connect-agent",
  "/approve-agent",
  STUDIO_WINDOW_PATH,
  GUEST_PAGE_PATH,
]);

export function isShellLessPage(pathname: string) {
  return SHELL_LESS_PATHS.has(pathname);
}

/**
 * The dedicated Studio window's page. It runs beside the main window, so services that must exist
 * once per app (hosted browsers, notifications, app-wide notices) stay in the main window.
 */
export function isStudioWindowPage(pathname: string) {
  return pathname === STUDIO_WINDOW_PATH;
}

const isImporterPage = (pathname: string) => /^\/welcome\/?$/.test(pathname);

let mainAppHref: string | null = null;
const lastSectionHrefs: Record<AppSection, string | null> = {
  code: null,
  messaging: null,
  bots: null,
  extension: null,
};
interface AppModalReturnLocation {
  readonly href: string;
  readonly historyIndex: number;
  /** Whether the history entry is exactly `href`, so it can be stepped back to. */
  readonly isHistoryEntry: boolean;
  readonly threadTarget: ThreadRouteTarget | null;
  /** The project importer opened from Settings, directly over its entries. */
  readonly isImporterOverAppModal: boolean;
}
// Pages a modal can return to, in history order; the last one is under the current entry. A
// stack, because a page opened from a modal (the project importer) can be left back to that modal.
let appModalReturnLocations: AppModalReturnLocation[] = [];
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
  options?: {
    readonly onInitialSection?: (section: AppSection) => void;
    /** Tells when the extension's section may become available; tests pass their own. */
    readonly subscribeExtension?: (listener: () => void) => () => void;
    readonly isExtensionAvailable?: () => boolean;
  },
): () => void {
  initialHistoryIndex = router.state.location.state.__TSR_index;
  const isExtensionAvailable =
    options?.isExtensionAvailable ?? (() => isAppSectionAvailable("extension"));
  // A saved extension section waits for the add-on, unless the person goes elsewhere first.
  let awaitingExtension = false;
  appModalReturnLocations = [];
  lastSectionHrefs.code ??= readLastThreadHref();
  const record = () => {
    const { pathname } = router.state.location;
    if (awaitingExtension) {
      if (pathname === "/") return;
      awaitingExtension = false;
    }
    if (isShellLessPage(pathname)) return;
    const historyIndex = router.state.location.state.__TSR_index;
    // A page at or after this entry was replaced or left by going back, so it is no longer
    // under the current entry.
    let replacedImporterOverAppModal = false;
    while ((appModalReturnLocations.at(-1)?.historyIndex ?? Number.NaN) >= historyIndex) {
      const left = appModalReturnLocations.pop();
      if (left?.historyIndex === historyIndex && left.isImporterOverAppModal) {
        replacedImporterOverAppModal = true;
      }
    }
    if (isAppModalPage(pathname)) {
      const key = router.state.location.state.__TSR_key;
      if (key) appModalEntryKeys.push(key);
      return;
    }
    const isOverAppModal = appModalEntryKeys.length > 0;
    appModalEntryKeys = [];
    const returnLocation = appModalReturnLocations.at(-1);
    // Leaving the importer forward closes Settings too: step back to the page Settings opened
    // over and push again, so the modal's entries are dropped as when Settings closes.
    if (
      replacedImporterOverAppModal &&
      !isImporterPage(pathname) &&
      returnLocation?.isHistoryEntry &&
      returnLocation.historyIndex >= initialHistoryIndex
    ) {
      const { href } = router.state.location;
      const unsubscribe = router.history.subscribe(() => {
        unsubscribe();
        void router.navigate({ href });
      });
      router.history.go(returnLocation.historyIndex - historyIndex);
      return;
    }
    const href = withoutAssistantCitationHash(router.state.location.href);
    appModalReturnLocations.push({
      href,
      historyIndex,
      isHistoryEntry: href === router.state.location.href,
      threadTarget: resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {}),
      isImporterOverAppModal: isOverAppModal && isImporterPage(pathname),
    });
    if (!isSidebarUtilityPage(pathname)) {
      mainAppHref = href;
      // First-run setup is not a place a section switch should return to.
      if (pathname !== "/welcome") {
        const section = appSectionForPath(pathname);
        lastSectionHrefs[section] = href;
        if (appModalReturnLocations.at(-1)?.threadTarget?.kind === "server") {
          storeLastThreadHref(href);
        }
        storeLastAppSection(section);
      }
    }
  };
  // A launch on the bare home page reopens the section the last session ended in; any other
  // URL is a deep link and wins.
  const restored = readLastAppSection();
  const initialPathname = router.state.location.pathname;
  const restore = (section: AppSection) => {
    options?.onInitialSection?.(section);
    void router.navigate({ href: sectionHomeHref(section), replace: true });
  };
  let unsubscribeExtension = () => {};
  if (initialPathname === "/" && restored === "extension" && !isExtensionAvailable()) {
    awaitingExtension = true;
    unsubscribeExtension = (options?.subscribeExtension ?? subscribeWebExtension)(() => {
      if (!awaitingExtension || !isExtensionAvailable()) return;
      awaitingExtension = false;
      unsubscribeExtension();
      if (router.state.location.pathname === "/") restore("extension");
    });
  } else if (initialPathname === "/" && restored !== "code") {
    restore(restored);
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
    unsubscribeExtension();
    unsubscribeLoad();
    unsubscribeResolved();
  };
}

/** The thread Settings or Usage opened over, for views mounted while the modal is open. */
export function getAppModalReturnThreadTarget() {
  return appModalReturnLocations.at(-1)?.threadTarget ?? null;
}

/** The section the current Settings or Usage modal opened over. */
export function appModalReturnSection(): AppSection {
  const returnHref = appModalReturnLocations.at(-1)?.href;
  if (!returnHref) return "code";
  return appSectionForPath(returnHref.split(/[?#]/, 1)[0] ?? "");
}

export function useNavigateToMainApp() {
  const navigate = useNavigate();
  return () => navigate({ href: mainAppHref ?? "/" });
}

/** Where a section opens: where it was left this session, else its home. */
export function appSectionHref(section: AppSection): string {
  return lastSectionHrefs[section] ?? sectionHomeHref(section);
}

/** Leaves Settings or Usage for the page that opened it. */
export function useCloseAppModal() {
  const navigate = useNavigate();
  const router = useRouter();
  return () => {
    const returnLocation = appModalReturnLocations.at(-1);
    const href = returnLocation?.href ?? "/";
    const returnIndex = returnLocation?.isHistoryEntry ? returnLocation.historyIndex : Number.NaN;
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
