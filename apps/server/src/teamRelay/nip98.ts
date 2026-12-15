import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";

/** The secret-store name of this server's own Nostr key, the one the relay binds to a person. */
export const TEAM_RELAY_KEY_SECRET = "team-relay-nostr-key";

const NIP98_KIND = 27235;
const encoder = new TextEncoder();

export const nostrAuthorization = (event: object) =>
  `Nostr ${Buffer.from(JSON.stringify(event)).toString("base64")}`;

/**
 * A signed NIP-98 event for one POST of `body` to `u`. The relay takes each event id once, and
 * two identical calls in the same second would otherwise sign the same event, so a random
 * `nonce` tag makes every call its own.
 */
export const signHttpAuth = (
  secretKey: Uint8Array,
  u: string,
  body: Uint8Array,
  createdAt: number,
) => signHttpRequest(secretKey, { u, method: "POST", body }, createdAt);

/**
 * A signed NIP-98 event for one request. `u` is the exact URL sent, query included. A request
 * without a body carries no `payload` tag.
 */
export const signHttpRequest = (
  secretKey: Uint8Array,
  request: { readonly u: string; readonly method: string; readonly body: Uint8Array | undefined },
  createdAt: number,
) => {
  const pubkey = bytesToHex(schnorr.getPublicKey(secretKey));
  const tags = [
    ["u", request.u],
    ["method", request.method],
    ...(request.body === undefined ? [] : [["payload", bytesToHex(sha256(request.body))]]),
    ["nonce", bytesToHex(randomBytes(16))],
  ];
  const id = bytesToHex(
    sha256(encoder.encode(JSON.stringify([0, pubkey, createdAt, NIP98_KIND, tags, ""]))),
  );
  const sig = bytesToHex(schnorr.sign(id, secretKey));
  return { id, pubkey, created_at: createdAt, kind: NIP98_KIND, tags, content: "", sig };
};
