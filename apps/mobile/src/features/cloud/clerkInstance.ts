import { getClerkInstance } from "@clerk/expo";
import { resourceCache } from "@clerk/expo/resource-cache";
import { tokenCache } from "@clerk/expo/token-cache";
import { resolveCloudPublicConfig } from "./publicConfig";

const config = resolveCloudPublicConfig();
export const publishableKey = config.relay.url ? config.clerk.publishableKey : null;
// Headless Android tasks can start before ClerkProvider mounts. Clerk reads the resource cache
// only when this creates the singleton; without it, a launch load that fails offline is never retried.
export const cloudClerk = publishableKey
  ? getClerkInstance({ publishableKey, tokenCache, __experimental_resourceCache: resourceCache })
  : null;
