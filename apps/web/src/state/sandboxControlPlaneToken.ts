/** The Clerk JWT template an sbxctl control plane takes (aud "sbx", with the verified email). */
export const CONTROL_PLANE_CLERK_TEMPLATE = "sbx";

let readToken: (() => Promise<string | null>) | null = null;

/** Set by the S3 account service when an account signs in, and cleared when it signs out. */
export function setControlPlaneTokenReader(reader: (() => Promise<string | null>) | null): void {
  readToken = reader;
}

export async function readControlPlaneToken(): Promise<string | null> {
  return readToken ? await readToken().catch(() => null) : null;
}
