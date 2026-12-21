import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { useClerk } from "@clerk/react";
import { useEffect, type ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { subscribeClerkSafeStorageRecovery } from "./clerkLoadFailure";

function ElectronSafeStorageClerkRecovery() {
  const clerk = useClerk();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to Electron's safe-storage recovery IPC event to retry a failed Clerk load in place
  useEffect(
    () => subscribeClerkSafeStorageRecovery(clerk, window.desktopBridge?.onSafeStorageAvailable),
    [clerk],
  );
  return null;
}

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey} passkeys={passkeys}>
      <ElectronSafeStorageClerkRecovery />
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
