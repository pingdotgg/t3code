import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position across reservations before it is saved", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not reuse a rolled-back first slot claimed by another item", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:rollback"),
      turnItemId: TurnItemId.make("item:retry"),
      runId: null,
      placement: "run_start" as const,
    };
    const undo: Array<() => void> = [];
    assert.equal(
      yield* positions
        .allocate(input)
        .pipe(Effect.provideService(TurnItemPositionStore.Undo, undo)),
      0,
    );
    const claim = yield* positions.prepare(input);
    for (const revert of undo.reverse()) revert();
    assert.equal(
      yield* positions.allocate({ ...input, turnItemId: TurnItemId.make("item:other") }),
      0,
    );
    assert.equal(claim(), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("gives a saved item its place back when its move is rolled back", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const input = {
      threadId: ThreadId.make("thread:undone-move"),
      turnItemId: TurnItemId.make("item:moved"),
      runId: null,
    };
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${input.turnItemId}, ${input.threadId}, 1, 'user_message', 'completed', '', '{}')
    `;
    yield* positions.allocate({ ...input, turnItemId: TurnItemId.make("item:last") });
    const undo: Array<() => void> = [];
    assert.equal(
      yield* positions
        .allocate({ ...input, moveToEnd: true })
        .pipe(Effect.provideService(TurnItemPositionStore.Undo, undo)),
      3,
    );
    const claim = yield* positions.prepare(input);
    for (const revert of undo.reverse()) revert();
    assert.equal(claim(), 1);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);
