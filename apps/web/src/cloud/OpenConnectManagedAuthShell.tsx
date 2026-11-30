import type { ReactNode } from "react";

import { OpenConnectAccountDialog } from "../components/auth/OpenConnectAccountDialog";
import { OpenConnectSignInDialog } from "../components/auth/OpenConnectSignInDialog";
import { ManagedRelayAuthProvider } from "./managedAuth";
import { OpenConnectAuthProvider } from "./openConnectAuth";

/** Lazy-load OpenConnect auth and dialogs so cloudless local mode never downloads them. */
export default function OpenConnectManagedAuthShell({
  children,
}: {
  readonly children: ReactNode;
}) {
  return (
    <OpenConnectAuthProvider>
      <ManagedRelayAuthProvider>
        {children}
        <OpenConnectSignInDialog />
        <OpenConnectAccountDialog />
      </ManagedRelayAuthProvider>
    </OpenConnectAuthProvider>
  );
}
