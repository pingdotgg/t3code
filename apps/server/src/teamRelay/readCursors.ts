import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import { type TeamRelayReadCursor } from "@t3tools/contracts/teamRelayChat";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  hasValidSignature,
  KIND,
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  READ_CURSORS_D_TAG,
  ReadCursorsContent,
  signEvent,
  tagValue,
  type NostrEvent,
} from "./nostr.ts";
import type { RelayConnection } from "./relayConnection.ts";

const encode = Schema.encodeSync(ReadCursorsContent);
const decode = Schema.decodeOption(ReadCursorsContent);
const Stored = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    created_at: Schema.Int,
    content: Schema.String,
  }),
);
const decodeStored = Schema.decodeOption(Stored);
const encodeStored = Schema.encodeSync(Stored);

export const openReadCursors = Effect.fn("TeamRelayChat.openReadCursors")(function* (
  connection: RelayConnection,
  secretKey: Uint8Array,
  sessionKey: string,
  changed: Effect.Effect<void>,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const name = `team-relay-cursors-${bytesToHex(sha256(new TextEncoder().encode(sessionKey)))}`;
  const self = nip44ConversationKey(secretKey, connection.pubkey);
  const filter = {
    kinds: [KIND.appData],
    authors: [connection.pubkey],
    "#d": [READ_CURSORS_D_TAG],
    limit: 1,
  };
  const lock = yield* Semaphore.make(1);
  let latest: typeof Stored.Type | undefined;
  let cursors: Readonly<Record<string, TeamRelayReadCursor>> = {};
  let supported = true;

  const apply = (event: typeof Stored.Type) => {
    if (
      latest &&
      (event.created_at < latest.created_at ||
        (event.created_at === latest.created_at && event.id >= latest.id))
    )
      return false;
    const content = nip44Decrypt(event.content, self);
    if (content === null) return false;
    const parsed = decode(content);
    if (parsed._tag === "None") return false;
    latest = event;
    cursors = parsed.value.cursors;
    return true;
  };

  const persist = (event: typeof Stored.Type) =>
    secrets.set(name, Buffer.from(encodeStored(event))).pipe(
      Effect.tapError((cause) => Effect.logWarning("Read cursor write failed", cause)),
      Effect.mapError(
        () => new TeamRelayError({ reason: "failed", detail: "Could not save read progress." }),
      ),
    );

  const receive = Effect.fn("TeamRelayChat.receiveCursors")(function* (
    event: NostrEvent,
    notify = true,
  ) {
    if (
      event.kind !== KIND.appData ||
      event.pubkey !== connection.pubkey ||
      tagValue(event, "d") !== READ_CURSORS_D_TAG ||
      !hasValidSignature(event) ||
      !apply(event)
    )
      return;
    yield* persist(event).pipe(Effect.ignore);
    if (notify) yield* changed;
  }, lock.withPermits(1));

  const local = yield* secrets.get(name).pipe(
    Effect.tapError((cause) => Effect.logWarning("Read cursor load failed", cause)),
    Effect.mapError(
      () => new TeamRelayError({ reason: "failed", detail: "Could not load read progress." }),
    ),
  );
  if (local._tag === "Some") {
    const saved = decodeStored(Buffer.from(local.value).toString());
    if (saved._tag === "Some") apply(saved.value);
  }
  // Keep a refused app-data subscription independent of the chat subscription.
  yield* connection.subscribe("cursors", [{ ...filter, limit: 0 }], receive);
  const remote = yield* connection.query([filter]).pipe(Effect.orElseSucceed(() => []));
  for (const event of remote) yield* receive(event, false);

  const set = Effect.fn("TeamRelayChat.setReadCursor")(function* (
    changes: ReadonlyMap<string, TeamRelayReadCursor | null>,
  ) {
    const next = { ...cursors };
    let moved = false;
    for (const [key, cursor] of changes) {
      const previous = cursors[key];
      if (
        cursor === null
          ? !previous
          : previous?.eventId === cursor.eventId && previous.at === cursor.at
      )
        continue;
      moved = true;
      if (cursor === null) delete next[key];
      else next[key] = cursor;
    }
    if (!moved) return;
    const json = encode({ v: 1, cursors: next });
    if (Buffer.byteLength(json) > 65535)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "Read progress exceeds the encrypted event size limit.",
      });
    const event = signEvent(secretKey, {
      kind: KIND.appData,
      tags: [["d", READ_CURSORS_D_TAG]],
      // A rewind or clear in the same second must supersede the preceding write too.
      created_at: Math.max(
        Math.floor((yield* Clock.currentTimeMillis) / 1000),
        (latest?.created_at ?? -1) + 1,
      ),
      content: nip44Encrypt(json, self),
    });
    yield* persist(event);
    latest = event;
    cursors = next;
    yield* changed;
    return event;
  }, lock.withPermits(1));

  return {
    get: (key: string) => cursors[key],
    /** All of them in one event; `null` clears one. */
    update: Effect.fn("TeamRelayChat.syncReadCursor")(function* (
      changes: ReadonlyMap<string, TeamRelayReadCursor | null>,
    ) {
      const event = yield* set(changes);
      // Never wait for OK under the reader's lock. Older relays require h on all app data.
      if (event && supported)
        yield* connection.publish(event).pipe(
          Effect.catch((error) => {
            if (error.reason === "refused") supported = false;
            return Effect.void;
          }),
        );
    }),
  };
});
