import { setManagedRelaySession } from "@t3tools/client-runtime/relay";
import * as SecureStore from "expo-secure-store";

import { appAtomRegistry } from "../../state/atom-registry";
import { perfProbe } from "../development/perf-probe-hooks";
import { resolveCloudPublicConfig } from "./publicConfig";

const RELAY_ACCOUNT_KEY = "t3code.cloud.relay-account";

type ClerkTokenReader = () => Promise<string | null>;

const readNoToken: ClerkTokenReader = async () => null;

let handOffClerkReader: ((read: ClerkTokenReader) => void) | null = null;

/**
 * Activates the relay session of the account that was active when the app last ran, before
 * Clerk loads. A saved environment token for that account connects at once; a connect that
 * needs a new token waits until Clerk activates the account and its token reader is handed over.
 */
export function restoreRelaySession(): void {
  const config = resolveCloudPublicConfig();
  if (!config.relay.url || !config.clerk.publishableKey) return;
  let accountId: string | null;
  try {
    accountId = SecureStore.getItem(RELAY_ACCOUNT_KEY);
  } catch {
    // A locked keychain: Clerk activates the account after it loads, as without a saved one.
    return;
  }
  if (!accountId) return;
  const clerkReader = new Promise<ClerkTokenReader>((resolve) => {
    handOffClerkReader = resolve;
  });
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: () => clerkReader.then((read) => read()),
  });
  perfProbe?.mark("relay-session-active");
}

/** Records the active account for the next launch and hands its token reader to waiting reads. */
export function rememberRelayAccount(accountId: string, read: ClerkTokenReader): void {
  handOffClerkReader?.(read);
  handOffClerkReader = null;
  void SecureStore.setItemAsync(RELAY_ACCOUNT_KEY, accountId).catch(() => undefined);
}

/** The account left: nothing restores it at the next launch, and waiting reads get no token. */
export function forgetRelayAccount(): void {
  handOffClerkReader?.(readNoToken);
  handOffClerkReader = null;
  void SecureStore.deleteItemAsync(RELAY_ACCOUNT_KEY).catch(() => undefined);
}
