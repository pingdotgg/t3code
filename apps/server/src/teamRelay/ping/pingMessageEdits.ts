import type { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { KIND, signEvent, type NostrEvent } from "../nostr.ts";
import type { PersonSession } from "../TeamRelayChat.ts";

/**
 * Publishes an edit built from the message's newest one. The relay keeps only the newest edit, and
 * of two in one second the one with the lower id, so each has to repeat what the last one said and
 * be dated after it.
 */
export const publishMessageEdit = Effect.fn("Ping.publishMessageEdit")(function* (
  person: Pick<PersonSession, "me" | "secretKey" | "connection" | "editing">,
  { groupId, eventId }: { readonly groupId: string; readonly eventId: string },
  build: (
    latest: NostrEvent | undefined,
  ) => Effect.Effect<Pick<NostrEvent, "tags" | "content">, TeamRelayError>,
) {
  return yield* Effect.gen(function* () {
    const [latest] = yield* person.connection.query([
      {
        kinds: [KIND.messageEdit],
        authors: [person.me],
        "#h": [groupId],
        "#d": [eventId],
        limit: 1,
      },
    ]);
    const { tags, content } = yield* build(latest);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const event = signEvent(person.secretKey, {
      kind: KIND.messageEdit,
      tags: [["h", groupId], ["d", eventId], ["e", eventId], ...tags],
      content,
      created_at: Math.max(now, (latest?.created_at ?? 0) + 1),
    });
    yield* person.connection.publish(event);
    return event;
  }).pipe(person.editing.withPermits(1));
});
