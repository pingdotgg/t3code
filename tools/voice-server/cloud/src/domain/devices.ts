/*
 * A phone transcribes here with its own device token, never a host's. A host hands one out to a
 * signed-in phone (POST /v1/devices with the host's token) and can revoke it. The token rides in
 * the path, `/d/<token>/v1/...`, because the phone's background upload only knows a base URL.
 */

/** Long enough that a phone kept away from every host for weeks still transcribes. */
export const DEVICE_TOKEN_TTL_MS = 90 * 86_400_000;
const MAX_LABEL_CHARS = 80;

const DEVICE_PATH = /^\/d\/([A-Za-z0-9_-]{32,128})(\/.*)$/;

export function splitDevicePath(
  path: string,
): { readonly token: string; readonly rest: string } | null {
  const match = DEVICE_PATH.exec(path);
  return match ? { token: match[1]!, rest: match[2]! } : null;
}

export function newDeviceToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Who the phone belongs to, for the device list; never trusted for anything else. */
export function parseDeviceLabel(body: unknown): string {
  const label =
    typeof body === "object" && body !== null ? (body as Record<string, unknown>).label : undefined;
  return typeof label === "string"
    ? label
        .replace(/[\r\n]/g, " ")
        .trim()
        .slice(0, MAX_LABEL_CHARS)
    : "";
}

export type DeviceGrant = {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: number;
};
