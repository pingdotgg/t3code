import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { nativeApplicationVersion } from "expo-application";
import type { ReactNode } from "react";
import { Platform } from "react-native";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

// The hook @clerk/expo sets its own headers with; its public types leave it out.
function hasRequestHook(clerk: object): clerk is {
  __internal_onBeforeRequest: (callback: (request: { readonly headers: Headers }) => void) => void;
} {
  return "__internal_onBeforeRequest" in clerk;
}

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  const clerk = getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache });
  if (Platform.OS === "android" && hasRequestHook(clerk)) {
    // Clerk names the session in the account's active devices after the last client to touch it, so
    // this matches the User-Agent patched into @clerk/expo-native-components.
    clerk.__internal_onBeforeRequest((request) => {
      request.headers.set("User-Agent", `T3Code/${nativeApplicationVersion ?? "0.0.0"}`);
    });
  }
  cloudAccountService.attach(clerk);
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider
      publishableKey={publishableKey}
      tokenCache={tokenCache}
      __experimental_resourceCache={resourceCache}
    >
      {props.children}
    </ClerkProvider>
  );
}
