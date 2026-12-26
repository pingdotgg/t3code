import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadTokenUsageQuery from "./ThreadTokenUsageQuery.ts";

const layerTest = ThreadTokenUsageQuery.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const addTurn = Effect.fnUntraced(function* (
  threadId: string,
  ordinal: number,
  payload: Record<string, unknown>,
  status = "completed",
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns
      (provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json)
    VALUES (${`${threadId}:${ordinal}`}, ${threadId}, ${threadId}, ${`${threadId}:${ordinal}`},
      ${ordinal}, ${status}, ${JSON.stringify(payload)})
  `;
});

const addSubagent = Effect.fnUntraced(function* (parentId: string, childId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, parent_node_id, provider, child_thread_id, origin, status,
        updated_at, payload_json)
    VALUES (${childId}, ${parentId}, 'node', 'codex', ${childId}, 'app_owned', 'completed',
      '2026-01-01T00:00:00.000Z', '{}')
  `;
});

it.effect("counts each turn once by model across a thread and its subagents", () =>
  Effect.gen(function* () {
    yield* addTurn("root", 1, {
      turnTokenUsage: {
        models: ["claude-opus-5-5[1m]"],
        inputTokens: 100,
        cachedInputTokens: 90,
        outputTokens: 10,
      },
    });
    // A split turn replaces its own counters and otherUsage.
    yield* addTurn("root", 2, {
      turnTokenUsage: {
        models: ["claude-opus-5-5"],
        inputTokens: 100,
        outputTokens: 10,
        otherUsage: { inputTokens: 40, outputTokens: 4 },
        modelUsage: [
          { model: "claude-opus-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 },
          { model: "claude-haiku-4-5", inputTokens: 40, cachedInputTokens: 30, outputTokens: 4 },
        ],
      },
    });
    // Stored before turns were split by model.
    yield* addTurn("root", 3, {
      turnTokenUsage: {
        models: ["claude-opus-5-5"],
        inputTokens: 1,
        outputTokens: 1,
        otherUsage: { inputTokens: 7, outputTokens: 0 },
      },
    });
    yield* addTurn("root", 4, {
      turnTokenUsage: { localCommand: true, inputTokens: 1_000, outputTokens: 1_000 },
    });
    yield* addTurn("root", 5, { turnTokenUsage: { usageStatus: "unavailable" } });
    yield* addTurn("root", 6, {
      turnTokenUsage: { models: ["one", "two"], inputTokens: 2, outputTokens: 0 },
    });
    yield* addTurn("root", 7, { turnTokenUsage: { inputTokens: 900, outputTokens: 0 } }, "running");
    yield* addSubagent("root", "child");
    yield* addSubagent("child", "grandchild");
    yield* addSubagent("grandchild", "root");
    yield* addTurn("child", 1, {
      model: "gpt-6",
      turnTokenUsage: { inputTokens: 20, cachedInputTokens: 5, outputTokens: 2 },
    });
    yield* addTurn("grandchild", 1, {
      model: "gpt-6",
      turnTokenUsage: { inputTokens: 200, outputTokens: 20 },
    });
    yield* addTurn("unrelated", 1, {
      model: "gpt-6",
      turnTokenUsage: { inputTokens: 5_000, outputTokens: 5_000 },
    });

    const query = yield* ThreadTokenUsageQuery.ThreadTokenUsageQuery;
    assert.deepEqual(yield* query.getThreadTokenUsage({ threadId: ThreadId.make("root") }), {
      models: [
        { model: "gpt-6", inputTokens: 220, cachedInputTokens: 5, outputTokens: 22 },
        { model: "claude-opus-5-5", inputTokens: 201, cachedInputTokens: 90, outputTokens: 21 },
        { model: "claude-haiku-4-5", inputTokens: 40, cachedInputTokens: 30, outputTokens: 4 },
        { model: null, inputTokens: 9, cachedInputTokens: 0, outputTokens: 0 },
      ],
    });
    assert.deepEqual(yield* query.getThreadTokenUsage({ threadId: ThreadId.make("empty") }), {
      models: [],
    });
  }).pipe(Effect.provide(layerTest)),
);
