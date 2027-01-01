import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { type ConnectionCatalogEntry } from "../connection/catalog.ts";
import { hasRelayRoute } from "../connection/routes.ts";
import {
  announceClerkHandover,
  managedRelaySessionAtom,
  type ManagedRelaySessionInput,
  setManagedRelaySession,
} from "./managedRelayState.ts";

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
   * Clerk named the signed-in account, before anything else runs for it. Another account's
   * restored session ends here, so a failure while the new one is prepared cannot keep it. The
   * same account's session gets the readers, if given, without waiting for that preparation.
   */
  readonly observe: (
    accountId: string,
    readers?: Pick<ManagedRelaySessionInput, "readClerkToken" | "readSignIn">,
  ) => void;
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
  let awaitsClerk = false;
  const dropRestored = () => {
    restoredSession?.handOver(readNoToken);
    restoredSession = undefined;
    awaitsClerk = false;
  };
  const handOver = (read: ClerkTokenReader) => {
    restoredSession?.handOver(read);
    if (awaitsClerk) announceClerkHandover(registry);
    awaitsClerk = false;
  };
  const forgetSaved = () => {
    try {
      storage.remove();
    } catch {
      // A stale record only restores a session Clerk replaces or ends once it loads.
    }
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
      awaitsClerk = true;
      setManagedRelaySession(registry, { accountId, readClerkToken: read });
      return true;
    },
    observe(accountId, readers) {
      clerkLoaded = true;
      if (restoredSession === undefined) return;
      if (restoredSession.accountId === accountId) {
        if (
          readers === undefined ||
          registry.get(managedRelaySessionAtom)?.accountId !== accountId
        ) {
          return;
        }
        // The sign-in first: a token issued without it cannot renew while T3 Connect is out.
        setManagedRelaySession(registry, {
          ...readers,
          accountId,
          readClerkToken: restoredSession.read,
        });
        handOver(readers.readClerkToken);
        return;
      }
      dropRestored();
      setManagedRelaySession(registry, null);
      forgetSaved();
    },
    remember(accountId, read) {
      clerkLoaded = true;
      // Another account's reads never get this account's token.
      const keepsReader = restoredSession?.accountId === accountId;
      const sessionReader = keepsReader ? restoredSession!.read : read;
      if (keepsReader) handOver(read);
      else dropRestored();
      try {
        if (storage.get() !== accountId) storage.set(accountId);
      } catch {
        // Without the record the next launch waits for Clerk, as it did before.
      }
      return sessionReader;
    },
    forget() {
      clerkLoaded = true;
      dropRestored();
      forgetSaved();
    },
  };
}
