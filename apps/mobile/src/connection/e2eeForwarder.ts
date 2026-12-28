import { requireNativeModule } from "expo";

// The connection layer loads this, so it must not import UI or app state.
const PreviewTunnel = requireNativeModule<{
  openE2eeForwarder(tunnelUrl: string, pin: string): Promise<number>;
  e2eeForwarderPort(tunnelUrl: string, pin: string): number | null;
}>("T3PreviewTunnel");

/**
 * Starts, or reuses, a loopback listener whose connections reach `tunnelUrl` through TLS that only
 * the server key named by `pin` (base64url SHA-256 of its SPKI) can terminate, after proving that
 * key with one handshake. Resolves to the port behind `http://127.0.0.1:<port>`; rejects with
 * `ERR_E2EE_KEY_MISMATCH` or `ERR_E2EE_UNREACHABLE`.
 */
export function openE2eeForwarder(tunnelUrl: string, pin: string): Promise<number> {
  return PreviewTunnel.openE2eeForwarder(tunnelUrl, pin);
}

/** The port the pair's forwarder is listening on right now, or null. No network round trip. */
export function e2eeForwarderPort(tunnelUrl: string, pin: string): number | null {
  return PreviewTunnel.e2eeForwarderPort(tunnelUrl, pin);
}
