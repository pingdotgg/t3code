import { useEffect, type ReactNode } from "react";

import { readBootSnapshotSync } from "../../persistence/boot-snapshot";
import { onPostLaunchIdleReady } from "../home/home-launch-splash";
import { resolveCloudPublicConfig } from "./publicConfig";
import { forgetRelayAccount, hasRestoredRelaySession } from "./relaySessionRestore";

type ClerkExpoModule = typeof import("@clerk/expo");
type ClerkTokenCacheModule = typeof import("@clerk/expo/token-cache");
type CloudAccountServiceModule = typeof import("./cloudAccountService");

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

/**
 * True when Clerk's account listener can wait until after the splash screen hides: either a
 * relay session was already restored synchronously at boot, or the snapshot explicitly confirms
 * there are no saved relay environments that need Clerk immediately.
 */
export function shouldDeferClerkAttach(): boolean {
  if (hasRestoredRelaySession()) return true;
  const snapshot = readBootSnapshotSync();
  return snapshot !== null && snapshot.hasRelayEnvironments === false;
}

function attachClerkInstance(key: string): () => void {
  const { getClerkInstance } = require("@clerk/expo") as ClerkExpoModule;
  const { cloudAccountService } = require("./cloudAccountService") as CloudAccountServiceModule;
  return cloudAccountService.attach(getClerkInstance({ publishableKey: key }));
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches Clerk's singleton to cloudAccountService (deferred post-splash when not needed pre-splash) or clears stale cloud state when cloud config is absent
  useEffect(() => {
    if (!publishableKey) {
      // Without cloud config no account can ever activate, so drop anything a previous build
      // with cloud enabled left registered without eagerly evaluating Clerk or composer drafts.
      forgetRelayAccount();
      return;
    }
    if (shouldDeferClerkAttach()) {
      let detach: (() => void) | null = null;
      let cancelled = false;
      const cancelPending = onPostLaunchIdleReady(() => {
        if (cancelled) return;
        detach = attachClerkInstance(publishableKey);
      });
      return () => {
        cancelled = true;
        cancelPending();
        detach?.();
      };
    }
    return attachClerkInstance(publishableKey);
  }, []);

  if (!publishableKey) {
    return props.children;
  }

  // Keep ClerkProvider stably mounted above the navigation tree when cloud config is enabled so
  // settings/onboarding screens never lose Clerk context and navigation never remounts post-splash;
  // attaching cloudAccountService (and its composer-draft graph) stays deferred until post-splash.
  const { ClerkProvider } = require("@clerk/expo") as ClerkExpoModule;
  const { tokenCache } = require("@clerk/expo/token-cache") as ClerkTokenCacheModule;
  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      {props.children}
    </ClerkProvider>
  );
}
