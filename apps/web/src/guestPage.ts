import { parseUrl } from "@t3tools/shared/url";

/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";

export function isGuestPage(): boolean {
  return window.location.pathname === GUEST_PAGE_PATH;
}

/** Whether a link leads into the app, where a guest has no session and is only asked to pair. */
export function leavesGuestPageForApp(href: string): boolean {
  const url = parseUrl(href, window.location.href);
  return url !== null && url.origin === window.location.origin && url.pathname !== GUEST_PAGE_PATH;
}
