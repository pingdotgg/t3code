// A user's requests and questions that are still owed an answer, tracked across threads so a
// compaction or a hand-off between sessions cannot lose them. Plain rows, not orchestration events:
// nothing replays them and no client renders them.
import {
  type MessageId,
  OpenItemId,
  OpenItemKind,
  OpenItemResolution,
  type OpenItemState,
  type OrchestratorMcpOpenItem,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** How much of a message a send between threads records as progress. */
const SEND_NOTE_LENGTH = 200;
/** How many closed items a list returns when the caller names no limit. */
const DEFAULT_CLOSED_LIMIT = 50;

export class OpenItemNotFoundError extends Schema.TaggedError<OpenItemNotFoundError>()(
  "OpenItemNotFoundError",
  { itemId: Schema.String },
) {
  override get message(): string {
    return `No open item has the id ${this.itemId}.`;
  }
}

export class OpenItemsStorageError extends Schema.TaggedError<OpenItemsStorageError>()(
  "OpenItemsStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not ${this.operation} open items.`;
  }
}

const OpenItemRow = Schema.Struct({
  itemId: OpenItemId,
  text: Schema.String,
  kind: OpenItemKind,
  askerThreadId: ThreadId,
  blockedOnThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
  lastProgressAt: Schema.NullOr(Schema.String),
  lastNote: Schema.NullOr(Schema.String),
  resolution: Schema.NullOr(OpenItemResolution),
  closedAt: Schema.NullOr(Schema.String),
});
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(OpenItemRow));

const toItem = ({
  resolution,
  closedAt,
  ...row
}: typeof OpenItemRow.Type): OrchestratorMcpOpenItem => ({
  ...row,
  state: closedAt === null ? "open" : "closed",
  ...(resolution === null ? {} : { resolution }),
  ...(closedAt === null ? {} : { closedAt }),
});

