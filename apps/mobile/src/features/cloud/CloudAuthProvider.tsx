import { ClerkProvider, getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { createContext, use, type ReactNode } from "react";

import { whenLaunchIdle } from "../../lib/launchSettled";
import { cloudAccountService, deactivateCloudRelayAccount } from "./cloudAccountService";
import { resolveCloudPublicConfig } from "./publicConfig";

const cloudConfig = resolveCloudPublicConfig();

function dedupedResourceCache() {
  const store = resourceCache();
  const known = new Map<string, string>();
  return {
    get: async (key: string) => {
      const value = await store.get(key);
      if (value !== null) known.set(key, value);
      return value;
    },
    set: (key: string, value: string) => {
      if (known.get(key) === value) return Promise.resolve();
      known.set(key, value);
      return store.set(key, value);
    },
  };
}
// Build-time constant: null when this build has no cloud config.
const publishableKey = cloudConfig.relay.url ? cloudConfig.clerk.publishableKey : null;

let attachedCloudAccount = false;

/**
 * Attaches the cloud account service to Clerk's native singleton at most once. Deferred past
 * launch on warm launches so Clerk, react-dom, and URL polyfills never run before Home rows.
 */
export function ensureCloudAccountAttached(): void {
  if (!publishableKey || attachedCloudAccount) return;
  attachedCloudAccount = true;
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription. Clerk
  // reads the resource cache only when this creates the singleton; without
  // it, a launch load that fails offline is never retried.
  cloudAccountService.attach(
    getClerkInstance({ publishableKey, __experimental_resourceCache: dedupedResourceCache }),
  );
}

if (publishableKey) {
  void whenLaunchIdle().then(ensureCloudAccountAttached);
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

const CloudAuthMountedContext = createContext(false);

export function CloudAuthProvider(props: {
  readonly children: ReactNode;
  readonly updateRequiredViewEnabled?: boolean;
}) {
  const alreadyMounted = use(CloudAuthMountedContext);
  if (!publishableKey || alreadyMounted) {
    return props.children;
  }
  ensureCloudAccountAttached();
  return (
    <CloudAuthMountedContext value={true}>
      <ClerkProvider
        publishableKey={publishableKey}
        tokenCache={tokenCache}
        updateRequiredViewEnabled={props.updateRequiredViewEnabled}
        __experimental_resourceCache={dedupedResourceCache}
      >
        {props.children}
      </ClerkProvider>
    </CloudAuthMountedContext>
  );
}
