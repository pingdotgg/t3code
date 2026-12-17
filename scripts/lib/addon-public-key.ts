/**
 * The runtime add-on's Ed25519 public key (docs/internals/19_runtime-addon.md), base64 of its 32 raw
 * bytes, from TRUHUB_ADDON_PUBLIC_KEY. The server and web builds compile in the same key; "" when
 * unset, and then neither loads an add-on.
 */
export function addonPublicKeyFromEnv(env: Readonly<Record<string, string | undefined>>): string {
  const key = (env.TRUHUB_ADDON_PUBLIC_KEY ?? "").trim();
  if (key !== "" && atob(key).length !== 32) {
    throw new Error("TRUHUB_ADDON_PUBLIC_KEY must be base64 of a 32-byte Ed25519 public key.");
  }
  return key;
}
