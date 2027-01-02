import type { DevicePlatform } from "@t3tools/contracts/device";

export interface DeviceHubAccess {
  readonly httpBase: string;
  readonly wsBase: string;
  readonly query: Readonly<Record<string, string>>;
  readonly credentials: boolean;
}

export const withDeviceHubQuery = (url: string, access: DeviceHubAccess): string => {
  const entries = Object.entries(access.query);
  if (entries.length === 0) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}${new URLSearchParams(entries).toString()}`;
};

/** Base URL for the inline mobile viewer document. Stream URLs still use the device hub. */
export function deviceStreamBaseUrl(
  viewerPlatform: string,
  devicePlatform: DevicePlatform,
  httpBase: string,
  serveSimOnly = false,
): string {
  if (viewerPlatform !== "android") return "file:///";
  if (devicePlatform === "android") return "https://localhost/";

  const hub = new URL(httpBase);
  // Simlock requires WebCodecs, which Android hides on an HTTP origin. Other iOS hosts
  // can fall back to MJPEG, whose HTTP images Android blocks from an HTTPS document.
  if (serveSimOnly && hub.protocol === "http:") return "https://localhost/";
  return `${hub.origin}/`;
}
