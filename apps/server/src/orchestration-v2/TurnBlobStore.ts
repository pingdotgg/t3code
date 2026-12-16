// oxlint-disable effecttsgo/node-builtin-import -- the blob key is a synchronous SHA-256 digest.
import * as NodeCrypto from "node:crypto";

import { NonNegativeInt, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../config.ts";
import { wireBlobHints } from "./WireProjection.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface TurnBlobPolicy {
  /** A payload field larger than this, in UTF-8 bytes, moves to a blob file. */
  readonly thresholdBytes: number;
  readonly ttlMs: number;
  /** The head of an offloaded field that stays in payload_json. */
  readonly previewChars: number;
  /**
   * How long a file stays after the last row naming it changes, so a reader or a copy that read
   * the old row still finds its body.
   */
  readonly orphanGraceMs: number;
}

export const defaultTurnBlobPolicy: TurnBlobPolicy = {
  thresholdBytes: 8_192,
  ttlMs: 7 * DAY_MS,
  previewChars: 1_024,
  orphanGraceMs: 5 * 60 * 1000,
};

// Only bodies move; the envelope stays so json_extract queries and indexes keep working.
const OFFLOADABLE_FIELDS: {
  readonly [Type in OrchestrationV2TurnItem["type"]]?: ReadonlyArray<
    keyof Extract<OrchestrationV2TurnItem, { readonly type: Type }>
  >;
} = {
  command_execution: ["output"],
  file_change: ["diffStr", "oldStr", "newStr"],
  dynamic_tool: ["input", "output"],
  subagent: ["prompt", "result"],
};

// A blob's key is the SHA-256 of its bytes, which is also its file name.
const BLOB_KEY = /^[0-9a-f]{64}$/;
// Far below SQLite's 32,766 bound parameters, and short enough to hold the write lock.
const UNLINK_BATCH_SIZE = 500;
const digestOf = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
const blobFile = (path: Path.Path, directory: string, blobKey: string) =>
  path.join(directory, blobKey.slice(0, 2), `${blobKey}.blob`);

export const TurnBlobRef = Schema.Struct({
  blobKey: Schema.String.check(Schema.isPattern(BLOB_KEY)),
  byteSize: NonNegativeInt,
  kind: Schema.Literals(["string", "json"]),
  /** UTF-8 bytes of a json body's string leaves, which export size checks count. */
  textBytes: Schema.optionalKey(NonNegativeInt),
  outputOmitted: Schema.optionalKey(Schema.Boolean),
  outputIndicatesFailure: Schema.optionalKey(Schema.Boolean),
  inputSummary: Schema.optionalKey(Schema.String),
});
export type TurnBlobRef = typeof TurnBlobRef.Type;
export const TurnBlobRefs = Schema.Record(Schema.String, TurnBlobRef);
export type TurnBlobRefs = typeof TurnBlobRefs.Type;
const decodeTurnBlobRefs = Schema.decodeUnknownEffect(Schema.fromJsonString(TurnBlobRefs));

export interface TurnBlob {
  readonly blobKey: string;
  readonly content: string;
}

export interface OffloadedTurnItem {
  /** The item as payload_json stores it: each offloaded field holds its preview. */
  readonly item: OrchestrationV2TurnItem;
  /** The `TurnBlobRefs` the row stores in blob_refs_json, or null when nothing moved. */
  readonly refsJson: string | null;
  readonly blobs: ReadonlyArray<TurnBlob>;
}

function previewOf(content: string, previewChars: number): string {
  const lastCode = content.charCodeAt(previewChars - 1);
  // Never end on half a surrogate pair.
  const end = lastCode >= 0xd800 && lastCode <= 0xdbff ? previewChars - 1 : previewChars;
  return content.slice(0, end);
}

function stringLeafBytes(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (value === null || typeof value !== "object") return 0;
  let bytes = 0;
  for (const child of Object.values(value)) bytes += stringLeafBytes(child);
  return bytes;
}

/**
 * Moves each heavy body over the threshold out of the item. Pure and deterministic, so the same
 * item always yields the same stored payload. `keepOutputInline` keeps a dynamic tool's output
 * in payload_json when SQL reads it there (attachment ids, inline work cards).
 */
