import type { DesktopUpdateState } from "@t3tools/contracts/ipc";
import type { BackgroundNotice, ServerProvider } from "@t3tools/contracts/server";

/**
 * What the footer's mocked data sources return; each footer state's `setup` sets it.
 * Kept apart from sidebarFooter.fixture.tsx so `vi.mock` factories can import it
 * without importing the footer they mock.
 */
export const footerSource = {
  update: null as DesktopUpdateState | null,
  notices: [] as ReadonlyArray<BackgroundNotice>,
  providers: [] as ReadonlyArray<ServerProvider>,
  pullRequestsSupported: false,
  pathname: "/",
};
