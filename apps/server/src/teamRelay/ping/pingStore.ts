/**
 * A person's Ping documents as this computer saved them, whether or not the relay is there. What
 * still has to be sent follows from the files: each bucket keeps what every key was last sent.
 */
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  PING_STATE_IMPORTED_AT,
  PingStateDocumentEntries,
  type PingStateDocument,
  type PingStateEvent,
  type PingStateUpdate,
} from "@t3tools/contracts/pingState";
import { TeamRelayError } from "@t3tools/contracts/teamRelay";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import {
  bucketsBehind,
  decodeDocument,
  encodeBucket,
  encodeDocument,
  entriesOf,
  entryOf,
  expiredRemovals,
  newerEntries,
  PING_STATE_DOCUMENTS,
  sameValue,
  withEntries,
  withoutEntries,
  withSent,
  type PingDocument,
  type RawEntry,
  type RawEntries,
  type SentBucket,
} from "./pingDocuments.ts";

const failed = (detail: string) => new TeamRelayError({ reason: "failed", detail });
const decodeEntries = Schema.decodeUnknownOption(PingStateDocumentEntries);

/** Entries as clients read them. One a newer version wrote in a shape unknown here is left out. */
export const typedEntries = (
  doc: PingStateDocument,
  entries: Iterable<readonly [string, RawEntry]>,
): PingStateDocumentEntries => {
  const all = [...entries].map(([id, entry]) => ({ id, ...entry }));
  const whole = decodeEntries({ doc, entries: all });
  if (whole._tag === "Some") return whole.value;
  return {
    doc,
    entries: all.flatMap((entry): ReadonlyArray<unknown> => {
      const one = decodeEntries({ doc, entries: [entry] });
      return one._tag === "Some" ? one.value.entries : [];
    }),
  } as unknown as PingStateDocumentEntries;
};

// Check the eventual size at admission. Other keys and older clients can still send full buckets.
function withDeliverySpace(doc: PingStateDocument, entries: RawEntries) {
  if (doc !== "scheduled" && doc !== "later") return entries;
  const reserved = new Map(entries);
  for (const [id, row] of entries) {
    const value = row.value;
    if (!value || typeof value !== "object" || !("state" in value)) continue;
    if (doc === "scheduled" && value.state === "pending") {
      reserved.set(id, {
        updatedAt: Number.MAX_SAFE_INTEGER,
        value: {
          ...value,
          eventId: "0".repeat(64),
          error: "No room to send.",
          signedAt: Number.MAX_SAFE_INTEGER,
          retryAt: Number.MAX_SAFE_INTEGER,
        },
      });
    } else if (doc === "later" && "remindAt" in value && !("notifiedBy" in value)) {
      reserved.set(id, {
        updatedAt: Number.MAX_SAFE_INTEGER,
        value: { ...value, notifiedBy: "0".repeat(64) },
      });
    }
  }
  return reserved;
}

/** Edits wait this long for the next one, because the relay keeps every version. */
const SEND_DELAY_MS: Record<PingStateDocument, number> = {
  sidebar: 1_000,
  later: 1_000,
  drafts: 3_000,
  scheduled: 1_000,
  threads: 1_000,
  notifications: 1_000,
  activity: 1_000,
};
/** Someone who never stops typing still gets their draft to their other computers. */
const SEND_MAX_WAIT_MS = 10_000;

/** Whose documents a key of this server has, so they are found without asking the relay. */
const Owner = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    personId: Schema.String,
    /** Every key of the person when the relay last said, this server's included. */
    keys: Schema.Array(Schema.String),
  }),
);
const decodeOwner = Schema.decodeOption(Owner);
const encodeOwner = Schema.encodeSync(Owner);

const fileFor = (name: string) =>
  `ping-state-${bytesToHex(sha256(new TextEncoder().encode(name)))}`;

const EMPTY: PingDocument = new Map();

export type PingStore = NonNullable<Effect.Success<ReturnType<typeof openPingStore>>>;

/**
 * The documents of the person `me` belongs to: `personId` when the relay said who that is, else
 * whoever it was last time. Null when this computer never knew.
 */
