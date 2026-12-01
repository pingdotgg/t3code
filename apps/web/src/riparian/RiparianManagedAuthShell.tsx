import type { ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../cloud/managedAuth";
import { RiparianAuthProvider } from "./clerkCompat";

/** Lazy-loaded auth shell for Riparian on-prem deployments (never loads @clerk/clerk-js). */
export default function RiparianManagedAuthShell({
  children,
}: {
  readonly publishableKey?: string;
  readonly children: ReactNode;
}) {
  return (
    <RiparianAuthProvider>
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </RiparianAuthProvider>
  );
}
