import {
  clerkFrontendApiHostnameFromPublishableKey,
  clerkFrontendApiUrlFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

import { isElectron } from "../lib/desktop.ts";

// Port of apps/web/src/cloud/publicConfig.ts. This app is always served by its own server or the
// desktop app, so it is never the hosted static app.

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string;
  readonly clerkJwtTemplate: string;
  readonly relayUrl: string;
}

const trimNonEmpty = (value: string | undefined) => value?.trim() || null;

/** The build's T3 Connect identifiers, or null when one is missing. */
export function resolveCloudPublicConfig(): CloudPublicConfig | null {
  const clerkPublishableKey = trimNonEmpty(
    import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined,
  );
  const clerkJwtTemplate = trimNonEmpty(
    import.meta.env.VITE_CLERK_JWT_TEMPLATE as string | undefined,
  );
  const relayUrl = normalizeSecureRelayUrl(
    (import.meta.env.VITE_T3CODE_RELAY_URL as string | undefined) ?? "",
  );
  return clerkPublishableKey && clerkJwtTemplate && relayUrl
    ? { clerkPublishableKey, clerkJwtTemplate, relayUrl }
    : null;
}

/**
 * apps/web's hasCloudPublicConfig: production keys only work on their own HTTPS domain, except in
 * the desktop app, whose Clerk bridge authenticates without cookies.
 */
export function hasCloudPublicConfig(): boolean {
  const config = resolveCloudPublicConfig();
  if (config === null) return false;
  if (
    typeof window === "undefined" ||
    isElectron ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }
  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export const relayTokenOptions = (config: CloudPublicConfig) =>
  relayClerkTokenOptions(config.clerkJwtTemplate);

export const clerkFrontendApiUrl = (config: CloudPublicConfig) =>
  clerkFrontendApiUrlFromPublishableKey(config.clerkPublishableKey);
