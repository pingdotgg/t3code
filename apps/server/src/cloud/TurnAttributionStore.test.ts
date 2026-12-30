import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import type { OrchestratorV2DispatchResult } from "../orchestration-v2/Orchestrator.ts";
import * as TurnAttributionStore from "./TurnAttributionStore.ts";

const threadId = ThreadId.make("thread-1");
const first = MessageId.make("message-1");
const second = MessageId.make("message-2");

const databasePath = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, "cabricode-attribution.sqlite");
});

/** Each call opens the database again, as a restart does. */
const withStore = <A, E, R>(
  body: (store: TurnAttributionStore.TurnAttributionStore["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(TurnAttributionStore.TurnAttributionStore, body).pipe(
    Effect.provide(Layer.fresh(TurnAttributionStore.layer)),
  );

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "cabricode-attribution-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect("keeps the first author of each message across restarts, and marks the viewer", () =>
  Effect.gen(function* () {
    yield* withStore(
      Effect.fnUntraced(function* (store) {
        yield* store.upsertAuthor({ userId: "user-1", displayName: "Ana" });
        // An older cloud sends no name; the known one stays.
        yield* store.upsertAuthor({ userId: "user-1", displayName: null });
        const record = (messageId: MessageId, userId: string | null, thread = threadId) =>
          store.recordMessageAuthor({ threadId: thread, messageId, userId, edited: false });
        yield* store.recordMessageAuthor({
          threadId,
          messageId: first,
          userId: "user-1",
          actorDeviceLabel: "iOS",
          edited: false,
        });
        yield* record(first, "user-2");
        yield* record(second, "user-2");
        yield* record(MessageId.make("message-local"), null);
        yield* record(MessageId.make("message-other"), "user-1", ThreadId.make("thread-2"));
      }),
    );
    yield* withStore(
      Effect.fnUntraced(function* (store) {
        expect(yield* store.getThreadAuthors(threadId, "user-1")).toEqual({
          authorsByMessageId: { [first]: "user-1", [second]: "user-2" },
          authorsByUserId: {
            "user-1": { userId: "user-1", displayName: "Ana", self: true },
            "user-2": { userId: "user-2", displayName: null, self: false },
          },
          deviceLabelsByMessageId: { [first]: "iOS" },
        });
        const asGuest = yield* store.getThreadAuthors(threadId, null);
        expect(Object.values(asGuest.authorsByUserId).some((author) => author.self)).toBe(false);
      }),
    );
    const version = yield* Effect.flatMap(
      SqlClient.SqlClient,
      (sql) => sql`PRAGMA user_version`,
    ).pipe(Effect.provide(NodeSqliteClient.layer({ filename: yield* databasePath })));
    expect(version).toEqual([{ user_version: 1 }]);
  }).pipe(Effect.provide(layer)),
);

it.effect("streams a snapshot, then the thread's changes as each viewer sees them", () =>
  withStore(
    Effect.fnUntraced(function* (store) {
      yield* store.upsertAuthor({ userId: "user-1", displayName: "Ana" });
      const record = (messageId: MessageId, userId: string | null, edited = false) =>
        store.recordMessageAuthor({
          threadId,
          messageId,
          userId,
          actorDeviceLabel: userId === "user-1" ? "Desktop" : null,
          edited,
        });
      yield* record(first, "user-1");
      const watch = Effect.fnUntraced(function* (viewer: string | null) {
        const events = yield* Stream.toQueue(store.streamThreadAuthors(threadId, viewer), {
          capacity: "unbounded",
        });
        expect((yield* Queue.take(events)).type).toBe("snapshot");
        return events;
      });
      const mine = yield* watch("user-1");
      const theirs = yield* watch("user-2");

      yield* store.recordMessageAuthor({
        threadId: ThreadId.make("thread-2"),
        messageId: MessageId.make("message-other"),
        userId: "user-1",
        edited: false,
      });
      yield* record(first, "user-2");
      yield* record(second, "user-1");
      const ana = { userId: "user-1", displayName: "Ana" };
      const attributed = { type: "attributed", messageId: second, actorDeviceLabel: "Desktop" };
      // Neither another thread's message nor the refused second claim comes first.
      expect(yield* Queue.take(mine)).toEqual({ ...attributed, author: { ...ana, self: true } });
      expect(yield* Queue.take(theirs)).toEqual({ ...attributed, author: { ...ana, self: false } });

      yield* record(second, "user-2", true);
      expect(yield* Queue.take(theirs)).toEqual({
        ...attributed,
        author: { userId: "user-2", displayName: null, self: true },
        // Someone else's edit, so not from the first writer's device.
        actorDeviceLabel: null,
      });
      // Someone without a cloud account rewrote it, so no name may stand beside their words.
      yield* record(second, null, true);
      expect(yield* Queue.take(theirs)).toEqual({
        type: "snapshot",
        snapshot: {
          authorsByMessageId: { [first]: "user-1" },
          authorsByUserId: { "user-1": { ...ana, self: false } },
          deviceLabelsByMessageId: { [first]: "Desktop" },
        },
      });
    }),
  ).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("takes a database from before devices were kept, and leaves it usable there", () =>
  Effect.gen(function* () {
    const inFile = <A, E>(body: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        return yield* Effect.flatMap(SqlClient.SqlClient, body).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: yield* databasePath })),
        );
      });
    const insertAsBefore = (messageId: MessageId) =>
      inFile(
        (sql) => sql`
          INSERT INTO message_authors (message_id, thread_id, user_id, created_at)
          VALUES (${messageId}, ${threadId}, 'user-1', '2026-12-28T00:00:00.000Z')
        `,
      );
    yield* inFile((sql) =>
      sql`
        CREATE TABLE message_authors (
          message_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL,
          user_id TEXT NOT NULL, created_at TEXT NOT NULL
        )
      `.pipe(Effect.andThen(sql`PRAGMA user_version = 1`)),
    );
    yield* insertAsBefore(first);
    yield* withStore((store) =>
      store.recordMessageAuthor({
        threadId,
        messageId: second,
        userId: "user-1",
        actorDeviceLabel: "Web",
        edited: false,
      }),
    );
    const third = MessageId.make("message-3");
    yield* insertAsBefore(third);
    const { authorsByMessageId, deviceLabelsByMessageId } = yield* withStore((store) =>
      store.getThreadAuthors(threadId, null),
    );
    expect(Object.keys(authorsByMessageId).sort()).toEqual([first, second, third]);
    expect(deviceLabelsByMessageId).toEqual({ [second]: "Web" });
  }).pipe(Effect.provide(layer)),
);

