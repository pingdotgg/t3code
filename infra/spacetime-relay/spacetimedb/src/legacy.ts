// Moving users from the Worker relay: identities for its Clerk user ids, and
// the proof a machine gives that it holds the key its old links were made with.
import { ed25519 } from "@noble/curves/ed25519";
import { blake3 } from "@noble/hashes/blake3";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils";

/**
 * The identity Spacetime gives a token with this `iss` and `sub`, as
 * `Identity::from_claims` in Spacetime's `crates/lib/src/identity.rs` derives
 * it: `c200`, a 4-byte checksum, then 26 bytes of blake3(`iss|sub`).
 */
export function identityHexFromClaims(issuer: string, subject: string) {
  const id = blake3(new TextEncoder().encode(`${issuer}|${subject}`)).slice(0, 26);
  const checksum = blake3(Uint8Array.of(0xc2, 0x00, ...id)).slice(0, 4);
  return bytesToHex(Uint8Array.of(0xc2, 0x00, ...checksum, ...id));
}

/**
 * What a machine signs with its old Ed25519 key to claim its links for its new
 * identity. The identity is in the message, so a proof can't be replayed by
 * anyone else. The T3 server builds the same message.
 */
export const claimMessage = (identityHex: string) => `t3-connect-migrate:v1:${identityHex}`;

/** Whether `signatureHex` is the key's signature of the claim for `identityHex`. */
export function verifyClaim(publicKeyHex: string, signatureHex: string, identityHex: string) {
  try {
    return ed25519.verify(
      hexToBytes(signatureHex),
      new TextEncoder().encode(claimMessage(identityHex)),
      hexToBytes(publicKeyHex),
    );
  } catch {
    return false;
  }
}
