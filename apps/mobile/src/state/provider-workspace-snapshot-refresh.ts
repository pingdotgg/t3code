import { createProviderWorkspaceSnapshotRefreshAtomFamily } from "@t3tools/client-runtime/providerSkills";
import { useAtomMount } from "@effect/atom-react";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";

import { serverEnvironment } from "./server";

/** Shared by the composer and the model picker so one cwd scans once. */
export const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

export function ProviderSkillWorkspaceSnapshotRefresh(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly instanceId: ProviderInstanceId;
}) {
  useAtomMount(providerWorkspaceSnapshotRefresh(props));
  return null;
}