function offloadTurnItem(
  item: OrchestrationV2TurnItem,
  policy: TurnBlobPolicy,
  keepOutputInline = false,
): OffloadedTurnItem {
  const fields = OFFLOADABLE_FIELDS[item.type];
  if (fields === undefined) return { item, refsJson: null, blobs: [] };
  const compact: Record<string, unknown> = { ...item };
  const refs: Record<string, TurnBlobRef> = {};
  const blobs: Array<TurnBlob> = [];
  for (const field of fields) {
    if (keepOutputInline && field === "output") continue;
    const value = compact[field];
    if (value === undefined || value === null) continue;
    const content = typeof value === "string" ? value : JSON.stringify(value);
    const bytes = Buffer.from(content, "utf8");
    if (bytes.byteLength <= policy.thresholdBytes) continue;
    const blobKey = digestOf(bytes);
    compact[field] = previewOf(content, policy.previewChars);
    refs[field] = {
      blobKey,
      byteSize: bytes.byteLength,
      ...(typeof value === "string"
        ? { kind: "string" as const }
        : { kind: "json" as const, textBytes: stringLeafBytes(value) }),
      ...wireBlobHints(item, field, content, bytes.byteLength),
    };
    blobs.push({ blobKey, content });
  }
  return blobs.length === 0
    ? { item, refsJson: null, blobs }
    : { item: compact as OrchestrationV2TurnItem, refsJson: JSON.stringify(refs), blobs };
}

function expiredValue(ref: TurnBlobRef, preview: string, policy: TurnBlobPolicy): unknown {
  const message = `Output expired after ${Math.round(policy.ttlMs / DAY_MS)} days (${ref.byteSize} bytes)`;
  if (ref.kind === "json") return { expired: true, message, byteSize: ref.byteSize, preview };
  return preview.length === 0 ? `[${message}]` : `${preview}\n\n[${message}]`;
}

const previewIn = (item: Record<string, unknown>, field: string) => {
  const stored = item[field];
  return typeof stored === "string" ? stored : "";
};

/**
 * Restores offloaded fields from blob contents. A missing or corrupted blob becomes a
 * placeholder built from the stored preview, so reads never fail on a lost body.
 */
function hydrateTurnItem(
  item: OrchestrationV2TurnItem,
  refs: TurnBlobRefs,
  contents: ReadonlyMap<string, string>,
  policy: TurnBlobPolicy,
): OrchestrationV2TurnItem {
  const hydrated: Record<string, unknown> = { ...item };
  for (const [field, ref] of Object.entries(refs)) {
    const preview = previewIn(hydrated, field);
    const content = contents.get(ref.blobKey);
    const value =
      content === undefined
        ? undefined
        : ref.kind === "string"
          ? content
          : parseJsonOr(content, () => undefined);
    hydrated[field] = value === undefined ? expiredValue(ref, preview, policy) : value;
  }
  return hydrated as OrchestrationV2TurnItem;
}

/** Replaces `fields` with their expiry notice, as hydration shows a lost body, and drops their refs. */
export function expireTurnItem(
  item: OrchestrationV2TurnItem,
  refs: TurnBlobRefs,
  fields: ReadonlySet<string>,
  policy: TurnBlobPolicy,
): { readonly item: OrchestrationV2TurnItem; readonly refsJson: string | null } {
  const expired: Record<string, unknown> = { ...item };
  const kept: Record<string, TurnBlobRef> = {};
  for (const [field, ref] of Object.entries(refs)) {
    if (fields.has(field)) expired[field] = expiredValue(ref, previewIn(expired, field), policy);
    else kept[field] = ref;
  }
  return {
    item: expired as OrchestrationV2TurnItem,
    refsJson: Object.keys(kept).length === 0 ? null : JSON.stringify(kept),
  };
}

function parseJsonOr(content: string, fallback: () => unknown): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return fallback();
  }
}

