import type { Clerk } from "@clerk/clerk-js";
import { useClerk } from "@clerk/react";
import {
  createCloudAccountService,
  ManagedRelay,
  restoreClerkSignIn,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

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

type ClerkInstance = ReturnType<typeof useClerk>;

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

let restoredAccountId: string | null = null;

/** A saved sign-in that loaded late looks like a new one: signed out, then an account. */
export const isRestoredAccount = (accountId: string) => accountId === restoredAccountId;

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
  restoredAccountId = null;
  const [removal, tokenReset] = await Promise.all([
    runAtomCommand(appAtomRegistry, environmentCatalog.removeRelayEnvironments, undefined, {
      reportFailure: false,
      reportDefect: false,
    }),
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
  ]);
  reportAtomCommandResult(tokenReset, { label: "cloud account cleanup" });
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
}

const managedRelayAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, clerkTokenReader(source)),
});

const CLERK_RELOAD_RETRY_MS = 2_000;
const CLERK_RELOAD_MAX_RETRY_MS = 30_000;

function restoreSignInWhenOnline(): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const reload = async (retryDelayMs: number) => {
    clearTimeout(retry);
    // useClerk() returns a wrapper that cannot load again; the global instance can.
    const { Clerk: clerk } = globalThis as { readonly Clerk?: Clerk };
    if (!clerk?.loaded || !navigator.onLine) return;
    const result = await settlePromise(() =>
      restoreClerkSignIn(clerk, (accountId) => {
        restoredAccountId = accountId;
      }),
    );
    if (result._tag === "Success" || stopped) return;
    clearTimeout(retry);
    retry = setTimeout(
      () => void reload(Math.min(retryDelayMs * 2, CLERK_RELOAD_MAX_RETRY_MS)),
      retryDelayMs,
    );
  };
  const onOnline = () => void reload(CLERK_RELOAD_RETRY_MS);
  window.addEventListener("online", onOnline);
  return () => {
    stopped = true;
    clearTimeout(retry);
    window.removeEventListener("online", onOnline);
  };
}

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(clerk), [clerk]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens for the browser's online event to finish a sign-in load that failed offline
  useEffect(restoreSignInWhenOnline, []);
  return children;
}
