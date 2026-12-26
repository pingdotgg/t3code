import type { OrchestratorMcpThreadImportInput } from "@t3tools/contracts/orchestratorMcp";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

// Instance IDs are local to a server. Compare the sign-in without putting a raw
// email or a stable cross-thread identifier in the import request.
export const handoffAccount = Effect.fnUntraced(function* (
  crypto: Digest.Digest["Service"],
  handoffId: string,
  provider: ServerProvider,
) {
  const { driver, auth } = provider;
  if (auth.status !== "authenticated" || !auth.email || auth.endpointUnknown) return undefined;
  const digest = (parts: ReadonlyArray<string | undefined>) =>
    crypto
      .digest(Digest.sha256, new TextEncoder().encode(JSON.stringify([handoffId, ...parts])))
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const login = yield* digest([
    driver,
    auth.email.trim().toLowerCase(),
    auth.profileId,
    auth.endpoint,
  ]);
  // Codex can report the login before the first rate-limit probe supplies the workspace.
  return auth.workspaceId
    ? { login, workspace: yield* digest([login, auth.workspaceId]) }
    : { login };
});

export const matchHandoffProvider = Effect.fnUntraced(function* (
  crypto: Digest.Digest["Service"],
  input: OrchestratorMcpThreadImportInput,
  candidates: readonly ServerProvider[],
) {
  const requested = input.modelSelection.instanceId;
  const account = input.providerAccount;
  if (!account) return candidates.find((p) => p.instanceId === requested);

  const exact: ServerProvider[] = [];
  const partial: ServerProvider[] = [];
  for (const provider of candidates) {
    const local = yield* handoffAccount(crypto, input.source.handoffId, provider);
    if (local?.login !== account.login) continue;
    if (!account.workspace || !local.workspace) partial.push(provider);
    else if (local.workspace === account.workspace) exact.push(provider);
  }
  // A local ID alone cannot disambiguate workspaces on another machine.
  if (!exact.length) return partial.length === 1 ? partial[0] : undefined;
  return (
    exact.find((p) => p.instanceId === requested) ?? (exact.length === 1 ? exact[0] : undefined)
  );
});
