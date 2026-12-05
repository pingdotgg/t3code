import { type ConnectionCatalogEntry, hasRelayRoute } from "@t3tools/client-runtime/connection";
import { setManagedRelaySession } from "@t3tools/client-runtime/relay";

import { t3Platform } from "../platform/native.ts";
import { markPerf } from "../platform/startupTrace.ts";
import { appAtomRegistry } from "./registry.ts";

// Shared with apps/mobile, and read by native before it opens a relay socket at launch.
const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type ClerkTokenReader = () => Promise<string | null>;

const readNoToken: ClerkTokenReader = async () => null;

let pendingHandoff:
  | { readonly accountId: string; readonly resolve: (read: ClerkTokenReader) => void }
  | undefined;
let restored = false;
let clerkLoaded = false;

function cancelHandoff(): void {
  pendingHandoff?.resolve(readNoToken);
  pendingHandoff = undefined;
}

/**
 * Activates the relay session of the account that was signed in when the app last ran, before
 * Clerk loads. A saved environment token for that account connects at once; a connect that
 * needs a new token waits until Clerk names the same account and hands over its token reader.
 */
export function restoreRelaySession(entries: Iterable<ConnectionCatalogEntry>): void {
  // Launch only: once Clerk has named the account, its own reader is the one to keep.
  if (restored || clerkLoaded) return;
  // Only an environment reached through T3 Connect pays for the Keychain read.
  let usesRelay = false;
  for (const entry of entries) usesRelay ||= entry.enabled && hasRelayRoute(entry);
  if (!usesRelay) return;
  restored = true;
  let accountId: string | undefined;
  try {
    accountId = t3Platform().getSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A locked Keychain: Clerk activates the account once it loads.
    return;
  }
  if (accountId === undefined || accountId === "") return;
  const restoredAccountId = accountId;
  const clerkReader = new Promise<ClerkTokenReader>((resolve) => {
    pendingHandoff = { accountId: restoredAccountId, resolve };
  });
  setManagedRelaySession(appAtomRegistry, {
    accountId: restoredAccountId,
    readClerkToken: () => clerkReader.then((read) => read()),
  });
  markPerf("relay-session-active");
}

/** Records the signed-in account for the next launch and hands its reader to waiting reads. */
export function rememberRelayAccount(accountId: string, read: ClerkTokenReader): void {
  clerkLoaded = true;
  // Another account's reads never get this account's token.
  pendingHandoff?.resolve(pendingHandoff.accountId === accountId ? read : readNoToken);
  pendingHandoff = undefined;
  try {
    if (t3Platform().getSecureItem(RELAY_ACCOUNT_KEY) !== accountId) {
      t3Platform().setSecureItem(RELAY_ACCOUNT_KEY, accountId);
    }
  } catch {
    // Without the record the next launch waits for Clerk, as it did before.
  }
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  clerkLoaded = true;
  cancelHandoff();
  try {
    t3Platform().removeSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // Native refuses a relay socket whose token belongs to another account anyway.
  }
}
