import * as Effect from "effect/Effect";

import { KIND, type NostrEvent } from "../nostr.ts";
import type { RelayConnection } from "../relayConnection.ts";

/** The relay's own limit on filters in one request. */
const FILTERS_PER_REQUEST = 10;
/** More than one, as channel bookmarks travel as messages and the relay can't leave them out. */
const EVENTS_PER_CHANNEL = 10;

/** Each channel's newest messages, bookmarks included; a channel without any is left out. */
export const newestMessages = Effect.fn("TeamRelayChat.newestMessages")(function* (
  connection: Pick<RelayConnection, "query">,
  groupIds: ReadonlyArray<string>,
) {
  const newest: Array<NostrEvent> = [];
  for (let start = 0; start < groupIds.length; start += FILTERS_PER_REQUEST) {
    const filters = groupIds
      .slice(start, start + FILTERS_PER_REQUEST)
      .map((groupId) => ({ kinds: [KIND.chat], "#h": [groupId], limit: EVENTS_PER_CHANNEL }));
    newest.push(...(yield* connection.query(filters)));
  }
  return newest;
});
