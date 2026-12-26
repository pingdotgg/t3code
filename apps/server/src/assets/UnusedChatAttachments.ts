import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import {
  parsePersistedChatAttachmentFile,
  PENDING_ATTACHMENT_MAX_AGE_MS,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Removes images `assets.persistChatAttachments` stored for a message that was then refused or
 * never sent. A file goes only when it is a day old and a completed read shows that no message of
 * its thread holds it; a failed read removes nothing.
 */
export const sweepUnusedChatAttachments = Effect.fn("UnusedChatAttachments.sweep")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const isStale = Effect.fnUntraced(function* (fileName: string) {
    const cutoff = (yield* Clock.currentTimeMillis) - PENDING_ATTACHMENT_MAX_AGE_MS;
    return yield* fileSystem.stat(path.join(attachmentsDir, fileName)).pipe(
      Effect.map((info) => Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)),
      Effect.orElseSucceed(() => false),
    );
  });

  const persisted = (yield* fileSystem.readDirectory(attachmentsDir)).flatMap((fileName) => {
    const parsed = parsePersistedChatAttachmentFile(fileName);
    return parsed ? [{ ...parsed, fileName }] : [];
  });
  const stale = yield* Effect.filter(persisted, ({ fileName }) => isStale(fileName), {
    concurrency: 4,
  });
  if (stale.length === 0) return 0;

  // The segment is a cleaned thread id, so several threads can share one.
  const threadsBySegment = new Map<string, Array<ThreadId>>();
  for (const { thread_id } of yield* sql<{ readonly thread_id: ThreadId }>`
    SELECT thread_id FROM orchestration_v2_projection_threads
  `) {
    const segment = toSafeThreadAttachmentSegment(thread_id);
    if (segment === null) continue;
    threadsBySegment.set(segment, [...(threadsBySegment.get(segment) ?? []), thread_id]);
  }
  const used = new Set<string>();
  for (const segment of new Set(stale.map((file) => file.threadSegment))) {
    for (const threadId of threadsBySegment.get(segment) ?? []) {
      const rows = yield* sql<{ readonly id: string }>`
        SELECT DISTINCT json_extract(attachment.value, '$.id') AS id
        FROM orchestration_v2_projection_messages AS message,
          json_each(message.payload_json, '$.attachments') AS attachment
        WHERE message.thread_id = ${threadId}
      `;
      for (const row of rows) used.add(row.id);
    }
  }

  let removed = 0;
  for (const { attachmentId, fileName } of stale) {
    // A retry rewrites its file before it sends, so look at the age again after the reads.
    if (used.has(attachmentId) || !(yield* isStale(fileName))) continue;
    yield* fileSystem.remove(path.join(attachmentsDir, fileName), { force: true });
    removed += 1;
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
