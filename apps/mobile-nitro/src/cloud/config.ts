import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

// `bundler/defineCloudConfig.ts` puts the build's T3CODE_RELAY_URL here.
declare const __T3CODE_RELAY_URL__: string | undefined;

/** The CabriCode cloud's origin, or empty when this build has none. */
export const RELAY_URL =
  normalizeSecureRelayUrl(typeof __T3CODE_RELAY_URL__ === "string" ? __T3CODE_RELAY_URL__ : "") ??
  "";
