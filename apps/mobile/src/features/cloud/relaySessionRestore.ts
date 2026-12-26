import { type ConnectionCatalogEntry, hasRelayRoute } from "@t3tools/client-runtime/connection";
import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type ClerkTokenReader = () => Promise<string | null>;

const readNoToken: ClerkTokenReader = async () => null;

let pendingHandoff:
  | { readonly accountId: string; readonly resolve: (read: ClerkTokenReader) => void }
  | undefined;
let restored = false;
let clerkLoaded = false;
// Serialized so a sign-out's delete never lands after the next sign-in's write.
let recordWrites: Promise<void> = Promise.resolve();

function updateRecord(write: () => Promise<void>): void {
  // Without the record the next launch waits for Clerk, as it did before.
  recordWrites = recordWrites.then(write).catch(() => undefined);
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
  let accountId: string | null;
  try {
    accountId = SecureStore.getItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A locked Keychain: Clerk activates the account once it loads.
    return;
  }
  if (accountId === null || accountId === "") return;
  const restoredAccountId = accountId;
  const clerkReader = new Promise<ClerkTokenReader>((resolve) => {
    pendingHandoff = { accountId: restoredAccountId, resolve };
  });
  setManagedRelaySession(appAtomRegistry, {
    accountId: restoredAccountId,
    readClerkToken: () => clerkReader.then((read) => read()),
  });
}

/**
 * Clerk named the signed-in account. A restored session of that account gets its token reader;
 * a restored session of another account ends, so its environments never connect as that account.
 */
export function handOffRestoredRelaySession(accountId: string, read: ClerkTokenReader): void {
  clerkLoaded = true;
  const handoff = pendingHandoff;
  if (handoff === undefined) return;
  pendingHandoff = undefined;
  const sameAccount = handoff.accountId === accountId;
  handoff.resolve(sameAccount ? read : readNoToken);
  if (sameAccount) return;
  setManagedRelaySession(appAtomRegistry, null);
  // Activation records the new account later; until then a failed or killed launch must not
  // restore the old one again.
  updateRecord(() => SecureStore.deleteItemAsync(RELAY_ACCOUNT_KEY));
}

/** Records the activated account so the next launch restores its session before Clerk loads. */
export function rememberRelayAccount(accountId: string, read: ClerkTokenReader): void {
  handOffRestoredRelaySession(accountId, read);
  updateRecord(async () => {
    if ((await SecureStore.getItemAsync(RELAY_ACCOUNT_KEY)) === accountId) return;
    await SecureStore.setItemAsync(RELAY_ACCOUNT_KEY, accountId);
  });
}

/** Clerk is no longer observed: waiting reads get no token, and the record stays for later. */
export function cancelRelaySessionRestore(): void {
  clerkLoaded = true;
  pendingHandoff?.resolve(readNoToken);
  pendingHandoff = undefined;
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  cancelRelaySessionRestore();
  updateRecord(() => SecureStore.deleteItemAsync(RELAY_ACCOUNT_KEY));
}
