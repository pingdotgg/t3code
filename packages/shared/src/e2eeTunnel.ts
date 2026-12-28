/**
 * End-to-end encrypted tunnel: each WebSocket to `E2EE_TUNNEL_PATH` carries one TLS
 * connection that the host itself terminates, so a relay in between sees only ciphertext.
 * Clients trust the host by its key pin, never by a certificate authority.
 */
import { PAIRING_CODE_ALPHABET } from "@t3tools/contracts/auth";
import { sha256 } from "@noble/hashes/sha2";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

export const E2EE_TUNNEL_PATH = "/api/e2e/tunnel";

/** Pairing-link fragment parameter that carries the host's key pin. */
export const E2EE_PIN_LINK_PARAM = "kp";

/** Base64url SHA-256 of a certificate's SubjectPublicKeyInfo DER, as in HPKP. */
export const spkiPin = (subjectPublicKeyInfoDer: Uint8Array): string =>
  Base64Url.encode(sha256(subjectPublicKeyInfoDer));

/** The tunnel's WebSocket URL for an environment's HTTP base URL. */
export function e2eeTunnelUrl(httpBaseUrl: string): string {
  const url = new URL(E2EE_TUNNEL_PATH, httpBaseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

const encoder = new TextEncoder();

/** A fresh approval nonce: 32 random bytes, base64url. */
export const connectApprovalNonce = (): string =>
  Base64Url.encode(SecureRandom.randomBytesUnsafe(32));

/** What a device commits to before it learns the host's nonce. Undefined for a malformed nonce. */
export function connectApprovalCommitment(deviceNonce: string): string | undefined {
  const bytes = Result.getOrUndefined(Base64Url.decode(deviceNonce));
  return bytes?.length === 32 ? Base64Url.encode(sha256(bytes)) : undefined;
}

/**
 * The approval code a T3 Connect device and its host both show: the device's proof key, the host
 * key the device trusts and both nonces. The device commits to its nonce before it learns the
 * host's and reveals it only after, so a relay in the middle cannot steer either side's code
 * toward the other's. Twelve characters (60 bits) per attempt.
 */
export function connectApprovalCode(
  proofKeyThumbprint: string,
  hostKeyPin: string,
  deviceNonce: string,
  hostNonce: string,
): string {
  const code = readableCode(
    `t3-connect-approval-v2\u0000${proofKeyThumbprint}\u0000${hostKeyPin}\u0000${deviceNonce}\u0000${hostNonce}`,
    12,
  );
  // Grouped unlike the older 4-4 device-only code, so a relay can't pass one off as its start.
  return code.replace(/(.{3})(?!$)/g, "$1-");
}

/**
 * A host key's fingerprint for comparing by eye: the host shows its own in Sharing & access, and
 * a device shows the one a host now offers before the user trusts it. 100 bits.
 */
export function e2eeKeyFingerprint(hostKeyPin: string): string {
  return readableCode(`t3-e2ee-fingerprint-v1\u0000${hostKeyPin}`, 20).replace(
    /(.{4})(?!$)/g,
    "$1 ",
  );
}

function readableCode(input: string, length: number): string {
  const digest = sha256(encoder.encode(input));
  let code = "";
  for (let bit = 0; code.length < length; bit += 5) {
    const index = (((digest[bit >> 3]! << 8) | digest[(bit >> 3) + 1]!) >> (11 - (bit & 7))) & 31;
    code += PAIRING_CODE_ALPHABET[index]!;
  }
  return code;
}
