/**
 * Which cloud account wrote each message, for the names shown beside them. It has a database of its
 * own so upstream's schema stays untouched, and nothing here fails: a lost name must never cost a turn.
 */
import type { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CabriCodeThreadAuthor,
  CabriCodeThreadAuthorsEvent,
  CabriCodeThreadAuthorsSnapshot,
} from "@t3tools/contracts/cabricodeEnvironment";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";

const ATTRIBUTION_DATABASE = "cabricode-attribution.sqlite";
const SCHEMA_VERSION = 1;

class AttributionSchemaTooNewError extends Schema.TaggedError<AttributionSchemaTooNewError>()(
  "AttributionSchemaTooNewError",
  { version: Schema.Number },
) {
  override get message(): string {
    return `A newer CabriCode wrote the message author database (version ${this.version}).`;
  }
}

export class TurnAttributionStore extends Context.Service<
  TurnAttributionStore,
  {
    /** Keeps the known name when the cloud sends none. */
    readonly upsertAuthor: (input: {
      readonly userId: string;
      readonly displayName: string | null;
    }) => Effect.Effect<void>;
    /**
     * The first author of a message stays, unless someone else `edited` it. A null `userId` is a
     * sender without a cloud account: nothing is recorded, and their edit takes the old name away.
     */
    readonly recordMessageAuthor: (input: {
      readonly threadId: ThreadId;
      readonly messageId: MessageId;
      readonly userId: string | null;
      /** What they wrote it on, as `cabriCodeDeviceLabel` shortens it. */
      readonly actorDeviceLabel?: string | null;
      readonly edited: boolean;
    }) => Effect.Effect<void>;
    readonly getThreadAuthors: (
      threadId: ThreadId,
      viewerUserId: string | null,
    ) => Effect.Effect<CabriCodeThreadAuthorsSnapshot>;
    /** The snapshot, then each change. */
    readonly streamThreadAuthors: (
      threadId: ThreadId,
      viewerUserId: string | null,
    ) => Stream.Stream<CabriCodeThreadAuthorsEvent>;
  }
>()("t3/cloud/TurnAttributionStore") {}

/** The message a command wrote as its sender, or null when it wrote none of theirs. */
export const messageWrittenBy = (
  command: OrchestrationV2Command,
  result: OrchestratorV2DispatchResult,
): {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly edited: boolean;
} | null => {
  // A replay may repeat someone else's command, so it never claims a message.
  if (result.replayed) return null;
  if (command.type === "message.dispatch") {
    // A guest wrote that message; the sender only let it through.
    return command.guestMessageId === undefined
      ? { threadId: command.threadId, messageId: command.messageId, edited: false }
      : null;
  }
  if (command.type !== "queued-run.edit") return null;
  // The command names a run, and only the events it caused name the message.
  for (const { event } of result.storedEvents) {
    if (event.type === "message.updated") {
      return { threadId: command.threadId, messageId: event.payload.id, edited: true };
    }
  }
  return null;
};

interface AttributionChange {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  /** Null once a message lost its author. */
  readonly author: Omit<CabriCodeThreadAuthor, "self"> | null;
  readonly deviceLabel: string | null;
}

