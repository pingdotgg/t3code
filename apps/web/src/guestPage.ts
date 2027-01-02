/**
 * The page a guest link opens, as in the contracts' guestShare. Not imported from there: the
 * bootstrap loads this file before the app, and would load every contract schema with it.
 */
export const GUEST_PAGE_PATH = "/guest";

export function isGuestPage(): boolean {
  return window.location.pathname === GUEST_PAGE_PATH;
}
