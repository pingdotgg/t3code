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
  /**
   * Records the signed-in account for the next launch and hands its reader to waiting reads.
   * Returns the reader for that account's session: a restored session keeps the one it has, so a
   * token read that began before Clerk loaded still counts as its current token.
   */
  readonly remember: (accountId: string, read: ClerkTokenReader) => ClerkTokenReader;
  /** The account left: nothing restores it at the next launch, and waiting reads get no token. */
  readonly forget: () => void;
}

export function createRelaySessionRestore(
  registry: AtomRegistry.AtomRegistry,
  storage: RelayAccountStorage,
): RelaySessionRestore {
  let restoredSession:
    | {
        readonly accountId: string;
        readonly read: ClerkTokenReader;
        readonly handOver: (read: ClerkTokenReader) => void;
      }
    | undefined;
  let restored = false;
  let clerkLoaded = false;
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
      let current: ClerkTokenReader = readNoToken;
      let release = () => {};
      const handedOver = new Promise<void>((resolve) => {
        release = resolve;
      });
      const read: ClerkTokenReader = () => handedOver.then(() => current());
      restoredSession = {
        accountId,
        read,
        handOver: (next) => {
          current = next;
          release();
        },
      };
      setManagedRelaySession(registry, { accountId, readClerkToken: read });
      return true;
    },
    remember(accountId, read) {
      clerkLoaded = true;
      // Another account's reads never get this account's token.
      const keepsReader = restoredSession?.accountId === accountId;
      restoredSession?.handOver(keepsReader ? read : readNoToken);
      const sessionReader = keepsReader ? restoredSession!.read : read;
      if (!keepsReader) restoredSession = undefined;
      try {
        if (storage.get() !== accountId) storage.set(accountId);
      } catch {
        // Without the record the next launch waits for Clerk, as it did before.
      }
      return sessionReader;
    },
    forget() {
      clerkLoaded = true;
      restoredSession?.handOver(readNoToken);
      restoredSession = undefined;
      try {
        storage.remove();
      } catch {
        // A stale record only restores a session Clerk replaces or ends once it loads.
      }
    },
  };
}
