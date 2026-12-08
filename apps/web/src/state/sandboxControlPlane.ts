/**
 * An sbxctl control plane in place of the local `sbx`. Each sandbox request carries a fresh Clerk
 * token from the JWT template `sbx`, which the S3 server hands on with that one request.
 */
import type { SandboxControlPlane } from "@t3tools/contracts";

import { getClientSettings } from "../hooks/useSettings";
import { readControlPlaneToken } from "./sandboxControlPlaneToken";

/** The control plane set in Settings, or null to use the local `sbx`. */
function configuredControlPlaneUrl(): string | null {
  const url = getClientSettings().sandboxControlPlaneUrl.trim().replace(/\/+$/, "");
  return url.length > 0 ? url : null;
}

/**
 * What a sandbox request carries to use the control plane: undefined when none is set. Fails when
 * one is set and no S3 account is signed in.
 */
export async function controlPlaneForRequest(): Promise<SandboxControlPlane | undefined> {
  const url = configuredControlPlaneUrl();
  if (url === null) return undefined;
  const token = await readControlPlaneToken();
  if (!token) {
    throw new Error(
      `Sign in to S3 Connect to use the control plane at ${url} (Settings → Connections).`,
    );
  }
  return { url, token };
}

/** `input` with the control plane in it, when one is set. */
export async function withControlPlane<T extends object>(
  input: T,
): Promise<T & { readonly controlPlane?: SandboxControlPlane }> {
  const controlPlane = await controlPlaneForRequest();
  return controlPlane ? { ...input, controlPlane } : input;
}
