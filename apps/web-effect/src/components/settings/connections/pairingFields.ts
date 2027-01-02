import { getPairingTokenFromUrl, readHostedPairingRequest } from "@t3tools/shared/remote";

/**
 * apps/web's parsePairingUrlFields: a pasted pairing URL (or hosted pairing link) as the backend
 * origin plus its code, or null when the text carries no pairing token.
 */
export function parsePairingUrlFields(
  input: string,
  base: string = globalThis.location?.origin ?? "http://localhost",
): { readonly host: string; readonly pairingCode: string } | null {
  const trimmed = input.trim();
  if (trimmed.length === 0) return null;
  const urlLike =
    /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//u.test(trimmed) || trimmed.startsWith("//")
      ? trimmed
      : `https://${trimmed}`;
  const url = URL.parse(urlLike, base);
  if (url === null) return null;
  const hosted = readHostedPairingRequest(url);
  if (hosted !== null) return { host: hosted.host, pairingCode: hosted.token };
  const pairingCode = getPairingTokenFromUrl(url);
  return pairingCode === null ? null : { host: url.origin, pairingCode };
}