export class TurnBlobStoreError extends Schema.TaggedError<TurnBlobStoreError>()(
  "TurnBlobStoreError",
  {
    operation: Schema.String,
    blobKey: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface TurnBlobStoreShape {
  /** Undefined when blob files are off; maintenance then has nothing to sweep. */
  readonly policy: TurnBlobPolicy | undefined;
  readonly offload: (item: OrchestrationV2TurnItem, keepOutputInline: boolean) => OffloadedTurnItem;
  /** Writes each blob through a temporary file and a rename; a file with the right digest stays. */
  readonly write: (blobs: ReadonlyArray<TurnBlob>) => Effect.Effect<void, TurnBlobStoreError>;
  readonly hydrate: (
    item: OrchestrationV2TurnItem,
    refsJson: string,
    forWire?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnBlobStoreError>;
  /** Replaces `fields` with their expiry notice and drops their refs. */
  readonly expire: (
    item: OrchestrationV2TurnItem,
    refsJson: string,
    fields: ReadonlySet<string>,
  ) => Effect.Effect<
    { readonly item: OrchestrationV2TurnItem; readonly refsJson: string | null },
    TurnBlobStoreError
  >;
  /** Whether this blob reads back whole, as hydration would. */
  readonly contains: (blobKey: string, byteSize: number) => Effect.Effect<boolean>;
  /**
   * Runs a read of reference rows and their blobs. Until it ends no file is unlinked, so every
   * file its SQLite snapshot names stays readable however long it takes.
   */
  readonly withReadPin: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /**
   * Queues blobs whose last reference row may be gone, and starts their grace window. Call it in
   * the transaction that deletes the rows: a sweep that waits for that writer then sees the new
   * window, and a rollback only queues a file the sweep finds still referenced.
   */
  readonly release: (blobKeys: ReadonlyArray<string>) => Effect.Effect<void>;
  /**
   * Unlinks queued blobs past their grace window that no committed reference row names. Inside a
   * transaction it leaves the queue alone: that transaction's uncommitted deletes would pass the
   * check. A key leaves the queue only once it is referenced again or unlinked.
   */
  readonly sweep: (sql: SqlClient.SqlClient) => Effect.Effect<void>;
  /**
   * Unlinks files no committed row names whose last write and release are older than the grace
   * window, including those a crash or a rolled back write left. Returns how many it removed.
   */
  readonly collectOrphans: (sql: SqlClient.SqlClient) => Effect.Effect<number>;
}

const noStore = (item: OrchestrationV2TurnItem) =>
  Effect.die(new Error(`Turn item ${item.id} has blob fields, but no TurnBlobStore is set.`));

/**
 * Defaults to keeping every body in SQLite, which in-memory test databases rely on. The server
 * provides `layer` beside its database, so every projection reader and writer shares one store.
 */
export class TurnBlobStore extends Context.Reference<TurnBlobStoreShape>(
  "t3/orchestration-v2/TurnBlobStore",
  {
    defaultValue: () => ({
      policy: undefined,
      offload: (item) => ({ item, refsJson: null, blobs: [] }),
      write: () => Effect.void,
      hydrate: noStore,
      expire: noStore,
      contains: () => Effect.succeed(false),
      withReadPin: (effect) => effect,
      release: () => Effect.void,
      sweep: () => Effect.void,
      collectOrphans: () => Effect.succeed(0),
    }),
  },
) {}

const make = Effect.fn("TurnBlobStore.make")(function* (
  directory: string,
  overrides: Partial<TurnBlobPolicy>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ttlDays = yield* Config.Number("T3CODE_TURN_BLOB_TTL_DAYS").pipe(
    Config.withDefault(defaultTurnBlobPolicy.ttlMs / DAY_MS),
  );
  const policy: TurnBlobPolicy = {
    thresholdBytes: yield* Config.Int("T3CODE_TURN_BLOB_THRESHOLD_BYTES").pipe(
      Config.withDefault(defaultTurnBlobPolicy.thresholdBytes),
    ),
    ttlMs: ttlDays * DAY_MS,
    previewChars: defaultTurnBlobPolicy.previewChars,
    orphanGraceMs: defaultTurnBlobPolicy.orphanGraceMs,
    ...overrides,
  };
  // When each queued key was last released.
  const released = new Map<string, number>();
  let activeReads = 0;
  const decodeRefs = (refsJson: string) =>
    decodeTurnBlobRefs(refsJson).pipe(
      Effect.mapError((cause) => new TurnBlobStoreError({ operation: "decode refs", cause })),
    );
  // Every file operation resolves its path here, so a key read from the database cannot escape.
  const blobPath = (
    operation: string,
    blobKey: string,
  ): Effect.Effect<string, TurnBlobStoreError> =>
    BLOB_KEY.test(blobKey)
      ? Effect.succeed(blobFile(path, directory, blobKey))
      : Effect.fail(new TurnBlobStoreError({ operation, blobKey }));
  const failWith = (operation: string, blobKey: string) => (cause: unknown) =>
    new TurnBlobStoreError({ operation, blobKey, cause });

  const intact = (target: string, blobKey: string) =>
    fs.readFile(target).pipe(
      Effect.map((bytes) => digestOf(bytes) === blobKey),
      Effect.orElseSucceed(() => false),
    );

  const writeOne = Effect.fnUntraced(function* (blob: TurnBlob) {
    const target = yield* blobPath("write", blob.blobKey);
    const bytes = Buffer.from(blob.content, "utf8");
    const existing = yield* fs.stat(target).pipe(Effect.option);
    if (
      Option.isSome(existing) &&
      Number(existing.value.size) === bytes.byteLength &&
      (yield* intact(target, blob.blobKey))
    ) {
      return;
    }
    yield* fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.mapError(failWith("write", blob.blobKey)));
    const temporary = `${target}.tmp.${process.pid}.${NodeCrypto.randomUUID()}`;
    yield* fs.writeFile(temporary, bytes).pipe(
      Effect.andThen(fs.rename(temporary, target)),
      Effect.onError(() => fs.remove(temporary).pipe(Effect.ignore)),
      Effect.mapError(failWith("write", blob.blobKey)),
    );
  });

  const read = (blobKey: string) =>
    blobPath("read", blobKey).pipe(
      Effect.flatMap((target) => fs.readFile(target)),
      Effect.flatMap((bytes) =>
        digestOf(bytes) === blobKey
          ? Effect.succeed([
              blobKey,
              Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8"),
            ] as const)
          : Effect.logWarning("Turn blob corrupted", { blobKey }).pipe(Effect.as(undefined)),
      ),
      Effect.catch((error) =>
        error._tag === "PlatformError" && error.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.logWarning("Turn blob unreadable", { blobKey, cause: error }).pipe(
              Effect.as(undefined),
            ),
      ),
    );

  const removeFile = (target: string) =>
    fs.remove(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.void,
      ),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Turn blob not removed", { target, error }).pipe(Effect.as(false)),
      ),
    );

  const settled = (target: string, cutoff: number) =>
    fs.stat(target).pipe(
      Effect.map((info) =>
        Option.match(info.mtime, {
          onNone: () => false,
          onSome: (mtime) => mtime.getTime() <= cutoff,
        }),
      ),
      Effect.orElseSucceed(() => false),
    );

  /**
   * Unlinks the files of `blobKeys` no committed row names once their release, and with
   * `untouchedOnly` their file time, is past the grace window. Each batch checks under its own
   * write lock, so no writer references or releases a key first, and stops while a read is active.
   */
  const unlinkUnreferenced = Effect.fnUntraced(function* (
    sql: SqlClient.SqlClient,
    blobKeys: ReadonlyArray<string>,
    untouchedOnly: boolean,
  ) {
    let removed = 0;
    for (let start = 0; start < blobKeys.length; start += UNLINK_BATCH_SIZE) {
      const batch = blobKeys.slice(start, start + UNLINK_BATCH_SIZE);
      const unlinked = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            if (activeReads > 0) return undefined;
            const now = yield* Clock.currentTimeMillis;
            const cutoff = now - policy.orphanGraceMs;
            const referenced = yield* sql<{ readonly blob_key: string }>`
              SELECT DISTINCT blob_key FROM orchestration_v2_turn_item_blobs
              WHERE blob_key IN ${sql.in(batch)}
            `;
            const stillReferenced = new Set(referenced.map((row) => row.blob_key));
            let count = 0;
            for (const blobKey of batch) {
              if (stillReferenced.has(blobKey)) {
                released.delete(blobKey);
                continue;
              }
              if ((released.get(blobKey) ?? cutoff) > cutoff) continue;
              const target = yield* blobPath("remove", blobKey).pipe(Effect.option);
              if (Option.isNone(target)) {
                released.delete(blobKey);
                continue;
              }
              if (untouchedOnly && !(yield* settled(target.value, cutoff))) continue;
              if (yield* removeFile(target.value)) {
                released.delete(blobKey);
                count++;
              }
              // A failed unlink waits out another window, so a stuck file is not retried each write.
              else released.set(blobKey, now);
            }
            return count;
          }),
        )
        .pipe(
          // The batch's keys stay queued for the next pass.
          Effect.catchCause((cause) =>
            Effect.logWarning("Turn blob cleanup failed", { cause }).pipe(Effect.as(0)),
          ),
        );
      if (unlinked === undefined) break;
      removed += unlinked;
    }
    return removed;
  });

  return TurnBlobStore.of({
    policy,
    offload: (item, keepOutputInline) => offloadTurnItem(item, policy, keepOutputInline),
    write: Effect.fn("TurnBlobStore.write")(function* (blobs) {
      for (const blob of blobs) yield* writeOne(blob);
    }),
    hydrate: Effect.fn("TurnBlobStore.hydrate")(function* (item, refsJson, forWire) {
      const refs = { ...(yield* decodeRefs(refsJson)) };
      if (forWire) {
        if (item.type === "file_change") {
          delete refs.oldStr;
          delete refs.newStr;
        }
        if (item.type === "dynamic_tool" && refs.input?.inputSummary !== undefined) {
          item = { ...item, input: { summary: refs.input.inputSummary, truncated: true } };
          delete refs.input;
        }
        const output = refs.output;
        if (
          (item.type === "command_execution" || item.type === "dynamic_tool") &&
          output?.outputOmitted !== undefined
        ) {
          const { output: _preview, ...rest } = item;
          item = {
            ...rest,
            ...(output.outputOmitted ? { outputOmitted: true } : {}),
            ...(output.outputIndicatesFailure ? { outputIndicatesFailure: true } : {}),
          };
          delete refs.output;
        }
      }
      const keys = new Set(Object.values(refs).map((ref) => ref.blobKey));
      if (keys.size === 0) return item;
      const contents = yield* Effect.forEach(keys, read, { concurrency: 8 });
      return hydrateTurnItem(
        item,
        refs,
        new Map(contents.filter((entry) => entry !== undefined)),
        policy,
      );
    }),
    expire: Effect.fn("TurnBlobStore.expire")(function* (item, refsJson, fields) {
      return expireTurnItem(item, yield* decodeRefs(refsJson), fields, policy);
    }),
    contains: Effect.fn("TurnBlobStore.contains")(function* (blobKey, byteSize) {
      return yield* blobPath("stat", blobKey).pipe(
        Effect.flatMap((target) =>
          fs
            .stat(target)
            .pipe(
              Effect.flatMap((info) =>
                Number(info.size) === byteSize ? intact(target, blobKey) : Effect.succeed(false),
              ),
            ),
        ),
        Effect.orElseSucceed(() => false),
      );
    }),
    withReadPin: Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          activeReads++;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            activeReads--;
          }),
      );
    }),
    release: Effect.fn("TurnBlobStore.release")(function* (blobKeys) {
      const now = yield* Clock.currentTimeMillis;
      const nowSeconds = now / 1000;
      for (const blobKey of blobKeys) {
        released.set(blobKey, now);
        // The file's time is the window `collectOrphans` reads, which outlives a restart.
        yield* blobPath("touch", blobKey).pipe(
          Effect.flatMap((target) => fs.utimes(target, nowSeconds, nowSeconds)),
          Effect.ignore,
        );
      }
    }),
    sweep: Effect.fn("TurnBlobStore.sweep")(function* (sql) {
      if (released.size === 0) return;
      if (Option.isSome(yield* Effect.serviceOption(sql.transactionService))) return;
      const cutoff = (yield* Clock.currentTimeMillis) - policy.orphanGraceMs;
      const due = [...released]
        .filter(([, releasedAt]) => releasedAt <= cutoff)
        .map(([blobKey]) => blobKey);
      yield* unlinkUnreferenced(sql, due, false);
    }),
    collectOrphans: Effect.fn("TurnBlobStore.collectOrphans")(function* (sql) {
      const cutoff = (yield* Clock.currentTimeMillis) - policy.orphanGraceMs;
      const entries = yield* fs
        .readDirectory(directory, { recursive: true })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      let removed = 0;
      const candidates: Array<string> = [];
      for (const entry of entries) {
        const name = path.basename(entry);
        const target = path.join(directory, entry);
        if (name.includes(".blob.tmp.")) {
          // A temporary file older than the window belongs to a write that never finished.
          if ((yield* settled(target, cutoff)) && (yield* removeFile(target))) removed++;
        } else if (name.endsWith(".blob")) {
          const blobKey = name.slice(0, -".blob".length);
          if (BLOB_KEY.test(blobKey) && (yield* settled(target, cutoff))) candidates.push(blobKey);
        }
      }
      return removed + (yield* unlinkUnreferenced(sql, candidates, true));
    }),
  });
});

