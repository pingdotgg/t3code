import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { afterEach, vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as HistoryReads from "./HistoryReads.ts";

const decode = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const dependencies = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "history-reads-" }),
  NodeSqliteClient.layer({ filename: ":memory:" }),
).pipe(Layer.provideMerge(NodeServices.layer));

afterEach(() => {
  vi.unstubAllEnvs();
});

it.effect("only opts in for the exact server flag", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    for (const flag of [undefined, "", "0", "true", " 1"]) {
      vi.stubEnv("T3CODE_DEBUG_HISTORY_READS", flag);
      const reads = yield* Effect.service(HistoryReads.HistoryReads).pipe(
        Effect.provide(HistoryReads.layer),
      );
      assert.isNull(reads);
    }
    assert.isFalse(yield* fs.exists(path.join(stateDir, "debug")));
  }).pipe(Effect.provide(dependencies)),
);

it.effect("only persists aggregate counts, including inherited and selected history", () =>
  Effect.gen(function* () {
    vi.stubEnv("T3CODE_DEBUG_HISTORY_READS", "1");
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const sql = yield* SqlClient.SqlClient;
    const owner = ThreadId.make("private-child");
    const remote = ThreadId.make("linked-task");
    const root = ThreadId.make("local-root");
    yield* sql`CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, updated_at TEXT, payload_json TEXT)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES
      (${owner}, '1970-01-17T00:00:00Z', '{"lineage":{"relationshipToParent":"subagent"}}'),
      (${remote}, '1970-01-17T00:00:00Z', '{"lineage":{"relationshipToParent":null},"delegatedFrom":{"environmentId":"peer","threadId":"parent","title":"task"}}'),
      (${root}, 'invalid', '{"lineage":{"relationshipToParent":null},"delegatedFrom":null}')`;
    const old = DateTime.makeUnsafe(0);
    const item: OrchestrationV2TurnItem = {
      type: "command_execution",
      id: TurnItemId.make("private-id"),
      threadId: owner,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      title: "private-title",
      status: "completed",
      startedAt: old,
      completedAt: old,
      updatedAt: old,
      input: "private-command",
      output: "private-text",
    };
    yield* TestClock.setTime(30 * 86_400_000);
    yield* Effect.gen(function* () {
      const observe = yield* HistoryReads.HistoryReads;
      assert.isNotNull(observe);
      observe("open", owner);
      observe("open", remote);
      observe("open", root);
      observe("window", [
        {
          item: { ...item, threadId: ThreadId.make("private-fork") },
          sourceThreadId: owner,
          sourceItemId: item.id,
          visibility: "inherited",
          position: 0,
        },
      ]);
      observe("detail", [item]);
      observe("detail", [item]);
      observe("detail", []);
      observe(
        "handoff",
        [item, { ...item, id: TurnItemId.make("omitted") }],
        [{ itemId: item.id }],
      );
    }).pipe(Effect.provide(HistoryReads.layer));
    const text = yield* fs.readFileString(path.join(stateDir, "debug", "history-reads.ndjson"));
    const common = {
      source: "subagent",
      threadIdle: "14-30d",
      kind: "command_execution",
      itemAge: "30d+",
    };
    assert.deepEqual(yield* decode(text), {
      from: "1970-01-31T00:00:00.000Z",
      to: "1970-01-31T00:00:00.000Z",
      lostIntervals: 0,
      droppedRows: 0,
      requests: { open: 3, window: 1, detail: 3, handoff: 1 },
      groups: [
        { ...common, route: "open", kind: "thread", itemAge: null, rows: 2 },
        {
          source: "root",
          threadIdle: "unknown",
          route: "open",
          kind: "thread",
          itemAge: null,
          rows: 1,
        },
        { ...common, route: "window", rows: 1 },
        { ...common, route: "detail", rows: 2, outputs: 2 },
        { ...common, route: "handoff", rows: 1 },
      ],
    });
  }).pipe(Effect.provide(dependencies)),
);