// shortcut: rows of deleted threads stay, a few ids each; prune them if the file ever gets large.
const openDatabase = Effect.fn("TurnAttributionStore.openDatabase")(function* (filename: string) {
  const sql = Context.get(
    yield* Layer.build(NodeSqliteClient.layer({ filename })),
    SqlClient.SqlClient,
  );
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql`PRAGMA synchronous = NORMAL`;
  const [row] = yield* sql<{ readonly user_version: number }>`PRAGMA user_version`;
  const version = row?.user_version ?? 0;
  if (version > SCHEMA_VERSION) return yield* new AttributionSchemaTooNewError({ version });
  yield* sql`
    CREATE TABLE IF NOT EXISTS authors (
      user_id TEXT PRIMARY KEY,
      display_name TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS message_authors (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      device_label TEXT
    )
  `;
  // Added later. The version stays, so that an earlier CabriCode can still use the file.
  const columns = yield* sql<{ readonly name: string }>`PRAGMA table_info(message_authors)`;
  if (!columns.some(({ name }) => name === "device_label")) {
    yield* sql`ALTER TABLE message_authors ADD COLUMN device_label TEXT`;
  }
  yield* sql`
    CREATE INDEX IF NOT EXISTS message_authors_thread ON message_authors (thread_id, created_at)
  `;
  yield* sql.unsafe(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return sql;
});

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const sql = yield* openDatabase(path.join(stateDir, ATTRIBUTION_DATABASE)).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Message authors are kept only until restart: their database is unusable", {
        cause,
      }).pipe(Effect.andThen(openDatabase(":memory:"))),
    ),
  );
  const changes = yield* PubSub.unbounded<AttributionChange>();

  const upsertAuthor: TurnAttributionStore["Service"]["upsertAuthor"] = Effect.fn(
    "TurnAttributionStore.upsertAuthor",
  )(
    function* ({ userId, displayName }) {
      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO authors (user_id, display_name, updated_at)
        VALUES (${userId}, ${displayName}, ${now})
        ON CONFLICT (user_id) DO UPDATE SET
          display_name = COALESCE(excluded.display_name, display_name),
          updated_at = excluded.updated_at
      `;
    },
    Effect.catch((cause) => Effect.logWarning("Could not save a message author", { cause })),
  );

  const recordMessageAuthor: TurnAttributionStore["Service"]["recordMessageAuthor"] = Effect.fn(
    "TurnAttributionStore.recordMessageAuthor",
  )(
    function* ({ threadId, messageId, userId, actorDeviceLabel, edited }) {
      if (userId === null) {
        if (!edited) return;
        const removed = yield* sql`
          DELETE FROM message_authors WHERE message_id = ${messageId} RETURNING message_id
        `;
        if (removed.length > 0) {
          yield* PubSub.publish(changes, { threadId, messageId, author: null, deviceLabel: null });
        }
        return;
      }
      const deviceLabel = actorDeviceLabel ?? null;
      const now = DateTime.formatIso(yield* DateTime.now);
      const written = yield* sql`
        INSERT INTO message_authors (message_id, thread_id, user_id, created_at, device_label)
        VALUES (${messageId}, ${threadId}, ${userId}, ${now}, ${deviceLabel})
        ON CONFLICT (message_id) DO UPDATE SET
          user_id = excluded.user_id,
          device_label = excluded.device_label
        WHERE ${edited ? 1 : 0} = 1 AND message_authors.user_id <> excluded.user_id
        RETURNING message_id
      `;
      if (written.length === 0) return;
      const [author] = yield* sql<{ readonly displayName: string | null }>`
        SELECT display_name AS "displayName" FROM authors WHERE user_id = ${userId}
      `;
      yield* PubSub.publish(changes, {
        threadId,
        messageId,
        author: { userId, displayName: author?.displayName ?? null },
        deviceLabel,
      });
    },
    Effect.catch((cause) => Effect.logWarning("Could not save who wrote a message", { cause })),
  );

  const getThreadAuthors: TurnAttributionStore["Service"]["getThreadAuthors"] = Effect.fn(
    "TurnAttributionStore.getThreadAuthors",
  )(
    function* (threadId, viewerUserId) {
      const rows = yield* sql<{
        readonly messageId: MessageId;
        readonly userId: string;
        readonly displayName: string | null;
        readonly deviceLabel: string | null;
      }>`
        SELECT
          message_authors.message_id AS "messageId",
          message_authors.user_id AS "userId",
          message_authors.device_label AS "deviceLabel",
          authors.display_name AS "displayName"
        FROM message_authors
        LEFT JOIN authors ON authors.user_id = message_authors.user_id
        WHERE message_authors.thread_id = ${threadId}
        ORDER BY message_authors.created_at
      `;
      return {
        authorsByMessageId: Object.fromEntries(rows.map((row) => [row.messageId, row.userId])),
        authorsByUserId: Object.fromEntries(
          rows.map(({ userId, displayName }) => [
            userId,
            { userId, displayName, self: userId === viewerUserId },
          ]),
        ),
        deviceLabelsByMessageId: Object.fromEntries(
          rows.flatMap(({ messageId, deviceLabel }) =>
            deviceLabel === null ? [] : [[messageId, deviceLabel]],
          ),
        ),
      };
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not read who wrote a thread's messages", { cause }).pipe(
        Effect.as({ authorsByMessageId: {}, authorsByUserId: {} }),
      ),
    ),
  );

  const streamThreadAuthors: TurnAttributionStore["Service"]["streamThreadAuthors"] = (
    threadId,
    viewerUserId,
  ) => {
    const snapshot = getThreadAuthors(threadId, viewerUserId).pipe(
      Effect.map((snapshot): CabriCodeThreadAuthorsEvent => ({ type: "snapshot", snapshot })),
    );
    return Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(snapshot),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) => change.threadId === threadId),
            Stream.mapEffect(({ messageId, author, deviceLabel }) =>
              // The contract has no removal, and a snapshot replaces what the client had.
              author === null
                ? snapshot
                : Effect.succeed<CabriCodeThreadAuthorsEvent>({
                    type: "attributed",
                    messageId,
                    author: { ...author, self: author.userId === viewerUserId },
                    actorDeviceLabel: deviceLabel,
                  }),
            ),
          ),
        );
      }),
    );
  };

  return TurnAttributionStore.of({
    upsertAuthor,
    recordMessageAuthor,
    getThreadAuthors,
    streamThreadAuthors,
  });
});

export const layer = Layer.effect(TurnAttributionStore, make);
