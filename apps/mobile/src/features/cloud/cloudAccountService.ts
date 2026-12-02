import type { getClerkInstance } from "@clerk/expo";
import {
  createCloudAccountService,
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

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

export function deactivateCloudRelayAccount(): void {
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

// Keeps the account's last session after Clerk drops it. Clerk cannot mint a
// token for an ended session, but a native sign-out leaves its cached token
// readable, which device unregistration needs.
function accountTokenReader(clerk: ClerkInstance, accountId: string): () => Promise<string | null> {
  let session: ClerkInstance["session"] = null;
  return async () => {
    const isCurrent = clerk.session?.user.id === accountId;
    if (isCurrent) session = clerk.session;
    if (!session) return null;
    const options = resolveRelayClerkTokenOptions();
    return await session.getToken(isCurrent ? options : { ...options, skipCache: false });
  };
}

let activeClerkTokenProvider: (() => Promise<string | null>) | null = null;

const cleanUpCloudAccount = async (accountId: string | null, wasActive: boolean) => {
  const tokenProvider = wasActive ? activeClerkTokenProvider : null;
  // Read before removal, while the departing session's cached token is freshest.
  const clerkToken = tokenProvider ? tokenProvider() : Promise.resolve(null);
  clerkToken.catch(() => undefined);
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
            runtime.runPromiseExit(unregisterAgentAwarenessDeviceForCurrentUser(() => clerkToken)),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
  if (activeClerkTokenProvider === tokenProvider) activeClerkTokenProvider = null;
};

export const cloudAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    releaseAgentAwarenessRelayTokenProvider();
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
    const tokenProvider = accountTokenReader(source, accountId);
    activeClerkTokenProvider = tokenProvider;
    // Warms Clerk's token cache so a sign-out cleanup can still read a token.
    void tokenProvider().catch(() => null);
    activateCloudRelayAccount(accountId, tokenProvider);
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
