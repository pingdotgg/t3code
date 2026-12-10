import { base64UrlEncode, signPayload } from "../auth/utils.ts";

export const SIGNING_SECRET_NAME = "space-page-share-signing-key";
const SIGNATURE_BYTES = 16;

/** A truncated HMAC keeps links short. 128 bits is still far beyond guessing range. */
const truncated = (domain: string, id: string, key: Uint8Array) =>
  base64UrlEncode(
    Buffer.from(signPayload(`${domain}:${id}`, key), "base64url").subarray(0, SIGNATURE_BYTES),
  );

// One key, two domains: a page credential never verifies as a form credential or the reverse.
export const pageShareSignature = (shareId: string, key: Uint8Array) =>
  truncated("space-page-share", shareId, key);
export const formLinkSignature = (linkId: string, key: Uint8Array) =>
  truncated("space-form-link", linkId, key);
