import { sha256 } from "@noble/hashes/sha2";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

/**
 * Shared math for T3 Connect host requests. The relay, the host CLI and every
 * signed-in client compute these the same way, so a client never has to trust
 * a code or fingerprint the relay sends.
 */

const encoder = new TextEncoder();
const hash = (value: string | Uint8Array) =>
  sha256(typeof value === "string" ? encoder.encode(value) : value);

/** base64url SHA-256 of the key's SPKI DER bytes. `null` when the PEM does not decode. */
export function hostKeyThumbprint(publicKeyPem: string): string | null {
  const body = publicKeyPem
    .replace(/\\n/gu, "\n")
    .replace(/-----(BEGIN|END) PUBLIC KEY-----/gu, "")
    .replace(/\s+/gu, "");
  if (body.length === 0) return null;
  const der = Base64.decode(body);
  return Result.isSuccess(der) ? Base64Url.encode(hash(der.success)) : null;
}

/** Masks an address for host-side output, e.g. `t***@example.com`. */
export function maskHostRequestAddress(address: string): string {
  const at = address.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${address[0]}***${address.slice(at)}`;
}

/** Normalized recipient email digest; neither the relay nor host disk records store plaintext emails. */
export function hostRequestAddressDigest(address: string): string {
  return Base64Url.encode(hash(`t3-host-request-address-v1:${address.trim().toLowerCase()}`));
}

// Crockford base32: no I, L, O or U, so the code is easy to read aloud and compare.
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * A 40-bit verification code shown on the host and the approving device, e.g. `7KQ2-M9XD`.
 * The relay picks `requestId` after the host commits to its key, so an attacker cannot grind
 * keys offline to match a victim's code.
 */
export function hostRequestCode(input: {
  readonly requestId: string;
  readonly hostKeyThumbprint: string;
}): string {
  const digest = hash(`t3-host-request-code-v1:${input.requestId}:${input.hostKeyThumbprint}`);
  // 5 bytes = 40 bits = 8 base32 characters.
  let bits = 0n;
  for (const byte of digest.subarray(0, 5)) bits = (bits << 8n) | BigInt(byte);
  let code = "";
  for (let shift = 35n; shift >= 0n; shift -= 5n) {
    code += CODE_ALPHABET[Number((bits >> shift) & 31n)];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}