export const layerAt = (directory: string, overrides: Partial<TurnBlobPolicy> = {}) =>
  Layer.effect(TurnBlobStore, make(directory, overrides));

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const path = yield* Path.Path;
    return layerAt(path.join(config.stateDir, "turn-blobs"));
  }),
);

/**
 * Links blob files into another directory, copying where a link cannot cross file systems. A link
 * keeps the body even after the source store unlinks its own name. Returns any requested keys
 * whose source file was not found.
 */
export const linkTurnBlobs = Effect.fn("TurnBlobStore.link")(function* (
  fromDirectory: string,
  toDirectory: string,
  blobKeys: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const missing: Array<string> = [];
  for (const blobKey of blobKeys) {
    if (!BLOB_KEY.test(blobKey)) continue;
    const source = blobFile(path, fromDirectory, blobKey);
    const target = blobFile(path, toDirectory, blobKey);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    const found = yield* fs.link(source, target).pipe(
      Effect.as(true),
      Effect.catch((error) => {
        if (error.reason._tag === "NotFound") return Effect.succeed(false);
        // Never copy onto an existing name: it may be a link to the source's own file.
        if (error.reason._tag === "AlreadyExists") return Effect.succeed(true);
        return fs.copyFile(source, target).pipe(
          Effect.as(true),
          Effect.catchIf(
            (copyError) => copyError.reason._tag === "NotFound",
            () => Effect.succeed(false),
          ),
        );
      }),
    );
    if (!found) missing.push(blobKey);
  }
  return missing;
});

