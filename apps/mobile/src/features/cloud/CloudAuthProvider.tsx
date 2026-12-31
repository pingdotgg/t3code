import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import * as Application from "expo-application";
import type { ReactNode } from "react";
import { Platform } from "react-native";

import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

interface ClerkRequestHook {
  readonly __internal_onBeforeRequest: (
    callback: (request: { readonly headers: Headers }) => void,
  ) => void;
}

const cloudConfig = resolveCloudPublicConfig();
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  const clerk = getClerkInstance({ publishableKey, __experimental_resourceCache: resourceCache });
  cloudAccountService.attach(clerk);
  if (Platform.OS === "android") {
    // Clerk names the session after this header, which is OkHttp's own unless set. The patch to
    // @clerk/expo-native-components sends the same one from the native SDK.
    const userAgent = `Mozilla/5.0 (Linux; Android ${Platform.constants.Release}; Mobile) Gecko/20100101 T3Code/${Application.nativeApplicationVersion}`;
    // @clerk/expo adds its own headers with this hook, but its types leave it out.
    (clerk as unknown as ClerkRequestHook).__internal_onBeforeRequest(({ headers }) => {
      headers.set("User-Agent", userAgent);
    });
  }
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
