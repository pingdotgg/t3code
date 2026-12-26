import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  chatAttachmentStableKey,
  createAttachmentId,
  createDeterministicAttachmentId,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { sweepUnusedChatAttachments } from "./UnusedChatAttachments.ts";

const layerTest = SqlitePersistence.layerMemory.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-unused-attachments-" })),
  Layer.provideMerge(NodeServices.layer),
);

const NOW_MS = Date.parse("2026-12-01T00:00:00.000Z");
const DAY_SECONDS = 24 * 60 * 60;
const THREAD_ID = "Thread 1";

const persistedId = (index: number) =>
  createDeterministicAttachmentId(
    THREAD_ID,
    chatAttachmentStableKey("message-1", index, new Uint8Array([index])),
  )!;

const setup = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  yield* fileSystem.makeDirectory(attachmentsDir, { recursive: true });
  yield* TestClock.setTime(NOW_MS);
  const old = NOW_MS / 1000 - 40 * DAY_SECONDS;
  const write = Effect.fn("test.write")(function* (name: string, mtime: number) {
    const file = path.join(attachmentsDir, name);
    yield* fileSystem.writeFileString(file, "x");
    yield* fileSystem.utimes(file, mtime, mtime);
    return file;
  });
  const files = {
    sent: yield* write(`${persistedId(0)}.png`, old),
    unused: yield* write(`${persistedId(1)}.png`, old),
    recent: yield* write(`${persistedId(2)}.png`, NOW_MS / 1000 - DAY_SECONDS / 2),
    upload: yield* write(`${createAttachmentId(THREAD_ID)!}.png`, old),
  };
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, archived_at, deleted_at, payload_json
    ) VALUES (
      ${THREAD_ID}, 'project-1', 'Thread', 'codex', 'full-access', 'default',
      '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', null, null, '{}'
    )
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, role, streaming, created_at, updated_at, payload_json
    ) VALUES (
      'message-1', ${THREAD_ID}, 'user', 0, '2026-11-01T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z', ${JSON.stringify({ attachments: [{ id: persistedId(0) }] })}
    )
  `;
  const remaining = Effect.forEach(Object.entries(files), ([name, file]) =>
    fileSystem.exists(file).pipe(Effect.map((exists) => (exists ? [name] : []))),
  ).pipe(Effect.map((names) => names.flat()));
  return { remaining, sql };
});

it.effect("removes only old persisted images that no message of their thread holds", () =>
  Effect.gen(function* () {
    const { remaining } = yield* setup;
    expect(yield* sweepUnusedChatAttachments()).toBe(1);
    expect(yield* remaining).toEqual(["sent", "recent", "upload"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("removes nothing when the messages cannot be read", () =>
  Effect.gen(function* () {
    const { remaining, sql } = yield* setup;
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{'`;
    expect((yield* Effect.exit(sweepUnusedChatAttachments()))._tag).toBe("Failure");
    expect(yield* remaining).toEqual(["sent", "unused", "recent", "upload"]);
  }).pipe(Effect.provide(layerTest)),
);
