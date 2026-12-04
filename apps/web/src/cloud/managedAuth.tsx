import { useClerk } from "@clerk/react";
import { createCloudAccountService, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { appAtomRegistry } from "../rpc/atomRegistry";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkSessionToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, { accountId, readClerkSessionToken });
}

type ClerkInstance = ReturnType<typeof useClerk>;

// Spacetime maps Clerk's plain session token to the account identity, so no JWT template.
function clerkSessionTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () => (clerk.session ? await clerk.session.getToken() : null);
}

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
  const removal = await runAtomCommand(
    appAtomRegistry,
    environmentCatalog.removeRelayEnvironments,
    undefined,
    { reportFailure: false, reportDefect: false },
  );
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, clerkSessionTokenReader(source)),
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(clerk), [clerk]);
  return children;
}
