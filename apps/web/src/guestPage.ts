import { GUEST_PAGE_PATH } from "@t3tools/contracts/guestShare";

export { GUEST_PAGE_PATH };

export function isGuestPage(): boolean {
  return window.location.pathname === GUEST_PAGE_PATH;
}
