// Verifies a webhook signed the way Svix signs Clerk's: an HMAC-SHA256 over
// `${id}.${timestamp}.${body}` keyed with the base64 after `whsec_`, sent as one
// of the space-separated `v1,<base64 signature>` entries of `svix-signature`.
import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";

import { base64, base64Decode } from "./jwt.ts";

// Older deliveries are refused, so a captured one can't be replayed later.
const TOLERANCE_SECONDS = 5 * 60;

export function verifySvix(
  secret: string,
  headers: { id: string | null; timestamp: string | null; signature: string | null },
  body: string,
  nowSeconds: number,
) {
  const { id, timestamp, signature } = headers;
  if (!id || !signature || !timestamp || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  let key: Uint8Array;
  try {
    key = base64Decode(secret.replace(/^whsec_/, ""));
  } catch {
    return false;
  }
  const expected = base64(
    hmac(sha256, key, new TextEncoder().encode(`${id}.${timestamp}.${body}`)),
  );
  return signature.split(" ").some((entry) => {
    const [version, candidate] = entry.split(",");
    if (version !== "v1" || candidate?.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < expected.length; i++)
      diff |= expected.charCodeAt(i) ^ candidate.charCodeAt(i);
    return diff === 0;
  });
}
