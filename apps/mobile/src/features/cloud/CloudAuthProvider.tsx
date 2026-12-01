import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import type { ReactNode } from "react";

import {
  activateCloudRelayAccount,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import {
  createRiparianRelayTokenProvider,
  getRiparianMobileProfile,
  subscribeRiparianMobileProfile,
  type RiparianMobileProfile,
} from "../../riparian/riparianAuth";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

function syncRiparianRelayAccount(profile: RiparianMobileProfile): void {
  if (profile.mode === "riparian" && profile.accountId && profile.sessionToken) {
    activateCloudRelayAccount(profile.accountId, createRiparianRelayTokenProvider(profile));
    return;
  }
  deactivateCloudRelayAccount();
}

const initialRiparianProfile = getRiparianMobileProfile();
if (initialRiparianProfile.mode === "riparian") {
  syncRiparianRelayAccount(initialRiparianProfile);
} else if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(getClerkInstance({ publishableKey }));
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

subscribeRiparianMobileProfile((profile) => {
  if (profile.mode === "riparian") {
    syncRiparianRelayAccount(profile);
  } else if (!publishableKey) {
    deactivateCloudRelayAccount();
  }
});

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (getRiparianMobileProfile().mode === "riparian" || !publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      {props.children}
    </ClerkProvider>
  );
}
