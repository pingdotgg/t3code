import type { getClerkInstance } from "@clerk/expo";
import { createCloudAccountService, setManagedRelaySession } from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessAccount,
  setAgentAwarenessAccount,
  unregisterAgentAwarenessDevice,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessAccount(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  sessionTokenProvider: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkSessionToken: sessionTokenProvider,
  });
  // Push registration acts as the account through the session set above.
  setAgentAwarenessAccount(accountId);
}

function clerkSessionTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () => (clerk.session ? await clerk.session.getToken() : null);
}

// Unregisters pushes even when removing the environments fails, so a
// signed-out phone stops getting the account's pushes.
const cleanUpCloudAccount = async (accountId: string | null, wasActive: boolean) => {
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  const results = await Promise.all(
    wasActive
      ? [settleAsyncResult(() => runtime.runPromiseExit(unregisterAgentAwarenessDevice()))]
      : [],
  );
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessAccount();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ accountId, wasActive }) => cleanUpCloudAccount(accountId, wasActive),
  prepare: async ({ accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(storedAccount, false);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, clerkSessionTokenReader(source));
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
