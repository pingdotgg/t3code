import {
  type CloudAccountSource,
  createCloudAccountService,
  makeCabriCodeAccountSource,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import type { CabriCodeAuthClient } from "./cabricodeAuthClient";
import {
  CabriCodeAuthRequestError,
  cabricodeAuthStore,
  loadCabriCodeAuthClient,
} from "./cabricodeAuth";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readClerkToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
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
  activate: ({ accountId }) =>
    activateManagedRelayAuthentication(accountId, cabricodeAuthStore.getJwt),
});

function useClientAtom<State>(atom: {
  readonly listen: (onChange: () => void) => () => void;
  readonly get: () => State;
}) {
  return useSyncExternalStore(atom.listen, atom.get);
}

// The client's own hooks are not statically known to React, so these read the atoms behind them.
export function useOrganizations(client: CabriCodeAuthClient) {
  type State = ReturnType<typeof client.useListOrganizations>;
  return useClientAtom<State>(client.$store.atoms.listOrganizations!).data;
}

export function useActiveOrganization(client: CabriCodeAuthClient) {
  type State = ReturnType<typeof client.useActiveOrganization>;
  return useClientAtom<State>(client.$store.atoms.activeOrganization!).data;
}

/** Whether to offer inviting people to the active organization. The server decides for itself. */
export function useCanInviteMembers(client: CabriCodeAuthClient): boolean {
  type MemberRole = ReturnType<typeof client.useActiveMemberRole>;
  type Session = ReturnType<typeof client.useSession>;
  const memberRole = useClientAtom<MemberRole>(client.$store.atoms.activeMemberRole!).data?.role;
  const session = useClientAtom<Session>(client.$store.atoms.session!).data;
  return (
    session?.user.role === "superadmin" ||
    (memberRole?.split(",").some((role) => role === "owner" || role === "admin") ?? false)
  );
}

async function setActiveOrganization(organizationId: string): Promise<void> {
  const client = await loadCabriCodeAuthClient();
  const { error } = await client.organization.setActive({ organizationId });
  if (error) throw CabriCodeAuthRequestError.from(error);
}

/**
 * Relay credentials belong to the organization that was active when they were issued, so a switch
 * drops them and starts the relay session over.
 */
export async function switchActiveOrganization(
  organizationId: string,
  setActive = setActiveOrganization,
): Promise<void> {
  await setActive(organizationId);
  // Swapping the session in place would keep its readers, so it has to go away first.
  deactivateManagedRelayAuthentication();
  await resetRelayTokenCache("cloud organization switch");
  // The account service activates any other account by itself.
  const state = managedRelayAccountService.getState();
  if (state._tag === "Active") {
    activateManagedRelayAuthentication(state.accountId, cabricodeAuthStore.getJwt);
  }
}

export const attachManagedRelayAccount = () =>
  managedRelayAccountService.attach(cabricodeAccountSource);

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the auth session to the managed relay account service for the provider's lifetime
  useEffect(attachManagedRelayAccount, []);
  return children;
}
