import { normalizeSecureRelayUrl } from "./relayUrl.ts";

/**
 * Product-wide Plana capabilities that apply before authentication (independent of org policy).
 * Change these defaults here rather than wiring `.env` flags for permanent product choices.
 */
export const PLANA_PRODUCT_CONFIG = {
  /** Manual `/pair?host=...` and manual remote-link pairing are disabled by default in Plana. */
  manualPairing: false,
  /** Relay-provisioned sandboxes do not serve web UI HTML directly by default. */
  directWebUiOnProvisionedSandbox: false,
} as const;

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
 * Whether manual `/pair?host=...` and manual remote-link pairing are allowed.
 * Defaults to `PLANA_PRODUCT_CONFIG.manualPairing` (`false`); tests may pass an explicit override.
 */
export function isManualPairingAllowed(override?: boolean): boolean {
  return override ?? PLANA_PRODUCT_CONFIG.manualPairing;
}

/**
 * Whether a server should serve the web app HTML directly.
 * Relay-provisioned sandboxes (`T3CODE_ENVIRONMENT_ID` set) follow
 * `PLANA_PRODUCT_CONFIG.directWebUiOnProvisionedSandbox` (`false`); local/self-hosted servers keep
 * serving HTML normally.
 */
export function isDirectWebUiAllowed(input: PlanaServerCapabilitiesInput): boolean {
  if (nonEmpty(input.provisionedEnvironmentId) === null) {
    return true;
  }
  return PLANA_PRODUCT_CONFIG.directWebUiOnProvisionedSandbox;
}

/**
 * The normalized HTTPS hosted app URL to redirect direct browser visits to when direct web UI
 * serving is disabled on a provisioned sandbox.
 */
export function directWebUiRedirectUrl(input: PlanaServerCapabilitiesInput): string | null {
  return normalizeSecureRelayUrl(input.hostedAppUrl ?? "");
}
