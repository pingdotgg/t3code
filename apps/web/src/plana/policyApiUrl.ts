import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";

/** The policy service's origin, from `VITE_PLANA_POLICY_URL`; null when this build has none. */
export function resolvePolicyApiUrl(): string | null {
  return normalizeSecureRelayUrl(
    (import.meta.env.VITE_PLANA_POLICY_URL as string | undefined) ?? "",
  );
}
