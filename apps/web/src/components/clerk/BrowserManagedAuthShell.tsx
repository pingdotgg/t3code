import { ClerkProvider } from "@clerk/react";
import { clerkJSScriptUrl, clerkUIScriptUrl } from "@clerk/react/internal";
import type { ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { preloadClerkScript } from "./preloadClerkScript";
import { clerkLocalization } from "./clerkLocalization";

/** Lazy-load Clerk so cloudless local mode never downloads it. */
export default function BrowserManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  preloadClerkScript(clerkJSScriptUrl({ publishableKey }));
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider
      appearance={clerkAppearance}
      localization={clerkLocalization}
      publishableKey={publishableKey}
    >
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
