import * as NodeFSP from "node:fs/promises";

import { type CloudConfig, DEFAULT_CLOUD_URL, defaultTokenFile } from "./config.ts";

/** A base URL the phone uploads to like to any voice service; the token sits in its path. */
export type CloudGrant = { readonly url: string; readonly expiresAt: number };

/**
 * Asks gils-voice for a device token with this host's token, so a phone transcribes in the cloud
 * even while no host is reachable. Only a phone the T3 server signed in reaches this call (it
 * comes through the `/api/voice` proxy), and a host can revoke the token in the Worker.
 */
export async function requestCloudGrant(
  cloud: CloudConfig | undefined,
  label: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CloudGrant> {
  const base = (cloud?.url ?? DEFAULT_CLOUD_URL).replace(/\/+$/, "");
  const hostToken = (await NodeFSP.readFile(cloud?.tokenFile ?? defaultTokenFile(), "utf8")).trim();
  const response = await fetchImpl(`${base}/v1/devices`, {
    method: "POST",
    headers: { authorization: `Bearer ${hostToken}`, "content-type": "application/json" },
    body: JSON.stringify({ label: label.slice(0, 80) }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`gils-voice answered ${response.status}`);
  const body = (await response.json()) as {
    readonly token?: unknown;
    readonly expiresAt?: unknown;
  };
  if (typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    throw new Error("gils-voice sent no token");
  }
  return { url: `${base}/d/${body.token}`, expiresAt: body.expiresAt };
}