it.effect("still works, and leaves the file alone, when the database cannot be used", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* databasePath;
    yield* fileSystem.writeFileString(path, "not a database".padEnd(4_096, "."));
    const authors = yield* withStore((store) =>
      store
        .recordMessageAuthor({ threadId, messageId: first, userId: "user-1", edited: false })
        .pipe(Effect.andThen(store.getThreadAuthors(threadId, null))),
    );
    expect(authors.authorsByMessageId).toEqual({ [first]: "user-1" });
    expect(yield* fileSystem.readFileString(path)).toContain("not a database");
  }).pipe(Effect.provide(layer)),
);

it("attributes only messages the sender wrote themselves", () => {
  const command = (fields: object) =>
    ({ commandId: CommandId.make("command-1"), threadId, ...fields }) as OrchestrationV2Command;
  const result = (fields: object = {}) =>
    ({ sequence: 1, storedEvents: [], ...fields }) as OrchestratorV2DispatchResult;
  const send = command({ type: "message.dispatch", messageId: first });
  const edit = command({ type: "queued-run.edit", runId: RunId.make("run-1"), text: "New" });
  const edited = [
    { event: { type: "run.updated", payload: { id: "run-1" } } },
    { event: { type: "message.updated", payload: { id: second } } },
  ];

  expect(TurnAttributionStore.messageWrittenBy(send, result())).toEqual({
    threadId,
    messageId: first,
    edited: false,
  });
  expect(TurnAttributionStore.messageWrittenBy(edit, result({ storedEvents: edited }))).toEqual({
    threadId,
    messageId: second,
    edited: true,
  });
  expect(TurnAttributionStore.messageWrittenBy(send, result({ replayed: true }))).toBeNull();
  expect(
    TurnAttributionStore.messageWrittenBy(
      command({ type: "message.dispatch", messageId: first, guestMessageId: "guest-1" }),
      result(),
    ),
  ).toBeNull();
  expect(
    TurnAttributionStore.messageWrittenBy(command({ type: "thread.stop" }), result()),
  ).toBeNull();
});
