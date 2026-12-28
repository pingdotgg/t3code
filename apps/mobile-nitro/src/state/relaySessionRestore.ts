import { type ConnectionCatalogEntry, hasRelayRoute } from "@t3tools/client-runtime/connection";
import { setManagedRelaySession } from "@t3tools/client-runtime/relay";

import { t3Platform } from "../platform/native.ts";
import { markPerf } from "../platform/startupTrace.ts";
import { appAtomRegistry } from "./registry.ts";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type TokenReader = () => Promise<string | null>;

const readNoToken: TokenReader = async () => null;

let pendingHandoff:
  | { readonly accountId: string; readonly resolve: (read: TokenReader) => void }
  | undefined;
let restored = false;
let accountLoaded = false;

function cancelHandoff(): void {
  pendingHandoff?.resolve(readNoToken);
  pendingHandoff = undefined;
}

/**
 * Activates the relay session of the account that was signed in when the app last ran, before
 * the session is read. A saved environment token for that account connects at once; a connect that
 * needs a new token waits until the session names the same account and hands over its token reader.
 */
export function restoreRelaySession(entries: Iterable<ConnectionCatalogEntry>): void {
  // Launch only: once the session has named the account, its own reader is the one to keep.
  if (restored || accountLoaded) return;
  // Only an environment reached through T3 Connect pays for the Keychain read.
  let usesRelay = false;
  for (const entry of entries) usesRelay ||= entry.enabled && hasRelayRoute(entry);
  if (!usesRelay) return;
  restored = true;
  let accountId: string | undefined;
  try {
    accountId = t3Platform().getSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A locked Keychain: the account activates once its session is read.
    return;
  }
  if (accountId === undefined || accountId === "") return;
  const restoredAccountId = accountId;
  const accountReader = new Promise<TokenReader>((resolve) => {
    pendingHandoff = { accountId: restoredAccountId, resolve };
  });
  setManagedRelaySession(appAtomRegistry, {
    accountId: restoredAccountId,
    readClerkToken: () => accountReader.then((read) => read()),
  });
  markPerf("relay-session-active");
}

/** Records the signed-in account for the next launch and hands its reader to waiting reads. */
export function rememberRelayAccount(accountId: string, read: TokenReader): void {
  accountLoaded = true;
  // Another account's reads never get this account's token.
  pendingHandoff?.resolve(pendingHandoff.accountId === accountId ? read : readNoToken);
  pendingHandoff = undefined;
  try {
    if (t3Platform().getSecureItem(RELAY_ACCOUNT_KEY) !== accountId) {
      t3Platform().setSecureItem(RELAY_ACCOUNT_KEY, accountId);
    }
  } catch {
    // Without the record the next launch waits for the session.
  }
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  accountLoaded = true;
  cancelHandoff();
  try {
    t3Platform().removeSecureItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A stale record only restores a session that is replaced or ended once it is read.
  }
}
