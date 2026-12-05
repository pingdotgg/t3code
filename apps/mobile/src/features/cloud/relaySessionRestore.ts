import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

import { markPerfProbe } from "../../connection/app-state-wakeups";
import { appAtomRegistry } from "../../state/atom-registry";
import { resolveCloudPublicConfig } from "./publicConfig";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type ClerkTokenReader = () => Promise<string | null>;

const readNoToken: ClerkTokenReader = async () => null;

interface PendingClerkReaderHandoff {
  readonly accountId: string;
  readonly resolve: (read: ClerkTokenReader) => void;
}

let pendingHandoff: PendingClerkReaderHandoff | null = null;
let restoredAccountId: string | null = null;

function readSavedRelayAccountSync(): string | null {
  try {
    const getItem = SecureStore.getItem;
    return typeof getItem === "function" ? getItem(RELAY_ACCOUNT_KEY) : null;
  } catch {
    // A locked keychain or partial mock: Clerk activates the account once it loads.
    return null;
  }
}

/** Whether a relay session was synchronously restored at launch and is still active. */
export function hasRestoredRelaySession(): boolean {
  return restoredAccountId !== null;
}

/**
 * Cancels any pending Clerk-reader handoff for a restored account without forgetting the saved
 * account key. Called on detach so attaching a different account can never resolve the previous
 * account's in-flight read with the new account's Clerk token.
 */
export function cancelRestoredRelaySessionHandoff(): void {
  if (pendingHandoff !== null) {
    const { resolve } = pendingHandoff;
    pendingHandoff = null;
    resolve(readNoToken);
  }
  restoredAccountId = null;
}

/**
 * Activates the relay session of the account that was active when the app last ran, before
 * Clerk loads. A saved environment token for that account connects at once; a connect that
 * needs a new token waits until Clerk activates the same account and hands over its token reader.
 */
export function restoreRelaySession(): boolean {
  const config = resolveCloudPublicConfig();
  if (!config.relay.url || !config.clerk.publishableKey) return false;
  const accountId = readSavedRelayAccountSync();
  if (!accountId) return false;
  cancelRestoredRelaySessionHandoff();
  const clerkReader = new Promise<ClerkTokenReader>((resolve) => {
    pendingHandoff = { accountId, resolve };
  });
  restoredAccountId = accountId;
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: () => clerkReader.then((read) => read()),
  });
  markPerfProbe("relay-session-active");
  return true;
}

/** Records the active account for the next launch and hands its token reader to matching reads. */
export function rememberRelayAccount(accountId: string, read: ClerkTokenReader): void {
  if (pendingHandoff !== null) {
    const { accountId: restoredId, resolve } = pendingHandoff;
    pendingHandoff = null;
    // Never hand account B's Clerk token reader to an in-flight read started for account A.
    resolve(restoredId === accountId ? read : readNoToken);
  }
  restoredAccountId = null;
  try {
    void SecureStore.setItemAsync?.(RELAY_ACCOUNT_KEY, accountId)?.catch(() => undefined);
  } catch {
    // Best-effort persistence.
  }
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  cancelRestoredRelaySessionHandoff();
  try {
    void SecureStore.deleteItemAsync?.(RELAY_ACCOUNT_KEY)?.catch(() => undefined);
  } catch {
    // Best-effort removal.
  }
}
