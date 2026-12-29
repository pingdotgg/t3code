import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

import { asNostrEvent, hasValidSignature, KIND, tagValue } from "./nostr.ts";

export const NIP98_REPLAY_MARKER_PREFIX = "team-relay-nip98-";

/** How far a signature's time may be from now, as the relay allows. */
const WINDOW_SECONDS = 60;

export type Nip98Check =
  | { readonly ok: true; readonly pubkey: string; readonly eventId: string }
  | {
      readonly ok: false;
      readonly reason: "missing" | "malformed" | "signature" | "time" | "url" | "method" | "body";
    };

const parseEvent = (encoded: string) => {
  try {
    return asNostrEvent(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
  } catch {
    return null;
  }
};

/** Checks a NIP-98 `Authorization` header against the request it came with, except for replay. */
export const checkNip98 = (
  authorization: string | undefined,
  request: { readonly url: string; readonly method: string; readonly body: Uint8Array },
  nowSeconds: number,
): Nip98Check => {
  const encoded = /^Nostr ([A-Za-z0-9+/=_-]+)$/.exec(authorization ?? "")?.[1];
  if (encoded === undefined) return { ok: false, reason: "missing" };
  const event = parseEvent(encoded);
  if (event === null || event.kind !== KIND.httpAuth) return { ok: false, reason: "malformed" };
  if (!hasValidSignature(event)) return { ok: false, reason: "signature" };
  if (Math.abs(event.created_at - nowSeconds) > WINDOW_SECONDS)
    return { ok: false, reason: "time" };
  if (tagValue(event, "u") !== request.url) return { ok: false, reason: "url" };
  if (tagValue(event, "method")?.toUpperCase() !== request.method.toUpperCase())
    return { ok: false, reason: "method" };
  if (tagValue(event, "payload") !== bytesToHex(sha256(request.body)))
    return { ok: false, reason: "body" };
  return { ok: true, pubkey: event.pubkey, eventId: event.id };
};
