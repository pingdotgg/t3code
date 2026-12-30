/**
 * Channel pins (kind 39010): one live list per channel across all authors, newest pin first,
 * at most 100. Retries once on a newer-list refusal with `created_at = live + 1`.
 */
import { PING_PINS_MAX_COUNT } from "@t3tools/contracts/pingFiles";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Effect from "effect/Effect";

import { channelPinsTags, KIND, signEvent, tagValue, type NostrEvent } from "../nostr.ts";
import type { RelayConnection } from "../relayConnection.ts";

const HEX64 = /^[0-9a-f]{64}$/;

/** The single live pin-list event for a channel across ALL authors (NIP-01 order). */
export function newestPinEvent(
  events: ReadonlyArray<NostrEvent>,
  groupId: string,
): NostrEvent | null {
  let best: NostrEvent | null = null;
  for (const event of events) {
    if (event.kind !== KIND.groupPins) continue;
    if (tagValue(event, "h") !== groupId || tagValue(event, "d") !== groupId) continue;
    if (
      best === null ||
      event.created_at > best.created_at ||
      (event.created_at === best.created_at && event.id < best.id)
    ) {
      best = event;
    }
  }
  return best;
}

/** Unique pinned message ids from a kind 39010 event, newest pin first, capped at 100. */
export function pinIdsFromEvent(event: NostrEvent | null): Array<string> {
  if (!event) return [];
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const tag of event.tags) {
    if (tag[0] !== "e") continue;
    const id = tag[1];
    if (!id || !HEX64.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= PING_PINS_MAX_COUNT) break;
  }
  return out;
}

/** Applies one pin or unpin to the current ordered list (newest pin first). */
export function applyPinChange(
  currentPins: ReadonlyArray<string>,
  eventId: string,
  pinned: boolean,
):
  | { readonly ok: true; readonly pins: Array<string> }
  | { readonly ok: false; readonly detail: string } {
  const without = currentPins.filter((id) => id !== eventId);
  if (!pinned) return { ok: true, pins: without };
  if (without.length >= PING_PINS_MAX_COUNT) {
    return {
      ok: false,
      detail: `A channel can have at most ${PING_PINS_MAX_COUNT} pinned messages. Unpin one first.`,
    };
  }
  return { ok: true, pins: [eventId, ...without] };
}

/**
 * True when the relay refused kind 39010 because another author published a newer list first.
 * `openRelayConnection` strips NIP-01 machine prefixes (`invalid: `), so match the message body.
 */
export function isNewerListRefusal(error: TeamRelayError): boolean {
  return error.reason === "refused" && /\bnewer\b/i.test(error.detail);
}

/**
 * Replacement `created_at` is strictly `live + 1` whenever a list exists (never `max(now, ...)`),
 * so a list built from an older read is refused by the relay and triggers the merge retry.
 */
export function nextPinCreatedAt(nowSeconds: number, liveEvent: NostrEvent | null): number {
  return liveEvent === null ? nowSeconds : liveEvent.created_at + 1;
}

/**
 * Publishes an updated kind 39010 pin list for `groupId`, retrying once if another member
 * published a newer list in between. Never fakes success when the relay refuses kind 39010.
 */
export const publishChannelPin = Effect.fn("PingPins.publishChannelPin")(function* (input: {
  readonly connection: RelayConnection;
  readonly secretKey: Uint8Array;
  readonly groupId: string;
  readonly eventId: string;
  readonly pinned: boolean;
  readonly nowSeconds: Effect.Effect<number>;
}) {
  const attempt = Effect.gen(function* () {
    const events = yield* input.connection.query([
      { kinds: [KIND.groupPins], "#h": [input.groupId], "#d": [input.groupId] },
    ]);
    const live = newestPinEvent(events, input.groupId);
    const applied = applyPinChange(pinIdsFromEvent(live), input.eventId, input.pinned);
    if (!applied.ok) {
      return yield* new TeamRelayError({ reason: "refused", detail: applied.detail });
    }
    const now = yield* input.nowSeconds;
    const event = signEvent(input.secretKey, {
      kind: KIND.groupPins,
      created_at: nextPinCreatedAt(now, live),
      tags: channelPinsTags({ groupId: input.groupId, pins: applied.pins }),
      content: "",
    });
    yield* input.connection.publish(event);
    return { eventId: event.id, pins: applied.pins };
  });

  return yield* attempt.pipe(Effect.catchIf(isNewerListRefusal, () => attempt));
});
