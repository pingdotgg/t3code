/**
 * Ping state documents, with no I/O: merging, buckets and the relay payload. Values stay raw JSON
 * here, so a computer on an older version never strips fields a newer one wrote.
 */
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";
import {
  PING_STATE_IMPORTED_AT,
  PING_STATE_DOCUMENT_FEATURES,
  type PingStateDocument,
} from "@t3tools/contracts/pingState";
import { TEAM_RELAY_CONVERSATION_CAPABILITIES } from "@t3tools/contracts/teamRelayCapabilities";
import * as Schema from "effect/Schema";

export interface RawEntry {
  /** `null` once removed. */
  readonly value: unknown;
  readonly updatedAt: number;
}
export type RawEntries = ReadonlyMap<string, RawEntry>;

/** What this computer last published of a bucket to one key. */
export interface SentBucket {
  /** `created_at` of the newest event; the next must be greater to replace it. */
  readonly at: number;
  /** What it held, or null when that isn't known. */
  readonly digest: string | null;
}

export interface PingBucket {
  readonly entries: RawEntries;
  readonly sent: ReadonlyMap<string, SentBucket>;
}
/** One document by bucket number; a bucket nothing touched is absent. */
export type PingDocument = ReadonlyMap<number, PingBucket>;

export const PING_STATE_DOCUMENTS = Object.keys(
  PING_STATE_DOCUMENT_FEATURES,
) as ReadonlyArray<PingStateDocument>;

/**
 * An encrypted payload holds 65535 bytes, so documents that grow are split by a hash of the
 * entry id. These counts are part of the wire format: every computer must agree on them.
 */
const BUCKETS: Record<PingStateDocument, number> = {
  sidebar: 1,
  later: 16,
  drafts: 16,
  scheduled: 16,
  threads: 16,
  notifications: 1,
  activity: 16,
};

const encoder = new TextEncoder();

const bucketOf = (doc: PingStateDocument, id: string) =>
  BUCKETS[doc] === 1 ? 0 : sha256(encoder.encode(id))[0]! % BUCKETS[doc];

const EMPTY_BUCKET: PingBucket = { entries: new Map(), sent: new Map() };

export const entryOf = (doc: PingStateDocument, document: PingDocument, id: string) =>
  document.get(bucketOf(doc, id))?.entries.get(id);

export const entriesOf = (document: PingDocument): RawEntries =>
  new Map([...document.values()].flatMap(({ entries }) => [...entries]));

// Relay addresses

const D_PREFIX = "thehub/ping/";

export const pingDTag = (doc: PingStateDocument, bucket: number, recipient: string) =>
  `${D_PREFIX}${doc}/${bucket}/${recipient}`;

/**
 * Where a computer says to another of the person's keys that it exists, once. Apart from the
 * documents, because those two may have different features on.
 */
export const pingHelloDTag = (recipient: string) => `${D_PREFIX}hello/${recipient}`;

/** Every `d` tag these documents use for one key. */
export const pingDTagsFor = (docs: ReadonlyArray<PingStateDocument>, recipient: string) =>
  docs.flatMap((doc) =>
    Array.from({ length: BUCKETS[doc] }, (_, bucket) => pingDTag(doc, bucket, recipient)),
  );

export const parsePingDTag = (dTag: string | undefined) => {
  if (!dTag?.startsWith(D_PREFIX)) return null;
  const [name, number, recipient, ...rest] = dTag.slice(D_PREFIX.length).split("/");
  const doc = PING_STATE_DOCUMENTS.find((known) => known === name);
  const bucket = Number(number);
  return doc && recipient && rest.length === 0 && bucket < BUCKETS[doc]
    ? { doc, bucket, recipient }
    : null;
};

// Merging

function privateContent(value: unknown) {
  return (
    TEAM_RELAY_CONVERSATION_CAPABILITIES.confidential_dm.notificationPreview === "generic_only" &&
    typeof value === "object" &&
    value !== null &&
    "conversationKey" in value &&
    typeof value.conversationKey === "string" &&
    value.conversationKey.startsWith("c:") &&
    ("text" in value || "remindAt" in value)
  );
}

/** False for entries that may only live on the device they were made on. */
export const isSyncable = (doc: PingStateDocument, id: string, value: unknown) =>
  !(doc === "later" && privateContent(value)) &&
  !(
    doc === "drafts" &&
    id.startsWith("c:") &&
    TEAM_RELAY_CONVERSATION_CAPABILITIES.confidential_dm.drafts === "local_only"
  );

export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Imports favor the smaller JSON text (the earlier first visit). Ordinary ties favor the larger. */
const beats = (a: RawEntry, b: RawEntry) => {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  const left = JSON.stringify(a.value);
  const right = JSON.stringify(b.value);
  return a.updatedAt === PING_STATE_IMPORTED_AT ? left < right : left > right;
};

/**
 * Removals older than this are forgotten once no computer's events hold the item any more. One
 * that was off for longer may still bring an item back: with an edit it never sent, or when it
 * received the item on its last connection, because then its events don't hold it yet.
 */
const REMOVAL_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export const expiredRemovals = (document: PingDocument, now: number) =>
  new Set(
    [...entriesOf(document)].flatMap(([id, entry]) =>
      entry.value === null && entry.updatedAt < now - REMOVAL_TTL_MS ? [id] : [],
    ),
  );

export const withoutEntries = (document: PingDocument, ids: ReadonlySet<string>): PingDocument =>
  new Map(
    [...document].map(([bucket, { entries, sent }]) => [
      bucket,
      { entries: new Map([...entries].filter(([id]) => !ids.has(id))), sent },
    ]),
  );

