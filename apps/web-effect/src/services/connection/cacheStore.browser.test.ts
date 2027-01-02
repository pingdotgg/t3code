import { makeStoredThreadSnapshotEncoder } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { projection } from "../../../testkit/fixtures/Timeline.ts";
import { make, openDatabase, read, write } from "./cacheStore.ts";

const DATABASE = "t3code:connection-runtime";
const BOX = EnvironmentId.make("build-box");

const deleteDatabase = (name: string) =>
  Effect.callback<void>((resume) => {
    const request = indexedDB.deleteDatabase(name);
    request.addEventListener("success", () => resume(Effect.void));
    request.addEventListener("error", () => resume(Effect.void));
    request.addEventListener("blocked", () => resume(Effect.void));
  });

it.effect("a background save fills a missing copy and replaces only an older one", () =>
  Effect.gen(function* () {
    yield* deleteDatabase(DATABASE);
    const store = yield* make;
    const thread = projection("thread-background-save");
    const sequenceAfter = (snapshotSequence: number, wanted = true) =>
      store
        .saveThreadIfNewer(BOX, { snapshotSequence, projection: thread }, () => wanted)
        .pipe(
          Effect.andThen(store.loadThread(BOX, thread.thread.id)),
          Effect.map(Option.map((snapshot) => snapshot.snapshotSequence)),
        );
    assert.deepStrictEqual(yield* sequenceAfter(11, false), Option.none());
    assert.deepStrictEqual(yield* sequenceAfter(11), Option.some(11));
    yield* store.saveThread(BOX, { snapshotSequence: 12, projection: thread });
    assert.deepStrictEqual(yield* sequenceAfter(11), Option.some(12));
    assert.deepStrictEqual(yield* sequenceAfter(13), Option.some(13));
  }).pipe(Effect.scoped),
);

it.effect(
  "saved threads are gzipped as apps/web stores them, and plain-text copies still open",
  () =>
    Effect.gen(function* () {
      yield* deleteDatabase(DATABASE);
      const store = yield* make;
      const thread = projection("thread-packed-save");
      const key = `${BOX}:${thread.thread.id}`;
      yield* store.saveThread(BOX, { snapshotSequence: 7, projection: thread });
      const database = yield* openDatabase;
      const stored = yield* read(database, "thread", key);
      assert.isTrue(typeof stored === "object" && stored !== null && "gzip" in stored);
      const plain = yield* makeStoredThreadSnapshotEncoder({ format: "full" })({
        environmentId: BOX,
        threadId: thread.thread.id,
        snapshot: { snapshotSequence: 5, projection: thread },
      });
      yield* write(database, "thread", key, Option.getOrThrow(plain));
      database.close();
      const reopened = yield* store.loadThread(BOX, thread.thread.id);
      assert.deepStrictEqual(
        Option.map(reopened, (snapshot) => snapshot.snapshotSequence),
        Option.some(5),
      );
    }).pipe(Effect.scoped),
);
