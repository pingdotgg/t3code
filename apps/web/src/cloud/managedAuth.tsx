import {
  type CloudAccountSource,
  createCloudAccountService,
  makeCabriCodeAccountSource,
  ManagedRelay,
  type ManagedRelaySessionInput,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { cabricodeAuthStore } from "./cabricodeAuth";
import { storeOrgDefaults } from "./cabricodeOrgDefaultsState";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
  readSignIn?: ManagedRelaySessionInput["readSignIn"],
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
    ...(readSignIn ? { readSignIn } : {}),
  });
}

async function resetRelayTokenCache(label: string): Promise<void> {
  const reset = await settleAsyncResult(() =>
    runtime.runPromiseExit(
      ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
    ),
  );
  reportAtomCommandResult(reset, { label });
}

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
  storeOrgDefaults(null);
  const [removal] = await Promise.all([
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, undefined, {
      reportFailure: false,
      reportDefect: false,
    }),
    resetRelayTokenCache("cloud account cleanup"),
  ]);
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const cabricodeAccountSource = makeCabriCodeAccountSource(cabricodeAuthStore);

const managedRelayAccountService = createCloudAccountService<CloudAccountSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  // No `readSignIn`: hosts check that proof against Clerk, and our only token is the relay's own,
  // which would let a host act for the account.
  activate: ({ accountId }) =>
    activateManagedRelayAuthentication(accountId, cabricodeAuthStore.getJwt),
});

/**
 * Relay credentials and saved routes belong to the organization that was active when they were
 * issued, so changing it (switching, joining or leaving) drops both and starts the session over.
 */
export async function changeOrganization(change: () => Promise<unknown>): Promise<void> {
  await change();
  // Swapping the session in place would keep its readers, so it has to go away first.
  deactivateManagedRelayAuthentication();
  const [cleanUp] = await Promise.allSettled([cleanUpManagedRelayAccount()]);
  // The account service activates any other account by itself.
  const state = managedRelayAccountService.getState();
  if (state._tag === "Active") {
    activateManagedRelayAuthentication(state.accountId, cabricodeAuthStore.getJwt);
  }
  if (cleanUp.status === "rejected") throw cleanUp.reason;
}

export const attachManagedRelayAccount = () =>
  managedRelayAccountService.attach(cabricodeAccountSource);

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the auth session to the managed relay account service for the provider's lifetime
  useEffect(attachManagedRelayAccount, []);
  return children;
}