export const openPingStore = Effect.fn("PingState.openStore")(function* (options: {
  readonly url: string;
  readonly me: string;
  readonly personId: string | null;
  readonly publishChange: (event: PingStateEvent) => Effect.Effect<unknown>;
}) {
  const { url, me, publishChange } = options;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const load = (file: string) =>
    secrets.get(file).pipe(
      Effect.map((saved) =>
        saved._tag === "Some" ? Buffer.from(saved.value).toString() : undefined,
      ),
      Effect.tapError((cause) => Effect.logWarning("Ping state load failed", cause)),
      Effect.mapError(() => failed("Could not load your Ping settings on this computer.")),
    );
  const write = (file: string, json: string) =>
    secrets.set(file, Buffer.from(json)).pipe(
      Effect.tapError((cause) => Effect.logWarning("Ping state write failed", cause)),
      Effect.mapError(() => failed("Could not save your Ping settings on this computer.")),
    );

  const ownerFile = fileFor(`${url}|key|${me}`);
  const savedOwner = decodeOwner((yield* load(ownerFile)) ?? "");
  const known = savedOwner._tag === "Some" ? savedOwner.value : null;
  const personId = options.personId ?? known?.personId;
  if (personId === undefined) return null;
  let keys: ReadonlyArray<string> = known?.personId === personId ? known.keys : [me];
  const saveKeys = Effect.fnUntraced(function* (next: ReadonlyArray<string>) {
    yield* write(ownerFile, encodeOwner({ v: 1, personId, keys: next }));
    keys = next;
  });
  if (known?.personId !== personId) yield* saveKeys(keys);

  // By person, not key, so a new key for this server keeps what it saved.
  const prefix = fileFor(`${url}|${personId}`);
  const documents = new Map<PingStateDocument, PingDocument>();
  const documentOf = (doc: PingStateDocument) => documents.get(doc) ?? EMPTY;
  for (const doc of PING_STATE_DOCUMENTS) {
    const json = yield* load(`${prefix}-${doc}`);
    const document = json === undefined ? null : decodeDocument(doc, json, me);
    if (document) documents.set(doc, document);
  }
  const save = Effect.fnUntraced(function* (doc: PingStateDocument, next: PingDocument) {
    yield* write(`${prefix}-${doc}`, encodeDocument(next, me));
    documents.set(doc, next);
  });

  /**
   * The buckets to send on an open connection, each with a token its last edit made, and when.
   * Only timing: a new connection starts from what `isBehind` says. What other computers sent is
   * not here, because they sent it to every key themselves, and passing it on at once would
   * multiply every change.
   */
  const pending = new Map<PingStateDocument, Map<number, object>>();
  const due = new Map<PingStateDocument, { readonly at: number; readonly since: number }>();
  const queue = (doc: PingStateDocument, buckets: Iterable<number>, at: number, since: number) => {
    const marked = pending.get(doc) ?? new Map<number, object>();
    for (const bucket of buckets) marked.set(bucket, {});
    pending.set(doc, marked);
    due.set(doc, { at, since });
  };

  const update = Effect.fn("PingState.apply")(
    function* (
      { doc, changes, import: importing }: PingStateUpdate,
      claimTime?: number,
      /** When a person made changes that couldn't be saved then. Newer entries stay. */
      madeAt?: number,
    ) {
      const now = claimTime ?? (yield* Clock.currentTimeMillis);
      const document = documentOf(doc);
      const isStale =
        !importing &&
        changes.some((change) => {
          const { id, expectedUpdatedAt: expected } = change;
          if (expected === undefined) return false;
          const held = entryOf(doc, document, id);
          if (
            doc === "drafts" &&
            held &&
            "previousDraft" in change &&
            (sameValue(held.value, change.previousDraft) || sameValue(held.value, change.value))
          )
            return false;
          return expected === null ? !!held && held.value !== null : held?.updatedAt !== expected;
        });
      if (isStale)
        return yield* new TeamRelayError({
          reason: "conflict",
          detail: "This changed on another device. Look at it again and retry.",
        });
      // Imports compete just like entries received from another computer, at the lowest stamp.
      const staged = new Map<string, RawEntry>();
      for (const { id, value } of changes) {
        const held = staged.get(id) ?? entryOf(doc, document, id);
        if (
          !importing &&
          held &&
          held.updatedAt > PING_STATE_IMPORTED_AT &&
          sameValue(held.value, value)
        )
          continue;
        staged.set(id, {
          value,
          updatedAt: importing
            ? PING_STATE_IMPORTED_AT
            : (madeAt ?? Math.max(now, (held?.updatedAt ?? PING_STATE_IMPORTED_AT) + 1)),
        });
      }
      const accepted =
        importing || madeAt !== undefined ? newerEntries(doc, document, staged) : staged;
      if (accepted.size > 0) {
        const { document: next, buckets } = withEntries(doc, document, accepted);
        for (const bucket of buckets) {
          const entries = next.get(bucket)!.entries;
          const before = document.get(bucket)?.entries ?? new Map();
          const actual = encodeBucket(entries);
          const after =
            actual.tooLarge || (doc !== "scheduled" && doc !== "later")
              ? actual
              : encodeBucket(withDeliverySpace(doc, entries));
          if (!after.tooLarge) continue;
          // Other computers' changes can fill a bucket past its limit; making room must work.
          if (
            after.size >
            encodeBucket(actual.tooLarge ? before : withDeliverySpace(doc, before)).size
          )
            return yield* new TeamRelayError({
              reason: "too-large",
              detail: "There's no room for more here. Remove some items and try again.",
            });
        }
        yield* save(doc, next);
        const since = due.get(doc)?.since ?? now;
        queue(doc, buckets, Math.min(now + SEND_DELAY_MS[doc], since + SEND_MAX_WAIT_MS), since);
        yield* publishChange({ _tag: "changed", docs: [typedEntries(doc, accepted)] });
      }
      const stored = documentOf(doc);
      return new Map(changes.map(({ id }) => [id, entryOf(doc, stored, id)!]));
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  return {
    url,
    me,
    personId,
    /** Every key of this person the relay last told of, this server's included. */
    keys: () => keys,
    saveKeys,
    documentOf,
    entries: (doc: PingStateDocument) => entriesOf(documentOf(doc)),
    update,
    /** Whether some key lacks what is saved here. */
    isBehind: (docs: ReadonlyArray<PingStateDocument>) =>
      docs.some((doc) => bucketsBehind(documentOf(doc), keys).length > 0),
    pending: (doc: PingStateDocument): ReadonlyMap<number, object> => pending.get(doc) ?? new Map(),
    due: (doc: PingStateDocument) => due.get(doc),
    /** Queues every bucket some key lacks. A document being edited keeps its own time. */
    queueBehind: Effect.fnUntraced(function* (doc: PingStateDocument) {
      const buckets = bucketsBehind(documentOf(doc), keys);
      if (buckets.length === 0) return;
      const now = yield* Clock.currentTimeMillis;
      const { at, since } = due.get(doc) ?? { at: now, since: now };
      queue(doc, buckets, at, since);
    }),
    /** What was due went out, unless there was an edit meanwhile. */
    settle: (doc: PingStateDocument, was: object) => {
      if (due.get(doc) === was) due.delete(doc);
    },
    settleBucket: (doc: PingStateDocument, bucket: number, edit: object) => {
      if (pending.get(doc)?.get(bucket) === edit) pending.get(doc)?.delete(bucket);
    },
    saveSent: (
      doc: PingStateDocument,
      bucket: number,
      sent: Iterable<readonly [string, SentBucket]>,
    ) =>
      Effect.suspend(() => save(doc, withSent(documentOf(doc), bucket, sent))).pipe(
        lock.withPermits(1),
      ),
    /** Takes in one event of this person's: what it held, and whom this computer sent it to. */
    merge: Effect.fn("PingState.merge")(function* (
      doc: PingStateDocument,
      bucket: number,
      event: {
        readonly sent: readonly [recipient: string, at: number] | null;
        readonly entries: Iterable<readonly [string, RawEntry]>;
      },
    ) {
      let document = documentOf(doc);
      if (event.sent) {
        const [recipient, at] = event.sent;
        // Sent by this computer but forgotten: the next one has to be newer still.
        if (at > (document.get(bucket)?.sent.get(recipient)?.at ?? -1))
          document = withSent(document, bucket, [[recipient, { at, digest: null }]]);
      }
      const taken = newerEntries(doc, document, event.entries);
      if (taken.size === 0) {
        // What this computer sent, which the relay can tell again: no need to write it down.
        documents.set(doc, document);
        return;
      }
      yield* save(doc, withEntries(doc, document, taken).document);
      yield* publishChange({ _tag: "changed", docs: [typedEntries(doc, taken)] });
      // Only for a change of this computer's own that waits, perhaps for the room this made.
      if (!pending.get(doc)?.has(bucket) || due.has(doc)) return;
      const now = yield* Clock.currentTimeMillis;
      due.set(doc, { at: now + SEND_DELAY_MS[doc], since: now });
    }, lock.withPermits(1)),
    /** Forgets old removals, except of the items some computer's events still hold. */
    forgetRemovals: Effect.fnUntraced(function* (
      doc: PingStateDocument,
      idsHeld: () => ReadonlySet<string>,
    ) {
      const now = yield* Clock.currentTimeMillis;
      const document = documentOf(doc);
      const expired = expiredRemovals(document, now);
      if (expired.size === 0) return;
      const forgotten = expired.difference(idsHeld());
      if (forgotten.size > 0) yield* save(doc, withoutEntries(document, forgotten));
    }, lock.withPermits(1)),
  };
});
