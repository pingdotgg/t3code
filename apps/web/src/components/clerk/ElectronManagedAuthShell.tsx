import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { useAuth, useClerk } from "@clerk/react";
import { lazy, Suspense, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import {
  publishElectronClerkBridgeSnapshot,
  recordElectronClerkLoadedAuthState,
  releaseElectronClerkBridgeOwner,
  useElectronSidebarAvatarHosts,
} from "./DeferredElectronAuth";

const LazyT3ConnectSidebarAvatarContent = lazy(() =>
  import("./T3ConnectSidebarSignIn").then((module) => ({
    default: module.T3ConnectSidebarAvatarContent,
  })),
);

function ElectronClerkBridgeSync() {
  const clerk = useClerk();
  const clerkStatus = clerk.status;
  const {
    isLoaded: defaultIsLoaded,
    isSignedIn: defaultIsSignedIn,
    userId: defaultUserId,
    getToken: defaultGetToken,
  } = useAuth();
  // Pending Clerk sessions must not look signed out or activation would look like a new sign-in.
  const {
    isLoaded: pendingIsLoaded,
    isSignedIn: pendingIsSignedIn,
    userId: pendingUserId,
    getToken: pendingGetToken,
  } = useAuth({ treatPendingAsSignedOut: false });
  const ownerRef = useRef<symbol | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- claims and releases Electron Clerk bridge ownership for the lifetime of the permanent shell
  useLayoutEffect(() => {
    const owner = Symbol("electron-clerk-bridge");
    ownerRef.current = owner;
    return () => {
      releaseElectronClerkBridgeOwner(owner);
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes live Clerk instance and auth snapshots to sibling Electron boundaries without wrapping RootRouteBranch
  useLayoutEffect(() => {
    const owner = ownerRef.current;
    if (owner === null) return;
    publishElectronClerkBridgeSnapshot(owner, {
      clerk,
      clerkStatus,
      defaultAuth: {
        isLoaded: defaultIsLoaded,
        isSignedIn: defaultIsSignedIn,
        userId: defaultUserId,
        getToken: defaultGetToken,
      },
      includePendingAuth: {
        isLoaded: pendingIsLoaded,
        isSignedIn: pendingIsSignedIn,
        userId: pendingUserId,
        getToken: pendingGetToken,
      },
    });
    if (pendingIsLoaded && !(pendingIsSignedIn && !pendingUserId)) {
      recordElectronClerkLoadedAuthState(pendingIsSignedIn && pendingUserId ? pendingUserId : null);
    }
  }, [
    clerk,
    clerkStatus,
    defaultIsLoaded,
    defaultIsSignedIn,
    defaultUserId,
    defaultGetToken,
    pendingIsLoaded,
    pendingIsSignedIn,
    pendingUserId,
    pendingGetToken,
  ]);

  return null;
}

function ElectronSidebarAvatarPortals() {
  const hosts = useElectronSidebarAvatarHosts();
  if (hosts.length === 0) return null;
  return hosts.map((host) =>
    createPortal(
      <Suspense fallback={null}>
        <LazyT3ConnectSidebarAvatarContent />
      </Suspense>,
      host.element,
      host.id,
    ),
  );
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
}: {
  readonly publishableKey: string;
}) {
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} passkeys={passkeys}>
      <ElectronClerkBridgeSync />
      <ManagedRelayAuthProvider>{null}</ManagedRelayAuthProvider>
      <ElectronSidebarAvatarPortals />
    </ClerkProvider>
  );
}
