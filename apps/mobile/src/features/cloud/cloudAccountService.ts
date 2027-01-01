import {
  type CloudAccountSource,
  createCloudAccountService,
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

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { storeOrgDefaults } from "../../state/cabricodeOrgDefaults";
import { relayEnvironmentDiscovery } from "../../state/relay";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { getJwt, signOut } from "./cabricodeAuth";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { refreshManagedRelayEnvironments } from "./managedRelayState";
import { relaySessionRestore } from "./relaySessionRestore";

export function deactivateCloudRelayAccount(): void {
  relaySessionRestore.forget();
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
  readSignIn?: ManagedRelaySessionInput["readSignIn"],
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: relaySessionRestore.remember(accountId, tokenProvider),
    ...(readSignIn ? { readSignIn } : {}),
  });
}

const cleanUpCloudAccount = async (accountId: string | null, wasActive: boolean) => {
  storeOrgDefaults(null);
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
  const results = await Promise.all([
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
    ...(wasActive
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(getJwt)),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
};

export const cloudAccountService = createCloudAccountService<CloudAccountSource>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // Restoring drafts must not hold up machines whose token expired while the app was closed.
  onAccountObserved: (accountId) =>
    relaySessionRestore.observe(accountId, { readClerkToken: getJwt }),
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ accountId, wasActive }) => cleanUpCloudAccount(accountId, wasActive),
  prepare: async ({ accountId, isCurrent }) => {
    // Neither waits for the launch to end: the list would show another account's threads, and a
    // quick exit would leave the Live Activity to the background, where iOS creates none.
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount, false);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, getJwt);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});

/**
 * Relay credentials, saved routes and the server list belong to the organization that was active
 * when they were read, so changing it (switching, joining or leaving) drops them and reads again.
 */
export async function changeOrganization(change: () => Promise<unknown>): Promise<void> {
  await change();
  // Swapping the session in place would keep its readers, so it has to go away first.
  setManagedRelaySession(appAtomRegistry, null);
  const accountId = await getComposerCloudAccountId();
  const [cleanUp] = await Promise.allSettled([
    cleanUpCloudAccount(accountId, false).then(() =>
      accountId === null ? undefined : restoreCloudComposerDrafts(accountId),
    ),
  ]);
  // The account service activates any other account by itself.
  const state = cloudAccountService.getState();
  if (state._tag === "Active") activateCloudRelayAccount(state.accountId, getJwt);
  refreshManagedRelayEnvironments();
  await runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refreshAfterMutation, undefined);
  if (cleanUp.status === "rejected") throw cleanUp.reason;
}

/** Stops the relay's pushes while the session can still authorize it, then ends the session. */
export async function signOutOfCloud(): Promise<void> {
  const unregistered = await settleAsyncResult(() =>
    runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(getJwt)),
  );
  reportAtomCommandResult(unregistered, { label: "cloud account sign-out" });
  await signOut();
}
