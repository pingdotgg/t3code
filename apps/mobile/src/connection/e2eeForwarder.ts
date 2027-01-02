import { requireNativeModule } from "expo";

// The connection layer loads this, so it must not import UI or app state.
const PreviewTunnel = requireNativeModule<{
  openE2eeForwarder(tunnelUrl: string, pin: string, deviceSeed: string): Promise<number>;
  e2eeForwarderPort(tunnelUrl: string, pin: string): number | null;
}>("T3PreviewTunnel");

/**
 * The port of a loopback listener that reaches `tunnelUrl` through TLS only the host key named by
 * `pin` can end, proving the device key made from `deviceSeed` (base64url). Rejects with
 * `ERR_E2EE_KEY_MISMATCH` or `ERR_E2EE_UNREACHABLE` after checking the host with one handshake.
 */
export function openE2eeForwarder(
  tunnelUrl: string,
  pin: string,
  deviceSeed: string,
): Promise<number> {
  return PreviewTunnel.openE2eeForwarder(tunnelUrl, pin, deviceSeed);
}

/** The port the pair's forwarder is listening on right now, or null. No network round trip. */
export function e2eeForwarderPort(tunnelUrl: string, pin: string): number | null {
  return PreviewTunnel.e2eeForwarderPort(tunnelUrl, pin);
}
