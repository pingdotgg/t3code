/**
 * Ping state on one relay connection: listening to the person's other computers, reading what they
 * wrote and sending them what they lack. It decides nothing about when: PingState.ts calls `read`
 * and `send`, never two at once, and calls again after one fails.
 */
import type { PingStateDocument, PingSyncStatus } from "@t3tools/contracts/pingState";
import type { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

import {
  hasValidSignature,
  KIND,
  nip44ConversationKey,
  nip44Decrypt,
  nip44Encrypt,
  signEvent,
  tagValue,
  type NostrEvent,
} from "../nostr.ts";
import type { NostrFilter } from "../relayConnection.ts";
import type { PersonSession } from "../TeamRelayChat.ts";
import {
  decodeBucket,
  digestOf,
  encodeBucket,
  keysBehind,
  parsePingDTag,
  pingDTag,
  pingDTagsFor,
  pingHelloDTag,
  type SentBucket,
} from "./pingDocuments.ts";
import type { PingStore } from "./pingStore.ts";

/** The relay's own limit on filters in one request. */
const FILTERS_PER_REQUEST = 10;

/** The relay's words for a kind it doesn't take; an older one asks app data for a channel. */
const isUnsupported = (error: TeamRelayError) =>
  error.reason === "refused" &&
  /^kind \d+ is not accepted|need an h tag naming the channel/.test(error.detail);

export type PingSession = Effect.Success<ReturnType<typeof openPingSession>>;

export const openPingSession = Effect.fn("PingState.openSession")(function* (options: {
  readonly person: PersonSession;
  readonly store: PingStore;
  /** Asked again wherever a document is about to be sent or taken in. */
  readonly isOn: (doc: PingStateDocument) => Effect.Effect<boolean>;
  readonly publishSync: (sync: PingSyncStatus) => Effect.Effect<unknown>;
  /** There is something to read. */
  readonly wake: Effect.Effect<unknown>;
  /** The relay closed a subscription, or a change couldn't be saved: read again, but not at once. */
  readonly interrupted: Effect.Effect<unknown>;
}) {
  const { person, store, isOn, publishSync, wake, interrupted } = options;
  const { connection, me, secretKey } = person;
  const scope = yield* Effect.scope;
  let sync: PingSyncStatus = "syncing";
  /**
   * Read at least once on this connection. Until then nothing of a document is sent: the relay may
   * hold what this computer lost, and a newer event would replace it.
   */
  const known = new Set<PingStateDocument>();
  /** To read, because it is new here or something may have been missed. */
  const unread = new Set<PingStateDocument>();
  let checkKeys = true;
  /** The keys at the last read that worked. */
  let readFrom: ReadonlyArray<string> = [];
  /** Keys this computer never wrote to. */
  const strangers = new Set<string>();

  const conversationKeys = new Map<string, Uint8Array>();
  const conversationKey = (pubkey: string) => {
    const held = conversationKeys.get(pubkey) ?? nip44ConversationKey(secretKey, pubkey);
    conversationKeys.set(pubkey, held);
    return held;
  };

  /** The documents still work on this computer. Only a new connection asks the relay again. */
  const giveUp = Effect.suspend(() => {
    sync = "unsupported";
    return publishSync(sync);
  });
  const unlessUnsupported = (error: TeamRelayError) =>
    isUnsupported(error) ? Effect.asVoid(giveUp) : Effect.fail(error);

  // Listening

  const live = new Map<string, Scope.Closeable>();
  /** Replaces the subscription with this id, if there is one, without a gap. */
  const listen = Effect.fnUntraced(function* (
    id: string,
    filter: NostrFilter,
    onEvent: (event: NostrEvent) => Effect.Effect<void>,
  ) {
    const previous = live.get(id);
    const own = yield* Scope.fork(scope);
    live.set(id, own);
    const onClosed = Effect.fnUntraced(function* (reason: TeamRelayError) {
      live.delete(id);
      yield* Scope.close(own, Exit.void);
      if (isUnsupported(reason)) return yield* Effect.asVoid(giveUp);
      yield* interrupted;
    });
    yield* connection
      .subscribe(id, [{ ...filter, limit: 0 }], onEvent, onClosed)
      .pipe(Scope.provide(own));
    if (previous) yield* Scope.close(previous, Exit.void);
  });

  const isFrom = (authors: ReadonlyArray<string>, event: NostrEvent) =>
    event.kind === KIND.appData && authors.includes(event.pubkey) && hasValidSignature(event);

  /** What an event between this computer and `other` holds. */
  const contentOf = (event: NostrEvent, other: string) => {
    const json = nip44Decrypt(event.content, conversationKey(other));
    return (json === null ? null : decodeBucket(json)) ?? [];
  };

  const merge = Effect.fnUntraced(function* (event: NostrEvent) {
    const address = parsePingDTag(tagValue(event, "d"));
    if (!address) return;
    const { doc, bucket, recipient } = address;
    if (!(yield* isOn(doc))) {
      // It may be back on before anyone noticed.
      unread.add(doc);
      return;
    }
    yield* store
      .merge(doc, bucket, {
        sent: event.pubkey === me ? [recipient, event.created_at] : null,
        entries: recipient === me ? contentOf(event, event.pubkey) : [],
      })
      .pipe(Effect.tapError(() => Effect.sync(() => unread.add(doc))));
  });

  const readAgain = Effect.suspend(() => {
    checkKeys = true;
    return wake;
  }).pipe(Effect.asVoid);

  const receive = (event: NostrEvent) => {
    if (isFrom(store.keys(), event))
      return merge(event).pipe(
        Effect.matchEffect({
          onFailure: () => interrupted,
          // It may have made room for something that waits.
          onSuccess: () => wake,
        }),
        Effect.asVoid,
      );
    // Perhaps a computer that just signed in.
    return event.kind === KIND.appData && !store.keys().includes(event.pubkey)
      ? readAgain
      : Effect.void;
  };

  const receiveMembers = (event: NostrEvent) => {
    if (!event.tags.some(([name, key]) => name === "p" && key === me)) return Effect.void;
    const [, ...listed] = event.tags.find(
      ([name, ...all]) => name === "keys" && all.includes(me),
    ) ?? ["keys", me];
    const keys = store.keys();
    return listed.length === keys.length && listed.every((key) => keys.includes(key))
      ? Effect.void
      : readAgain;
  };

  let listenedTo = "";
  /** Listens for exactly these documents. */
  const listenTo = Effect.fnUntraced(function* (docs: ReadonlyArray<PingStateDocument>) {
    for (const doc of docs) if (!known.has(doc)) unread.add(doc);
    for (const set of [known, unread])
      for (const doc of set) if (!docs.includes(doc)) set.delete(doc);
    // Apart, so a relay that refuses the app data filter still says when a computer signs in.
    if (!live.has("ping-state-keys")) {
      checkKeys = true;
      yield* listen("ping-state-keys", { kinds: [KIND.groupMembers] }, receiveMembers);
    }
    // Nobody listened until now, so whatever came since the last read was missed.
    if (!live.has("ping-state")) for (const doc of docs) unread.add(doc);
    else if (listenedTo === docs.join()) return;
    listenedTo = docs.join();
    yield* listen(
      "ping-state",
      { kinds: [KIND.appData], "#d": [pingHelloDTag(me), ...pingDTagsFor(docs, me)] },
      receive,
    );
  });

  // Reading

  /** Everything this person's computers wrote about these documents. */
  const query = Effect.fnUntraced(function* (
    docs: ReadonlyArray<PingStateDocument>,
    keys: ReadonlyArray<string>,
  ) {
    const toMe = pingDTagsFor(docs, me);
    const filters = [
      { authors: keys, "#d": toMe, limit: keys.length * toMe.length },
      ...keys
        .filter((key) => key !== me)
        .map((key) => ({
          authors: [me],
          "#d": [pingHelloDTag(key), ...pingDTagsFor(docs, key)],
          limit: toMe.length + 1,
        })),
    ].map((filter) => ({ kinds: [KIND.appData], ...filter }));
    const events: NostrEvent[] = [];
    for (let start = 0; start < filters.length; start += FILTERS_PER_REQUEST) {
      const found = yield* connection.query(filters.slice(start, start + FILTERS_PER_REQUEST));
      events.push(...found.filter((event) => isFrom(keys, event)));
    }
    return events;
  });

  /** The items of `doc` that `events` hold. */
  const idsIn = (doc: PingStateDocument, events: ReadonlyArray<NostrEvent>) =>
    new Set(
      events.flatMap((event) => {
        const address = parsePingDTag(tagValue(event, "d"));
        if (address?.doc !== doc) return [];
        const other = event.pubkey === me ? address.recipient : event.pubkey;
        return contentOf(event, other).flatMap(([id, { value }]) => (value === null ? [] : [id]));
      }),
    );

  const pull = Effect.fn("PingState.pull")(function* (docs: ReadonlyArray<PingStateDocument>) {
    const keys = yield* person.keys;
    const same = keys.length === readFrom.length && keys.every((key) => readFrom.includes(key));
    // A computer that came or went concerns every document.
    if (!same) for (const doc of docs) unread.add(doc);
    const wanted = [...unread];
    if (wanted.length === 0) return;
    // Before asking, so nothing they send meanwhile is missed.
    if (!same) yield* store.saveKeys(keys);
    // From here on, whatever adds one means that it has to be read once more.
    unread.clear();
    yield* Effect.gen(function* () {
      const events = yield* query(wanted, keys);
      yield* Effect.forEach(events, merge, { discard: true });
      for (const doc of wanted) {
        // Every version is in, so the order they came in no longer matters.
        yield* store.forgetRemovals(doc, () => idsIn(doc, events));
        known.add(doc);
        yield* store.queueBehind(doc);
      }
      readFrom = keys;
      const greeted = events.map((event) => tagValue(event, "d"));
      strangers.clear();
      for (const key of keys)
        if (key !== me && !greeted.includes(pingHelloDTag(key))) strangers.add(key);
    }).pipe(Effect.onError(() => Effect.sync(() => wanted.forEach((doc) => unread.add(doc)))));
  });

  /** Listens to these documents, and reads those that may have changed unheard. */
  const read = Effect.fnUntraced(function* (docs: ReadonlyArray<PingStateDocument>) {
    if (sync === "unsupported") return;
    yield* listenTo(docs);
    if (unread.size === 0 && !checkKeys) return;
    checkKeys = false;
    yield* pull(docs).pipe(
      Effect.onError(() => Effect.sync(() => (checkKeys = true))),
      Effect.catchTags({ TeamRelayError: unlessUnsupported }),
    );
  });

  // Sending

  /** Publishes to one key and answers with the event's time, which is later than `after`. */
  const publishTo = Effect.fnUntraced(function* (
    recipient: string,
    dTag: string,
    json: string,
    after = -1,
  ) {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const at = Math.max(now, after + 1);
    yield* connection.publish(
      signEvent(secretKey, {
        kind: KIND.appData,
        tags: [["d", dTag]],
        created_at: at,
        content: nip44Encrypt(json, conversationKey(recipient)),
      }),
    );
    return at;
  });

  /** Sends a document's pending buckets to the keys that don't have them. */
  const flush = Effect.fn("PingState.flush")(function* (doc: PingStateDocument) {
    for (const [bucket, edit] of store.pending(doc)) {
      const held = store.documentOf(doc).get(bucket)!;
      const encoded = encodeBucket(held.entries);
      if (encoded.tooLarge) {
        // It waits here until this or another computer makes room.
        yield* Effect.logWarning("Ping state is too big to sync", {
          doc,
          bucket,
          bytes: encoded.size,
        });
        continue;
      }
      const digest = digestOf(encoded);
      const sent = new Map<string, SentBucket>();
      yield* Effect.forEach(
        keysBehind(held, digest, store.keys()),
        Effect.fnUntraced(function* (recipient) {
          const after = store.documentOf(doc).get(bucket)?.sent.get(recipient)?.at;
          const dTag = pingDTag(doc, bucket, recipient);
          if (yield* isOn(doc))
            sent.set(recipient, {
              at: yield* publishTo(recipient, dTag, encoded.json, after),
              digest,
            });
        }),
        { discard: true },
      ).pipe(
        Effect.ensuring(
          Effect.suspend(() =>
            sent.size > 0 ? Effect.ignore(store.saveSent(doc, bucket, sent)) : Effect.void,
          ),
        ),
      );
      // Off meanwhile: it is still due.
      if (!(yield* isOn(doc))) return;
      store.settleBucket(doc, bucket, edit);
    }
  });

  /**
   * Tells keys this computer never wrote to that it exists. A computer that only listens would
   * otherwise get nothing: the others send to the keys they know, and ask who is there when they
   * hear from one they don't.
   */
  const greet = Effect.fn("PingState.greet")(function* (docs: ReadonlyArray<PingStateDocument>) {
    for (const key of strangers) {
      if (!(yield* Effect.forEach(docs, isOn)).includes(true)) return;
      yield* publishTo(key, pingHelloDTag(key), encodeBucket(new Map()).json);
      strangers.delete(key);
    }
  });

  /** Sends what is due of the documents that were read. */
  const send = Effect.fnUntraced(function* (docs: ReadonlyArray<PingStateDocument>) {
    if (sync === "unsupported") return;
    yield* Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      for (const doc of docs) {
        const due = store.due(doc);
        if (!due || due.at > now || !known.has(doc)) continue;
        yield* flush(doc);
        if (yield* isOn(doc)) store.settle(doc, due);
      }
      yield* greet(docs);
    }).pipe(Effect.catchTags({ TeamRelayError: unlessUnsupported }));
  });

  return {
    connection,
    sync: () => sync,
    read,
    send,
    /** When `send` has something next. */
    nextSend: (docs: ReadonlyArray<PingStateDocument>) =>
      sync === "unsupported"
        ? Number.POSITIVE_INFINITY
        : Math.min(...docs.map((doc) => store.due(doc)?.at ?? Number.POSITIVE_INFINITY)),
  };
});
