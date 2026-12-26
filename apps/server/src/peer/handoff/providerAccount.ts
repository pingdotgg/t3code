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
  // The workspace arrives with the first rate-limit probe, and some sign-ins never report one.
  // `auth.profileId` is no part of this: it names a server's own sign-in registration.
  return {
    login,
    ...(auth.workspaceId && { workspace: digest(login, "workspace", auth.workspaceId) }),
  };
}

/**
 * The instance here that continues a moved thread: one known to be signed in to the thread's
 * account, else the requested id. `refusal` says why no run can start on it: the requested id
 * is known to be signed in to another account, or the instance is not enabled for the project.
 * Stale or pending snapshots are no evidence either way.
 */
export function handoffProviderInstance(input: {
  readonly handoffId: string;
  readonly requested: ServerProvider["instanceId"];
  readonly account: OrchestratorMcpThreadImportInput["providerAccount"];
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
  readonly projectId: ProjectId;
}): {
  readonly instanceId: ServerProvider["instanceId"];
  readonly refusal?: "otherAccount" | "notEnabled";
} {
  const { account, requested } = input;
  const enabled = (instanceId: ServerProvider["instanceId"]) =>
    resolveProjectProviderInstanceEnabled(input.settings, input.projectId, instanceId);
  const exact: ServerProvider[] = [];
  const partial: ServerProvider[] = [];
  let otherAccount = false;
  for (const provider of account === undefined ? [] : input.providers) {
    const local = handoffAccount(input.handoffId, provider);
    if (
      local === undefined ||
      !provider.enabled ||
      !isProviderAvailable(provider) ||
      provider.auth.status === "unauthenticated" ||
      !enabled(provider.instanceId)
    )
      continue;
    const workspaces = account?.workspace !== undefined && local.workspace !== undefined;
    if (local.login !== account?.login || (workspaces && local.workspace !== account.workspace)) {
      otherAccount ||= provider.instanceId === requested;
      continue;
    }
    (workspaces ? exact : partial).push(provider);
  }
  const withRequestedId = (providers: ReadonlyArray<ServerProvider>) =>
    providers.find((provider) => provider.instanceId === requested);
  const match =
    withRequestedId(exact) ??
    exact[0] ??
    // Instances that agree only on the login may be different workspaces of it.
    (partial.length === 1 ? partial[0] : withRequestedId(partial));
  if (match !== undefined) return { instanceId: match.instanceId };
  if (otherAccount) return { instanceId: requested, refusal: "otherAccount" };
  // Read from settings, not a status check: a run on this instance is rejected.
  return enabled(requested)
    ? { instanceId: requested }
    : { instanceId: requested, refusal: "notEnabled" };
}
