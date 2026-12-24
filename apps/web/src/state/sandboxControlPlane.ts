/**
 * An sbxctl control plane in place of the local `sbx`. The S3 server signs in to it at the issuer
 * it names (Settings → Sandboxes) and sends each sandbox request with that sign-in, so a request
 * from here carries only its address.
 */
import type { SandboxControlPlane } from "@t3tools/contracts/sandbox";

import { getClientSettings } from "../hooks/useSettings";

/** Dev builds only: the sbx sandbox's own control plane, used while Settings names none. */
export const DEV_SANDBOX_CONTROL_PLANE_URL = import.meta.env.VITE_DEV_SANDBOX_CONTROL_PLANE_URL;

export function selectSandboxControlPlaneUrl(settings: {
  readonly sandboxControlPlaneUrl: string;
}): string {
  return (settings.sandboxControlPlaneUrl.trim() || DEV_SANDBOX_CONTROL_PLANE_URL).replace(
    /\/+$/,
    "",
  );
}

/** The control plane set in Settings, or null to use the local `sbx`. */
export function configuredControlPlaneUrl(): string | null {
  const url = selectSandboxControlPlaneUrl(getClientSettings());
  return url.length > 0 ? url : null;
}

/** What a sandbox request carries to use the control plane: undefined when none is set. */
export async function controlPlaneForRequest(): Promise<SandboxControlPlane | undefined> {
  const url = configuredControlPlaneUrl();
  return url === null ? undefined : { url };
}

/** `input` with the control plane in it, when one is set. */
export async function withControlPlane<T extends object>(
  input: T,
): Promise<T & { readonly controlPlane?: SandboxControlPlane }> {
  const controlPlane = await controlPlaneForRequest();
  return controlPlane ? { ...input, controlPlane } : input;
}

let s3ConnectAccountEmail: string | null = null;

/** The signed-in S3 Connect account's email: set by the S3 account service, null when signed out. */
export function setS3ConnectAccountEmail(email: string | null): void {
  s3ConnectAccountEmail = email;
}

export function readS3ConnectAccountEmail(): string | null {
  return s3ConnectAccountEmail;
}
