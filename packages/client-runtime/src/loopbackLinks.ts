import { allowsPreviewTunnel } from "@t3tools/contracts/managedPolicy";
import { isLoopbackHost } from "@t3tools/shared/preview";

/** Whether the environment turned its preview tunnel off; false until its config loads. */
export const isPreviewTunnelOff = (
  config: Parameters<typeof allowsPreviewTunnel>[0] | null,
): boolean => config !== null && !allowsPreviewTunnel(config);

/**
 * The URL this device's tunnelled webview loads for one of the environment's loopback pages. Null
 * for any other URL, or with the tunnel off: those open like any web link.
 */
export const tunnelledLoopbackUrl = (value: string, tunnelOff: boolean): string | null =>
  tunnelOff ? null : loopbackUrlForDevice(value);

function loopbackUrlForDevice(value: string): string | null {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return null;
    // The unspecified address would name this device's own interfaces, so use localhost instead.
    if (url.hostname === "0.0.0.0" || url.hostname === "[::]") url.hostname = "localhost";
    if (!isLoopbackHost(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** The address a local preview loads for `value`: an http(s) URL, or null when it is anything else. */
export function localPreviewUrlForDevice(value: string): string | null {
  const loopback = loopbackUrlForDevice(value);
  if (loopback !== null) return loopback;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
