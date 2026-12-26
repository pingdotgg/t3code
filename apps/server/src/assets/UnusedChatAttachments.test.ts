import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { sweepUnusedChatAttachments, trackSavedChatAttachment } from "./UnusedChatAttachments.ts";

const layerTest = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-unused-attachments-" })),
  Layer.provideMerge(NodeServices.layer),
);

const encodePayload = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const NOW_MS = Date.parse("2026-12-01T00:00:00.000Z");
const DAY_SECONDS = 24 * 60 * 60;
const AT = "2026-11-01T00:00:00.000Z";
// Every image was saved for thread-a; thread-b is where two of them were used.
const id = (name: string) => `thread-a-00000000-0000-4000-8000-${name.padEnd(12, "0")}`;

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* TestClock.setTime(NOW_MS);
  const save = Effect.fn("test.save")(function* (name: string, ageDays: number) {
    const fileName = `${id(name)}.png`;
    yield* trackSavedChatAttachment(fileName);
    yield* fileSystem.writeFileString(path.join(attachmentsDir, fileName), "x");
    const savedAt = NOW_MS / 1000 - ageDays * DAY_SECONDS;
    yield* fileSystem.utimes(
      path.join(attachmentsDir, "saved-chat-attachments", fileName),
      savedAt,
      savedAt,
    );
    return [name, fileName] as const;
  });
  const files = [
    yield* save("a5e17", 40),
    yield* save("a115e4ed", 40),
    yield* save("0ff", 40),
    yield* save("4ece17", 0.5),
  ];
  for (const threadId of ["thread-a", "thread-b"]) {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json
      ) VALUES (
        ${threadId}, 'project-1', 'Thread', 'codex', 'full-access', 'default',
        ${AT}, ${AT}, null, null, '{}'
      )
    `;
  }
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      'message-1', 'thread-b', 'user', 0, ${AT}, ${AT},
      ${encodePayload({ attachments: [{ id: id("a5e17") }] })}
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_turn_items (
      turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
    ) VALUES (
      'item-1', 'thread-b', 1, 'user_input_request', 'completed', ${AT},
      ${encodePayload({
        questionAnswer: { attachmentsByQuestionId: { q1: [{ id: id("a115e4ed") }] } },
      })}
    )
  `;
  const listing = (directory: string) =>
    Effect.forEach(files, ([name, fileName]) =>
      fileSystem
        .exists(path.join(directory, fileName))
        .pipe(Effect.map((exists) => (exists ? [name] : []))),
    ).pipe(Effect.map((names) => names.flat()));
  return {
    images: listing(attachmentsDir),
    unchecked: listing(path.join(attachmentsDir, "saved-chat-attachments")),
    sql,
  };
});

it.effect("removes a saved image only when it is a day old and no thread uses it", () =>
  Effect.gen(function* () {
    const { images, unchecked } = yield* setup;
    expect(yield* sweepUnusedChatAttachments()).toBe(1);
    // The message and the answer are both in another thread than the one the images name.
    expect(yield* images).toEqual(["a5e17", "a115e4ed", "4ece17"]);
    expect(yield* unchecked).toEqual(["4ece17"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("removes nothing when the database cannot be read", () =>
  Effect.gen(function* () {
    const { images, unchecked, sql } = yield* setup;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{'`;
    expect((yield* Effect.exit(sweepUnusedChatAttachments()))._tag).toBe("Failure");
    expect(yield* images).toEqual(["a5e17", "a115e4ed", "0ff", "4ece17"]);
    expect(yield* unchecked).toEqual(["a5e17", "a115e4ed", "0ff", "4ece17"]);
  }).pipe(Effect.provide(layerTest)),
);
