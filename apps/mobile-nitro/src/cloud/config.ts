import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

// `bundler/defineCloudConfig.ts` puts the build's T3CODE_RELAY_URL and T3CODE_HOSTED_APP_URL here.
declare const __T3CODE_RELAY_URL__: string | undefined;
declare const __T3CODE_HOSTED_APP_URL__: string | undefined;

/** The CabriCode cloud's origin, or empty when this build has none. */
export const RELAY_URL =
  normalizeSecureRelayUrl(typeof __T3CODE_RELAY_URL__ === "string" ? __T3CODE_RELAY_URL__ : "") ??
  "";

/** Where the web app runs. Without its own setting it shares the cloud's origin. */
export const HOSTED_APP_URL =
  (typeof __T3CODE_HOSTED_APP_URL__ === "string" ? __T3CODE_HOSTED_APP_URL__.trim() : "") ||
  RELAY_URL;