export class OpenItems extends Context.Service<
  OpenItems,
  {
    readonly create: (input: {
      readonly text: string;
      readonly kind: OpenItemKind;
      readonly askerThreadId: ThreadId;
      readonly blockedOnThreadId?: ThreadId | undefined;
      readonly sourceMessageId?: MessageId | undefined;
    }) => Effect.Effect<
      { readonly itemId: OpenItemId; readonly createdAt: string },
      OpenItemsStorageError
    >;
    /** Records the latest progress on an item, open or closed. */
    readonly progress: (input: {
      readonly itemId: OpenItemId;
      readonly note: string;
      readonly byThreadId: ThreadId;
    }) => Effect.Effect<
      { readonly updatedAt: string },
      OpenItemNotFoundError | OpenItemsStorageError
    >;
    /** Closing a closed item changes nothing and returns it as it was closed first. */
    readonly close: (input: {
      readonly itemId: OpenItemId;
      readonly resolution: OpenItemResolution;
      readonly note?: string | undefined;
    }) => Effect.Effect<OrchestratorMcpOpenItem, OpenItemNotFoundError | OpenItemsStorageError>;
    /**
     * Open items oldest first, all of them; closed items newest closed first, up to `limit`.
     * `threadId` matches the thread that asked or the one an item is blocked on.
     */
    readonly list: (input: {
      readonly state: OpenItemState;
      readonly threadId?: ThreadId | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<OrchestratorMcpOpenItem>, OpenItemsStorageError>;
    /**
     * Records what a message one thread sent another means for open items: progress on the
     * receiver's open items that wait on the sender, and a new item when the send carries one.
     */
    readonly recordSend: (input: {
      readonly senderThreadId: ThreadId;
      readonly targetThreadId: ThreadId;
      readonly messageId: MessageId;
      readonly message: string;
      readonly openItem?: { readonly text: string; readonly kind?: OpenItemKind | undefined };
    }) => Effect.Effect<{ readonly openItemId?: OpenItemId }, OpenItemsStorageError>;
  }
>()("t3/openItems/OpenItems") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const storageError = (operation: string) => (cause: unknown) =>
    new OpenItemsStorageError({ operation, cause });

  // A fork-only table, kept out of the numbered migrations so upstream's numbering never collides.
  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS open_items (
      item_id TEXT PRIMARY KEY, text TEXT NOT NULL, kind TEXT NOT NULL,
      asker_thread_id TEXT NOT NULL, blocked_on_thread_id TEXT, source_message_id TEXT,
      created_at TEXT NOT NULL, last_progress_at TEXT, last_progress_by_thread_id TEXT,
      last_note TEXT, resolution TEXT, closed_at TEXT
    )`,
    sql`CREATE INDEX IF NOT EXISTS open_items_asker_idx ON open_items(asker_thread_id, closed_at)`,
    // Every send between two threads looks up the sender's open items on the receiver.
    sql`CREATE INDEX IF NOT EXISTS open_items_blocked_on_idx
      ON open_items(blocked_on_thread_id, closed_at)`,
  ]).pipe(Effect.mapError(storageError("create the table for")));

  const select = (where: ReturnType<typeof sql.and>, order = sql`ORDER BY created_at, rowid`) =>
    sql`
      SELECT item_id AS "itemId", text, kind, asker_thread_id AS "askerThreadId",
        blocked_on_thread_id AS "blockedOnThreadId", created_at AS "createdAt",
        last_progress_at AS "lastProgressAt", last_note AS "lastNote", resolution,
        closed_at AS "closedAt"
      FROM open_items WHERE ${where} ${order}
    `.pipe(
      Effect.flatMap(decodeRows),
      Effect.map((rows) => rows.map(toItem)),
    );

  const create = Effect.fn("OpenItems.create")(
    function* (input: Parameters<OpenItems["Service"]["create"]>[0]) {
      const itemId = OpenItemId.make(`open-item:${yield* random.uuidV4()}`);
      const createdAt = yield* now;
      yield* sql`INSERT INTO open_items ${sql.insert({
        item_id: itemId,
        text: input.text,
        kind: input.kind,
        asker_thread_id: input.askerThreadId,
        blocked_on_thread_id: input.blockedOnThreadId ?? null,
        source_message_id: input.sourceMessageId ?? null,
        created_at: createdAt,
      })}`;
      return { itemId, createdAt };
    },
    Effect.mapError(storageError("create")),
  );

  const progress = Effect.fn("OpenItems.progress")(function* ({
    itemId,
    note,
    byThreadId,
  }: Parameters<OpenItems["Service"]["progress"]>[0]) {
    const updatedAt = yield* now;
    const updated = yield* sql`
      UPDATE open_items
      SET last_progress_at = ${updatedAt}, last_note = ${note},
        last_progress_by_thread_id = ${byThreadId}
      WHERE item_id = ${itemId}
      RETURNING item_id
    `.pipe(Effect.mapError(storageError("record progress on")));
    if (updated.length === 0) return yield* new OpenItemNotFoundError({ itemId });
    return { updatedAt };
  });

  const close = Effect.fn("OpenItems.close")(function* ({
    itemId,
    resolution,
    note,
  }: Parameters<OpenItems["Service"]["close"]>[0]) {
    const closedAt = yield* now;
    // A closing note is the item's last word, so it shows where a list reads its notes.
    yield* sql`
      UPDATE open_items
      SET resolution = ${resolution}, closed_at = ${closedAt},
        last_note = COALESCE(${note ?? null}, last_note)
      WHERE item_id = ${itemId} AND closed_at IS NULL
    `.pipe(Effect.mapError(storageError("close")));
    const [item] = yield* select(sql.and([sql`item_id = ${itemId}`])).pipe(
      Effect.mapError(storageError("close")),
    );
    if (item === undefined) return yield* new OpenItemNotFoundError({ itemId });
    return item;
  });

  const list = Effect.fn("OpenItems.list")(
    function* ({ state, threadId, limit }: Parameters<OpenItems["Service"]["list"]>[0]) {
      return yield* select(
        sql.and([
          state === "open" ? sql`closed_at IS NULL` : sql`closed_at IS NOT NULL`,
          ...(threadId === undefined
            ? []
            : [sql`(asker_thread_id = ${threadId} OR blocked_on_thread_id = ${threadId})`]),
        ]),
        state === "open"
          ? undefined
          : sql`ORDER BY closed_at DESC, rowid DESC LIMIT ${limit ?? DEFAULT_CLOSED_LIMIT}`,
      );
    },
    Effect.mapError(storageError("list")),
  );

  const recordSend = Effect.fn("OpenItems.recordSend")(
    function* (input: Parameters<OpenItems["Service"]["recordSend"]>[0]) {
      // Counted in code points, so a cut never splits a surrogate pair.
      const note = Array.from(input.message).slice(0, SEND_NOTE_LENGTH).join("");
      const updatedAt = yield* now;
      yield* sql`
        UPDATE open_items
        SET last_progress_at = ${updatedAt}, last_note = ${note},
          last_progress_by_thread_id = ${input.senderThreadId}
        WHERE blocked_on_thread_id = ${input.senderThreadId}
          AND asker_thread_id = ${input.targetThreadId} AND closed_at IS NULL
      `;
      if (input.openItem === undefined) return {};
      const { itemId } = yield* create({
        text: input.openItem.text,
        kind: input.openItem.kind ?? "request",
        askerThreadId: input.senderThreadId,
        blockedOnThreadId: input.targetThreadId,
        sourceMessageId: input.messageId,
      });
      return { openItemId: itemId };
    },
    Effect.mapError((error) =>
      error._tag === "OpenItemsStorageError" ? error : storageError("record a send in")(error),
    ),
  );

  return OpenItems.of({ create, progress, close, list, recordSend });
});

export const layer = Layer.effect(OpenItems, make);
