import { createProviderWorkspaceSnapshotRefreshAtomFamily } from "@t3tools/client-runtime/providerSkills";

import { serverEnvironment } from "./server.ts";

/**
 * Providers load their skills and slash commands per checkout on demand; subscribing scans the
 * cwd once and rescans when the snapshot goes stale. Shared so one cwd scans once.
 */
export const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});
