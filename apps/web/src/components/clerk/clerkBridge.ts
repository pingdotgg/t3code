import { useAuth, useClerk } from "@clerk/react";
import { useSyncExternalStore } from "react";

import { isElectron } from "../../env";
import {
  readElectronClerkBridgeSnapshot,
  subscribeElectronClerkBridge,
  type ClerkAuthOptions,
  type ClerkAuthSnapshot,
  type ElectronClerkBridgeSnapshot,
  type ManagedClerkInstance,
} from "./DeferredElectronAuth";

const UNLOADED_CLERK_AUTH: ClerkAuthSnapshot = {
  isLoaded: false,
  isSignedIn: undefined,
  userId: undefined,
  getToken: async () => null,
};

const readElectronClerkDefaultAuth = (): ClerkAuthSnapshot =>
  readElectronClerkBridgeSnapshot()?.defaultAuth ?? UNLOADED_CLERK_AUTH;

const readElectronClerkIncludePendingAuth = (): ClerkAuthSnapshot =>
  readElectronClerkBridgeSnapshot()?.includePendingAuth ?? UNLOADED_CLERK_AUTH;

const getUnloadedClerkAuth = (): ClerkAuthSnapshot => UNLOADED_CLERK_AUTH;
const getNullBridgeSnapshot = (): ElectronClerkBridgeSnapshot | null => null;

function useBrowserClerkAuth(options?: ClerkAuthOptions): ClerkAuthSnapshot {
  return useAuth(
    options?.treatPendingAsSignedOut === undefined
      ? undefined
      : { treatPendingAsSignedOut: options.treatPendingAsSignedOut },
  );
}

function useElectronClerkAuth(options?: ClerkAuthOptions): ClerkAuthSnapshot {
  return useSyncExternalStore(
    subscribeElectronClerkBridge,
    options?.treatPendingAsSignedOut === false
      ? readElectronClerkIncludePendingAuth
      : readElectronClerkDefaultAuth,
    getUnloadedClerkAuth,
  );
}

function useBrowserClerkInstance(): ManagedClerkInstance | null {
  return useClerk();
}

function useElectronClerkInstance(): ManagedClerkInstance | null {
  const snapshot = useSyncExternalStore(
    subscribeElectronClerkBridge,
    readElectronClerkBridgeSnapshot,
    getNullBridgeSnapshot,
  );
  return snapshot?.clerk ?? null;
}

/** Reads Clerk auth from the nearest provider on web or the permanent sibling Electron bridge. */
export const useClerkAuth = isElectron ? useElectronClerkAuth : useBrowserClerkAuth;

/** Reads the Clerk instance from the nearest provider on web or the permanent sibling Electron bridge. */
export const useClerkInstance = isElectron ? useElectronClerkInstance : useBrowserClerkInstance;
