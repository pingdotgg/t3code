import { SHARED_ARTIFACT_PAGE_PATH } from "@t3tools/contracts/sharedArtifactPaths";

/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";

export function isGuestPage(): boolean {
  const { pathname } = window.location;
  // T4: a shared artifact's page has no session either, and must not look for a server to join.
  return (
    pathname === GUEST_PAGE_PATH ||
    pathname === SHARED_ARTIFACT_PAGE_PATH ||
    pathname === `${SHARED_ARTIFACT_PAGE_PATH}/`
  );
}
