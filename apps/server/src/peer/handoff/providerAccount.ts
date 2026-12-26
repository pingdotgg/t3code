import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";

import { linkedSnapshotHash } from "../linkedSnapshotHash.ts";

// Instance ids are local to a server. Compare the sign-in without putting a raw
// email or a stable cross-thread identifier in the import request.
export function handoffAccount(handoffId: string, { driver, auth }: ServerProvider) {
  // An instance whose routing is unknown may not be signed in where its email says.
  if (!auth.email || auth.endpointUnknown) return undefined;
  const digest = (...parts: ReadonlyArray<string | undefined>) =>
    linkedSnapshotHash(JSON.stringify([handoffId, ...parts]));
  const login = digest(driver, auth.email.trim().toLowerCase(), auth.endpoint);
  // Either can be missing on one side: managed Codex reports a profile that CLI Codex
  // omits, and the workspace arrives with the first rate-limit probe.
  return {
    login,
    ...(auth.profileId && { profile: digest(login, "profile", auth.profileId) }),
    ...(auth.workspaceId && { workspace: digest(login, "workspace", auth.workspaceId) }),
  };
}

/**
 * The instance here that continues a moved thread. It leaves the requested id only for an
 * enabled instance known to be signed in to the thread's account. Provider snapshots can be
 * stale or still pending, so they never count against the requested id.
 */
export function handoffProviderInstance(input: {
  readonly handoffId: string;
  readonly requested: ServerProvider["instanceId"];
  readonly account: OrchestratorMcpThreadImportInput["providerAccount"];
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId;
}): ServerProvider["instanceId"] {
  const { account, requested } = input;
  if (account === undefined) return requested;
  const exact: ServerProvider[] = [];
  const partial: ServerProvider[] = [];
  for (const provider of input.providers) {
    const local = handoffAccount(input.handoffId, provider);
    if (
      local?.login !== account.login ||
      !provider.enabled ||
      !isProviderAvailable(provider) ||
      provider.auth.status === "unauthenticated" ||
      !resolveProjectProviderInstanceEnabled(input.settings, input.projectId, provider.instanceId)
    )
      continue;
    if (account.profile && local.profile && local.profile !== account.profile) continue;
    if (account.workspace && local.workspace && local.workspace !== account.workspace) continue;
    if (provider.instanceId === requested) return requested;
    const known = account.workspace === local.workspace && account.profile === local.profile;
    (known ? exact : partial).push(provider);
  }
  // Instances that agree only on the login may be different workspaces of it.
  const match = exact[0] ?? (partial.length === 1 ? partial[0] : undefined);
  return match?.instanceId ?? requested;
}
