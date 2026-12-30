/**
 * Signed wake proofs (GAP-02): a Team Relay wake keeps the asker's own signed message, so the
 * TruSphere gateway can check that the person a turn acts for really wrote it, against the relay's
 * key binding, instead of trusting this host's word.
 */
import type { BotChannelId } from "@t3tools/contracts/bots";

import { asNostrEvent, hasValidSignature, KIND, tagValues, type NostrEvent } from "./nostr.ts";
import { isBookmarkEvent } from "./ping/PingFilesBookmarks.ts";

export const TEAM_RELAY_BOT_CHANNEL: BotChannelId = "team-relay";

/** Older messages don't wake a bot, so a replayed or late-delivered one can't start a turn. */
export const WAKE_MAX_AGE_SECONDS = 10 * 60;
/** Clock skew allowed for a message dated ahead of this host. */
export const WAKE_MAX_FUTURE_SECONDS = 2 * 60;

export type WakeFreshness = "fresh" | "stale" | "future";

export const wakeFreshness = (
  event: Pick<NostrEvent, "created_at">,
  nowSeconds: number,
): WakeFreshness =>
  event.created_at < nowSeconds - WAKE_MAX_AGE_SECONDS
    ? "stale"
    : event.created_at > nowSeconds + WAKE_MAX_FUTURE_SECONDS
      ? "future"
      : "fresh";

/** `@channel` and `@here` notify people only: a bot never wakes on a broadcast. */
export const isBroadcast = (event: Pick<NostrEvent, "tags">) =>
  tagValues(event, "broadcast").length > 0;

const toBase64Url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

/** The proof as sent in the token exchange's `wake_proof`: the signed event, base64url JSON. */
export const encodeWakeProof = (event: NostrEvent) =>
  toBase64Url(
    JSON.stringify({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at,
      kind: event.kind,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    }),
  );

/**
 * The proof's event when it is a validly signed chat message, else undefined. The gateway checks
 * the signer against the asker; this host only refuses to forward a proof that is broken.
 */
export const verifyWakeProof = (proof: string): NostrEvent | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(proof, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const event = asNostrEvent(parsed);
  if (
    event === null ||
    event.kind !== KIND.chat ||
    isBookmarkEvent(event) ||
    !hasValidSignature(event)
  )
    return undefined;
  return event;
};
