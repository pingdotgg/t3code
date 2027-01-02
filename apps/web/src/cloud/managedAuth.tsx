import type { Clerk } from "@clerk/clerk-js";
import { useClerk } from "@clerk/react";
import { clerkUIScriptUrl } from "@clerk/react/internal";
import {
  createCloudAccountService,
  isClientFromClerkApi,
  ManagedRelay,
  type ManagedRelaySessionInput,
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
  readSignIn?: ManagedRelaySessionInput["readSignIn"],
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken,
    ...(readSignIn ? { readSignIn } : {}),
  });
}

type ClerkInstance = ReturnType<typeof useClerk>;

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

/** The plain session token only says who is signed in. Fresh, so a sign-out elsewhere shows. */
const signInReader = (clerk: ClerkInstance) => () => {
  const { session } = clerk;
  return session
    ? { id: session.id, readToken: () => session.getToken({ skipCache: true }) }
    : null;
};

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
    activateManagedRelayAuthentication(accountId, clerkTokenReader(source), signInReader(source)),
});

const CLERK_RELOAD_RETRY_MS = 2_000;
const CLERK_RELOAD_MAX_RETRY_MS = 30_000;

/**
 * clerk-js never asks again after an offline launch. Without its scripts the first
 * load fails and has to run again; with them it finishes signed out, and loading
 * again brings the client back without selecting a session.
 */
async function restoreClerkSignIn(clerk: ClerkInstance): Promise<void> {
  // Neither reload call is public API. If a Clerk update drops one, trying again cannot help.
  if (!clerk.loaded) {
    // Only a failed load may start over; a second one next to a running load would load Clerk twice.
    if (clerk.status === "error") {
      const loader = clerk as ClerkInstance & {
        readonly options: { __internal_clerkUIUrl?: string };
        readonly getEntryChunks?: () => Promise<void>;
      };
      if (!loader.getEntryChunks) return;
      // Without an address, @clerk/electron hands back its first failed script load for good.
      loader.options.__internal_clerkUIUrl = clerkUIScriptUrl({
        publishableKey: clerk.publishableKey,
      });
      await loader.getEntryChunks();
    }
    if (!clerk.loaded) throw new Error("Clerk has not loaded yet.");
  }
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- Clerk's client, not an environment RPC client
  const readClient = () => clerk.client;
  const answeredSignedOut =
    isClientFromClerkApi(readClient()) && readClient().signedInSessions.length === 0;
  if (clerk.session || answeredSignedOut) return;
  // useClerk() returns a wrapper that cannot reload; the global instance can.
  const { Clerk: loaded } = globalThis as unknown as {
    readonly Clerk: Partial<Pick<Clerk, "__internal_reloadInitialResources">>;
  };
  if (!loaded.__internal_reloadInitialResources) return;
  await loaded.__internal_reloadInitialResources();
  const reloaded = readClient();
  // A refused reload can resolve like an empty one, but Clerk's API always answers with a client.
  if (!isClientFromClerkApi(reloaded)) throw new Error("Clerk's API did not answer.");
  const session =
    reloaded.signedInSessions.find(({ id }) => id === reloaded.lastActiveSessionId) ??
    reloaded.signedInSessions[0];
  if (!session || clerk.session) return;
  restoredAccountId = session.user.id;
  try {
    await clerk.setActive({ session: session.id });
  } catch (error) {
    restoredAccountId = null;
    throw error;
  }
}

function restoreSignInWhenOnline(clerk: ClerkInstance): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let queue = Promise.resolve();
  const restore = (retryDelayMs: number) => {
    queue = queue.then(async () => {
      clearTimeout(retry);
      if (stopped || !navigator.onLine) return;
      const result = await settlePromise(() => restoreClerkSignIn(clerk));
      if (result._tag === "Success" || stopped) return;
      retry = setTimeout(
        () => restore(Math.min(retryDelayMs * 2, CLERK_RELOAD_MAX_RETRY_MS)),
        retryDelayMs,
      );
    });
  };
  const onOnline = () => restore(CLERK_RELOAD_RETRY_MS);
  window.addEventListener("online", onOnline);
  // DNS can fail at startup without the browser ever going offline. Give Clerk
  // its first attempt, then let the same backoff cover a late failure.
  if (navigator.onLine && !clerk.session) retry = setTimeout(onOnline, CLERK_RELOAD_RETRY_MS);
  // A pending check could restore the session while a later sign-out is in flight.
  const unsubscribe = clerk.addListener(({ session }) => {
    if (session) clearTimeout(retry);
  });
  return () => {
    stopped = true;
    unsubscribe();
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retries a failed sign-in on startup and when the browser comes online
  useEffect(() => restoreSignInWhenOnline(clerk), [clerk]);
  return children;
}
