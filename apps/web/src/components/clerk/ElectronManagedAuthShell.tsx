import { passkeys } from "@clerk/electron/passkeys";
import { ClerkProvider } from "@clerk/electron/react";
import { clerkUIScriptUrl } from "@clerk/react/internal";
import type { ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";

/** Load only lazily inside desktop; clerk-js is statically bundled and would otherwise enter every
 * client's startup graph. */
export default function ElectronManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  const clerkUIUrl = clerkUIScriptUrl({ publishableKey });
  preloadClerkScript(clerkUIUrl);
  return (
    <ClerkProvider
      appearance={clerkAppearance}
      publishableKey={publishableKey}
      passkeys={passkeys}
      // Read but not typed by @clerk/electron, which otherwise keeps a failed script load for good.
      {...{ __internal_clerkUIUrl: clerkUIUrl }}
    >
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