/** Copies blob files into another store's directory. A missing or corrupted source is skipped. */
export const copyTurnBlobs = Effect.fn("TurnBlobStore.copy")(function* (
  fromDirectory: string,
  toDirectory: string,
  blobKeys: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let copied = 0;
  for (const blobKey of blobKeys) {
    if (!BLOB_KEY.test(blobKey)) continue;
    const bytes = yield* fs.readFile(blobFile(path, fromDirectory, blobKey)).pipe(Effect.option);
    if (Option.isNone(bytes) || digestOf(bytes.value) !== blobKey) continue;
    const target = blobFile(path, toDirectory, blobKey);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFile(target, bytes.value);
    copied++;
  }
  return copied;
});

/** Whether this database has turn blob storage, which a fork migration adds. */
export const hasTurnBlobSchema = (sql: SqlClient.SqlClient) =>
  sql<{ readonly present: number }>`
    SELECT EXISTS (
      SELECT 1 FROM sqlite_master
      WHERE type = 'table' AND name = 'orchestration_v2_turn_item_blobs'
    ) AS present
  `.pipe(Effect.map((rows) => rows[0]?.present === 1));

/**
 * Points the reference rows of one item at its current blobs, and releases blobs it no longer
 * uses. Call inside the write transaction that stores the item's payload.
 */