/** The entries of `incoming` that beat what the document holds. */
export const newerEntries = (
  doc: PingStateDocument,
  document: PingDocument,
  incoming: Iterable<readonly [string, RawEntry]>,
): RawEntries => {
  const newer = new Map<string, RawEntry>();
  for (const [id, entry] of incoming) {
    if (!isSyncable(doc, id, entry.value)) continue;
    const held = newer.get(id) ?? entryOf(doc, document, id);
    // A removal counts however old it is, or the result would depend on what arrives first.
    if (!held || beats(entry, held)) newer.set(id, entry);
  }
  return newer;
};

/** The document with these entries set, and the buckets that changed. */
export const withEntries = (
  doc: PingStateDocument,
  document: PingDocument,
  entries: RawEntries,
) => {
  const byBucket = new Map<number, Map<string, RawEntry>>();
  for (const [id, entry] of entries) {
    const bucket = bucketOf(doc, id);
    const changed = byBucket.get(bucket) ?? new Map((document.get(bucket) ?? EMPTY_BUCKET).entries);
    byBucket.set(bucket, changed.set(id, entry));
  }
  const next = new Map(document);
  for (const [bucket, changed] of byBucket)
    next.set(bucket, {
      entries: changed,
      sent: document.get(bucket)?.sent ?? EMPTY_BUCKET.sent,
    });
  return { document: next as PingDocument, buckets: [...byBucket.keys()] };
};

/** The document knowing what this computer sent, or saw it had sent, of one bucket. */
export const withSent = (
  document: PingDocument,
  bucket: number,
  sent: Iterable<readonly [string, SentBucket]>,
): PingDocument => {
  const held = document.get(bucket) ?? EMPTY_BUCKET;
  const merged = new Map(held.sent);
  for (const [recipient, item] of sent) {
    const known = merged.get(recipient)?.at ?? -1;
    // The relay echoing an event back says nothing new about it.
    if (item.at > known || (item.at === known && item.digest !== null)) merged.set(recipient, item);
  }
  return new Map(document).set(bucket, { entries: held.entries, sent: merged });
};

/** The keys that lack a bucket as it is. An empty one is news only to who got it filled. */
export const keysBehind = (
  { entries, sent }: PingBucket,
  digest: string,
  keys: ReadonlyArray<string>,
) =>
  keys.filter((key) => {
    const last = sent.get(key);
    return last ? last.digest !== digest : entries.size > 0;
  });

/** The buckets that differ from what this computer last sent to one of these keys. */
export const bucketsBehind = (document: PingDocument, keys: ReadonlyArray<string>) =>
  [...document].flatMap(([bucket, held]) =>
    keysBehind(held, digestOf(encodeBucket(held.entries)), keys).length > 0 ? [bucket] : [],
  );

// Payloads

const Row = Schema.Tuple([Schema.String, Schema.Number, Schema.Unknown]);
const Rows = Schema.Array(Row);

const toRow = ([id, entry]: readonly [string, RawEntry]) =>
  [id, entry.updatedAt, entry.value] as const;
const fromRow = ([id, updatedAt, value]: typeof Row.Type) => [id, { value, updatedAt }] as const;

const MAX_PAYLOAD_BYTES = 65_535;
const decodePayload = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ v: Schema.Literal(1), entries: Rows })),
);

/** One bucket as the JSON that gets encrypted; the same entries always give the same text. */
export const encodeBucket = (entries: RawEntries) => {
  const rows = [...entries].sort(([a], [b]) => (a < b ? -1 : 1)).map(toRow);
  const json = JSON.stringify({ v: 1, entries: rows });
  const bytes = encoder.encode(json);
  return { json, size: bytes.length, tooLarge: bytes.length > MAX_PAYLOAD_BYTES, bytes };
};

export const digestOf = ({ bytes }: ReturnType<typeof encodeBucket>) => bytesToHex(sha256(bytes));

export const decodeBucket = (json: string): ReadonlyArray<readonly [string, RawEntry]> | null => {
  const payload = decodePayload(json);
  return payload._tag === "Some" ? payload.value.entries.map(fromRow) : null;
};

// This computer's copy

const StoredDocument = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Literal(1),
    by: Schema.String,
    buckets: Schema.Array(
      Schema.Struct({
        bucket: Schema.Int,
        entries: Rows,
        sent: Schema.Array(Schema.Tuple([Schema.String, Schema.Int, Schema.NullOr(Schema.String)])),
      }),
    ),
  }),
);
const decodeStored = Schema.decodeOption(StoredDocument);
const encodeStored = Schema.encodeSync(StoredDocument);

export const encodeDocument = (document: PingDocument, by: string) =>
  encodeStored({
    v: 1,
    by,
    buckets: [...document].map(([bucket, { entries, sent }]) => ({
      bucket,
      entries: [...entries].map(toRow),
      sent: [...sent].map(([recipient, { at, digest }]) => [recipient, at, digest]),
    })),
  });

/** A saved document. What another key of this server sent says nothing about this one. */
export const decodeDocument = (
  doc: PingStateDocument,
  json: string,
  by: string,
): PingDocument | null => {
  const stored = decodeStored(json);
  if (stored._tag === "None") return null;
  return new Map(
    stored.value.buckets.map(({ bucket, entries, sent }) => [
      bucket,
      {
        entries: new Map(
          entries.filter(([id, , value]) => isSyncable(doc, id, value)).map(fromRow),
        ),
        sent: new Map(
          stored.value.by === by
            ? sent.map(([recipient, at, digest]) => [recipient, { at, digest }])
            : [],
        ),
      },
    ]),
  );
};
