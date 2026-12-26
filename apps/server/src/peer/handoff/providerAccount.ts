import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";

import { linkedSnapshotHash } from "../linkedSnapshotHash.ts";

// Instance IDs are local to a server. Compare the sign-in without putting a raw
// email or a stable cross-thread identifier in the import request.
export function handoffAccount(handoffId: string, { driver, auth }: ServerProvider) {
  if (auth.status !== "authenticated" || !auth.email || auth.endpointUnknown) return undefined;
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

export function matchHandoffProvider(
  handoffId: string,
  requested: ServerProvider["instanceId"],
  account: OrchestratorMcpThreadImportInput["providerAccount"],
  candidates: readonly ServerProvider[],
) {
  if (!account) return candidates.find((p) => p.instanceId === requested);

  const exact: ServerProvider[] = [];
  const partial: ServerProvider[] = [];
  let unidentified: ServerProvider | undefined;
  for (const provider of candidates) {
    const local = handoffAccount(handoffId, provider);
    // An API key or token reports no email, so it cannot contradict the account.
    if (!local && provider.instanceId === requested) unidentified = provider;
    if (local?.login !== account.login) continue;
    if (account.profile && local.profile && local.profile !== account.profile) continue;
    if (account.workspace && local.workspace && local.workspace !== account.workspace) continue;
    if (account.workspace && local.workspace && account.profile === local.profile)
      exact.push(provider);
    else partial.push(provider);
  }
  // A local ID alone cannot disambiguate workspaces on another machine.
  if (!exact.length && !partial.length) return unidentified;
  if (!exact.length) return partial.length === 1 ? partial[0] : undefined;
  return (
    exact.find((p) => p.instanceId === requested) ?? (exact.length === 1 ? exact[0] : undefined)
  );
}
