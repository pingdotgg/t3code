import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";

import { linkedSnapshotHash } from "../linkedSnapshotHash.ts";

// Instance IDs are local to a server. Compare the sign-in without putting a raw
// email or a stable cross-thread identifier in the import request.
export function handoffAccount(handoffId: string, { driver, auth }: ServerProvider) {
  // Some providers report the email before a session has checked the sign-in.
  if (!auth.email || auth.endpointUnknown) return undefined;
  const digest = (...parts: (string | undefined)[]) =>
    linkedSnapshotHash(JSON.stringify([handoffId, ...parts]));
  const login = digest(driver, auth.email.trim().toLowerCase(), auth.endpoint);
  // Managed Codex reports an OAuth client ID that CLI Codex omits. The workspace
  // can also be missing until the first rate-limit probe completes.
  return {
    login,
    ...(auth.profileId && { profile: digest(login, "profile", auth.profileId) }),
    ...(auth.workspaceId && { workspace: digest(login, "workspace", auth.workspaceId) }),
  };
}

/**
 * Prefers the thread's own account. Without one here, the thread continues on the usable
 * instance with the requested id, whichever account that is signed in to.
 */
export function matchHandoffProvider(
  handoffId: string,
  requested: ServerProvider["instanceId"],
  account: OrchestratorMcpThreadImportInput["providerAccount"],
  usable: readonly ServerProvider[],
) {
  const exact: ServerProvider[] = [];
  const partial: ServerProvider[] = [];
  for (const provider of usable) {
    const local = account && handoffAccount(handoffId, provider);
    if (!local || local.login !== account.login) continue;
    if (account.profile && local.profile && local.profile !== account.profile) continue;
    if (account.workspace && local.workspace && local.workspace !== account.workspace) continue;
    if (account.workspace && local.workspace && account.profile === local.profile)
      exact.push(provider);
    else partial.push(provider);
  }
  const withRequestedId = (providers: readonly ServerProvider[]) =>
    providers.find((provider) => provider.instanceId === requested);
  return (
    withRequestedId(exact) ??
    exact[0] ??
    withRequestedId(partial) ??
    partial[0] ??
    withRequestedId(usable)
  );
}
