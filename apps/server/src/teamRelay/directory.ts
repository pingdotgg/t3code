/**
 * The org's people as the relay lists them for this person: everyone who can sign in, with
 * their active keys, whether or not they have opened Messaging and published a profile.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { TeamRelay } from "./TeamRelay.ts";

export interface DirectoryPerson {
  /** The relay's person id, as user groups list their members. */
  readonly id?: string | undefined;
  readonly displayName: string;
  /** Active keys in the order they were bound, as 39002 `keys` tags list them. */
  readonly pubkeys: ReadonlyArray<string>;
}

const decodeContacts = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.optional(Schema.String),
      displayName: Schema.String,
      pubkeys: Schema.Array(Schema.String),
    }),
  ),
);

/**
 * `teamrelay.listcontacts` (a guest gets only people they share a channel with). A relay
 * without it still answers an Admin's `listpeople`; anyone else gets no directory.
 */
export const loadDirectory = (
  relay: Pick<TeamRelay["Service"], "call" | "people">,
): Effect.Effect<ReadonlyArray<DirectoryPerson>> =>
  relay.call("teamrelay.listcontacts", []).pipe(
    Effect.flatMap(decodeContacts),
    Effect.catch(() =>
      Effect.gen(function* () {
        const people = yield* relay.people;
        const now = yield* Clock.currentTimeMillis;
        return people.flatMap((person) => {
          if (person.status !== "active") return [];
          if (person.guestExpiresAt !== null && Date.parse(person.guestExpiresAt) <= now) return [];
          const pubkeys = person.keys.filter((k) => k.revokedAt === null).map((k) => k.pubkey);
          return pubkeys.length === 0
            ? []
            : [{ id: person.id, displayName: person.displayName, pubkeys }];
        });
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<DirectoryPerson> => []),
  );

/**
 * Adds each multi-key person's keys to `sameAs` with the main key 39002 `keys` tags pick: mine
 * if it is one of them, else the first bound. Mappings already there win.
 */
export const withDirectorySameAs = (
  sameAs: Map<string, string>,
  directory: ReadonlyArray<DirectoryPerson>,
  me: string,
) => {
  for (const { pubkeys } of directory) {
    if (pubkeys.length < 2 || pubkeys.some((key) => sameAs.has(key))) continue;
    const main = pubkeys.includes(me) ? me : pubkeys[0]!;
    for (const key of pubkeys) if (key !== main) sameAs.set(key, main);
  }
  return sameAs;
};
