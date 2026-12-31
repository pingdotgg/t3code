import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { hasRelayRoute } from "../connection/routes.ts";
import { type ManagedRelaySessionInput, setManagedRelaySession } from "./managedRelayState.ts";

type ClerkTokenReader = ManagedRelaySessionInput["readClerkToken"];

const readNoToken: ClerkTokenReader = async () => null;

/** Secure storage for the account ID. Each may throw, such as while the Keychain is locked. */
export interface RelayAccountStorage {
  readonly get: () => string | null | undefined;
  readonly set: (accountId: string) => void;
  readonly remove: () => void;
}

export interface RelaySessionRestore {
  /**
   * Activates the relay session of the account that was signed in when the app last ran, before
   * Clerk loads. A saved environment token for that account connects at once; a connect that
   * needs a new token waits until Clerk names the same account and hands over its token reader.
   * Returns whether it activated one.
   */
  readonly restore: (entries: Iterable<ConnectionCatalogEntry>) => boolean;
  /** Records the signed-in account for the next launch and hands its reader to waiting reads. */
  readonly remember: (accountId: string, read: ClerkTokenReader) => void;
  /** The account left: nothing restores it at the next launch, and waiting reads get no token. */
  readonly forget: () => void;
}

export function createRelaySessionRestore(
  registry: AtomRegistry.AtomRegistry,
  storage: RelayAccountStorage,
): RelaySessionRestore {
  let pendingHandoff:
    | { readonly accountId: string; readonly resolve: (read: ClerkTokenReader) => void }
    | undefined;
  let restored = false;
  let clerkLoaded = false;
  const handOver = (read: (accountId: string) => ClerkTokenReader) => {
    pendingHandoff?.resolve(read(pendingHandoff.accountId));
    pendingHandoff = undefined;
  };
  return {
    restore(entries) {
      // Launch only: once Clerk has named the account, its own reader is the one to keep.
      if (restored || clerkLoaded) return false;
      // Only an environment reached through T3 Connect pays for the read.
      let usesRelay = false;
      for (const entry of entries) usesRelay ||= entry.enabled && hasRelayRoute(entry);
      if (!usesRelay) return false;
      restored = true;
      let accountId: string | null | undefined;
      try {
        accountId = storage.get();
      } catch {
        // A locked Keychain: Clerk activates the account once it loads.
        return false;
      }
      if (!accountId) return false;
      const restoredAccountId = accountId;
      const clerkReader = new Promise<ClerkTokenReader>((resolve) => {
        pendingHandoff = { accountId: restoredAccountId, resolve };
      });
      setManagedRelaySession(registry, {
        accountId: restoredAccountId,
        readClerkToken: () => clerkReader.then((read) => read()),
      });
      return true;
    },
    remember(accountId, read) {
      clerkLoaded = true;
      // Another account's reads never get this account's token.
      handOver((waiting) => (waiting === accountId ? read : readNoToken));
      try {
        if (storage.get() !== accountId) storage.set(accountId);
      } catch {
        // Without the record the next launch waits for Clerk, as it did before.
      }
    },
    forget() {
      clerkLoaded = true;
      handOver(() => readNoToken);
      try {
        storage.remove();
      } catch {
        // A stale record only restores a session Clerk replaces or ends once it loads.
      }
    },
  };
}