export const recordTurnItemBlobs = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  store: TurnBlobStoreShape,
  input: {
    readonly turnItemId: string;
    readonly threadId: string;
    readonly updatedAt: string;
    readonly refsJson: string | null;
  },
) {
  const kept = input.refsJson ?? "{}";
  const stale = yield* sql<{ readonly blob_key: string }>`
    DELETE FROM orchestration_v2_turn_item_blobs
    WHERE turn_item_id = ${input.turnItemId}
      AND NOT EXISTS (
        SELECT 1 FROM json_each(${kept}) AS kept
        WHERE kept.key = field_name AND json_extract(kept.value, '$.blobKey') = blob_key
      )
    RETURNING blob_key
  `;
  if (input.refsJson !== null) {
    yield* sql`
      INSERT INTO orchestration_v2_turn_item_blobs (
        turn_item_id, thread_id, field_name, blob_key, byte_size, updated_at
      )
      SELECT
        ${input.turnItemId}, ${input.threadId}, kept.key,
        json_extract(kept.value, '$.blobKey'), json_extract(kept.value, '$.byteSize'),
        ${input.updatedAt}
      FROM json_each(${input.refsJson}) AS kept
      WHERE true
      ON CONFLICT(turn_item_id, field_name) DO UPDATE SET
        thread_id = excluded.thread_id,
        blob_key = excluded.blob_key,
        byte_size = excluded.byte_size,
        updated_at = excluded.updated_at
    `;
  }
  if (stale.length > 0) yield* store.release(stale.map((row) => row.blob_key));
});
