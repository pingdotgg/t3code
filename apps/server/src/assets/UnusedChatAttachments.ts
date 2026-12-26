import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import { PENDING_ATTACHMENT_MAX_AGE_MS } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";

/** Holds an empty file, named as the image, for each saved image not yet checked for use. */
const UNCHECKED_DIRECTORY = "saved-chat-attachments";
const PAGE_ROWS = 1000;
const encodeIdList = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/** Call before writing the image, so a save that fails halfway still leaves its files tracked. */
export const trackSavedChatAttachment = Effect.fn("UnusedChatAttachments.track")(function* (
  fileName: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(attachmentsDir, UNCHECKED_DIRECTORY);
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  yield* fileSystem.writeFile(path.join(directory, fileName), new Uint8Array());
});

/**
 * Which of these ids a message, a question answer or a guest's waiting message holds, in any
 * thread: the server accepts a saved image in a thread other than the one it was saved for.
 */
const readUsedAttachmentIds = Effect.fn("UnusedChatAttachments.readUsed")(function* (
  attachmentIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const wanted = sql`SELECT value FROM json_each(${encodeIdList(attachmentIds)})`;
  const used = new Set<string>();
  // Pages keep each statement short on the reader, which other reads share.
  const scan = Effect.fnUntraced(function* (
    table: string,
    read: (
      from: number,
      through: number,
    ) => Effect.Effect<ReadonlyArray<{ readonly id: string }>, SqlError.SqlError>,
  ) {
    const [last] = yield* sql<{ readonly rowid: number | null }>`
      SELECT max(rowid) AS rowid FROM ${sql(table)}
    `;
    for (let from = 0; from < (last?.rowid ?? 0); from += PAGE_ROWS) {
      for (const row of yield* read(from, from + PAGE_ROWS)) used.add(row.id);
      yield* Effect.yieldNow;
    }
  });
  yield* scan(
    "orchestration_v2_projection_messages",
    (from, through) => sql<{ readonly id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_messages AS message,
        json_each(message.payload_json, '$.attachments') AS attachment
      WHERE message.rowid > ${from} AND message.rowid <= ${through}
        AND json_extract(attachment.value, '$.id') IN (${wanted})
    `,
  );
  yield* scan(
    "orchestration_v2_projection_turn_items",
    (from, through) => sql<{ readonly id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_turn_items AS item,
        json_each(item.payload_json, '$.questionAnswer.attachmentsByQuestionId') AS question,
        json_each(question.value) AS attachment
      WHERE item.rowid > ${from} AND item.rowid <= ${through}
        AND item.type = 'user_input_request'
        AND json_extract(attachment.value, '$.id') IN (${wanted})
    `,
  );
  yield* scan(
    "orchestration_v2_projection_threads",
    (from, through) => sql<{ readonly id: string }>`
      SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
      FROM orchestration_v2_projection_threads AS thread,
        json_each(thread.payload_json, '$.guestShare.messages') AS message,
        json_each(message.value, '$.attachments') AS attachment
      WHERE thread.rowid > ${from} AND thread.rowid <= ${through}
        AND json_extract(attachment.value, '$.id') IN (${wanted})
    `,
  );
  return used;
}, NodeSqliteClient.readOnly);

/**
 * Removes images `assets.persistChatAttachments` saved for a message that was then refused or
 * never sent. Each saved image is checked once, a day after it was saved, and goes only when a
 * completed read finds it in no thread; a failed read removes nothing and checks again later.
 */
export const sweepUnusedChatAttachments = Effect.fn("UnusedChatAttachments.sweep")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const directory = path.join(attachmentsDir, UNCHECKED_DIRECTORY);
  const isDue = Effect.fnUntraced(function* (fileName: string) {
    const cutoff = (yield* Clock.currentTimeMillis) - PENDING_ATTACHMENT_MAX_AGE_MS;
    return yield* fileSystem.stat(path.join(directory, fileName)).pipe(
      Effect.map((info) => Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)),
      Effect.orElseSucceed(() => false),
    );
  });

  const tracked = yield* fileSystem
    .readDirectory(directory)
    .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([])));
  const due = yield* Effect.filter(tracked, isDue, { concurrency: 4 });
  if (due.length === 0) return 0;

  const attachmentId = (fileName: string) => fileName.split(".", 1)[0]!;
  const used = yield* readUsedAttachmentIds(due.map(attachmentId));
  let removed = 0;
  for (const fileName of due) {
    if (!used.has(attachmentId(fileName))) {
      // A retry saves its image again before it sends, which makes the image wait another day.
      if (!(yield* isDue(fileName))) continue;
      const image = resolveAttachmentRelativePath({ attachmentsDir, relativePath: fileName });
      if (image !== null) {
        yield* fileSystem.remove(image, { force: true });
        removed += 1;
      }
    }
    yield* fileSystem.remove(path.join(directory, fileName), { force: true });
  }
  if (removed > 0) yield* Effect.logInfo("Removed unused chat attachments.", { removed });
  return removed;
});

export const layer = Layer.effectDiscard(
  forkParked(
    sweepUnusedChatAttachments().pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to remove unused chat attachments", { cause }),
      ),
      Effect.repeat(Schedule.spaced("1 day")),
    ),
  ),
);
