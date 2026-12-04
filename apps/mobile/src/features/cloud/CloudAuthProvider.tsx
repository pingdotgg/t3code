import { useAtomMount } from "@effect/atom-react";
import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import * as SecureStore from "expo-secure-store";
import type { ReactNode } from "react";

import { relayEnvironmentDiscovery } from "../../state/relay";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = hasCloudPublicConfig(cloudConfig) ? cloudConfig.clerk.publishableKey : null;

// The old relay's access-token cache, which nothing reads anymore.
void SecureStore.deleteItemAsync("t3code.cloud.relay-access-tokens").catch(() => {});

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(getClerkInstance({ publishableKey }));
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

function LinkedMachinesMount(props: { readonly children: ReactNode }) {
  // Live Activity seeding reads the account's linked machines outside React.
  useAtomMount(relayEnvironmentDiscovery.stateValueAtom);
  return props.children;
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      <LinkedMachinesMount>{props.children}</LinkedMachinesMount>
    </ClerkProvider>
  );
}
