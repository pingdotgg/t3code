import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";
import * as Base64 from "effect/encoding/Base64";

const HTTP_AUTH_KIND = 27235;

export const nostrPublicKey = (secretKey: Uint8Array) =>
  bytesToHex(schnorr.getPublicKey(secretKey));

/** The Google nonce that lets a sign-in bind `pubkey` and no other key (team-relay docs/auth.md). */
export const teamRelayBindNonce = (pubkey: string) =>
  bytesToHex(sha256(utf8ToBytes(`team-relay-bind:${pubkey}`)));

/**
 * A NIP-98 `Authorization` header for one request. The caller supplies all 48 random bytes:
 * Hermes has no `crypto.getRandomValues` for the signer to fall back on.
 */
export const nostrAuthorizationHeader = (input: {
  readonly secretKey: Uint8Array;
  readonly url: string;
  readonly method: string;
  readonly body?: Uint8Array | undefined;
  readonly createdAt: number;
  readonly random: Uint8Array;
}): string => {
  const pubkey = nostrPublicKey(input.secretKey);
  const tags = [
    ["u", input.url],
    ["method", input.method],
    ...(input.body === undefined ? [] : [["payload", bytesToHex(sha256(input.body))]]),
    // Relays take an event id once, so two equal requests in one second must still differ.
    ["nonce", bytesToHex(input.random.subarray(32, 48))],
  ];
  const id = bytesToHex(
    sha256(utf8ToBytes(JSON.stringify([0, pubkey, input.createdAt, HTTP_AUTH_KIND, tags, ""]))),
  );
  const sig = bytesToHex(schnorr.sign(id, input.secretKey, input.random.subarray(0, 32)));
  const event = {
    id,
    pubkey,
    created_at: input.createdAt,
    kind: HTTP_AUTH_KIND,
    tags,
    content: "",
    sig,
  };
  return `Nostr ${Base64.encode(utf8ToBytes(JSON.stringify(event)))}`;
};
