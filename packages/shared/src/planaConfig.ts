import { normalizeSecureRelayUrl } from "./relayUrl.ts";

export interface PlanaClientCapabilitiesInput {
  /** Normalized `VITE_PLANA_POLICY_URL` origin, or null/empty when not a Plana hosted build. */
  readonly policyApiUrl?: string | null | undefined;
}

export interface PlanaServerCapabilitiesInput {
  /** `T3CODE_ENVIRONMENT_ID` set on relay-provisioned sandboxes. */
  readonly provisionedEnvironmentId?: string | null | undefined;
  /** `T3CODE_HOSTED_APP_URL` naming the hosted web app that reaches this sandbox through the relay. */
  readonly hostedAppUrl?: string | null | undefined;
}

const nonEmpty = (value: string | null | undefined): string | null => {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
};

/**
 * Manual `/pair?host=...` and manual remote-link pairing are disabled in Plana hosted builds,
 * where users sign in with Clerk and reach their environments through the relay.
 */
export function isManualPairingAllowed(input: PlanaClientCapabilitiesInput): boolean {
  return nonEmpty(input.policyApiUrl) === null;
}

/**
 * Relay-provisioned Plana sandboxes with a configured hosted app URL are API/relay backends only
 * and do not serve the web app HTML directly.
 */
export function isDirectWebUiAllowed(input: PlanaServerCapabilitiesInput): boolean {
  return (
    nonEmpty(input.provisionedEnvironmentId) === null || directWebUiRedirectUrl(input) === null
  );
}

/**
 * The normalized HTTPS hosted app URL to redirect direct browser visits to when direct web UI
 * serving is disabled on a provisioned sandbox.
 */
export function directWebUiRedirectUrl(input: PlanaServerCapabilitiesInput): string | null {
  return normalizeSecureRelayUrl(input.hostedAppUrl ?? "");
}
