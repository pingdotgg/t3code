import { ClerkProvider } from "@clerk/react";
import { clerkJSScriptUrl, clerkUIScriptUrl } from "@clerk/react/internal";
import type { ReactNode } from "react";

import { ManagedRelayAuthProvider } from "../../cloud/managedAuth";
import { clerkAppearance } from "./clerkAppearance";
import { startClerkLoadDeadline } from "./clerkLoadFailure";
import { preloadClerkScript } from "./preloadClerkScript";

/** Lazy-load Clerk so cloudless local mode never downloads it. */
export default function BrowserManagedAuthShell({
  publishableKey,
  children,
}: {
  readonly publishableKey: string;
  readonly children: ReactNode;
}) {
  startClerkLoadDeadline();
  preloadClerkScript(clerkJSScriptUrl({ publishableKey }));
  preloadClerkScript(clerkUIScriptUrl({ publishableKey }));
  return (
    <ClerkProvider appearance={clerkAppearance} publishableKey={publishableKey}>
      <ManagedRelayAuthProvider>{children}</ManagedRelayAuthProvider>
    </ClerkProvider>
  );
}
