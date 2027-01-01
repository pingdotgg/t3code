import { isLoopbackHost } from "@t3tools/shared/preview";

/**
 * The URL this device's tunnelled webview loads for `value` when it is one of the environment's
 * loopback pages; null for any other URL, or while the environment's preview tunnel is off.
 */
export function loopbackUrlForDevice(value: string, tunnelOff: boolean): string | null {
  if (tunnelOff) return null;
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
  const loopback = loopbackUrlForDevice(value, false);
  if (loopback !== null) return loopback;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}
