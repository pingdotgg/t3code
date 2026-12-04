import { LAN_GROUP_BROWSER_APP_PATH, LAN_GROUP_BROWSER_JOIN_PATH } from "@t3tools/contracts";

/**
 * The pages a browser member opens on the group port. Like the guest page, they run with no T3
 * session and no environment connection, and without the app shell.
 */
export function isLanGroupBrowserPath(pathname: string): boolean {
  return pathname === LAN_GROUP_BROWSER_JOIN_PATH || pathname === LAN_GROUP_BROWSER_APP_PATH;
}

export function isLanGroupBrowserPage(): boolean {
  return typeof window !== "undefined" && isLanGroupBrowserPath(window.location.pathname);
}
