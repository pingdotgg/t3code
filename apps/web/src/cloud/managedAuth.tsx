import {
  type CloudAccountSource,
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";
import { useEffect, useRef, type ReactNode } from "react";

import { environmentCatalog } from "../connection/catalog";
import { runtime } from "../lib/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useCloudAuth } from "./openConnectAuth";

export function deactivateManagedRelayAuthentication(): void {
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateManagedRelayAuthentication(
  accountId: string,
  readAccessToken: () => Promise<string | null>,
): void {
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: readAccessToken,
  });
}

interface OpenConnectAccountSnapshot {
  readonly isLoaded: boolean;
  readonly status: "loading" | "ready" | "error";
  readonly userId: string | null;
}

interface OpenConnectAccountSource extends CloudAccountSource {
  readonly readAccessToken: () => Promise<string | null>;
}

// A failed route removal fails the switch, so the next account never activates over the old routes.
async function cleanUpManagedRelayAccount(): Promise<void> {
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

const managedRelayAccountService = createCloudAccountService<OpenConnectAccountSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, source.readAccessToken),
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  const { isLoaded, status, userId, getToken } = useCloudAuth();
  const getTokenRef = useRef(getToken);
  const latestSnapshotRef = useRef<OpenConnectAccountSnapshot>({
    isLoaded,
    status,
    userId,
  });
  const emitRef = useRef<((snapshot: OpenConnectAccountSnapshot) => void) | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the OpenConnect auth source to the managed relay account service for the provider's lifetime
  useEffect(() => {
    const listeners = new Set<Parameters<CloudAccountSource["addListener"]>[0]>();
    const toResource = (snapshot: OpenConnectAccountSnapshot) => ({
      client: { id: snapshot.isLoaded && snapshot.status !== "error" ? "openconnect" : null },
      user: !snapshot.isLoaded ? undefined : snapshot.userId ? { id: snapshot.userId } : null,
    });
    const source: OpenConnectAccountSource = {
      readAccessToken: () => getTokenRef.current(),
      addListener: (listener) => {
        listeners.add(listener);
        listener(toResource(latestSnapshotRef.current));
        return () => {
          listeners.delete(listener);
        };
      },
    };
    emitRef.current = (snapshot) => {
      const resource = toResource(snapshot);
      for (const listener of listeners) {
        listener(resource);
      }
    };
    const detach = managedRelayAccountService.attach(source);
    return () => {
      emitRef.current = null;
      detach();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards OpenConnect auth session transitions to the attached account service
  useEffect(() => {
    getTokenRef.current = getToken;
    const next = { isLoaded, status, userId };
    latestSnapshotRef.current = next;
    emitRef.current?.(next);
  }, [getToken, isLoaded, status, userId]);

  return children;
}
