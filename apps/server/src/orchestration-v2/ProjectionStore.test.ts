import * as NodeSqlite from "node:sqlite";

import { assert, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GuestShareId,
  CommandId,
  CheckpointId,
  ContextTransferId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2DelegatedFrom,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadShellSnapshot,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ThreadPullRequestLink,
  isLiveSubagentShell,
  isListedThreadLineage,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { historicalMessage, limitCommandOutput } from "@t3tools/provider-core/server/handoffBudget";
import { projectThreadAwarenessV2 } from "@t3tools/shared/agentAwareness";
import { MCP_APP_OUTPUT_KEY } from "@t3tools/shared/mcpApp";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makeDynamicToolItem,
  makeNode,
  makeProviderThread,
  makeRun,
  makeThread,
  nodeUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ContextHandoffService from "./ContextHandoffService.ts";
import {
  buildBoundedThreadProjection,
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
  projectedRowEncodedBytes,
  selectHistoryPageFromCursor,
  THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT,
  THREAD_HISTORY_PAGE_POLICY,
  THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
  THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
} from "./threadHistoryPaging.ts";
import { buildBoundedThreadStreamSnapshot } from "./ThreadStream.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { PULL_REQUEST_WATCH_CANDIDATE_CONDITION } from "./pullRequestWatch.ts";

import { layerReaderDatabase, traceSqlRouting } from "../persistence/testkit/SqliteRouting.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  ),
  SqlitePersistence.layerMemory,
);
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const driver = ProviderDriverKind.make("codex");
const providerInstanceId = modelSelection.instanceId;
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const queryTransactions: Array<string | null> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
          let parent = Option.getOrUndefined(span.parent);
          while (parent?._tag === "Span" && parent.name !== "sql.transaction") {
            parent = Option.getOrUndefined(parent.parent);
          }
          queryTransactions.push(parent?._tag === "Span" ? parent.spanId : null);
        }
      };
      return span;
    },
  });
  return { statements, tracer, queryTransactions };
};

/** The shell index flags every live shell and matches its shells on the fields subscriber trims read. */
const assertShellIndexCoversShells = Effect.fnUntraced(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const snapshot = yield* store.getShellSnapshot();
  const shells = snapshot.threads;
  const index = yield* store.listActiveShellIndex();
  const { tracer, statements, queryTransactions } = traceSqlStatements();
  const activity = yield* store.getAgentAwarenessSnapshot().pipe(Effect.withTracer(tracer));
  assert.equal(activity.snapshotSequence, snapshot.snapshotSequence);
  const awareness = (thread: Parameters<typeof projectThreadAwarenessV2>[0]["thread"]) =>
    projectThreadAwarenessV2({
      environmentId: EnvironmentId.make("test"),
      project: { title: "Test" },
      thread,
    });
  assert.deepEqual(
    activity.threads.map(awareness),
    shells.filter((thread) => isListedThreadLineage(thread.lineage)).map(awareness),
  );
  assert.deepEqual(
    activity.threads.map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
    shells
      .filter((thread) => isListedThreadLineage(thread.lineage))
      .map((thread) => [thread.id, thread.projectId, thread.latestRunCompletedAt]),
  );
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));
  assert.isTrue(queryTransactions.every((transaction) => transaction !== null));
  assert.equal(new Set(queryTransactions).size, 1);
  for (const shell of [...shells, ...snapshot.archivedThreads]) {
    const targeted = yield* store
      .getAgentAwarenessSnapshot(shell.id)
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(targeted.threads.map(awareness), [awareness(shell)]);
    assert.deepEqual(targeted.threads[0]?.archivedAt, shell.archivedAt);
  }
  assert.isFalse(statements.some((statement) => /COUNT\(\*\)|GROUP BY/i.test(statement)));

  const iso = (value: DateTime.Utc | null | undefined) =>
    value == null ? null : DateTime.formatIso(value);
  const trimmed = (
    row: Pick<
      ProjectionStore.ActiveShellIndexEntry,
      | "id"
      | "projectId"
      | "lineage"
      | "settledOverride"
      | "settledAt"
      | "pinnedAt"
      | "pinOrderKey"
      | "snoozedUntil"
    >,
  ) => ({
    id: row.id,
    projectId: row.projectId,
    lineage: row.lineage,
    settledOverride: row.settledOverride,
    settledAt: iso(row.settledAt),
    pinnedAt: iso(row.pinnedAt),
    pinOrderKey: row.pinOrderKey ?? null,
    snoozedUntil: iso(row.snoozedUntil),
  });
  assert.deepEqual(index.map(trimmed), shells.map(trimmed));
  shells.forEach((shell, position) => {
    if (isLiveSubagentShell(shell)) assert.isTrue(index[position]?.mayBeLive, shell.id);
  });
});

const addRolledBackRecoveryCandidate = Effect.fn("addRolledBackRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:rolled-back`);
  const runId = RunId.make(`run:${suffix}:rolled-back`);
  const rootNodeId = NodeId.make(`node:${suffix}:rolled-back`);
  const run = {
    id: runId,
    threadId,
    ordinal: 1,
    providerInstanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${suffix}:rolled-back`),
    rootNodeId,
    activeAttemptId: null,
    status: "running" as const,
    requestedAt: now,
    startedAt: now,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
  };

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Rolled-back recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-created`),
    type: "run.created",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: run,
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:rolled-back`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "abandoned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:run-rolled-back`),
    type: "run.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: { ...run, status: "rolled_back", completedAt: now },
  });

  return threadId;
});

const addSideChatCommands = Effect.fn("addSideChatCommands")(function* (
  threadId: ThreadId,
  commands: ReadonlyArray<{
    readonly id: string;
    readonly runId: RunId | null;
    readonly ordinal: number;
    readonly input: string;
  }>,
) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const source = yield* store.getThreadRecords(threadId, ["runs", "attempts", "turnItems"]);
  const template = source.turnItems[0]!;
  if (template.type !== "command_execution") return yield* Effect.die("Expected a command");
  for (const command of commands) {
    yield* store.apply({
      id: EventId.make(`event:${command.id}`),
      type: "turn-item.updated",
      threadId,
      driver,
      occurredAt: template.updatedAt,
      payload: { ...template, ...command, id: TurnItemId.make(command.id) },
    });
  }
  return source;
});

it.effect("reads the side chat digest without loading parent history past the cap", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("side-tail");
    // Tied ordinals make the page cursor break ties on the item id.
    const source = yield* addSideChatCommands(
      threadId,
      Array.from({ length: 80 }, (_, i) => ({
        id: `item:side-tail:${i}`,
        runId: null,
        ordinal: 2 + Math.floor(i / 2),
        input: `command-${i} ${"x".repeat(180)}`,
      })),
    );
    const { turnItems } = yield* store.getThreadRecords(threadId, ["turnItems"], {
      turnItemRunIds: [null],
    });
    // The oldest row is past the cap. Decoding it fails, so the read must not reach it.
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}'
      WHERE turn_item_id = 'item:side-tail:0'`;
    const digest = yield* ContextHandoffService.readSideChatDigest(store, source, [null]);
    const render = (digest: ReadonlyArray<string | OrchestrationV2TurnItem>) =>
      ContextHandoffService.makeSideChatContext({ parentThreadId: threadId, digest });
    assert.isBelow(digest.length, turnItems.length);
    assert.equal(render(digest.map(({ line }) => line)), render(turnItems));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("opening a thread reads its live rows without walking its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("live-window");
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    yield* store
      .getThreadSnapshotWindow(threadId, { rowLimit: 4, userTurnLimit: 2, deferWork: true })
      .pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
    const liveReads = statements.filter(([query]) =>
      /^\s*(WITH RECURSIVE retained\(node_id\)|SELECT payload_json FROM orchestration_v2_projection_(run_attempts|provider_turns|checkpoints)\b)/.test(
        query,
      ),
    );
    assert.lengthOf(liveReads, 4);

    const path = "file:/live-window-steps?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(path);
    yield* sql`VACUUM INTO ${path}`;
    copy.exec(`
      INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
      VALUES ('live', '${threadId}', 'live', 1, 'live', 'codex', 'provider', 'running', '{"id":"live"}');
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
      VALUES ('live', '${threadId}', 'provider', 'live', 'live', 20000, 'running', '{"id":"live"}');
      INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, run_id, node_id, app_run_ordinal, ordinal_within_scope, status, captured_at, payload_json)
      VALUES ('live', '${threadId}', 'scope', 'live', 'live', NULL, 20000, 'pending', '0', '{"id":"live"}'),
        ('latest', '${threadId}', 'scope', 'latest', 'latest', 20000, 19999, 'ready', '0', '{"id":"latest"}');
    `);
    const measure = () =>
      liveReads.map(([query, params]) => {
        const statement = copy.prepare(query);
        const rows = statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return { rows, steps: statement.stat("vmStep") };
      });
    const before = measure();
    assert.deepEqual(
      before.slice(1).map(({ rows }) => rows.map((row) => String(row.payload_json))),
      [['{"id":"live"}'], ['{"id":"live"}'], ['{"id":"latest"}', '{"id":"live"}']],
    );
    copy.exec(`
      CREATE TEMP TABLE history AS WITH RECURSIVE n(i) AS (
        SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 14000
      ) SELECT 'old:' || i AS id, i AS ordinal FROM n;
      INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_thread_id, status, payload_json)
      SELECT id, '${threadId}', id, 1, id, 'codex', 'provider', 'completed', '{}' FROM history;
      INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
      SELECT id, '${threadId}', 'provider', id, id, ordinal, 'completed', '{}' FROM history;
      INSERT INTO orchestration_v2_projection_checkpoints
        (checkpoint_id, thread_id, scope_id, run_id, node_id, app_run_ordinal, ordinal_within_scope, status, captured_at, payload_json)
      SELECT id, '${threadId}', 'scope', id, id, ordinal, ordinal, 'ready', '0', '{}' FROM history;
      ANALYZE;
    `);
    const after = measure();
    assert.deepEqual(
      after.map(({ rows }) => rows),
      before.map(({ rows }) => rows),
    );
    for (const [index, { steps }] of after.entries())
      assert.isBelow(steps, before[index]!.steps + 500);
  }).pipe(Effect.provide(layerTest)),
);

// 2,000 rows older than the digest must not add to its cost. `short` ends before a full page and
// must stop at the run's first row; `mixed` selects imported rows too and needs twelve pages.
it.effect.each([
  { name: "short", recent: 3, lines: 3, width: 240, imported: false, sameRun: false },
  { name: "full", recent: 32, lines: 32, width: 240, imported: false, sameRun: true },
  { name: "mixed", recent: 400, lines: 364, width: 10, imported: true, sameRun: false },
])(
  "reads a $name side chat digest without walking older history",
  ({ name, recent, lines, width, imported, sameRun }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate(name);
      const tailRunId = RunId.make(`run:${name}:tail`);
      const historyRunId = imported ? null : sameRun ? tailRunId : `run:${name}:old`;
      const ids = Array.from({ length: recent }, (_, i) => `item:${name}:${i}`);
      const source = yield* addSideChatCommands(
        threadId,
        ids.map((id, i) => ({
          id,
          // Imported rows open the thread; the live run's rows follow them.
          runId: imported && i < recent - 32 ? null : tailRunId,
          ordinal: 5000 + i,
          input: String(i).padStart(width, "x"),
        })),
      );
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT ${`item:${name}:old:`} || i, ${threadId}, ${historyRunId}, NULL,
          NULL, NULL, NULL, 1 + i, 'command_execution', 'completed', updated_at, '{}'
        FROM n, orchestration_v2_projection_turn_items WHERE turn_item_id = ${ids[0]!}`;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const digest = yield* ContextHandoffService.readSideChatDigest(
        store,
        source,
        imported ? [tailRunId, null] : [tailRunId],
      ).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      assert.deepEqual(
        digest.map(({ line }) => line),
        ids
          .slice(-lines)
          .map((_, i) => `- Command: ${String(recent - lines + i).padStart(width, "x")}`),
      );
      const path = `file:/side-chat-${name}-steps?vfs=memdb`;
      using copy = new NodeSqlite.DatabaseSync(path);
      yield* sql`VACUUM INTO ${path}`;
      const steps = () =>
        statements.reduce((total, [query, params]) => {
          const statement = copy.prepare(query);
          statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
          return total + statement.stat("vmStep");
        }, 0);
      const withHistory = steps();
      copy.exec(
        `DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id LIKE 'item:${name}:old:%'`,
      );
      assert.isAtMost(withHistory, steps() * 1.1);
    }).pipe(Effect.provide(layerTest)),
);

// Items of excluded runs between the cursor and the next visible row are rejected on the index.
// Only rows that qualify read the table, and then only for their payload.
it.effect("rejects side chat digest rows of excluded runs without reading the table", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("side-gap");
    const runId = RunId.make("run:side-gap:visible");
    const source = yield* addSideChatCommands(
      threadId,
      Array.from({ length: 4 }, (_, i) => ({
        id: `item:side-gap:${i}`,
        runId,
        ordinal: 100 + Math.floor(i / 2),
        input: `command-${i}`,
      })),
    );
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
      INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      )
      SELECT 'item:side-gap:rolled:' || i, ${threadId}, 'run:side-gap:rolled', NULL, NULL, NULL,
        NULL, 102 + i, 'command_execution', 'completed', updated_at, '{}'
      FROM n, orchestration_v2_projection_turn_items WHERE turn_item_id = 'item:side-gap:0'`;
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const digest = yield* ContextHandoffService.readSideChatDigest(store, source, [runId]).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    assert.deepEqual(
      digest.map(({ line }) => line),
      [0, 1, 2, 3].map((i) => `- Command: command-${i}`),
    );
    const [table] = yield* sql<{ readonly rootpage: number }>`
      SELECT rootpage FROM sqlite_schema WHERE name = 'orchestration_v2_projection_turn_items'`;
    const columns = yield* sql<{ readonly cid: number; readonly name: string }>`
      SELECT cid, name FROM pragma_table_info('orchestration_v2_projection_turn_items')`;
    for (const [query, params] of statements) {
      const program = yield* sql.unsafe<{
        readonly opcode: string;
        readonly p1: number;
        readonly p2: number;
      }>(`EXPLAIN ${query}`, params);
      const cursors = new Set(
        program
          .filter((op) => op.opcode === "OpenRead" && op.p2 === table!.rootpage)
          .map((op) => op.p1),
      );
      const tableReads = new Set(
        program
          .filter((op) => op.opcode === "Column" && cursors.has(op.p1))
          .map((op) => columns.find((column) => column.cid === op.p2)?.name),
      );
      assert.deepEqual([...tableReads], ["payload_json"]);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("routes full projection reads to readers and retains uncommitted writer state", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = yield* addRolledBackRecoveryCandidate("reader-routing");
    const parent = yield* store.getThreadProjection(parentId);
    const threadId = ThreadId.make("thread:reader-routing:fork");
    yield* store.apply({
      id: EventId.make("event:reader-routing:fork"),
      type: "thread.created",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: {
        ...parent.thread,
        id: threadId,
        forkedFrom: { type: "run", threadId: parentId, runId: parent.runs[0]!.id },
      },
    });
    // Historical forks use the timestamp fallback even when their source run is now rolled back.
    yield* sql`UPDATE orchestration_v2_projection_threads SET fork_run_ids_json = NULL WHERE thread_id = ${threadId}`;
    const messageId = MessageId.make("message:reader-routing");
    yield* store.apply({
      id: EventId.make("event:reader-routing:message"),
      type: "message.updated",
      threadId,
      occurredAt: parent.thread.createdAt,
      payload: {
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "user",
        text: "Committed message",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: parent.thread.createdAt,
        updatedAt: parent.thread.createdAt,
      },
    });
    const { queries, trace } = traceSqlRouting();
    yield* store.getAgentAwarenessSnapshot().pipe(trace);
    const projection = yield* store.getThreadProjection(threadId).pipe(trace);
    assert.equal(projection.thread.id, threadId);
    assert.deepEqual(
      projection.visibleTurnItems
        .filter((row) => row.visibility === "inherited")
        .map((row) => row.sourceItemId),
      parent.turnItems.map((item) => item.id),
    );
    assert.equal(
      (yield* store.getMessagesById(threadId, [messageId]).pipe(trace)).get(messageId)?.text,
      "Committed message",
    );
    assert.isAbove(queries.length, 1);
    assert.deepEqual([...new Set(queries.map((row) => row.connection))], ["reader"]);
    const commitRequested = yield* Deferred.make<void>();
    const writer = yield* Deferred.await(commitRequested).pipe(
      Effect.andThen(
        sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET payload_json = json_set(payload_json, '$.title', 'Committed title')
          WHERE thread_id = ${threadId}
        `;
            yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = json_set(payload_json, '$.title', 'Committed command')
          WHERE thread_id = ${parentId}
        `;
          }),
        ),
      ),
      Effect.forkChild,
    );
    let commitInjected = false;
    const duringCommit = yield* store.getThreadProjection(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        const [query] = statement.compile();
        if (!commitInjected && query.includes("FROM orchestration_v2_projection_turn_items")) {
          commitInjected = true;
          return Deferred.succeed(commitRequested, undefined).pipe(
            Effect.andThen(Fiber.join(writer).pipe(Effect.orDie)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      }),
    );
    assert.isTrue(commitInjected);
    assert.deepEqual(duringCommit, projection);
    const afterCommit = yield* store.getThreadProjection(threadId);
    assert.equal(afterCommit.thread.title, "Committed title");
    assert.equal(
      afterCommit.visibleTurnItems.find((row) => row.visibility === "inherited")?.item.title,
      "Committed command",
    );
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.title', 'Uncommitted title')
        WHERE thread_id = ${threadId}
      `;
        yield* sql`
          UPDATE orchestration_v2_projection_messages
          SET payload_json = json_set(payload_json, '$.text', 'Uncommitted message')
          WHERE message_id = ${messageId}
        `;
        assert.equal(
          (yield* store.getMessagesById(threadId, [messageId])).get(messageId)?.text,
          "Uncommitted message",
        );
        assert.equal(
          (yield* store.getAgentAwarenessSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )?.title,
          "Uncommitted title",
        );
        assert.equal(
          (yield* store.getThreadProjection(threadId)).thread.title,
          "Uncommitted title",
        );
      }),
    );
  }).pipe(
    Effect.provide(
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provideMerge(layerReaderDatabase),
      ),
    ),
  ),
);

it.effect("record reads restrict provider histories to delivery identities", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delivery-identities");
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (const suffix of ["selected", "history"]) {
      const id = ProviderThreadId.make(`provider-thread:${suffix}`);
      yield* store.apply({
        id: EventId.make(`event:delivery-identities:${suffix}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          id,
          appThreadId: threadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          status: "active",
          firstRunOrdinal: 1,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    for (const [suffix, attempt] of [
      ["selected", "current"],
      ["history", "old"],
      ["runless", null],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delivery-turn:${suffix}`),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(`turn:${suffix}`),
          providerThreadId: ProviderThreadId.make("provider-thread:selected"),
          nodeId: NodeId.make("node:delivery"),
          runAttemptId: attempt === null ? null : RunAttemptId.make(attempt),
          nativeTurnRef: null,
          ordinal: suffix === "selected" ? 1 : suffix === "history" ? 2 : 3,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
    }
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [RunAttemptId.make("current")],
      })).providerTurns.map((turn) => turn.id),
      ["turn:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerTurns"], {
        providerTurnAttemptIds: [],
      })).providerTurns,
      [],
    );
    const selected = yield* store.getThreadRecords(threadId, ["providerThreads"], {
      providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
    });
    assert.deepEqual(
      selected.providerThreads.map((row) => row.id),
      ["provider-thread:selected"],
    );
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [],
      })).providerThreads,
      [],
    );
    const ownerNodeId = NodeId.make("node:delivery-identities:owner");
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owner-node"),
      type: "node.updated",
      threadId,
      runId: RunId.make("run:delivery-identities:rolled-back"),
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: RunId.make("run:delivery-identities:rolled-back"),
        rootNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        parentNodeId: NodeId.make("node:delivery-identities:rolled-back"),
        kind: "subagent",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    yield* store.apply({
      id: EventId.make("event:delivery-identities:owned"),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:owned"),
        appThreadId: ThreadId.make("thread:delivery-identities:child"),
        driver,
        providerInstanceId,
        providerSessionId: null,
        ownerNodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "idle",
        firstRunOrdinal: 2,
        createdAt: now,
        updatedAt: now,
      },
    });
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads.map(
        (row) => row.id,
      ),
      ["provider-thread:history", "provider-thread:selected", "provider-thread:owned"],
    );
    // Unselected history must not be decoded, even if its payload is unreadable.
    yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}'
      WHERE provider_thread_id = 'provider-thread:history'`;
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadIds: [ProviderThreadId.make("provider-thread:selected")],
      })).providerThreads,
      1,
    );
    yield* sql`UPDATE orchestration_v2_projection_provider_threads
      SET payload_json = json_set(payload_json, '$.pendingBackgroundTasks',
        json('[{"kind":"command","taskId":"bg-1"}]'))
      WHERE provider_thread_id = 'provider-thread:owned'`;
    assert.deepEqual(
      (yield* store.getThreadRecords(threadId, ["providerThreads"], {
        providerThreadsWithPendingBackgroundTasksOnly: true,
      })).providerThreads.map((row) => row.id),
      ["provider-thread:owned"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("idle compaction filters keep the latest run, live work and the newest usage", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    // Its rolled-back run 1 still has a running item, which background work must ignore.
    const threadId = yield* addRolledBackRecoveryCandidate("idle-compaction");
    const now = yield* DateTime.now;
    const minutes = (count: number) => DateTime.add(now, { minutes: count });
    const selected = ProviderThreadId.make("provider-thread:idle-selected");
    const nodeId = NodeId.make("node:idle-compaction");
    for (const [ordinal, status] of [
      [2, "completed"],
      [3, "completed"],
      [4, "failed"],
      // A removed or steered queued message.
      [5, "cancelled"],
    ] as const) {
      const runId = RunId.make(`run:idle-compaction:${ordinal}`);
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:run-${ordinal}`),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: selected,
          userMessageId: MessageId.make(`message:idle-compaction:${ordinal}`),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status,
          requestedAt: now,
          startedAt: status === "cancelled" ? null : now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }
    for (const [id, providerThreadId, ordinal, usageAt] of [
      ["turn:idle-old", selected, 1, minutes(1)],
      ["turn:idle-newest", selected, 2, minutes(3)],
      ["turn:idle-later-ordinal", selected, 3, minutes(2)],
      ["turn:idle-no-usage", selected, 4, null],
      [
        "turn:idle-other-thread",
        ProviderThreadId.make("provider-thread:idle-other"),
        1,
        minutes(9),
      ],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: ProviderTurnId.make(id),
          providerThreadId,
          nodeId,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
          ...(usageAt === null
            ? {}
            : { tokenUsage: { usedTokens: 150_000, updatedAt: DateTime.formatIso(usageAt) } }),
        },
      });
    }
    for (const status of ["pending", "resolved"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:request-${status}`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:idle-compaction:${status}`),
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status,
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: status === "pending" ? null : now,
        },
      });
    }
    for (const status of ["pending", "consumed"] as const) {
      yield* store.apply({
        id: EventId.make(`event:idle-compaction:transfer-${status}`),
        type: "context-transfer.created",
        threadId,
        occurredAt: now,
        payload: {
          id: ContextTransferId.make(`transfer:idle-compaction:${status}`),
          type: "merge_back",
          sourceThreadId: ThreadId.make("thread:idle-compaction:side"),
          targetThreadId: threadId,
          sourcePoint: { threadId: ThreadId.make("thread:idle-compaction:side") },
          basePoint: null,
          sourceProviderInstanceId: providerInstanceId,
          targetProviderInstanceId: providerInstanceId,
          targetRunId: null,
          status,
          resolution: null,
          createdBy: "user",
          error: null,
          createdAt: now,
          updatedAt: now,
          consumedAt: status === "pending" ? null : now,
        },
      });
    }

    const usage = traceSqlStatements();
    const records = yield* store
      .getThreadRecords(
        threadId,
        ["runs", "providerTurns", "runtimeRequests", "contextTransfers"],
        {
          runStatuses: ["preparing", "starting", "running", "rolled_back"],
          includeLatestRun: true,
          providerTurnThreadIds: [selected],
          latestProviderTurnUsageOnly: true,
          runtimeRequestStatuses: ["pending"],
          contextTransferStatuses: ["pending"],
        },
      )
      .pipe(Effect.withTracer(usage.tracer));
    // The failed latest run stays, so a completed earlier run is not mistaken for the latest,
    // and a cancelled queued run never counts as the latest.
    assert.deepEqual(
      records.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back", "run:idle-compaction:4"],
    );
    const usageQuery = usage.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_provider_turns"),
    );
    assert.isDefined(usageQuery);
    const sql = yield* SqlClient.SqlClient;
    // The newest usage is the first entry of one index seek, not a sort of the thread's turns.
    assert.deepEqual(
      (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${usageQuery}`)).map(
        (row) => row.detail,
      ),
      [
        "SEARCH orchestration_v2_projection_provider_turns USING INDEX orchestration_v2_projection_provider_turns_usage_idx (provider_thread_id=?)",
      ],
    );
    const { statements, tracer } = traceSqlStatements();
    const statusOnly = yield* store
      .getThreadRecords(threadId, ["runs"], {
        runStatuses: ["preparing", "starting", "running", "rolled_back"],
      })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      statusOnly.runs.map((run) => run.id),
      ["run:idle-compaction:rolled-back"],
    );
    const runQuery = statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_runs"),
    );
    assert.isDefined(runQuery);
    // Read only the matching runs, not every run in ordinal order.
    const runPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${runQuery}`,
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.notInclude(runPlan, "orchestration_v2_projection_runs_thread_ordinal_idx");
    assert.match(runPlan, /SEARCH orchestration_v2_projection_runs USING INDEX \w*status\w*/);
    // The newest runs by ordinal, whatever their status, or the run that ended last, plus older runs
    // the statuses match.
    for (const [filter, expected] of [
      [{ latestRunLimit: 2 }, [4, 5]],
      [{ latestRunLimit: 2, runStatuses: ["rolled_back"] as const }, [1, 4, 5]],
      [{ includeLatestExecutedRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
      [{ includeLatestRun: true, runStatuses: ["rolled_back"] as const }, [1, 4]],
      [{ includeLatestRun: true, runStatuses: [] as const }, [4]],
    ] as const) {
      const traced = traceSqlStatements();
      const recent = yield* store
        .getThreadRecords(threadId, ["runs"], filter)
        .pipe(Effect.withTracer(traced.tracer));
      assert.deepEqual(
        recent.runs.map((run) => run.ordinal),
        [...expected],
      );
      const recentQuery = traced.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_runs"),
      );
      assert.isDefined(recentQuery);
      // Fetches the chosen runs by key instead of walking every run of the thread.
      assert.match(
        (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${recentQuery}`))
          .map((row) => row.detail)
          .join("\n"),
        /^SEARCH orchestration_v2_projection_runs USING INDEX \w+ \(run_id=\?\)/,
      );
    }
    // An id filter reads by primary key, not every row of the thread.
    const byId = traceSqlStatements();
    const found = yield* store
      .getThreadRecords(
        threadId,
        ["runs", "nodes", "subagents", "messages", "attempts", "providerTurns", "checkpoints"],
        {
          runIds: [RunId.make("run:idle-compaction:4")],
          nodeIds: [nodeId],
          subagentIds: [nodeId],
          messageIds: [MessageId.make("message:idle-compaction:4")],
          attemptIds: [RunAttemptId.make("attempt:idle-compaction")],
          providerTurnIds: [ProviderTurnId.make("turn:idle-old")],
          checkpointIds: [CheckpointId.make("checkpoint:idle-compaction")],
        },
      )
      .pipe(Effect.withTracer(byId.tracer));
    assert.deepEqual(
      found.runs.map((run) => run.id),
      ["run:idle-compaction:4"],
    );
    assert.deepEqual(
      found.providerTurns.map((turn) => turn.id),
      ["turn:idle-old"],
    );
    // A task's turn item and a child thread's tasks are found through their own indexes.
    yield* store
      .getThreadRecords(threadId, ["subagents", "turnItems"], {
        subagentChildThreadIds: [threadId],
        turnItemNodeIds: [nodeId],
      })
      .pipe(Effect.withTracer(byId.tracer));
    yield* store
      .getThreadRecords(threadId, ["subagents"], {
        subagentRunIds: [found.runs[0]!.id],
        subagentStatuses: ["idle", "pending", "running", "waiting"],
      })
      .pipe(Effect.withTracer(byId.tracer));
    yield* store
      .getThreadRecords(threadId, ["subagents"], { subagentRunIds: [found.runs[0]!.id] })
      .pipe(Effect.withTracer(byId.tracer));
    for (const [table, index] of [
      ...[
        "runs",
        "nodes",
        "subagents",
        "messages",
        "run_attempts",
        "provider_turns",
        "checkpoints",
      ].map((name) => [name, `sqlite_autoindex_orchestration_v2_projection_${name}_1`] as const),
      ["subagents", "orchestration_v2_projection_subagents_child_thread_idx"],
      ["subagents", "orchestration_v2_projection_subagents_settled_idx (thread_id=? AND status=?)"],
      ["subagents", "orchestration_v2_projection_subagents_settled_idx (thread_id=?)"],
      ["turn_items", "orchestration_v2_projection_turn_items_node_ordinal_idx"],
    ] as const) {
      const plans = yield* Effect.forEach(
        byId.statements.filter((statement) =>
          statement.includes(`FROM orchestration_v2_projection_${table}`),
        ),
        (query) => sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`),
      );
      assert.isTrue(
        plans.some((plan) => plan.some((row) => row.detail.includes(`USING INDEX ${index}`))),
        `${table} is not read through ${index}`,
      );
    }
    // The filters every command reads with seek the rows they keep, not every row of the thread.
    const command = traceSqlStatements();
    yield* store
      .getThreadRecords(threadId, ["nodes", "subagents", "turnItems", "contextTransfers"], {
        turnItemTypes: ["user_message", "error"],
        omitSettledLeafNodes: true,
        omitSettledSubagents: true,
        contextTransferStatuses: ["pending"],
      })
      .pipe(Effect.withTracer(command.tracer));
    for (const [table, seeks] of [
      ["turn_items", ["turn_items_thread_type_idx (thread_id=? AND type=?)"]],
      ["nodes", ["nodes_settled_leaf_idx (thread_id=? AND <expr>=?)"]],
      ["subagents", ["USING COVERING INDEX orchestration_v2_projection_subagents_settled_idx"]],
      [
        "context_transfers",
        [
          "source_thread_status_idx (source_thread_id=? AND status=?)",
          "target_thread_idx (target_thread_id=? AND status=?)",
        ],
      ],
    ] as const) {
      const query = command.statements.find((statement) =>
        statement.includes(`FROM orchestration_v2_projection_${table}`),
      );
      assert.isDefined(query);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
        .map((row) => row.detail)
        .join("\n");
      for (const seek of seeks) assert.include(plan, seek);
    }
    // Live items found by status alone: sorted by ordinal, SQLite would fetch every row of the thread.
    const live = traceSqlStatements();
    const liveItems = yield* store
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(Effect.withTracer(live.tracer));
    assert.deepEqual(
      liveItems.turnItems.map((item) => item.id),
      ["item:idle-compaction:rolled-back"],
    );
    const liveQuery = live.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_turn_items"),
    );
    assert.isDefined(liveQuery);
    assert.include(
      (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${liveQuery}`))
        .map((row) => row.detail)
        .join("\n"),
      "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_type_idx",
    );
    // Turn starts and checkpoints read one run's items; sorted, SQLite would walk the thread too.
    const rolledBackRun = RunId.make("run:idle-compaction:rolled-back");
    const rolledBackItem = TurnItemId.make("item:idle-compaction:rolled-back");
    const runlessItem = TurnItemId.make("item:idle-compaction:runless");
    yield* store.apply({
      id: EventId.make("event:idle-compaction:runless-item"),
      type: "turn-item.updated",
      threadId,
      driver,
      occurredAt: now,
      payload: {
        id: runlessItem,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: "run-less note",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "command_execution",
        input: "true",
      },
    });
    for (const [runFilter, expectedIds] of [
      [{ turnItemRunIds: [rolledBackRun] }, [rolledBackItem]],
      [{ turnItemRunIds: [null] }, [runlessItem]],
      [{ turnItemRunIds: [rolledBackRun, null] }, [rolledBackItem, runlessItem]],
      [{ turnItemRunId: rolledBackRun }, [rolledBackItem]],
    ] as const) {
      const byRun = traceSqlStatements();
      const runItems = yield* store
        .getThreadRecords(threadId, ["turnItems"], runFilter)
        .pipe(Effect.withTracer(byRun.tracer));
      assert.deepEqual(
        runItems.turnItems.map((item) => item.id),
        [...expectedIds],
      );
      const runQuery = byRun.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_turn_items"),
      );
      assert.isDefined(runQuery);
      assert.include(
        (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${runQuery}`))
          .map((row) => row.detail)
          .join("\n"),
        "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_run_idx (thread_id=? AND run_id=?)",
      );
    }
    assert.deepEqual(
      records.providerTurns.map((turn) => turn.id),
      ["turn:idle-newest"],
    );
    assert.deepEqual(
      records.runtimeRequests.map((request) => request.id),
      ["request:idle-compaction:pending"],
    );
    assert.deepEqual(
      records.contextTransfers.map((transfer) => transfer.id),
      ["transfer:idle-compaction:pending"],
    );
    const empty = yield* store.getThreadRecords(threadId, ["runs", "providerTurns"], {
      runStatuses: [],
      providerTurnThreadIds: [],
      latestProviderTurnUsageOnly: true,
    });
    assert.deepEqual([empty.runs, empty.providerTurns], [[], []]);
  }).pipe(Effect.provide(layerTest)),
);

// One thread holds every way a run can still matter to a command. A run is requested at
// its ordinal in minutes and ends 30 seconds later, unless the table says otherwise.
it.effect("command reads narrow records and prompts without compaction", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("compacted");
    const created = yield* DateTime.now;
    const at = (minutes: number) => DateTime.add(created, { minutes });
    const runId = (ordinal: number) => RunId.make(`run:compacted:${ordinal}`);
    const rootNodeId = (ordinal: number) => NodeId.make(`node:compacted:${ordinal}`);
    const attemptId = (ordinal: number) => RunAttemptId.make(`attempt:compacted:${ordinal}`);
    const providerThreadId = ProviderThreadId.make("provider-thread:compacted");
    const messageId = (ordinal: number) => MessageId.make(`message:compacted:${ordinal}`);
    const item = (
      ordinal: number,
      itemOrdinal: number,
      status: "completed" | "failed" | "running",
    ) => ({
      threadId,
      runId: runId(ordinal),
      nodeId: rootNodeId(ordinal),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: itemOrdinal,
      status,
      title: null,
      startedAt: at(ordinal),
      completedAt: status === "running" ? null : at(ordinal),
      updatedAt: at(ordinal),
    });
    const compaction = (ordinal: number, status: "completed" | "failed" | "running") =>
      store.apply({
        id: EventId.make(`event:compacted:compaction-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...item(ordinal, ordinal * 10 + 1, status),
          id: TurnItemId.make(`item:compacted:compaction-${ordinal}`),
          type: "compaction",
          driver,
        },
      });
    for (const [ordinal, status, endedAt, fresh] of [
      [2, "queued", null],
      // A fresh-context run starts its own conversation, so its prompt is read for the schedule check.
      [3, "completed", undefined, true],
      // A held queue ran this old run after the compactions.
      [4, "completed", at(11.5)],
      [5, "completed"],
      [6, "completed"],
      [7, "completed"],
      [8, "completed"],
      [9, "completed"],
      [10, "completed"],
      [11, "completed"],
      [12, "completed"],
      [13, "rolled_back"],
      [14, "completed"],
      [15, "running", null],
    ] as const) {
      const text = `Prompt ${ordinal}`;
      const authored = { createdBy: "user", creationSource: "web" } as const;
      const nodeId = rootNodeId(ordinal);
      const ended = endedAt === undefined ? at(ordinal + 0.5) : endedAt;
      yield* store.apply({
        id: EventId.make(`event:compacted:run-${ordinal}`),
        type: "run.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          id: runId(ordinal),
          threadId,
          ordinal,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: messageId(ordinal),
          rootNodeId: nodeId,
          activeAttemptId: attemptId(ordinal),
          status,
          requestedAt: at(ordinal),
          startedAt: status === "queued" ? null : at(ordinal),
          completedAt: ended,
          checkpointId: null,
          contextHandoffId: null,
          ...(fresh === true ? { freshContext: true } : {}),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:attempt-${ordinal}`),
        type: "run-attempt.created",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: attemptId(ordinal),
          runId: runId(ordinal),
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId: null,
          reason: "initial",
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:node-${ordinal}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: nodeId,
          threadId,
          runId: runId(ordinal),
          rootNodeId: nodeId,
          parentNodeId: null,
          kind: "root_turn",
          status: ended === null ? "running" : "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:turn-${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: ProviderTurnId.make(`turn:compacted:${ordinal}`),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId(ordinal),
          nativeTurnRef: null,
          ordinal,
          status: ended === null ? "running" : "completed",
          startedAt: at(ordinal),
          completedAt: ended,
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:message-${ordinal}`),
        type: "message.updated",
        threadId,
        runId: runId(ordinal),
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          id: messageId(ordinal),
          threadId,
          runId: runId(ordinal),
          nodeId,
          role: "user",
          text,
          attachments: [],
          streaming: false,
          createdAt: at(ordinal),
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:prompt-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...authored,
          ...item(ordinal, ordinal * 10, status === "queued" ? "running" : "completed"),
          ...(status === "queued" ? { status: "pending" as const } : {}),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: messageId(ordinal),
          inputIntent: status === "queued" ? "queued_turn" : "turn_start",
          text,
          attachments: [],
        },
      });
    }
    // Each collection as the ordinals of the runs it was read for. Run 1 is the helper's.
    const ordinals = (ids: ReadonlyArray<string | null>) =>
      [...new Set(ids.map((id) => Number(id?.split(":").at(-1)) || 1))].toSorted((a, b) => a - b);
    const read = (keepRunIds: ReadonlyArray<RunId> = [], keepMessageId?: MessageId) =>
      store
        .getThreadRecords(
          threadId,
          ["runs", "attempts", "nodes", "providerTurns", "messages", "turnItems"],
          {
            messageRoles: ["user"],
            omitSettledLeafNodes: true,
            recentCommandRuns: {
              keepRunIds,
              ...(keepMessageId === undefined ? {} : { keepMessageId }),
            },
          },
        )
        .pipe(
          Effect.map((records) => ({
            runs: records.runs.length,
            attempts: ordinals(records.attempts.map((attempt) => attempt.runId)),
            nodes: ordinals(records.nodes.map((node) => node.runId)),
            providerTurns: ordinals(records.providerTurns.map((turn) => turn.runAttemptId)),
            messages: ordinals(records.messages.map((message) => message.runId)),
            turnItems: ordinals(records.turnItems.map((row) => row.runId)),
          })),
        );
    const all = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    // Every run is read. Turn items are the failed errors of every run, and the prompts of the
    // recent runs, of the fresh-context run 3 and of the run a model switch is measured from.
    // Run 1, the helper's, holds only a command item.
    const expected = (
      recent: ReadonlyArray<number>,
      prompts: ReadonlyArray<number> = [...recent, 3],
    ) => ({
      runs: 15,
      attempts: recent,
      nodes: recent,
      providerTurns: recent,
      messages: recent,
      turnItems: [...new Set([5, ...prompts])].toSorted((a, b) => a - b),
    });

    // Run 5 is not recent, but its failure is still read.
    yield* store.apply({
      id: EventId.make("event:compacted:error-5"),
      type: "turn-item.updated",
      threadId,
      runId: runId(5),
      nodeId: rootNodeId(5),
      driver,
      occurredAt: at(5),
      payload: {
        ...item(5, 52, "failed"),
        id: TurnItemId.make("item:compacted:error-5"),
        type: "error",
        failure: {
          class: "usage_limit",
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      },
    });
    // With no compaction, only live, queued, latest, latest-executed and named runs are read for
    // attempts, nodes, provider turns, messages and prompts.
    const trace = traceSqlStatements();
    assert.deepEqual(yield* read().pipe(Effect.withTracer(trace.tracer)), expected([2, 15]));
    const recentPlan = yield* queryPlan(
      trace.statements.find((query) =>
        query.includes("orchestration_v2_projection_runs_recovery_idx"),
      ),
    );
    assert.include(recentPlan.join("\n"), "orchestration_v2_projection_runs_recovery_idx");
    assert.include(recentPlan.join("\n"), "orchestration_v2_projection_runs_thread_ordinal_idx");
    assert.include(recentPlan.join("\n"), "orchestration_v2_projection_runs_last_executed_idx");
    const providerTurnsPlan = yield* queryPlan(
      trace.statements.find(
        (query) =>
          query.includes("FROM orchestration_v2_projection_provider_turns") &&
          query.includes("run_attempt_id IN"),
      ),
    );
    assert.include(
      providerTurnsPlan.join("\n"),
      "orchestration_v2_projection_provider_turns_attempt_idx",
    );
    const promptPlan = yield* queryPlan(
      trace.statements.find(
        (query) =>
          query.includes("SELECT payload_json") &&
          query.includes("FROM orchestration_v2_projection_turn_items") &&
          query.includes("type = 'user_message'"),
      ),
    );
    assert.include(
      promptPlan.join("\n"),
      "USING INDEX orchestration_v2_projection_turn_items_fold_run_idx (run_id=?)",
    );

    // Compaction items do not widen the working set back to every run since compaction.
    yield* compaction(7, "completed");
    assert.deepEqual(yield* read(), expected([2, 15]));

    // A named run and the run that holds a re-sent message are read too.
    assert.deepEqual(yield* read([runId(3)], messageId(6)), expected([2, 3, 6, 15]));

    // Only an unfiltered read with runs narrows its prompts; any other read keeps its filter.
    const itemRuns = (fields: ReadonlyArray<"runs" | "turnItems">, filter: object) =>
      store
        .getThreadRecords(threadId, fields, {
          recentCommandRuns: { keepRunIds: [], keepMessageId: messageId(0) },
          ...filter,
        })
        .pipe(Effect.map((records) => ordinals(records.turnItems.map((row) => row.runId))));
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [runId(5)] }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunIds: [] }), []);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { turnItemRunId: runId(5) }), [5]);
    assert.deepEqual(yield* itemRuns(["runs", "turnItems"], { runIds: [runId(15)] }), [1, ...all]);
    assert.deepEqual(yield* itemRuns(["turnItems"], {}), [1, ...all]);

    // A command also skips the node and the provider thread of each settled task. Tasks belong
    // to a named and an older run; one ran in the provider thread the thread's own runs use.
    const addProviderThread = (id: ProviderThreadId, appThreadId: ThreadId) =>
      store.apply({
        id: EventId.make(`event:compacted:${id}`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: created,
        payload: {
          id,
          appThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          status: "idle",
          firstRunOrdinal: null,
          createdAt: created,
          updatedAt: created,
        },
      });
    yield* addProviderThread(providerThreadId, threadId);
    for (const [name, ordinal, delivery] of [
      ["old-delivered", 5, "delivered"],
      ["old-pending", 5, "pending"],
      ["old-own-thread", 5, "delivered"],
      ["recent-delivered", 3, "delivered"],
      ["recent-pending", 3, "pending"],
    ] as const) {
      const id = NodeId.make(`node:compacted:task:${name}`);
      const taskProviderThreadId =
        name === "old-own-thread"
          ? providerThreadId
          : ProviderThreadId.make(`provider-thread:compacted:task:${name}`);
      if (taskProviderThreadId !== providerThreadId) {
        yield* addProviderThread(
          taskProviderThreadId,
          ThreadId.make(`thread:compacted:child:${name}`),
        );
      }
      const task = {
        id,
        threadId,
        runId: runId(ordinal),
        parentNodeId: rootNodeId(ordinal),
        status: "completed",
        startedAt: at(ordinal),
        completedAt: at(ordinal),
      } as const;
      yield* store.apply({
        id: EventId.make(`event:compacted:task:${name}`),
        type: "subagent.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        providerInstanceId,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          origin: "app_owned",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: taskProviderThreadId,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Do the work",
          title: name,
          model: null,
          completionDelivery: { state: delivery, observedByRunId: null },
          result: null,
          updatedAt: at(ordinal),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:task-node:${name}`),
        type: "node.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: id,
        driver,
        occurredAt: at(ordinal),
        payload: {
          ...task,
          rootNodeId: rootNodeId(ordinal),
          kind: "subagent",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
        },
      });
    }
    const names = (ids: ReadonlyArray<string>) => ids.map((id) => id.split(":").at(-1)).toSorted();
    const readWithTasks = (filter: ProjectionStore.ProjectionRecordFilter) =>
      store
        .getThreadRecords(
          threadId,
          [
            "runs",
            "attempts",
            "nodes",
            "providerThreads",
            "providerTurns",
            "messages",
            "turnItems",
          ],
          { messageRoles: ["user"], omitSettledLeafNodes: true, ...filter },
        )
        .pipe(
          Effect.map((records) => ({
            runs: names(records.runs.map((run) => run.id)),
            turnItems: names(records.turnItems.map((row) => row.id)),
            attempts: names(records.attempts.map((attempt) => attempt.id)),
            rootNodes: names(
              records.nodes.flatMap((node) => (node.kind === "root_turn" ? [node.id] : [])),
            ),
            taskNodes: names(
              records.nodes.flatMap((node) => (node.kind === "subagent" ? [node.id] : [])),
            ),
            providerThreads: names(records.providerThreads.map((thread) => thread.id)),
            providerTurns: names(records.providerTurns.map((turn) => turn.id)),
            messages: names(records.messages.map((message) => message.id)),
          })),
        );
    const window = {
      recentCommandRuns: { keepRunIds: [runId(3)], keepMessageId: messageId(6) },
    };
    const windowed = yield* readWithTasks(window);
    const unsettled = yield* readWithTasks({ omitSettledSubagentRecords: true });
    const both = yield* readWithTasks({ ...window, omitSettledSubagentRecords: true });
    // Each filter alone keeps records the other one drops.
    assert.deepEqual(windowed.taskNodes, ["recent-delivered", "recent-pending"]);
    assert.lengthOf(windowed.providerThreads, 5);
    assert.deepEqual(unsettled.taskNodes, ["old-pending", "recent-pending"]);
    assert.deepEqual(unsettled.providerThreads, ["compacted", "old-pending", "recent-pending"]);
    assert.lengthOf(unsettled.rootNodes, all.length);
    assert.lengthOf(unsettled.runs, 15);
    // Together: every run and the provider thread the runs use stay, and the windowed records are
    // read for the recent and named runs, less each settled task's node.
    const recentRuns = ["15", "2", "3", "6"];
    assert.deepEqual(both, {
      ...unsettled,
      turnItems: windowed.turnItems,
      attempts: recentRuns,
      rootNodes: recentRuns,
      taskNodes: ["recent-pending"],
      providerTurns: recentRuns,
      messages: recentRuns,
    });
    const keptUnsettled = new Map(Object.entries(unsettled));
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(windowed).map(([key, kept]) => [
          key,
          kept.filter((name) => keptUnsettled.get(key)?.includes(name)),
        ]),
      ),
      both,
    );

    const traced = traceSqlStatements();
    const running = yield* store
      .getThreadRecords(threadId, ["providerTurns"], { runningProviderTurnsOnly: true })
      .pipe(Effect.withTracer(traced.tracer));
    assert.deepEqual(
      running.providerTurns.map((turn) => turn.ordinal),
      [2, 15],
    );
    const runningQuery = traced.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_provider_turns"),
    );
    assert.isDefined(runningQuery);
    const sql = yield* SqlClient.SqlClient;
    assert.match(
      (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${runningQuery}`))
        .map((row) => row.detail)
        .join("\n"),
      /^SEARCH orchestration_v2_projection_provider_turns USING INDEX orchestration_v2_projection_provider_turns_live_idx /,
    );

    // A prompt that clients do not show cannot anchor a model switch. With the recent ones, and
    // run 4's, folded into async answers, the switch is measured from run 10, so its prompt is
    // read, with run 9's from the same batch.
    const storedRuns = (yield* store.getThreadRecords(threadId, ["runs"])).runs;
    for (const ordinal of [4, 11, 12, 14, 15]) {
      yield* store.apply({
        id: EventId.make(`event:compacted:async-run-${ordinal}`),
        type: "run.updated",
        threadId,
        occurredAt: at(ordinal),
        payload: {
          ...storedRuns.find((run) => run.id === runId(ordinal))!,
          userMessageId: MessageId.make(`async-answer:${ordinal}`),
        },
      });
      yield* store.apply({
        id: EventId.make(`event:compacted:async-${ordinal}`),
        type: "turn-item.updated",
        threadId,
        runId: runId(ordinal),
        nodeId: rootNodeId(ordinal),
        driver,
        occurredAt: at(ordinal),
        payload: {
          createdBy: "user",
          creationSource: "web",
          ...item(ordinal, ordinal * 10, "completed"),
          id: TurnItemId.make(`item:compacted:prompt-${ordinal}`),
          type: "user_message",
          messageId: MessageId.make(`async-answer:${ordinal}`),
          inputIntent: "turn_start",
          text: `Answer ${ordinal}`,
          attachments: [],
        },
      });
    }
    assert.deepEqual(
      (yield* read()).turnItems,
      expected([2, 15], [2, 3, 4, 9, 10, 11, 12, 14, 15]).turnItems,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("record reads filter notification sources without dropping matching message bodies", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("notification-filter");
    const now = yield* DateTime.now;
    for (const [id, role, kind] of [
      ["ordinary", "user", null],
      ["monitor", "user", "monitor"],
      ["system", "user", "system"],
      ["assistant-monitor", "assistant", "monitor"],
      ["wake", "user", "wake"],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`notification-filter:${id}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: MessageId.make(id),
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role,
          text: `Complete body for ${id}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          ...(kind === null
            ? {}
            : kind === "wake"
              ? {
                  delegatedCompletion: {
                    parentRunId: RunId.make("run:wake-parent"),
                    generation: 1,
                    taskIds: [],
                  },
                }
              : {
                  notification: {
                    source: { kind },
                    outcome: "updated",
                    summary: "Background notification",
                  },
                }),
        },
      });
    }
    const matching = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      monitorNotificationsOnly: true,
    });
    assert.deepEqual(
      matching.messages.map((message) => [message.id, message.text]),
      [["monitor", "Complete body for monitor"]],
    );
    const delegatedTaskMessages = yield* store.getThreadRecords(threadId, ["messages"], {
      messageRoles: ["user"],
      delegatedTaskMessagesOnly: true,
    });
    assert.deepEqual(
      delegatedTaskMessages.messages.map((message) => message.id),
      ["monitor", "wake"],
    );
    const { statements, tracer } = traceSqlStatements();
    const userMessages = yield* store
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(Effect.withTracer(tracer));
    assert.lengthOf(userMessages.messages, 4);
    const ordinalLookup = statements.find((statement) => statement.includes("MIN(ordinal)"));
    // User-only reads must seek the message-ordinal index instead of scanning every turn item.
    yield* assertReadsThroughMessageOrdinalIndex(ordinalLookup, ["thread_id=?", "<expr>=?"]);
    // With every user item loaded, the items give the order and the lookup does not run.
    const withItems = traceSqlStatements();
    const ordered = yield* store
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_message"],
      })
      .pipe(Effect.withTracer(withItems.tracer));
    assert.deepEqual(ordered.messages, userMessages.messages);
    assert.isFalse(withItems.statements.some((statement) => statement.includes("MIN(ordinal)")));
    assert.lengthOf((yield* store.getThreadRecords(threadId, ["messages"])).messages, 5);
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: true,
      })).messages,
      2,
    );
    assert.lengthOf(
      (yield* store.getThreadRecords(threadId, ["messages"], {
        monitorNotificationsOnly: false,
      })).messages,
      5,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads a delegated child's recent, unfinished and task runs without its history", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("delegated-child-runs");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const at = (minutes: number) => DateTime.add(first.requestedAt, { minutes: minutes + 60 });
    const id = (ordinal: number) => RunId.make(`run:delegated-child-runs:${ordinal}`);
    const unstartedCancel = { status: "cancelled", startedAt: null } as const;
    for (const [ordinal, patch] of [
      [3, { status: "running", completedAt: null }],
      // Unstarted cancelled runs are outside the window's index: one ends after the floor.
      [4, { ...unstartedCancel, completedAt: at(20) }],
      [5, { ...unstartedCancel, completedAt: at(1) }],
      ...[2, 6, 7, 8, 9, 10, 11, 12].map((ordinal) => [ordinal, {}] as const),
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:delegated-child-runs:${ordinal}`),
        type: "run.created",
        threadId,
        runId: id(ordinal),
        occurredAt: first.requestedAt,
        payload: {
          ...first,
          id: id(ordinal),
          ordinal,
          status: "completed",
          startedAt: at(ordinal),
          completedAt: at(ordinal),
          delegatedTaskId: NodeId.make(`node:delegated-child-runs:task:${ordinal}`),
          ...patch,
        },
      });
    }
    const taskIds = [NodeId.make("node:delegated-child-runs:task:2")];
    const bounded = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 3 });
    assert.equal(bounded.runsFloor?.id, id(11));
    assert.deepEqual(
      bounded.runs.map((run) => run.id),
      [2, 3, 4, 11, 12].map(id),
    );
    const whole = yield* store.getDelegatedChildControls(threadId, { taskIds, windowSize: 100 });
    assert.isUndefined(whole.runsFloor);
    assert.deepEqual(
      whole.runs.map((run) => run.id),
      (yield* store.getThreadRecords(threadId, ["runs"])).runs.map((run) => run.id),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("shells flag a latest run triggered by a provider background wake", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("background-wake");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    let ordinal = 1;
    for (const [id, source, outcome, expected] of [
      ["background-task", { kind: "background_task" }, "updated", true],
      ["monitor", { kind: "monitor" }, "updated", true],
      ["command", { kind: "command" }, "updated", true],
      ["command-finished", { kind: "command" }, "completed", false],
      ["monitor-stopped", { kind: "monitor" }, "cancelled", false],
      ["subagent", { kind: "subagent" }, "updated", false],
      ["delegated", { kind: "delegated_task", taskIds: [] }, "updated", false],
      ["steered", { kind: "background_task" }, "updated", false],
    ] as const) {
      const messageId = MessageId.make(`message:background-wake:${id}`);
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:message`),
        type: "message.updated",
        threadId,
        occurredAt: at,
        payload: {
          id: messageId,
          threadId,
          runId: null,
          nodeId: null,
          createdBy: "agent",
          creationSource: "server",
          role: "user",
          text: id,
          attachments: [],
          streaming: false,
          createdAt: at,
          updatedAt: at,
          notification: { source, outcome, summary: "Background activity updated" },
          ...(id === "delegated"
            ? {
                delegatedCompletion: {
                  parentRunId: initial.runs[0]!.id,
                  generation: 1,
                  taskIds: [],
                },
              }
            : {}),
        },
      });
      ordinal += 1;
      yield* store.apply({
        id: EventId.make(`event:background-wake:${id}:run`),
        type: "run.created",
        threadId,
        occurredAt: at,
        payload: {
          ...initial.runs[0]!,
          id: RunId.make(`run:background-wake:${id}`),
          ordinal,
          userMessageId: messageId,
          status: "completed",
          completedAt: at,
        },
      });
      if (id === "steered") {
        yield* store.apply({
          id: EventId.make("event:background-wake:steered:follow-up"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: MessageId.make("message:background-wake:steered:follow-up"),
            threadId,
            runId: RunId.make("run:background-wake:steered"),
            nodeId: null,
            createdBy: "user",
            creationSource: "web",
            role: "user",
            text: "also fix X",
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const shells = [
        yield* store.getThreadShell(threadId),
        ProjectionStore.threadShellFromProjection(yield* store.getThreadProjection(threadId)),
      ];
      assert.deepEqual(
        shells.map((shell) => shell?.latestRunBackgroundWake),
        [expected, expected],
        id,
      );
      yield* assertShellIndexCoversShells();
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL queue readiness skips held runs without bypassing active work", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("held-queue");
    const { runs } = yield* store.getThreadProjection(threadId);
    const run = runs[0]!;
    const now = yield* DateTime.now;
    const held = { ...run, status: "queued" as const, queueHeld: true };
    yield* store.apply({
      id: EventId.make("held-queue:held"),
      type: "run.updated",
      threadId,
      occurredAt: now,
      payload: held,
    });
    assert.isFalse(yield* store.canStartQueuedRun(threadId));

    const wake = { ...run, id: RunId.make("held-queue:wake"), ordinal: 2 };
    for (const status of ["running", "queued", "completed"] as const) {
      yield* store.apply({
        id: EventId.make(`held-queue:wake:${status}`),
        type: "run.updated",
        threadId,
        occurredAt: now,
        payload: { ...wake, status },
      });
      assert.equal(yield* store.canStartQueuedRun(threadId), status === "queued");
    }
    assert.deepEqual((yield* store.getThreadProjection(threadId)).runs[0], held);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells flag only an active turn blocked solely on T3 thread waits", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("thread-wait");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const previousCommand = initial.turnItems.find((item) => item.type === "command_execution")!;
    const itemBase = {
      ...previousCommand,
      providerThreadId: previousCommand.providerThreadId ?? null,
      providerTurnId: previousCommand.providerTurnId ?? null,
      nativeItemRef: previousCommand.nativeItemRef ?? null,
      parentItemId: previousCommand.parentItemId ?? null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:previous-completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const run = {
      ...initial.runs[0]!,
      id: RunId.make("run:thread-wait:active"),
      ordinal: 2,
      status: "running" as const,
      completedAt: null,
    };
    yield* store.apply({
      id: EventId.make("event:thread-wait:active"),
      type: "run.created",
      threadId,
      occurredAt: at,
      payload: run,
    });
    let sequence = 0;
    const updateItem = (payload: OrchestrationV2TurnItem) =>
      store.apply({
        id: EventId.make(`event:thread-wait:item:${sequence++}`),
        type: "turn-item.updated",
        threadId,
        runId: payload.runId ?? undefined,
        driver,
        occurredAt: at,
        payload,
      });
    const assertBlocked = Effect.fnUntraced(function* (expected: boolean) {
      const listed = (yield* store.getShellSnapshot()).threads.find((row) => row.id === threadId);
      for (const shell of [yield* store.getThreadShell(threadId), listed]) {
        assert.equal(shell?.activeRunId, run.id);
        assert.equal(shell?.status, "running");
        assert.equal(shell?.blockedOnThreadWait ?? false, expected);
      }
      yield* assertShellIndexCoversShells();
    });
    const wait = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:active"),
      runId: run.id,
      type: "dynamic_tool" as const,
      toolName: "mcp__t3_code__t3_thread_wait",
      input: { threadId: "child-thread" },
      status: "running" as const,
    };

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:stale"),
      runId: initial.runs[0]!.id,
    });
    yield* assertBlocked(false);
    const foreign = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:foreign"),
      toolName: "weather.t3_thread_wait",
    };
    yield* updateItem(foreign);
    yield* assertBlocked(false);
    yield* updateItem({ ...foreign, status: "completed", completedAt: at });
    yield* updateItem({ ...wait, status: "pending", startedAt: null });
    yield* assertBlocked(false);
    yield* updateItem(wait);
    yield* assertBlocked(true);

    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:plan"),
      type: "todo_list",
      planId: PlanId.make("plan:thread-wait"),
      steps: [{ id: "review", text: "Review the child result", status: "running" }],
    });
    yield* assertBlocked(true);
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:proposed-plan"),
      type: "proposed_plan",
      planId: PlanId.make("plan:thread-wait:proposed"),
      markdown: "Review the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-message"),
      nativeItemRef: { driver, nativeId: "named-message", strength: "weak" },
      type: "assistant_message",
      messageId: MessageId.make("message:thread-wait:named"),
      text: "Waiting for the child result",
      streaming: true,
    });
    yield* updateItem({
      ...wait,
      id: TurnItemId.make("item:thread-wait:named-thought"),
      nativeItemRef: { driver, nativeId: "named-thought", strength: "weak" },
      type: "reasoning",
      text: "I need the child result",
      streaming: true,
    });
    yield* assertBlocked(true);

    const command = {
      ...itemBase,
      id: TurnItemId.make("item:thread-wait:concurrent"),
      runId: run.id,
    };
    yield* updateItem(command);
    yield* assertBlocked(false);
    yield* updateItem({ ...wait, status: "waiting" });
    yield* assertBlocked(false);
    yield* updateItem({ ...command, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const fileChange = {
      ...command,
      id: TurnItemId.make("item:thread-wait:concurrent-edit"),
      type: "file_change" as const,
      fileName: "example.ts",
    };
    yield* updateItem(fileChange);
    yield* assertBlocked(false);
    yield* updateItem({ ...fileChange, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    const compaction = {
      ...command,
      id: TurnItemId.make("item:thread-wait:compaction"),
      type: "compaction" as const,
      driver,
    };
    yield* updateItem(compaction);
    yield* assertBlocked(false);
    yield* updateItem({ ...compaction, status: "completed", completedAt: at });
    yield* assertBlocked(true);
    yield* updateItem({ ...wait, status: "completed", completedAt: at });
    yield* assertBlocked(false);

    const delegation = {
      ...wait,
      id: TurnItemId.make("item:thread-wait:delegation"),
      toolName: "t3-code-thread_opencode2-adapter_delegate_task",
      input: { task: "Review", mode: "async" },
    };
    yield* updateItem(delegation);
    yield* assertBlocked(false);
    yield* updateItem({ ...delegation, status: "completed", completedAt: at });
    const blockingDelegation = {
      ...delegation,
      id: TurnItemId.make("item:thread-wait:blocking-delegation"),
      input: { task: "Review", mode: "wait" },
    };
    yield* updateItem({
      ...command,
      id: TurnItemId.make("item:thread-wait:child"),
      type: "subagent",
      subagentId: NodeId.make("node:thread-wait:child"),
      origin: "app_owned",
      driver,
      providerInstanceId,
      childThreadId: ThreadId.make("child-thread"),
      prompt: "Review",
      result: null,
    });
    yield* updateItem(blockingDelegation);
    yield* assertBlocked(true);
    yield* updateItem({ ...blockingDelegation, status: "completed", completedAt: at });
    yield* assertBlocked(false);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells use the latest subagent owner for duplicate provider-thread ids", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* addRolledBackRecoveryCandidate("duplicate-provider-thread-owner");
    const initial = yield* store.getThreadProjection(threadId);
    const at = initial.updatedAt;
    const otherThreadId = yield* addRolledBackRecoveryCandidate(
      "duplicate-provider-thread-owner:other",
    );
    const other = yield* store.getThreadProjection(otherThreadId);
    const otherRun = other.runs[0]!;
    const otherInstanceId = ProviderInstanceId.make("codex-other");
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-completed"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "completed", completedAt: at },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-switched"),
      type: "thread.provider-switched",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...other.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:duplicate-owner");
    const nativeTaskId = "native-task:duplicate-provider-thread-owner";
    for (const [appThreadId, owner] of [
      [otherThreadId, otherInstanceId],
      [threadId, providerInstanceId],
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:duplicate-provider-thread-owner:${owner}`),
        type: "provider-thread.updated",
        threadId: appThreadId,
        occurredAt: at,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId: owner,
          providerSessionId: null,
          appThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
          pendingBackgroundTasks:
            owner === otherInstanceId
              ? [{ taskId: nativeTaskId, kind: "subagent", description: "Review" }]
              : [],
        },
      });
    }
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:completed"),
      type: "run.updated",
      threadId,
      occurredAt: at,
      payload: { ...initial.runs[0]!, status: "completed", completedAt: at },
    });
    const item = {
      ...initial.turnItems[0]!,
      id: TurnItemId.make("item:duplicate-provider-thread-owner"),
      providerThreadId,
      nativeItemRef: { driver, nativeId: nativeTaskId, strength: "strong" as const },
      type: "subagent" as const,
      status: "running" as const,
      subagentId: NodeId.make("node:duplicate-provider-thread-owner"),
      origin: "provider_native" as const,
      driver,
      providerInstanceId,
      childThreadId: null,
      title: "Review",
      prompt: "Review",
      result: null,
    };
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: item,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-item"),
      type: "turn-item.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: {
        ...item,
        id: TurnItemId.make("item:duplicate-provider-thread-owner:other"),
        threadId: otherThreadId,
        runId: otherRun.id,
        nodeId: otherRun.rootNodeId,
        subagentId: NodeId.make("node:duplicate-provider-thread-owner:other"),
      },
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:switched"),
      type: "thread.provider-switched",
      threadId,
      occurredAt: at,
      payload: {
        ...initial.thread,
        providerInstanceId: otherInstanceId,
        modelSelection: { ...modelSelection, instanceId: otherInstanceId },
      },
    });
    assert.deepEqual((yield* store.getThreadProjection(otherThreadId)).providerThreads, []);
    const assertOwners = Effect.fnUntraced(function* (
      targetThreadId: ThreadId,
      expected: ReadonlyArray<unknown>,
    ) {
      const listed = (yield* store.getShellSnapshot()).threads.find(
        (thread) => thread.id === targetThreadId,
      );
      yield* assertShellIndexCoversShells();
      for (const shell of [yield* store.getThreadShell(targetThreadId), listed]) {
        assert.equal(shell?.providerInstanceId, otherInstanceId);
        assert.equal(shell?.activeRunId, null);
        assert.deepEqual(
          shell?.pendingBackgroundTasks?.filter((task) => task.kind === "subagent"),
          expected,
        );
      }
    });
    const owned = (runId: RunId) => [
      {
        taskId: nativeTaskId,
        description: item.title,
        kind: "subagent",
        providerInstanceId,
        runId,
      },
    ];
    yield* assertOwners(threadId, owned(initial.runs[0]!.id));
    yield* assertOwners(otherThreadId, owned(otherRun.id));
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:stopped"),
      type: "turn-item.updated",
      threadId,
      occurredAt: at,
      payload: { ...item, status: "cancelled", completedAt: at },
    });
    yield* assertOwners(threadId, []);
    const ownerSnapshot = (yield* store.getThreadProjection(threadId)).providerThreads[0]!;
    // Rollback writes its provider snapshot before the rolled-back run events.
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:rollback-provider-thread"),
      type: "provider-thread.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: ownerSnapshot,
    });
    yield* store.apply({
      id: EventId.make("event:duplicate-provider-thread-owner:other-rolled-back"),
      type: "run.updated",
      threadId: otherThreadId,
      occurredAt: at,
      payload: { ...otherRun, status: "rolled_back", completedAt: at },
    });
    const rolledBack = yield* store.getThreadProjection(otherThreadId);
    assert.deepEqual(rolledBack.providerThreads, []);
    assert.equal(
      (yield* store.getThreadProjection(threadId)).thread.activeProviderThreadId,
      providerThreadId,
    );
    assert.deepEqual(
      ProjectionStore.threadShellFromProjection(rolledBack).pendingBackgroundTasks,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

const addOrphanedRecoveryCandidate = Effect.fn("addOrphanedRecoveryCandidate")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${suffix}:orphaned`);
  const runId = RunId.make(`run:${suffix}:missing`);
  const rootNodeId = NodeId.make(`node:${suffix}:orphaned`);

  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:thread-created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Orphaned recovery candidate",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:item-running`),
    type: "turn-item.updated",
    threadId,
    runId,
    nodeId: rootNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`item:${suffix}:orphaned`),
      threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: "orphaned command",
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "sleep 60",
    },
  });

  return threadId;
});

const restartCancelledWorkSurvivesStaleRunUpdate = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work-stale-update");
  const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const now = yield* DateTime.now;
  const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:recorded"),
    type: "run.background-work-cancelled",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { runId: run.id, restartCancelledBackgroundWork: work },
  });
  yield* store.apply({
    id: EventId.make("event:restart-cancelled-work-stale-update:completed"),
    type: "run.updated",
    threadId,
    runId: run.id,
    providerInstanceId,
    occurredAt: now,
    payload: { ...run, status: "completed", completedAt: now },
  });
  const updated = (yield* store.getThreadProjection(threadId)).runs[0];
  assert.equal(updated?.status, "completed");
  assert.deepEqual(updated?.restartCancelledBackgroundWork, work);
});

const guestShareLookupUsesAnIndex = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const create = (id: string, shareId: string | null) => {
    const threadId = ThreadId.make(id);
    return store.apply({
      id: EventId.make(`event:${id}:created`),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:guest-share-lookup"),
        title: `Title for ${id}`,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
        guestShare:
          shareId === null
            ? null
            : {
                id: GuestShareId.make(shareId),
                host: "guest.example.test",
                createdAt: DateTime.formatIso(now),
                expiresAt: DateTime.formatIso(now),
                guestName: null,
                messages: [],
              },
      },
    });
  };
  yield* create("thread:unshared", null);
  yield* create("thread:shared", "share-1");

  const traced = traceSqlStatements();
  assert.strictEqual(
    yield* store
      .findGuestShareThreadId(GuestShareId.make("share-1"))
      .pipe(Effect.withTracer(traced.tracer)),
    ThreadId.make("thread:shared"),
  );
  const queries = traced.statements.filter((statement) =>
    statement.includes("FROM orchestration_v2_projection_threads"),
  );
  assert.lengthOf(queries, 1);
  const query = queries[0]!.replace("?", "'share-1'");
  const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
    .map((row) => row.detail)
    .join("\n");
  assert.notInclude(plan, "SCAN orchestration_v2_projection_threads");
  assert.include(plan, "USING INDEX");
});

const threadWorktreePathsIncludeArchivedOnRequest = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const now = yield* DateTime.now;
  const create = (id: string, input: { worktreePath: string | null; archived?: boolean }) => {
    const threadId = ThreadId.make(id);
    const thread = {
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: threadId,
      projectId: ProjectId.make("project:worktree-paths"),
      title: `Title for ${id}`,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: input.worktreePath === null ? null : id,
      worktreePath: input.worktreePath,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: input.archived === true ? now : null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    return store
      .apply({
        id: EventId.make(`event:${id}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      })
      .pipe(Effect.as(thread));
  };
  yield* create("thread:active", { worktreePath: "/worktrees/active" });
  yield* create("thread:archived", { worktreePath: "/worktrees/archived", archived: true });
  yield* create("thread:local", { worktreePath: null });
  const deleted = yield* create("thread:deleted", { worktreePath: "/worktrees/deleted" });
  yield* store.apply({
    id: EventId.make("event:thread:deleted:deleted"),
    type: "thread.deleted",
    threadId: deleted.id,
    occurredAt: now,
    payload: { ...deleted, deletedAt: now },
  });

  const traced = traceSqlStatements();
  assert.deepEqual(yield* store.getThreadWorktreePaths().pipe(Effect.withTracer(traced.tracer)), [
    { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
  ]);
  assert.deepEqual(
    yield* store
      .getThreadWorktreePaths({ includeArchived: true })
      .pipe(Effect.withTracer(traced.tracer)),
    [
      { threadId: ThreadId.make("thread:active"), worktreePath: "/worktrees/active" },
      { threadId: ThreadId.make("thread:archived"), worktreePath: "/worktrees/archived" },
    ],
  );
  const queries = traced.statements.filter((statement) =>
    statement.includes("FROM orchestration_v2_projection_threads"),
  );
  assert.lengthOf(queries, 2);
  for (const query of queries) {
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map((row) => row.detail)
      .join("\n");
    assert.include(plan, "orchestration_v2_projection_threads_worktree_lookup_idx");
    const bytecode = yield* sql.unsafe<{ readonly p4: string | null }>(`EXPLAIN ${query}`);
    assert.isFalse(
      bytecode.some((op) => typeof op.p4 === "string" && op.p4.includes("$.worktreePath")),
    );
  }
  assert.deepEqual(
    yield* store.getThreadLinkMetadata([
      deleted.id,
      ThreadId.make("thread:active"),
      ThreadId.make("thread:archived"),
      ThreadId.make("unknown"),
    ]),
    {
      [ThreadId.make("thread:active")]: {
        title: "Title for thread:active",
        projectId: ProjectId.make("project:worktree-paths"),
      },
      [ThreadId.make("thread:archived")]: {
        title: "Title for thread:archived",
        projectId: ProjectId.make("project:worktree-paths"),
      },
    },
  );
  assert.deepEqual(
    yield* store.getThreadTitles([
      deleted.id,
      ThreadId.make("thread:active"),
      ThreadId.make("thread:archived"),
    ]),
    {
      [ThreadId.make("thread:active")]: "Title for thread:active",
      [ThreadId.make("thread:archived")]: "Title for thread:archived",
    },
  );
});

const commandReadsSkipSettledLeafNodes = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const sharedSessionId = ProviderSessionId.make("session:settled-subagents:shared");
  const now = yield* DateTime.now;
  const threadId = yield* addRolledBackRecoveryCandidate("settled-leaf-nodes");
  const settledRun = (yield* store.getThreadProjection(threadId)).runs[0]!;
  const activeRun = {
    ...settledRun,
    id: RunId.make("run:settled-leaf-nodes:active"),
    ordinal: 2,
    userMessageId: MessageId.make("message:settled-leaf-nodes:active"),
    rootNodeId: NodeId.make("node:settled-leaf-nodes:active-root"),
    status: "running" as const,
    completedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:settled-leaf-nodes:active-run"),
    type: "run.created",
    threadId,
    runId: activeRun.id,
    nodeId: activeRun.rootNodeId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: activeRun,
  });
  const nodes = [
    ["settled-root", settledRun, "root_turn", "completed"],
    ["settled-tool", settledRun, "tool_call", "completed"],
    ["settled-message", settledRun, "assistant_message", "failed"],
    ["settled-reasoning", settledRun, "reasoning", "cancelled"],
    ["settled-subagent", settledRun, "subagent", "completed"],
    ["settled-run-live-tool", settledRun, "tool_call", "running"],
    ["settled-run-todo", settledRun, "todo_list", "running"],
    ["active-run-done-tool", activeRun, "tool_call", "completed"],
    ["active-run-todo", activeRun, "todo_list", "running"],
  ] as const;
  for (const [name, run, kind, status] of nodes) {
    const id = NodeId.make(`node:settled-leaf-nodes:${name}`);
    yield* store.apply({
      id: EventId.make(`event:settled-leaf-nodes:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: kind === "root_turn" ? id : run.rootNodeId!,
        parentNodeId: kind === "root_turn" ? null : run.rootNodeId,
        kind,
        status,
        countsForRun: kind === "root_turn",
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    if (kind === "todo_list") {
      yield* store.apply({
        id: EventId.make(`event:settled-leaf-nodes:${name}:plan`),
        type: "plan.updated",
        threadId,
        runId: run.id,
        nodeId: id,
        driver,
        occurredAt: now,
        payload: {
          id: PlanId.make(`plan:settled-leaf-nodes:${name}`),
          threadId,
          runId: run.id,
          nodeId: id,
          status: "active",
          kind: "todo_list",
          steps: [],
        },
      });
    }
  }
  // No row or node of this run is in the window.
  const settledCheckpointId = CheckpointId.make("checkpoint:settled-leaf-nodes:earlier-run");
  yield* store.apply({
    id: EventId.make("event:settled-leaf-nodes:earlier-run-checkpoint"),
    type: "checkpoint.captured",
    threadId,
    occurredAt: now,
    payload: {
      id: settledCheckpointId,
      threadId,
      scopeId: CheckpointScopeId.make("scope:settled-leaf-nodes:root"),
      runId: RunId.make("run:settled-leaf-nodes:earlier"),
      nodeId: NodeId.make("node:settled-leaf-nodes:earlier-root"),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/t3/settled-leaf-nodes/1"),
      status: "ready",
      files: [],
      capturedAt: now,
    },
  });
  const nodeNames = (records: { readonly nodes: ReadonlyArray<{ readonly id: string }> }) =>
    records.nodes
      .map((node) => node.id.replace("node:settled-leaf-nodes:", ""))
      .filter((name) => nodes.some(([candidate]) => candidate === name))
      .toSorted();

  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"], { omitSettledLeafNodes: true })),
    [
      "active-run-done-tool",
      "active-run-todo",
      "settled-root",
      "settled-run-live-tool",
      "settled-run-todo",
      "settled-subagent",
    ],
  );
  assert.deepEqual(
    nodeNames(yield* store.getThreadRecords(threadId, ["nodes"])),
    nodes.map(([name]) => name).toSorted(),
  );
  // A todo list stays running after its run ends. Counted as live work, every old run of a
  // long thread would ride along with each window, with its nodes and subagents.
  const liveWindow = (yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 1 })).projection;
  assert.deepEqual(nodeNames(liveWindow), ["active-run-todo", "settled-run-live-tool"]);
  assert.deepEqual(
    liveWindow.plans.map((plan) => plan.id),
    [PlanId.make("plan:settled-leaf-nodes:active-run-todo")],
  );
  // Clients show the diff of the last finished turn from this record.
  assert.deepEqual(
    liveWindow.checkpoints.map((checkpoint) => checkpoint.id),
    [settledCheckpointId],
  );

  const subagents = [
    ["delivered", settledRun, "completed", "delivered"],
    ["acknowledged", settledRun, "failed", "acknowledged"],
    ["disposed", settledRun, "cancelled", "disposed"],
    ["pending-delivery", settledRun, "completed", "pending"],
    ["claimed", settledRun, "completed", "claimed"],
    ["no-delivery", settledRun, "interrupted", null],
    ["running", settledRun, "running", null],
    ["active-run-delivered", activeRun, "completed", "delivered"],
  ] as const;
  // A follow-up reuses its task's child thread.
  const childThreadIds: Partial<Record<(typeof subagents)[number][0], ThreadId>> = {
    delivered: ThreadId.make("thread:settled-subagents:child-a"),
    running: ThreadId.make("thread:settled-subagents:child-a"),
    "no-delivery": ThreadId.make("thread:settled-subagents:child-b"),
  };
  for (const [index, [name, run, status, delivery]] of subagents.entries()) {
    const id = NodeId.make(`node:settled-subagents:${name}`);
    const childThreadId = childThreadIds[name] ?? null;
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:item:${name}`),
      type: "turn-item.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`item:settled-subagents:${name}`),
        type: "subagent",
        threadId,
        runId: run.id,
        nodeId: id,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 100 + index,
        status: status === "running" ? "running" : "completed",
        title: name,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
        subagentId: id,
        origin: "app_owned",
        driver,
        providerInstanceId,
        childThreadId,
        prompt: "Do the work",
        result: null,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:${name}`),
      type: "subagent.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        parentNodeId: run.rootNodeId!,
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        childThreadId,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: name,
        model: null,
        ...(delivery === null
          ? {}
          : { completionDelivery: { state: delivery, observedByRunId: null } }),
        status,
        result: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
        updatedAt: now,
      },
    });
    // Each task has a node in this thread and a provider thread in its child thread.
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:node:${name}`),
      type: "node.updated",
      threadId,
      runId: run.id,
      nodeId: id,
      driver,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: run.rootNodeId,
        kind: "subagent",
        status,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "running" ? null : now,
      },
    });
    yield* store.apply({
      id: EventId.make(`event:settled-subagents:provider-thread:${name}`),
      type: "provider-thread.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make(`provider-thread:settled-subagents:${name}`),
        appThreadId: ThreadId.make(`thread:settled-subagents:child:${name}`),
        driver,
        providerInstanceId,
        // One settled task ran in a provider session this thread also uses.
        providerSessionId: name === "acknowledged" ? sharedSessionId : null,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        status: "idle",
        firstRunOrdinal: null,
        createdAt: now,
        updatedAt: now,
      },
    });
  }
  yield* sql`INSERT INTO orchestration_v2_projection_provider_session_bindings
    (provider_session_id, thread_id) VALUES (${sharedSessionId}, ${threadId})`;
  // A command drops the node and the provider thread of each task it drops. The provider thread
  // in the shared session stays: detaching that session probes it for background work.
  const kept = ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"];
  const commandTrace = traceSqlStatements();
  const commandRecords = yield* store
    .getThreadRecords(threadId, ["nodes", "providerThreads"], {
      omitSettledLeafNodes: true,
      omitSettledSubagentRecords: true,
    })
    .pipe(Effect.withTracer(commandTrace.tracer));
  assert.deepEqual(
    commandRecords.nodes
      .flatMap((node) => (node.kind === "subagent" ? [node.id.split(":").at(-1)] : []))
      .toSorted(),
    // A subagent node that no task record names stays.
    [...kept, "settled-subagent"],
  );
  assert.deepEqual(
    commandRecords.providerThreads.map((thread) => thread.id.split(":").at(-1)).toSorted(),
    ["acknowledged", ...kept],
  );
  assert.lengthOf(
    (yield* store.getThreadRecords(threadId, ["providerThreads"])).providerThreads,
    subagents.length,
  );
  // A dispatch narrows to recent runs and still drops their settled tasks' nodes.
  const dispatchTrace = traceSqlStatements();
  const dispatchRecords = yield* store
    .getThreadRecords(threadId, ["nodes", "subagents", "providerThreads"], {
      omitSettledLeafNodes: true,
      omitSettledSubagents: true,
      omitSettledSubagentRecords: true,
      recentCommandRuns: { keepRunIds: [settledRun.id] },
    })
    .pipe(Effect.withTracer(dispatchTrace.tracer));
  assert.deepEqual(
    dispatchRecords.nodes
      .flatMap((node) => (node.kind === "subagent" ? [node.id.split(":").at(-1)] : []))
      .toSorted(),
    [...kept, "settled-subagent"],
  );
  // No read of a dispatch walks every task of the thread.
  for (const table of ["nodes", "subagents", "provider_threads"]) {
    const query = dispatchTrace.statements.find((statement) =>
      statement.includes(`FROM orchestration_v2_projection_${table}`),
    );
    assert.isDefined(query);
    const walks = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
    )).filter((row) =>
      /subagents_\w+ \(thread_id=\?\)|SCAN \w*(subagent|task|settled)/.test(row.detail),
    );
    assert.deepEqual(walks, [], table);
  }
  // Both reads stay inside their indexes: no scan of the thread's nodes or provider threads.
  // A dispatcher's statistics: the mostly NULL owner and session indexes match every row.
  yield* sql`ANALYZE orchestration_v2_projection_provider_threads`;
  yield* sql`DELETE FROM sqlite_stat1 WHERE tbl = 'orchestration_v2_projection_provider_threads'`;
  for (const [index, stat] of [
    ["sqlite_autoindex_orchestration_v2_projection_provider_threads_1", "5531 1"],
    ["orchestration_v2_projection_provider_threads_thread_idx", "5531 1"],
    ["orchestration_v2_projection_provider_threads_owner_idx", "5531 5531"],
    ["orchestration_v2_projection_provider_threads_session_idx", "5531 2766"],
  ] as const) {
    yield* sql`INSERT INTO sqlite_stat1 VALUES ('orchestration_v2_projection_provider_threads', ${index}, ${stat})`;
  }
  yield* sql`ANALYZE sqlite_schema`;
  const unsettledTaskSeeks = [
    "subagents_settled_idx (thread_id=? AND status=?)",
    "subagents_settled_idx (thread_id=? AND status=? AND completion_delivery_state=?)",
    "subagents_settled_idx (thread_id=? AND status=? AND completion_delivery_state=? AND run_id=?)",
  ];
  for (const [table, seeks] of [
    [
      "nodes",
      [
        "SEARCH node USING INTEGER PRIMARY KEY",
        "SEARCH settled USING COVERING INDEX",
        "SEARCH settled_node USING COVERING INDEX",
        ...unsettledTaskSeeks,
      ],
    ],
    [
      "provider_threads",
      [
        "SEARCH orchestration_v2_projection_provider_threads USING INTEGER PRIMARY KEY",
        "provider_threads_session_idx (provider_session_id=?)",
        ...unsettledTaskSeeks,
      ],
    ],
  ] as const) {
    const query = commandTrace.statements.find((statement) =>
      statement.includes(`FROM orchestration_v2_projection_${table}`),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map((row) => row.detail)
      .join("\n");
    for (const seek of seeks) assert.include(plan, seek);
    assert.notInclude(plan, `SCAN orchestration_v2_projection_${table}`);
    assert.notInclude(plan, "subagents_settled_idx (thread_id=?)");
  }
  const subagentNames = (records: {
    readonly subagents: ReadonlyArray<{ readonly title: string | null }>;
  }) => records.subagents.map((subagent) => subagent.title ?? "").toSorted();
  assert.deepEqual(
    subagentNames(
      yield* store.getThreadRecords(threadId, ["subagents"], { omitSettledSubagents: true }),
    ),
    ["active-run-delivered", "claimed", "no-delivery", "pending-delivery", "running"],
  );
  assert.deepEqual(
    subagentNames(yield* store.getThreadRecords(threadId, ["subagents"])),
    subagents.map(([name]) => name).toSorted(),
  );
  // A command about one settled task keeps it, and reads only its node and turn item.
  const deliveredId = NodeId.make("node:settled-subagents:delivered");
  const forTask = yield* store.getThreadRecords(threadId, ["subagents", "nodes", "turnItems"], {
    omitSettledSubagents: { except: [deliveredId] },
    nodeIds: [NodeId.make("node:settled-leaf-nodes:settled-tool")],
    turnItemNodeIds: [deliveredId],
  });
  assert.deepEqual(subagentNames(forTask), [
    "active-run-delivered",
    "claimed",
    "delivered",
    "no-delivery",
    "pending-delivery",
    "running",
  ]);
  assert.deepEqual(nodeNames(forTask), ["settled-tool"]);
  assert.deepEqual(
    forTask.turnItems.map((item) => item.title),
    ["delivered"],
  );
  assert.strictEqual(yield* store.getSubagentCount(threadId), subagents.length);
  assert.deepEqual(
    [...(yield* store.listAppOwnedChildThreadIds(threadId))],
    [childThreadIds.delivered, childThreadIds["no-delivery"]],
  );
  // The owed-task hold starts from settled tasks, not from every turn item of the thread.
  const { statements, tracer } = traceSqlStatements();
  yield* store.getThreadShell(threadId).pipe(Effect.withTracer(tracer));
  const shellPendingQuery = statements.find((statement) =>
    statement.includes("FROM orchestration_v2_projection_subagents task"),
  );
  assert.isDefined(shellPendingQuery);
  const plan = (yield* sql.unsafe<{ readonly detail: string }>(
    `EXPLAIN QUERY PLAN ${shellPendingQuery}`,
  )).flatMap((row) => (row.detail.startsWith("SEARCH ") ? [row.detail] : []));
  const holdStart = plan.findIndex((detail) => detail.startsWith("SEARCH task "));
  assert.isAtLeast(holdStart, 0);
  const [taskLookup, runLookup, itemLookup] = plan.slice(holdStart, holdStart + 3);
  assert.include(taskLookup, "orchestration_v2_projection_subagents_settled_idx");
  assert.include(
    runLookup,
    "SEARCH r USING INDEX sqlite_autoindex_orchestration_v2_projection_runs_1",
  );
  assert.include(
    itemLookup,
    "SEARCH i USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
  );
});

const backgroundThreadUpdatesKeepTimestamp = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const createdAt = DateTime.makeUnsafe("2026-10-06T14:00:00.000Z");
  const threadId = ThreadId.make("thread:background-updates");
  const thread = {
    createdBy: "user" as const,
    creationSource: "web" as const,
    id: threadId,
    projectId: ProjectId.make("project:background-updates"),
    title: "Background updates",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt,
    updatedAt: createdAt,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:created"),
    type: "thread.created",
    threadId,
    occurredAt: createdAt,
    payload: thread,
  });
  const readActivity = Effect.gen(function* () {
    const projection = yield* store.getThreadProjection(threadId);
    const thread = yield* store.getThread(threadId);
    const shell = yield* store.getThreadShell(threadId);
    const listed = (yield* store.getShellSnapshot()).threads.find((entry) => entry.id === threadId);
    assert.deepEqual(projection.thread.updatedAt, createdAt);
    assert.deepEqual(thread.updatedAt, createdAt);
    assert.deepEqual(shell?.updatedAt, createdAt);
    assert.deepEqual(listed?.updatedAt, createdAt);
    return projection;
  });
  const link = {
    host: "github.com",
    repository: "owner/repository",
    number: 42,
    url: "https://github.com/owner/repository/pull/42",
    source: "manual" as const,
    linkedAt: DateTime.formatIso(createdAt),
    snapshot: null,
    stack: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-synced"),
    type: "thread.pull-request-synced",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 45 }),
    payload: { ...thread, pullRequests: [link] },
  });
  const synced = yield* readActivity;
  assert.deepEqual(synced.updatedAt, createdAt);
  assert.equal(synced.thread.pullRequests?.[0]?.number, 42);

  const snapshot = {
    state: "open" as const,
    title: "Ship it",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 46 })),
    syncedAt: DateTime.formatIso(DateTime.add(createdAt, { minutes: 47 })),
    closedAt: null,
    mergedAt: null,
  };
  yield* store.apply({
    id: EventId.make("event:background-updates:pull-request-link-updated"),
    type: "thread.pull-request-link-updated",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 48 }),
    payload: { ...link, snapshot },
  });
  const refreshed = yield* readActivity;
  assert.deepEqual(refreshed.updatedAt, createdAt);
  assert.deepEqual(refreshed.thread.pullRequests?.[0]?.snapshot, snapshot);

  yield* store.apply({
    id: EventId.make("event:background-updates:active-reordered"),
    type: "thread.active-reordered",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 50 }),
    payload: { ...refreshed.thread, activeOrderKey: "a" },
  });
  const reordered = yield* readActivity;
  assert.deepEqual(reordered.updatedAt, createdAt);
  assert.equal(reordered.thread.activeOrderKey, "a");

  // MCP pins read the stored pin key from the active shell index.
  yield* store.apply({
    id: EventId.make("event:background-updates:pinned"),
    type: "thread.pinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 52 }),
    payload: {
      ...reordered.thread,
      pinnedAt: DateTime.add(createdAt, { minutes: 52 }),
      pinOrderKey: "m",
    },
  });
  const pinned = yield* readActivity;
  yield* assertShellIndexCoversShells();

  // An already-unpinned thread keeps its activity time even when replay's envelope advances.
  yield* store.apply({
    id: EventId.make("event:background-updates:already-unpinned"),
    type: "thread.unpinned",
    threadId,
    occurredAt: DateTime.add(createdAt, { minutes: 55 }),
    payload: { ...pinned.thread, pinnedAt: null, pinOrderKey: null },
  });
  yield* readActivity;
});

it.effect("SQL projection keeps background thread updates out of updatedAt", () =>
  backgroundThreadUpdatesKeepTimestamp.pipe(Effect.provide(layerTest)),
);

it.effect("awareness snapshots leave a linked environment's finished task to its parent", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:delegated-awareness");
    const runId = RunId.make("run:delegated-awareness");
    yield* store.apply({
      id: EventId.make("event:delegated-awareness:created"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "agent",
        creationSource: "server",
        id: threadId,
        projectId: ProjectId.make("project:delegated-awareness"),
        title: "Delegated task",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:parent"),
          threadId: ThreadId.make("thread:parent-elsewhere"),
          title: "Parent",
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    yield* store.apply({
      id: EventId.make("event:delegated-awareness:run"),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:delegated-awareness"),
        rootNodeId: NodeId.make("node:delegated-awareness"),
        activeAttemptId: null,
        status: "completed",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    const [thread] = (yield* store.getAgentAwarenessSnapshot(threadId)).threads;
    assert.equal(thread?.status, "completed");
    assert.isNull(
      projectThreadAwarenessV2({
        environmentId: EnvironmentId.make("test"),
        project: { title: "Test" },
        thread: thread!,
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists as idle only the delegated children Stop has nothing to do for", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const parentId = ThreadId.make("thread:idle-children");
    const childId = (state: string) => ThreadId.make(`thread:idle-children:${state}`);
    const delegate = (parentId: ThreadId, childId: ThreadId) => {
      const taskId = NodeId.make(`task:${childId}`);
      return [
        threadCreatedEvent(`created:${childId}`, makeThread(childId, now)),
        runEvent(
          `run:${childId}`,
          "run.created",
          makeRun(childId, RunId.make(`run:${childId}`), now),
        ),
        {
          id: EventId.make(taskId),
          type: "subagent.updated",
          threadId: parentId,
          occurredAt: now,
          payload: {
            id: taskId,
            threadId: parentId,
            runId: null,
            parentNodeId: NodeId.make("parent-node"),
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: childId,
            nativeTaskRef: null,
            prompt: "Do child work",
            title: null,
            model: null,
            status: "completed",
            result: "Done",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        },
      ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
    };
    const laterRun = (threadId: ThreadId, overrides: Parameters<typeof makeRun>[3]) =>
      runEvent(
        `later:${threadId}`,
        "run.created",
        makeRun(threadId, RunId.make(`later:${threadId}`), now, { ordinal: 2, ...overrides }),
      );
    const changed = (id: ThreadId, overrides: Parameters<typeof makeThread>[2]) => [
      threadCreatedEvent(`changed:${id}`, makeThread(id, now, overrides)),
    ];
    const backgroundTask = (id: ThreadId, overrides: Parameters<typeof makeProviderThread>[3]) =>
      providerThreadUpdatedEvent(
        `provider:${id}`,
        makeProviderThread(id, ProviderThreadId.make(`provider:${id}`), now, {
          pendingBackgroundTasks: [{ taskId: "shell", kind: "command" }],
          ...overrides,
        }),
        now,
        id,
      );
    const states: Record<string, (id: ThreadId) => ReadonlyArray<OrchestrationV2DomainEvent>> = {
      finished: () => [],
      unreadable: () => [],
      "unreadable-link": () => [],
      running: (id) => [laterRun(id, { status: "running" })],
      queued: (id) => [laterRun(id, { status: "queued" })],
      failed: (id) => [laterRun(id, { status: "failed" })],
      cancelled: (id) => [laterRun(id, { status: "cancelled" })],
      "owed-wake": (id) => [
        laterRun(id, {
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: MessageId.make("wake"), taskIds: [] },
          },
        }),
      ],
      "open-item": (id) => [
        turnItemUpdatedEvent(
          `item:${id}`,
          makeDynamicToolItem(id, TurnItemId.make(`item:${id}`), now, { status: "running" }),
        ),
      ],
      "background-task": (id) => [backgroundTask(id, {})],
      "node-background-task": (id) => {
        const node = makeNode(id, NodeId.make(`node:${id}`), now, { status: "completed" });
        return [
          nodeUpdatedEvent(`node:${id}`, node),
          backgroundTask(id, { appThreadId: null, ownerNodeId: node.id }),
        ];
      },
      "limit-recovery": (id) =>
        changed(id, {
          limitRecovery: { runId: RunId.make(`run:${id}`), resetAt: nowIso, autoResume: true },
        }),
      "watched-pull-request": (id) =>
        changed(id, {
          pullRequests: [
            {
              host: "github.com",
              repository: "acme/app",
              number: 1,
              url: "https://github.com/acme/app/pull/1",
              source: "agent",
              linkedAt: nowIso,
              snapshot: null,
              stack: null,
              watch: {
                startedAt: nowIso,
                headSha: null,
                failedChecks: [],
                passed: false,
                passedChecks: [],
                remarksThrough: nowIso,
                remarkIds: [],
                conflicting: false,
                wakes: 0,
              },
            },
          ],
        }),
      // Its own delegate may still be running.
      nested: (id) => delegate(id, ThreadId.make("thread:idle-children:grandchild")),
    };
    for (const event of [
      threadCreatedEvent("parent", makeThread(parentId, now)),
      ...Object.entries(states).flatMap(([state, events]) => [
        ...delegate(parentId, childId(state)),
        ...events(childId(state)),
      ]),
    ]) {
      yield* store.apply(event);
    }
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{'
      WHERE thread_id = ${childId("unreadable")}`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.pullRequests', json('["bad"]'))
      WHERE thread_id = ${childId("unreadable-link")}`;

    assert.deepEqual(
      [...(yield* store.listIdleAppOwnedChildThreadIds(parentId))],
      [childId("finished")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("stopping a settled thread's idle provider session keeps its updatedAt", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const createdAt = DateTime.makeUnsafe("2026-10-11T00:00:00.000Z");
    const settledAt = DateTime.add(createdAt, { minutes: 30 });
    const restartedAt = DateTime.add(createdAt, { days: 60 });
    const threadId = ThreadId.make("thread:settled-session-stop");
    const thread = {
      createdBy: "user" as const,
      creationSource: "web" as const,
      id: threadId,
      projectId: ProjectId.make("project:settled-session-stop"),
      title: "Settled",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    yield* store.apply({
      id: EventId.make("event:settled-session-stop:created"),
      type: "thread.created",
      threadId,
      occurredAt: createdAt,
      payload: thread,
    });
    const session = {
      id: ProviderSessionId.make("session:settled-session-stop"),
      driver,
      providerInstanceId,
      status: "ready" as const,
      cwd: "/workspace",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt,
      updatedAt: createdAt,
      lastError: null,
    };
    yield* store.apply({
      id: EventId.make("event:settled-session-stop:attached"),
      type: "provider-session.attached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: createdAt,
      payload: session,
    });
    yield* store.apply({
      id: EventId.make("event:settled-session-stop:settled"),
      type: "thread.settled",
      threadId,
      occurredAt: settledAt,
      payload: { ...thread, updatedAt: settledAt, settledAt },
    });
    // Runtime recovery on server restart stops every session left open.
    yield* store.apply({
      id: EventId.make("event:settled-session-stop:stopped"),
      type: "provider-session.updated",
      threadId,
      occurredAt: restartedAt,
      payload: { ...session, status: "stopped", updatedAt: restartedAt },
    });
    const projection = yield* store.getThreadProjection(threadId);
    const listed = (yield* store.getShellSnapshot()).threads.find((entry) => entry.id === threadId);
    assert.deepEqual(projection.thread.updatedAt, settledAt);
    assert.deepEqual(listed?.updatedAt, settledAt);
  }).pipe(Effect.provide(layerTest)),
);

const runlessNativeSubagentNeedsRecovery = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("runless-native-recovery");
  const now = yield* DateTime.now;
  const id = NodeId.make("node:runless-native-recovery");
  assert.notInclude(yield* store.getRecoveryThreadIds("runtime"), threadId);
  for (const status of ["pending", "running", "waiting", "completed"] as const) {
    yield* store.apply({
      id: EventId.make(`event:runless-native-recovery:${status}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:runless-native-parent"),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: { driver, nativeId: "runless-native", strength: "strong" },
        prompt: "Do the work",
        title: "Workflow member",
        model: null,
        status,
        result: null,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
        updatedAt: now,
      },
    });
    assert.equal(
      (yield* store.getRecoveryThreadIds("runtime")).includes(threadId),
      status !== "completed",
    );
  }
});

const subagentRecordsSelectById = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = yield* addRolledBackRecoveryCandidate("subagent-records-by-id");
  const now = yield* DateTime.now;
  const ids = [NodeId.make("node:subagent-by-id:a"), NodeId.make("node:subagent-by-id:b")];
  for (const id of ids) {
    yield* store.apply({
      id: EventId.make(`event:${id}`),
      type: "subagent.updated",
      threadId,
      nodeId: id,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        parentNodeId: NodeId.make("node:subagent-by-id:parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Do the work",
        title: "Delegated task",
        model: null,
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
  }
  const read = (subagentIds?: ReadonlyArray<NodeId>) =>
    store
      .getThreadRecords(threadId, ["subagents"], subagentIds === undefined ? {} : { subagentIds })
      .pipe(Effect.map(({ subagents }) => subagents.map((task) => task.id)));
  assert.deepEqual(yield* read(), ids);
  assert.deepEqual(yield* read([ids[1]!]), [ids[1]]);
  assert.deepEqual(yield* read([]), []);
});

const recordsAt = (second: number) => DateTime.makeUnsafe(Date.UTC(2026, 0, 1, 0, 0, second));
const recordsThreadCreated = (threadId: ThreadId) =>
  ({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:records"),
      title: threadId,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: recordsAt(0),
      updatedAt: recordsAt(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) as const;

it.effect("limits PR backfill after filtering and retries only pending settled threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const saved = {
      projectId: ProjectId.make("project:records"),
      repository: "acme/project",
      number: 42,
      url: "https://github.com/acme/project/pull/42",
    };
    for (const name of ["active", "b", "a", "new", "linked", "branchless"]) {
      const event = recordsThreadCreated(ThreadId.make(name));
      yield* store.apply({
        ...event,
        payload: {
          ...event.payload,
          updatedAt: recordsAt(name === "a" || name === "b" ? 1 : 2),
          branch: name === "branchless" ? null : name,
          branchPullRequest: name === "linked" ? saved : null,
          settledOverride: name === "new" ? "settled" : null,
          settledAt: name === "active" || name === "new" ? null : recordsAt(1),
        },
      });
    }
    const startup = yield* store.getPullRequestSnapshot({ settled: { recent: 2 } });
    assert.deepEqual(
      startup.threads.map((thread) => thread.id),
      ["a", "active", "new"],
    );
    const retry = yield* store.getPullRequestSnapshot({
      settled: { threadIds: [ThreadId.make("b"), ThreadId.make("linked")] },
    });
    assert.deepEqual(
      retry.threads.map((thread) => thread.id),
      ["b", "active", "linked"],
    );
  }).pipe(Effect.provide(layerTest)),
);

const snapshotsReadDeletedThreadAsMissing = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:records:deleted-snapshot");
  const created: { readonly payload: object } = recordsThreadCreated(threadId);
  yield* store.apply(created as never);
  assert.equal((yield* store.getThreadSnapshot(threadId)).projection.thread.id, threadId);
  yield* store.apply({
    id: EventId.make(`event:${threadId}:deleted`),
    type: "thread.deleted",
    threadId,
    providerInstanceId,
    occurredAt: recordsAt(1),
    payload: { ...created.payload, deletedAt: recordsAt(1) },
  } as never);

  for (const read of [
    store.getThreadSnapshot(threadId),
    store.getThreadSnapshotWindow(threadId, { rowLimit: 10 }),
  ]) {
    assert.equal((yield* Effect.flip(read))._tag, "ProjectionStoreThreadNotFoundError");
  }
  // Forks of the thread still read its rows.
  assert.equal((yield* store.getThreadProjection(threadId)).thread.id, threadId);
});

const queryPlan = Effect.fn("queryPlan")(function* (statement: string | undefined) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`);
  return rows.map((row) => row.detail);
});

// SQLite's plan wording changes between versions, so only the index search, the keys it seeks
// and the absence of a temporary B-tree are pinned.
const assertReadsThroughMessageOrdinalIndex = Effect.fn("assertReadsThroughMessageOrdinalIndex")(
  function* (statement: string | undefined, keys: ReadonlyArray<string>) {
    const plan = yield* queryPlan(statement);
    const search = plan.find((detail) =>
      detail.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
    );
    assert.isDefined(search, plan.join("\n"));
    for (const key of keys) assert.include(search, key);
    assert.isFalse(
      plan.some((detail) => detail.includes("TEMP B-TREE")),
      plan.join("\n"),
    );
  },
);

// Each message's first item orders it, not the stored message order (the assistant reply is stored
// first); the message-ordinal statement reads those ordinals through migration 94's index.
const messageOrdinalsReadThroughTheirIndex = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const threadId = ThreadId.make("thread:message-ordinals");
  yield* store.apply(recordsThreadCreated(threadId));
  const conversation = (name: string, firstOrdinal: number) => {
    const runId = RunId.make(`run:${name}`);
    const nodeId = NodeId.make(`node:${name}:root`);
    const user = MessageId.make(`message:${name}:user`);
    const assistant = MessageId.make(`message:${name}:assistant`);
    const item = (index: number) => ({
      id: TurnItemId.make(`item:${name}:${index}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: firstOrdinal + index,
      status: "completed",
      title: null,
      startedAt: recordsAt(2),
      completedAt: recordsAt(2),
      updatedAt: recordsAt(2),
    });
    const message = (id: MessageId, role: "user" | "assistant", second: number) => ({
      id: EventId.make(`event:${id}`),
      type: "message.updated",
      threadId,
      occurredAt: recordsAt(second),
      payload: {
        createdBy: role === "user" ? "user" : "agent",
        creationSource: role === "user" ? "web" : "provider",
        id,
        threadId,
        runId,
        nodeId,
        role,
        text: `${name} ${role}`,
        attachments: [],
        streaming: false,
        createdAt: recordsAt(second),
        updatedAt: recordsAt(second),
      },
    });
    const turnItem = (index: number, payload: object) => ({
      id: EventId.make(`event:item:${name}:${index}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: recordsAt(2),
      payload: { ...item(index), ...payload },
    });
    const events = [
      message(assistant, "assistant", 1),
      message(user, "user", 2),
      turnItem(0, {
        type: "user_message",
        createdBy: "user",
        creationSource: "web",
        messageId: user,
        inputIntent: "turn_start",
        text: `${name} user`,
        attachments: [],
      }),
      // A message streamed over two items keeps its first ordinal.
      ...[1, 2].map((index) =>
        turnItem(index, {
          type: "assistant_message",
          messageId: assistant,
          text: `${name} assistant ${index}`,
          streaming: false,
        }),
      ),
      turnItem(3, {
        type: "dynamic_tool",
        toolName: "tool",
        input: {},
        output: { messageId: user },
      }),
    ];
    return { events, user, assistant };
  };
  const first = conversation("first", 1);
  const second = conversation("second", 10);
  for (const event of [...first.events, ...second.events]) yield* store.apply(event as never);

  const { statements, tracer } = traceSqlStatements();
  const indexed = yield* store
    .getThreadRecords(threadId, ["messages"])
    .pipe(Effect.withTracer(tracer));
  yield* assertReadsThroughMessageOrdinalIndex(
    statements.find((statement) => statement.includes("MIN(ordinal) AS ordinal")),
    ["thread_id=?"],
  );
  assert.deepEqual(
    indexed.messages.map((message) => message.id),
    [first.user, first.assistant, second.user, second.assistant],
  );
  // A narrow read (ids, runs or one role) seeks only its own messages in the same index.
  const narrowReads = [
    {
      filter: { messageIds: [second.assistant, first.user] },
      loaded: [first.user, second.assistant],
    },
    { filter: { messageRunIds: [RunId.make("run:first")] }, loaded: [first.user, first.assistant] },
    { filter: { messageRoles: ["user" as const] }, loaded: [first.user, second.user] },
  ];
  for (const { filter, loaded } of narrowReads) {
    const narrow = traceSqlStatements();
    const narrowed = yield* store
      .getThreadRecords(threadId, ["messages"], filter)
      .pipe(Effect.withTracer(narrow.tracer));
    assert.deepEqual(
      narrowed.messages.map((message) => message.id),
      loaded,
    );
    const bounded = narrow.statements.find((statement) =>
      statement.includes("MIN(ordinal) AS ordinal"),
    );
    yield* assertReadsThroughMessageOrdinalIndex(bounded, ["thread_id=?", "<expr>=?"]);
  }
});

it.effect("reads message ordinals through their index", () =>
  messageOrdinalsReadThroughTheirIndex.pipe(Effect.provide(layerTest)),
);

const assertProjectScopedShells = Effect.fn("assertProjectScopedShells")(function* (
  suffix: string,
) {
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make(`project:${suffix}:a`);
  const otherProjectId = ProjectId.make(`project:${suffix}:b`);
  const activeThreadId = ThreadId.make(`thread:${suffix}:a-active`);
  const archivedThreadId = ThreadId.make(`thread:${suffix}:a-archived`);
  const forkThreadId = ThreadId.make(`thread:${suffix}:a-fork`);
  const sourceThreadId = ThreadId.make(`thread:${suffix}:b-source`);
  const otherThreadId = ThreadId.make(`thread:${suffix}:b-other`);
  const sourceRunId = RunId.make(`run:${suffix}:b-source`);
  const sourceNodeId = NodeId.make(`node:${suffix}:b-source`);
  const createThread = (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly archived?: boolean;
    readonly forkedFromRunOf?: ThreadId;
  }) =>
    projectionStore.apply({
      id: EventId.make(`event:${input.threadId}:created`),
      type: "thread.created",
      threadId: input.threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: input.threadId,
        projectId: input.projectId,
        title: input.threadId,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage:
          input.forkedFromRunOf === undefined
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId }
            : {
                parentThreadId: input.forkedFromRunOf,
                relationshipToParent: "fork",
                rootThreadId: input.forkedFromRunOf,
              },
        forkedFrom:
          input.forkedFromRunOf === undefined
            ? null
            : { type: "run", threadId: input.forkedFromRunOf, runId: sourceRunId },
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });

  yield* createThread({ threadId: sourceThreadId, projectId: otherProjectId, archived: true });
  yield* createThread({ threadId: activeThreadId, projectId });
  assert.isNull(yield* projectionStore.findWelcomeThreadId(otherProjectId));
  yield* createThread({ threadId: otherThreadId, projectId: otherProjectId });
  yield* createThread({ threadId: archivedThreadId, projectId, archived: true });
  yield* createThread({ threadId: forkThreadId, projectId, forkedFromRunOf: sourceThreadId });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-run`),
    type: "run.created",
    threadId: sourceThreadId,
    runId: sourceRunId,
    nodeId: sourceNodeId,
    driver,
    occurredAt: now,
    payload: {
      id: sourceRunId,
      threadId: sourceThreadId,
      ordinal: 1,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${suffix}:source-user`),
      rootNodeId: sourceNodeId,
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  yield* projectionStore.apply({
    id: EventId.make(`event:${suffix}:source-item`),
    type: "turn-item.updated",
    threadId: sourceThreadId,
    runId: sourceRunId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(`turn-item:${suffix}:source`),
      threadId: sourceThreadId,
      runId: sourceRunId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "assistant_message",
      messageId: MessageId.make(`message:${suffix}:source-assistant`),
      text: "Source answer",
      streaming: false,
    },
  });

  const unscoped = yield* projectionStore.getShellSnapshot();
  const inProject = (thread: { readonly projectId: ProjectId }) => thread.projectId === projectId;
  const active = yield* projectionStore.getShellSnapshot({ projectId, location: "active" });
  assert.deepEqual(active.threads, unscoped.threads.filter(inProject));
  assert.deepEqual(active.archivedThreads, []);
  assert.sameMembers(
    active.threads.map((thread) => thread.id),
    [activeThreadId, forkThreadId],
  );
  const fork = active.threads.find((thread) => thread.id === forkThreadId);
  assert.isAbove(fork?.visibleItemCount ?? 0, 0);

  const all = yield* projectionStore.getShellSnapshot({ projectId });
  assert.deepEqual(all.threads, active.threads);
  assert.deepEqual(all.archivedThreads, unscoped.archivedThreads.filter(inProject));
  assert.sameMembers(
    all.archivedThreads.map((thread) => thread.id),
    [archivedThreadId],
  );
  const missingThreadId = ThreadId.make(`thread:${suffix}:missing`);
  const targeted = yield* projectionStore.getShellSnapshot({
    threadIds: [forkThreadId, archivedThreadId, missingThreadId],
  });
  for (const threadId of [forkThreadId, archivedThreadId, missingThreadId]) {
    assert.deepEqual(
      [...targeted.threads, ...targeted.archivedThreads].find((shell) => shell.id === threadId) ??
        null,
      yield* projectionStore.getThreadShell(threadId),
    );
  }
  return { projectId, activeThreadId, archivedThreadId, forkThreadId, otherThreadId };
});

it.effect(
  "checkout candidates keep archived runs and provider subagents working without runs",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId, archivedThreadId, forkThreadId } =
        yield* assertProjectScopedShells("checkout");
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
        VALUES ('checkout-run', ${archivedThreadId}, 1, ${driver}, ${providerInstanceId},
          'waiting', ${DateTime.formatIso(yield* DateTime.now)}, '{}')`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json,
        '$.creationSource', 'provider', '$.lineage.relationshipToParent', 'subagent',
        '$.lineage.parentThreadId', ${forkThreadId}, '$.lineage.rootThreadId', ${forkThreadId})
        WHERE thread_id = ${activeThreadId}`;
      yield* sql`INSERT INTO orchestration_v2_projection_nodes
        (node_id, thread_id, root_node_id, kind, status, payload_json)
        VALUES ('checkout-node', ${activeThreadId}, 'checkout-node', 'root_turn', 'pending', '{}')`;

      const snapshot = yield* store.getShellSnapshot({ projectId, activityCandidatesOnly: true });
      assert.deepEqual(
        snapshot.threads.map((t) => [t.id, t.activityRunStatus]),
        [[activeThreadId, "starting"]],
      );
      assert.deepEqual(
        snapshot.archivedThreads.map((t) => [t.id, t.activityRunStatus]),
        [[archivedThreadId, "waiting"]],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL shells read a subagent family and a worktree's threads", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const projectId = ProjectId.make("project:family");
    const worktreePath = "/repo/.t3/worktrees/family";
    const id = (name: string) => ThreadId.make(`thread:family:${name}`);
    const payloadOf = (input: {
      readonly name: string;
      readonly parent?: string;
      readonly root?: string;
      readonly worktreePath?: string;
      readonly archived?: boolean;
    }) =>
      ({
        createdBy: "user",
        creationSource: input.parent === undefined ? "web" : "mcp",
        id: id(input.name),
        projectId,
        title: input.name,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: input.worktreePath ?? null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: input.parent === undefined ? null : id(input.parent),
          relationshipToParent: input.parent === undefined ? null : "subagent",
          rootThreadId: id(input.root ?? input.name),
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: input.archived === true ? now : null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      }) as const;
    const createThread = (input: Parameters<typeof payloadOf>[0]) =>
      store.apply({
        id: EventId.make(`event:family:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: payloadOf(input),
      });
    yield* createThread({ name: "root", worktreePath });
    yield* createThread({ name: "child", parent: "root", root: "root", worktreePath });
    yield* createThread({ name: "grandchild", parent: "child", root: "root" });
    yield* createThread({ name: "archived-child", parent: "root", root: "root", archived: true });
    yield* createThread({ name: "other", worktreePath: "/repo" });
    yield* createThread({ name: "other-child", parent: "other", root: "other", worktreePath });
    yield* createThread({
      name: "aliased-child",
      parent: "other",
      root: "other",
      worktreePath: `${worktreePath}/`,
    });
    yield* createThread({ name: "cased", worktreePath: worktreePath.toUpperCase() });
    yield* createThread({ name: "windows", worktreePath: "C:\\Répo\\WT" });
    yield* createThread({ name: "nested", worktreePath: `${worktreePath}/nested` });
    yield* createThread({ name: "sibling", worktreePath: `${worktreePath}-2` });

    // All timestamps tie. The first IDs belong to subagents.
    assert.equal(yield* store.findWelcomeThreadId(projectId), id("cased"));

    const family = (threadId: ThreadId) =>
      store
        .getShellSnapshot({ location: "active", familyOf: threadId })
        .pipe(Effect.map((snapshot) => snapshot.threads.map((thread) => thread.id)));
    // Any member, or the root itself, names the same active tree, root included.
    const tree = [id("root"), id("child"), id("grandchild")];
    assert.sameMembers([...(yield* family(id("root")))], tree);
    assert.sameMembers([...(yield* family(id("grandchild")))], tree);
    assert.deepEqual([...(yield* family(id("missing")))], []);

    const discovery = yield* store.getPullRequestSnapshot({});
    const sweep = yield* store.getPullRequestSnapshot({
      excludeSubagents: true,
      settled: "none",
    });
    assert.deepEqual(
      sweep.threads,
      discovery.threads.filter((thread) => thread.lineage.relationshipToParent !== "subagent"),
    );
    const child = discovery.threads.find((thread) => thread.id === id("child"));
    assert.isDefined(child);
    const direct = yield* store.getPullRequestSnapshot({ threadId: id("child") });
    assert.deepEqual(direct.threads, [child]);

    // Includes another root's idle child on the same path, which a shell may leave out, under any
    // spelling of that path. POSIX paths keep their case.
    const { statements, tracer } = traceSqlStatements();
    const onWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath })
      .pipe(Effect.withTracer(tracer));
    assert.sameMembers(
      onWorktree.threads.map((thread) => thread.id),
      [id("root"), id("child"), id("other-child"), id("aliased-child")],
    );
    const onWindowsWorktree = yield* store
      .getShellSnapshot({ location: "active", worktreePath: "c:/Répo/wt/" })
      .pipe(Effect.withTracer(tracer));
    assert.deepEqual(
      onWindowsWorktree.threads.map((thread) => thread.id),
      [id("windows")],
    );
    // A path, ASCII or not, names a few threads; scanning every thread parses every payload.
    const sql = yield* SqlClient.SqlClient;
    const threadQueries = statements.filter((statement) =>
      statement.includes("AS latest_run_stop_requested"),
    );
    assert.lengthOf(threadQueries, 2);
    for (const threadQuery of threadQueries) {
      const threadPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${threadQuery}`,
        [],
      )).map((row) => row.detail);
      assert.isFalse(
        threadPlan.some((detail) => detail.startsWith("SCAN t ")),
        threadPlan.join("\n"),
      );
    }
    // A fork keeps its deleted source's root, so the deleted root still names the live tree.
    yield* store.apply({
      id: EventId.make("event:family:root-deleted"),
      type: "thread.deleted",
      threadId: id("root"),
      occurredAt: now,
      payload: { ...payloadOf({ name: "root", worktreePath }), deletedAt: now },
    });
    assert.sameMembers([...(yield* family(id("root")))], [id("child"), id("grandchild")]);

    yield* sql`UPDATE orchestration_v2_projection_threads
      SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${id("other-child")}`;
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = '{' WHERE thread_id = ${id("aliased-child")}`;
    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [id("child"), id("grandchild")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL list older settled threads below a cursor", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const id = (name: string) => ThreadId.make(`thread:older:${name}`);
    const at = (day: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, day));
    const createThread = (input: {
      readonly name: string;
      readonly settledDay: number | null;
      readonly project?: string;
      readonly subagent?: boolean;
      readonly workflowStep?: boolean;
      readonly delegatedFrom?: OrchestrationV2DelegatedFrom;
      readonly archived?: boolean;
      readonly snoozedUntilDay?: number;
    }) =>
      store.apply({
        id: EventId.make(`event:older:${input.name}`),
        type: "thread.created",
        threadId: id(input.name),
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: id(input.name),
          projectId: ProjectId.make(input.project ?? "project:a"),
          title: input.name,
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: input.subagent === true ? id("b") : null,
            relationshipToParent: input.subagent === true ? "subagent" : null,
            rootThreadId: input.subagent === true ? id("b") : id(input.name),
            ...(input.workflowStep === true ? { workflowStep: true } : {}),
          },
          delegatedFrom: input.delegatedFrom,
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: input.archived === true ? now : null,
          settledOverride: input.settledDay === null ? null : "settled",
          settledAt: input.settledDay === null ? null : at(input.settledDay),
          snoozedUntil: input.snoozedUntilDay === undefined ? null : at(input.snoozedUntilDay),
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    yield* createThread({ name: "a", settledDay: 5 });
    yield* createThread({ name: "b", settledDay: 4 });
    yield* createThread({ name: "c", settledDay: 4 });
    yield* createThread({ name: "d", settledDay: 3, project: "project:b" });
    yield* createThread({ name: "snoozed", settledDay: 2, snoozedUntilDay: 30 });
    yield* createThread({ name: "recent", settledDay: 20 });
    yield* createThread({ name: "unsettled", settledDay: null });
    yield* createThread({ name: "child", settledDay: 1, subagent: true });
    yield* createThread({
      name: "remote",
      project: "project:b",
      settledDay: 3,
      delegatedFrom: { environmentId: EnvironmentId.make("remote"), threadId: id("b"), title: "b" },
    });
    yield* createThread({ name: "archived", settledDay: 1, archived: true });

    const list = (
      before: { readonly settledAt: string; readonly threadId?: ThreadId },
      limit: number,
      projectIds?: ReadonlyArray<ProjectId>,
    ) => store.listOlderSettledThreads({ before, projectIds, limit });
    const before = { settledAt: DateTime.formatIso(at(10)) };
    const traced = traceSqlStatements();
    const first = yield* list(before, 2).pipe(Effect.withTracer(traced.tracer));
    assert.deepEqual(first, { threadIds: [id("a"), id("b")], counts: [] });
    const olderQuery = traced.statements.find((statement) =>
      statement.includes("FROM orchestration_v2_projection_threads t"),
    );
    assert.isDefined(olderQuery);
    assert.notInclude(olderQuery, "json_type(t.payload_json, '$.delegatedFrom')");
    const sql = yield* SqlClient.SqlClient;
    const olderPlan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${olderQuery}`,
      [before.settledAt, 2],
    ))
      .map((row) => row.detail)
      .join("\n");
    assert.include(olderPlan, "orchestration_v2_projection_threads_active_shell_idx");
    assert.sameDeepMembers(
      [...(yield* list(before, 0)).counts],
      [
        { projectId: ProjectId.make("project:a"), count: 4 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    // A cursor without an id is strict, as the snapshot's cut is: the day-4 tie is not counted.
    assert.sameDeepMembers(
      [...(yield* list({ settledAt: DateTime.formatIso(at(4)) }, 0)).counts],
      [
        { projectId: ProjectId.make("project:a"), count: 1 },
        { projectId: ProjectId.make("project:b"), count: 1 },
      ],
    );
    // The cursor is the last row: the tie on day 4 continues by id.
    const next = yield* list({ settledAt: DateTime.formatIso(at(4)), threadId: id("b") }, 10);
    assert.deepEqual(next.threadIds, [id("c"), id("d"), id("snoozed")]);
    assert.deepEqual(yield* list(before, 25, []), { threadIds: [], counts: [] });
    yield* assertShellIndexCoversShells();
    const scoped = yield* list(before, 0, [ProjectId.make("project:b")]);
    assert.deepEqual(scoped, {
      threadIds: [],
      counts: [{ projectId: ProjectId.make("project:b"), count: 1 }],
    });
    // Thread lists hide a workflow's steps, so a settled one is neither counted nor paged in.
    yield* createThread({ name: "step", project: "project:b", settledDay: 4, workflowStep: true });
    const step = (yield* store.listActiveShellIndex()).find((entry) => entry.id === id("step"));
    assert.isTrue(step?.lineage.workflowStep);
    assert.deepEqual(yield* list(before, 0, [ProjectId.make("project:b")]), scoped);
    assert.notInclude((yield* list(before, 10)).threadIds, id("step"));
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25806 pending request cards outlive the history window that drops their turn
it.effect("SQL snapshot windows keep cards for requests still pending", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:pending-request-window");
    yield* store.apply({
      id: EventId.make("event:pending-request-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:pending-request-window"),
        title: "Pending request window",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    let ordinal = 0;
    const itemBase = (runId: RunId, nodeId: NodeId, id: string) => ({
      id: TurnItemId.make(`item:pending-request-window:${id}`),
      threadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ++ordinal,
      status: "completed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const request = (id: string, nodeId: NodeId, kind: "user_input" | "command") => ({
      id: RuntimeRequestId.make(`request:pending-request-window:${id}`),
      nodeId,
      providerTurnId: null,
      nativeRequestRef: null,
      kind,
      responseCapability: {
        type: "live" as const,
        providerSessionId: ProviderSessionId.make("session:pending-request-window"),
      },
      createdAt: now,
    });
    const turnCount = THREAD_HISTORY_PAGE_POLICY.maxUserTurns + 4;
    for (let turn = 1; turn <= turnCount; turn += 1) {
      const runId = RunId.make(`run:pending-request-window:${turn}`);
      const nodeId = NodeId.make(`node:pending-request-window:${turn}`);
      yield* store.apply({
        id: EventId.make(`event:pending-request-window:run:${turn}`),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: turn,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:pending-request-window:${turn}`),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const items: Array<OrchestrationV2TurnItem> = [
        {
          ...itemBase(runId, nodeId, `message:${turn}`),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`message:pending-request-window:${turn}`),
          inputIntent: "turn_start",
          text: `Turn ${turn}`,
          attachments: [],
        },
      ];
      if (turn === 1) {
        const question = {
          id: "scope",
          header: "Scope",
          question: "Which scope?",
          options: [{ label: "All", description: "Everything" }],
        };
        items.push(
          {
            ...itemBase(runId, nodeId, "question:pending"),
            status: "running",
            type: "user_input_request",
            requestId: request("question:pending", nodeId, "user_input").id,
            questions: [question],
          },
          {
            ...itemBase(runId, nodeId, "approval:pending"),
            status: "running",
            type: "approval_request",
            requestId: request("approval:pending", nodeId, "command").id,
            requestKind: "command",
            prompt: "rm -rf build",
          },
          {
            ...itemBase(runId, nodeId, "question:resolved"),
            type: "user_input_request",
            requestId: request("question:resolved", nodeId, "user_input").id,
            questions: [question],
          },
        );
        for (const [id, kind, status] of [
          ["question:pending", "user_input", "pending"],
          ["approval:pending", "command", "pending"],
          ["question:resolved", "user_input", "resolved"],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:pending-request-window:request:${id}`),
            type: "runtime-request.updated",
            threadId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              ...request(id, nodeId, kind),
              status,
              resolvedAt: status === "pending" ? null : now,
            },
          });
        }
      }
      for (const item of items) {
        yield* store.apply({
          id: EventId.make(`event:pending-request-window:${item.id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: item,
        });
      }
    }

    const pendingCardIds = [
      TurnItemId.make("item:pending-request-window:question:pending"),
      TurnItemId.make("item:pending-request-window:approval:pending"),
    ];
    const { statements, tracer } = traceSqlStatements();
    const snapshot = yield* store
      .getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      })
      .pipe(Effect.withTracer(tracer));
    const sql = yield* SqlClient.SqlClient;
    const query = statements.find(
      (statement) =>
        statement.includes("FROM orchestration_v2_projection_runtime_requests AS request") &&
        statement.includes("SELECT item.payload_json"),
    );
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
    )).map((row) => row.detail);
    assert.include(
      plan[0],
      "SEARCH request USING INDEX orchestration_v2_projection_runtime_requests_thread_status_idx",
    );
    assert.include(
      plan[1],
      "SEARCH item USING INDEX orchestration_v2_projection_turn_items_node_ordinal_idx",
    );
    const bounded = buildBoundedThreadProjection({
      projection: snapshot.projection,
      snapshotSequence: snapshot.snapshotSequence,
    });
    assert.isTrue(bounded.hasMoreHistory);
    assert.notInclude(
      bounded.projection.turnItems.map((item) => item.id),
      TurnItemId.make("item:pending-request-window:question:resolved"),
    );
    for (const projection of [snapshot.projection, bounded.projection]) {
      const visibleIds = projection.visibleTurnItems.map((row) => row.sourceItemId);
      assert.notInclude(visibleIds, TurnItemId.make("item:pending-request-window:message:1"));
      assert.includeMembers(
        projection.turnItems.map((item) => item.id),
        pendingCardIds,
      );
      for (const id of pendingCardIds) assert.notInclude(visibleIds, id);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("SQL snapshot windows leave handoff bodies in SQLite without changing the wire", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:handoff-window");
    yield* store.apply({
      id: EventId.make("event:handoff-window:thread"),
      type: "thread.created",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:handoff-window"),
        title: "Handoff window",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const providerThreadId = ProviderThreadId.make("provider-thread:handoff-window");
    const earlierItemId = TurnItemId.make("item:handoff-window:earlier");
    const handoff = (id: string, status: "ready" | "superseded") => ({
      id: ContextHandoffId.make(`handoff:handoff-window:${id}`),
      transferId: null,
      threadId,
      targetRunId: RunId.make("run:handoff-window"),
      fromProviderThreadIds: [providerThreadId],
      toProviderThreadId: providerThreadId,
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "full_thread_summary" as const,
      status,
      summaryMessageId: null,
      summaryText: `Summary ${id}`,
      history: {
        messages: [
          {
            role: "user" as const,
            text: "Earlier request ".repeat(1_000),
            threadId,
            runId: null,
            itemId: earlierItemId,
            providerThreadId,
            status: "completed",
            kind: "user_message",
          },
        ],
        coverage: "full",
        omittedItems: 0,
      },
      delivery: { nativeThreadId: "native", status: "injected" as const, itemIds: [earlierItemId] },
      createdByProviderInstanceId: providerInstanceId,
      createdAt: now,
      updatedAt: now,
    });
    // The window keeps a ready handoff and one its rows show; the third is outside it.
    const handoffs = [
      handoff("ready", "ready"),
      handoff("shown", "superseded"),
      handoff("old", "superseded"),
    ];
    for (const payload of handoffs) {
      yield* store.apply({
        id: EventId.make(`event:${payload.id}`),
        type: "context-handoff.updated",
        threadId,
        occurredAt: now,
        payload,
      });
    }
    yield* store.apply({
      id: EventId.make("event:handoff-window:item"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:handoff-window:handoff"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "handoff",
        contextHandoffId: handoffs[1]!.id,
        fromProviderThreadIds: [providerThreadId],
        toProviderThreadId: providerThreadId,
        fromProviderInstanceIds: [providerInstanceId],
        toProviderInstanceId: providerInstanceId,
        strategy: "full_thread_summary",
      },
    });

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const window = yield* store.getThreadSnapshotWindow(threadId, { rowLimit: 10 }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    const [query, params] = statements.find(([text]) =>
      text.includes("orchestration_v2_projection_context_handoffs AS handoff"),
    )!;
    const sql = yield* SqlClient.SqlClient;
    const plan = yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    );
    // Covering: SQLite never loads the stored bodies to answer it.
    assert.include(
      plan.map((row) => row.detail).join("\n"),
      "USING COVERING INDEX orchestration_v2_projection_context_handoffs_window_idx",
    );
    const windowHandoffs = window.projection.contextHandoffs;
    assert.deepEqual(
      windowHandoffs.map((row) => row.id),
      [handoffs[0]!.id, handoffs[1]!.id],
    );
    for (const row of windowHandoffs) {
      assert.isUndefined(row.history);
      assert.deepEqual(row.delivery, { nativeThreadId: "native", status: "injected", itemIds: [] });
    }
    const full = yield* store.getThreadSnapshot(threadId);
    assert.deepEqual(full.projection.contextHandoffs, handoffs);
    assert.deepEqual(
      buildBoundedThreadStreamSnapshot(window),
      buildBoundedThreadStreamSnapshot({
        ...window,
        projection: { ...window.projection, contextHandoffs: handoffs.slice(0, 2) },
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("lists only active subagent IDs without loading shell data", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const createdAt = "2026-01-05T00:00:00.000Z";
    for (const [id, relationship, archivedAt, deletedAt] of [
      ["parent", null, null, null],
      ["active-subagent", "subagent", null, null],
      ["archived-subagent", "subagent", createdAt, null],
      ["deleted-subagent", "subagent", null, createdAt],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${id}, 'project:test', ${id}, 'codex', 'full-access', 'default',
          ${createdAt}, ${createdAt}, ${archivedAt}, ${deletedAt},
          ${JSON.stringify({ lineage: { relationshipToParent: relationship }, archivedAt })}
        )
      `;
    }

    assert.sameMembers(
      [...(yield* store.listActiveSubagentThreadIds())],
      [ThreadId.make("active-subagent")],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fork's bounded snapshot pages into an inherited turn longer than a window", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 11, 12));
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.5" };
    const parentId = ThreadId.make("thread:fork-long-turn:parent");
    const forkId = ThreadId.make("thread:fork-long-turn:fork");
    const parentRunId = RunId.make("run:fork-long-turn:parent");
    const created = (threadId: ThreadId, isFork: boolean) =>
      store.apply({
        id: EventId.make(`event:${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:fork-long-turn"),
          title: threadId,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: isFork
            ? { parentThreadId: parentId, relationshipToParent: "fork", rootThreadId: parentId }
            : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: isFork ? { type: "run", threadId: parentId, runId: parentRunId } : null,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    const completedTurn = Effect.fn(function* (
      threadId: ThreadId,
      runId: RunId,
      assistantRows: number,
      offset = 0,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* store.apply({
        id: EventId.make(`event:${runId}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: offset + 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const item = (index: number) =>
        ({
          id: TurnItemId.make(`turn-item:${runId}:${index}`),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: offset + index,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }) as const;
      yield* store.apply({
        id: EventId.make(`event:${runId}:user`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...item(0),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "Start",
          attachments: [],
        },
      });
      for (let index = 1; index <= assistantRows; index++) {
        yield* store.apply({
          id: EventId.make(`event:${runId}:${index}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: at,
          payload: {
            ...item(index),
            type: "assistant_message",
            messageId: MessageId.make(`message:${runId}:${index}`),
            text: `Step ${index}`,
            streaming: false,
          },
        });
      }
    });

    yield* created(parentId, false);
    yield* completedTurn(parentId, parentRunId, THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 40);
    yield* created(forkId, true);
    yield* completedTurn(forkId, RunId.make("run:fork-long-turn:fork"), 20);

    const full = yield* store.getThreadSnapshot(forkId);
    const window = yield* store.getThreadSnapshotWindow(forkId, {
      rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    });
    const bounded = buildBoundedThreadProjection(window);
    assert.isTrue(bounded.hasMoreHistory);

    const seen = bounded.projection.visibleTurnItems.map((row) => row.sourceItemId);
    let cursor = bounded.historyCursor;
    while (cursor !== null) {
      const page = yield* store.getThreadHistoryPage(forkId, cursor);
      seen.unshift(...page.items.map((row) => row.sourceItemId));
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.deepEqual(
      seen,
      full.projection.visibleTurnItems.map((row) => row.sourceItemId),
    );

    // Two local turns fill the initial page even though neither is longer than a window.
    yield* completedTurn(forkId, RunId.make("run:fork-long-turn:next"), 490, 21);
    const filled = yield* store.getThreadSnapshotWindow(forkId, {
      rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    });
    assert.isTrue(filled.projection.visibleTurnItems.every((row) => row.visibility === "local"));
    const recent = buildBoundedThreadProjection(filled);
    assert.isDefined(decodeThreadHistoryCursor(recent.historyCursor!).o);
    const older = yield* store.getThreadHistoryPage(forkId, recent.historyCursor!);
    assert.isTrue(older.items.some((row) => row.visibility === "inherited"));
    assert.equal(
      older.items.at(-1)?.item.ordinal,
      recent.projection.visibleTurnItems[0]!.item.ordinal - 1,
    );
  }).pipe(Effect.provide(layerTest)),
);

// regression: #25621 SQLite rejects statements binding more than 32,766 variables
it.effect("lists every thread in the shell snapshot past SQLite's bound variable limit", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const templateId = ThreadId.make("thread:many:00000");
    yield* store.apply({
      id: EventId.make(`event:${templateId}:created`),
      type: "thread.created",
      threadId: templateId,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: templateId,
        projectId: ProjectId.make("project:many"),
        title: "Many",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: templateId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const threadCount = 32_767;
    yield* sql`
      CREATE TEMP TABLE many_threads AS
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${threadCount - 1})
      SELECT t.*, n.i AS clone_index FROM orchestration_v2_projection_threads t, n
      WHERE t.thread_id = ${templateId}
    `;
    yield* sql`
      UPDATE many_threads SET
        thread_id = printf('thread:many:%05d', clone_index),
        payload_json = json_set(
          payload_json,
          '$.id', printf('thread:many:%05d', clone_index),
          '$.lineage.rootThreadId', printf('thread:many:%05d', clone_index)
        )
    `;
    yield* sql`ALTER TABLE many_threads DROP COLUMN clone_index`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads SELECT * FROM many_threads`;

    const [unscoped, active] = yield* Effect.all([
      store.getShellSnapshot(),
      store.getShellSnapshot({ location: "active" }),
    ]);
    assert.strictEqual(unscoped.threads.length, threadCount);
    assert.strictEqual(active.threads.length, threadCount);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a long turn opens with its prompt, then a gap, then its latest rows", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 13, 12));
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.5" };
    const threadId = ThreadId.make("thread:prompt-gap");
    yield* store.apply({
      id: EventId.make("event:prompt-gap:created"),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:prompt-gap"),
        title: "Prompt gap",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const turn = Effect.fn(function* (
      runId: RunId,
      runOrdinal: number,
      rows: number,
      offset: number,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* store.apply({
        id: EventId.make(`event:${runId}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: runOrdinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const item = (index: number) =>
        ({
          id: TurnItemId.make(`turn-item:${runId}:${index}`),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: offset + index,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }) as const;
      yield* store.apply({
        id: EventId.make(`event:${runId}:user`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...item(0),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: `Prompt ${runId}`,
          attachments: [],
        },
      });
      for (let index = 1; index <= rows; index++) {
        yield* store.apply({
          id: EventId.make(`event:${runId}:${index}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: at,
          payload: {
            ...item(index),
            type: "assistant_message",
            messageId: MessageId.make(`message:${runId}:${index}`),
            text: `Step ${index}`,
            streaming: false,
          },
        });
      }
    });
    yield* turn(RunId.make("run:prompt-gap:first"), 1, 3, 0);
    const longRun = RunId.make("run:prompt-gap:long");
    yield* turn(longRun, 2, THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 40, 10);

    const options = {
      rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    };
    const plain = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, options),
    );
    assert.isFalse(
      plain.projection.visibleTurnItems.some((row) => row.item.type === "user_message"),
    );
    assert.isUndefined(plain.historyGapCursor);

    const bounded = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, { ...options, detachPrompt: true }),
    );
    const [prompt, ...tail] = bounded.projection.visibleTurnItems;
    assert.equal(prompt?.sourceItemId, `turn-item:${longRun}:0`);
    assert.deepEqual(
      tail.map((row) => row.sourceItemId),
      plain.projection.visibleTurnItems.map((row) => row.sourceItemId),
    );
    assert.isTrue(bounded.hasMoreHistory);

    const full = (yield* store.getThreadSnapshot(threadId)).projection.visibleTurnItems.map(
      (row) => row.sourceItemId,
    );
    const promptOrdinal = prompt!.item.ordinal;
    const between: Array<string> = [];
    let gapCursor = bounded.historyGapCursor ?? null;
    while (gapCursor !== null) {
      const page = yield* store.getThreadHistoryPage(threadId, gapCursor);
      between.unshift(
        ...page.items
          .filter((row) => row.item.ordinal > promptOrdinal)
          .map((row) => row.sourceItemId),
      );
      const reachedPrompt = page.items.some((row) => row.item.ordinal <= promptOrdinal);
      gapCursor = !reachedPrompt && page.hasMoreHistory ? page.nextCursor : null;
    }
    const before: Array<string> = [];
    let cursor = bounded.historyCursor;
    while (cursor !== null) {
      const page = yield* store.getThreadHistoryPage(threadId, cursor);
      before.unshift(...page.items.map((row) => row.sourceItemId));
      cursor = page.hasMoreHistory ? page.nextCursor : null;
    }
    assert.deepEqual(
      [...before, prompt!.sourceItemId, ...between, ...tail.map((row) => row.sourceItemId)],
      full,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a long turn a notification started keeps an earlier prompt out of its window", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 14, 12));
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.5" };
    const threadId = ThreadId.make("thread:notification-gap");
    yield* store.apply({
      id: EventId.make("event:notification-gap:created"),
      type: "thread.created",
      threadId,
      occurredAt: at,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project:notification-gap"),
        title: "Notification gap",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    });
    const turn = Effect.fn(function* (
      runId: RunId,
      runOrdinal: number,
      rows: number,
      offset: number,
      start: "user" | "agent" | "notification",
      noticeAt?: number,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* store.apply({
        id: EventId.make(`event:${runId}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: runOrdinal,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const item = (index: number) =>
        ({
          id: TurnItemId.make(`turn-item:${runId}:${index}`),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: offset + index,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }) as const;
      yield* store.apply({
        id: EventId.make(`event:${runId}:start`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload:
          start !== "notification"
            ? {
                ...item(0),
                type: "user_message",
                createdBy: start,
                creationSource: start === "user" ? "web" : "server",
                messageId: userMessageId,
                inputIntent: "turn_start",
                text: `Prompt ${runId}`,
                attachments: [],
              }
            : {
                ...item(0),
                type: "notification",
                source: { kind: "monitor" },
                outcome: "completed",
                summary: `Notice ${runId}`,
              },
      });
      for (let index = 1; index <= rows; index++) {
        yield* store.apply({
          id: EventId.make(`event:${runId}:${index}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: at,
          payload:
            index === noticeAt
              ? {
                  ...item(index),
                  type: "notification",
                  source: { kind: "monitor" },
                  outcome: "completed",
                  summary: `Stop hook feedback ${runId}`,
                }
              : {
                  ...item(index),
                  type: "assistant_message",
                  messageId: MessageId.make(`message:${runId}:${index}`),
                  text: `Step ${index}`,
                  streaming: false,
                },
        });
      }
    });
    yield* turn(RunId.make("run:notification-gap:human"), 1, 3, 0, "user");
    yield* turn(
      RunId.make("run:notification-gap:notice"),
      2,
      THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 40,
      10,
      "notification",
    );

    const options = {
      rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    };
    const plain = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, options),
    );
    const bounded = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, { ...options, detachPrompt: true }),
    );
    assert.deepEqual(
      bounded.projection.visibleTurnItems.map((row) => row.sourceItemId),
      plain.projection.visibleTurnItems.map((row) => row.sourceItemId),
    );
    assert.isUndefined(bounded.historyGapCursor);

    // A notification mid-run, such as a stop hook's feedback, continues the run's turn.
    const continuedRunId = RunId.make("run:notification-gap:continued");
    yield* turn(continuedRunId, 3, THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 40, 1_000, "user", 5);
    const continued = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, { ...options, detachPrompt: true }),
    );
    assert.strictEqual(
      continued.projection.visibleTurnItems[0]?.sourceItemId,
      `turn-item:${continuedRunId}:0`,
    );
    assert.isDefined(continued.historyGapCursor);

    // A window that opens exactly on the notification starting its run is that run's turn.
    const wakeRunId = RunId.make("run:notification-gap:wake");
    yield* turn(wakeRunId, 4, THREAD_HISTORY_PAGE_POLICY.maxItems - 1, 2_000, "notification");
    const wake = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, { ...options, detachPrompt: true }),
    );
    assert.notStrictEqual(
      wake.projection.visibleTurnItems[0]?.sourceItemId,
      `turn-item:${continuedRunId}:0`,
    );
    assert.isUndefined(wake.historyGapCursor);

    // A turn an agent's message started is not the turn of the user prompt below it.
    yield* turn(RunId.make("run:notification-gap:agent"), 5, 600, 3_000, "agent");
    const promptReads: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const sent = buildBoundedThreadProjection(
      yield* store.getThreadSnapshotWindow(threadId, { ...options, detachPrompt: true }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          promptReads.push(statement.compile());
          return Effect.succeed(statement);
        }),
      ),
    );
    assert.isUndefined(sent.historyGapCursor);
    assert.notInclude(
      sent.projection.visibleTurnItems.map((row) => row.sourceItemId),
      `turn-item:${continuedRunId}:0`,
    );
    // The lookup stops at that message. It never walks the messages agents sent before it
    // to reach the last prompt a user wrote.
    const promptRead = promptReads.find(([query]) => query.includes("crosses_turn"));
    assert.isDefined(promptRead);
    const sql = yield* SqlClient.SqlClient;
    const path = "file:/detached-prompt-steps?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(path);
    yield* sql`VACUUM INTO ${path}`;
    const promptSteps = () => {
      const statement = copy.prepare(promptRead![0]);
      statement.all(...(promptRead![1] as ReadonlyArray<NodeSqlite.SQLInputValue>));
      return statement.stat("vmStep");
    };
    const before = promptSteps();
    copy.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      SELECT 'sent:' || i, '${threadId}', 2550 + i, 'user_message', 'completed', '0',
        json_object('createdBy', 'agent', 'inputIntent', 'turn_start') FROM n;
    `);
    assert.isBelow(promptSteps(), before + 500);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a fork reads older local history without indexing its parent", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe(Date.UTC(2026, 11, 11, 12));
    const instanceId = ProviderInstanceId.make("codex");
    const modelSelection = { instanceId, model: "gpt-5.5" };
    const parentId = ThreadId.make("thread:fork-local-older:parent");
    const forkId = ThreadId.make("thread:fork-local-older:fork");
    const parentRunId = RunId.make("run:fork-local-older:parent");
    const created = (threadId: ThreadId, isFork: boolean) =>
      store.apply({
        id: EventId.make(`event:${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:fork-local-older"),
          title: threadId,
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: isFork
            ? { parentThreadId: parentId, relationshipToParent: "fork", rootThreadId: parentId }
            : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: isFork ? { type: "run", threadId: parentId, runId: parentRunId } : null,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
    const completedTurn = Effect.fn(function* (
      threadId: ThreadId,
      runId: RunId,
      turn: number,
      commands = 0,
    ) {
      const nodeId = NodeId.make(`node:${runId}`);
      const userMessageId = MessageId.make(`message:${runId}:user`);
      yield* store.apply({
        id: EventId.make(`event:${runId}`),
        type: "run.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: turn + 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId,
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const item = (index: number) =>
        ({
          id: TurnItemId.make(`turn-item:${runId}:${index}`),
          threadId,
          runId,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: turn * 1000 + index,
          status: "completed",
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }) as const;
      yield* store.apply({
        id: EventId.make(`event:${runId}:user`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...item(0),
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "Start",
          attachments: [],
        },
      });
      for (let index = 1; index <= commands; index++)
        yield* store.apply({
          id: EventId.make(`event:${runId}:command:${index}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: at,
          payload:
            index === commands / 2
              ? {
                  ...item(index),
                  type: "assistant_message",
                  messageId: MessageId.make(`message:${runId}:progress`),
                  text: "Checking",
                  streaming: false,
                }
              : { ...item(index), type: "command_execution", input: `check ${index}` },
        });
      yield* store.apply({
        id: EventId.make(`event:${runId}:reply`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: at,
        payload: {
          ...item(commands + 1),
          type: "assistant_message",
          messageId: MessageId.make(`message:${runId}:reply`),
          text: "Done",
          streaming: false,
        },
      });
    });

    yield* created(parentId, false);
    yield* completedTurn(parentId, parentRunId, 0);
    yield* created(forkId, true);
    for (let turn = 0; turn < 60; turn++)
      yield* completedTurn(
        forkId,
        RunId.make(`run:fork-local-older:${turn}`),
        turn,
        // The first turn holds more work than stays inline, so it folds into a group.
        turn === 0 ? THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT + 10 : 0,
      );

    const window = yield* store.getThreadSnapshotWindow(forkId, {
      rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
      userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
    });
    const recent = buildBoundedThreadProjection(window);
    assert.isTrue(recent.projection.visibleTurnItems.every((row) => row.visibility === "local"));
    // Any event on the fork, such as a recorded visit, drops a cached index.
    const { thread } = yield* store.getThreadProjection(forkId);
    yield* store.apply({
      id: EventId.make("event:fork-local-older:visited"),
      type: "thread.visited",
      threadId: forkId,
      occurredAt: at,
      payload: { ...thread, lastVisitedAt: at },
    });

    const spans: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        spans.push(options.name);
        return new Tracer.NativeSpan(options);
      },
    });
    const older = yield* store
      .getThreadHistoryPage(forkId, recent.historyCursor!)
      .pipe(Effect.withTracer(tracer));
    assert.isAbove(older.items.length, 0);
    assert.isTrue(older.items.every((row) => row.visibility === "local"));
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");

    // Expanding the first turn's folded group reads only the fork's own rows too.
    let cursor: string | null = recent.historyCursor!;
    let group: (typeof older.items)[number] | undefined;
    while (cursor !== null && group === undefined) {
      const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
        forkId,
        cursor,
        undefined,
        false,
        "deferred-turns",
      );
      group = page.items.find((row) => row.item.deferredWork?.deferredTurn === true);
      cursor = page.nextCursor;
    }
    assert.isDefined(group);
    assert.equal(group!.visibility, "local");
    const { thread: visited } = yield* store.getThreadProjection(forkId);
    yield* store.apply({
      id: EventId.make("event:fork-local-older:visited-again"),
      type: "thread.visited",
      threadId: forkId,
      occurredAt: at,
      payload: { ...visited, lastVisitedAt: at },
    });
    spans.length = 0;
    const expanded = yield* store
      .getThreadHistoryPage(
        forkId,
        group!.item.deferredWork!.cursor,
        String(group!.sourceItemId),
        false,
        "work",
      )
      .pipe(Effect.withTracer(tracer));
    assert.isTrue(expanded.items.some((row) => row.item.type === "command_execution"));
    assert.isTrue(expanded.items.every((row) => row.visibility === "local"));
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");

    // The same rows fit exactly before and after a jump warms the full index.
    const sql = yield* SqlClient.SqlClient;
    const reply = older.items.find((row) => row.item.type === "assistant_message")!;
    const append = (bytes: number) => sql`
      UPDATE orchestration_v2_projection_turn_items
      SET payload_json = json_set(payload_json, '$.text', json_extract(payload_json, '$.text') || ${"x".repeat(bytes)})
      WHERE turn_item_id = ${reply.sourceItemId}
    `;
    const read = (target?: string) =>
      store
        .getThreadHistoryPage(forkId, recent.historyCursor!, target)
        .pipe(Effect.withTracer(tracer));
    const used = older.items.reduce((sum, row) => sum + projectedRowEncodedBytes(row), 0);
    yield* append(THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes - used);
    const exact = yield* read();
    assert.lengthOf(exact.items, older.items.length);
    assert.notInclude(spans, "ProjectionStore.readTimelineIndex");
    yield* read(older.items[0]!.sourceItemId);
    assert.include(spans, "ProjectionStore.readTimelineIndex");
    assert.deepEqual((yield* read()).items, exact.items);
    yield* append(1);
    assert.lengthOf((yield* read()).items, older.items.length - 1);
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("ProjectionStoreV2", (it) => {
  // regression: #21969 keep corrupt plan JSON in the typed read error
  it.effect("returns a typed read error for malformed stored plan JSON", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* addRolledBackRecoveryCandidate("corrupt-plan");
      const planId = PlanId.make("plan:corrupt");
      yield* sql`INSERT INTO orchestration_v2_projection_plans
        (plan_id, thread_id, node_id, kind, status, payload_json)
        VALUES (${planId}, ${threadId}, 'node:corrupt-plan', 'proposed_plan', 'active', '{broken')`;

      const failure = yield* store
        .getPlan(threadId, planId)
        .pipe(
          Effect.flip,
          Effect.ensuring(
            Effect.orDie(
              sql`DELETE FROM orchestration_v2_projection_plans WHERE plan_id = ${planId}`,
            ),
          ),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  // regression: #25157 streamed payloads are not re-parsed to read their indexed timestamps
  it.effect.each([8, 128])("indexes late IDs on %i KiB streams without parsing JSON", (size) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const key = `streamed-payload-${size}`;
      const threadId = yield* addRolledBackRecoveryCandidate(key);
      const runId = RunId.make(`run:${key}:rolled-back`);
      const createdAt = DateTime.makeUnsafe("2026-01-02T03:04:05.006Z");
      const updatedAt = DateTime.makeUnsafe("2026-01-02T03:04:06.007Z");
      const text = "x".repeat(size * 1024);
      const messageId = MessageId.make(`message:${key}`);
      const itemId = TurnItemId.make(`item:${key}`);
      const nodeId = NodeId.make(`node:${key}`);
      const providerTurnId = ProviderTurnId.make(`provider-turn:${key}`);
      const storedItem = sql`
        SELECT provider_turn_id, node_id, status FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${itemId}
      `;

      const parsedPayloads = yield* Effect.acquireUseRelease(
        Effect.sync(() => vi.spyOn(JSON, "parse")),
        (parse) =>
          Effect.gen(function* () {
            const message = {
              id: EventId.make(`event:${key}:message`),
              type: "message.updated",
              threadId,
              occurredAt: createdAt,
              payload: {
                createdBy: "agent",
                creationSource: "server",
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "assistant",
                text,
                attachments: [],
                streaming: true,
                createdAt,
                updatedAt: createdAt,
              },
            } satisfies OrchestrationV2DomainEvent;
            yield* store.apply(message);
            yield* store.apply({
              ...message,
              id: EventId.make(`event:${key}:node`),
              occurredAt: updatedAt,
              payload: { ...message.payload, nodeId, updatedAt },
            });
            const item = {
              id: EventId.make(`event:${key}:item`),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: createdAt,
              payload: {
                id: itemId,
                threadId,
                runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "assistant_message",
                status: "running",
                title: "Assistant",
                messageId,
                text,
                streaming: true,
                startedAt: createdAt,
                completedAt: null,
                updatedAt: createdAt,
              },
            } satisfies OrchestrationV2DomainEvent;
            yield* store.apply(item);
            yield* store.apply({
              ...item,
              id: EventId.make(`event:${key}:provider-turn`),
              occurredAt: updatedAt,
              payload: { ...item.payload, providerTurnId, updatedAt },
            });
            assert.deepStrictEqual(yield* storedItem, [
              { provider_turn_id: providerTurnId, node_id: null, status: "running" },
            ]);
            // Settling keeps the item's IDs, except for a node that arrives late.
            for (const [step, lateNodeId] of [
              ["settled", null],
              ["late-node", nodeId],
            ] as const) {
              yield* store.apply({
                ...item,
                id: EventId.make(`event:${key}:${step}`),
                occurredAt: updatedAt,
                payload: {
                  ...item.payload,
                  providerTurnId,
                  nodeId: lateNodeId,
                  status: "completed",
                  completedAt: updatedAt,
                  updatedAt,
                },
              });
              assert.deepStrictEqual(yield* storedItem, [
                { provider_turn_id: providerTurnId, node_id: lateNodeId, status: "completed" },
              ]);
            }
            return parse.mock.calls
              .filter(([json]) => typeof json === "string" && json.includes(text))
              .map(([json]) => (JSON.parse(json) as { readonly id: string }).id);
          }),
        (parse) => Effect.sync(() => parse.mockRestore()),
      );

      assert.deepStrictEqual(parsedPayloads, []);
      assert.deepStrictEqual(
        yield* sql`
          SELECT created_at, updated_at, node_id FROM orchestration_v2_projection_messages
          WHERE message_id = ${messageId}
        `,
        [
          {
            created_at: DateTime.formatIso(createdAt),
            updated_at: DateTime.formatIso(updatedAt),
            node_id: nodeId,
          },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT updated_at FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `,
        [{ updated_at: DateTime.formatIso(updatedAt) }],
      );
    }),
  );

  it.effect(
    "SQL recovery selects unfinished runless native subagents",
    () => runlessNativeSubagentNeedsRecovery,
  );
  it.effect(
    "snapshot reads report a deleted thread as missing",
    () => snapshotsReadDeletedThreadAsMissing,
  );
  it.effect(
    "worktree path and title lookups skip deleted threads, and can include archived ones",
    () => threadWorktreePathsIncludeArchivedOnRequest,
  );
  it.effect(
    "keeps restart-cancelled work through a stale run.updated",
    () => restartCancelledWorkSurvivesStaleRunUpdate,
  );
  it.effect(
    "resolves a guest share id through an index instead of scanning every thread",
    () => guestShareLookupUsesAnIndex,
  );
  it.effect("keeps a run's explicit queue marker through a run.updated that omits it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("explicit-queue-stale-update");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const update = (id: string, payload: typeof run) =>
        store.apply({
          id: EventId.make(`event:explicit-queue-stale-update:${id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId,
          occurredAt: now,
          payload,
        });
      yield* update("marked", { ...run, explicitQueue: true });
      yield* update("completed", { ...run, status: "completed", completedAt: now });
      const updated = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(updated?.status, "completed");
      assert.equal(updated?.explicitQueue, true);
    }),
  );
  it.effect("records restart-cancelled work without regressing a run that completed since", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("restart-cancelled-work");
      const run = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { ...run, status: "completed", completedAt: now },
      });
      const work = [{ kind: "subagent" as const, label: "Background subagent test" }];
      yield* store.apply({
        id: EventId.make("event:restart-cancelled-work:recorded"),
        type: "run.background-work-cancelled",
        threadId,
        runId: run.id,
        providerInstanceId,
        occurredAt: now,
        payload: { runId: run.id, restartCancelledBackgroundWork: work },
      });
      const recorded = (yield* store.getThreadProjection(threadId)).runs[0];
      assert.equal(recorded?.status, "completed");
      assert.deepEqual(recorded?.restartCancelledBackgroundWork, work);
      const [recovery] = (yield* store.getThreadRecords(threadId, ["runs"], {
        runIds: [run.id],
      })).runs;
      assert.equal(recovery?.status, "completed");
      assert.deepEqual(recovery?.restartCancelledBackgroundWork, work);
    }),
  );
  it.effect("record reads select subagents by id", () => subagentRecordsSelectById);
  it.effect(
    "command reads skip finished leaf nodes of finished runs",
    () => commandReadsSkipSettledLeafNodes,
  );
  it.effect("preserves stored provider usage when a terminal update omits it", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-usage-reload");
      const providerThreadId = ProviderThreadId.make("provider-thread:provider-usage-reload");
      const providerTurnId = ProviderTurnId.make("provider-turn:provider-usage-reload");
      const nodeId = NodeId.make("node:provider-usage-reload");
      const initialUsage = {
        usedTokens: 12_000,
        maxTokens: 200_000,
        inputTokens: 11_000,
        outputTokens: 1_000,
        updatedAt: "2026-08-29T12:00:00.000Z",
      } as const;
      const replacementUsage = {
        usedTokens: 18_000,
        maxTokens: 200_000,
        inputTokens: 16_000,
        outputTokens: 2_000,
        updatedAt: "2026-08-29T12:00:01.000Z",
      } as const;

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:provider-usage-reload"),
          title: "Provider usage reload",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const providerTurn = {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:running"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, tokenUsage: initialUsage },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:completed"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: { ...providerTurn, status: "completed", completedAt: now },
      });

      const reloaded = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(reloaded.providerTurns[0]?.tokenUsage, initialUsage);
      assert.strictEqual(reloaded.providerTurns[0]?.status, "completed");

      yield* projectionStore.apply({
        id: EventId.make("event:provider-usage-reload:replacement"),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          ...providerTurn,
          status: "completed",
          completedAt: now,
          tokenUsage: replacementUsage,
        },
      });

      const replaced = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(replaced.providerTurns[0]?.tokenUsage, replacementUsage);
    }),
  );

  it.effect("reads a fixed SQL turn-item window for long histories and repeated clients", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:bounded-sql-history");
      // The raw SQL edits below stand in for committed writes, which always append a thread event.
      let revision = 0;
      const committed = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        sql`INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`event:bounded-sql-history:revision:${++revision}`}, 'thread', ${threadId}, ${revision},
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )`.pipe(Effect.andThen(read));
      const historyPage = (...args: Parameters<typeof projectionStore.getThreadHistoryPage>) =>
        committed(projectionStore.getThreadHistoryPage(...args));
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:bounded-sql-history"),
          title: "Bounded SQL history",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      for (let ordinal = 1; ordinal <= 1_000; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:${ordinal}`;
        const runId = `run:bounded-sql-history:${ordinal}`;
        const message = ordinal === 1 || ordinal === 1_000;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:bounded-sql-history:${ordinal}`,
              rootNodeId: `node:bounded-sql-history:${ordinal}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              checkpointId: null,
              contextHandoffId: null,
            })}
          )
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:bounded-sql-history:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution" }),
            })}
          )
        `;
      }

      for (const ordinal of [1, 1_000]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:message:${ordinal}`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: MessageId.make(`message:bounded-sql-history:${ordinal}`),
            threadId,
            runId: RunId.make(`run:bounded-sql-history:${ordinal}`),
            nodeId: NodeId.make(`node:bounded-sql-history:${ordinal}`),
            role: "user",
            text: `Turn ${ordinal}`,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const scopeId = CheckpointScopeId.make("scope:bounded-sql-history:root");
      const baselineId = CheckpointId.make("checkpoint:bounded-sql-history:baseline");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:scope"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: {
          id: scopeId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:1000"),
          nodeId: NodeId.make("node:bounded-sql-history:1000"),
          parentScopeId: null,
          providerThreadId: null,
          kind: "root_run",
          ordinalWithinParent: 0,
          advancesAppRunCount: true,
          cwd: "/repo/worktree",
          createdAt: now,
        },
      });
      // A reused root scope can retain its original baseline on a node outside the window.
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:baseline"),
        type: "checkpoint.captured",
        threadId,
        occurredAt: now,
        payload: {
          id: baselineId,
          threadId,
          scopeId,
          runId: null,
          nodeId: NodeId.make("node:bounded-sql-history:1"),
          parentCheckpointId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/bounded-sql-history/0"),
          status: "ready",
          files: [],
          capturedAt: now,
        },
      });

      // A tracked repository's scope names the run that first changed it, here one outside the
      // window, while its newest checkpoint belongs to a run inside it.
      const repositoryScope = {
        id: CheckpointScopeId.make("scope:bounded-sql-history:repository"),
        threadId,
        runId: RunId.make("run:bounded-sql-history:1"),
        nodeId: NodeId.make("node:bounded-sql-history:1"),
        parentScopeId: scopeId,
        providerThreadId: null,
        kind: "manual" as const,
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
        cwd: "/repo/worktree/api",
        label: "api",
        repositoryPath: "/repo/worktree/api",
        createdAt: now,
      };
      const repositoryCheckpointId = CheckpointId.make("checkpoint:bounded-sql-history:repository");
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:repository-scope"),
        type: "checkpoint-scope.created",
        threadId,
        occurredAt: now,
        payload: repositoryScope,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:repository-checkpoint"),
        type: "checkpoint.captured",
        threadId,
        occurredAt: now,
        payload: {
          id: repositoryCheckpointId,
          threadId,
          scopeId: repositoryScope.id,
          runId: RunId.make("run:bounded-sql-history:1000"),
          nodeId: NodeId.make("node:bounded-sql-history:1000"),
          parentCheckpointId: null,
          ordinalWithinScope: 1_000,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/t3/bounded-sql-history/repository/1000"),
          status: "ready",
          files: [{ path: "src/main.ts", kind: "modified", additions: 1, deletions: 0 }],
          capturedAt: now,
        },
      });

      const snapshots = yield* Effect.all(
        Array.from({ length: 4 }, () =>
          projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 }),
        ),
        { concurrency: 4 },
      );
      for (const snapshot of snapshots) {
        assert.lengthOf(snapshot.projection.turnItems, 76);
        assert.lengthOf(snapshot.projection.runs, 76);
        assert.lengthOf(snapshot.projection.visibleTurnItems, 76);
        assert.strictEqual(snapshot.projection.turnItems[0]?.ordinal, 925);
        assert.strictEqual(snapshot.projection.turnItems.at(-1)?.ordinal, 1_000);
        assert.deepEqual(
          snapshot.projection.messages.map((message) => message.id),
          [MessageId.make("message:bounded-sql-history:1000")],
        );
        assert.deepEqual(
          snapshot.projection.checkpointScopes.map((scope) => scope.id),
          [scopeId, repositoryScope.id],
        );
        assert.deepEqual(snapshot.projection.checkpointScopes[1], repositoryScope);
        assert.deepEqual(
          snapshot.projection.checkpoints.map((checkpoint) => checkpoint.id),
          [repositoryCheckpointId, baselineId],
        );
      }
      const humanWindow = () =>
        projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: 77,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        });
      assert.lengthOf(
        (yield* humanWindow()).projection.turnItems,
        THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
      );
      // With the newest user turn 1,000 rows back, the window pages from inside it.
      const setNewestTurnType = (type: "command_execution" | "user_message") => sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = ${type}, payload_json = json_set(payload_json, '$.type', ${type})
        WHERE thread_id = ${threadId} AND ordinal = 1000
      `;
      yield* setNewestTurnType("command_execution");
      assert.lengthOf((yield* humanWindow()).projection.turnItems, 77);
      yield* setNewestTurnType("user_message");

      // Fewer than 75 rows still need a byte pass after materializing wire payloads.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'assistant_message', payload_json = json_set(payload_json,
          '$.type', 'assistant_message', '$.text', ${"x".repeat(40_000)},
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;
      const byteCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:71"),
        position: 70,
      });
      const bytePage = yield* historyPage(threadId, byteCursor);
      assert.isAbove(bytePage.items.length, 0);
      assert.isBelow(bytePage.items.length, 70);
      assert.isAtMost(
        Buffer.byteLength(JSON.stringify(bytePage.items), "utf8"),
        THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
      );
      const byteIds = bytePage.items.map((row) => String(row.sourceItemId));
      let byteNext = bytePage.nextCursor;
      for (let pages = 0; byteNext !== null; pages += 1) {
        assert.isBelow(pages, 70);
        const page = yield* historyPage(threadId, byteNext);
        assert.isAbove(page.items.length, 0);
        byteIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        byteNext = page.nextCursor;
      }
      assert.deepEqual(
        byteIds,
        Array.from({ length: 70 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      // Selected message reads recover ordinals for only the loaded messages, while 69
      // unloaded assistant messages remain in the thread's history.
      const firstMessageId = MessageId.make("message:bounded-sql-history:1");
      const lastMessageId = MessageId.make("message:bounded-sql-history:1000");
      const insertMessageItem = (
        suffix: string,
        itemThreadId: string,
        ordinal: number,
        messageId: string | null | undefined,
      ) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${`turn-item:bounded-sql-history:ordinal-${suffix}`}, ${itemThreadId}, NULL, NULL, NULL,
          NULL, NULL, ${ordinal}, 'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({ messageId })}
        )
      `;
      yield* insertMessageItem("duplicate", threadId, 0, lastMessageId);
      yield* insertMessageItem(
        "other-thread",
        "thread:bounded-sql-history:other",
        -1,
        firstMessageId,
      );
      yield* insertMessageItem("null-id", threadId, -2, null);
      yield* insertMessageItem("missing-id", threadId, -3, undefined);
      const absentMessageId = MessageId.make("message:bounded-sql-history:absent");
      const messageReadTrace = traceSqlStatements();
      const selected = yield* projectionStore
        .getMessagesById(threadId, [firstMessageId, lastMessageId, firstMessageId, absentMessageId])
        .pipe(Effect.withTracer(messageReadTrace.tracer));
      assert.isFalse(messageReadTrace.statements.some((query) => query.includes("turn_items")));
      assert.equal(selected.size, 2);
      assert.equal(selected.get(firstMessageId)?.id, firstMessageId);
      assert.equal(selected.get(lastMessageId)?.id, lastMessageId);
      assert.isFalse(selected.has(absentMessageId));
      assert.equal((yield* projectionStore.getMessagesById(threadId, [])).size, 0);
      assert.equal(
        (yield* projectionStore.getMessagesById(ThreadId.make("other-thread"), [firstMessageId]))
          .size,
        0,
      );
      const readMessageIds = (filter?: ProjectionStore.ProjectionRecordFilter) =>
        projectionStore
          .getThreadRecords(threadId, ["messages"], filter)
          .pipe(Effect.map(({ messages }) => messages.map((message) => message.id)));
      const canonical = yield* projectionStore.getThreadRecords(threadId, ["messages"]);
      for (const message of canonical.messages) assert.deepEqual(selected.get(message.id), message);
      assert.deepEqual(yield* readMessageIds(), [lastMessageId, firstMessageId]);
      assert.deepEqual(yield* readMessageIds({ messageRoles: ["user", "assistant"] }), [
        lastMessageId,
        firstMessageId,
      ]);
      for (const filter of [
        {
          messageIds: [
            firstMessageId,
            lastMessageId,
            MessageId.make("message:bounded-sql-history:absent"),
          ],
        },
        { messageRoles: ["user" as const] },
        {
          messageRunIds: [
            RunId.make("run:bounded-sql-history:1"),
            RunId.make("run:bounded-sql-history:1000"),
          ],
        },
      ]) {
        assert.deepEqual(yield* readMessageIds(filter), [lastMessageId, firstMessageId]);
      }
      assert.deepEqual(yield* readMessageIds({ messageIds: [] }), []);
      assert.deepEqual(yield* readMessageIds({ messageIds: [firstMessageId] }), [firstMessageId]);
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id LIKE 'turn-item:bounded-sql-history:ordinal-%'
      `;

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 70
      `;

      // A targeted page that needs more than 20 human turns must still reach its target
      // after the byte pass re-bounds it.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json,
          '$.type', 'user_message', '$.createdBy', 'user', '$.creationSource', 'web',
          '$.inputIntent', 'turn_start', '$.messageId', turn_item_id, '$.text', 'Turn',
          '$.attachments', json('[]'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;
      const targetedPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:625"),
          position: 624,
        }),
        "turn-item:bounded-sql-history:600",
      );
      assert.strictEqual(
        String(targetedPage.items[0]?.sourceItemId),
        "turn-item:bounded-sql-history:600",
      );
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 600 AND 624
      `;

      // A turn split by the row budget keeps an interrupt result's request on the same page.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:500',
          type = CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END,
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:500', '$.message', 'Stop',
            '$.type', CASE ordinal WHEN 500 THEN 'run_interrupt_request' ELSE 'run_interrupt_result' END)
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;
      const interruptPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      const interruptIds = interruptPage.items.map((row) => String(row.sourceItemId));
      assert.include(interruptIds, "turn-item:bounded-sql-history:580");
      assert.include(interruptIds, "turn-item:bounded-sql-history:500");
      assert.notInclude(interruptIds, "turn-item:bounded-sql-history:501");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal, type = 'command_execution',
          payload_json = json_set(payload_json,
            '$.runId', 'run:bounded-sql-history:' || ordinal, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal IN (500, 580)
      `;

      // A settled subagent of an old run is outside the window; its page carries its record.
      const subagentId = NodeId.make("node:bounded-sql-history:subagent");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'subagent', payload_json = json_set(payload_json,
          '$.type', 'subagent', '$.subagentId', ${subagentId}, '$.origin', 'provider_native',
          '$.driver', ${driver}, '$.providerInstanceId', ${providerInstanceId},
          '$.childThreadId', json('null'), '$.prompt', 'Look', '$.result', 'Done')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;
      yield* projectionStore.apply({
        id: EventId.make("event:bounded-sql-history:subagent"),
        type: "subagent.updated",
        threadId,
        nodeId: subagentId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: subagentId,
          threadId,
          runId: RunId.make("run:bounded-sql-history:580"),
          parentNodeId: NodeId.make("node:bounded-sql-history:580"),
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Look",
          title: "Old child",
          model: "claude-haiku-4-5-20251001",
          status: "completed",
          result: "Done",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      });
      assert.deepEqual(
        (yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 })).projection
          .subagents,
        [],
      );
      const subagentPage = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:590"),
          position: 589,
        }),
      );
      assert.deepEqual(
        subagentPage.subagents?.map((agent) => [agent.id, agent.model]),
        [[subagentId, "claude-haiku-4-5-20251001"]],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = ${subagentId}`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 580
      `;

      // Older pages and timeline pages read the rows near the page, not the whole history. A
      // full index that another read left cached gives the same page.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      const pageStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const recordPageStatements = <A, E, R>(read: Effect.Effect<A, E, R>) =>
        committed(
          read.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              pageStatements.push(statement.compile());
              return Effect.succeed(statement);
            }),
          ),
        );
      const olderCursor = encodeThreadHistoryCursor({
        snapshotSequence: 0,
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("turn-item:bounded-sql-history:990"),
        position: 989,
      });
      const ordinalsFrom = (first: number, length: number) =>
        Array.from({ length }, (_, index) => first + index);
      for (const workMode of [undefined, "deferred"] as const) {
        const read = (throughEntryId?: string) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            olderCursor,
            throughEntryId,
            false,
            workMode,
          );
        const page = yield* recordPageStatements(read());
        assert.deepEqual(
          page.items.map((row) => row.item.ordinal),
          ordinalsFrom(915, 75),
        );
        assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor!).p, 914);
        // A jump to an entry reads the full index and leaves it cached. With work, it looks for
        // inline output only in its page's runs, not in a run after its cursor.
        const scannedRuns: Array<string> = [];
        yield* read("turn-item:bounded-sql-history:950").pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            const [query, params] = statement.compile();
            if (query.includes("item.inline_work_output = 1")) scannedRuns.push(String(params[0]));
            return Effect.succeed(statement);
          }),
        );
        assert.deepEqual(
          [
            scannedRuns.length,
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:950"')),
            scannedRuns.some((runs) => runs.includes('"run:bounded-sql-history:995"')),
          ],
          workMode === undefined ? [0, false, false] : [1, true, false],
        );
        assert.deepEqual(yield* read(), page);
      }
      for (const [view, ordinals] of [
        ["activity", ordinalsFrom(902, 20)],
        ["messages", [1000]],
      ] as const) {
        const read = projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 20,
          view,
        });
        const page = yield* recordPageStatements(read);
        assert.deepEqual(
          page.items.map((row) => [row.item.ordinal, row.position]),
          ordinals.map((ordinal) => [ordinal, ordinal - 1]),
        );
        assert.strictEqual(page.totalItems, 1000);
        if (view === "messages") {
          // Finding the only message from the end must skip the work before it.
          const latest = yield* recordPageStatements(
            projectionStore.getTimelinePage(threadId, {
              view,
              beforePosition: Number.POSITIVE_INFINITY,
              limit: 20,
            }),
          );
          assert.deepEqual(latest, page);
        }
        // An attachment lookup reads the full index and leaves it cached.
        yield* projectionStore.getTimelinePage(threadId, { attachmentId: "absent", limit: 1 });
        assert.deepEqual(yield* read, page);
      }
      {
        const pagePath = "file:/history-page-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(pagePath);
        yield* sql`VACUUM INTO ${pagePath}`;
        // Only statements that count positions may grow with the history, and those read an
        // index alone. Every other statement costs the same when the rows below the page are gone.
        const countsPositions = ([query]: readonly [string, ReadonlyArray<unknown>]) =>
          /COUNT\(\*\)|OFFSET/.test(query);
        for (const [query, params] of pageStatements.filter(countsPositions)) {
          const plan = copy
            .prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail))
            .filter((detail) => detail.includes("orchestration_v2_projection_turn_items"));
          assert.isTrue(
            plan.every((detail) => detail.includes("COVERING INDEX")),
            `${query}\n${plan.join("\n")}`,
          );
        }
        const rowReads = pageStatements.filter((statement) => !countsPositions(statement));
        const rowReadSteps = () =>
          rowReads.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = rowReadSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 400",
        );
        assert.isAtMost(fullSteps, rowReadSteps() * 1.1);
      }
      // Rows that a rolled-back run hides below the page still shift every position above them.
      const setOldRunStatus = (status: "rolled_back" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 100 AND 109`;
      yield* setOldRunStatus("rolled_back");
      const shiftedPage = yield* historyPage(threadId, olderCursor);
      assert.strictEqual(decodeThreadHistoryCursor(shiftedPage.nextCursor!).p, 904);
      const shiftedTimeline = yield* committed(
        projectionStore.getTimelinePage(threadId, {
          afterPosition: 900,
          limit: 1,
          view: "activity",
        }),
      );
      assert.deepEqual(
        [shiftedTimeline.totalItems, shiftedTimeline.items[0]?.item.ordinal],
        [990, 912],
      );
      yield* setOldRunStatus("completed");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;

      const retainedRequestPlan = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        WITH selected AS (
          SELECT run_id, type
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
          ORDER BY ordinal DESC, turn_item_id DESC
          LIMIT 77
        )
        SELECT request.payload_json
        FROM orchestration_v2_projection_turn_items AS request
        WHERE request.run_id IN (
            SELECT run_id FROM selected
            WHERE type = 'run_interrupt_result' AND run_id IS NOT NULL
          )
          AND request.type = 'run_interrupt_request'
      `;
      assert.isTrue(
        retainedRequestPlan.some((row) =>
          row.detail.includes("orchestration_v2_projection_turn_items_run_ordinal_idx"),
        ),
      );

      const older = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: 76,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:925"),
      });
      assert.lengthOf(older.projection.turnItems, 76);
      assert.lengthOf(older.projection.runs, 76);
      assert.strictEqual(older.projection.turnItems[0]?.ordinal, 850);
      assert.strictEqual(older.projection.turnItems.at(-1)?.ordinal, 925);

      const itemId = TurnItemId.make("turn-item:bounded-sql-history:925");
      const stored = yield* projectionStore.getTurnItem({ threadId, itemId });
      assert.strictEqual(stored?.type === "command_execution" ? stored.output : undefined, "ok");
      assert.isNull(
        yield* projectionStore.getTurnItem({ threadId: ThreadId.make("thread:other"), itemId }),
      );

      const sqlPageLimit = THREAD_HISTORY_PAGE_POLICY.maxItems + 2;
      const initialSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      const initialPage = buildBoundedThreadProjection({
        projection: initialSnapshot.projection,
        snapshotSequence: initialSnapshot.snapshotSequence,
      });
      const loadedIds = initialPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let cursor = initialPage.historyCursor;
      let pageCount = 1;
      while (cursor !== null) {
        const anchorItemId = TurnItemId.make(decodeThreadHistoryCursor(cursor).si);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 20,
          anchorItemId,
        });
        assert.isAtMost(
          snapshot.projection.visibleTurnItems.length,
          THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        );
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        loadedIds.push(...page.items.map((row) => String(row.sourceItemId)));
        pageCount += 1;
        cursor = page.nextCursor;
      }

      assert.isAtLeast(pageCount, 3);
      assert.lengthOf(loadedIds, 1_000);
      assert.strictEqual(new Set(loadedIds).size, 1_000);
      assert.deepEqual(
        loadedIds.toSorted(
          (left, right) => Number(left.split(":").at(-1)) - Number(right.split(":").at(-1)),
        ),
        Array.from({ length: 1_000 }, (_, index) => `turn-item:bounded-sql-history:${index + 1}`),
      );

      yield* setNewestTurnType("command_execution");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}
      `;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 1000,
        payload_json = json_set(payload_json, '$.ordinal', 1000)
        WHERE thread_id = ${threadId} AND ordinal = 999`;
      const promptId = TurnItemId.make("turn-item:bounded-sql-history:1");
      const { statements: deferredStatements, tracer: deferredTracer } = traceSqlStatements();
      const deferred = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(Effect.withTracer(deferredTracer));
      const deferredQuery = deferredStatements.find((statement) =>
        statement.includes("blocked_runs AS MATERIALIZED"),
      );
      assert.isDefined(deferredQuery);
      const deferredPlan = yield* sql.unsafe<{
        readonly id: number;
        readonly parent: number;
        readonly detail: string;
      }>(`EXPLAIN QUERY PLAN ${deferredQuery}`);
      const blockedRunsPlan = deferredPlan.find((row) => row.detail === "MATERIALIZE blocked_runs");
      assert.isDefined(blockedRunsPlan);
      const blockedLookup = deferredPlan.find(
        (row) => row.parent === blockedRunsPlan!.id && row.detail.startsWith("SEARCH "),
      );
      assert.include(blockedLookup?.detail ?? "", "run_id=?");
      assert.lengthOf(deferred.projection.visibleTurnItems, 3);
      assert.strictEqual(deferred.projection.visibleTurnItems[0]?.sourceItemId, promptId);
      const anchor = deferred.projection.visibleTurnItems[1]!;
      assert.strictEqual(anchor.item.deferredWork?.itemCount, 999);
      const workIds: Array<string> = [];
      let workCursor: string | null = anchor.item.deferredWork!.cursor;
      let workPages = 0;
      for (; workCursor !== null; workPages += 1) {
        assert.isBelow(workPages, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
          threadId,
          workCursor,
          anchor.sourceItemId,
          false,
          "work",
        );
        assert.isAtMost(page.items.length, THREAD_HISTORY_PAGE_POLICY.maxItems);
        assert.strictEqual(page.hasMoreHistory, page.nextCursor !== null);
        workIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        if (page.nextCursor !== null) {
          assert.strictEqual(decodeThreadHistoryCursor(page.nextCursor).p, 1_000 - workIds.length);
        }
        workCursor = page.nextCursor;
      }
      assert.isAtLeast(workPages, 3);
      assert.deepEqual(workIds, [
        ...Array.from({ length: 997 }, (_, index) => `turn-item:bounded-sql-history:${index + 2}`),
        "turn-item:bounded-sql-history:1000",
        "turn-item:bounded-sql-history:999",
      ]);
      const secondItemId = TurnItemId.make("turn-item:bounded-sql-history:2");
      const secondItem = {
        id: secondItemId,
        threadId,
        runId: (yield* projectionStore.getTurnItem({ threadId, itemId: secondItemId }))!.runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed" as const,
        title: "command 2",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const writeSecondItem = (item: OrchestrationV2TurnItem) =>
        projectionStore.apply({
          id: EventId.make(`event:bounded-sql-history:item-2:${item.type}`),
          type: "turn-item.updated",
          threadId,
          runId: secondItem.runId ?? undefined,
          driver,
          occurredAt: now,
          payload: item,
        });
      for (const inline of [
        { toolName: "t3-code.delegate_task" },
        { toolName: "mcp__t3_code__delegate_task" },
        { toolName: "mcp__docs__search", output: { next: "Delegate-Task" } },
        { toolName: "view_image", viewedImagePath: "/repo/screenshot.png" },
        { toolName: "mcp__docs__chart", output: { [MCP_APP_OUTPUT_KEY]: { uri: "ui://chart" } } },
        { toolName: "mcp__t3-code__send_to_user" },
        // OpenCode Code Mode reports a nested send_to_user call as one `execute` item.
        { toolName: "execute", output: JSON.stringify({ sentMessage: "Draft" }) },
      ]) {
        yield* writeSecondItem({
          ...secondItem,
          type: "dynamic_tool",
          input: {},
          ...inline,
        });
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        assert.isUndefined(
          window.projection.visibleTurnItems.find((row) => row.item.ordinal === 2)?.item
            .deferredWork,
        );
        assert.strictEqual(
          window.projection.visibleTurnItems.find((row) => row.item.deferredWork)?.item.ordinal,
          3,
        );
        const newestCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:1000",
          position: 1000,
        });
        const page = yield* historyPage(threadId, newestCursor, undefined, false, "deferred");
        assert.isUndefined(page.items.find((row) => row.item.ordinal === 2)?.item.deferredWork);
        // A page that reads the full index, as a jump to an entry does, looks for inline output
        // only in its own runs.
        const pageRead = traceSqlStatements();
        yield* historyPage(
          threadId,
          newestCursor,
          "turn-item:bounded-sql-history:2",
          false,
          "deferred",
        ).pipe(Effect.withTracer(pageRead.tracer));
        const payloadScans = pageRead.statements.filter((statement) =>
          statement.includes("item.inline_work_output = 1"),
        );
        assert.lengthOf(payloadScans, 1);
        assert.include(payloadScans[0], "item.run_id IS json_extract(wanted.value, '$.id')");
      }
      // Until its run is scanned, a cursor on inline output is hidden inside a work group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 4`;
      const sharedRunId = "run:bounded-sql-history:1";
      // A work page of rows that have no run leaves their inline output out too.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      const runlessWork = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:6",
          position: 6,
          inclusive: true,
        }),
        "turn-item:bounded-sql-history:3",
        false,
        "work",
      );
      assert.deepEqual(
        runlessWork.items.map((row) => row.item.ordinal),
        [3, 5, 6],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId}
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 3 AND 6`;
      // A stale position selects from the cursor row itself, or from more than a page after it
      // once the later rows are another run's and cannot fold.
      for (const [position, laterStatus, laterRun] of [
        [0, "completed", sharedRunId],
        [999, "running", "run:bounded-sql-history:300"],
      ] as const) {
        yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = ${laterStatus},
          run_id = ${laterRun},
          payload_json = json_set(payload_json, '$.status', ${laterStatus}, '$.runId', ${laterRun})
          WHERE thread_id = ${threadId} AND ordinal >= 300`;
        const beforeInlineOutput = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:4",
            position,
          }),
          undefined,
          false,
          "deferred",
        );
        assert.deepEqual(
          beforeInlineOutput.items.map((row) => row.item.ordinal),
          [1, 2, 3],
        );
      }
      // A cursor whose row is gone falls back to its position. Inline output between the page
      // and that position can belong to a run with no other row there.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET status = CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
          run_id = CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END,
          payload_json = json_set(payload_json,
            '$.status', CASE WHEN ordinal <= 700 THEN 'running' ELSE 'completed' END,
            '$.runId', CASE WHEN ordinal <= 700 THEN 'run:bounded-sql-history:300' ELSE ${sharedRunId} END)
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'dynamic_tool',
        payload_json = json_set(payload_json, '$.type', 'dynamic_tool', '$.toolName', 't3-code.delegate_task'),
        inline_work_output = 1 WHERE thread_id = ${threadId} AND ordinal = 720`;
      const beforeMissingCursor = yield* historyPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: "turn-item:bounded-sql-history:gone",
          position: 800,
        }),
        undefined,
        false,
        "deferred",
      );
      assert.strictEqual(beforeMissingCursor.items.at(-1)?.item.ordinal, 720);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed',
        run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.status', 'completed', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal >= 100`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution'), inline_work_output = 0
        WHERE thread_id = ${threadId} AND ordinal IN (4, 720)`;
      yield* writeSecondItem({
        ...secondItem,
        type: "command_execution",
        input: "echo 2",
        output: "ok",
        exitCode: 0,
      });
      for (const [ordinal, status] of [
        [0, "completed"],
        [1, "superseded"],
        [2, "running"],
      ] as const) {
        const attempt = {
          id: `attempt:bounded-sql-history:${ordinal}`,
          runId: sharedRunId,
          attemptOrdinal: ordinal + 1,
          rootNodeId: `node:bounded-sql-history:attempt-${ordinal === 0 ? 1 : ordinal}`,
          providerInstanceId,
          providerThreadId: "provider-thread:bounded-sql-history",
          providerTurnId: null,
          reason: ordinal === 1 ? "initial" : "steering_restart",
          status,
          startedAt: nowIso,
          completedAt: status === "superseded" ? nowIso : null,
        };
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json)
          VALUES (${attempt.id}, ${threadId}, ${sharedRunId}, ${attempt.attemptOrdinal}, ${attempt.rootNodeId}, ${providerInstanceId}, ${providerInstanceId}, ${attempt.providerThreadId}, NULL, ${status}, ${encodeUnknownJsonString(attempt)})`;
      }
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET node_id = CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END,
          payload_json = json_set(payload_json, '$.nodeId', CASE WHEN ordinal < 990 AND ordinal <> 10 THEN 'node:bounded-sql-history:attempt-1' ELSE 'node:bounded-sql-history:attempt-2' END)
        WHERE thread_id = ${threadId}`;
      for (const status of ["completed", "running"]) {
        yield* sql`UPDATE orchestration_v2_projection_runs SET status = ${status},
          payload_json = json_set(payload_json, '$.status', ${status}) WHERE run_id = ${sharedRunId}`;
        const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        });
        // A superseded attempt folds the same work whether the retry has finished or is still live.
        const turnWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: "turn",
        });
        assert.deepEqual(turnWindow.projection.turnItems, window.projection.turnItems);
        const oldWork = window.projection.visibleTurnItems.find((row) => row.item.deferredWork);
        assert.strictEqual(oldWork?.item.deferredWork?.itemCount, 987);
        // A jump to an entry reads the full index, which folds the same group.
        const jump = yield* historyPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId: "turn-item:bounded-sql-history:1000",
            position: 1000,
          }),
          oldWork!.sourceItemId,
          false,
          "deferred",
        );
        assert.strictEqual(
          jump.items.find((row) => row.item.deferredWork)?.item.deferredWork?.itemCount,
          987,
        );
        let cursor: string | null = oldWork!.item.deferredWork!.cursor;
        const loaded = new Set<TurnItemId>();
        for (let pages = 0; cursor !== null; pages += 1) {
          assert.isBelow(pages, 20);
          const page: OrchestrationV2ThreadHistoryPage = yield* historyPage(
            threadId,
            cursor,
            oldWork!.sourceItemId,
            false,
            "work",
          );
          for (const row of page.items) loaded.add(row.sourceItemId);
          cursor = page.nextCursor;
        }
        assert.strictEqual(loaded.size, 987);
        assert.isFalse(loaded.has(TurnItemId.make("turn-item:bounded-sql-history:10")));
      }
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'completed',
        payload_json = json_set(payload_json, '$.status', 'completed') WHERE run_id = ${sharedRunId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET node_id = NULL,
        payload_json = json_set(payload_json, '$.nodeId', NULL) WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = NULL,
        payload_json = json_set(payload_json, '$.runId', NULL)
        WHERE thread_id = ${threadId} AND ordinal > 1 AND ordinal < 851`;
      const inlineWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(inlineWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork));
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        payload_json = json_set(payload_json, '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal = 850`;
      const deferredWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isTrue(
        deferredWindow.projection.visibleTurnItems.some(
          (row) => row.item.deferredWork?.itemCount === 151,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:1',
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:1')
        WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET ordinal = 999,
        payload_json = json_set(payload_json, '$.ordinal', 999)
        WHERE turn_item_id = 'turn-item:bounded-sql-history:999'`;
      // Work folded below the newest 502 visible rows still counts its whole group, so the
      // 100 commands after the messages stay hidden in the 398-item group.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message',
        payload_json = json_set(payload_json, '$.type', 'assistant_message', '$.text', 'Working',
          '$.messageId', turn_item_id, '$.streaming', json('false'))
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;
      const straddledWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      const straddledOrdinals = [
        ...Array.from({ length: sqlPageLimit }, (_, index) => 900 - sqlPageLimit + index),
        1000,
      ];
      assert.deepEqual(
        straddledWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      // A run that starts with work (a wake) has no segment start, so the group begins at its first item.
      const moveFirstItemToRun = (runId: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET run_id = ${runId},
          payload_json = json_set(payload_json, '$.runId', ${runId})
        WHERE thread_id = ${threadId} AND ordinal = 1`;
      yield* moveFirstItemToRun("run:bounded-sql-history:2");
      const wakeWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.deepEqual(
        wakeWindow.projection.turnItems.map((item) => item.ordinal),
        straddledOrdinals,
      );
      yield* moveFirstItemToRun(sharedRunId);
      // A failed error below the tail still blocks folding for its run. Only the SQL columns
      // change; the row sits below the window, so its payload is never decoded.
      // A steer at 100 starts a later segment, so the error sits below the scan start too.
      const setItem = (ordinal: number, type: string, status: string) => sql`
        UPDATE orchestration_v2_projection_turn_items SET type = ${type}, status = ${status}
        WHERE thread_id = ${threadId} AND ordinal = ${ordinal}`;
      yield* setItem(100, "user_message", "completed");
      yield* setItem(2, "error", "failed");
      const blockedWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.isFalse(
        blockedWindow.projection.visibleTurnItems.some((row) => row.item.deferredWork),
      );
      assert.deepEqual(
        blockedWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      yield* setItem(2, "command_execution", "completed");
      yield* setItem(100, "command_execution", "completed");
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 300 AND 899`;

      // Runless rows below a run that starts after the newest 502 visible rows stay in the window.
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET run_id = CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
          type = CASE WHEN ordinal = 991 THEN 'user_message' ELSE 'assistant_message' END,
          payload_json = CASE WHEN ordinal = 991
            THEN json_set(payload_json, '$.type', 'user_message', '$.runId', 'run:bounded-sql-history:991',
              '$.createdBy', 'user', '$.creationSource', 'web', '$.inputIntent', 'turn_start',
              '$.messageId', turn_item_id, '$.text', 'Turn 991', '$.attachments', json('[]'))
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.runId', CASE WHEN ordinal > 990 THEN 'run:bounded-sql-history:991' END,
              '$.text', 'Working', '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      const windowStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const runlessWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            windowStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      // The window read must not grow with history below the newest visible rows. VM steps are
      // deterministic; reading the whole history here cost 65% more steps.
      const copyPath = "file:/thread-window-steps?vfs=memdb";
      {
        using copy = new NodeSqlite.DatabaseSync(copyPath);
        yield* sql`VACUUM INTO ${copyPath}`;
        assert.isNotEmpty(windowStatements);
        const windowSteps = () =>
          windowStatements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const fullSteps = windowSteps();
        assert.isAbove(fullSteps, 0);
        copy.exec(
          "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND 498",
        );
        assert.isAtMost(fullSteps, windowSteps() * 1.1);
      }
      assert.deepEqual(
        runlessWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT }, (_, index) => 499 + index),
      );
      const runlessPage = buildBoundedThreadProjection({
        projection: runlessWindow.projection,
        snapshotSequence: runlessWindow.snapshotSequence,
      });
      assert.isTrue(runlessPage.hasMoreHistory);
      assert.isNotNull(runlessPage.historyCursor);
      // Limits SQLite reads differently from `tailRows` skip the tail bound and match main.
      const windowOrdinalCount = (rowLimit: number) =>
        projectionStore
          .getThreadSnapshotWindow(threadId, { rowLimit, userTurnLimit: 10, deferWork: true })
          .pipe(Effect.map((window) => window.projection.turnItems.length));
      assert.strictEqual(yield* windowOrdinalCount(502.5), THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT);
      yield* sql`UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.inputIntent', 'steer')
        WHERE thread_id = ${threadId} AND ordinal = 991`;
      assert.strictEqual(yield* windowOrdinalCount(-1), 1000);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET run_id = ${sharedRunId},
        type = 'command_execution',
        payload_json = json_set(payload_json, '$.type', 'command_execution', '$.runId', ${sharedRunId})
        WHERE thread_id = ${threadId} AND ordinal > 1`;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution', payload_json = json_set(payload_json, '$.type', 'command_execution')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      const backgroundWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
      });
      assert.lengthOf(backgroundWindow.projection.visibleTurnItems, sqlPageLimit);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message', payload_json = json_set(payload_json, '$.type', 'user_message')
        WHERE thread_id = ${threadId} AND ordinal = 1
      `;
      // A running run folds nothing, so its newest rows are the window. Reading them must not
      // walk the rest of the turn: 999 commands here, tens of thousands after a day of work.
      const setSharedRunStatus = (status: "running" | "completed") => sql`
        UPDATE orchestration_v2_projection_runs
        SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
        WHERE run_id = ${sharedRunId}`;
      yield* setSharedRunStatus("running");
      // Another thread's rows that carry this run's id must not count toward the tail.
      const foreignThreadId = "thread:bounded-sql-history:foreign";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT turn_item_id || ':foreign', ${foreignThreadId}, run_id, NULL, NULL, NULL,
          NULL, ordinal + 5000, type, status, updated_at, payload_json
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ordinal > 400`;
      const liveStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const liveWindow = yield* projectionStore
        .getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
          userTurnLimit: 10,
          deferWork: true,
        })
        .pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            liveStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
      assert.deepEqual(
        liveWindow.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 1001 - sqlPageLimit + index),
      );
      {
        const livePath = "file:/thread-window-live-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(livePath);
        yield* sql`VACUUM INTO ${livePath}`;
        const liveSteps = (statements = liveStatements) =>
          statements.reduce((steps, [query, params]) => {
            const statement = copy.prepare(query);
            statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
            return steps + statement.stat("vmStep");
          }, 0);
        const deleteOrdinals = (from: number, to: number) =>
          copy.exec(
            `DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN ${from} AND ${to}`,
          );
        // Nothing below the newest 502 rows is read to find the tail.
        const fullSteps = liveSteps();
        assert.isAbove(fullSteps, 0);
        deleteOrdinals(2, 498);
        assert.isAtMost(fullSteps, liveSteps() * 1.1);
        // The rows themselves are read only from the newest page, not from all 502.
        const rowStatements = liveStatements.filter(([query]) =>
          query.includes("retained AS MATERIALIZED"),
        );
        assert.lengthOf(rowStatements, 1);
        const pageSteps = liveSteps(rowStatements);
        deleteOrdinals(499, 900);
        assert.isAtMost(pageSteps, liveSteps(rowStatements) * 1.1);
        // The tail search reads conversation rows from their own index, not past the work rows.
        const tailSearch = liveStatements.find(([query]) => query.includes("visible_tail"));
        assert.isDefined(tailSearch);
        const plan = copy
          .prepare(`EXPLAIN QUERY PLAN ${tailSearch![0]}`)
          .all(...(tailSearch![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
          .map((row) => String(row.detail));
        assert.isTrue(
          plan.some((detail) => detail.includes("turn_items_conversation_idx")),
          plan.join("\n"),
        );
      }
      const olderLivePage = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: 10,
        deferWork: true,
        anchorItemId: TurnItemId.make("turn-item:bounded-sql-history:600"),
      });
      // Rows above the anchor must not set the tail, or the page would start above its end.
      assert.deepEqual(
        olderLivePage.projection.turnItems.map((item) => item.ordinal),
        Array.from({ length: sqlPageLimit }, (_, index) => 601 - sqlPageLimit + index),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${foreignThreadId}`;
      yield* setSharedRunStatus("completed");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET run_id = 'run:bounded-sql-history:' || ordinal,
          payload_json = json_set(payload_json, '$.runId', 'run:bounded-sql-history:' || ordinal)
        WHERE thread_id = ${threadId}
      `;
      yield* setNewestTurnType("user_message");
      // Turn-fold candidate discovery must seek ordinal >= workStart, not walk the whole thread.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message',
          payload_json = json_set(
            payload_json,
            '$.type', 'user_message',
            '$.createdBy', 'user',
            '$.creationSource', 'web',
            '$.inputIntent', 'turn_start',
            '$.messageId', turn_item_id,
            '$.text', 'Turn ' || ordinal,
            '$.attachments', json('[]')
          )
        WHERE thread_id = ${threadId} AND ordinal IN (800, 900)
      `;
      // The first run has a late item at 999. A short run like this must not pull the
      // whole history back in when there are too few prompts to bound the read.
      yield* moveFirstItemToRun("run:bounded-sql-history:999");
      // Put more than a window of folded work after the short runs. Two windows of raw
      // rows now contain less than one page of visible history. Tie the first command
      // with the prompt so a second fold by ordinal would also mark the prompt.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT turn_item_id || ':work', thread_id, 'run:bounded-sql-history:1000', ordinal + 998,
          type, status, updated_at, json_set(payload_json, '$.id', turn_item_id || ':work',
            '$.ordinal', ordinal + 998, '$.runId', 'run:bounded-sql-history:1000')
        FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND ordinal BETWEEN 2 AND 601
      `;
      for (const [userTurnLimit, discardThrough] of [
        [1, 799],
        [10, 999 - THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT],
      ] as const) {
        const turnFoldStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const foldedWindow = yield* projectionStore
          .getThreadSnapshotWindow(threadId, {
            rowLimit: sqlPageLimit,
            userTurnLimit,
            deferWork: "turn",
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              turnFoldStatements.push(statement.compile());
              return Effect.succeed(statement);
            }),
          );
        const candidateQuery = turnFoldStatements.find(([query]) =>
          query.includes("candidate_runs AS"),
        );
        assert.isDefined(candidateQuery);
        const turnFoldPath = "file:/thread-window-turn-fold-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(turnFoldPath);
        yield* sql`VACUUM INTO ${turnFoldPath}`;
        if (userTurnLimit === 1) {
          // No ANALYZE: startup deletes sqlite_stat1, and only the stat-less plan walked every row.
          const [query, params] = candidateQuery!;
          const plan = copy
            .prepare(`EXPLAIN QUERY PLAN ${query}`)
            .all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail));
          // Both readers of the runs past an ordinal range over the window index alone. Through
          // the 055 index each row scanned, folded work included, costs a table read.
          const tailQuery = turnFoldStatements.find(([text]) => text.includes("tail_runs AS"));
          assert.isDefined(tailQuery);
          const tailPlan = copy
            .prepare(`EXPLAIN QUERY PLAN ${tailQuery![0]}`)
            .all(...(tailQuery![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail));
          const windowScan =
            "USING COVERING INDEX orchestration_v2_projection_turn_items_window_ordinal_idx (thread_id=? AND ordinal>";
          // The tail has two such scans: its nonfolding rows, and the runs past them.
          for (const [scans, expected] of [
            [plan, 1],
            [tailPlan, 2],
          ] as const) {
            assert.lengthOf(
              scans.filter((detail) => detail.includes(windowScan)),
              expected,
              scans.join("\n"),
            );
            assert.isFalse(
              scans.some((detail) =>
                detail.includes("turn_items_thread_ordinal_idx (thread_id=? AND ordinal>"),
              ),
              scans.join("\n"),
            );
          }
          // The fold plan reads work rows from its index: no item or node row, and no payload.
          const foldPlanQuery = turnFoldStatements.find(([text]) =>
            text.includes("FROM json_each(?) AS wanted"),
          );
          assert.isDefined(foldPlanQuery);
          const foldPlan = copy
            .prepare(`EXPLAIN QUERY PLAN ${foldPlanQuery![0]}`)
            .all(...(foldPlanQuery![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail))
            .join("\n");
          assert.include(foldPlan, "orchestration_v2_projection_turn_items_fold_run_idx");
          assert.include(
            foldPlan,
            "USING COVERING INDEX orchestration_v2_projection_nodes_root_idx",
          );
          const foldBytecode = copy
            .prepare(`EXPLAIN ${foldPlanQuery![0]}`)
            .all(...(foldPlanQuery![1] as ReadonlyArray<NodeSqlite.SQLInputValue>));
          assert.isFalse(
            foldBytecode.some(
              (op) => typeof op.p4 === "string" && (op.p4 === "$.toolName" || op.p4 === "$.input"),
            ),
          );
          const boundedRunsQuery = turnFoldStatements.find(([text]) =>
            text.includes("SELECT payload_json FROM orchestration_v2_projection_runs"),
          );
          assert.isDefined(boundedRunsQuery);
          const boundedRunsPlan = copy
            .prepare(`EXPLAIN QUERY PLAN ${boundedRunsQuery![0]}`)
            .all(...(boundedRunsQuery![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail));
          assert.include(boundedRunsPlan[0] ?? "", "INTEGER PRIMARY KEY (rowid=?)");
          assert.isTrue(
            boundedRunsPlan.some((detail) =>
              detail.includes("orchestration_v2_projection_runs_thread_status_idx"),
            ),
            boundedRunsPlan.join("\n"),
          );
          const cohortNodesQuery = turnFoldStatements.find(([text]) =>
            text.includes("WITH RECURSIVE retained(node_id)"),
          );
          assert.isDefined(cohortNodesQuery);
          const cohortNodesPlan = copy
            .prepare(`EXPLAIN QUERY PLAN ${cohortNodesQuery![0]}`)
            .all(...(cohortNodesQuery![1] as ReadonlyArray<NodeSqlite.SQLInputValue>))
            .map((row) => String(row.detail));
          assert.isTrue(
            cohortNodesPlan.some((detail) =>
              detail.includes("orchestration_v2_projection_runs_thread_status_idx"),
            ),
            cohortNodesPlan.join("\n"),
          );
          assert.isFalse(
            cohortNodesPlan.some((detail) =>
              detail.includes("orchestration_v2_projection_runs_thread_ordinal_idx"),
            ),
            cohortNodesPlan.join("\n"),
          );
        }
        const stepsFor = ([text, values]: (typeof turnFoldStatements)[number]) => {
          const statement = copy.prepare(text);
          statement.all(...(values as ReadonlyArray<NodeSqlite.SQLInputValue>));
          return statement.stat("vmStep");
        };
        const fullSteps = stepsFor(candidateQuery!);
        assert.isAbove(fullSteps, 0);
        copy
          .prepare(
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 2 AND ?",
          )
          .run(discardThrough);
        assert.isAtMost(fullSteps, stepsFor(candidateQuery!) * 1.1);

        assert.deepEqual(
          foldedWindow.projection.turnItems
            .filter((item) => item.ordinal >= 1000)
            .map((item) => [item.type, item.ordinal, item.deferredWork?.itemCount]),
          [
            ["user_message", 1000, undefined],
            ["command_execution", 1000, 600],
            ["command_execution", 1599, undefined],
          ],
        );
        const retainedQuery = turnFoldStatements.find(([text]) =>
          text.includes("retained AS MATERIALIZED"),
        );
        assert.isDefined(retainedQuery);
        const foldedSteps = stepsFor(retainedQuery!);
        // Filtering by ID costs 26 VM steps per hidden item. Sorting and grouping
        // the same items again cost over 270.
        const hidden = copy
          .prepare(
            "DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal BETWEEN 1001 AND 1598",
          )
          .run();
        assert.isAtMost(foldedSteps - stepsFor(retainedQuery!), 40 * Number(hidden.changes));
      }
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND turn_item_id LIKE '%:work'`;
      yield* moveFirstItemToRun(sharedRunId);
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'command_execution',
          payload_json = json_remove(
            json_set(payload_json, '$.type', 'command_execution'),
            '$.inputIntent',
            '$.createdBy'
          )
        WHERE thread_id = ${threadId} AND ordinal IN (800, 900)
      `;

      const tiedIds = [
        TurnItemId.make("turn-item:bounded-sql-history:tie:b"),
        TurnItemId.make("turn-item:bounded-sql-history:tie:a"),
      ];
      for (const id of tiedIds) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT ${id}, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, 2000, type, status, updated_at,
            json_set(payload_json, '$.id', ${id}, '$.ordinal', 2000)
          FROM orchestration_v2_projection_turn_items
          WHERE turn_item_id = ${itemId}
        `;
      }
      const tied = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 3 });
      assert.deepEqual(
        tied.projection.turnItems.map((item) => item.id),
        [TurnItemId.make("turn-item:bounded-sql-history:1000"), tiedIds[1], tiedIds[0]],
      );
      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id IN ${sql.in(tiedIds)}
      `;

      const hiddenRunId = RunId.make("run:bounded-sql-history:hidden-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${hiddenRunId}, ${threadId}, 1001, 'codex', NULL, 'rolled_back', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: hiddenRunId,
            threadId,
            ordinal: 1001,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:hidden-suffix",
            rootNodeId: "node:bounded-sql-history:hidden-suffix",
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_001; ordinal <= 1_100; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:hidden:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${hiddenRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: hiddenRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "rolled back",
              input: "echo hidden",
              output: "hidden",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const hiddenSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      const hiddenSuffixPage = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: hiddenSuffixSnapshot.projection,
        snapshotSequence: hiddenSuffixSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixPage.projection.visibleTurnItems, 75);
      assert.strictEqual(hiddenSuffixPage.latestLocalTurnOrdinal, 1_100);
      assert.isTrue(hiddenSuffixPage.hasMoreHistory);
      assert.isFalse(
        hiddenSuffixPage.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":hidden:"),
        ),
      );
      const hiddenSuffixCursor = hiddenSuffixPage.historyCursor;
      assert.isNotNull(hiddenSuffixCursor);
      const hiddenSuffixAnchor = TurnItemId.make(decodeThreadHistoryCursor(hiddenSuffixCursor!).si);
      const hiddenSuffixOlderSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        anchorItemId: hiddenSuffixAnchor,
      });
      const hiddenSuffixOlderPage = selectHistoryPageFromCursor({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        items: hiddenSuffixOlderSnapshot.projection.visibleTurnItems,
        cursor: hiddenSuffixCursor!,
        snapshotSequence: hiddenSuffixOlderSnapshot.snapshotSequence,
      });
      assert.lengthOf(hiddenSuffixOlderPage.items, 75);
      assert.isTrue(hiddenSuffixOlderPage.hasMoreHistory);

      const cancelledRunId = RunId.make("run:bounded-sql-history:cancelled-suffix");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${cancelledRunId}, ${threadId}, 1002, 'codex', NULL, 'cancelled', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: cancelledRunId,
            threadId,
            ordinal: 1002,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:bounded-sql-history:cancelled-suffix",
            rootNodeId: "node:bounded-sql-history:cancelled-suffix",
            activeAttemptId: null,
            status: "cancelled",
            requestedAt: nowIso,
            startedAt: null,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      for (let ordinal = 1_101; ordinal <= 1_200; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:cancelled:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, ${ordinal},
            'user_message', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              createdBy: "user",
              creationSource: "web",
              id,
              threadId,
              runId: cancelledRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "cancelled queued message",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "user_message",
              messageId: `message:bounded-sql-history:cancelled:${ordinal}`,
              inputIntent: "queued_turn",
              text: "cancelled",
              attachments: [],
            })}
          )
        `;
      }
      const runlessQueuedId = "turn-item:bounded-sql-history:runless-queued";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${runlessQueuedId}, ${threadId}, NULL, NULL, NULL, NULL, NULL, 1201,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: runlessQueuedId,
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1201,
            status: "completed",
            title: "runless queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:runless-queued",
            inputIntent: "queued_turn",
            text: "still visible",
            attachments: [],
          })}
        )
      `;
      const laterCancelledId = "turn-item:bounded-sql-history:cancelled:1202";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${laterCancelledId}, ${threadId}, ${cancelledRunId}, NULL, NULL, NULL, NULL, 1202,
          'user_message', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            createdBy: "user",
            creationSource: "web",
            id: laterCancelledId,
            threadId,
            runId: cancelledRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1202,
            status: "completed",
            title: "later cancelled queued message",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "user_message",
            messageId: "message:bounded-sql-history:cancelled:1202",
            inputIntent: "queued_turn",
            text: "cancelled",
            attachments: [],
          })}
        )
      `;
      // A steer that fell back to the queue keeps its queued-turn item while its
      // run waits. End on cancelled for the checks below.
      for (const status of ["queued", "cancelled"] as const) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${cancelledRunId}
        `;
        const cancelledSuffixSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
          rowLimit: sqlPageLimit,
        });
        const cancelledSuffixPage = buildBoundedThreadProjection({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          projection: cancelledSuffixSnapshot.projection,
          snapshotSequence: cancelledSuffixSnapshot.snapshotSequence,
        });
        assert.strictEqual(cancelledSuffixPage.latestLocalTurnOrdinal, 1_202);
        assert.lengthOf(cancelledSuffixPage.projection.visibleTurnItems, 75);
        assert.isFalse(
          cancelledSuffixPage.projection.visibleTurnItems.some((row) =>
            String(row.sourceItemId).includes(":cancelled:"),
          ),
          status,
        );
        assert.isTrue(
          cancelledSuffixPage.projection.visibleTurnItems.some(
            (row) => row.sourceItemId === runlessQueuedId,
          ),
        );
      }

      // Recovery cancels a run that had started; its delivered queued message stays.
      const setCancelledStartedAt = (startedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = json_set(payload_json, '$.startedAt', ${startedAt})
        WHERE run_id = ${cancelledRunId}
      `;
      yield* setCancelledStartedAt(nowIso);
      const startedCancelledSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        startedCancelledSnapshot.projection.visibleTurnItems.some((row) =>
          String(row.sourceItemId).includes(":cancelled:"),
        ),
      );
      yield* setCancelledStartedAt(null);

      // A steer moves the cancelled queued message outside the window.
      const steeredItemId = "turn-item:bounded-sql-history:steered-output";
      const steeredRunId = RunId.make("run:bounded-sql-history:1000");
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${steeredItemId}, ${threadId}, ${steeredRunId}, NULL, NULL, NULL, NULL, 1203,
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: steeredItemId,
            threadId,
            runId: steeredRunId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1203,
            status: "completed",
            title: "steered output",
            input: "echo steered",
            output: "steered",
            exitCode: 0,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
          })}
        )
      `;
      const steeredSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === cancelledRunId),
      );
      const latestRunId = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )?.latestRunId;
      assert.equal(latestRunId, hiddenRunId);
      assert.isFalse(
        steeredSnapshot.projection.turnItems.some((item) => item.runId === latestRunId),
      );
      assert.isTrue(steeredSnapshot.projection.runs.some((run) => run.id === latestRunId));
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${steeredItemId}`;

      const interruptRunId = RunId.make("run:bounded-sql-history:interrupt");
      const interruptNodeId = NodeId.make("node:bounded-sql-history:interrupt");
      const interruptRequestId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-request");
      const interruptResultId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-result");
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${interruptRunId}, ${threadId}, 1003, 'codex', 'provider-thread:interrupt', 'completed',
          ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: interruptRunId,
            threadId,
            ordinal: 1003,
            providerInstanceId,
            modelSelection,
            providerThreadId: "provider-thread:interrupt",
            userMessageId: "message:interrupt",
            rootNodeId: interruptNodeId,
            activeAttemptId: "attempt:bounded-sql-history:interrupt",
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:bounded-sql-history:interrupt', ${threadId}, ${interruptRunId}, 1,
          ${interruptNodeId}, 'codex', ${providerInstanceId}, 'provider-thread:interrupt', NULL,
          'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:bounded-sql-history:interrupt",
            runId: interruptRunId,
            attemptOrdinal: 1,
            rootNodeId: interruptNodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:interrupt",
            providerTurnId: null,
            reason: "initial",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      const insertInterruptItem = (input: {
        id: TurnItemId;
        ordinal: number;
        type: "run_interrupt_request" | "run_interrupt_result";
      }) => sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${input.id}, ${threadId}, ${interruptRunId}, ${interruptNodeId}, NULL, NULL, NULL,
          ${input.ordinal}, ${input.type}, 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: input.id,
            threadId,
            runId: interruptRunId,
            nodeId: interruptNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: input.ordinal,
            status: "completed",
            title: input.type,
            message: input.type === "run_interrupt_request" ? "Stopping" : "Stopped",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: input.type,
          })}
        )
      `;
      yield* insertInterruptItem({
        id: interruptRequestId,
        ordinal: 1_201,
        type: "run_interrupt_request",
      });
      for (let ordinal = 1_202; ordinal <= 1_281; ordinal += 1) {
        const id = `turn-item:bounded-sql-history:interrupt-filler:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "filler",
              input: "echo filler",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      yield* insertInterruptItem({
        id: interruptResultId,
        ordinal: 1_282,
        type: "run_interrupt_result",
      });

      const interruptSnapshot = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
      });
      assert.isTrue(
        interruptSnapshot.projection.turnItems.some((item) => item.id === interruptRequestId),
      );
      assert.isTrue(
        interruptSnapshot.projection.visibleTurnItems.some(
          (row) => row.sourceItemId === interruptResultId,
        ),
      );

      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.createdBy', 'agent')
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      const agentPromptId = TurnItemId.make("turn-item:bounded-sql-history:interrupt-filler:1281");
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = 'user_message',
          payload_json = json_set(payload_json,
            '$.type', 'user_message', '$.inputIntent', 'turn_start',
            '$.createdBy', 'agent', '$.creationSource', 'provider',
            '$.messageId', 'message:bounded-sql-history:agent-prompt',
            '$.text', 'Continue the child task', '$.attachments', json('[]'))
        WHERE turn_item_id = ${agentPromptId}
      `;
      const agentWindow = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: sqlPageLimit,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
      });
      assert.lengthOf(
        agentWindow.projection.visibleTurnItems.filter(
          (row) => row.item.type !== "run_interrupt_request",
        ),
        sqlPageLimit,
      );
      assert.isTrue(
        agentWindow.projection.visibleTurnItems.some((row) => row.sourceItemId === agentPromptId),
      );
    }),
  );

  it.effect("keeps an open question's row in the window after the run kept working", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:open-question-window");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:open-question-window"),
          title: "Open question window",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      for (let ordinal = 10; ordinal <= 300; ordinal += 1) {
        const id = `turn-item:open-question-window:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, NULL, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `command ${ordinal}`,
              input: `echo ${ordinal}`,
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const requestId = RuntimeRequestId.make("request:open-question-window");
      const nodeId = NodeId.make("node:open-question-window");
      const itemId = TurnItemId.make("turn-item:open-question-window:question");
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:node"),
        type: "node.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: nodeId,
          threadId,
          runId: null,
          parentNodeId: null,
          rootNodeId: nodeId,
          kind: "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        },
      });
      const request = {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: now,
        resolvedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:request"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: request,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:item"),
        type: "turn-item.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: itemId,
          type: "user_input_request",
          threadId,
          runId: null,
          nodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 5,
          status: "waiting",
          title: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          requestId,
          responseMode: "message",
          questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
        },
      });

      const questionRows = (snapshot: {
        readonly projection: { readonly turnItems: ReadonlyArray<{ readonly id: string }> };
      }) => snapshot.projection.turnItems.filter((item) => item.id === itemId).length;
      const open = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(open), 1);
      const bounded = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined, maxItems: 50 },
        projection: open.projection,
        snapshotSequence: open.snapshotSequence,
      });
      assert.strictEqual(questionRows(bounded), 1);
      assert.isFalse(
        bounded.projection.visibleTurnItems.some((row) => row.sourceItemId === itemId),
      );

      yield* projectionStore.apply({
        id: EventId.make("event:open-question-window:resolved"),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: { ...request, status: "resolved", resolvedAt: now },
      });
      const answered = yield* projectionStore.getThreadSnapshotWindow(threadId, { rowLimit: 76 });
      assert.strictEqual(questionRows(answered), 0);
    }),
  );

  it.effect("pages a whole thread without re-reading its full timeline for every page", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:paged-scrollback");
      const runId = RunId.make("run:paged-scrollback");
      const itemCount = 2_100;
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, provider_thread_id, status,
          requested_at, completed_at, payload_json
        ) VALUES (
          ${runId}, ${threadId}, 1, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
          ${encodeUnknownJsonString({
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: "message:paged-scrollback",
            rootNodeId: "node:paged-scrollback",
            activeAttemptId: null,
            status: "completed",
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          })}
        )
      `;
      const itemIds = Array.from(
        { length: itemCount },
        (_, i) => `turn-item:paged-scrollback:${i}`,
      );
      for (const [ordinal, id] of itemIds.entries()) {
        const message = ordinal % 9 === 0;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            ${message ? "user_message" : "command_execution"}, 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `item ${ordinal}`,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              ...(message
                ? {
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:paged-scrollback:${ordinal}`,
                    inputIntent: "turn_start",
                    text: `Turn ${ordinal}`,
                    attachments: [],
                  }
                : { type: "command_execution", input: "echo", output: "ok", exitCode: 0 }),
            })}
          )
        `;
      }
      // An unbounded read of every turn item in the thread costs O(thread) per page, so a full
      // scrollback that repeats it on each page is quadratic in thread length.
      const wholeThreadReads = (statements: ReadonlyArray<string>) =>
        statements.filter(
          (statement) =>
            /FROM orchestration_v2_projection_turn_items(\s+AS item)?\s+WHERE (item\.)?thread_id = \?\s*(ORDER BY|$)/.test(
              statement,
            ) && !/\bLIMIT\b/.test(statement),
        ).length;
      // The absent history cursor below caches the full index. Walk the local pages first.
      const timeline = traceSqlStatements();
      const timelineIds: Array<string> = [];
      let afterPosition = -1;
      let timelinePages = 0;
      for (let hasMore = true; hasMore;) {
        const page = yield* projectionStore
          .getTimelinePage(threadId, { view: "activity", afterPosition, limit: 100 })
          .pipe(Effect.withTracer(timeline.tracer));
        timelineIds.push(...page.items.map((row) => String(row.sourceItemId)));
        afterPosition = page.items.at(-1)?.position ?? afterPosition;
        timelinePages += 1;
        hasMore = page.hasMore;
      }
      assert.deepEqual(timelineIds, itemIds);
      assert.isAtLeast(timelinePages, 4);

      // Exercise both the recent-suffix calculation and its deeper prefix fallback.
      for (const position of [0, 1, itemCount - 2, itemCount - 1]) {
        const page = yield* projectionStore.getTimelinePage(threadId, {
          view: "activity",
          itemId: TurnItemId.make(itemIds[position]!),
          limit: 1,
        });
        assert.equal(page.items[0]?.position, position);
      }

      const snapshot = yield* projectionStore.getThreadSnapshot(threadId);

      const history = traceSqlStatements();
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: itemCount,
      });
      const historyIds: Array<string> = [];
      let historyPages = 0;
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore
          .getThreadHistoryPage(threadId, cursor)
          .pipe(Effect.withTracer(history.tracer));
        historyIds.push(...page.items.map((row) => String(row.sourceItemId)));
        historyPages += 1;
        cursor = page.hasMoreHistory ? page.nextCursor : null;
      }
      assert.strictEqual(new Set(historyIds).size, itemCount);
      assert.isAtLeast(historyPages, 4);

      assert.isAtMost(
        wholeThreadReads(history.statements),
        1,
        `getThreadHistoryPage read the whole thread on each of ${historyPages} pages`,
      );
      assert.isAtMost(
        wholeThreadReads(timeline.statements),
        1,
        `getTimelinePage read the whole thread on each of ${timelinePages} pages`,
      );

      // A write to the thread a fork inherits from must reach the fork's next page.
      const forkThreadId = ThreadId.make("thread:paged-scrollback:fork");
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:fork"),
        type: "thread.created",
        threadId: forkThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: forkThreadId,
          projectId: ProjectId.make("project:paged-scrollback"),
          title: "Paged scrollback fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "fork",
            rootThreadId: threadId,
          },
          forkedFrom: { type: "run", threadId, runId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const forkPage = () =>
        projectionStore.getTimelinePage(forkThreadId, { view: "activity", limit: 1 });
      const forkTotal = (yield* forkPage()).totalItems;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal);
      yield* projectionStore.apply({
        id: EventId.make("event:paged-scrollback:late-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        driver,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:paged-scrollback:late"),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: itemCount,
          status: "completed",
          title: "late",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "command_execution",
          input: "echo",
        },
      });
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 1);

      // Another store instance's write reaches this one only through the committed thread event.
      const directId = "turn-item:paged-scrollback:direct";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${directId}, ${threadId}, ${runId}, NULL, NULL, NULL, NULL, ${itemCount + 1},
          'command_execution', 'completed', ${nowIso},
          ${encodeUnknownJsonString({
            id: directId,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: itemCount + 1,
            status: "completed",
            title: "direct",
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "command_execution",
            input: "echo",
          })}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:direct', 'thread', ${threadId}, 1,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      assert.strictEqual((yield* forkPage()).totalItems, forkTotal + 2);

      // An agent started this thread, so the snapshot folds no work. Its cursor then names a
      // command that an older page folds into the run's one work group.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET type = CASE WHEN ordinal = 0 THEN type ELSE 'assistant_message' END,
          payload_json = CASE
            WHEN ordinal = 0 THEN json_set(payload_json, '$.createdBy', 'agent')
            ELSE json_set(payload_json, '$.type', 'assistant_message',
              '$.messageId', turn_item_id, '$.streaming', json('false'))
          END
        WHERE thread_id = ${threadId} AND type = 'user_message'
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'event:paged-scrollback:agent-started', 'thread', ${threadId}, 2,
          'turn-item.updated', ${nowIso}, 'user', '{}', '{}', 2
        )
      `;
      const window = yield* projectionStore.getThreadSnapshotWindow(threadId, {
        rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: true,
      });
      const bounded = buildBoundedThreadProjection({
        projection: window.projection,
        snapshotSequence: window.snapshotSequence,
      });
      const loaded = [bounded.projection.visibleTurnItems];
      let earlier = bounded.hasMoreHistory ? bounded.historyCursor : null;
      while (earlier !== null) {
        assert.isBelow(loaded.length, 20);
        const page: OrchestrationV2ThreadHistoryPage = yield* projectionStore.getThreadHistoryPage(
          threadId,
          earlier,
          undefined,
          false,
          "deferred",
        );
        loaded.unshift(page.items);
        earlier = page.hasMoreHistory ? page.nextCursor : null;
      }
      const held = loaded.flat();
      const heldOrdinals = held.map((row) => row.item.ordinal);
      assert.deepEqual(
        heldOrdinals,
        [...new Set(heldOrdinals)].toSorted((left, right) => left - right),
      );
      const folded = held.find((row) => row.item.deferredWork !== undefined)?.item;
      assert.isAbove(folded?.deferredWork?.itemCount ?? 0, 150);
      const everyRow = yield* projectionStore.getTimelinePage(threadId, {
        view: "activity",
        limit: itemCount + 2,
      });
      // Every row is on the client, or is work that the folded row stands for.
      assert.deepEqual(
        everyRow.items
          .filter(
            ({ item }) =>
              !heldOrdinals.includes(item.ordinal) &&
              !(
                item.type === "command_execution" &&
                folded?.deferredWork !== undefined &&
                item.ordinal > folded.ordinal &&
                item.ordinal <= folded.deferredWork.lastOrdinal
              ),
          )
          .map(({ item }) => item.ordinal),
        [],
      );
    }),
  );

  it.effect("a page read from a window equals the page read from the full index", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      // Seeded, so every run builds the same threads.
      let seed = 0x5eed;
      const random = () => {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        return seed / 2 ** 32;
      };
      const chance = (probability: number) => random() < probability;
      const spans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          spans.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
      let windowReads = 0;
      let foldedGroups = 0;

      for (let round = 0; round < 5; round += 1) {
        const threadId = ThreadId.make(`thread:window-equivalence:${round}`);
        const created = {
          id: EventId.make(`event:window-equivalence:${round}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:window-equivalence"),
            title: "Window equivalence",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        } satisfies Parameters<typeof projectionStore.apply>[0];
        yield* projectionStore.apply(created);
        // The last thread puts three things below a window: a user turn under a hidden queued
        // turn, the start of a long run that folds, and the start of the run before it, which
        // has later rows among the first rows of the long run.
        const windowEdges = round === 4;
        // One run of each kind in a random order, then an active run. Every other thread has
        // one user turn and then only wake turns.
        // The fourth thread is a turn, many rolled-back rows, a late notification of that turn,
        // then 149 one-row turns. A page stops at that notification only if it counts as a turn.
        const kinds =
          round === 3
            ? ["rolled back", "late wake", ...Array.from({ length: 149 }, () => "one row")]
            : windowEdges
              ? ["short", "cancelled queued turn", "folds work", "long fold", "stopped"]
              : [
                  "rolled back",
                  "cancelled queued turn",
                  "held queued turn",
                  "replaced attempt",
                  "stopped",
                  "stopped",
                  "folds work",
                  "folds work",
                  "short",
                  "short",
                  "short",
                ]
                  .map((kind) => ({ kind, order: random() }))
                  .toSorted((left, right) => left.order - right.order)
                  .map(({ kind }) => kind);
        const agentDriven = round === 1;
        const runs: Array<unknown> = [];
        const attempts: Array<unknown> = [];
        const items: Array<unknown> = [];
        const tiedWithHidden: Array<TurnItemId> = [];
        const pageEnds: Array<string> = [];
        let ordinal = 0;
        for (const [index, kind] of [...kinds, "active"].entries()) {
          const run = index + 1;
          const runId = `run:window-equivalence:${round}:${run}`;
          const nodeId = `node:window-equivalence:${round}:${run}`;
          const status =
            kind === "active"
              ? "running"
              : kind === "rolled back"
                ? "rolled_back"
                : kind === "cancelled queued turn"
                  ? "cancelled"
                  : kind === "held queued turn"
                    ? "queued"
                    : kind === "short" && chance(0.5)
                      ? "interrupted"
                      : "completed";
          runs.push({
            id: runId,
            threadId,
            ordinal: run,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: `message:window-equivalence:${round}:${run}`,
            rootNodeId: nodeId,
            activeAttemptId: null,
            status,
            requestedAt: nowIso,
            startedAt: nowIso,
            completedAt: nowIso,
            checkpointId: null,
            contextHandoffId: null,
          });
          attempts.push({
            id: `attempt:window-equivalence:${round}:${run}`,
            runId,
            attemptOrdinal: 1,
            rootNodeId: nodeId,
            providerInstanceId,
            providerThreadId: "provider-thread:window-equivalence",
            providerTurnId: null,
            reason: "initial",
            status: kind === "replaced attempt" || chance(0.2) ? "superseded" : "completed",
            startedAt: nowIso,
            completedAt: nowIso,
          });
          // The first row after a rolled-back run shares the ordinal of that run's last row.
          let tie = kinds[index - 1] === "rolled back";
          if (tie)
            tiedWithHidden.push(
              TurnItemId.make(`turn-item:window-equivalence:${round}:${items.length}`),
            );
          const add = (type: string, fields: Record<string, unknown> = {}) => {
            if (ordinal === 0 || !(tie || chance(0.04))) ordinal += 1;
            tie = false;
            items.push({
              id: `turn-item:window-equivalence:${round}:${items.length}`,
              threadId,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type,
              ...fields,
            });
          };
          const userMessage = (inputIntent: string) =>
            add("user_message", {
              createdBy: "user",
              creationSource: "web",
              messageId: `message:window-equivalence:${round}:${items.length}`,
              inputIntent,
              text: "Turn",
              attachments: [],
            });
          const notification = () =>
            add("notification", {
              source: { kind: "system" },
              outcome: "completed",
              summary: "Wake",
            });
          const wakes =
            kind === "one row"
              ? run % 10 !== 0
              : windowEdges
                ? ["folds work", "long fold", "stopped"].includes(kind)
                : kind !== "late wake" && (agentDriven ? run > 1 : chance(0.2));
          if (round === 3 && kind === "active")
            pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
          if (wakes) notification();
          else
            userMessage(
              kind === "cancelled queued turn" || kind === "held queued turn"
                ? "queued_turn"
                : "turn_start",
            );
          // A stopped run never folds, so it is long enough for page ends to fall inside it.
          const work =
            kind === "late wake"
              ? 420 + Math.floor(random() * 40)
              : kind === "stopped"
                ? 320 + Math.floor(random() * 60)
                : kind === "folds work"
                  ? 155 + Math.floor(random() * 60)
                  : kind === "long fold"
                    ? 300
                    : kind === "one row"
                      ? 0
                      : Math.floor(random() * 30);
          for (let row = 0; row < work; row += 1) {
            // The first rows of a long fold and the work of a late wake belong to the run before.
            const owner =
              (kind === "long fold" && row < 140) || kind === "late wake"
                ? {
                    runId: `run:window-equivalence:${round}:${run - 1}`,
                    nodeId: `node:window-equivalence:${round}:${run - 1}`,
                  }
                : {};
            if (chance(0.5))
              add("command_execution", { input: "echo", output: "ok", exitCode: 0, ...owner });
            else add("reasoning", { text: "", streaming: false, ...owner });
            // A reply deep in a stopped run: a page that ends on it has enough work below it
            // to fold, and only the stop request above it says that it does not.
            const reply = kind === "stopped" && row === 200;
            if (reply) pageEnds.push(`turn-item:window-equivalence:${round}:${items.length}`);
            // With these replies, the part of a long fold in one window is too small to fold,
            // and a shown row lies below the notification of a late wake.
            const replies = kind === "long fold" || kind === "late wake";
            if (reply || (replies && row % 5 === 0) || chance(0.02))
              add("assistant_message", {
                messageId: `message:window-equivalence:${round}:${items.length}`,
                text: "Reply",
                streaming: false,
              });
            // A late wake has no other input above its turn start.
            if (chance(0.01) && kind !== "late wake") notification();
            if (chance(0.004) && !agentDriven && !windowEdges && kind !== "late wake")
              userMessage("steer");
          }
          if (kind === "late wake") notification();
          if (kind === "stopped") add("run_interrupt_request", { message: "Stop" });
          if (kind === "replaced attempt" || (kind === "stopped" && chance(0.5)))
            add("run_interrupt_result", { message: "Stopped" });
          // The timeline includes an item even if its run has not been written yet.
          if (round === 0 && kind === "active")
            add("reasoning", { runId: "run:pending", nodeId: null, text: "", streaming: false });
          if (kind === "short" && chance(0.3))
            add("error", {
              status: "failed",
              failure: { class: "unknown", message: "Failed", code: null, retryable: false },
            });
        }
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.ordinal'), 'codex',
            NULL, json_extract(value, '$.status'), ${nowIso}, ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(runs)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_run_attempts (
            attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
            provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'), 1,
            json_extract(value, '$.rootNodeId'), ${providerInstanceId}, ${providerInstanceId},
            json_extract(value, '$.providerThreadId'), NULL, json_extract(value, '$.status'), value
          FROM json_each(${encodeUnknownJsonString(attempts)})`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          )
          SELECT json_extract(value, '$.id'), ${threadId}, json_extract(value, '$.runId'),
            json_extract(value, '$.nodeId'), NULL, NULL, NULL, json_extract(value, '$.ordinal'),
            json_extract(value, '$.type'), json_extract(value, '$.status'), ${nowIso}, value
          FROM json_each(${encodeUnknownJsonString(items)})`;

        // Applying an event drops the thread's cached index, as each event of a run does, so
        // each of these reads a window.
        const requests: Array<{
          readonly read: Effect.Effect<unknown, ProjectionStore.ProjectionStoreV2Error>;
          readonly page: unknown;
        }> = [];
        const windowed = <A>(read: Effect.Effect<A, ProjectionStore.ProjectionStoreV2Error>) =>
          Effect.gen(function* () {
            yield* projectionStore.apply(created);
            spans.length = 0;
            const page = yield* read.pipe(Effect.withTracer(tracer));
            if (
              spans.includes("ProjectionStore.readTimelineWindow") ||
              spans.includes("ProjectionStore.readLocalTimelinePage")
            ) {
              windowReads += 1;
            }
            requests.push({ read, page });
            return page;
          });
        const history = (
          cursor: string,
          throughEntryId?: string,
          conversationOnly?: boolean,
          workMode?: "deferred" | "work",
        ) =>
          projectionStore.getThreadHistoryPage(
            threadId,
            cursor,
            throughEntryId,
            conversationOnly,
            workMode,
          );
        const timeline = (options: ProjectionStore.ProjectionTimelinePageOptions) =>
          projectionStore.getTimelinePage(threadId, options);

        const { totalItems } = yield* windowed(timeline({ limit: 0 }));
        const newest = (yield* windowed(
          timeline({ view: "activity", afterPosition: totalItems - 2, limit: 1 }),
        )).items[0]!;
        const firstCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: newest.sourceItemId,
          position: newest.position,
        });
        const groups = new Map<string, string>();
        for (const [conversationOnly, workMode] of [
          [false, "deferred"],
          [false, undefined],
          [true, undefined],
        ] as const) {
          for (let cursor: string | null = firstCursor; cursor !== null;) {
            const page: OrchestrationV2ThreadHistoryPage = yield* windowed(
              history(cursor, undefined, conversationOnly, workMode),
            );
            for (const { item } of page.items)
              if (item.deferredWork !== undefined) groups.set(item.id, item.deferredWork.cursor);
            cursor = page.nextCursor;
          }
        }
        for (const sourceItemId of pageEnds) {
          const cursor = encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: threadId,
            sourceItemId,
            position: 0,
          });
          yield* windowed(history(cursor, undefined, false, "deferred"));
        }
        foldedGroups += groups.size;
        for (const [anchorId, groupCursor] of groups) {
          for (let cursor: string | null = groupCursor; cursor !== null;)
            cursor = (yield* windowed(history(cursor, anchorId, false, "work"))).nextCursor;
        }
        for (const view of ["messages", "activity"] as const) {
          for (const afterPosition of [-1, Math.floor(totalItems / 3), totalItems - 5])
            yield* windowed(timeline({ view, afterPosition, limit: 20 }));
          for (const beforePosition of [
            Number.POSITIVE_INFINITY,
            Math.floor(totalItems / 3),
            totalItems - 5,
          ])
            yield* windowed(timeline({ view, beforePosition, limit: 20 }));
          yield* windowed(timeline({ view, afterPosition: 3, beforePosition: 40, limit: 20 }));
        }
        for (const itemId of [newest.sourceItemId, ...tiedWithHidden])
          yield* windowed(timeline({ itemId, limit: 1 }));

        if (round === 0) {
          const pastEnd = yield* windowed(timeline({ afterPosition: items.length, limit: 1 }));
          assert.deepEqual(pastEnd, { items: [], totalItems, hasEarlier: true, hasMore: false });
          const crossed = yield* windowed(
            timeline({ afterPosition: newest.position, beforePosition: 0, limit: 1 }),
          );
          assert.deepEqual(crossed, { ...pastEnd, hasMore: true });
          const anchored = yield* windowed(
            timeline({ itemId: newest.sourceItemId, beforePosition: newest.position, limit: 1 }),
          );
          assert.deepEqual(anchored, {
            items: [newest],
            totalItems,
            hasEarlier: false,
            hasMore: true,
          });
        }

        // An attachment lookup and a jump to an entry read the full index and leave it cached,
        // so the same requests now come from it.
        yield* timeline({ attachmentId: "absent", limit: 1 });
        yield* history(firstCursor, "absent", false, "deferred");
        spans.length = 0;
        for (const { read, page } of requests)
          assert.deepEqual(yield* read.pipe(Effect.withTracer(tracer)), page);
        assert.notInclude(spans, "ProjectionStore.readTimelineWindow");
        assert.notInclude(spans, "ProjectionStore.readLocalTimelinePage");
      }
      assert.isAtLeast(foldedGroups, 2);
      assert.isAbove(windowReads, 60);
    }),
  );

  it.effect("scopes actionable provider state to the requested bounded thread", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:bounded-provider-scope");
      const targetThreadId = ThreadId.make("thread:bounded-provider-scope:target");
      const unrelatedThreadId = ThreadId.make("thread:bounded-provider-scope:unrelated");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: String(threadId),
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      for (const threadId of [targetThreadId, unrelatedThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:thread:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
        const sessionId = ProviderSessionId.make(`provider-session:${threadId}`);
        const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:session:${threadId}`),
          type: "provider-session.attached",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: sessionId,
            driver,
            providerInstanceId,
            status: "running",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:bounded-provider-scope:provider-thread:${threadId}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: sessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }

      const snapshot = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 10,
      });

      assert.deepEqual(
        snapshot.projection.providerSessions.map((session) => session.id),
        [ProviderSessionId.make(`provider-session:${targetThreadId}`)],
      );
      assert.deepEqual(
        snapshot.projection.providerThreads.map((thread) => thread.id),
        [ProviderThreadId.make(`provider-thread:${targetThreadId}`)],
      );
    }),
  );

  it.effect("projects root provider owners into the shell in first-use order", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:provider-history");
      const threadId = ThreadId.make("thread:provider-history");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const claudeDriver = ProviderDriverKind.make("claudeAgent");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-history:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Provider history",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const providerThreads = [
        { suffix: "codex", instanceId: providerInstanceId, ownerNodeId: null, seconds: 0 },
        {
          suffix: "claude-subagent",
          instanceId: claudeInstanceId,
          ownerNodeId: NodeId.make("node:provider-history"),
          seconds: 1,
        },
        { suffix: "claude", instanceId: claudeInstanceId, ownerNodeId: null, seconds: 2 },
        { suffix: "codex-again", instanceId: providerInstanceId, ownerNodeId: null, seconds: 3 },
      ] as const;
      for (const providerThread of providerThreads) {
        const createdAt = DateTime.add(now, { seconds: providerThread.seconds });
        yield* projectionStore.apply({
          id: EventId.make(`event:provider-history:${providerThread.suffix}`),
          type: "provider-thread.updated",
          threadId,
          driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
          occurredAt: createdAt,
          payload: {
            id: ProviderThreadId.make(`provider-thread:provider-history:${providerThread.suffix}`),
            driver: providerThread.instanceId === claudeInstanceId ? claudeDriver : driver,
            providerInstanceId: providerThread.instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: providerThread.ownerNodeId,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt,
            updatedAt: createdAt,
          },
        });
      }

      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(shell?.providerInstanceHistory, [providerInstanceId, claudeInstanceId]);
    }),
  );

  it.effect("shows the native goal of the active provider thread on the shell", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:provider-goal");
      yield* projectionStore.apply({
        id: EventId.make("event:provider-goal:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:provider-goal"),
          title: "Provider goal",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const applyProviderThread = (
        suffix: string,
        goal: OrchestrationV2ProviderThread["goal"],
        seconds: number,
      ) =>
        projectionStore.apply({
          id: EventId.make(`event:provider-goal:${suffix}:${seconds}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          occurredAt: DateTime.add(now, { seconds }),
          payload: {
            id: ProviderThreadId.make(`provider-thread:provider-goal:${suffix}`),
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "idle",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            goal,
            createdAt: now,
            updatedAt: DateTime.add(now, { seconds }),
          },
        });
      const shellGoal = Effect.map(
        projectionStore.getShellSnapshot(),
        (snapshot) => snapshot.threads.find((thread) => thread.id === threadId)?.goal,
      );
      const goal = { objective: "Ship it", status: "active" as const, tokensUsed: 10 };

      yield* applyProviderThread("first", goal, 0);
      assert.deepEqual(yield* shellGoal, goal);
      yield* applyProviderThread("second", null, 1);
      assert.isNull(yield* shellGoal);
    }),
  );

  // regression: #17141 shell snapshot decoding blocked other database reads
  it.effect("reads the shell snapshot first and decodes it in a separate step", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const createThread = (threadId: ThreadId) =>
        projectionStore.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:shell-read"),
            title: "Shell read",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      const readThreadId = ThreadId.make("thread:shell-read:before");
      const laterThreadId = ThreadId.make("thread:shell-read:after");
      const shellIds = (snapshot: OrchestrationV2ThreadShellSnapshot) =>
        snapshot.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId);

      yield* createThread(readThreadId);
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.linkedPullRequest', json(${JSON.stringify({
          projectId: "project:shell-read",
          repository: "acme/project",
          number: 42,
          url: "https://github.com/acme/project/pull/42",
        })})) WHERE thread_id = ${readThreadId}`;
      const [latest] = yield* sql<{ readonly sequence: number }>`
        SELECT COALESCE(MAX(sequence), 0) AS sequence FROM orchestration_events`;
      const trace = traceSqlStatements();
      const discovery = yield* projectionStore
        .getPullRequestSnapshot({})
        .pipe(Effect.withTracer(trace.tracer));
      assert.deepEqual(
        discovery.threads
          .map((thread) => thread.id)
          .filter((id) => id === readThreadId || id === laterThreadId),
        [readThreadId],
      );
      assert.strictEqual(discovery.snapshotSequence, latest?.sequence);
      assert.strictEqual(trace.queryTransactions.length, 2);
      assert.isNotNull(trace.queryTransactions[0]);
      assert.strictEqual(new Set(trace.queryTransactions).size, 1);
      assert.isFalse(
        trace.statements.some((query) =>
          /orchestration_v2_projection_(runs|messages|turn_items|provider_threads)/.test(query),
        ),
      );
      const fullShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === readThreadId,
      )!;
      const metadata = discovery.threads.find((thread) => thread.id === readThreadId)!;
      for (const key of Object.keys(metadata) as Array<keyof typeof metadata>) {
        assert.deepEqual(metadata[key], fullShell[key]);
      }
      const narrow = yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId });
      assert.deepEqual(
        narrow.threads,
        discovery.threads.filter((thread) => thread.id === readThreadId),
      );
      const settledPayload = (settledAt: string | null, archivedAt: string | null) => sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledAt', ${settledAt}, '$.archivedAt', ${archivedAt}),
          archived_at = ${archivedAt}
        WHERE thread_id = ${readThreadId}
      `;
      yield* settledPayload(DateTime.formatIso(now), null);
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({ settled: "none" })).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* settledPayload(null, DateTime.formatIso(now));
      assert.isFalse(
        (yield* projectionStore.getPullRequestSnapshot({})).threads.some(
          (thread) => thread.id === readThreadId,
        ),
      );
      assert.strictEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads.length,
        1,
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = '2026-11-03T00:00:00.000Z' WHERE thread_id = ${readThreadId}`;
      assert.deepEqual(
        (yield* projectionStore.getPullRequestSnapshot({ threadId: readThreadId })).threads,
        [],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${readThreadId}`;
      yield* settledPayload(null, null);
      const decode = yield* sql.withTransaction(projectionStore.readShellSnapshot());
      yield* createThread(laterThreadId);

      assert.deepEqual(shellIds(yield* decode), [readThreadId]);
      assert.sameMembers(shellIds(yield* projectionStore.getShellSnapshot()), [
        readThreadId,
        laterThreadId,
      ]);

      const [stored] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${laterThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${laterThreadId}`;
      yield* setPayload("{}");
      const failure = yield* sql
        .withTransaction(projectionStore.readShellSnapshot())
        .pipe(
          Effect.flatMap(Effect.flip),
          Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))),
        );
      assert.strictEqual(failure._tag, "ProjectionStoreReadError");
    }),
  );

  it.effect("reads only the requested project's threads into a scoped shell snapshot", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId, activeThreadId, forkThreadId, otherThreadId, archivedThreadId } =
        yield* assertProjectScopedShells("sql-project-shell");

      const [stored] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${otherThreadId}
      `;
      const setPayload = (payload: string) =>
        sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${payload}
          WHERE thread_id = ${otherThreadId}`;
      yield* setPayload("{}");
      const [unscoped, scoped] = yield* Effect.all([
        projectionStore.getShellSnapshot().pipe(Effect.flip),
        projectionStore.getShellSnapshot({ projectId, location: "active" }),
      ]).pipe(Effect.ensuring(Effect.orDie(setPayload(stored!.payload_json))));
      assert.strictEqual(unscoped._tag, "ProjectionStoreReadError");
      assert.sameMembers(
        scoped.threads.map((thread) => thread.id),
        [activeThreadId, forkThreadId],
      );

      const now = DateTime.formatIso(yield* DateTime.now);
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, provider_instance_id, status, requested_at, payload_json)
        VALUES ('list-running', ${activeThreadId}, 1, ${driver}, ${providerInstanceId}, 'running', ${now}, '{}'),
               ('list-queued', ${otherThreadId}, 1, ${driver}, ${providerInstanceId}, 'queued', ${now}, '{}')`;
      const candidates = yield* projectionStore.listActiveThreads(undefined, true);
      assert.includeMembers(
        candidates.map((thread) => thread.id),
        [activeThreadId, otherThreadId],
      );
      const projectCandidates = yield* projectionStore.listActiveThreads(projectId, true);
      assert.isTrue(projectCandidates.some((thread) => thread.id === activeThreadId));
      assert.isTrue(projectCandidates.every((thread) => thread.projectId === projectId));
      assert.isFalse(projectCandidates.some((thread) => thread.id === forkThreadId));
      const ordinary = yield* projectionStore.listActiveThreads(projectId);
      assert.isTrue(ordinary.some((thread) => thread.id === forkThreadId));
      assert.isFalse(ordinary.some((thread) => thread.id === archivedThreadId));
      assert.deepEqual(
        (yield* projectionStore.listActiveThreads(projectId, false, undefined, true)).map(
          (thread) => thread.id,
        ),
        [archivedThreadId],
      );

      // A page can cut through a timestamp tie whose ids sort differently in SQLite and JS.
      const childId = ThreadId.make("thread:sql-project-shell:a-Z");
      const stepId = ThreadId.make("thread:sql-project-shell:step");
      for (const id of [childId, ThreadId.make("thread:sql-project-shell:side"), stepId]) {
        yield* projectionStore.apply(
          threadCreatedEvent(
            `event:${id}:created`,
            makeThread(id, DateTime.makeUnsafe(now), {
              projectId,
              lineage: {
                parentThreadId: activeThreadId,
                rootThreadId: activeThreadId,
                relationshipToParent: id === childId ? "subagent" : "fork",
                sideChat: id !== childId && id !== stepId,
                workflowStep: id === stepId,
              },
            }),
          ),
        );
      }
      const expected = [activeThreadId, forkThreadId, childId].sort((a, b) => b.localeCompare(a));
      for (let cursor = 0; cursor <= expected.length; cursor++) {
        const page = yield* projectionStore.listActiveThreadPage({ projectId, cursor, limit: 1 });
        assert.equal(page.total, expected.length);
        assert.deepEqual(
          page.threads.map(({ id }) => id),
          expected.slice(cursor, cursor + 1),
        );
      }
      // Later tests in this shared store expect only listed threads in awareness snapshots.
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${now} WHERE thread_id = ${stepId}`;
    }),
  );

  it.effect("reads shell runs and item counts without walking a thread's history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const { projectId } = yield* assertProjectScopedShells("sql-shell-stop-index");
      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .getShellSnapshot({ projectId, location: "active" })
        .pipe(Effect.withTracer(tracer));
      const planOf = (statement: string) =>
        sql
          .unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`)
          .pipe(Effect.map((rows) => rows.map((row) => row.detail)));

      const threadQuery = statements.find((statement) =>
        statement.includes("AS latest_run_stop_requested"),
      );
      assert.isDefined(threadQuery);
      const plan = yield* planOf(threadQuery);
      const stopRequestLookups = plan.filter((detail) => detail.startsWith("SEARCH stop_request "));
      assert.lengthOf(stopRequestLookups, 2);
      for (const lookup of stopRequestLookups) {
        assert.include(lookup, "orchestration_v2_projection_turn_items_stop_request_idx");
      }
      // The active, activity, and pending-secret lookups; walking the ordinal index instead
      // reads every run of an idle thread.
      const activeRunLookups = plan.filter(
        (detail) => detail.startsWith("SEARCH r ") && detail.includes("(thread_id=?"),
      );
      assert.lengthOf(activeRunLookups, 3);
      for (const lookup of activeRunLookups) {
        assert.include(lookup, "orchestration_v2_projection_runs_thread_status_idx");
      }
      const lastExecutedIndex = plan.findIndex((detail) =>
        detail.includes("orchestration_v2_projection_runs_last_executed_idx"),
      );
      assert.notStrictEqual(lastExecutedIndex, -1);
      // The lookup that follows the search is the sort it no longer needs.
      assert.notInclude(plan[lastExecutedIndex + 1] ?? "", "USE TEMP B-TREE");

      const countQueries = statements.filter((statement) =>
        statement.includes("orchestration_v2_projection_thread_item_counts"),
      );
      assert.isNotEmpty(countQueries);
      for (const countQuery of countQueries) {
        for (const detail of yield* planOf(countQuery)) {
          // A thread's counts read only each run's status, never its row and payload.
          if (/^SEARCH (r|run) /.test(detail)) {
            assert.include(detail, "COVERING INDEX", detail);
          }
          // A thread's item count reads one count row per hidden run, not one per run it had.
          if (detail.startsWith("SEARCH counts ")) {
            assert.include(detail, "run_key=?", detail);
          }
          if (detail.includes("orchestration_v2_projection_turn_items")) {
            // Only held input is read from the sparse index; transcript history stays unread.
            assert.include(
              detail,
              "SEARCH held USING INDEX orchestration_v2_projection_turn_items_queued_input_idx (run_id=?)",
            );
          }
        }
      }

      // Without the hint the planner walks every settled command, tool, and subagent item.
      const pendingQuery = statements.find((statement) =>
        statement.includes("AS owning_provider_instance_id"),
      );
      assert.isDefined(pendingQuery);
      const pendingPlan = yield* planOf(pendingQuery);
      assert.include(
        pendingPlan.find((detail) => detail.startsWith("SEARCH i ")) ?? "",
        "orchestration_v2_projection_turn_items_shell_pending_idx",
        pendingPlan.join("\n"),
      );
    }),
  );

  it.effect("reads a run's turn-start items by thread and run, not by walking thread history", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const threadId = ThreadId.make("thread:turn-start-items");
      const otherThreadId = ThreadId.make("thread:turn-start-items:other");
      const selectedRunId = RunId.make("run:turn-start-items:selected");
      const emptyRunId = RunId.make("run:turn-start-items:empty");
      const siblingRunId = RunId.make("run:turn-start-items:sibling");

      for (const id of [threadId, otherThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${id}:created`),
          type: "thread.created",
          threadId: id,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id,
            projectId: ProjectId.make("project:turn-start-items"),
            title: id,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      }
      for (const [ordinal, runId] of [selectedRunId, emptyRunId, siblingRunId].entries()) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs (
            run_id, thread_id, ordinal, provider, provider_thread_id, status,
            requested_at, completed_at, payload_json
          ) VALUES (
            ${runId}, ${threadId}, ${ordinal + 1}, 'codex', NULL, 'completed', ${nowIso}, ${nowIso},
            ${encodeUnknownJsonString({
              id: runId,
              threadId,
              ordinal: ordinal + 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: `message:${runId}`,
              rootNodeId: `node:${runId}`,
              activeAttemptId: null,
              status: "completed",
              requestedAt: nowIso,
              startedAt: nowIso,
              completedAt: nowIso,
              checkpointId: null,
              contextHandoffId: null,
            })}
          )
        `;
      }

      const insertItem = (
        id: string,
        itemThreadId: ThreadId,
        runId: string | null,
        ordinal: number,
      ) =>
        sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${itemThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: itemThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: id,
              input: "echo",
              output: "ok",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      const addHistory = (from: number, to: number) => sql`
        WITH RECURSIVE history(position) AS (
          SELECT ${from} UNION ALL SELECT position + 1 FROM history WHERE position < ${to}
        )
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        )
        SELECT 'item:turn-start-items:history:' || position, ${threadId},
          'run:turn-start-items:history:' || (position % 100), NULL, NULL, NULL, NULL, position,
          'command_execution', 'completed', ${nowIso},
          json_object(
            'id', 'item:turn-start-items:history:' || position,
            'threadId', ${threadId},
            'runId', 'run:turn-start-items:history:' || (position % 100),
            'nodeId', NULL, 'providerThreadId', NULL, 'providerTurnId', NULL,
            'nativeItemRef', NULL, 'parentItemId', NULL, 'ordinal', position,
            'status', 'completed', 'title', 'history', 'input', 'echo', 'output', 'ok',
            'exitCode', 0, 'startedAt', ${nowIso}, 'completedAt', ${nowIso},
            'updatedAt', ${nowIso}, 'type', 'command_execution'
          )
        FROM history
      `;

      // Twelve ordinals with two items each, inserted in reverse id order.
      const selectedIds: Array<string> = [];
      for (let slot = 1; slot <= 12; slot += 1) {
        for (const suffix of ["b", "a"]) {
          yield* insertItem(
            `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:${suffix}`,
            threadId,
            selectedRunId,
            slot * 100,
          );
        }
        selectedIds.push(
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:a`,
          `item:turn-start-items:selected:${String(slot).padStart(2, "0")}:b`,
        );
      }
      yield* insertItem("item:turn-start-items:no-run", threadId, null, 100);
      yield* insertItem("item:turn-start-items:sibling:1", threadId, siblingRunId, 100);
      yield* insertItem("item:turn-start-items:sibling:2", threadId, siblingRunId, 101);
      yield* insertItem("item:turn-start-items:other-thread:b", otherThreadId, selectedRunId, 100);
      yield* insertItem("item:turn-start-items:other-thread:a", otherThreadId, selectedRunId, 100);

      const readItems = Effect.fn("readTurnStartItems")(function* (
        readThreadId: ThreadId,
        readRunId: RunId,
      ) {
        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(readThreadId, readRunId)
          .pipe(Effect.withTracer(tracer));
        const lookups = statements.filter((statement) =>
          statement.includes("FROM orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookups, 1);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${lookups[0]}`,
          [readThreadId, readRunId],
        )).map((row) => row.detail);
        return { ids: context.turnItems.map((item) => item.id), plan };
      });

      const lookupPlans: Array<ReadonlyArray<string>> = [];
      for (const [from, to] of [
        [1, 1_000],
        [1_001, 10_000],
      ] as const) {
        yield* addHistory(from, to);
        const { ids, plan } = yield* readItems(threadId, selectedRunId);
        assert.deepEqual(ids, selectedIds);
        lookupPlans.push(plan);
      }

      assert.deepEqual((yield* readItems(threadId, emptyRunId)).ids, []);
      assert.deepEqual(
        (yield* readItems(threadId, RunId.make("run:turn-start-items:missing"))).ids,
        [],
      );
      assert.deepEqual((yield* readItems(threadId, siblingRunId)).ids, [
        "item:turn-start-items:sibling:1",
        "item:turn-start-items:sibling:2",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, selectedRunId)).ids, [
        "item:turn-start-items:other-thread:a",
        "item:turn-start-items:other-thread:b",
      ]);
      assert.deepEqual((yield* readItems(otherThreadId, siblingRunId)).ids, []);

      for (const plan of lookupPlans) {
        const lookup = plan.filter((detail) =>
          detail.includes("orchestration_v2_projection_turn_items"),
        );
        assert.lengthOf(lookup, 1);
        assert.match(
          lookup[0]!,
          /^SEARCH .*\((?:thread_id=\? AND )?run_id=\?(?: AND thread_id=\?)?\)$/,
        );
      }
    }),
  );

  it.effect(
    "a turn start reads a long thread's deferred commands, routable tasks and fork by index",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = yield* addRolledBackRecoveryCandidate("turn-start-commands");
        const runId = RunId.make("run:turn-start-commands:rolled-back");
        const created = yield* DateTime.now;
        const nowIso = DateTime.formatIso(created);
        const message = (id: string, role: "user" | "assistant", text: string, minutes: number) =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "message.updated",
            threadId,
            occurredAt: created,
            payload: {
              id: MessageId.make(id),
              threadId,
              runId: null,
              nodeId: null,
              role,
              text,
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: DateTime.add(created, { minutes }),
              updatedAt: DateTime.add(created, { minutes }),
            },
          });
        yield* message("message:turn-start-commands:rolled-back", "user", "Own prompt", 5);
        yield* message("message:turn-start-commands:compact", "user", "\u00a0 /Compact\n", 1);
        yield* message("message:turn-start-commands:goal", "user", "/goal ship it", 2);
        yield* message("message:turn-start-commands:plain", "user", "Plain prompt", 3);
        yield* message("message:turn-start-commands:later", "user", "/compact later", 4);
        yield* message("message:turn-start-commands:assistant", "assistant", "/compact", 6);

        const otherThreadId = ThreadId.make("thread:other");
        const transfer = (id: string, type: "fork" | "merge_back") =>
          projectionStore.apply({
            id: EventId.make(`event:${id}`),
            type: "context-transfer.created",
            threadId,
            occurredAt: created,
            payload: {
              id: ContextTransferId.make(id),
              type,
              sourceThreadId: otherThreadId,
              targetThreadId: threadId,
              sourcePoint: { threadId: otherThreadId },
              basePoint: null,
              sourceProviderInstanceId: providerInstanceId,
              targetProviderInstanceId: providerInstanceId,
              targetRunId: null,
              status: "pending",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: created,
              updatedAt: created,
              consumedAt: null,
            },
          });
        yield* transfer("transfer:turn-start-commands:fork", "fork");
        yield* transfer("transfer:turn-start-commands:referenced", "merge_back");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:handoff"),
          type: "context-handoff.updated",
          threadId,
          occurredAt: created,
          payload: {
            id: ContextHandoffId.make("handoff:turn-start-commands"),
            transferId: ContextTransferId.make("transfer:turn-start-commands:referenced"),
            threadId,
            targetRunId: runId,
            fromProviderThreadIds: [],
            toProviderThreadId: ProviderThreadId.make("provider-thread:turn-start-commands"),
            coveredRunOrdinals: { from: 1, to: 1 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: null,
            summaryText: "Summary",
            createdByProviderInstanceId: providerInstanceId,
            createdAt: created,
            updatedAt: created,
          },
        });
        const nativeId = NodeId.make("subagent:turn-start-commands:native");
        yield* projectionStore.apply({
          id: EventId.make("event:turn-start-commands:native"),
          type: "subagent.updated",
          threadId,
          runId,
          nodeId: nativeId,
          driver,
          providerInstanceId,
          occurredAt: created,
          payload: {
            id: nativeId,
            threadId,
            runId,
            parentNodeId: NodeId.make("node:turn-start-commands:rolled-back"),
            status: "completed",
            startedAt: created,
            completedAt: created,
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: ProviderThreadId.make("provider-thread:turn-start-commands:native"),
            childThreadId: ThreadId.make("thread:turn-start-commands:native-child"),
            nativeTaskRef: null,
            prompt: "Do the work",
            title: "native",
            model: null,
            completionDelivery: { state: "delivered", observedByRunId: null },
            result: null,
            updatedAt: created,
          },
        });
        yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at,
          payload_json
        ) VALUES
          ('subagent:turn-start-commands:delegated', ${threadId}, NULL, 'node', 'codex',
           'app_owned', 'completed', ${nowIso}, '{}'),
          ('subagent:turn-start-commands:running', ${threadId}, NULL, 'node', 'codex',
           'provider_native', 'running', ${nowIso}, '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_context_transfers (
          context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
          payload_json
        ) VALUES
          ('transfer:turn-start-commands:result', 'thread:other', ${threadId},
           'subagent_result', 'consumed', ${nowIso}, '{}'),
          ('transfer:turn-start-commands:other-fork', ${threadId}, 'thread:other',
           'fork', 'pending', ${nowIso}, '{}')
      `;

        const { statements, tracer } = traceSqlStatements();
        const context = yield* projectionStore
          .getTurnStartContext(threadId, runId)
          .pipe(Effect.withTracer(tracer));
        assert.deepEqual(
          context.messages.map((item) => item.id),
          [
            "message:turn-start-commands:compact",
            "message:turn-start-commands:goal",
            "message:turn-start-commands:later",
            "message:turn-start-commands:rolled-back",
          ],
        );
        assert.deepEqual(context.routableSubagents, [
          {
            childThreadId: ThreadId.make("thread:turn-start-commands:native-child"),
            providerThreadId: ProviderThreadId.make("provider-thread:turn-start-commands:native"),
          },
        ]);
        assert.deepEqual(
          context.contextTransfers.map((item) => item.id),
          ["transfer:turn-start-commands:fork", "transfer:turn-start-commands:referenced"],
        );

        const planOf = Effect.fn("planOf")(function* (table: string) {
          const statement = statements.find((query) =>
            query.includes(`FROM orchestration_v2_projection_${table}`),
          )!;
          const params = Array.from({ length: statement.split("?").length - 1 }, () => threadId);
          return (yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${statement}`,
            params,
          )).map((row) => row.detail);
        });
        for (const [table, index] of [
          ["messages", "orchestration_v2_projection_messages_deferred_command_idx"],
          ["subagents", "orchestration_v2_projection_subagents_routable_idx"],
          ["context_transfers", "orchestration_v2_projection_context_transfers_fork_idx"],
        ] as const) {
          const plan = yield* planOf(table);
          assert.isTrue(
            plan.some((detail) => detail.includes(index)),
            `${table}\n${plan.join("\n")}`,
          );
        }
      }),
  );

  it.effect(
    "counts each shell's own runless and live-run items, skipping rolled back and missing runs",
    () =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:shell-item-counts");
        const busyThreadId = ThreadId.make("thread:shell-item-counts:busy");
        const emptyThreadId = ThreadId.make("thread:shell-item-counts:empty");
        const otherThreadId = ThreadId.make("thread:shell-item-counts:other");
        for (const threadId of [busyThreadId, emptyThreadId, otherThreadId]) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: threadId,
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
        }
        let runWrites = 0;
        const applyRun = (
          threadId: ThreadId,
          suffix: string,
          ordinal: number,
          rolledBack: boolean,
        ) => {
          const runId = RunId.make(`run:shell-item-counts:${suffix}`);
          const rootNodeId = NodeId.make(`node:shell-item-counts:${suffix}`);
          runWrites += 1;
          return projectionStore
            .apply({
              id: EventId.make(`event:shell-item-counts:${suffix}:run:${runWrites}`),
              type: "run.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver,
              occurredAt: now,
              payload: {
                id: runId,
                threadId,
                ordinal,
                providerInstanceId,
                modelSelection,
                providerThreadId: null,
                userMessageId: MessageId.make(`message:shell-item-counts:${suffix}:user`),
                rootNodeId,
                activeAttemptId: null,
                status: rolledBack ? "rolled_back" : "completed",
                requestedAt: now,
                startedAt: now,
                completedAt: now,
                checkpointId: null,
                contextHandoffId: null,
              },
            })
            .pipe(Effect.as(runId));
        };
        let items = 0;
        let writes = 0;
        // Passing `rewrite` writes that earlier item again, possibly under another run.
        const applyItem = (threadId: ThreadId, runId: RunId | null, rewrite?: number) => {
          const ordinal = rewrite ?? (items += 1);
          writes += 1;
          return projectionStore.apply({
            id: EventId.make(`event:shell-item-counts:write:${writes}`),
            type: "turn-item.updated",
            threadId,
            ...(runId === null ? {} : { runId }),
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`turn-item:shell-item-counts:${ordinal}`),
              threadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "assistant_message",
              messageId: MessageId.make(`message:shell-item-counts:${ordinal}`),
              text: `item ${ordinal}`,
              streaming: false,
            },
          });
        };

        const completedRunId = yield* applyRun(busyThreadId, "busy-completed", 1, false);
        const rolledBackRunId = yield* applyRun(busyThreadId, "busy-rolled-back", 2, true);
        const otherRunId = yield* applyRun(otherThreadId, "other", 1, false);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, null);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, completedRunId);
        yield* applyItem(busyThreadId, rolledBackRunId);
        yield* applyItem(busyThreadId, RunId.make("run:shell-item-counts:missing"));
        yield* applyItem(otherThreadId, otherRunId);

        const snapshot = yield* projectionStore.getShellSnapshot({ projectId });
        const expected = [
          [busyThreadId, 4],
          [emptyThreadId, 0],
          [otherThreadId, 1],
        ] as const;
        for (const [threadId, itemCount] of expected) {
          const shell = yield* projectionStore.getThreadShell(threadId);
          assert.deepEqual(
            snapshot.threads.find((thread) => thread.id === threadId),
            shell ?? undefined,
          );
          assert.equal(shell?.itemCount, itemCount);
        }

        // Writing an item again keeps its count; moving it to another run moves the count.
        const itemCountOf = (threadId: ThreadId) =>
          projectionStore.getThreadShell(threadId).pipe(Effect.map((shell) => shell?.itemCount));
        yield* applyItem(busyThreadId, completedRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        yield* applyItem(busyThreadId, rolledBackRunId, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyItem(busyThreadId, null, 3);
        assert.equal(yield* itemCountOf(busyThreadId), 4);

        // A run's rollback uncounts its items, and writing the run again counts them back.
        yield* applyRun(busyThreadId, "busy-completed", 1, true);
        assert.equal(yield* itemCountOf(busyThreadId), 3);
        yield* applyRun(busyThreadId, "busy-completed", 1, false);
        assert.equal(yield* itemCountOf(busyThreadId), 4);
        // Items written before their run exist count once it does.
        const lateRunId = RunId.make("run:shell-item-counts:late");
        yield* applyItem(otherThreadId, lateRunId);
        assert.equal(yield* itemCountOf(otherThreadId), 1);
        yield* applyRun(otherThreadId, "late", 2, false);
        assert.equal(yield* itemCountOf(otherThreadId), 2);
      }),
  );

  it.effect("does not treat visited or marked-unread state as thread activity", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const visitedOccurredAt = DateTime.add(createdAt, { seconds: 1 });
      const markedUnreadOccurredAt = DateTime.add(createdAt, { seconds: 2 });
      const threadId = ThreadId.make("thread:projection-read-state");
      const projectId = ProjectId.make("project:projection-read-state");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Projection read state",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:visited"),
        type: "thread.visited",
        threadId,
        occurredAt: visitedOccurredAt,
        payload: { ...thread, lastVisitedAt: createdAt },
      });

      const visited = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(visited.thread.lastVisitedAt, createdAt);
      assert.deepEqual(visited.thread.updatedAt, createdAt);

      yield* projectionStore.apply({
        id: EventId.make("event:projection-read-state:marked-unread"),
        type: "thread.marked-unread",
        threadId,
        occurredAt: markedUnreadOccurredAt,
        payload: thread,
      });

      const markedUnread = yield* projectionStore.getThreadProjection(threadId);
      assert.isNull(markedUnread.thread.lastVisitedAt);
      assert.deepEqual(markedUnread.thread.updatedAt, createdAt);
    }),
  );

  it.effect("dates thread activity by a run event and leaves the rest of the thread alone", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const createdAt = yield* DateTime.now;
      const runOccurredAt = DateTime.add(createdAt, { seconds: 5 });
      const threadId = ThreadId.make("thread:projection-activity");
      const runId = RunId.make("run:projection-activity");
      const rootNodeId = NodeId.make("node:projection-activity");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:projection-activity"),
        title: "Projection activity",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: "feature/activity",
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt,
        updatedAt: createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: createdAt,
        deletedAt: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-activity:created"),
        type: "thread.created",
        threadId,
        occurredAt: createdAt,
        payload: thread,
      });
      const created = (yield* projectionStore.getThreadProjection(threadId)).thread;

      const { statements, tracer } = traceSqlStatements();
      yield* projectionStore
        .apply({
          id: EventId.make("event:projection-activity:run-created"),
          type: "run.created",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: runOccurredAt,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make("message:projection-activity"),
            rootNodeId,
            activeAttemptId: null,
            status: "running" as const,
            requestedAt: runOccurredAt,
            startedAt: runOccurredAt,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        })
        .pipe(Effect.withTracer(tracer));
      assert.isEmpty(
        statements.filter(
          (statement) =>
            /^\s*SELECT/i.test(statement) &&
            statement.includes("orchestration_v2_projection_threads"),
        ),
      );

      const active = (yield* projectionStore.getThreadProjection(threadId)).thread;
      assert.deepEqual(active, { ...created, updatedAt: runOccurredAt });
      const shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (candidate) => candidate.id === threadId,
      );
      assert.deepEqual(shell?.updatedAt, runOccurredAt);
    }),
  );

  it.effect("preserves delegated completion ownership across stale run and task updates", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 1 });
      const threadId = ThreadId.make("thread:projection-delegated-completion");
      const projectId = ProjectId.make("project:projection-delegated-completion");
      const runId = RunId.make("run:projection-delegated-completion");
      const rootNodeId = NodeId.make("node:projection-delegated-completion-root");
      const taskId = NodeId.make("node:projection-delegated-completion-task");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Delegated completion projection",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-delegated-completion"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        delegatedCompletion: {
          disposition: "stopped" as const,
          nextGeneration: 2,
          delivery: null,
        },
      };
      const task = {
        id: taskId,
        threadId,
        runId,
        parentNodeId: rootNodeId,
        origin: "app_owned" as const,
        createdBy: "agent" as const,
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Inspect the stop barrier.",
        title: null,
        model: null,
        completionWake: "always" as const,
        completionDelivery: {
          state: "disposed" as const,
          observedByRunId: null,
        },
        status: "running" as const,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: run,
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: task,
      });

      const output = { value: { verdict: "merge" }, submittedAt: "2026-11-11T00:00:00.000Z" };
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:output"),
        type: "run.output-submitted",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: now,
        payload: { runId, output },
      });

      // Lifecycle writers hold the run as it was when the turn started.
      const { delegatedCompletion: _delegatedCompletion, ...staleRun } = run;
      const { completionDelivery: _completionDelivery, ...staleTask } = task;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-run"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleRun,
          // An earlier submission, read before the latest one landed.
          output: { value: { verdict: "fix-first" }, submittedAt: "2026-11-10T00:00:00.000Z" },
          status: "interrupted",
          completedAt: later,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-delegated-completion:stale-task"),
        type: "subagent.updated",
        threadId,
        runId,
        nodeId: taskId,
        driver,
        providerInstanceId,
        occurredAt: later,
        payload: {
          ...staleTask,
          status: "interrupted",
          completedAt: later,
          updatedAt: later,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);
      assert.deepEqual(projection.runs[0]?.delegatedCompletion, run.delegatedCompletion);
      assert.deepEqual(projection.runs[0]?.output, output);
      assert.deepEqual(projection.subagents[0]?.completionDelivery, task.completionDelivery);
      assert.deepEqual(
        (yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
          omitSettledSubagents: true,
        })).subagents,
        [],
      );
    }),
  );

  it.effect.each([
    ["T3 Code's idle compaction", "agent", "server", undefined, true, "/compact"],
    ["compacting on return", "user", "web", "onReturn", true, "/compact"],
    ["a typed /compact", "user", "mobile", undefined, false, "/compact"],
    ["a normalized idle command", "agent", "server", undefined, true, " \t\u00a0/COMPACT\u3000\n"],
    ["an ordinary prompt with idle metadata", "user", "web", "onReturn", false, "Continue"],
  ] as const)(
    "keeps the shell on the user's last turn only during %s",
    ([name, createdBy, creationSource, idleCompaction, silent, text]) =>
      Effect.gen(function* () {
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const key = name.replaceAll(/\W+/g, "-");
        const threadId = ThreadId.make(`thread:projection-shell-silent:${key}`);
        const runId = RunId.make(`run:projection-shell-silent:${key}`);
        const messageId = MessageId.make(`message:projection-shell-silent:${key}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:projection-shell-silent"),
            title: "Idle compaction",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:message`),
          type: "message.updated",
          threadId,
          occurredAt: now,
          payload: {
            createdBy,
            creationSource,
            ...(idleCompaction === undefined ? {} : { idleCompaction }),
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:run`),
          type: "run.created",
          threadId,
          runId,
          nodeId: NodeId.make(`node:projection-shell-silent:${key}`),
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: messageId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        const presented = Effect.gen(function* () {
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          );
          const memoryShell = ProjectionStore.threadShellFromProjection(
            yield* projectionStore.getThreadProjection(threadId),
          );
          return [sqlShell, memoryShell].map((shell) => ({
            latestRunId: shell?.latestRunId ?? null,
            activityRunStatus: shell?.activityRunStatus ?? null,
            activeRunId: shell?.activeRunId ?? null,
            latestUserMessageAt: shell?.latestUserMessageAt != null,
          }));
        });
        const visible = {
          latestRunId: runId,
          activityRunStatus: "running" as const,
          activeRunId: runId,
          latestUserMessageAt: true,
        };
        const hidden = {
          latestRunId: null,
          activityRunStatus: null,
          activeRunId: null,
          latestUserMessageAt: false,
        };
        assert.deepStrictEqual(yield* presented, [
          silent ? hidden : visible,
          silent ? hidden : visible,
        ]);

        // A follow-up removed before it started stays latest unless a visible run outlives it.
        const removedRunId = RunId.make(`run:projection-shell-silent:${key}:removed`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:removed`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...(yield* projectionStore.getThreadProjection(threadId)).runs[0]!,
            id: removedRunId,
            ordinal: 2,
            userMessageId: MessageId.make(`message:projection-shell-silent:${key}:removed`),
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        });
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          silent ? [removedRunId, removedRunId] : [runId, runId],
        );

        // A run that fails outright, e.g. on a provider error, needs the user too.
        const running = (yield* projectionStore.getThreadProjection(threadId)).runs[0]!;
        const setRunStatus = (status: "failed" | "running") =>
          projectionStore.apply({
            id: EventId.make(`event:projection-shell-silent:${key}:run-${status}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...running, status, completedAt: status === "failed" ? now : null },
          });
        yield* setRunStatus("failed");
        assert.deepStrictEqual(
          (yield* presented).map((shell) => shell.latestRunId),
          [runId, runId],
        );
        yield* setRunStatus("running");

        // Claude can finish the run successfully even when its /compact failed.
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-silent:${key}:failure`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:projection-shell-silent:${key}:compaction`),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "compaction",
            driver,
            status: "failed",
            title: "Context compaction failed",
            summary: "Not enough messages to compact.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        // A failure needs the user, so it surfaces even though its prompt stays hidden.
        assert.deepStrictEqual(
          yield* presented,
          [visible, visible].map((shell) =>
            silent ? { ...shell, latestUserMessageAt: false } : shell,
          ),
        );
      }),
  );

  it.effect("only exposes interruptible runs through the shell activeRunId", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-shell-interruptible");
      const projectId = ProjectId.make("project:projection-shell-interruptible");
      const runId = RunId.make("run:projection-shell-interruptible");
      const rootNodeId = NodeId.make("node:projection-shell-interruptible");
      const run = {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make("message:projection-shell-interruptible"),
        rootNodeId,
        activeAttemptId: null,
        status: "running" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:thread"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Interruptible shell run",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:running"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: run,
      });

      let shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "running");
      assert.equal(shell?.activeRunId, runId);
      assert.equal(
        shell?.latestRunRequestedAt && DateTime.toEpochMillis(shell.latestRunRequestedAt),
        DateTime.toEpochMillis(now),
      );
      assert.equal(
        shell?.latestRunStartedAt && DateTime.toEpochMillis(shell.latestRunStartedAt),
        DateTime.toEpochMillis(now),
      );
      assert.isNull(shell?.latestRunCompletedAt);

      const requestId = RuntimeRequestId.make("request:projection-shell-question");
      for (const [responseCapability, blocking] of [
        [{ type: "message" }, false],
        [{ type: "live", providerSessionId: ProviderSessionId.make("session:question") }, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shell-question:${responseCapability.type}`),
          type: "runtime-request.updated",
          threadId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId: rootNodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability,
            createdAt: now,
            resolvedAt: null,
          },
        });
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
          (row) => row.id === threadId,
        )!;
        yield* assertShellIndexCoversShells();
        for (const questionShell of [
          sqlShell,
          ProjectionStore.threadShellFromProjection(projection),
        ]) {
          assert.equal(questionShell.activeRunId, runId);
          assert.deepEqual(questionShell.pendingRuntimeRequest, {
            id: requestId,
            kind: "user_input",
            createdAt: now,
            blocking,
          });
        }
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:waiting"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: { ...run, status: "waiting" },
      });

      shell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.equal(shell?.status, "waiting");
      assert.isNull(shell?.activeRunId);
      const later = DateTime.add(now, { hours: 1 });
      for (const status of ["queued", "cancelled"] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:clock:newer:${status}`),
          type: "run.updated",
          threadId,
          occurredAt: later,
          payload: {
            ...run,
            id: RunId.make("run:clock:newer"),
            ordinal: 2,
            status,
            requestedAt: later,
            startedAt: null,
            completedAt: status === "cancelled" ? later : null,
          },
        });
        for (const activityStatus of ["preparing", "running", "waiting", "completed"] as const) {
          yield* projectionStore.apply({
            id: EventId.make(`event:clock:${status}:${activityStatus}`),
            type: "run.updated",
            threadId,
            occurredAt: later,
            payload: {
              ...run,
              status: activityStatus,
              startedAt: activityStatus === "preparing" ? null : now,
              completedAt: activityStatus === "completed" ? later : null,
            },
          });
          const projection = yield* projectionStore.getThreadProjection(threadId);
          const sqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
            (row) => row.id === threadId,
          )!;
          const memoryShell = ProjectionStore.threadShellFromProjection(projection);
          const expected = activityStatus === "completed" ? null : DateTime.toEpochMillis(now);
          const timestamp = (value: DateTime.Utc | null | undefined) =>
            value == null ? null : DateTime.toEpochMillis(value);
          assert.equal(sqlShell.activityRunStatus, memoryShell.activityRunStatus);
          assert.equal(timestamp(sqlShell.activityRunStartedAt), expected);
          assert.equal(timestamp(memoryShell.activityRunStartedAt), expected);
          // A queued message steered or removed before it started never ran, so the run that did presents.
          for (const shell of [sqlShell, memoryShell]) {
            assert.equal(shell.latestRunId, status === "cancelled" ? runId : "run:clock:newer");
          }
        }
      }
      // Removing a message after the earlier run ended leaves the cancelled run as the latest.
      yield* projectionStore.apply({
        id: EventId.make("event:clock:ended-before-cancel"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      const endedBeforeCancelProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [
        (yield* projectionStore.getShellSnapshot()).threads.find((row) => row.id === threadId)!,
        ProjectionStore.threadShellFromProjection(endedBeforeCancelProjection),
      ]) {
        assert.equal(shell.latestRunId, "run:clock:newer");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:clock:newer:held"),
        type: "run.updated",
        threadId,
        occurredAt: later,
        payload: {
          ...run,
          id: RunId.make("run:clock:newer"),
          ordinal: 2,
          status: "queued",
          queueHeld: true,
          requestedAt: later,
          startedAt: null,
          completedAt: null,
        },
      });
      const heldProjection = yield* projectionStore.getThreadProjection(threadId);
      const heldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const heldShell of [
        heldSqlShell,
        ProjectionStore.threadShellFromProjection(heldProjection),
      ]) {
        assert.equal(heldShell.latestRunId, runId);
        assert.equal(heldShell.status, "completed");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:held-first"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: { ...run, status: "queued", queueHeld: true, startedAt: null, completedAt: null },
      });
      const onlyHeldProjection = yield* projectionStore.getThreadProjection(threadId);
      const onlyHeldSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const onlyHeldShell of [
        onlyHeldSqlShell,
        ProjectionStore.threadShellFromProjection(onlyHeldProjection),
      ]) {
        assert.isNull(onlyHeldShell.latestRunId);
        assert.equal(onlyHeldShell.status, "idle");
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shell-interruptible:wake"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: later,
        payload: {
          ...run,
          status: "running",
          requestedAt: later,
          startedAt: later,
          workStartedAt: now,
        },
      });
      const wakeProjection = yield* projectionStore.getThreadProjection(threadId);
      const wakeSqlShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      for (const wakeShell of [
        wakeSqlShell,
        ProjectionStore.threadShellFromProjection(wakeProjection),
      ]) {
        assert.equal(
          wakeShell.activityRunStartedAt && DateTime.toEpochMillis(wakeShell.activityRunStartedAt),
          DateTime.toEpochMillis(now),
        );
      }
    }),
  );

  it.effect("selects only threads with runtime state that needs recovery", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const settledThreadId = ThreadId.make("thread:recovery-candidates:settled");
      const runningThreadId = ThreadId.make("thread:recovery-candidates:running");
      const memberThreadId = ThreadId.make("thread:recovery-candidates:member");
      const childThreadId = ThreadId.make("thread:recovery-candidates:child");
      const rolledBackThreadId = yield* addRolledBackRecoveryCandidate("recovery-candidates");
      const orphanedThreadId = yield* addOrphanedRecoveryCandidate("recovery-candidates");
      const projectId = ProjectId.make("project:recovery-candidates");
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Recovery candidate",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });

      for (const threadId of [settledThreadId, runningThreadId, memberThreadId, childThreadId]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: makeThread(threadId),
        });
      }

      const runId = RunId.make("run:recovery-candidates:running");
      const rootNodeId = NodeId.make("node:recovery-candidates:running");
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:run-created"),
        type: "run.created",
        threadId: runningThreadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId: runningThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:recovery-candidates:running"),
          rootNodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const memberId = NodeId.make("node:recovery-candidates:member");
      const childRootNodeId = NodeId.make("node:recovery-candidates:child-root");
      const nativeTaskRef = { driver, nativeId: "workflow:agent:1", strength: "strong" as const };
      const memberNode = {
        id: memberId,
        threadId: memberThreadId,
        runId: null,
        parentNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        rootNodeId: NodeId.make("node:recovery-candidates:coordinator-root"),
        kind: "subagent" as const,
        status: "running" as const,
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: nativeTaskRef,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      };
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: memberId,
          threadId: memberThreadId,
          runId: null,
          parentNodeId: memberNode.parentNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId,
          nativeTaskRef,
          prompt: "Do the work",
          title: "Member",
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      });
      for (const [threadId, node] of [
        [memberThreadId, memberNode],
        [
          childThreadId,
          {
            ...memberNode,
            id: childRootNodeId,
            threadId: childThreadId,
            parentNodeId: null,
            rootNodeId: childRootNodeId,
            kind: "root_turn" as const,
          },
        ],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:recovery-candidates:node:${node.id}`),
          type: "node.updated",
          threadId,
          nodeId: node.id,
          driver,
          occurredAt: now,
          payload: node,
        });
      }

      const recoveryThreadIds = yield* projectionStore.getRecoveryThreadIds("runtime");
      assert.include(recoveryThreadIds, runningThreadId);
      assert.include(recoveryThreadIds, orphanedThreadId);
      assert.include(recoveryThreadIds, memberThreadId);
      assert.include(recoveryThreadIds, childThreadId);
      assert.notInclude(recoveryThreadIds, settledThreadId);
      assert.notInclude(recoveryThreadIds, rolledBackThreadId);
      const memberRecovery = yield* projectionStore.getRuntimeRecoveryProjection(memberThreadId);
      const childRecovery = yield* projectionStore.getRuntimeRecoveryProjection(childThreadId);
      assert.deepEqual(
        memberRecovery.subagents.map((subagent) => subagent.id),
        [memberId],
      );
      assert.deepEqual(
        memberRecovery.nodes.map((node) => node.id),
        [memberId],
      );
      assert.deepEqual(
        childRecovery.nodes.map((node) => node.id),
        [childRootNodeId],
      );
      yield* projectionStore.apply({
        id: EventId.make("event:recovery-candidates:member-cancelled"),
        type: "subagent.updated",
        threadId: memberThreadId,
        nodeId: memberId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...memberRecovery.subagents[0]!,
          status: "cancelled",
          completedAt: now,
          updatedAt: now,
        },
      });
      assert.include(yield* projectionStore.getRecoveryThreadIds("runtime"), childThreadId);
    }),
  );

  it.effect("projects only the latest failed root turn's limit into SQL and memory shells", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* addRolledBackRecoveryCandidate("limit-shell");
      const otherThreadId = yield* addRolledBackRecoveryCandidate("other-limit-shell");
      const original = (yield* store.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const limitItem = {
        id: TurnItemId.make("limit-shell:error"),
        threadId,
        runId: original.id,
        nodeId: original.rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "failed" as const,
        title: "Usage limit reached",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "error" as const,
        failure: {
          class: "usage_limit" as const,
          message: "Plan limit reached.",
          resetAt: "2099-01-01T00:00:00.000Z",
          code: "usageLimitExceeded",
          retryable: null,
        },
      };
      const applyRun = (status: typeof original.status, rootNodeId = original.rootNodeId) =>
        store.apply({
          id: EventId.make(`event:limit-shell:run:${status}:${rootNodeId}`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...original, rootNodeId, status },
        });
      const assertSummary = Effect.fnUntraced(function* (
        lastError: string | null,
        lastErrorClass: string | null,
      ) {
        const projection = yield* store.getThreadProjection(threadId);
        const memoryShell = ProjectionStore.threadShellFromProjection(projection);
        const shells = yield* store.getShellSnapshot();
        const sqlShell = shells.threads.find((row) => row.id === threadId)!;
        for (const shell of [memoryShell, sqlShell]) {
          assert.equal(shell.lastError, lastError);
          assert.equal(shell.lastErrorClass, lastErrorClass);
          assert.equal(
            shell.usageLimitResetAt,
            lastErrorClass === "usage_limit" ? "2099-01-01T00:00:00.000Z" : null,
          );
        }
        assert.isNull(shells.threads.find((row) => row.id === otherThreadId)!.lastErrorClass);
        const candidates = yield* store.getLimitRecoveryCandidates({
          now,
          autoResume: true,
          snooze: false,
        });
        const candidate = candidates.find((row) => row.id === threadId);
        if (lastErrorClass === "usage_limit") {
          assert.deepEqual(candidate, {
            id: sqlShell.id,
            status: sqlShell.status,
            lastErrorClass: sqlShell.lastErrorClass,
            usageLimitResetAt: sqlShell.usageLimitResetAt,
            latestRunId: sqlShell.latestRunId,
            latestRunCompletedAt: sqlShell.latestRunCompletedAt,
            updatedAt: sqlShell.updatedAt,
            archivedAt: sqlShell.archivedAt,
            settledOverride: sqlShell.settledOverride,
            pendingRuntimeRequest: null,
            limitRecovery: sqlShell.limitRecovery,
            snoozedUntil: sqlShell.snoozedUntil,
          });
        } else assert.isUndefined(candidate);
        assert.isUndefined(candidates.find((row) => row.id === otherThreadId));
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: limitItem,
      });
      yield* applyRun("failed");
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedRunId = RunId.make("run:limit-shell:queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:queued"),
        type: "run.created",
        threadId,
        runId: queuedRunId,
        nodeId: NodeId.make("node:limit-shell:queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: queuedRunId,
          ordinal: original.ordinal + 1,
          rootNodeId: NodeId.make("node:limit-shell:queued"),
          userMessageId: MessageId.make("message:limit-shell:queued"),
          status: "queued",
          startedAt: null,
          completedAt: null,
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const queuedProjection = yield* store.getThreadProjection(threadId);
      const queuedMemoryShell = ProjectionStore.threadShellFromProjection(queuedProjection);
      const queuedSqlShell = (yield* store.getShellSnapshot()).threads.find(
        (row) => row.id === threadId,
      )!;
      assert.equal(queuedMemoryShell.status, "failed");
      assert.equal(queuedMemoryShell.latestRunId, original.id);
      assert.equal(queuedSqlShell.status, "failed");
      assert.equal(queuedSqlShell.latestRunId, original.id);
      assert.equal(queuedProjection.runs.find((run) => run.id === queuedRunId)?.status, "queued");
      const cancelledRunId = RunId.make("run:limit-shell:cancelled-queued");
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued"),
        type: "run.created",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: cancelledRunId,
          ordinal: original.ordinal + 2,
          rootNodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          userMessageId: MessageId.make("message:limit-shell:cancelled-queued"),
          status: "cancelled",
          startedAt: null,
          completedAt: now,
        },
      });
      yield* store.apply({
        id: EventId.make("event:limit-shell:cancelled-queued-message"),
        type: "turn-item.updated",
        threadId,
        runId: cancelledRunId,
        nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: TurnItemId.make("limit-shell:cancelled-queued-message"),
          threadId,
          runId: cancelledRunId,
          nodeId: NodeId.make("node:limit-shell:cancelled-queued"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 3,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: MessageId.make("message:limit-shell:cancelled-queued"),
          inputIntent: "turn_start",
          text: "cancelled before the provider started",
          attachments: [],
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const aheadRunId = RunId.make("run:limit-shell:ran-ahead");
      yield* store.apply({
        id: EventId.make("event:limit-shell:ran-ahead"),
        type: "run.created",
        threadId,
        runId: aheadRunId,
        nodeId: NodeId.make("node:limit-shell:ran-ahead"),
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          ...original,
          id: aheadRunId,
          ordinal: original.ordinal + 3,
          rootNodeId: NodeId.make("node:limit-shell:ran-ahead"),
          userMessageId: MessageId.make("message:limit-shell:ran-ahead"),
          status: "completed",
          startedAt: DateTime.subtract(now, { minutes: 10 }),
          completedAt: DateTime.subtract(now, { minutes: 5 }),
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${aheadRunId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${queuedRunId}`;
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = ${cancelledRunId}`;
      const [originalRow] = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
      const limitThread = (yield* store.getThreadProjection(threadId)).thread;
      for (const archivedAt of [now, null]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:archived:${archivedAt !== null}`),
          type: archivedAt === null ? "thread.unarchived" : "thread.archived",
          threadId,
          occurredAt: now,
          payload: { ...limitThread, archivedAt },
        });
        assert.strictEqual(
          (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).some(
            (row) => row.id === threadId,
          ),
          archivedAt === null,
        );
      }
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.settledOverride', 'settled')
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${DateTime.formatIso(now)} WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = NULL WHERE thread_id = ${threadId}`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, ordinal, type, status, updated_at, payload_json)
        VALUES ('limit-shell:malformed-error', ${threadId}, ${original.id}, ${original.rootNodeId},
          99, 'error', 'failed', '2999-01-01T00:00:00.000Z', '{broken')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'limit-shell:malformed-error'`;
      const recoveryOptions = { now, autoResume: false, snooze: false };
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates(recoveryOptions)).find(
          (row) => row.id === threadId,
        ),
      );
      const reset = DateTime.makeUnsafe(limitItem.failure.resetAt);
      const recovery = {
        runId: original.id,
        resetAt: limitItem.failure.resetAt,
        autoResume: true,
        requestId: CommandId.make("recovery:choice"),
      };
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.limitRecovery', json(${encodeUnknownJsonString(recovery)}))
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, autoResume: true })).find(
          (row) => row.id === threadId,
        ),
      );
      const wakeTrace = traceSqlStatements();
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(now).pipe(Effect.withTracer(wakeTrace.tracer)),
        DateTime.toEpochMillis(reset),
      );
      const wakeQuery = wakeTrace.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_threads"),
      );
      assert.isDefined(wakeQuery);
      const wakePlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${wakeQuery}`,
        [DateTime.formatIso(now), DateTime.formatIso(now)],
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.include(wakePlan, "orchestration_v2_projection_threads_limit_recovery_wake_idx");
      const wakeBytecode = yield* sql.unsafe<{ readonly p4: string | null }>(
        `EXPLAIN ${wakeQuery}`,
        [DateTime.formatIso(now), DateTime.formatIso(now)],
      );
      assert.isFalse(
        wakeBytecode.some(
          (op) => typeof op.p4 === "string" && op.p4.includes("$.limitRecovery.resetAt"),
        ),
      );
      assert.isNull(yield* store.getLimitRecoveryWakeAt(reset));
      const due = (yield* store.getLimitRecoveryCandidates({
        ...recoveryOptions,
        now: reset,
      })).find((row) => row.id === threadId)!;
      assert.deepEqual(due.limitRecovery, recovery);
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests
        (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json)
        VALUES ('limit-shell:pending-request', ${threadId}, ${original.rootNodeId}, 'approval', 'pending', ${DateTime.formatIso(now)}, '{}')`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      yield* sql`DELETE FROM orchestration_v2_projection_runtime_requests WHERE runtime_request_id = 'limit-shell:pending-request'`;
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', ${DateTime.formatIso(DateTime.add(reset, { minutes: 1 }))})
        WHERE thread_id = ${threadId}`;
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({ ...recoveryOptions, now: reset })).find(
          (row) => row.id === threadId,
        ),
      );
      assert.strictEqual(
        yield* store.getLimitRecoveryWakeAt(reset),
        DateTime.toEpochMillis(DateTime.add(reset, { minutes: 1 })),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.snoozedUntil', NULL, '$.limitRecovery.autoResume', json('false'))
        WHERE thread_id = ${threadId}`;
      assert.isNull(yield* store.getLimitRecoveryWakeAt(now));
      assert.isUndefined(
        (yield* store.getLimitRecoveryCandidates({
          ...recoveryOptions,
          now: reset,
          autoResume: true,
        })).find((row) => row.id === threadId),
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = ${originalRow!.payload_json} WHERE thread_id = ${threadId}`;
      const session = {
        id: ProviderSessionId.make("session:limit-shell:shared"),
        driver,
        providerInstanceId,
        status: "ready" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      for (const boundThreadId of [threadId, otherThreadId]) {
        yield* store.apply({
          id: EventId.make(`event:limit-shell:bind:${boundThreadId}`),
          type: "provider-session.attached",
          threadId: boundThreadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-failed"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: { ...session, status: "error", lastError: "Provider process exited." },
      });
      yield* assertSummary("Provider process exited.", null);
      yield* store.apply({
        id: EventId.make("event:limit-shell:session-recovered"),
        type: "provider-session.updated",
        threadId,
        occurredAt: now,
        payload: session,
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:child-error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:child-error"),
          nodeId: NodeId.make("child-node"),
          ordinal: 3,
          failure: { ...limitItem.failure, class: "provider_error", message: "Child failed." },
        },
      });
      yield* assertSummary("Plan limit reached.", "usage_limit");
      yield* store.apply({
        id: EventId.make("event:limit-shell:replacement"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...limitItem,
          id: TurnItemId.make("limit-shell:replacement"),
          ordinal: 4,
          failure: { ...limitItem.failure, class: "provider_error", message: "Provider failed." },
        },
      });
      yield* assertSummary("Provider failed.", "provider_error");
      for (const status of [
        "running",
        "completed",
        "interrupted",
        "cancelled",
        "rolled_back",
      ] as const) {
        yield* applyRun(status);
        yield* assertSummary(null, null);
      }
      yield* applyRun("failed", NodeId.make("new-attempt-root"));
      yield* assertSummary(null, null);
    }),
  );

  it.effect("does not freshly arm limit recovery for a subagent of a put-away parent", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
      type ParentState = "settled" | "archived" | "deleted" | null;
      const threadPayload = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        ({
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:settled-parent-limit"),
          title: "Settled parent limit recovery",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId,
            relationshipToParent: parentThreadId === null ? null : "subagent",
            rootThreadId: parentThreadId ?? threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: state === "archived" ? now : null,
          settledOverride: state === "settled" ? ("settled" as const) : null,
          settledAt: state === "settled" ? now : null,
          lastVisitedAt: null,
          deletedAt: state === "deleted" ? now : null,
        }) as const;
      const createThread = (
        threadId: ThreadId,
        parentThreadId: ThreadId | null,
        state: ParentState,
      ) =>
        store.apply({
          id: EventId.make(`event:${threadId}:created`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: threadPayload(threadId, parentThreadId, state),
        });
      const addLimitedChild = Effect.fnUntraced(function* (name: string, parentState: ParentState) {
        const parentId = ThreadId.make(`thread:settled-parent-limit:${name}:parent`);
        const childId = ThreadId.make(`thread:settled-parent-limit:${name}:child`);
        const runId = RunId.make(`run:settled-parent-limit:${name}`);
        const rootNodeId = NodeId.make(`node:settled-parent-limit:${name}`);
        yield* createThread(parentId, null, parentState);
        yield* createThread(childId, parentId, null);
        const run = {
          id: runId,
          threadId: childId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:settled-parent-limit:${name}`),
          rootNodeId,
          activeAttemptId: null,
          status: "failed" as const,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        };
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:run`),
          type: "run.created",
          threadId: childId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: run,
        });
        yield* store.apply({
          id: EventId.make(`event:settled-parent-limit:${name}:error`),
          type: "turn-item.updated",
          threadId: childId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:settled-parent-limit:${name}:error`),
            threadId: childId,
            runId,
            nodeId: rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "failed",
            title: "Usage limit reached",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "usage_limit",
              message: "Plan limit reached.",
              resetAt,
              code: "usageLimitExceeded",
              retryable: null,
            },
          },
        });
        return childId;
      });
      const settledParentChild = yield* addLimitedChild("settled", "settled");
      const archivedParentChild = yield* addLimitedChild("archived", "archived");
      const deletedParentChild = yield* addLimitedChild("deleted", "deleted");
      const activeParentChild = yield* addLimitedChild("active", null);
      const children = [
        settledParentChild,
        archivedParentChild,
        deletedParentChild,
        activeParentChild,
      ];
      for (const options of [
        { now, autoResume: true, snooze: false },
        { now, autoResume: false, snooze: true },
      ]) {
        const armed = (yield* store.getLimitRecoveryCandidates(options))
          .filter((row) => children.includes(row.id))
          .filter(
            (row) =>
              limitRecoveryCommand(
                row,
                options.autoResume,
                DateTime.toEpochMillis(now),
                options.snooze,
              )?.type === "thread.metadata.update",
          )
          .map((row) => row.id);
        assert.deepEqual(
          armed,
          [activeParentChild],
          `only the child of the open parent is armed (${JSON.stringify(options)})`,
        );
      }
      // A recovery armed before the parent settled still resumes at its reset.
      yield* store.apply({
        id: EventId.make("event:settled-parent-limit:settled:armed"),
        type: "thread.metadata-updated",
        threadId: settledParentChild,
        occurredAt: now,
        payload: {
          ...threadPayload(
            settledParentChild,
            ThreadId.make("thread:settled-parent-limit:settled:parent"),
            null,
          ),
          limitRecovery: {
            runId: RunId.make("run:settled-parent-limit:settled"),
            resetAt,
            autoResume: true,
          },
        },
      });
      const afterReset = DateTime.add(now, { hours: 2 });
      const resumed = (yield* store.getLimitRecoveryCandidates({
        now: afterReset,
        autoResume: true,
        snooze: false,
      })).find((row) => row.id === settledParentChild);
      assert.isDefined(resumed);
      assert.isTrue(
        limitRecoveryCommand(
          resumed,
          true,
          DateTime.toEpochMillis(afterReset),
          false,
        )?.commandId.startsWith("limit-resume:"),
      );
    }),
  );

  it.effect("projects one shared provider session into multiple thread bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-shared-provider-session");
      const firstThreadId = ThreadId.make("thread:projection-shared-provider-session:first");
      const secondThreadId = ThreadId.make("thread:projection-shared-provider-session:second");
      const providerSessionId = ProviderSessionId.make(
        "provider-session:projection-shared-provider-session",
      );
      const makeThread = (threadId: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId,
        title: "Shared provider session",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: threadId,
        },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const session = {
        id: providerSessionId,
        driver,
        providerInstanceId,
        status: "error" as const,
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: "provider process exited",
      };

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-thread"),
        type: "thread.created",
        threadId: firstThreadId,
        occurredAt: now,
        payload: makeThread(firstThreadId),
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:second-thread"),
        type: "thread.created",
        threadId: secondThreadId,
        occurredAt: now,
        payload: makeThread(secondThreadId),
      });
      for (const [threadId, suffix] of [
        [firstThreadId, "first"],
        [secondThreadId, "second"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-shared-provider-session:${suffix}-binding`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: session,
        });
      }

      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions.map(
          (value) => value.id,
        ),
        [providerSessionId],
      );
      assert.deepEqual(
        (yield* projectionStore.getShellSnapshot()).threads
          .filter((thread) => thread.id === firstThreadId || thread.id === secondThreadId)
          .map((thread) => ({
            id: thread.id,
            lastError: thread.lastError,
          })),
        [
          { id: firstThreadId, lastError: "provider process exited" },
          { id: secondThreadId, lastError: "provider process exited" },
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-shared-provider-session:first-detached"),
        type: "provider-session.detached",
        threadId: firstThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now },
      });

      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(firstThreadId)).providerSessions,
        0,
      );
      assert.lengthOf(
        (yield* projectionStore.getThreadProjection(secondThreadId)).providerSessions,
        1,
      );
    }),
  );

  it.effect("looks up a thread's last provider error through its own session bindings", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { minutes: 1 });
      const projectId = ProjectId.make("project:projection-session-error-lookup");
      const attachErroredSession = Effect.fnUntraced(function* (
        name: string,
        lastError: string,
        updatedAt: DateTime.Utc,
      ) {
        const threadId = ThreadId.make(`thread:projection-session-error-lookup:${name}`);
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:thread`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: name,
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-session-error-lookup:${name}:session`),
          type: "provider-session.attached",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: updatedAt,
          payload: {
            id: ProviderSessionId.make(`provider-session:projection-session-error-lookup:${name}`),
            driver,
            providerInstanceId,
            status: "error",
            cwd: "/workspace",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: updatedAt,
            updatedAt,
            lastError,
          },
        });
        return threadId;
      });

      const failure = {
        class: "usage_limit" as const,
        message: "Plan limit reached.",
        resetAt: "2099-01-01T00:00:00.000Z",
        code: "usageLimitExceeded",
        retryable: null,
      };
      const threadId = yield* attachErroredSession("own", failure.message, now);
      const runId = RunId.make("run:projection-session-error-lookup:own");
      const rootNodeId = NodeId.make("node:projection-session-error-lookup:own");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-session-error-lookup:own"),
          rootNodeId,
          activeAttemptId: null,
          status: "failed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-session-error-lookup:own:error"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("projection-session-error-lookup:own:error"),
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "failed",
          title: "Usage limit reached",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "error",
          failure,
        },
      });
      for (let index = 0; index < 24; index++) {
        yield* attachErroredSession(`other-${index}`, "other session failed", later);
      }

      const { statements, tracer } = traceSqlStatements();
      const shell = yield* projectionStore.getShellSnapshot().pipe(Effect.withTracer(tracer));
      assert.equal(
        shell.threads.find((thread) => thread.id === threadId)?.lastError,
        failure.message,
      );
      const candidates = yield* projectionStore
        .getLimitRecoveryCandidates({ now, autoResume: true, snooze: false })
        .pipe(Effect.withTracer(tracer));
      const candidate = candidates.find((row) => row.id === threadId);
      assert.isDefined(candidate);
      assert.include(candidate, {
        status: "failed",
        lastErrorClass: "usage_limit",
        usageLimitResetAt: failure.resetAt,
        latestRunId: runId,
      });

      for (const marker of ["AS blocking_failure_payload_json", "AS failure_payload_json"]) {
        const statement = statements.find((query) => query.includes(marker));
        assert.isDefined(statement, marker);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        if (marker === "AS failure_payload_json") {
          assert.include(
            plan.join("\n"),
            "orchestration_v2_projection_turn_items_usage_limit_idx",
            marker,
          );
        }
        const bindingLookup = plan.findIndex((detail) => detail.startsWith("SEARCH binding "));
        const sessionLookup = plan.findIndex((detail) => detail.startsWith("SEARCH session "));
        assert.isAtLeast(bindingLookup, 0, marker);
        assert.include(
          plan[bindingLookup],
          "orchestration_v2_projection_provider_session_bindings_thread_idx (thread_id=?)",
        );
        assert.isAbove(sessionLookup, bindingLookup, marker);
        assert.include(plan[sessionLookup], "(provider_session_id=?)");
        const errorLookups = plan.filter(
          (detail) =>
            /^SEARCH (?:item|error) /.test(detail) && !detail.includes("(turn_item_id=?)"),
        );
        // Limit recovery also reads the errors of up to three refused continuations.
        assert.lengthOf(errorLookups, marker.includes("blocking") ? 2 : 4, marker);
        for (const errorLookup of errorLookups) {
          assert.include(errorLookup, "turn_items_failed_error_idx");
          assert.include(errorLookup, "(thread_id=? AND run_id=? AND node_id=?)");
        }
      }
    }),
  );

  it.effect("selects the latest waiting secret only from active runs", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const suffix = "shell-pending-secret";
      const threadId = yield* addRolledBackRecoveryCandidate(suffix);
      const runId = RunId.make(`run:${suffix}:rolled-back`);
      const nodeId = NodeId.make(`node:${suffix}:rolled-back`);
      const now = yield* DateTime.now;
      const addSecret = (id: string, ordinal: number, status: "waiting" | "completed") =>
        projectionStore.apply({
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(id),
            threadId,
            runId,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status,
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: DateTime.add(now, { seconds: ordinal }),
            type: "secret_request",
            label: "Test credential",
            reason: "Test pending input",
            secretStatus: status === "waiting" ? "pending" : "saved",
          },
        });
      yield* addSecret("secret:a", 2, "waiting");
      yield* addSecret("secret:b", 3, "waiting");
      yield* addSecret("secret:c", 4, "completed");

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET status = 'running', payload_json = json_set(payload_json, '$.status', 'running')
        WHERE run_id = ${runId}
      `;
      yield* assertShellIndexCoversShells();
      const secretOnlyShell = (yield* projectionStore.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      const secretOnlyProjection = yield* projectionStore.getThreadProjection(threadId);
      for (const shell of [
        secretOnlyShell,
        ProjectionStore.threadShellFromProjection(secretOnlyProjection),
      ]) {
        assert.equal(shell?.pendingRuntimeRequest?.id, "secret:b");
        assert.isTrue(shell?.pendingRuntimeRequest?.blocking);
        assert.isTrue(shell?.pendingRuntimeRequest?.userOnly);
      }

      const requestId = RuntimeRequestId.make(`request:${suffix}:async`);
      yield* projectionStore.apply({
        id: EventId.make(`event:${suffix}:async`),
        type: "runtime-request.updated",
        threadId,
        runId,
        nodeId,
        driver,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: DateTime.subtract(now, { seconds: 1 }),
          resolvedAt: null,
        },
      });

      for (const responseCapability of [
        { type: "live", providerSessionId: ProviderSessionId.make("session:pending-secret") },
        { type: "message" },
      ] as const) {
        for (const fresh of [true, false]) {
          yield* projectionStore.apply({
            id: EventId.make("event:" + suffix + ":fresh-" + fresh),
            type: "runtime-request.updated",
            threadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload: {
              id: requestId,
              nodeId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability,
              createdAt: fresh
                ? DateTime.add(now, { seconds: 5 })
                : DateTime.subtract(now, { seconds: 1 }),
              resolvedAt: null,
            },
          });
          for (const shell of [
            (yield* projectionStore.getShellSnapshot()).threads.find(
              (thread) => thread.id === threadId,
            ),
            ProjectionStore.threadShellFromProjection(
              yield* projectionStore.getThreadProjection(threadId),
            ),
          ]) {
            assert.equal(shell?.pendingRuntimeRequest?.id, fresh ? requestId : "secret:b");
          }
        }
      }

      for (const status of [
        "preparing",
        "starting",
        "running",
        "waiting",
        "completed",
        "rolled_back",
      ]) {
        yield* sql`
          UPDATE orchestration_v2_projection_runs
          SET status = ${status}, payload_json = json_set(payload_json, '$.status', ${status})
          WHERE run_id = ${runId}
        `;
        const shell = yield* projectionStore.getShellSnapshot();
        const thread = shell.threads.find((candidate) => candidate.id === threadId);
        assert.isDefined(thread);
        const projection = yield* projectionStore.getThreadProjection(threadId);
        const memoryShell = ProjectionStore.threadShellFromProjection(projection);
        const terminal = status === "completed" || status === "rolled_back";
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.id, memoryShell.pendingRuntimeRequest?.id],
          terminal ? [requestId, requestId] : ["secret:b", "secret:b"],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.blocking, memoryShell.pendingRuntimeRequest?.blocking],
          terminal ? [false, false] : [true, true],
        );
        assert.deepEqual(
          [thread?.pendingRuntimeRequest?.userOnly, memoryShell.pendingRuntimeRequest?.userOnly],
          terminal ? [undefined, undefined] : [true, true],
        );
      }
    }),
  );

  it.effect("counts history inherited by fork shells, but not by side chats", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-imported-fork-shell");
      const sourceThreadId = ThreadId.make("thread:projection-imported-fork-shell:source");
      const targetThreadId = ThreadId.make("thread:projection-imported-fork-shell:target");
      const sideChatThreadId = ThreadId.make("thread:projection-imported-fork-shell:side-chat");
      const sourceRunId = RunId.make("run:projection-imported-fork-shell:source");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-imported-fork-shell:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "system",
          creationSource: "server",
          id: sourceThreadId,
          projectId,
          title: "Imported fork source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          historyOrigin: "v1_import",
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const applySourceRun = (
        runId: RunId,
        ordinal: number,
        status: "completed" | "rolled_back",
      ) => {
        const rootNodeId = NodeId.make(`node:${runId}`);
        return projectionStore.apply({
          id: EventId.make(`event:${runId}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId: rootNodeId,
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: sourceThreadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`message:${runId}`),
            rootNodeId,
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
      };
      yield* applySourceRun(sourceRunId, 1, "completed");

      for (const [threadId, sideChat] of [
        [targetThreadId, false],
        [sideChatThreadId, true],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:created:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: "Imported fork target",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: sourceThreadId,
              relationshipToParent: "fork",
              rootThreadId: sourceThreadId,
              sideChat,
            },
            forkedFrom: {
              type: "run",
              threadId: sourceThreadId,
              runId: sourceRunId,
            },
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      }

      const applyAssistantItem = (suffix: string, runId: RunId | null, ordinal: number) =>
        projectionStore.apply({
          id: EventId.make(`event:projection-imported-fork-shell:item:${suffix}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          ...(runId === null ? {} : { runId }),
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-imported-fork-shell:${suffix}`),
            threadId: sourceThreadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(`message:projection-imported-fork-shell:${suffix}`),
            text: suffix,
            streaming: false,
          },
        });

      yield* applyAssistantItem("imported-one", null, 1);
      yield* applyAssistantItem("imported-two", null, 2);
      yield* applyAssistantItem("native-run", sourceRunId, 3);

      const shell = yield* projectionStore.getShellSnapshot();
      const targetShell = shell.threads.find((thread) => thread.id === targetThreadId);
      const targetProjection = yield* projectionStore.getThreadProjection(targetThreadId);

      assert.isDefined(targetShell);
      assert.equal(targetShell.itemCount, 0);
      assert.equal(targetShell.visibleItemCount, 4);
      assert.equal(targetProjection.visibleTurnItems.length, 4);

      // Capture bindings on each read. Replaying the first cutoff would mask a query
      // that starts reading the source's later runs as its history grows.
      const sql = yield* SqlClient.SqlClient;
      const measureShell = Effect.fn("test.measureForkShell")(function* (sourceRuns: number) {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const single = yield* projectionStore.getThreadShell(targetThreadId).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        assert.deepEqual(single, targetShell);
        const path = `file:/fork-shell-${sourceRuns}?vfs=memdb`;
        using copy = new NodeSqlite.DatabaseSync(path);
        yield* sql`VACUUM INTO ${path}`;
        const runs = copy
          .prepare(
            "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ?",
          )
          .get(sourceThreadId);
        assert.equal(runs?.count, sourceRuns);
        const steps = statements.reduce((sum, [query, params]) => {
          const statement = copy.prepare(query);
          statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
          return sum + statement.stat("vmStep");
        }, 0);
        assert.isAbove(steps, 0);
        return steps;
      });
      const initial = yield* measureShell(1);
      for (let ordinal = 2; ordinal <= 100; ordinal++) {
        const runId = RunId.make(`${sourceRunId}:${ordinal}`);
        yield* applySourceRun(runId, ordinal, "rolled_back");
        yield* applyAssistantItem(`later:${ordinal}`, runId, ordinal + 2);
      }
      assert.isAtMost(yield* measureShell(100), initial * 1.1);

      assert.equal(yield* projectionStore.findWelcomeThreadId(projectId), sourceThreadId);
      const sideChatShell = shell.threads.find((thread) => thread.id === sideChatThreadId);
      assert.equal(sideChatShell?.visibleItemCount, 0);
      const sideChatProjection = yield* projectionStore.getThreadProjection(sideChatThreadId);
      assert.deepEqual(sideChatProjection.visibleTurnItems, []);
      const sideChatTimeline = yield* projectionStore.getTimelinePage(sideChatThreadId, {
        limit: 20,
        view: "activity",
      });
      assert.equal(sideChatTimeline.totalItems, 0);
    }),
  );

  it.effect("removes rolled back runs from the active visible projection", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:projection-rollback-prune");
      const projectId = ProjectId.make("project:projection-rollback-prune");
      const runId = RunId.make("run:projection-rollback-prune");
      const attemptId = RunAttemptId.make("attempt:projection-rollback-prune");
      const rootNodeId = NodeId.make("node:projection-rollback-prune:root");
      const assistantNodeId = NodeId.make("node:projection-rollback-prune:assistant");
      const providerThreadId = ProviderThreadId.make("provider-thread:projection-rollback-prune");
      const providerTurnId = ProviderTurnId.make("provider-turn:projection-rollback-prune");
      const userMessageId = MessageId.make("message:projection-rollback-prune:user");
      const assistantMessageId = MessageId.make("message:projection-rollback-prune:assistant");
      const userTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:user");
      const assistantTurnItemId = TurnItemId.make("turn-item:projection-rollback-prune:assistant");
      const backgroundTurnItemId = TurnItemId.make(
        "turn-item:projection-rollback-prune:background",
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:thread-created"),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Projection rollback prune",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: providerThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: threadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        driver,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-created"),
        type: "run.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:attempt-created"),
        type: "run-attempt.created",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "completed",
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-node"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantNodeId,
          threadId,
          runId,
          parentNodeId: rootNodeId,
          rootNodeId,
          kind: "assistant_message",
          status: "completed",
          countsForRun: false,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userMessageId,
          threadId,
          runId,
          nodeId: rootNodeId,
          role: "user",
          text: "rolled back user",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-message"),
        type: "message.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "agent",
          creationSource: "provider",
          id: assistantMessageId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          role: "assistant",
          text: "rolled back assistant",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:user-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: userTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "user_message",
          messageId: userMessageId,
          inputIntent: "turn_start",
          text: "rolled back user",
          attachments: [],
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:assistant-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: assistantNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: assistantTurnItemId,
          threadId,
          runId,
          nodeId: assistantNodeId,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 101,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: assistantMessageId,
          text: "rolled back assistant",
          streaming: false,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:background-item"),
        type: "turn-item.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: backgroundTurnItemId,
          threadId,
          runId,
          nodeId: rootNodeId,
          providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 300,
          status: "running",
          title: "rolled back background command",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 60",
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:run-rolled-back"),
        type: "run.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId,
          rootNodeId,
          activeAttemptId: attemptId,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      // The root was written before the upgrade. The assistant node is a fresh insert.
      yield* sql`
        UPDATE orchestration_v2_projection_nodes
        SET provider_thread_id = ${providerThreadId}, provider_turn_id = ${providerTurnId}
        WHERE node_id = ${rootNodeId}
      `;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-rollback-prune:root-rolled-back"),
        type: "node.updated",
        threadId,
        runId,
        nodeId: rootNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: rootNodeId,
          threadId,
          runId,
          parentNodeId: null,
          rootNodeId,
          kind: "root_turn",
          status: "rolled_back",
          countsForRun: true,
          providerThreadId,
          providerTurnId,
          nativeItemRef: null,
          runtimeRequestId: null,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: now,
        },
      });

      const projection = yield* projectionStore.getThreadProjection(threadId);

      assert.deepEqual(
        projection.runs.map((run) => run.status),
        ["rolled_back"],
      );
      assert.deepEqual(
        projection.nodes.map((node) => [node.id, node.status]),
        [
          [assistantNodeId, "completed"],
          [rootNodeId, "rolled_back"],
        ],
      );
      for (const node of projection.nodes) {
        assert.include(node, { providerThreadId, providerTurnId });
      }
      assert.isEmpty(
        yield* sql`
          SELECT node_id FROM orchestration_v2_projection_nodes
          WHERE thread_id = ${threadId}
            AND (provider_thread_id IS NOT NULL OR provider_turn_id IS NOT NULL)
        `,
      );
      assert.lengthOf(projection.providerTurns, 1);
      assert.lengthOf(projection.messages, 2);
      assert.lengthOf(projection.turnItems, 3);
      assert.lengthOf(projection.visibleTurnItems, 0);

      const shell = yield* projectionStore.getShellSnapshot();
      const rolledBackShellThread = shell.threads.find((entry) => entry.id === threadId);
      assert.isDefined(rolledBackShellThread);
      assert.isNull(rolledBackShellThread.latestVisibleMessage);
      assert.deepEqual(rolledBackShellThread?.pendingBackgroundTasks ?? [], []);
    }),
  );

  it.effect("keeps fork visible items stable after a source run is rolled back", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-source-rollback");
      const sourceThreadId = ThreadId.make("thread:projection-fork-source-rollback:source");
      const targetThreadId = ThreadId.make("thread:projection-fork-source-rollback:target");
      const sourceProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:source",
      );
      const targetProviderThreadId = ProviderThreadId.make(
        "provider-thread:projection-fork-source-rollback:target",
      );
      const sourceRun1Id = RunId.make("run:projection-fork-source-rollback:source:1");
      const sourceRun2Id = RunId.make("run:projection-fork-source-rollback:source:2");
      const sourceRun3Id = RunId.make("run:projection-fork-source-rollback:source:3");
      const sourceRun1NodeId = NodeId.make("node:projection-fork-source-rollback:source:1");
      const sourceRun2NodeId = NodeId.make("node:projection-fork-source-rollback:source:2");
      const sourceRun3NodeId = NodeId.make("node:projection-fork-source-rollback:source:3");

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-thread"),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: sourceThreadId,
          projectId,
          title: "Projection fork source rollback source",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: sourceProviderThreadId,
          lineage: {
            parentThreadId: null,
            relationshipToParent: null,
            rootThreadId: sourceThreadId,
          },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      for (const [ordinal, runId, nodeId, promptText, responseText] of [
        [1, sourceRun1Id, sourceRun1NodeId, "source one", "one"],
        [2, sourceRun2Id, sourceRun2NodeId, "source two", "two"],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: sourceThreadId,
            ordinal,
            providerInstanceId,
            modelSelection,
            providerThreadId: sourceProviderThreadId,
            userMessageId: MessageId.make(
              `message:projection-fork-source-rollback:user:${ordinal}`,
            ),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:user-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:user:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: MessageId.make(`message:projection-fork-source-rollback:user:${ordinal}`),
            inputIntent: "turn_start",
            text: promptText,
            attachments: [],
          },
        });
        yield* projectionStore.apply({
          id: EventId.make(`event:projection-fork-source-rollback:assistant-item-${ordinal}`),
          type: "turn-item.updated",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`turn-item:projection-fork-source-rollback:assistant:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId: MessageId.make(
              `message:projection-fork-source-rollback:assistant:${ordinal}`,
            ),
            text: responseText,
            streaming: false,
          },
        });
      }

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-thread"),
        type: "thread.created",
        threadId: targetThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: targetThreadId,
          projectId,
          title: "Projection fork source rollback target",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: targetProviderThreadId,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: sourceThreadId,
            runId: sourceRun2Id,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });

      const targetBeforeRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      assert.deepEqual(
        targetBeforeRollback.visibleTurnItems.map((row) => row.item.type),
        ["user_message", "assistant_message", "user_message", "assistant_message", "fork"],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-2-rolled-back"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun2Id,
        nodeId: sourceRun2NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun2Id,
          threadId: sourceThreadId,
          ordinal: 2,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:2"),
          rootNodeId: sourceRun2NodeId,
          activeAttemptId: null,
          status: "rolled_back",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });

      const sourceMessages = (yield* projectionStore.getThreadRecords(sourceThreadId, ["messages"]))
        .messages;
      assert.deepEqual(
        sourceMessages,
        (yield* projectionStore.getThreadProjection(sourceThreadId)).messages,
      );
      const targetAfterRollback = yield* projectionStore.getThreadProjection(targetThreadId);
      const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
        projectionStore,
        targetAfterRollback.thread,
      );
      assert.deepEqual(
        handoff.map((item) => item.id),
        targetAfterRollback.visibleTurnItems
          .filter((row) => row.visibility === "inherited")
          .map((row) => row.item.id),
      );
      const shellSnapshot = yield* projectionStore.getShellSnapshot();
      for (const shell of [
        yield* projectionStore.getThreadShell(sourceThreadId),
        shellSnapshot.threads.find((thread) => thread.id === sourceThreadId),
      ]) {
        assert.equal(shell?.itemCount, 2);
      }
      for (const shell of [
        yield* projectionStore.getThreadShell(targetThreadId),
        shellSnapshot.threads.find((thread) => thread.id === targetThreadId),
      ]) {
        assert.equal(shell?.visibleItemCount, targetAfterRollback.visibleTurnItems.length);
      }
      const forwardPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
      });
      assert.deepEqual(forwardPage.items, targetAfterRollback.visibleTurnItems.slice(0, 2));
      assert.equal(forwardPage.totalItems, targetAfterRollback.visibleTurnItems.length);
      assert.isTrue(forwardPage.hasMore);
      const followingPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        afterPosition: 1,
      });
      assert.deepEqual(followingPage.items, targetAfterRollback.visibleTurnItems.slice(2));
      assert.isFalse(followingPage.hasMore);
      assert.isTrue(followingPage.hasEarlier);
      const newestPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 2,
        beforePosition: Number.POSITIVE_INFINITY,
      });
      assert.deepEqual(newestPage.items, targetAfterRollback.visibleTurnItems.slice(-2));
      assert.isFalse(newestPage.hasMore);
      assert.isTrue(newestPage.hasEarlier);
      const earlierPage = yield* projectionStore.getTimelinePage(targetThreadId, {
        view: "activity",
        limit: 10,
        beforePosition: newestPage.items[0]!.position,
      });
      assert.deepEqual(earlierPage.items, targetAfterRollback.visibleTurnItems.slice(0, -2));
      assert.isTrue(earlierPage.hasMore);
      assert.isFalse(earlierPage.hasEarlier);
      const tracedTimelinePage = (limit: number) =>
        Effect.gen(function* () {
          const { statements, tracer } = traceSqlStatements();
          const page = yield* projectionStore
            .getTimelinePage(targetThreadId, { view: "activity", limit })
            .pipe(Effect.withTracer(tracer));
          return { page, statements };
        });
      const singleItemPage = yield* tracedTimelinePage(1);
      const fullPage = yield* tracedTimelinePage(10);
      assert.deepEqual(fullPage.page.items, targetAfterRollback.visibleTurnItems);
      assert.lengthOf(fullPage.statements, singleItemPage.statements.length);

      assert.deepEqual(
        targetAfterRollback.visibleTurnItems.map((row) => [
          row.visibility,
          row.item.type,
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.title,
        ]),
        [
          ["inherited", "user_message", "source one"],
          ["inherited", "assistant_message", "one"],
          ["inherited", "user_message", "source two"],
          ["inherited", "assistant_message", "two"],
          ["synthetic", "fork", "Forked from conversation"],
        ],
      );

      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:run-3"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: sourceRun3Id,
        nodeId: sourceRun3NodeId,
        driver,
        occurredAt: now,
        payload: {
          id: sourceRun3Id,
          threadId: sourceThreadId,
          ordinal: 4,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:user:3"),
          rootNodeId: sourceRun3NodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const nowIso = DateTime.formatIso(now);
      for (let index = 0; index < 300; index += 1) {
        const id = `turn-item:projection-fork-source-rollback:post-fork:${index}`;
        const ordinal = index < 10 ? 190 + index : 300 + index;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun3Id}, ${sourceRun3NodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'command_execution',
            'completed', ${nowIso}, ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun3Id,
              nodeId: sourceRun3NodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "post fork",
              input: "echo later",
              output: "later",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }

      const { statements, tracer } = traceSqlStatements();
      const boundedFork = yield* projectionStore
        .getThreadSnapshotWindow(targetThreadId, { rowLimit: 2 })
        .pipe(Effect.withTracer(tracer));
      const retained = statements.filter((statement) =>
        statement.includes("WITH RECURSIVE retained"),
      );
      assert.lengthOf(retained, 1);
      // The settled-leaf index also starts with thread_id, and through it this lookup fetches
      // every node of the thread to check its status.
      const retainedPlan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${retained[0]}`,
      )).map((row) => row.detail);
      assert.match(
        retainedPlan.find((detail) => detail.startsWith("SEARCH live ")) ?? "",
        /nodes_live_idx/,
        JSON.stringify(retainedPlan),
      );
      assert.lengthOf(
        statements.filter((statement) => statement.includes("SELECT node.payload_json")),
        1,
      );
      assert.lengthOf(boundedFork.projection.turnItems, 0);
      assert.deepEqual(
        boundedFork.projection.visibleTurnItems.map((row) => [row.visibility, row.item.type]),
        [
          ["inherited", "user_message"],
          ["inherited", "assistant_message"],
          ["synthetic", "fork"],
        ],
      );
      const parentPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
        anchorItemId: TurnItemId.make("turn-item:projection-fork-source-rollback:assistant:1"),
      });
      assert.deepEqual(
        parentPage.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source one", "one", "fork"],
      );

      const emptyBoundaryRunId = RunId.make(
        "run:projection-fork-source-rollback:source:empty-boundary",
      );
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-boundary-run"),
        type: "run.updated",
        threadId: sourceThreadId,
        runId: emptyBoundaryRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyBoundaryRunId,
          threadId: sourceThreadId,
          ordinal: 3,
          providerInstanceId,
          modelSelection,
          providerThreadId: sourceProviderThreadId,
          userMessageId: MessageId.make(
            "message:projection-fork-source-rollback:user:empty-boundary",
          ),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:source:empty-boundary"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const emptyBoundaryFork = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        emptyBoundaryFork.projection.visibleTurnItems.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        ),
        ["source two", "two", "fork"],
      );
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${sourceRun2Id})
        WHERE thread_id = ${targetThreadId}
      `;

      const targetRunId = RunId.make("run:projection-fork-source-rollback:target:1");
      const targetNodeId = NodeId.make("node:projection-fork-source-rollback:target:1");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:target-run"),
        type: "run.updated",
        threadId: targetThreadId,
        runId: targetRunId,
        nodeId: targetNodeId,
        driver,
        occurredAt: now,
        payload: {
          id: targetRunId,
          threadId: targetThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: targetProviderThreadId,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:target:1"),
          rootNodeId: targetNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      for (let ordinal = 1; ordinal <= 102; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:target:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${targetThreadId}, ${targetRunId}, ${targetNodeId}, ${targetProviderThreadId},
            NULL, NULL, ${ordinal}, 'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: targetThreadId,
              runId: targetRunId,
              nodeId: targetNodeId,
              providerThreadId: targetProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `target ${ordinal}`,
              input: `echo target ${ordinal}`,
              output: "target",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const nestedThreadId = ThreadId.make("thread:projection-fork-source-rollback:nested");
      for (const ordinal of [
        ...Array.from({ length: 99 }, (_, index) => index + 1),
        ...Array.from({ length: 99 }, (_, index) => index + 101),
      ]) {
        const runId = ordinal < 100 ? sourceRun1Id : sourceRun2Id;
        const id = `turn-item:projection-fork-source-rollback:lineage:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${runId}, NULL, NULL, NULL, NULL, ${ordinal},
            'command_execution', 'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: `lineage ${ordinal}`,
              input: "echo lineage",
              output: "lineage",
              exitCode: 0,
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "command_execution",
            })}
          )
        `;
      }
      const inheritedSupersededNodeId = NodeId.make(
        "node:projection-fork-source-rollback:inherited-superseded",
      );
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts (
          attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
          provider_instance_id, provider_thread_id, provider_turn_id, status, payload_json
        ) VALUES (
          'attempt:projection-fork-source-rollback:inherited-superseded',
          ${sourceThreadId}, ${sourceRun2Id}, 2, ${inheritedSupersededNodeId}, 'codex',
          ${providerInstanceId}, ${sourceProviderThreadId}, NULL, 'superseded',
          ${encodeUnknownJsonString({
            id: "attempt:projection-fork-source-rollback:inherited-superseded",
            runId: sourceRun2Id,
            attemptOrdinal: 2,
            rootNodeId: inheritedSupersededNodeId,
            providerInstanceId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            reason: "retry",
            status: "superseded",
            startedAt: nowIso,
            completedAt: nowIso,
          })}
        )
      `;
      for (let ordinal = 201; ordinal <= 300; ordinal += 1) {
        const id = `turn-item:projection-fork-source-rollback:hidden-interrupt:${ordinal}`;
        yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
            parent_item_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (
            ${id}, ${sourceThreadId}, ${sourceRun2Id}, ${inheritedSupersededNodeId},
            ${sourceProviderThreadId}, NULL, NULL, ${ordinal}, 'run_interrupt_result',
            'completed', ${nowIso},
            ${encodeUnknownJsonString({
              id,
              threadId: sourceThreadId,
              runId: sourceRun2Id,
              nodeId: inheritedSupersededNodeId,
              providerThreadId: sourceProviderThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "Stopped",
              message: "Stopped",
              startedAt: nowIso,
              completedAt: nowIso,
              updatedAt: nowIso,
              type: "run_interrupt_result",
            })}
          )
        `;
      }
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:nested-thread"),
        type: "thread.created",
        threadId: nestedThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: nestedThreadId,
          projectId,
          title: "Nested bounded fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: targetThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: targetThreadId, runId: targetRunId },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const boundedNested = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        boundedNested.projection.visibleTurnItems.map((row) => row.item.type),
        [
          "user_message",
          "assistant_message",
          "fork",
          "command_execution",
          "command_execution",
          "fork",
        ],
      );

      const nestedInitial = buildBoundedThreadProjection({
        policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
        projection: yield* projectionStore
          .getThreadSnapshotWindow(nestedThreadId, {
            rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          })
          .pipe(Effect.map((snapshot) => snapshot.projection)),
        snapshotSequence: 1,
      });
      const expectedNestedIds = (yield* projectionStore.getThreadProjection(
        nestedThreadId,
      )).visibleTurnItems.map((row) => String(row.sourceItemId));
      const nestedIds = nestedInitial.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let nestedCursor = nestedInitial.historyCursor;
      let nestedPages = 1;
      while (nestedCursor !== null) {
        const decoded = decodeThreadHistoryCursor(nestedCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: THREAD_HISTORY_PAGE_POLICY.maxItems + 2,
          anchorItemId: TurnItemId.make(decoded.si),
          anchorThreadId: ThreadId.make(decoded.st),
        });
        const page = selectHistoryPageFromCursor({
          policy: { ...THREAD_HISTORY_PAGE_POLICY, maxUserTurns: undefined },
          items: snapshot.projection.visibleTurnItems,
          cursor: nestedCursor,
          snapshotSequence: snapshot.snapshotSequence,
        });
        nestedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        nestedCursor = page.nextCursor;
        nestedPages += 1;
      }
      assert.isAtLeast(nestedPages, 3);
      assert.lengthOf(nestedIds, expectedNestedIds.length);
      assert.deepEqual(nestedIds, expectedNestedIds);

      const nestedTurnWindow = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
        rowLimit: 77,
        userTurnLimit: 10,
      });
      const nestedTurnPage = buildBoundedThreadProjection({
        projection: nestedTurnWindow.projection,
        snapshotSequence: 1,
      });
      const turnPagedIds = nestedTurnPage.projection.visibleTurnItems.map((row) =>
        String(row.sourceItemId),
      );
      let turnCursor = nestedTurnPage.historyCursor;
      while (turnCursor !== null) {
        const anchor = decodeThreadHistoryCursor(turnCursor);
        const snapshot = yield* projectionStore.getThreadSnapshotWindow(nestedThreadId, {
          rowLimit: 77,
          userTurnLimit: 20,
          anchorItemId: TurnItemId.make(anchor.si),
          anchorThreadId: ThreadId.make(anchor.st),
        });
        const page = selectHistoryPageFromCursor({
          items: snapshot.projection.visibleTurnItems,
          cursor: turnCursor,
          snapshotSequence: 1,
        });
        turnPagedIds.unshift(...page.items.map((row) => String(row.sourceItemId)));
        turnCursor = page.nextCursor;
      }
      assert.deepEqual(turnPagedIds, expectedNestedIds);
      const fullNested = yield* projectionStore.getThreadProjection(nestedThreadId);
      const nestedForward = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "activity",
        limit: expectedNestedIds.length + 1,
      });
      assert.deepEqual(nestedForward.items, fullNested.visibleTurnItems);
      const prContext = yield* projectionStore.getPullRequestThreadContext(nestedThreadId);
      const digest = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
        items.flatMap((item) => historicalMessage(limitCommandOutput(item)) ?? []);
      // Only the newest tool rows can fit in a digest, so the older commands stay unread.
      const digestible = digest(fullNested.visibleTurnItems.map(({ item }) => item));
      const unread = new Set(
        digestible
          .filter((message) => message.kind === "command_execution")
          .slice(0, prContext.unreadItems),
      );
      assert.isAbove(prContext.unreadItems, 0);
      assert.deepEqual(
        digest(prContext.history),
        digestible.filter((message) => !unread.has(message)),
      );
      assert.deepEqual(
        prContext.visibleItems,
        fullNested.visibleTurnItems.map(({ item }) => ({
          threadId: item.threadId,
          runId: item.runId,
        })),
      );
      const messagePage = yield* projectionStore.getTimelinePage(nestedThreadId, {
        view: "messages",
        limit: 2,
      });
      assert.deepEqual(
        messagePage.items,
        fullNested.visibleTurnItems
          .filter((row) =>
            ["user_message", "assistant_message", "proposed_plan"].includes(row.item.type),
          )
          .slice(0, 2),
      );

      const emptyMiddleThreadId = ThreadId.make(
        "thread:projection-fork-source-rollback:empty-middle",
      );
      const emptyMiddleRunId = RunId.make("run:projection-fork-source-rollback:empty-middle");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-thread"),
        type: "thread.created",
        threadId: emptyMiddleThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyMiddleThreadId,
          projectId,
          title: "Empty middle fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: sourceThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: { type: "run", threadId: sourceThreadId, runId: sourceRun2Id },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-middle-run"),
        type: "run.updated",
        threadId: emptyMiddleThreadId,
        runId: emptyMiddleRunId,
        nodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
        driver,
        occurredAt: now,
        payload: {
          id: emptyMiddleRunId,
          threadId: emptyMiddleThreadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:projection-fork-source-rollback:empty-middle"),
          rootNodeId: NodeId.make("node:projection-fork-source-rollback:empty-middle"),
          activeAttemptId: null,
          status: "completed",
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const emptyLeafThreadId = ThreadId.make("thread:projection-fork-source-rollback:empty-leaf");
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:empty-leaf-thread"),
        type: "thread.created",
        threadId: emptyLeafThreadId,
        occurredAt: now,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: emptyLeafThreadId,
          projectId,
          title: "Leaf after empty fork",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: {
            parentThreadId: emptyMiddleThreadId,
            relationshipToParent: "fork",
            rootThreadId: sourceThreadId,
          },
          forkedFrom: {
            type: "run",
            threadId: emptyMiddleThreadId,
            runId: emptyMiddleRunId,
          },
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      const emptyMiddleSnapshot = yield* projectionStore.getThreadSnapshotWindow(
        emptyLeafThreadId,
        { rowLimit: 2 },
      );
      assert.deepEqual(
        emptyMiddleSnapshot.projection.visibleTurnItems.map((row) => [
          row.sourceThreadId,
          row.item.type,
        ]),
        [
          [sourceThreadId, "user_message"],
          [sourceThreadId, "assistant_message"],
          [sourceThreadId, "fork"],
          [emptyMiddleThreadId, "fork"],
        ],
      );

      yield* sql`
        DELETE FROM orchestration_v2_projection_turn_items
        WHERE run_id IN (${sourceRun1Id}, ${sourceRun2Id})
      `;
      const importedItemId = "turn-item:projection-fork-source-rollback:legacy-import";
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
          parent_item_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          ${importedItemId}, ${sourceThreadId}, NULL, NULL, NULL, NULL, NULL, 50,
          'assistant_message', 'completed', ${nowIso}, ${encodeUnknownJsonString({
            id: importedItemId,
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 50,
            status: "completed",
            title: null,
            startedAt: nowIso,
            completedAt: nowIso,
            updatedAt: nowIso,
            type: "assistant_message",
            messageId: MessageId.make("message:projection-fork-source-rollback:legacy-import"),
            text: "legacy import before empty fork",
            streaming: false,
            historyOrigin: "v1_import",
          })}
        )
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
        WHERE thread_id = ${sourceThreadId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.forkedFrom.runId', ${emptyBoundaryRunId})
        WHERE thread_id = ${targetThreadId}
      `;
      const importedEmptyBoundary = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
        rowLimit: 2,
      });
      assert.deepEqual(
        importedEmptyBoundary.projection.visibleTurnItems.map((row) => [
          row.visibility,
          row.sourceThreadId,
          row.item.type === "assistant_message" ? row.item.text : row.item.type,
        ]),
        [
          ["inherited", sourceThreadId, "legacy import before empty fork"],
          ["synthetic", sourceThreadId, "fork"],
          ["local", targetThreadId, "command_execution"],
          ["local", targetThreadId, "command_execution"],
        ],
      );

      const sourceThread = (yield* projectionStore.getThreadProjection(sourceThreadId)).thread;
      yield* projectionStore.apply({
        id: EventId.make("event:projection-fork-source-rollback:source-deleted"),
        type: "thread.deleted",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: { ...sourceThread, deletedAt: now },
      });
      const afterSourceDeleted = yield* projectionStore.getShellSnapshot();
      assert.isUndefined(afterSourceDeleted.threads.find((thread) => thread.id === sourceThreadId));
      for (const forkId of [targetThreadId, nestedThreadId]) {
        const expected = (yield* projectionStore.getThreadProjection(forkId)).visibleTurnItems
          .length;
        assert.equal((yield* projectionStore.getThreadShell(forkId))?.visibleItemCount, expected);
        assert.equal(
          afterSourceDeleted.threads.find((thread) => thread.id === forkId)?.visibleItemCount,
          expected,
        );
      }
    }),
  );

  it.effect("keeps undelivered queued input out of forks taken after a later run", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:projection-fork-held-queue");

      for (const heldStatus of ["queued", "cancelled"] as const) {
        const prefix = `projection-fork-held-queue:${heldStatus}`;
        const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
        const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
        const heldRunId = RunId.make(`run:${prefix}:held`);
        const heldAttemptId = RunAttemptId.make(`attempt:${prefix}:held`);
        const answeredRunId = RunId.make(`run:${prefix}:answered`);

        const createThread = Effect.fn("test.createForkHeldQueueThread")(function* (
          threadId: ThreadId,
        ) {
          const forkedFrom =
            threadId === sourceThreadId
              ? null
              : { type: "run" as const, threadId: sourceThreadId, runId: answeredRunId };
          yield* projectionStore.apply({
            id: EventId.make(`event:${threadId}:created`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId,
              title: threadId,
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: forkedFrom === null ? null : sourceThreadId,
                relationshipToParent: forkedFrom === null ? null : "fork",
                rootThreadId: sourceThreadId,
              },
              forkedFrom,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });
        });
        yield* createThread(sourceThreadId);

        const applyRun = (
          runId: RunId,
          ordinal: number,
          status: typeof heldStatus | "completed" | "rolled_back",
        ) =>
          projectionStore.apply({
            id: EventId.make(`event:${runId}:${status}`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId: NodeId.make(`node:${runId}`),
            driver,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: sourceThreadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:${runId}`),
              rootNodeId: NodeId.make(`node:${runId}`),
              activeAttemptId: runId === heldRunId ? heldAttemptId : null,
              status,
              requestedAt: now,
              startedAt: runId === heldRunId ? null : now,
              completedAt: status === "queued" ? null : now,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        const applyUserItem = (input: {
          readonly threadId: ThreadId;
          readonly runId: RunId | null;
          readonly ordinal: number;
          readonly text: string;
          readonly inputIntent: "turn_start" | "queued_turn";
        }) =>
          projectionStore.apply({
            id: EventId.make(`event:${input.threadId}:item:${input.ordinal}`),
            type: "turn-item.updated",
            threadId: input.threadId,
            ...(input.runId === null ? {} : { runId: input.runId }),
            occurredAt: now,
            payload: {
              createdBy: "user",
              creationSource: "web",
              id: TurnItemId.make(`turn-item:${input.threadId}:${input.ordinal}`),
              threadId: input.threadId,
              runId: input.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: input.ordinal,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId: MessageId.make(`message:${input.threadId}:${input.ordinal}`),
              inputIntent: input.inputIntent,
              text: input.text,
              attachments: [],
            },
          });

        yield* applyRun(heldRunId, 1, heldStatus);
        yield* projectionStore.apply({
          id: EventId.make(`event:${heldAttemptId}:created`),
          type: "run-attempt.created",
          threadId: sourceThreadId,
          runId: heldRunId,
          nodeId: NodeId.make(`node:${heldRunId}`),
          driver,
          occurredAt: now,
          payload: {
            id: heldAttemptId,
            runId: heldRunId,
            attemptOrdinal: 1,
            rootNodeId: NodeId.make(`node:${heldRunId}`),
            providerInstanceId,
            providerThreadId: ProviderThreadId.make(`provider-thread:${prefix}`),
            providerTurnId: null,
            reason: "initial",
            status: heldStatus === "queued" ? "pending" : "cancelled",
            startedAt: null,
            completedAt: heldStatus === "queued" ? null : now,
          },
        });
        yield* applyRun(answeredRunId, 2, "completed");
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: heldRunId,
          ordinal: 100,
          text: "held",
          inputIntent: "queued_turn",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 200,
          text: "answered",
          inputIntent: "turn_start",
        });
        yield* applyUserItem({
          threadId: sourceThreadId,
          runId: answeredRunId,
          ordinal: 201,
          text: "delivered steer",
          inputIntent: "queued_turn",
        });
        yield* createThread(targetThreadId);
        // Enough local turns for a turn-limited window to count inherited rows in SQL.
        for (let index = 0; index < THREAD_HISTORY_PAGE_POLICY.maxUserTurns; index += 1) {
          yield* applyUserItem({
            threadId: targetThreadId,
            runId: null,
            ordinal: index,
            text: `local ${index}`,
            inputIntent: "turn_start",
          });
        }

        const assertForkHidesHeldInput = Effect.fn("assertForkHidesHeldInput")(function* () {
          const target = yield* projectionStore.getThreadProjection(targetThreadId);
          assert.deepEqual(
            target.visibleTurnItems
              .slice(0, 3)
              .map((row) => (row.item.type === "user_message" ? row.item.text : row.item.type)),
            ["answered", "delivered steer", "fork"],
          );
          const page = yield* projectionStore.getTimelinePage(targetThreadId, {
            view: "activity",
            limit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(page.items, target.visibleTurnItems);
          const bounded = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length + 1,
          });
          assert.deepEqual(bounded.projection.visibleTurnItems, target.visibleTurnItems);
          const shellSnapshot = yield* projectionStore.getShellSnapshot();
          for (const projection of [
            yield* projectionStore.getThreadProjection(sourceThreadId),
            target,
          ]) {
            for (const shell of [
              yield* projectionStore.getThreadShell(projection.thread.id),
              shellSnapshot.threads.find((thread) => thread.id === projection.thread.id),
            ]) {
              assert.equal(shell?.visibleItemCount, projection.visibleTurnItems.length);
            }
          }
          const filledLocalPage = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
            rowLimit: target.visibleTurnItems.length,
            userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          });
          assert.deepEqual(
            filledLocalPage.projection.visibleTurnItems.filter((row) => row.visibility === "local"),
            target.visibleTurnItems.filter((row) => row.visibility === "local"),
          );
        });

        yield* assertForkHidesHeldInput();
        // Forks keep rolled-back source history, but still not undelivered input.
        yield* applyRun(answeredRunId, 2, "rolled_back");
        yield* assertForkHidesHeldInput();
        // Rollback also takes cancelled runs, and overwrites the status that hid their input.
        if (heldStatus === "cancelled") {
          yield* applyRun(heldRunId, 1, "rolled_back");
          yield* assertForkHidesHeldInput();
        }
      }
    }),
  );

  it.effect("hides source turns rewound before the fork from a fork's visible items", () =>
    Effect.gen(function* () {
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const rewoundAt = DateTime.add(now, { minutes: 1 });
      const forkedAt = DateTime.add(now, { minutes: 2 });
      const prefix = "projection-fork-after-rewind";
      const projectId = ProjectId.make(`project:${prefix}`);
      const sourceThreadId = ThreadId.make(`thread:${prefix}:source`);
      const targetThreadId = ThreadId.make(`thread:${prefix}:target`);
      const sourceProviderThreadId = ProviderThreadId.make(`provider-thread:${prefix}:source`);
      const runIds = [1, 2, 3].map((ordinal) => RunId.make(`run:${prefix}:${ordinal}`));
      const nodeIds = [1, 2, 3].map((ordinal) => NodeId.make(`node:${prefix}:${ordinal}`));
      const threadPayload = (input: {
        readonly id: ThreadId;
        readonly forkedFrom: { type: "run"; threadId: ThreadId; runId: RunId } | null;
        readonly createdAt: DateTime.Utc;
      }) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: input.id,
        projectId,
        title: input.id,
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: sourceProviderThreadId,
        lineage:
          input.forkedFrom === null
            ? { parentThreadId: null, relationshipToParent: null, rootThreadId: sourceThreadId }
            : {
                parentThreadId: sourceThreadId,
                relationshipToParent: "fork" as const,
                rootThreadId: sourceThreadId,
              },
        forkedFrom: input.forkedFrom,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const runPayload = (index: number, status: "completed" | "rolled_back") => ({
        id: runIds[index]!,
        threadId: sourceThreadId,
        ordinal: index + 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: sourceProviderThreadId,
        userMessageId: MessageId.make(`message:${prefix}:user:${index + 1}`),
        rootNodeId: nodeIds[index]!,
        activeAttemptId: null,
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: status === "rolled_back" ? rewoundAt : now,
        checkpointId: null,
        contextHandoffId: null,
      });

      yield* projectionStore.apply({
        id: EventId.make(`event:${prefix}:source-thread`),
        type: "thread.created",
        threadId: sourceThreadId,
        occurredAt: now,
        payload: threadPayload({ id: sourceThreadId, forkedFrom: null, createdAt: now }),
      });
      for (const [index, text] of ["one", "two", "three"].entries()) {
        const runId = runIds[index]!;
        const nodeId = nodeIds[index]!;
        const ordinal = index + 1;
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:run-${ordinal}`),
          type: "run.created",
          threadId: sourceThreadId,
          runId,
          nodeId,
          driver,
          occurredAt: now,
          payload: runPayload(index, "completed"),
        });
        for (const [offset, role] of (["user", "assistant"] as const).entries()) {
          const itemBase = {
            id: TurnItemId.make(`turn-item:${prefix}:${role}:${ordinal}`),
            threadId: sourceThreadId,
            runId,
            nodeId,
            providerThreadId: sourceProviderThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 100 + offset,
            status: "completed" as const,
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            messageId: MessageId.make(`message:${prefix}:${role}:${ordinal}`),
          };
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:${role}-item-${ordinal}`),
            type: "turn-item.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: now,
            payload:
              role === "user"
                ? {
                    ...itemBase,
                    createdBy: "user",
                    creationSource: "web",
                    type: "user_message",
                    inputIntent: "turn_start",
                    text: `prompt ${text}`,
                    attachments: [],
                  }
                : {
                    ...itemBase,
                    type: "assistant_message",
                    text: `reply ${text}`,
                    streaming: false,
                  },
          });
        }
        // Edit from here on prompt two rewinds run 2 before prompt three is sent.
        if (ordinal === 2) {
          yield* projectionStore.apply({
            id: EventId.make(`event:${prefix}:run-2-rolled-back`),
            type: "run.updated",
            threadId: sourceThreadId,
            runId,
            nodeId,
            driver,
            occurredAt: rewoundAt,
            payload: runPayload(index, "rolled_back"),
          });
        }
      }

      const forkedFrom = { type: "run" as const, threadId: sourceThreadId, runId: runIds[2]! };
      const forkEvent = {
        id: EventId.make(`event:${prefix}:target-thread`),
        type: "thread.created" as const,
        threadId: targetThreadId,
        occurredAt: forkedAt,
        payload: threadPayload({ id: targetThreadId, forkedFrom, createdAt: now }),
      };
      yield* projectionStore.apply(forkEvent);

      const visibleTexts = (rows: ReadonlyArray<{ readonly item: OrchestrationV2TurnItem }>) =>
        rows.map((row) =>
          row.item.type === "user_message" || row.item.type === "assistant_message"
            ? row.item.text
            : row.item.type,
        );
      const source = yield* projectionStore.getThreadProjection(sourceThreadId);
      assert.deepEqual(visibleTexts(source.visibleTurnItems), [
        "prompt one",
        "reply one",
        "prompt three",
        "reply three",
      ]);
      const expected = ["prompt one", "reply one", "prompt three", "reply three", "fork"];
      const assertHistory = Effect.fn("test.assertForkHistory")(function* () {
        const handoff = yield* ContextHandoffService.readInheritedHandoffItems(
          projectionStore,
          (yield* projectionStore.getThreadRecords(targetThreadId, [])).thread,
        );
        assert.deepEqual(
          visibleTexts(handoff.flatMap((item) => ("unread" in item ? [] : [{ item }]))),
          expected.slice(0, -1),
        );
        const target = yield* projectionStore.getThreadProjection(targetThreadId);
        assert.deepEqual(visibleTexts(target.visibleTurnItems), expected);
        const page = yield* projectionStore.getTimelinePage(targetThreadId, {
          view: "activity",
          limit: 10,
        });
        assert.deepEqual(visibleTexts(page.items), expected);
        const window = yield* projectionStore.getThreadSnapshotWindow(targetThreadId, {
          rowLimit: 10,
        });
        assert.deepEqual(visibleTexts(window.projection.visibleTurnItems), expected);
        assert.equal(
          (yield* projectionStore.getThreadShell(targetThreadId))?.visibleItemCount,
          expected.length,
        );
      });
      yield* assertHistory();
      for (const index of [2, 0]) {
        yield* projectionStore.apply({
          id: EventId.make(`event:${prefix}:later-rewind-${index}`),
          type: "run.updated",
          threadId: sourceThreadId,
          runId: runIds[index]!,
          nodeId: nodeIds[index]!,
          driver,
          occurredAt: forkedAt,
          payload: { ...runPayload(index, "rolled_back"), completedAt: now },
        });
        yield* projectionStore.apply(forkEvent);
        yield* assertHistory();
      }
    }),
  );

  it.effect("a pull request watch keeps a finished thread working until it ends", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:watched-pull-request");
      const runId = RunId.make("run:watched-pull-request");
      const at = DateTime.makeUnsafe("2026-10-05T12:00:00.000Z");
      const thread = {
        createdBy: "user" as const,
        creationSource: "web" as const,
        id: threadId,
        projectId: ProjectId.make("project:watched-pull-request"),
        title: "Babysit the PR",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at,
        updatedAt: at,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      };
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:thread"),
        type: "thread.created",
        threadId,
        occurredAt: at,
        payload: thread,
      });
      yield* store.apply({
        id: EventId.make("event:watched-pull-request:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: at,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:watched-pull-request"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const link = {
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        url: "https://github.com/pingdotgg/t3code/pull/7",
        source: "agent" as const,
        linkedAt: DateTime.formatIso(at),
        snapshot: null,
        stack: null,
      };
      const syncPullRequests = (id: string, pullRequests: ReadonlyArray<ThreadPullRequestLink>) =>
        store.apply({
          id: EventId.make(`event:watched-pull-request:${id}`),
          type: "thread.pull-request-synced",
          threadId,
          occurredAt: at,
          payload: { ...thread, pullRequests },
        });
      const project = { title: "Project" };
      const environmentId = EnvironmentId.make("environment:watched-pull-request");
      const phase = Effect.gen(function* () {
        const shell = yield* store.getThreadShell(threadId);
        const listed = (yield* store.getShellSnapshot()).threads.find(
          (candidate) => candidate.id === threadId,
        );
        assert.deepEqual(listed?.pendingBackgroundTasks, shell?.pendingBackgroundTasks);
        yield* assertShellIndexCoversShells();
        return shell && projectThreadAwarenessV2({ environmentId, project, thread: shell })?.phase;
      });

      yield* syncPullRequests("watched", [
        {
          ...link,
          watch: {
            startedAt: DateTime.formatIso(at),
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: DateTime.formatIso(at),
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, [
        {
          taskId: "pull-request-watch:github.com/pingdotgg/t3code#7",
          description: "Watching pull request #7",
          kind: "monitor",
          awaited: true,
        },
      ]);
      assert.equal(yield* phase, "running");

      yield* syncPullRequests("unwatched", [link]);
      assert.deepEqual((yield* store.getThreadShell(threadId))?.pendingBackgroundTasks, []);
      assert.equal(yield* phase, "completed");
    }),
  );

  it.effect("dates a completion released by held background work at the release", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:held-completion");
      const runId = RunId.make("run:held-completion");
      const providerThreadId = ProviderThreadId.make("provider-thread:held-completion");
      const completedAt = DateTime.makeUnsafe("2026-09-28T12:00:00.000Z");
      const releasedAt = DateTime.makeUnsafe("2026-09-28T12:05:00.000Z");
      const providerThread = {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle" as const,
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [
          { taskId: "watch", kind: "monitor" as const, awaited: true as const },
        ],
        createdAt: completedAt,
        updatedAt: completedAt,
      };
      yield* store.apply({
        id: EventId.make("event:held-completion:thread"),
        type: "thread.created",
        threadId,
        occurredAt: completedAt,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:held-completion"),
          title: "Watch the build",
          providerInstanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: completedAt,
          updatedAt: completedAt,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:run"),
        type: "run.created",
        threadId,
        runId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId,
          modelSelection,
          providerThreadId,
          userMessageId: MessageId.make("message:held-completion"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: completedAt,
          startedAt: completedAt,
          completedAt,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-running"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: completedAt,
        payload: providerThread,
      });
      const project = { title: "Project" };
      const environmentId = EnvironmentId.make("environment:held-completion");
      yield* assertShellIndexCoversShells();
      const held = yield* store.getThreadShell(threadId);
      assert.equal(
        held && projectThreadAwarenessV2({ environmentId, project, thread: held })?.phase,
        "running",
      );

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-ended"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: releasedAt,
        payload: { ...providerThread, pendingBackgroundTasks: [], updatedAt: releasedAt },
      });
      yield* assertShellIndexCoversShells();
      const released = yield* store.getThreadShell(threadId);
      const state =
        released && projectThreadAwarenessV2({ environmentId, project, thread: released });
      assert.equal(state?.phase, "completed");
      assert.equal(state?.updatedAt, DateTime.formatIso(releasedAt));

      yield* store.apply({
        id: EventId.make("event:held-completion:monitor-restarted"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: releasedAt,
        payload: { ...providerThread, updatedAt: releasedAt },
      });
      const newerRunId = RunId.make("run:held-completion:new-provider");
      yield* store.apply({
        id: EventId.make("event:held-completion:new-provider"),
        type: "run.created",
        threadId,
        runId: newerRunId,
        occurredAt: releasedAt,
        payload: {
          ...(yield* store.getThreadProjection(threadId)).runs[0]!,
          id: newerRunId,
          ordinal: 2,
          providerThreadId: ProviderThreadId.make("provider-thread:held-completion:new-provider"),
          requestedAt: releasedAt,
          startedAt: releasedAt,
          completedAt: releasedAt,
        },
      });
      const { statements, tracer } = traceSqlStatements();
      assert.deepEqual(
        (yield* store
          .getRuntimeRecoveryProjection(threadId)
          .pipe(Effect.withTracer(tracer))).runs.map((run) => run.id),
        [runId, newerRunId],
      );
      assert.lengthOf(statements, 1);
      assert.include(statements[0]!, "orchestration_v2_projection_threads");
      // Live-item filters must hit the active partial indexes, not walk the thread's history.
      const sql = yield* SqlClient.SqlClient;
      for (const statement of statements.filter((query) => query.includes("turn_items"))) {
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${statement}`,
        )).map((row) => row.detail);
        const planText = plan.join("\n");
        for (const detail of plan) {
          assert.notMatch(detail, /turn_items_(thread_ordinal|thread_run)_idx \(thread_id=\?\)$/);
          assert.notMatch(
            detail,
            /SEARCH run USING INDEX orchestration_v2_projection_runs_thread_ordinal_idx/,
          );
          assert.notMatch(
            detail,
            /SEARCH subagent USING INDEX orchestration_v2_projection_subagents_thread_idx/,
          );
        }
        assert.include(planText, "SEARCH run USING INTEGER PRIMARY KEY (rowid=?)");
        assert.include(planText, "orchestration_v2_projection_runs_recovery_idx");
        assert.include(planText, "SEARCH subagent USING INTEGER PRIMARY KEY (rowid=?)");
      }
    }),
  );

  it.effect(
    "prunes off-window running messages via indexed lookups while retaining pending-task, checkpoint, handoff, and delegated references",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:prune-off-window-messages");
        const projectId = ProjectId.make("project:prune-off-window-messages");
        const driver = ProviderDriverKind.make("claudeAgent");
        const providerInstanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection: ModelSelection = {
          instanceId: providerInstanceId,
          model: "claude-sonnet-4-6",
        };
        const providerThreadId = ProviderThreadId.make("pt:prune-off-window-messages");
        const settledBgRunId = RunId.make("run:prune:bg-task");
        const deliveredWakeRunId = RunId.make("run:prune:delivered-wake");
        const checkpointRunId = RunId.make("run:prune:checkpoint");
        const activeRunId = RunId.make("run:prune:active");
        const queuedWakeRunId = RunId.make("run:prune:queued-wake");
        const bgUserId = MessageId.make("msg:prune:bg-user");
        const bgOldAssistantId = MessageId.make("msg:prune:bg-asst-old");
        const bgLatestAssistantId = MessageId.make("msg:prune:bg-asst-latest");
        const deliveredWakeId = MessageId.make("msg:prune:delivered-wake");
        const cpUserId = MessageId.make("msg:prune:cp-user");
        const cpLatestAssistantId = MessageId.make("msg:prune:cp-asst-latest");
        const activeUserId = MessageId.make("msg:prune:active-user");
        const steerUserId = MessageId.make("msg:prune:steer-user");
        const activeWakeId = MessageId.make("msg:prune:active-wake");
        const queuedWakeId = MessageId.make("msg:prune:queued-wake");
        const deliveryId = MessageId.make("msg:prune:delivery");
        const handoffSummaryId = MessageId.make("msg:prune:handoff-summary");
        const streamingId = MessageId.make("msg:prune:streaming");
        const visibleAssistantId = MessageId.make("msg:prune:visible-assistant");
        const ts = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, seconds));

        yield* store.apply({
          id: EventId.make("ev:prune:thread"),
          type: "thread.created",
          threadId,
          occurredAt: ts(0),
          payload: {
            id: threadId,
            projectId,
            title: "Prune off-window messages",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThreadId,
            lineage: {
              rootThreadId: threadId,
              parentThreadId: null,
              relationshipToParent: null,
            },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: ts(0),
            updatedAt: ts(0),
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        yield* store.apply({
          id: EventId.make("ev:prune:pt"),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId,
          occurredAt: ts(1),
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 3,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [
              { kind: "command", taskId: "bg_task_1", runId: settledBgRunId },
            ],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: ts(1),
            updatedAt: ts(1),
          },
        });
        const applyRun = (
          id: RunId,
          ordinal: number,
          status: "completed" | "running" | "queued",
          userMessageId: MessageId,
          at: DateTime.Utc,
        ) =>
          store.apply({
            id: EventId.make(`ev:prune:run:${id}`),
            type: "run.created",
            threadId,
            runId: id,
            occurredAt: at,
            payload: {
              id,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId,
              userMessageId,
              rootNodeId: null,
              activeAttemptId: null,
              status,
              requestedAt: at,
              startedAt: status === "queued" ? null : at,
              completedAt: status === "completed" ? at : null,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        yield* applyRun(settledBgRunId, 1, "completed", bgUserId, ts(1));
        yield* applyRun(deliveredWakeRunId, 2, "completed", deliveredWakeId, ts(2));
        yield* applyRun(checkpointRunId, 3, "completed", cpUserId, ts(3));
        yield* store.apply({
          id: EventId.make("ev:prune:run:active"),
          type: "run.created",
          threadId,
          runId: activeRunId,
          occurredAt: ts(4),
          payload: {
            id: activeRunId,
            threadId,
            ordinal: 4,
            providerInstanceId,
            modelSelection,
            providerThreadId,
            userMessageId: activeUserId,
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: ts(4),
            startedAt: ts(4),
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: {
                generation: 1,
                messageId: deliveryId,
                taskIds: [NodeId.make("task:prune:1")],
              },
            },
          },
        });
        yield* applyRun(queuedWakeRunId, 5, "queued", queuedWakeId, ts(11));
        const scopeId = CheckpointScopeId.make("scope:prune:1");
        yield* store.apply({
          id: EventId.make("ev:prune:scope"),
          type: "checkpoint-scope.created",
          threadId,
          occurredAt: ts(2),
          payload: {
            id: scopeId,
            threadId,
            runId: checkpointRunId,
            nodeId: NodeId.make("node:prune:cp"),
            parentScopeId: null,
            providerThreadId: null,
            kind: "root_run",
            ordinalWithinParent: 0,
            advancesAppRunCount: true,
            cwd: "/workspace",
            createdAt: ts(2),
          },
        });
        yield* store.apply({
          id: EventId.make("ev:prune:checkpoint"),
          type: "checkpoint.captured",
          threadId,
          occurredAt: ts(2),
          payload: {
            id: CheckpointId.make("cp:prune:1"),
            threadId,
            scopeId,
            runId: checkpointRunId,
            nodeId: NodeId.make("node:prune:cp"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 2,
            ref: CheckpointRef.make("refs/t3/checkpoints/prune-1"),
            status: "ready",
            files: [],
            capturedAt: ts(2),
          },
        });
        yield* store.apply({
          id: EventId.make("ev:prune:handoff"),
          type: "context-handoff.updated",
          threadId,
          occurredAt: ts(3),
          payload: {
            id: ContextHandoffId.make("handoff:prune:1"),
            threadId,
            targetRunId: activeRunId,
            fromProviderThreadIds: [],
            toProviderThreadId: providerThreadId,
            coveredRunOrdinals: { from: 1, to: 2 },
            strategy: "full_thread_summary",
            status: "ready",
            summaryMessageId: handoffSummaryId,
            summaryText: "Summary",
            createdByProviderInstanceId: providerInstanceId,
            createdAt: ts(3),
            updatedAt: ts(3),
          },
        });

        const applyMessage = (
          id: MessageId,
          role: "user" | "assistant",
          runId: RunId | null,
          at: DateTime.Utc,
          extra?: {
            readonly streaming?: boolean;
            readonly delegatedCompletion?: {
              readonly parentRunId: RunId;
              readonly generation: number;
              readonly taskIds: ReadonlyArray<NodeId>;
            };
          },
        ) =>
          store.apply({
            id: EventId.make(`ev:prune:msg:${id}`),
            type: "message.updated",
            threadId,
            ...(runId === null ? {} : { runId }),
            occurredAt: at,
            payload: {
              id,
              threadId,
              runId,
              nodeId: null,
              role,
              text: `body:${id}`,
              attachments: [],
              streaming: extra?.streaming === true,
              createdBy: role === "user" ? "user" : "agent",
              creationSource: role === "user" ? "web" : "provider",
              createdAt: at,
              updatedAt: at,
              ...(extra?.delegatedCompletion === undefined
                ? {}
                : { delegatedCompletion: extra.delegatedCompletion }),
            },
          });

        yield* applyMessage(bgUserId, "user", settledBgRunId, ts(1));
        yield* applyMessage(bgOldAssistantId, "assistant", settledBgRunId, ts(2));
        yield* applyMessage(bgLatestAssistantId, "assistant", settledBgRunId, ts(3));
        yield* applyMessage(deliveredWakeId, "user", deliveredWakeRunId, ts(3), {
          delegatedCompletion: {
            parentRunId: settledBgRunId,
            generation: 1,
            taskIds: [NodeId.make("task:prune:delivered")],
          },
        });
        yield* applyMessage(cpUserId, "user", checkpointRunId, ts(4));
        yield* applyMessage(cpLatestAssistantId, "assistant", checkpointRunId, ts(5));
        yield* applyMessage(handoffSummaryId, "assistant", null, ts(6));
        yield* applyMessage(activeUserId, "user", activeRunId, ts(7));
        yield* applyMessage(deliveryId, "user", null, ts(8));
        yield* applyMessage(activeWakeId, "user", activeRunId, ts(9), {
          delegatedCompletion: {
            parentRunId: activeRunId,
            generation: 1,
            taskIds: [NodeId.make("task:prune:2")],
          },
        });
        yield* applyMessage(steerUserId, "user", activeRunId, ts(10));
        yield* applyMessage(queuedWakeId, "user", queuedWakeRunId, ts(11), {
          delegatedCompletion: {
            parentRunId: activeRunId,
            generation: 2,
            taskIds: [NodeId.make("task:prune:queued")],
          },
        });

        const bgCmdId = TurnItemId.make("item:prune:bg-cmd");
        yield* store.apply({
          id: EventId.make("ev:prune:bg-cmd"),
          type: "turn-item.updated",
          threadId,
          runId: settledBgRunId,
          occurredAt: ts(2),
          payload: {
            id: bgCmdId,
            threadId,
            runId: settledBgRunId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: { driver, nativeId: "bg_task_1", strength: "strong" },
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "tail -f server.log",
            type: "command_execution",
            input: "tail -f server.log",
            exitCode: 0,
            startedAt: ts(2),
            completedAt: ts(2),
            updatedAt: ts(2),
          },
        });

        // 100 off-window completed assistant messages on the active running turn.
        for (let index = 0; index < 100; index += 1) {
          const msgId = MessageId.make(`msg:prune:off-${String(index).padStart(3, "0")}`);
          const at = ts(20 + index);
          yield* applyMessage(msgId, "assistant", activeRunId, at);
          yield* store.apply({
            id: EventId.make(`ev:prune:off-item:${index}`),
            type: "turn-item.updated",
            threadId,
            runId: activeRunId,
            occurredAt: at,
            payload: {
              id: TurnItemId.make(`item:prune:off-${String(index).padStart(3, "0")}`),
              threadId,
              runId: activeRunId,
              nodeId: null,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 10 + index,
              status: "completed",
              title: null,
              type: "assistant_message",
              messageId: msgId,
              text: `Off-window step ${index}`,
              streaming: false,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
            },
          });
        }
        // Streaming message without a window turn item, plus a visible in-window assistant message.
        yield* applyMessage(streamingId, "assistant", activeRunId, ts(130), { streaming: true });
        yield* applyMessage(visibleAssistantId, "assistant", activeRunId, ts(131));
        yield* store.apply({
          id: EventId.make("ev:prune:visible-item"),
          type: "turn-item.updated",
          threadId,
          runId: activeRunId,
          occurredAt: ts(131),
          payload: {
            id: TurnItemId.make("item:prune:visible"),
            threadId,
            runId: activeRunId,
            nodeId: null,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 200,
            status: "completed",
            title: null,
            type: "assistant_message",
            messageId: visibleAssistantId,
            text: "Visible reply",
            streaming: false,
            startedAt: ts(131),
            completedAt: ts(131),
            updatedAt: ts(131),
          },
        });
        // Trailing commands push earlier items off the 10-row window while leaving visibleAssistantId in it.
        for (let index = 0; index < 8; index += 1) {
          yield* store.apply({
            id: EventId.make(`ev:prune:tail:${index}`),
            type: "turn-item.updated",
            threadId,
            runId: activeRunId,
            occurredAt: ts(140 + index),
            payload: {
              id: TurnItemId.make(`item:prune:tail-${index}`),
              threadId,
              runId: activeRunId,
              nodeId: null,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 201 + index,
              status: "completed",
              title: null,
              type: "command_execution",
              input: `echo ${index}`,
              exitCode: 0,
              startedAt: ts(140 + index),
              completedAt: ts(140 + index),
              updatedAt: ts(140 + index),
            },
          });
        }

        const legacy = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
        });
        assert.isAbove(legacy.projection.messages.length, 100);

        const { statements, tracer } = traceSqlStatements();
        const pruned = yield* store
          .getThreadSnapshotWindow(threadId, {
            rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
            pruneOffWindowMessages: true,
          })
          .pipe(Effect.withTracer(tracer));

        const prunedIds = new Set(pruned.projection.messages.map((message) => message.id));
        // Off-window completed assistant messages and delivered wakes from finished runs are pruned.
        assert.isFalse(prunedIds.has(MessageId.make("msg:prune:off-000")));
        assert.isFalse(prunedIds.has(MessageId.make("msg:prune:off-020")));
        assert.isFalse(prunedIds.has(bgOldAssistantId));
        assert.isFalse(prunedIds.has(deliveredWakeId));
        // Every referenced message stays intact.
        for (const expectedId of [
          bgUserId,
          bgLatestAssistantId,
          cpUserId,
          cpLatestAssistantId,
          handoffSummaryId,
          activeUserId,
          deliveryId,
          activeWakeId,
          queuedWakeId,
          steerUserId,
          streamingId,
          visibleAssistantId,
        ]) {
          assert.isTrue(
            prunedIds.has(expectedId),
            `Expected pruned snapshot to retain ${expectedId}`,
          );
        }

        // Verify the pruned messages query uses index seeks and never scans any aliased table.
        const prunedMessagesQuery = statements.find(
          (statement) =>
            statement.includes("orchestration_v2_projection_messages_latest_user_idx") &&
            statement.includes("orchestration_v2_projection_messages_run_idx"),
        );
        assert.isDefined(prunedMessagesQuery);
        assert.notInclude(prunedMessagesQuery!, "$.workflowScript");
        assert.notInclude(
          prunedMessagesQuery!,
          "orchestration_v2_projection_messages_delegated_task_idx",
        );
        assert.isAtMost((prunedMessagesQuery!.match(/\bUNION\b/g) ?? []).length + 1, 7);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${prunedMessagesQuery}`,
        )).map((row) => row.detail);
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH message USING INDEX sqlite_autoindex_orchestration_v2_projection_messages_1\b/.test(
              detail,
            ),
          ).length,
          3,
          `Expected 3 message PK seeks, got:\n${plan.join("\n")}`,
        );
        assert.equal(
          plan.filter((detail) => /^SEARCH run USING INDEX \w+ \(run_id=\?\)/.test(detail)).length,
          1,
          `Expected 1 run_id seek, got:\n${plan.join("\n")}`,
        );
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH message USING INDEX orchestration_v2_projection_messages_latest_user_idx\b/.test(
              detail,
            ),
          ).length,
          1,
          `Expected 1 latest-user seek, got:\n${plan.join("\n")}`,
        );
        assert.isFalse(
          plan.some((detail) =>
            detail.includes("orchestration_v2_projection_messages_delegated_task_idx"),
          ),
        );
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH (?:message|candidate) USING INDEX orchestration_v2_projection_messages_run_idx\b/.test(
              detail,
            ),
          ).length,
          2,
          `Expected 2 run-index seeks, got:\n${plan.join("\n")}`,
        );
        assert.isFalse(
          plan.some((detail) =>
            detail.includes("orchestration_v2_projection_messages_thread_created_idx"),
          ),
        );
        for (const detail of plan) {
          if (!/\bSCAN\b/.test(detail)) continue;
          assert.match(
            detail,
            /^SCAN (?:(?:wanted|extra_run|active_run|target_run) VIRTUAL TABLE INDEX\b|\(subquery-\d+\)$|SUBQUERY \d+$)/,
            `Unexpected table scan in pruned messages query plan: ${detail}\nFull plan:\n${plan.join("\n")}`,
          );
        }

        // History paging brings back the pending background task item with nativeItemRef intact.
        const bounded = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          pruneOffWindowMessages: true,
        });
        const boundedIds = new Set(bounded.projection.messages.map((message) => message.id));
        assert.isFalse(boundedIds.has(deliveredWakeId));
        assert.isTrue(boundedIds.has(deliveryId));
        assert.isTrue(boundedIds.has(activeWakeId));
        assert.isTrue(boundedIds.has(queuedWakeId));

        // Trimming visibleAssistantId's turn item still retains visibleAssistantId (newer by createdAt)
        // alongside streamingId (older unitemized streaming message sorted after it by turn-item order).
        const tightlyBounded = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
          pruneOffWindowMessages: true,
        });
        assert.isFalse(
          tightlyBounded.projection.turnItems.some(
            (item) => "messageId" in item && item.messageId === visibleAssistantId,
          ),
        );
        const tightIds = new Set(tightlyBounded.projection.messages.map((message) => message.id));
        assert.isTrue(tightIds.has(visibleAssistantId));
        assert.isTrue(tightIds.has(streamingId));

        assert.isNotNull(bounded.historyCursor);
        const page = yield* store.getThreadHistoryPage(threadId, bounded.historyCursor!, bgCmdId);
        const historyBgCmd = page.items.find((row) => row.sourceItemId === bgCmdId)?.item;
        assert.deepEqual(historyBgCmd?.nativeItemRef, {
          driver,
          nativeId: "bg_task_1",
          strength: "strong",
        });
      }),
  );

  it.effect(
    "opens pruned bounded snapshot with 520 queued runs without hitting SQLite's compound-SELECT limit",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:prune-520-queued-runs");
        const projectId = ProjectId.make("project:prune-520-queued-runs");
        const driver = ProviderDriverKind.make("claudeAgent");
        const providerInstanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection: ModelSelection = {
          instanceId: providerInstanceId,
          model: "claude-sonnet-4-6",
        };
        const providerThreadId = ProviderThreadId.make("pt:prune-520-queued-runs");
        const bgRunId = RunId.make("run:queued-limit:bg");
        const activeRunId = RunId.make("run:queued-limit:active");
        const bgUserId = MessageId.make("msg:queued-limit:bg-user");
        const bgTieOlderId = MessageId.make("msg:queued-limit:bg-asst-a");
        const bgTieWinnerId = MessageId.make("msg:queued-limit:bg-asst-z");
        const activeUserId = MessageId.make("msg:queued-limit:active-user");
        const activeStreamingId = MessageId.make("msg:queued-limit:active-streaming");
        const ts = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 29, 0, 0, seconds));

        const applyMessage = (
          id: MessageId,
          role: "user" | "assistant",
          runId: RunId,
          at: DateTime.Utc,
          streaming = false,
        ) =>
          store.apply({
            id: EventId.make(`ev:queued-limit:msg:${id}`),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: at,
            payload: {
              id,
              threadId,
              runId,
              nodeId: null,
              role,
              text: `body:${id}`,
              attachments: [],
              streaming,
              createdBy: role === "user" ? "user" : "agent",
              creationSource: role === "user" ? "web" : "provider",
              createdAt: at,
              updatedAt: at,
            },
          });

        const queuedCount = 520;
        const queuedUserIds: MessageId[] = [];

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* store.apply({
              id: EventId.make("ev:queued-limit:thread"),
              type: "thread.created",
              threadId,
              occurredAt: ts(0),
              payload: {
                id: threadId,
                projectId,
                title: "Prune with 520 queued runs",
                providerInstanceId,
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThreadId,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: null,
                  relationshipToParent: null,
                },
                forkedFrom: null,
                createdBy: "user",
                creationSource: "web",
                createdAt: ts(0),
                updatedAt: ts(0),
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            });
            yield* store.apply({
              id: EventId.make("ev:queued-limit:pt"),
              type: "provider-thread.updated",
              threadId,
              driver,
              providerInstanceId,
              occurredAt: ts(1),
              payload: {
                id: providerThreadId,
                driver,
                providerInstanceId,
                providerSessionId: null,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                status: "active",
                firstRunOrdinal: 1,
                lastRunOrdinal: queuedCount + 2,
                handoffIds: [],
                forkedFrom: null,
                pendingBackgroundTasks: [
                  { kind: "command", taskId: "bg_task_tie", runId: bgRunId },
                ],
                contextUsage: null,
                nativeMetadata: null,
                goal: null,
                createdAt: ts(1),
                updatedAt: ts(1),
              },
            });
            yield* store.apply({
              id: EventId.make("ev:queued-limit:run:bg"),
              type: "run.created",
              threadId,
              runId: bgRunId,
              occurredAt: ts(1),
              payload: {
                id: bgRunId,
                threadId,
                ordinal: 1,
                providerInstanceId,
                modelSelection,
                providerThreadId,
                userMessageId: bgUserId,
                rootNodeId: null,
                activeAttemptId: null,
                status: "completed",
                requestedAt: ts(1),
                startedAt: ts(1),
                completedAt: ts(2),
                checkpointId: null,
                contextHandoffId: null,
              },
            });
            yield* applyMessage(bgUserId, "user", bgRunId, ts(1));
            // Same created_at timestamp verifies message_id DESC tie-breaking.
            yield* applyMessage(bgTieOlderId, "assistant", bgRunId, ts(2));
            yield* applyMessage(bgTieWinnerId, "assistant", bgRunId, ts(2));

            yield* store.apply({
              id: EventId.make("ev:queued-limit:run:active"),
              type: "run.created",
              threadId,
              runId: activeRunId,
              occurredAt: ts(3),
              payload: {
                id: activeRunId,
                threadId,
                ordinal: 2,
                providerInstanceId,
                modelSelection,
                providerThreadId,
                userMessageId: activeUserId,
                rootNodeId: null,
                activeAttemptId: null,
                status: "running",
                requestedAt: ts(3),
                startedAt: ts(3),
                completedAt: null,
                checkpointId: null,
                contextHandoffId: null,
              },
            });
            yield* applyMessage(activeUserId, "user", activeRunId, ts(3));

            for (let index = 0; index < 15; index += 1) {
              const msgId = MessageId.make(
                `msg:queued-limit:off-${String(index).padStart(2, "0")}`,
              );
              const at = ts(10 + index);
              yield* applyMessage(msgId, "assistant", activeRunId, at);
              yield* store.apply({
                id: EventId.make(`ev:queued-limit:off-item:${index}`),
                type: "turn-item.updated",
                threadId,
                runId: activeRunId,
                occurredAt: at,
                payload: {
                  id: TurnItemId.make(`item:queued-limit:off-${String(index).padStart(2, "0")}`),
                  threadId,
                  runId: activeRunId,
                  nodeId: null,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 10 + index,
                  status: "completed",
                  title: null,
                  type: "assistant_message",
                  messageId: msgId,
                  text: `Off-window step ${index}`,
                  streaming: false,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                },
              });
            }
            for (let index = 0; index < 12; index += 1) {
              const at = ts(40 + index);
              yield* store.apply({
                id: EventId.make(`ev:queued-limit:tail:${index}`),
                type: "turn-item.updated",
                threadId,
                runId: activeRunId,
                occurredAt: at,
                payload: {
                  id: TurnItemId.make(`item:queued-limit:tail-${String(index).padStart(2, "0")}`),
                  threadId,
                  runId: activeRunId,
                  nodeId: null,
                  providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 40 + index,
                  status: "completed",
                  title: null,
                  type: "command_execution",
                  input: `echo ${index}`,
                  exitCode: 0,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                },
              });
            }
            // A newer streaming message must not displace off-14 as the latest completed reply.
            yield* applyMessage(activeStreamingId, "assistant", activeRunId, ts(60), true);

            for (let index = 0; index < queuedCount; index += 1) {
              const suffix = String(index).padStart(3, "0");
              const runId = RunId.make(`run:queued-limit:q-${suffix}`);
              const userMsgId = MessageId.make(`msg:queued-limit:q-user-${suffix}`);
              const at = ts(100 + index);
              queuedUserIds.push(userMsgId);
              yield* store.apply({
                id: EventId.make(`ev:queued-limit:run:q-${suffix}`),
                type: "run.created",
                threadId,
                runId,
                occurredAt: at,
                payload: {
                  id: runId,
                  threadId,
                  ordinal: 3 + index,
                  providerInstanceId,
                  modelSelection,
                  providerThreadId,
                  userMessageId: userMsgId,
                  rootNodeId: null,
                  activeAttemptId: null,
                  status: "queued",
                  requestedAt: at,
                  startedAt: null,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              });
              yield* applyMessage(userMsgId, "user", runId, at);
            }
          }),
        );

        const { statements, tracer } = traceSqlStatements();
        const pruned = yield* store
          .getThreadSnapshotWindow(threadId, {
            rowLimit: 10,
            pruneOffWindowMessages: true,
          })
          .pipe(Effect.withTracer(tracer));

        const prunedIds = new Set(pruned.projection.messages.map((message) => message.id));
        // Off-window earlier assistant messages are pruned; each tracked run keeps only its latest.
        assert.isFalse(prunedIds.has(bgTieOlderId));
        assert.isFalse(prunedIds.has(MessageId.make("msg:queued-limit:off-00")));
        assert.isFalse(prunedIds.has(MessageId.make("msg:queued-limit:off-13")));
        for (const expectedId of [
          bgUserId,
          bgTieWinnerId,
          activeUserId,
          MessageId.make("msg:queued-limit:off-14"),
          activeStreamingId,
          ...queuedUserIds,
        ]) {
          assert.isTrue(
            prunedIds.has(expectedId),
            `Expected pruned snapshot to retain ${expectedId}`,
          );
        }

        const bounded = buildBoundedThreadProjection({
          projection: pruned.projection,
          snapshotSequence: pruned.snapshotSequence,
          pruneOffWindowMessages: true,
        });
        const boundedIds = new Set(bounded.projection.messages.map((message) => message.id));
        assert.isFalse(boundedIds.has(bgTieOlderId));
        assert.isFalse(boundedIds.has(MessageId.make("msg:queued-limit:off-00")));
        assert.isTrue(boundedIds.has(bgTieWinnerId));
        assert.isTrue(boundedIds.has(MessageId.make("msg:queued-limit:off-14")));
        assert.isTrue(boundedIds.has(activeStreamingId));
        assert.isTrue(boundedIds.has(queuedUserIds[0]!));
        assert.isTrue(boundedIds.has(queuedUserIds.at(-1)!));

        const prunedMessagesQuery = statements.find(
          (statement) =>
            statement.includes("orchestration_v2_projection_messages_latest_user_idx") &&
            statement.includes("orchestration_v2_projection_messages_run_idx"),
        );
        assert.isDefined(prunedMessagesQuery);
        assert.notInclude(
          prunedMessagesQuery!,
          "orchestration_v2_projection_messages_delegated_task_idx",
        );
        assert.isAtMost((prunedMessagesQuery!.match(/\bUNION\b/g) ?? []).length + 1, 7);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${prunedMessagesQuery}`,
        )).map((row) => row.detail);
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH (?:message|candidate) USING INDEX orchestration_v2_projection_messages_run_idx\b/.test(
              detail,
            ),
          ).length,
          2,
          `Expected 2 run-index seeks, got:\n${plan.join("\n")}`,
        );
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH message USING INDEX orchestration_v2_projection_messages_latest_user_idx\b/.test(
              detail,
            ),
          ).length,
          1,
          `Expected 1 latest-user seek, got:\n${plan.join("\n")}`,
        );
        assert.isFalse(
          plan.some((detail) =>
            detail.includes("orchestration_v2_projection_messages_thread_created_idx"),
          ),
        );
        assert.equal(
          plan.filter((detail) =>
            /^SEARCH message USING INDEX sqlite_autoindex_orchestration_v2_projection_messages_1\b/.test(
              detail,
            ),
          ).length,
          3,
          `Expected 3 message PK seeks, got:\n${plan.join("\n")}`,
        );
        assert.equal(
          plan.filter((detail) => /^SEARCH run USING INDEX \w+ \(run_id=\?\)/.test(detail)).length,
          1,
          `Expected 1 run_id seek, got:\n${plan.join("\n")}`,
        );
        for (const detail of plan) {
          if (!/\bSCAN\b/.test(detail)) continue;
          assert.match(
            detail,
            /^SCAN (?:(?:wanted|extra_run|active_run|target_run) VIRTUAL TABLE INDEX\b|\(subquery-\d+\)$|SUBQUERY \d+$)/,
            `Unexpected table scan in pruned messages query plan: ${detail}\nFull plan:\n${plan.join("\n")}`,
          );
        }
      }),
  );

  it.effect(
    "defers full folded turns under deferWork=turn and restores items, messages, and subagents on view=work",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:defer-work-v2");
        const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
        const scopeId = CheckpointScopeId.make("checkpoint-scope:defer-work-v2");
        yield* store.apply({
          id: EventId.make("event:defer-v2:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:defer-work-v2"),
            title: "Defer work v2",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });

        let ordinal = 0;
        let eventCount = 0;
        const nextEventId = () => EventId.make(`event:defer-v2:${++eventCount}`);

        const writeCompletedLongRun = Effect.fnUntraced(function* (input: {
          readonly runIndex: number;
          readonly liveSubagent?: boolean;
        }) {
          const runId = RunId.make(`run:defer-v2:${input.runIndex}`);
          const rootNodeId = NodeId.make(`node:defer-v2:${input.runIndex}:root`);
          const promptMsgId = MessageId.make(`msg:defer-v2:${input.runIndex}:user`);
          const midMsgId1 = MessageId.make(`msg:defer-v2:${input.runIndex}:mid-1`);
          const midMsgId2 = MessageId.make(`msg:defer-v2:${input.runIndex}:mid-2`);
          const preSteerMsgId = MessageId.make(`msg:defer-v2:${input.runIndex}:pre-steer`);
          const steerMsgId = MessageId.make(`msg:defer-v2:${input.runIndex}:steer`);
          const finalMsgId = MessageId.make(`msg:defer-v2:${input.runIndex}:final`);
          const subagentId1 = NodeId.make(`subagent:defer-v2:${input.runIndex}:1`);
          const subagentId2 = NodeId.make(`subagent:defer-v2:${input.runIndex}:2`);
          const checkpointId = CheckpointId.make(`checkpoint:defer-v2:${input.runIndex}`);

          const emitMessage = (
            id: MessageId,
            role: "user" | "assistant",
            text: string,
            inputIntent: "turn_start" | "steer" = "turn_start",
          ) =>
            Effect.gen(function* () {
              const createdBy = role === "user" ? ("user" as const) : ("agent" as const);
              yield* store.apply({
                id: nextEventId(),
                type: "message.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                driver,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  id,
                  threadId,
                  runId,
                  nodeId: rootNodeId,
                  role,
                  text,
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                  createdBy,
                  creationSource: "web",
                },
              });
              ordinal += 1;
              const itemId = TurnItemId.make(`item:defer-v2:${input.runIndex}:${ordinal}`);
              yield* store.apply({
                id: nextEventId(),
                type: "turn-item.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                driver,
                providerInstanceId,
                occurredAt: now,
                payload:
                  role === "user"
                    ? {
                        id: itemId,
                        type: "user_message",
                        threadId,
                        runId,
                        nodeId: rootNodeId,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal,
                        status: "completed",
                        title: null,
                        createdBy,
                        creationSource: "web",
                        inputIntent,
                        messageId: id,
                        text,
                        attachments: [],
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                      }
                    : {
                        id: itemId,
                        type: "assistant_message",
                        threadId,
                        runId,
                        nodeId: rootNodeId,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal,
                        status: "completed",
                        title: null,
                        messageId: id,
                        text,
                        streaming: false,
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                      },
              });
              return itemId;
            });

          const emitWork = (count: number) =>
            Effect.forEach(
              Array.from({ length: count }, (_, idx) => idx),
              (idx) => {
                ordinal += 1;
                return store.apply({
                  id: nextEventId(),
                  type: "turn-item.updated",
                  threadId,
                  runId,
                  nodeId: rootNodeId,
                  driver,
                  providerInstanceId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make(`item:defer-v2:${input.runIndex}:work:${ordinal}`),
                    type: "command_execution",
                    threadId,
                    runId,
                    nodeId: rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "completed",
                    title: `Check ${idx}`,
                    input: `check-${idx}`,
                    output: `ok-${idx}`,
                    exitCode: 0,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              },
              { discard: true },
            );

          const emitSubagent = (
            subagentId: NodeId,
            status: "completed" | "running" | "idle",
            options?: { readonly workflow?: true; readonly remoteChild?: true },
          ) =>
            Effect.gen(function* () {
              const remoteChild =
                options?.remoteChild === true
                  ? {
                      environmentId: EnvironmentId.make("env:defer-v2:remote"),
                      threadId: ThreadId.make(`thread:defer-v2:remote:${subagentId}`),
                      label: "Remote host",
                    }
                  : undefined;
              yield* store.apply({
                id: nextEventId(),
                type: "subagent.updated",
                threadId,
                runId,
                nodeId: subagentId,
                driver,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  id: subagentId,
                  threadId,
                  runId,
                  parentNodeId: rootNodeId,
                  origin: "app_owned",
                  createdBy: "agent",
                  driver,
                  providerInstanceId,
                  providerThreadId: null,
                  childThreadId: null,
                  ...(remoteChild === undefined ? {} : { remoteChild }),
                  nativeTaskRef: null,
                  prompt: "Inspect module",
                  title: `Subagent ${subagentId}`,
                  model: modelSelection.model,
                  status,
                  ...(options?.workflow === true ? { workflow: { phases: [], agents: [] } } : {}),
                  result: status === "completed" ? "Looks good" : null,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                  updatedAt: now,
                },
              });
              ordinal += 1;
              const itemId = TurnItemId.make(`item:defer-v2:${input.runIndex}:subagent:${ordinal}`);
              yield* store.apply({
                id: nextEventId(),
                type: "turn-item.updated",
                threadId,
                runId,
                nodeId: rootNodeId,
                driver,
                providerInstanceId,
                occurredAt: now,
                payload: {
                  id: itemId,
                  type: "subagent",
                  threadId,
                  runId,
                  nodeId: rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal,
                  status,
                  title: `Subagent ${subagentId}`,
                  subagentId,
                  origin: "app_owned",
                  driver,
                  providerInstanceId,
                  childThreadId: null,
                  ...(remoteChild === undefined ? {} : { remoteChild }),
                  prompt: "Inspect module",
                  result: status === "completed" ? "Looks good" : null,
                  startedAt: now,
                  completedAt: status === "completed" ? now : null,
                  updatedAt: now,
                },
              });
              return itemId;
            });

          yield* store.apply({
            id: nextEventId(),
            type: "run.created",
            threadId,
            runId,
            nodeId: rootNodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: input.runIndex,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: promptMsgId,
              rootNodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId,
              contextHandoffId: null,
            },
          });
          yield* emitMessage(promptMsgId, "user", `Run ${input.runIndex} request`);
          yield* emitWork(80);
          const midItem1 = yield* emitMessage(midMsgId1, "assistant", "Inspecting files...");
          const subagentItem1 = yield* emitSubagent(subagentId1, "completed");
          if (input.runIndex === 1) {
            yield* store.apply({
              id: nextEventId(),
              type: "checkpoint-scope.created",
              threadId,
              runId,
              nodeId: rootNodeId,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: scopeId,
                threadId,
                runId,
                nodeId: rootNodeId,
                parentScopeId: null,
                providerThreadId: null,
                kind: "root_run",
                ordinalWithinParent: 0,
                advancesAppRunCount: true,
                cwd: "/workspace/defer-work-v2",
                createdAt: now,
              },
            });
          }
          yield* store.apply({
            id: nextEventId(),
            type: "checkpoint.captured",
            threadId,
            runId,
            nodeId: rootNodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId,
              runId,
              nodeId: rootNodeId,
              parentCheckpointId: null,
              ordinalWithinScope: input.runIndex,
              appRunOrdinal: input.runIndex,
              ref: CheckpointRef.make(`refs/t3/defer-v2/${input.runIndex}`),
              status: "ready",
              files: [{ path: "src/app.ts", kind: "modified", additions: 5, deletions: 2 }],
              capturedAt: now,
            },
          });
          ordinal += 1;
          const checkpointItemId = TurnItemId.make(
            `item:defer-v2:${input.runIndex}:checkpoint:${ordinal}`,
          );
          yield* store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId: rootNodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: checkpointItemId,
              type: "checkpoint",
              threadId,
              runId,
              nodeId: rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: "Checkpoint",
              checkpointId,
              scopeId,
              files: [{ path: "src/app.ts", kind: "modified", additions: 5, deletions: 2 }],
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
          const midItem2 = yield* emitMessage(midMsgId2, "assistant", "Updating tests...");
          const subagentItem2 = yield* emitSubagent(
            subagentId2,
            input.liveSubagent ? "idle" : "completed",
            input.liveSubagent ? undefined : { remoteChild: true },
          );
          const workflowSubagentId = NodeId.make(`subagent:defer-v2:${input.runIndex}:workflow`);
          const workflowSubagentItem = yield* emitSubagent(workflowSubagentId, "completed", {
            workflow: true,
          });
          yield* emitWork(80);
          const preSteerItem = yield* emitMessage(
            preSteerMsgId,
            "assistant",
            "Completed the first pass across server and client-runtime projections, and verified that all existing wire invariants remain intact before handling follow-ups.",
          );
          yield* emitMessage(steerMsgId, "user", "Also check the follow-up case", "steer");
          const finalItem = yield* emitMessage(
            finalMsgId,
            "assistant",
            "Finished the follow-up pass as well and verified that every snapshot, history page, and expansion restores full fidelity.",
          );

          return {
            runId,
            midMsgId1,
            midMsgId2,
            preSteerMsgId,
            finalMsgId,
            midItem1,
            midItem2,
            preSteerItem,
            finalItem,
            subagentId1,
            subagentId2,
            workflowSubagentId,
            subagentItem1,
            subagentItem2,
            workflowSubagentItem,
            checkpointId,
            checkpointItemId,
          };
        });

        const run1 = yield* writeCompletedLongRun({ runIndex: 1 });

        // Legacy deferWork="work" keeps intermediate replies, subagents, and checkpoint turn items.
        const legacyWindow = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "work",
        });
        const legacyItemIds = new Set(
          legacyWindow.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        assert.isTrue(legacyItemIds.has(String(run1.midItem1)));
        assert.isTrue(legacyItemIds.has(String(run1.midItem2)));
        assert.isTrue(legacyItemIds.has(String(run1.subagentItem1)));
        assert.isTrue(legacyItemIds.has(String(run1.checkpointItemId)));
        const legacyAnchor = legacyWindow.projection.visibleTurnItems.find(
          (row) => row.item.deferredWork !== undefined,
        );
        assert.isDefined(legacyAnchor?.item.deferredWork);
        assert.isUndefined(legacyAnchor!.item.deferredWork!.deferredTurn);
        assert.isUndefined(decodeThreadHistoryCursor(legacyAnchor!.item.deferredWork!.cursor).dt);

        // Opt-in deferWork="turn" folds intermediate replies and mid-turn checkpoints, while
        // keeping latest-run and workflow subagent turn items inline.
        const v2Window = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const v2ItemIds = new Set(
          v2Window.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        assert.isFalse(v2ItemIds.has(String(run1.midItem1)));
        assert.isFalse(v2ItemIds.has(String(run1.midItem2)));
        assert.isTrue(v2ItemIds.has(String(run1.subagentItem1)));
        assert.isTrue(v2ItemIds.has(String(run1.subagentItem2)));
        assert.isTrue(v2ItemIds.has(String(run1.workflowSubagentItem)));
        assert.isFalse(v2ItemIds.has(String(run1.checkpointItemId)));
        assert.isTrue(v2ItemIds.has(String(run1.preSteerItem)));
        assert.isTrue(v2ItemIds.has(String(run1.finalItem)));

        // Deferred assistant messages are omitted from projection.messages, while
        // projection.checkpoints[] stays intact for turn diff cards and the latest started
        // run keeps its projection.subagents[] for the Agents pill.
        const v2MessageIds = new Set(v2Window.projection.messages.map((message) => message.id));
        assert.isFalse(v2MessageIds.has(run1.midMsgId1));
        assert.isFalse(v2MessageIds.has(run1.midMsgId2));
        assert.isTrue(v2MessageIds.has(run1.preSteerMsgId));
        assert.isTrue(v2MessageIds.has(run1.finalMsgId));
        assert.deepEqual(
          new Set(v2Window.projection.subagents.map((subagent) => subagent.id)),
          new Set([run1.subagentId1, run1.subagentId2, run1.workflowSubagentId]),
        );
        assert.include(
          v2Window.projection.checkpoints.map((checkpoint) => checkpoint.id),
          run1.checkpointId,
        );

        const v2Anchor = v2Window.projection.visibleTurnItems.find(
          (row) => row.item.deferredWork !== undefined,
        );
        assert.isDefined(v2Anchor?.item.deferredWork);
        assert.isTrue(v2Anchor!.item.deferredWork!.deferredTurn);
        assert.isTrue(decodeThreadHistoryCursor(v2Anchor!.item.deferredWork!.cursor).dt);

        // Once a newer non-rolled-back run starts, older runs omit completed non-workflow
        // subagents from projection.subagents unless resumed by a retained turn item, while
        // workflow subagents always stay reachable.
        const followupRunId = RunId.make("run:defer-v2:followup");
        const followupRootNodeId = NodeId.make("node:defer-v2:followup:root");
        const followupPromptId = MessageId.make("msg:defer-v2:followup:prompt");
        const followupReplyId = MessageId.make("msg:defer-v2:followup:reply");
        yield* store.apply({
          id: nextEventId(),
          type: "run.created",
          threadId,
          runId: followupRunId,
          nodeId: followupRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: followupRunId,
            threadId,
            ordinal: 2,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: followupPromptId,
            rootNodeId: followupRootNodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        ordinal += 1;
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId,
          runId: followupRunId,
          nodeId: followupRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:defer-v2:followup:prompt:${ordinal}`),
            type: "user_message",
            threadId,
            runId: followupRunId,
            nodeId: followupRootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            createdBy: "user",
            creationSource: "web",
            messageId: followupPromptId,
            inputIntent: "turn_start",
            text: "Follow-up turn",
            attachments: [],
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        ordinal += 1;
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId,
          runId: followupRunId,
          nodeId: followupRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:defer-v2:followup:resumed-subagent:${ordinal}`),
            type: "subagent",
            threadId,
            runId: followupRunId,
            nodeId: followupRootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: `Resumed ${run1.subagentId1}`,
            subagentId: run1.subagentId1,
            origin: "app_owned",
            driver,
            providerInstanceId,
            childThreadId: null,
            prompt: "Continue module review",
            result: "Updated",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        ordinal += 1;
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId,
          runId: followupRunId,
          nodeId: followupRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:defer-v2:followup:reply:${ordinal}`),
            type: "assistant_message",
            threadId,
            runId: followupRunId,
            nodeId: followupRootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            messageId: followupReplyId,
            text: "Follow-up done.",
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });

        const afterFollowup = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const afterFollowupItemIds = new Set(
          afterFollowup.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        // Once run1 is no longer the latest started run, its non-workflow completed subagent
        // turn items defer while workflow subagent turn items stay visible inline.
        assert.isFalse(afterFollowupItemIds.has(String(run1.subagentItem1)));
        assert.isFalse(afterFollowupItemIds.has(String(run1.subagentItem2)));
        assert.isTrue(afterFollowupItemIds.has(String(run1.workflowSubagentItem)));
        const afterFollowupSubagentIds = new Set(
          afterFollowup.projection.subagents.map((subagent) => subagent.id),
        );
        // Settled subagent records (including remote children with no local thread shell fallback)
        // stay intact on the bounded snapshot so Previous agents never loses them.
        assert.isTrue(afterFollowupSubagentIds.has(run1.subagentId2));
        assert.isDefined(
          afterFollowup.projection.subagents.find((subagent) => subagent.id === run1.subagentId2)
            ?.remoteChild,
        );
        assert.isTrue(afterFollowupSubagentIds.has(run1.subagentId1));
        assert.isTrue(afterFollowupSubagentIds.has(run1.workflowSubagentId));

        // Multi-page view=work expansion of run1 restores every deferred item, message, and subagent,
        // while workflow subagents stayed inline and are not re-emitted inside the deferred group.
        const afterFollowupAnchor = afterFollowup.projection.visibleTurnItems.find(
          (row) => row.item.runId === run1.runId && row.item.deferredWork !== undefined,
        );
        assert.isDefined(afterFollowupAnchor?.item.deferredWork);
        assert.isTrue(decodeThreadHistoryCursor(afterFollowupAnchor!.item.deferredWork!.cursor).ds);
        const restoredItemIds = new Set<string>();
        const restoredMessageIds = new Set<string>();
        const restoredSubagentIds = new Set<string>();
        const seenCursors = new Set<string>();
        let pageCursor: string | null = afterFollowupAnchor!.item.deferredWork!.cursor;
        let pages = 0;
        while (pageCursor !== null) {
          assert.isFalse(seenCursors.has(pageCursor));
          seenCursors.add(pageCursor);
          pages += 1;
          const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
            threadId,
            pageCursor,
            String(afterFollowupAnchor!.sourceItemId),
            false,
            "work",
          );
          assert.isTrue(page.deferredTurn);
          for (const row of page.items) {
            assert.isFalse(restoredItemIds.has(String(row.sourceItemId)));
            restoredItemIds.add(String(row.sourceItemId));
          }
          for (const message of page.messages ?? []) {
            assert.isFalse(restoredMessageIds.has(String(message.id)));
            restoredMessageIds.add(String(message.id));
          }
          for (const subagent of page.subagents ?? []) {
            assert.isFalse(restoredSubagentIds.has(String(subagent.id)));
            restoredSubagentIds.add(String(subagent.id));
          }
          if (page.nextCursor !== null) {
            assert.isTrue(decodeThreadHistoryCursor(page.nextCursor).dt);
            assert.isTrue(decodeThreadHistoryCursor(page.nextCursor).ds);
          }
          pageCursor = page.nextCursor;
        }
        assert.isAbove(pages, 1);
        assert.equal(restoredItemIds.size, afterFollowupAnchor!.item.deferredWork!.itemCount);
        assert.isTrue(restoredItemIds.has(String(run1.midItem1)));
        assert.isTrue(restoredItemIds.has(String(run1.midItem2)));
        assert.isTrue(restoredItemIds.has(String(run1.subagentItem1)));
        assert.isTrue(restoredItemIds.has(String(run1.subagentItem2)));
        assert.isFalse(restoredItemIds.has(String(run1.workflowSubagentItem)));
        assert.isTrue(restoredItemIds.has(String(run1.checkpointItemId)));
        assert.isFalse(restoredItemIds.has(String(run1.preSteerItem)));
        assert.isFalse(restoredItemIds.has(String(run1.finalItem)));
        assert.isTrue(restoredMessageIds.has(String(run1.midMsgId1)));
        assert.isTrue(restoredMessageIds.has(String(run1.midMsgId2)));
        assert.isFalse(restoredMessageIds.has(String(run1.preSteerMsgId)));
        assert.isFalse(restoredMessageIds.has(String(run1.finalMsgId)));
        assert.isTrue(restoredSubagentIds.has(String(run1.subagentId1)));
        assert.isTrue(restoredSubagentIds.has(String(run1.subagentId2)));
        assert.isFalse(restoredSubagentIds.has(String(run1.workflowSubagentId)));

        // Undoing the subsequent run makes run1 the latest started run again, but expanding the
        // previously issued cursor must still honor its issued eligibility and restore every row.
        yield* store.apply({
          id: nextEventId(),
          type: "run.updated",
          threadId,
          runId: followupRunId,
          nodeId: followupRootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: followupRunId,
            threadId,
            ordinal: 2,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: followupPromptId,
            rootNodeId: followupRootNodeId,
            activeAttemptId: null,
            status: "rolled_back",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        const afterUndoRestoredIds = new Set<string>();
        let undoCursor: string | null = afterFollowupAnchor!.item.deferredWork!.cursor;
        while (undoCursor !== null) {
          const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
            threadId,
            undoCursor,
            String(afterFollowupAnchor!.sourceItemId),
            false,
            "work",
          );
          assert.isTrue(page.deferredTurn);
          for (const row of page.items) {
            afterUndoRestoredIds.add(String(row.sourceItemId));
          }
          undoCursor = page.nextCursor;
        }
        assert.equal(afterUndoRestoredIds.size, afterFollowupAnchor!.item.deferredWork!.itemCount);
        assert.isTrue(afterUndoRestoredIds.has(String(run1.subagentItem1)));
        assert.isTrue(afterUndoRestoredIds.has(String(run1.subagentItem2)));

        // An idle/live subagent in a completed run prevents subagent deferral and keeps its subagent record,
        // even once a newer run has started so run3 is no longer the latest started run.
        const run3 = yield* writeCompletedLongRun({ runIndex: 3, liveSubagent: true });
        const run4Id = RunId.make("run:defer-v2:after-live");
        const run4RootNodeId = NodeId.make("node:defer-v2:after-live:root");
        const run4PromptId = MessageId.make("msg:defer-v2:after-live:prompt");
        const run4ReplyId = MessageId.make("msg:defer-v2:after-live:reply");
        yield* store.apply({
          id: nextEventId(),
          type: "run.created",
          threadId,
          runId: run4Id,
          nodeId: run4RootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: run4Id,
            threadId,
            ordinal: 4,
            providerInstanceId,
            modelSelection,
            providerThreadId: null,
            userMessageId: run4PromptId,
            rootNodeId: run4RootNodeId,
            activeAttemptId: null,
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        });
        ordinal += 1;
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId,
          runId: run4Id,
          nodeId: run4RootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:defer-v2:after-live:prompt:${ordinal}`),
            type: "user_message",
            threadId,
            runId: run4Id,
            nodeId: run4RootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            createdBy: "user",
            creationSource: "web",
            messageId: run4PromptId,
            inputIntent: "turn_start",
            text: "Latest run after live subagent",
            attachments: [],
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        ordinal += 1;
        yield* store.apply({
          id: nextEventId(),
          type: "turn-item.updated",
          threadId,
          runId: run4Id,
          nodeId: run4RootNodeId,
          driver,
          providerInstanceId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`item:defer-v2:after-live:reply:${ordinal}`),
            type: "assistant_message",
            threadId,
            runId: run4Id,
            nodeId: run4RootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal,
            status: "completed",
            title: null,
            messageId: run4ReplyId,
            text: "Acknowledged.",
            streaming: false,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
        const withLiveSubagent = yield* store.getThreadSnapshotWindow(threadId, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const liveWindowItemIds = new Set(
          withLiveSubagent.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        assert.isTrue(liveWindowItemIds.has(String(run3.subagentItem1)));
        assert.isTrue(liveWindowItemIds.has(String(run3.subagentItem2)));
        assert.isFalse(liveWindowItemIds.has(String(run3.midItem1)));
        assert.include(
          withLiveSubagent.projection.subagents.map((subagent) => subagent.id),
          run3.subagentId1,
        );
        assert.include(
          withLiveSubagent.projection.subagents.map((subagent) => subagent.id),
          run3.subagentId2,
        );

        // Older history paging under mode="deferred-turns" folds older completed turns with dt=true.
        const run3FirstRow = withLiveSubagent.projection.visibleTurnItems.find(
          (row) => row.item.runId === run3.runId,
        );
        assert.isDefined(run3FirstRow);
        const olderPage = yield* store.getThreadHistoryPage(
          threadId,
          encodeThreadHistoryCursor({
            snapshotSequence: withLiveSubagent.snapshotSequence,
            sourceThreadId: threadId,
            sourceItemId: run3FirstRow!.sourceItemId,
            position: run3FirstRow!.position,
            ordinal: run3FirstRow!.item.ordinal,
          }),
          undefined,
          false,
          "deferred-turns",
        );
        const olderItemIds = new Set(olderPage.items.map((row) => String(row.sourceItemId)));
        assert.isFalse(olderItemIds.has(String(run1.midItem1)));
        assert.isFalse(olderItemIds.has(String(run1.subagentItem1)));
        assert.isTrue(olderItemIds.has(String(run1.workflowSubagentItem)));
        assert.isFalse(olderItemIds.has(String(run1.checkpointItemId)));
        assert.isTrue(olderItemIds.has(String(run1.preSteerItem)));
        assert.isTrue(olderItemIds.has(String(run1.finalItem)));
        const olderAnchor = olderPage.items.find((row) => row.item.deferredWork !== undefined);
        assert.isDefined(olderAnchor?.item.deferredWork);
        assert.isTrue(olderAnchor!.item.deferredWork!.deferredTurn);
        assert.isTrue(decodeThreadHistoryCursor(olderAnchor!.item.deferredWork!.cursor).dt);
      }),
  );

  it.effect("expands a fork's inherited turn fold after the source undoes that run", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-09-29T13:00:00.000Z");
      const sourceId = ThreadId.make("thread:fork-undo-dt:source");
      const forkId = ThreadId.make("thread:fork-undo-dt:fork");
      const runId = RunId.make("run:fork-undo-dt:1");
      const rootNodeId = NodeId.make("node:fork-undo-dt:1");
      const promptId = MessageId.make("msg:fork-undo-dt:prompt");
      let eventCount = 0;
      const nextEventId = () => EventId.make(`event:fork-undo-dt:${++eventCount}`);
      const threadPayload = (id: ThreadId, forked: boolean) => ({
        createdBy: "user" as const,
        creationSource: "web" as const,
        id,
        projectId: ProjectId.make("project:fork-undo-dt"),
        title: "Fork undo",
        providerInstanceId,
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: forked
          ? {
              parentThreadId: sourceId,
              relationshipToParent: "fork" as const,
              rootThreadId: sourceId,
            }
          : { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: forked ? { type: "run" as const, threadId: sourceId, runId } : null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });
      const run = {
        id: runId,
        threadId: sourceId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: promptId,
        rootNodeId,
        activeAttemptId: null,
        status: "completed" as const,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: null,
        contextHandoffId: null,
      };
      const base = {
        threadId: sourceId,
        runId,
        nodeId: rootNodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      };
      const envelope = { threadId: sourceId, runId, nodeId: rootNodeId, driver, occurredAt: now };
      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: sourceId,
        occurredAt: now,
        payload: threadPayload(sourceId, false),
      });
      yield* store.apply({ id: nextEventId(), type: "run.created", ...envelope, payload: run });
      let ordinal = 0;
      const emitItem = (payload: OrchestrationV2TurnItem) =>
        store.apply({ id: nextEventId(), type: "turn-item.updated", ...envelope, payload });
      const emitMessage = Effect.fnUntraced(function* (
        id: MessageId,
        role: "user" | "assistant",
        text: string,
      ) {
        const createdBy = role === "user" ? ("user" as const) : ("agent" as const);
        yield* store.apply({
          id: nextEventId(),
          type: "message.updated",
          ...envelope,
          payload: {
            id,
            threadId: sourceId,
            runId,
            nodeId: rootNodeId,
            role,
            text,
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy,
            creationSource: "web",
          },
        });
        ordinal += 1;
        const itemId = TurnItemId.make(`item:fork-undo-dt:${ordinal}`);
        yield* emitItem(
          role === "user"
            ? {
                ...base,
                id: itemId,
                type: "user_message",
                ordinal,
                title: null,
                createdBy,
                creationSource: "web",
                inputIntent: "turn_start",
                messageId: id,
                text,
                attachments: [],
              }
            : {
                ...base,
                id: itemId,
                type: "assistant_message",
                ordinal,
                title: null,
                messageId: id,
                text,
                streaming: false,
              },
        );
        return itemId;
      });
      const emitWork = (count: number) =>
        Effect.forEach(
          Array.from({ length: count }, (_, index) => index),
          (index) => {
            ordinal += 1;
            return emitItem({
              ...base,
              id: TurnItemId.make(`item:fork-undo-dt:work:${ordinal}`),
              type: "command_execution",
              ordinal,
              title: `Check ${index}`,
              input: `check-${index}`,
              output: `ok-${index}`,
              exitCode: 0,
            });
          },
          { discard: true },
        );
      yield* emitMessage(promptId, "user", "Inspect the module");
      yield* emitWork(80);
      const midItem = yield* emitMessage(
        MessageId.make("msg:fork-undo-dt:mid"),
        "assistant",
        "Inspecting files...",
      );
      yield* emitWork(80);
      const finalItem = yield* emitMessage(
        MessageId.make("msg:fork-undo-dt:final"),
        "assistant",
        "Finished the inspection and every check passed.",
      );
      yield* store.apply({
        id: nextEventId(),
        type: "thread.created",
        threadId: forkId,
        occurredAt: now,
        payload: threadPayload(forkId, true),
      });

      const window = yield* store.getThreadSnapshotWindow(forkId, {
        rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: "turn",
      });
      const anchor = window.projection.visibleTurnItems.find(
        (row) => row.item.deferredWork?.deferredTurn === true,
      );
      assert.isDefined(anchor);
      assert.equal(anchor!.visibility, "inherited");
      const deferredWork = anchor!.item.deferredWork!;
      assert.isTrue(decodeThreadHistoryCursor(deferredWork.cursor).dt);

      // Undo on the source rolls the run back there; the fork keeps every inherited row.
      yield* store.apply({
        id: nextEventId(),
        type: "run.updated",
        ...envelope,
        occurredAt: later,
        payload: { ...run, status: "rolled_back", completedAt: later },
      });
      const afterUndo = yield* store.getThreadSnapshotWindow(forkId, {
        rowLimit: THREAD_HISTORY_TURN_SNAPSHOT_ROW_LIMIT,
        userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
        deferWork: "work",
      });
      assert.isTrue(
        afterUndo.projection.visibleTurnItems.some(
          (row) => String(row.sourceItemId) === String(finalItem),
        ),
      );

      const restored = new Set<string>();
      let cursor: string | null = deferredWork.cursor;
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
          forkId,
          cursor,
          String(anchor!.sourceItemId),
          false,
          "work",
        );
        assert.isTrue(page.deferredTurn);
        for (const row of page.items) restored.add(String(row.sourceItemId));
        cursor = page.nextCursor;
      }
      assert.equal(restored.size, deferredWork.itemCount);
      assert.isTrue(restored.has(String(midItem)));
      assert.isFalse(restored.has(String(finalItem)));

      // Strict validation still rejects a cursor whose anchor is not the fold's anchor.
      const causeTags = (error: unknown): ReadonlyArray<unknown> =>
        error instanceof Error ? [Reflect.get(error, "_tag"), ...causeTags(error.cause)] : [];
      const tampered = yield* Effect.flip(
        store.getThreadHistoryPage(forkId, deferredWork.cursor, String(midItem), false, "work"),
      );
      assert.include(causeTags(tampered), "InvalidThreadHistoryCursorError");
    }),
  );

  it.effect(
    "preserves turn deferral invariants across >500-reply turns, anchored snapshots, backing attachments, detached reads, and backing message budgets",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const now = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
        let eventSeq = 0;
        const nextEventId = () => EventId.make(`event:defer-inv:${++eventSeq}`);

        const createThread = (threadId: ThreadId, title: string) =>
          store.apply({
            id: nextEventId(),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("project:defer-inv"),
              title,
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: threadId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          });

        const createCompletedRun = (
          threadId: ThreadId,
          runId: RunId,
          rootNodeId: NodeId,
          userMessageId: MessageId,
          runOrdinal: number,
        ) =>
          store.apply({
            id: nextEventId(),
            type: "run.created",
            threadId,
            runId,
            nodeId: rootNodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal: runOrdinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId,
              rootNodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          });

        const addUserPrompt = (
          threadId: ThreadId,
          runId: RunId,
          nodeId: NodeId,
          messageId: MessageId,
          ordinal: number,
          text: string,
        ) =>
          store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`item:${threadId}:u:${ordinal}`),
              type: "user_message",
              threadId,
              runId,
              nodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              createdBy: "user",
              creationSource: "web",
              messageId,
              inputIntent: "turn_start",
              text,
              attachments: [],
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });

        const addWork = (
          threadId: ThreadId,
          runId: RunId,
          nodeId: NodeId,
          ordinal: number,
          toolName?: string,
        ) =>
          store.apply({
            id: nextEventId(),
            type: "turn-item.updated",
            threadId,
            runId,
            nodeId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload:
              toolName !== undefined
                ? {
                    id: TurnItemId.make(`item:${threadId}:tool:${ordinal}`),
                    type: "dynamic_tool",
                    threadId,
                    runId,
                    nodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "completed",
                    title: toolName,
                    toolName,
                    input: null,
                    output: "ok",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  }
                : {
                    id: TurnItemId.make(`item:${threadId}:cmd:${ordinal}`),
                    type: "command_execution",
                    threadId,
                    runId,
                    nodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "completed",
                    title: `step ${ordinal}`,
                    input: `echo ${ordinal}`,
                    output: "ok",
                    exitCode: 0,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
          });

        const addAssistant = (
          threadId: ThreadId,
          runId: RunId,
          nodeId: NodeId,
          ordinal: number,
          text: string,
          options?: {
            readonly backingAttachments?: ReadonlyArray<{
              readonly type: "image";
              readonly id: string;
              readonly name: string;
              readonly mimeType: string;
              readonly sizeBytes: number;
            }>;
            readonly delivery?: "async";
          },
        ) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`msg:${threadId}:a:${ordinal}`);
            const itemId = TurnItemId.make(`item:${threadId}:a:${ordinal}`);
            yield* store.apply({
              id: nextEventId(),
              type: "message.updated",
              threadId,
              runId,
              nodeId,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId,
                role: "assistant",
                text,
                attachments: options?.backingAttachments ?? [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
                createdBy: "agent",
                creationSource: "web",
              },
            });
            yield* store.apply({
              id: nextEventId(),
              type: "turn-item.updated",
              threadId,
              runId,
              nodeId,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: itemId,
                type: "assistant_message",
                threadId,
                runId,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal,
                status: "completed",
                title: null,
                messageId,
                text,
                ...(options?.delivery === undefined ? {} : { delivery: options.delivery }),
                streaming: false,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return { itemId, messageId };
          });

        // 1. >500 foldable intermediate replies after a work anchor still fold on cold open,
        // and backing-message attachments + delivery="async" replies stay visible inline.
        const longRepliesThread = ThreadId.make("thread:defer-inv:long-replies");
        yield* createThread(longRepliesThread, "Long replies turn");
        const runLong = RunId.make("run:defer-inv:long");
        const nodeLong = NodeId.make("node:defer-inv:long");
        const promptLong = MessageId.make("msg:defer-inv:long:u");
        yield* createCompletedRun(longRepliesThread, runLong, nodeLong, promptLong, 1);
        let ord = 1;
        yield* addUserPrompt(
          longRepliesThread,
          runLong,
          nodeLong,
          promptLong,
          ord++,
          "Do 520 steps",
        );
        const anchorOrd = ord;
        for (let i = 0; i < 10; i += 1) {
          yield* addWork(longRepliesThread, runLong, nodeLong, ord++);
        }
        const attachedReply = yield* addAssistant(
          longRepliesThread,
          runLong,
          nodeLong,
          ord++,
          "Attached generated image.",
          {
            backingAttachments: [
              {
                type: "image",
                id: "att-backing-1",
                name: "chart.png",
                mimeType: "image/png",
                sizeBytes: 128,
              },
            ],
          },
        );
        const asyncReply = yield* addAssistant(
          longRepliesThread,
          runLong,
          nodeLong,
          ord++,
          "Mid-turn async ping.",
          { delivery: "async" },
        );
        let firstFoldedReplyId: TurnItemId | null = null;
        for (let i = 0; i < 520; i += 1) {
          const reply = yield* addAssistant(
            longRepliesThread,
            runLong,
            nodeLong,
            ord++,
            `Intermediate reply ${i}`,
          );
          if (firstFoldedReplyId === null) firstFoldedReplyId = reply.itemId;
        }
        const finalLongReply = yield* addAssistant(
          longRepliesThread,
          runLong,
          nodeLong,
          ord++,
          "Completed all 520 steps cleanly.",
        );
        const longSnap = yield* store.getThreadSnapshotWindow(longRepliesThread, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const longVisibleIds = new Set(
          longSnap.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        assert.isTrue(longVisibleIds.has(`item:${longRepliesThread}:u:1`));
        assert.isTrue(longVisibleIds.has(`item:${longRepliesThread}:cmd:${anchorOrd}`));
        assert.isTrue(longVisibleIds.has(String(attachedReply.itemId)));
        assert.isTrue(longVisibleIds.has(String(asyncReply.itemId)));
        assert.isTrue(longVisibleIds.has(String(finalLongReply.itemId)));
        assert.isFalse(longVisibleIds.has(String(firstFoldedReplyId!)));
        const longAnchor = longSnap.projection.visibleTurnItems.find(
          (row) => row.item.deferredWork !== undefined,
        );
        assert.isDefined(longAnchor?.item.deferredWork);
        assert.isTrue(longAnchor!.item.deferredWork!.deferredTurn);

        // 2. Anchored snapshot classifies against full-run metadata while keeping its row cutoff:
        // a substantive answer before a trailing housekeeping tool + thin sign-off is retained
        // by both full-run fold expansion and an anchored snapshot cut off before the sign-off.
        const anchorThread = ThreadId.make("thread:defer-inv:anchored");
        yield* createThread(anchorThread, "Anchored parity");
        const runAnchor = RunId.make("run:defer-inv:anchor");
        const nodeAnchor = NodeId.make("node:defer-inv:anchor");
        const promptAnchor = MessageId.make("msg:defer-inv:anchor:u");
        yield* createCompletedRun(anchorThread, runAnchor, nodeAnchor, promptAnchor, 1);
        ord = 1;
        yield* addUserPrompt(anchorThread, runAnchor, nodeAnchor, promptAnchor, ord++, "Review PR");
        for (let i = 0; i < 160; i += 1) {
          yield* addWork(anchorThread, runAnchor, nodeAnchor, ord++);
        }
        const substantiveAnswer = yield* addAssistant(
          anchorThread,
          runAnchor,
          nodeAnchor,
          ord++,
          "Closed #25391, #24213, and #16016 as fixed, verified all contract schemas and client caches, updated the retry loop, and pushed the rebased branch cleanly after running every targeted test suite.",
        );
        const watchOrd = ord;
        yield* addWork(
          anchorThread,
          runAnchor,
          nodeAnchor,
          ord++,
          "mcp__t3-code__watch_pull_request",
        );
        const thinSignoff = yield* addAssistant(
          anchorThread,
          runAnchor,
          nodeAnchor,
          ord++,
          "Watching PR now.",
        );
        const anchoredSnap = yield* store.getThreadSnapshotWindow(anchorThread, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
          anchorItemId: TurnItemId.make(`item:${anchorThread}:tool:${watchOrd}`),
        });
        const anchoredIds = new Set(
          anchoredSnap.projection.visibleTurnItems.map((row) => String(row.sourceItemId)),
        );
        assert.isTrue(anchoredIds.has(String(substantiveAnswer.itemId)));
        assert.isFalse(anchoredIds.has(String(thinSignoff.itemId)));

        // 3. view=work expansion with dt=true includes backing messages[] bytes in the byte budget
        // and carries dt=true on nextCursor when combined cost spills a row onto the next page.
        const budgetThread = ThreadId.make("thread:defer-inv:msg-budget");
        yield* createThread(budgetThread, "Backing message byte budget");
        const runBudget = RunId.make("run:defer-inv:budget");
        const nodeBudget = NodeId.make("node:defer-inv:budget");
        const promptBudget = MessageId.make("msg:defer-inv:budget:u");
        yield* createCompletedRun(budgetThread, runBudget, nodeBudget, promptBudget, 1);
        ord = 1;
        yield* addUserPrompt(
          budgetThread,
          runBudget,
          nodeBudget,
          promptBudget,
          ord++,
          "Big replies",
        );
        for (let i = 0; i < 155; i += 1) {
          yield* addWork(budgetThread, runBudget, nodeBudget, ord++);
        }
        // Each assistant reply is ~200 KiB: turn item (~200 KiB) + backing message (~200 KiB) = ~400 KiB.
        // Four replies fit under 1 MiB if backing messages were ignored (~800 KiB),
        // but exceed 1 MiB (~1.6 MiB combined) once backing messages are budgeted.
        const largeBody = "x".repeat(200_000);
        const bigReplies: Array<{ readonly itemId: TurnItemId; readonly messageId: MessageId }> =
          [];
        for (let i = 0; i < 4; i += 1) {
          bigReplies.push(
            yield* addAssistant(budgetThread, runBudget, nodeBudget, ord++, `${i}:${largeBody}`),
          );
        }
        // Two commands keep all four large replies in the fold before the short sign-off.
        yield* addWork(budgetThread, runBudget, nodeBudget, ord++);
        yield* addWork(budgetThread, runBudget, nodeBudget, ord++);
        yield* addAssistant(budgetThread, runBudget, nodeBudget, ord++, "Budget run finished.");
        const budgetSnap = yield* store.getThreadSnapshotWindow(budgetThread, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const budgetAnchor = budgetSnap.projection.visibleTurnItems.find(
          (row) => row.item.deferredWork !== undefined,
        );
        assert.isDefined(budgetAnchor?.item.deferredWork);
        const pagePayloadBytes = (page: OrchestrationV2ThreadHistoryPage) =>
          Buffer.byteLength(
            JSON.stringify({
              items: page.items,
              messages: page.messages ?? [],
              subagents: page.subagents ?? [],
            }),
            "utf8",
          );
        const firstWorkPage = yield* store.getThreadHistoryPage(
          budgetThread,
          budgetAnchor!.item.deferredWork!.cursor,
          String(budgetAnchor!.sourceItemId),
          false,
          "work",
        );
        assert.isNotNull(firstWorkPage.nextCursor);
        assert.isTrue(decodeThreadHistoryCursor(firstWorkPage.nextCursor!).dt);
        assert.isAtMost(
          pagePayloadBytes(firstWorkPage),
          THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        // Must have split the 4x ~800 KiB combined replies before exceeding the 2 MiB page budget.
        const firstPageBigCount = (firstWorkPage.messages ?? []).filter((message) =>
          bigReplies.some((reply) => reply.messageId === message.id),
        ).length;
        assert.isAbove(firstPageBigCount, 0);
        assert.isBelow(firstPageBigCount, bigReplies.length);

        // Following the dt=true continuation cursor restores all deferred big replies without loss or repeats.
        const restoredBudgetItemIds = new Set<string>();
        const restoredBigMessageIds = new Set<string>();
        for (const row of firstWorkPage.items) {
          assert.isFalse(restoredBudgetItemIds.has(String(row.sourceItemId)));
          restoredBudgetItemIds.add(String(row.sourceItemId));
        }
        for (const message of firstWorkPage.messages ?? []) {
          assert.isFalse(restoredBigMessageIds.has(String(message.id)));
          restoredBigMessageIds.add(String(message.id));
        }
        let budgetCursor: string | null = firstWorkPage.nextCursor;
        const seenBudgetCursors = new Set<string>([budgetAnchor!.item.deferredWork!.cursor]);
        while (budgetCursor !== null) {
          assert.isFalse(seenBudgetCursors.has(budgetCursor));
          seenBudgetCursors.add(budgetCursor);
          const nextPage: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
            budgetThread,
            budgetCursor,
            String(budgetAnchor!.sourceItemId),
            false,
            "work",
          );
          assert.isAtMost(pagePayloadBytes(nextPage), THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes);
          for (const row of nextPage.items) {
            assert.isFalse(restoredBudgetItemIds.has(String(row.sourceItemId)));
            restoredBudgetItemIds.add(String(row.sourceItemId));
          }
          for (const message of nextPage.messages ?? []) {
            assert.isFalse(restoredBigMessageIds.has(String(message.id)));
            restoredBigMessageIds.add(String(message.id));
          }
          if (nextPage.nextCursor !== null) {
            assert.isTrue(decodeThreadHistoryCursor(nextPage.nextCursor).dt);
          }
          budgetCursor = nextPage.nextCursor;
        }
        for (const reply of bigReplies) {
          assert.isTrue(restoredBigMessageIds.has(reply.messageId));
        }

        // 5. view=work expansion with dt=true counts backing subagents[] bytes before decoding,
        // charges each distinct subagent once per page, and preserves dt=true across continuations.
        const subagentBudgetThread = ThreadId.make("thread:defer-inv:subagent-budget");
        yield* createThread(subagentBudgetThread, "Backing subagent byte budget");
        const runSub1 = RunId.make("run:defer-inv:sub:1");
        const nodeSub1 = NodeId.make("node:defer-inv:sub:1");
        const promptSub1 = MessageId.make("msg:defer-inv:sub:1:u");
        yield* createCompletedRun(subagentBudgetThread, runSub1, nodeSub1, promptSub1, 1);
        ord = 1;
        yield* addUserPrompt(
          subagentBudgetThread,
          runSub1,
          nodeSub1,
          promptSub1,
          ord++,
          "Run heavy subagents",
        );
        for (let i = 0; i < 155; i += 1) {
          yield* addWork(subagentBudgetThread, runSub1, nodeSub1, ord++);
        }
        const largeSubagentPrompt = "s".repeat(260_000);
        const bigSubagentIds: NodeId[] = [];
        const bigSubagentItemIds: TurnItemId[] = [];
        for (let i = 0; i < 4; i += 1) {
          const subId = NodeId.make(`subagent:defer-inv:budget:${i}`);
          bigSubagentIds.push(subId);
          yield* store.apply({
            id: nextEventId(),
            type: "subagent.updated",
            threadId: subagentBudgetThread,
            runId: runSub1,
            nodeId: subId,
            driver,
            providerInstanceId,
            occurredAt: now,
            payload: {
              id: subId,
              threadId: subagentBudgetThread,
              runId: runSub1,
              parentNodeId: nodeSub1,
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId,
              providerThreadId: null,
              childThreadId: null,
              nativeTaskRef: null,
              prompt: `${i}:${largeSubagentPrompt}`,
              title: `Heavy subagent ${i}`,
              model: modelSelection.model,
              status: "completed",
              result: "Done",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
          // Emit two turn items referencing subagent 3 (newest) to verify distinct-record charging.
          const repeatCount = i === 3 ? 2 : 1;
          for (let r = 0; r < repeatCount; r += 1) {
            const subItemId = TurnItemId.make(`item:${subagentBudgetThread}:sub:${i}:${r}:${ord}`);
            bigSubagentItemIds.push(subItemId);
            yield* store.apply({
              id: nextEventId(),
              type: "turn-item.updated",
              threadId: subagentBudgetThread,
              runId: runSub1,
              nodeId: nodeSub1,
              driver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: subItemId,
                type: "subagent",
                threadId: subagentBudgetThread,
                runId: runSub1,
                nodeId: nodeSub1,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: ord++,
                status: "completed",
                title: `Heavy subagent ${i}`,
                subagentId: subId,
                origin: "app_owned",
                driver,
                providerInstanceId,
                childThreadId: null,
                prompt: `${i}:${largeSubagentPrompt}`,
                result: "Done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
          }
        }
        yield* addWork(subagentBudgetThread, runSub1, nodeSub1, ord++);
        yield* addAssistant(subagentBudgetThread, runSub1, nodeSub1, ord++, "Subagents finished.");
        // Start a second run so runSub1's settled subagents defer.
        const runSub2 = RunId.make("run:defer-inv:sub:2");
        const nodeSub2 = NodeId.make("node:defer-inv:sub:2");
        const promptSub2 = MessageId.make("msg:defer-inv:sub:2:u");
        yield* createCompletedRun(subagentBudgetThread, runSub2, nodeSub2, promptSub2, 2);
        yield* addUserPrompt(subagentBudgetThread, runSub2, nodeSub2, promptSub2, ord++, "Next");
        yield* addAssistant(subagentBudgetThread, runSub2, nodeSub2, ord++, "Ok.");

        const subBudgetSnap = yield* store.getThreadSnapshotWindow(subagentBudgetThread, {
          rowLimit: THREAD_HISTORY_SNAPSHOT_ROW_LIMIT,
          userTurnLimit: THREAD_HISTORY_PAGE_POLICY.maxUserTurns,
          deferWork: "turn",
        });
        const subBudgetAnchor = subBudgetSnap.projection.visibleTurnItems.find(
          (row) => row.item.runId === runSub1 && row.item.deferredWork !== undefined,
        );
        assert.isDefined(subBudgetAnchor?.item.deferredWork);
        assert.isTrue(subBudgetAnchor!.item.deferredWork!.deferredTurn);

        const firstSubPage = yield* store.getThreadHistoryPage(
          subagentBudgetThread,
          subBudgetAnchor!.item.deferredWork!.cursor,
          String(subBudgetAnchor!.sourceItemId),
          false,
          "work",
        );
        // 4 distinct ~650 KiB backing subagents (~2.6 MiB) must split across pages under 2 MiB,
        // while subagent 3 (referenced twice) is only charged once so 3 distinct (~1.95 MiB) fit on page 1.
        assert.isNotNull(firstSubPage.nextCursor);
        assert.isTrue(decodeThreadHistoryCursor(firstSubPage.nextCursor!).dt);
        assert.isAtMost(pagePayloadBytes(firstSubPage), THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes);
        assert.equal((firstSubPage.subagents ?? []).length, 3);

        const restoredSubItemIds = new Set<string>();
        const restoredBigSubagentIds = new Set<string>();
        for (const row of firstSubPage.items) {
          assert.isFalse(restoredSubItemIds.has(String(row.sourceItemId)));
          restoredSubItemIds.add(String(row.sourceItemId));
        }
        for (const subagent of firstSubPage.subagents ?? []) {
          restoredBigSubagentIds.add(subagent.id);
        }
        let subCursor: string | null = firstSubPage.nextCursor;
        const seenSubCursors = new Set<string>([subBudgetAnchor!.item.deferredWork!.cursor]);
        while (subCursor !== null) {
          assert.isFalse(seenSubCursors.has(subCursor));
          seenSubCursors.add(subCursor);
          const nextSubPage: OrchestrationV2ThreadHistoryPage = yield* store.getThreadHistoryPage(
            subagentBudgetThread,
            subCursor,
            String(subBudgetAnchor!.sourceItemId),
            false,
            "work",
          );
          assert.isAtMost(
            pagePayloadBytes(nextSubPage),
            THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
          );
          for (const row of nextSubPage.items) {
            assert.isFalse(restoredSubItemIds.has(String(row.sourceItemId)));
            restoredSubItemIds.add(String(row.sourceItemId));
          }
          for (const subagent of nextSubPage.subagents ?? []) {
            restoredBigSubagentIds.add(subagent.id);
          }
          if (nextSubPage.nextCursor !== null) {
            assert.isTrue(decodeThreadHistoryCursor(nextSubPage.nextCursor).dt);
          }
          subCursor = nextSubPage.nextCursor;
        }
        assert.equal(restoredSubItemIds.size, subBudgetAnchor!.item.deferredWork!.itemCount);
        for (const itemId of bigSubagentItemIds) {
          assert.isTrue(restoredSubItemIds.has(String(itemId)));
        }
        for (const subId of bigSubagentIds) {
          assert.isTrue(restoredBigSubagentIds.has(subId));
        }

        // 6. Non-detached jump (which uses readSnapshotTimelineIndex) never extracts assistant text
        // in the full history index and loads bounded turn-fold classification only for selected runs.
        const indexThread = ThreadId.make("thread:defer-inv:index-bounded");
        yield* createThread(indexThread, "Bounded timeline index");
        ord = 1;
        // Older foldable run outside the jump target window, carrying large assistant bodies.
        const runOld = RunId.make("run:defer-inv:idx:old");
        const nodeOld = NodeId.make("node:defer-inv:idx:old");
        const promptOld = MessageId.make("msg:defer-inv:idx:old:u");
        yield* createCompletedRun(indexThread, runOld, nodeOld, promptOld, 1);
        yield* addUserPrompt(indexThread, runOld, nodeOld, promptOld, ord++, "Old run");
        for (let i = 0; i < 10; i += 1) {
          yield* addWork(indexThread, runOld, nodeOld, ord++);
        }
        yield* addAssistant(
          indexThread,
          runOld,
          nodeOld,
          ord++,
          `Old huge: ${"z".repeat(120_000)}`,
        );
        yield* addAssistant(indexThread, runOld, nodeOld, ord++, "Old done.");

        // Selected foldable run in the jump target window, with a substantive answer before a thin sign-off.
        const runSel = RunId.make("run:defer-inv:idx:sel");
        const nodeSel = NodeId.make("node:defer-inv:idx:sel");
        const promptSel = MessageId.make("msg:defer-inv:idx:sel:u");
        yield* createCompletedRun(indexThread, runSel, nodeSel, promptSel, 2);
        yield* addUserPrompt(indexThread, runSel, nodeSel, promptSel, ord++, "Selected run");
        const selAnchorOrd = ord;
        for (let i = 0; i < THREAD_HISTORY_INLINE_WORK_ITEM_LIMIT; i += 1) {
          yield* addWork(indexThread, runSel, nodeSel, ord++);
        }
        const selIntermediate = yield* addAssistant(
          indexThread,
          runSel,
          nodeSel,
          ord++,
          "Checking diff...",
        );
        const selSubstantive = yield* addAssistant(
          indexThread,
          runSel,
          nodeSel,
          ord++,
          `Completed the full review across every contract, store query, and client merge path, verified all wire bounds, and confirmed no duplicate rows remain across pages. ${"Detailed verification notes. ".repeat(5)}`,
        );
        // Three housekeeping tools require a second pass before the short sign-off.
        const housekeepingIds = [];
        for (const name of ["link_issue", "link_pull_request", "watch_pull_request"]) {
          housekeepingIds.push(`item:${indexThread}:tool:${ord}`);
          yield* addWork(indexThread, runSel, nodeSel, ord++, `mcp__t3-code__${name}`);
        }
        const selSignoff = yield* addAssistant(indexThread, runSel, nodeSel, ord++, "Watching PR.");

        // Reply-only filler runs so olderHistoryPagePolicy's 20-turn window reaches runReplyOnly
        // without touching runSel, and jumping to promptSel reaches runSel without touching runOld.
        for (let filler = 0; filler < 19; filler += 1) {
          const runFiller = RunId.make(`run:defer-inv:idx:filler:${filler}`);
          const nodeFiller = NodeId.make(`node:defer-inv:idx:filler:${filler}`);
          const promptFiller = MessageId.make(`msg:defer-inv:idx:filler:${filler}:u`);
          yield* createCompletedRun(indexThread, runFiller, nodeFiller, promptFiller, 3 + filler);
          yield* addUserPrompt(
            indexThread,
            runFiller,
            nodeFiller,
            promptFiller,
            ord++,
            `Filler ${filler}`,
          );
          yield* addAssistant(indexThread, runFiller, nodeFiller, ord++, `Filler reply ${filler}.`);
        }

        // Reply-only run after the filler turns, plus a latest cursor run.
        const runReplyOnly = RunId.make("run:defer-inv:idx:reply-only");
        const nodeReplyOnly = NodeId.make("node:defer-inv:idx:reply-only");
        const promptReplyOnly = MessageId.make("msg:defer-inv:idx:reply-only:u");
        yield* createCompletedRun(indexThread, runReplyOnly, nodeReplyOnly, promptReplyOnly, 22);
        const replyOnlyPromptOrd = ord;
        const replyOnlyTarget = yield* addUserPrompt(
          indexThread,
          runReplyOnly,
          nodeReplyOnly,
          promptReplyOnly,
          ord++,
          "Quick question",
        );
        void replyOnlyTarget;
        const replyOnlyAns = yield* addAssistant(
          indexThread,
          runReplyOnly,
          nodeReplyOnly,
          ord++,
          "Quick answer.",
        );

        const runTail = RunId.make("run:defer-inv:idx:tail");
        const nodeTail = NodeId.make("node:defer-inv:idx:tail");
        const promptTail = MessageId.make("msg:defer-inv:idx:tail:u");
        yield* createCompletedRun(indexThread, runTail, nodeTail, promptTail, 23);
        const tailPromptOrd = ord;
        yield* addUserPrompt(indexThread, runTail, nodeTail, promptTail, ord++, "Tail");
        yield* addAssistant(indexThread, runTail, nodeTail, ord++, "Tail reply.");

        const tailCursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: indexThread,
          sourceItemId: TurnItemId.make(`item:${indexThread}:u:${tailPromptOrd}`),
          position: tailPromptOrd - 1,
          ordinal: tailPromptOrd,
        });

        const older = yield* store.getThreadHistoryPage(
          indexThread,
          encodeThreadHistoryCursor({
            snapshotSequence: 0,
            sourceThreadId: indexThread,
            sourceItemId: TurnItemId.make(`item:${indexThread}:u:${replyOnlyPromptOrd}`),
            position: replyOnlyPromptOrd - 1,
            ordinal: replyOnlyPromptOrd,
          }),
          undefined,
          false,
          "deferred-turns",
        );
        const olderIds = new Set(older.items.map((row) => row.sourceItemId));
        assert.isTrue(olderIds.has(selSubstantive.itemId));
        assert.isTrue(olderIds.has(selSignoff.itemId));
        assert.isFalse(olderIds.has(selIntermediate.itemId));

        // Non-detached jump to replyOnlyAns uses readSnapshotTimelineIndex; no foldable run is in
        // the jumped page, so zero turn-fold metadata queries run and the index scan never reads $.text.
        const noFoldJumpTrace = traceSqlStatements();
        const noFoldJump = yield* store
          .getThreadHistoryPage(
            indexThread,
            tailCursor,
            String(replyOnlyAns.messageId),
            false,
            "deferred-turns",
          )
          .pipe(Effect.withTracer(noFoldJumpTrace.tracer));
        assert.isTrue(noFoldJump.items.some((row) => row.sourceItemId === replyOnlyAns.itemId));
        assert.isEmpty(
          noFoldJumpTrace.statements.filter((stmt) => /json_extract\([^)]*'\$\.text'/.test(stmt)),
        );

        // Non-detached jump reaching runSel hits the cached lightweight index and loads bounded
        // turn-fold metadata only for runSel, preserving whole-run parity (retains substantive
        // answer and sign-off even though retainEntryId is the prompt, defers intermediate reply).
        const foldJumpTrace = traceSqlStatements();
        const foldJumpCompiled: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const foldJump = yield* store
          .getThreadHistoryPage(indexThread, tailCursor, String(promptSel), false, "deferred-turns")
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              foldJumpCompiled.push(statement.compile());
              return Effect.succeed(statement);
            }),
            Effect.withTracer(foldJumpTrace.tracer),
          );
        const foldJumpIds = new Set(foldJump.items.map((row) => String(row.sourceItemId)));
        assert.isTrue(foldJumpIds.has(String(selSubstantive.itemId)));
        assert.isTrue(foldJumpIds.has(String(selSignoff.itemId)));
        assert.isFalse(foldJumpIds.has(String(selIntermediate.itemId)));
        assert.isFalse(foldJump.items.some((row) => row.item.runId === runOld));
        const selAnchor = foldJump.items.find(
          (row) => row.sourceItemId === `item:${indexThread}:cmd:${selAnchorOrd}`,
        );
        assert.isDefined(selAnchor?.item.deferredWork);
        assert.isTrue(selAnchor!.item.deferredWork!.deferredTurn);
        // Keep the index cached and read only the tools needed to classify the sign-off.
        assert.isEmpty(
          foldJumpTrace.statements.filter((stmt) =>
            stmt.includes("FROM orchestration_v2_projection_turn_items AS item"),
          ),
        );
        const turnMetaQueries = foldJumpCompiled.filter(([query]) =>
          query.includes("orchestration_v2_projection_turn_items_fold_run_idx"),
        );
        assert.equal(turnMetaQueries.length, 1);
        const [turnMetaSql, turnMetaParams] = turnMetaQueries[0]!;
        assert.notInclude(turnMetaSql, "$.input");
        assert.notInclude(turnMetaSql, "$.toolName");
        const detailQueries = foldJumpCompiled.filter(([query]) => query.includes("$.toolName"));
        const requestedIds = detailQueries.flatMap(
          ([, params]) => JSON.parse(String(params[0])) as string[],
        );
        assert.sameMembers(requestedIds, housekeepingIds);
        const wantedRunsClause = "FROM json_each(?) AS wanted";
        const wantedRunsIndex = turnMetaSql.indexOf(wantedRunsClause);
        assert.isAtLeast(wantedRunsIndex, 0);
        const wantedRunsParamIndex = turnMetaSql.slice(0, wantedRunsIndex).split("?").length - 1;
        const wantedRunsParam = turnMetaParams[wantedRunsParamIndex];
        if (typeof wantedRunsParam !== "string") {
          assert.fail(`Expected JSON string for wanted runs param, got ${typeof wantedRunsParam}`);
        }
        assert.deepEqual(JSON.parse(wantedRunsParam), [
          { threadId: String(indexThread), id: String(runSel) },
        ]);

        // Expanding selAnchor agrees with the jumped page: restores selIntermediate without duplicating retained replies.
        const selExpanded = yield* store.getThreadHistoryPage(
          indexThread,
          selAnchor!.item.deferredWork!.cursor,
          String(selAnchor!.sourceItemId),
          false,
          "work",
        );
        const selExpandedIds = new Set(selExpanded.items.map((row) => String(row.sourceItemId)));
        assert.isTrue(selExpandedIds.has(String(selIntermediate.itemId)));
        assert.isFalse(selExpandedIds.has(String(selSubstantive.itemId)));
        assert.isFalse(selExpandedIds.has(String(selSignoff.itemId)));
      }),
  );

  it.effect(
    "getCheckpointRefresh matches repository checkpoints for one run without scanning checkpoint history",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:checkpoint-refresh");
        const run1 = RunId.make("run:checkpoint-refresh:1");
        const run2 = RunId.make("run:checkpoint-refresh:2");
        const rootScope = CheckpointScopeId.make("scope:checkpoint-refresh:root");
        const busyRepoScope = CheckpointScopeId.make("scope:checkpoint-refresh:busy");
        const idleRepoScope = CheckpointScopeId.make("scope:checkpoint-refresh:idle");
        const nodeId = NodeId.make("node:checkpoint-refresh:root");
        const at = DateTime.makeUnsafe("2026-09-29T10:00:00.000Z");

        const missingError = yield* store
          .getCheckpointRefresh(ThreadId.make("thread:checkpoint-refresh:missing"), run2)
          .pipe(Effect.flip);
        assert.equal(missingError._tag, "ProjectionStoreThreadNotFoundError");

        yield* store.apply({
          id: EventId.make("event:checkpoint-refresh:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:checkpoint-refresh"),
            title: "Checkpoint refresh",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        for (const [ordinal, runId] of [
          [1, run1],
          [2, run2],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:checkpoint-refresh:run:${ordinal}`),
            type: "run.created",
            threadId,
            runId,
            driver,
            providerInstanceId,
            occurredAt: at,
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make(`message:checkpoint-refresh:${ordinal}`),
              rootNodeId: nodeId,
              activeAttemptId: null,
              status: "completed",
              requestedAt: at,
              startedAt: at,
              completedAt: at,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        }
        for (const [index, scope] of [
          {
            id: rootScope,
            kind: "root_run" as const,
            cwd: "/workspace/root",
            repositoryPath: undefined,
          },
          {
            id: busyRepoScope,
            kind: "manual" as const,
            cwd: "/workspace/api",
            repositoryPath: "/workspace/api",
          },
          {
            id: idleRepoScope,
            kind: "manual" as const,
            cwd: "/workspace/docs",
            repositoryPath: "/workspace/docs",
          },
        ].entries()) {
          yield* store.apply({
            id: EventId.make(`event:checkpoint-refresh:scope:${index}`),
            type: "checkpoint-scope.created",
            threadId,
            runId: run1,
            occurredAt: at,
            payload: {
              id: scope.id,
              threadId,
              runId: run1,
              nodeId,
              parentScopeId: null,
              providerThreadId: null,
              kind: scope.kind,
              ordinalWithinParent: index,
              advancesAppRunCount: index === 0,
              cwd: scope.cwd,
              ...(scope.repositoryPath === undefined
                ? {}
                : { repositoryPath: scope.repositoryPath }),
              createdAt: at,
            },
          });
        }
        yield* store.apply({
          id: EventId.make("event:checkpoint-refresh:cp:busy"),
          type: "checkpoint.captured",
          threadId,
          runId: run2,
          occurredAt: at,
          payload: {
            id: CheckpointId.make("checkpoint:checkpoint-refresh:busy"),
            threadId,
            scopeId: busyRepoScope,
            runId: run2,
            nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: 2,
            appRunOrdinal: 2,
            status: "ready",
            ref: CheckpointRef.make("refs/t3/test/busy"),
            files: [],
            capturedAt: at,
          },
        });
        yield* store.apply({
          id: EventId.make("event:checkpoint-refresh:cp:idle"),
          type: "checkpoint.captured",
          threadId,
          runId: run1,
          occurredAt: at,
          payload: {
            id: CheckpointId.make("checkpoint:checkpoint-refresh:idle"),
            threadId,
            scopeId: idleRepoScope,
            runId: run1,
            nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            status: "ready",
            ref: CheckpointRef.make("refs/t3/test/idle"),
            files: [],
            capturedAt: at,
          },
        });

        const refreshStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const refresh = yield* store.getCheckpointRefresh(threadId, run2).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            refreshStatements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        assert.deepEqual(refresh.scopes, [
          { id: rootScope, cwd: "/workspace/root", hasCheckpointForRun: false },
          { id: busyRepoScope, cwd: "/workspace/api", hasCheckpointForRun: true },
          { id: idleRepoScope, cwd: "/workspace/docs", hasCheckpointForRun: false },
        ]);
        const unknownRunRefresh = yield* store.getCheckpointRefresh(
          threadId,
          RunId.make("run:checkpoint-refresh:missing"),
        );
        assert.deepEqual(unknownRunRefresh.scopes, [
          { id: rootScope, cwd: "/workspace/root", hasCheckpointForRun: false },
          { id: busyRepoScope, cwd: "/workspace/api", hasCheckpointForRun: false },
          { id: idleRepoScope, cwd: "/workspace/docs", hasCheckpointForRun: false },
        ]);
        const [query, params] = refreshStatements.find(([statement]) =>
          statement.includes("orchestration_v2_projection_checkpoint_scopes"),
        )!;
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${query}`,
          params,
        )).map((row) => row.detail);
        assert.isFalse(
          plan.some((detail) =>
            /orchestration_v2_projection_checkpoints USING INDEX .*thread/.test(detail),
          ),
          `Expected scope/ordinal index lookup, got: ${plan.join(" | ")}`,
        );
        assert.isTrue(
          plan.some((detail) =>
            /USING INDEX orchestration_v2_projection_checkpoints_scope_ordinal_idx \(scope_id=\? AND ordinal_within_scope=\?\)/.test(
              detail,
            ),
          ),
          `Expected scope/ordinal unique index seek, got: ${plan.join(" | ")}`,
        );
      }),
  );

  it.effect(
    "getInheritedBackgroundTurnItems matches active items from earlier settled runs on the same provider thread",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:inherited-bg");
        const pt1 = ProviderThreadId.make("provider-thread:inherited-bg:1");
        const pt2 = ProviderThreadId.make("provider-thread:inherited-bg:2");
        const interruptedRun = RunId.make("run:inherited-bg:1");
        const completedRun = RunId.make("run:inherited-bg:2");
        const currentRun = RunId.make("run:inherited-bg:3");
        const at = DateTime.makeUnsafe("2026-09-29T11:00:00.000Z");

        const missingError = yield* store
          .getInheritedBackgroundTurnItems({
            threadId: ThreadId.make("thread:inherited-bg:missing"),
            currentProviderThreadId: pt1,
            currentRunOrdinal: 3,
          })
          .pipe(Effect.flip);
        assert.equal(missingError._tag, "ProjectionStoreThreadNotFoundError");

        yield* store.apply({
          id: EventId.make("event:inherited-bg:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:inherited-bg"),
            title: "Inherited background",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: pt1,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        for (const run of [
          { id: interruptedRun, ordinal: 1, status: "interrupted" as const },
          { id: completedRun, ordinal: 2, status: "completed" as const },
          { id: currentRun, ordinal: 3, status: "running" as const },
        ]) {
          yield* store.apply({
            id: EventId.make(`event:inherited-bg:run:${run.ordinal}`),
            type: "run.created",
            threadId,
            runId: run.id,
            driver,
            providerInstanceId,
            occurredAt: at,
            payload: {
              id: run.id,
              threadId,
              ordinal: run.ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: pt1,
              userMessageId: MessageId.make(`message:inherited-bg:${run.ordinal}`),
              rootNodeId: null,
              activeAttemptId: null,
              status: run.status,
              requestedAt: at,
              startedAt: at,
              completedAt: run.status === "running" ? null : at,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        }
        const matchId = TurnItemId.make("item:inherited-bg:match");
        for (const [index, item] of [
          {
            id: matchId,
            runId: interruptedRun,
            providerThreadId: pt1,
            status: "running" as const,
            ordinal: 1,
          },
          {
            id: TurnItemId.make("item:inherited-bg:settled"),
            runId: interruptedRun,
            providerThreadId: pt1,
            status: "completed" as const,
            ordinal: 2,
          },
          {
            id: TurnItemId.make("item:inherited-bg:other-pt"),
            runId: interruptedRun,
            providerThreadId: pt2,
            status: "running" as const,
            ordinal: 3,
          },
          {
            id: TurnItemId.make("item:inherited-bg:completed-run"),
            runId: completedRun,
            providerThreadId: pt1,
            status: "running" as const,
            ordinal: 4,
          },
          {
            id: TurnItemId.make("item:inherited-bg:current-run"),
            runId: currentRun,
            providerThreadId: pt1,
            status: "running" as const,
            ordinal: 5,
          },
        ].entries()) {
          yield* store.apply({
            id: EventId.make(`event:inherited-bg:item:${index}`),
            type: "turn-item.updated",
            threadId,
            runId: item.runId,
            driver,
            providerInstanceId,
            occurredAt: at,
            payload: {
              id: item.id,
              threadId,
              runId: item.runId,
              nodeId: null,
              providerThreadId: item.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: item.ordinal,
              type: "command_execution",
              status: item.status,
              title: "cmd",
              input: "echo hi",
              output: "x".repeat(4096),
              startedAt: at,
              completedAt: item.status === "completed" ? at : null,
              updatedAt: at,
            },
          });
        }

        const routes = yield* store.getInheritedBackgroundTurnItems({
          threadId,
          currentProviderThreadId: pt1,
          currentRunOrdinal: 3,
        });
        assert.deepEqual(routes, [{ id: matchId, runId: interruptedRun }]);
      }),
  );

  it.effect(
    "getProviderSwitchHistory skips ineligible payloads while preserving boundary item IDs",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:provider-switch-history");
        const run1 = RunId.make("run:provider-switch-history:1");
        const run2 = RunId.make("run:provider-switch-history:2");
        const at = DateTime.makeUnsafe("2026-09-29T12:00:00.000Z");

        const missingError = yield* store
          .getProviderSwitchHistory(ThreadId.make("thread:provider-switch-history:missing"))
          .pipe(Effect.flip);
        assert.equal(missingError._tag, "ProjectionStoreThreadNotFoundError");

        yield* store.apply({
          id: EventId.make("event:provider-switch-history:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:provider-switch-history"),
            title: "Provider switch history",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        const msgId = TurnItemId.make("item:provider-switch-history:msg");
        const reasoningId = TurnItemId.make("item:provider-switch-history:reasoning");
        const run2MsgId = TurnItemId.make("item:provider-switch-history:run2-msg");
        yield* store.apply({
          id: EventId.make("event:provider-switch-history:1"),
          type: "turn-item.updated",
          threadId,
          runId: run1,
          occurredAt: at,
          payload: {
            id: msgId,
            threadId,
            runId: run1,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId: MessageId.make("message:provider-switch-history:1"),
            text: "Answer",
            streaming: false,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          },
        });
        yield* store.apply({
          id: EventId.make("event:provider-switch-history:2"),
          type: "turn-item.updated",
          threadId,
          runId: run1,
          occurredAt: at,
          payload: {
            id: reasoningId,
            threadId,
            runId: run1,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            type: "reasoning",
            status: "completed",
            title: null,
            text: "r".repeat(10_000),
            streaming: false,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          },
        });
        yield* store.apply({
          id: EventId.make("event:provider-switch-history:3"),
          type: "turn-item.updated",
          threadId,
          runId: run2,
          occurredAt: at,
          payload: {
            id: run2MsgId,
            threadId,
            runId: run2,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            type: "assistant_message",
            status: "completed",
            title: null,
            messageId: MessageId.make("message:provider-switch-history:2"),
            text: "Second run",
            streaming: false,
            startedAt: at,
            completedAt: at,
            updatedAt: at,
          },
        });

        const traced = traceSqlStatements();
        const run1Items = yield* store
          .getProviderSwitchHistory(threadId, [run1])
          .pipe(Effect.withTracer(traced.tracer));
        assert.lengthOf(run1Items, 2);
        assert.equal(run1Items[0]?.id, msgId);
        assert.isFalse("skipped" in run1Items[0]!);
        assert.deepEqual(run1Items[1], { id: reasoningId, skipped: true });
        // Rows are picked on the index alone: measuring them here would read a long thread's pages.
        const query = traced.statements.find((statement) => statement.includes("AS eligible"));
        assert.isDefined(query);
        const plan = (yield* (yield* SqlClient.SqlClient).unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${query}`,
        ))
          .map((row) => row.detail)
          .join("\n");
        assert.include(
          plan,
          "COVERING INDEX orchestration_v2_projection_turn_items_fold_run_idx (run_id=?)",
        );
        assert.deepEqual(yield* store.getProviderSwitchHistory(threadId, []), []);
        // Exceeds SQLite's default 32,766 bound-parameter limit.
        const manyRunIds = [
          run1,
          ...Array.from({ length: 33_000 }, (_, index) =>
            RunId.make(`run:provider-switch-history:pad:${index}`),
          ),
        ];
        const manyRunItems = yield* store.getProviderSwitchHistory(threadId, manyRunIds);
        assert.deepEqual(manyRunItems, run1Items);
        assert.deepEqual(yield* store.getTurnStartHistory(threadId, []), []);
        assert.deepEqual(
          (yield* store.getTurnStartHistory(threadId, manyRunIds)).map((item) => item.id),
          [msgId],
        );

        // One command more than a handoff can hold: the oldest keeps its place, unread.
        const run3 = RunId.make("run:provider-switch-history:3");
        const commandIds = Array.from({ length: 257 }, (_, index) =>
          TurnItemId.make(`item:provider-switch-history:command:${index}`),
        );
        yield* Effect.forEach(commandIds, (id, index) =>
          store.apply({
            id: EventId.make(`event:provider-switch-history:command:${index}`),
            type: "turn-item.updated",
            threadId,
            runId: run3,
            occurredAt: at,
            payload: {
              id,
              threadId,
              runId: run3,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 4 + index,
              type: "command_execution",
              status: "completed",
              title: null,
              input: "true",
              startedAt: at,
              completedAt: at,
              updatedAt: at,
            },
          }),
        );
        const commands = yield* store.getProviderSwitchHistory(threadId, [null, run3]);
        assert.deepEqual(
          commands.map((item) => item.id),
          commandIds,
        );
        assert.deepEqual(
          commands.filter((item) => "unread" in item).map((item) => item.id),
          commandIds.slice(0, 1),
        );
      }),
  );

  it.effect(
    "getThreadRecords filters a message's current run and first user_message item through the message index",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:send-result-filter");
        const run1 = RunId.make("run:send-result-filter:1");
        const run2 = RunId.make("run:send-result-filter:2");
        const msg1 = MessageId.make("message:send-result-filter:1");
        const msg2 = MessageId.make("message:send-result-filter:2");
        const at = DateTime.makeUnsafe("2026-09-29T15:00:00.000Z");

        yield* store.apply({
          id: EventId.make("event:send-result-filter:thread"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:send-result-filter"),
            title: "Send result filter",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        for (const [ordinal, runId, messageId] of [
          [1, run1, msg1],
          [2, run2, msg2],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:send-result-filter:run:${ordinal}`),
            type: "run.created",
            threadId,
            runId,
            driver,
            providerInstanceId,
            occurredAt: at,
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: at,
              startedAt: at,
              completedAt: at,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          yield* store.apply({
            id: EventId.make(`event:send-result-filter:msg:${ordinal}`),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: at,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: null,
              role: "user",
              text: `Message ${ordinal}`,
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "web",
              createdAt: at,
              updatedAt: at,
            },
          });
        }
        const firstMsg2ItemId = TurnItemId.make("item:send-result-filter:msg2:a");
        for (const [id, messageId, ordinal] of [
          [TurnItemId.make("item:send-result-filter:msg1"), msg1, 1],
          [firstMsg2ItemId, msg2, 2],
          [TurnItemId.make("item:send-result-filter:msg2:b"), msg2, 3],
        ] as const) {
          yield* store.apply({
            id: EventId.make(`event:send-result-filter:item:${id}`),
            type: "turn-item.updated",
            threadId,
            runId: messageId === msg1 ? run1 : run2,
            occurredAt: at,
            payload: {
              id,
              threadId,
              runId: messageId === msg1 ? run1 : run2,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal,
              type: "user_message",
              status: "completed",
              title: null,
              messageId,
              text: "prompt",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              startedAt: at,
              completedAt: at,
              updatedAt: at,
            },
          });
        }

        yield* sql`ANALYZE`;

        const recordStatements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        const records = yield* store
          .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
            messageIds: [msg2],
            runForMessageId: msg2,
            firstUserMessageItemForMessageId: msg2,
          })
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) => {
              recordStatements.push(statement.compile());
              return Effect.succeed(statement);
            }),
          );
        assert.deepEqual(
          records.runs.map((run) => run.id),
          [run2],
        );
        assert.deepEqual(
          records.messages.map((message) => message.id),
          [msg2],
        );
        assert.deepEqual(
          records.turnItems.map((item) => item.id),
          [firstMsg2ItemId],
        );
        assert.deepEqual(
          (yield* store.getThreadRecords(threadId, ["turnItems"], {
            firstUserMessageItemForMessageId: msg2,
            turnItemStatuses: ["running"],
          })).turnItems,
          [],
        );
        assert.deepEqual(
          (yield* store.getThreadRecords(threadId, ["turnItems"], {
            firstUserMessageItemForMessageId: msg2,
            turnItemRunIds: [run1],
          })).turnItems,
          [],
        );
        assert.deepEqual(
          (yield* store.getThreadRecords(threadId, ["turnItems"], {
            firstUserMessageItemForMessageId: msg2,
            turnItemTypes: ["assistant_message"],
          })).turnItems,
          [],
        );
        assert.deepEqual(
          (yield* store.getThreadRecords(threadId, ["turnItems"], {
            firstUserMessageItemForMessageId: msg2,
            turnItemStatuses: ["completed"],
            turnItemRunIds: [run2],
          })).turnItems.map((item) => item.id),
          [firstMsg2ItemId],
        );
        const [itemQuery, itemParams] = recordStatements.find(([statement]) =>
          statement.includes("orchestration_v2_projection_turn_items_message_ordinal_idx"),
        )!;
        const itemPlan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${itemQuery}`,
          itemParams,
        )).map((row) => row.detail);
        assert.isTrue(
          itemPlan.some((detail) =>
            /USING INDEX orchestration_v2_projection_turn_items_message_ordinal_idx \(thread_id=\? AND <expr>=\?\)/.test(
              detail,
            ),
          ),
          `Expected message ordinal index seek on thread_id and messageId, got: ${itemPlan.join(" | ")}`,
        );
        // Startup deletes statistics, so the plans checked after this stay those of a real server.
        yield* sql`DELETE FROM sqlite_stat1`;
        yield* sql`ANALYZE sqlite_schema`;
      }),
  );

  it.effect(
    "reads listActiveShellIndex delegatedFrom fields from the active shell index without parsing payloads",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:active-shell-delegated-from");
        const delegatedFrom = {
          environmentId: EnvironmentId.make("env:origin"),
          threadId: ThreadId.make("thread:origin"),
          title: "Origin thread",
        };
        yield* store.apply({
          id: EventId.make("event:active-shell-delegated-from:created"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:active-shell-delegated-from"),
            title: "Delegated child",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              rootThreadId: threadId,
              relationshipToParent: null,
              sideChat: false,
            },
            forkedFrom: null,
            lastVisitedAt: null,
            delegatedFrom,
            settledOverride: null,
            settledAt: null,
            archivedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            autoSettleDisabledAt: null,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        });

        const traced = traceSqlStatements();
        const entries = yield* store.listActiveShellIndex().pipe(Effect.withTracer(traced.tracer));
        const entry = entries.find((candidate) => candidate.id === threadId);
        assert.deepEqual(entry?.delegatedFrom, delegatedFrom);

        const query = traced.statements.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_threads t"),
        );
        assert.isDefined(query);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
          .map((row) => row.detail)
          .join("\n");
        assert.include(plan, "orchestration_v2_projection_threads_active_shell_idx");
        assert.notInclude(plan, "TEMP B-TREE");

        const bytecode = yield* sql.unsafe<{ readonly p4: string | null }>(`EXPLAIN ${query}`);
        assert.isFalse(
          bytecode.some(
            (op) => typeof op.p4 === "string" && /\$\.(delegatedFrom|lineage)/.test(op.p4),
          ),
        );

        const awarenessTrace = traceSqlStatements();
        yield* store.getAgentAwarenessSnapshot().pipe(Effect.withTracer(awarenessTrace.tracer));
        const awarenessQuery = awarenessTrace.statements.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_threads t"),
        );
        assert.isDefined(awarenessQuery);
        const awarenessPlan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${awarenessQuery}`,
        ))
          .map((row) => row.detail)
          .join("\n");
        assert.include(awarenessPlan, "orchestration_v2_projection_threads_active_shell_idx");
        assert.lengthOf(
          awarenessPlan.match(/orchestration_v2_projection_messages_latest_authored_idx/g) ?? [],
          1,
        );
        assert.notInclude(awarenessPlan, "orchestration_v2_projection_messages_latest_user_idx");
        const awarenessBytecode = yield* sql.unsafe<{ readonly p4: string | null }>(
          `EXPLAIN ${awarenessQuery}`,
        );
        assert.isFalse(
          awarenessBytecode.some(
            (op) =>
              typeof op.p4 === "string" &&
              (op.p4.includes("$.lineage.relationshipToParent") ||
                op.p4.includes("$.lineage.sideChat")),
          ),
        );

        const unsettledTrace = traceSqlStatements();
        yield* store
          .getShellSnapshot({ location: "active", unsettledOnly: true })
          .pipe(Effect.withTracer(unsettledTrace.tracer));
        const unsettledQuery = unsettledTrace.statements.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_threads t"),
        );
        assert.isDefined(unsettledQuery);
        const unsettledPlan = (yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${unsettledQuery}`,
        ))
          .map((row) => row.detail)
          .join("\n");
        assert.include(unsettledPlan, "orchestration_v2_projection_threads_active_shell_idx");
        assert.include(unsettledPlan, "orchestration_v2_projection_messages_latest_user_idx");
        assert.include(unsettledPlan, "orchestration_v2_projection_messages_latest_authored_idx");
        const unsettledBytecode = yield* sql.unsafe<{ readonly p4: string | null }>(
          `EXPLAIN ${unsettledQuery}`,
        );
        assert.isFalse(
          unsettledBytecode.some(
            (op) =>
              typeof op.p4 === "string" &&
              (op.p4.includes("$.settledAt") || op.p4.includes("$.settledOverride")),
          ),
        );
      }),
  );

  it.effect("getNodeErrorItems seeks the run instead of walking the whole thread", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const traced = traceSqlStatements();
      yield* store
        .getNodeErrorItems(
          ThreadId.make("thread:node-error-items"),
          RunId.make("run:node-error-items"),
          null,
        )
        .pipe(Effect.withTracer(traced.tracer));
      const query = traced.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_turn_items"),
      );
      assert.isDefined(query);
      // No ANALYZE: startup deletes sqlite_stat1, so this is the plan a real server runs.
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
        .map((row) => row.detail)
        .join("\n");
      assert.include(plan, "run_id=?", plan);
    }),
  );

  it.effect(
    "flags pull request watches from the watch index without reading other linked payloads",
    () =>
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const at = "2026-09-01T00:00:00.000Z";
        const projectId = ProjectId.make("project:pull-request-watch-index");
        const link = (number: number, extra: object = {}) => ({
          host: "github.com",
          repository: "acme/web",
          number,
          source: "manual",
          ...extra,
        });
        const payload = (id: string, pullRequests: ReadonlyArray<object>, extra: object = {}) =>
          JSON.stringify({
            title: id,
            lineage: { parentThreadId: null, rootThreadId: id, relationshipToParent: null },
            pullRequests,
            ...extra,
          });
        const cases: ReadonlyArray<readonly [string, string, boolean]> = [
          ["thread:pr-unwatched", payload("thread:pr-unwatched", [link(1)]), false],
          [
            "thread:pr-incidental",
            payload("thread:pr-incidental", [link(1, { repository: "acme/watchtower" })], {
              title: "watch the build",
              worktreePath: "C:\\Users\\user\\.t3\\worktrees\\ui",
            }),
            false,
          ],
          [
            "thread:pr-later",
            payload("thread:pr-later", [link(1), link(2, { watch: { checksPending: false } })]),
            true,
          ],
          ["thread:pr-null", payload("thread:pr-null", [link(1, { watch: null })]), true],
          [
            "thread:pr-escaped",
            payload("thread:pr-escaped", [link(1, { watch: {} })]).replace(
              '"watch"',
              '"\\u0077atch"',
            ),
            true,
          ],
        ];
        for (const [id, json] of cases) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_threads (
              thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
              created_at, updated_at, payload_json
            ) VALUES (${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default', ${at}, ${at}, ${json})
          `;
        }
        const mayBeLive = Effect.gen(function* () {
          const ids = new Set<string>(cases.map(([id]) => id));
          const index = yield* store.listActiveShellIndex();
          const live = yield* store.listActiveThreads(projectId, true);
          const flagged = index.filter((entry) => ids.has(entry.id));
          assert.deepEqual(
            live.map((entry) => entry.id).toSorted(),
            flagged.flatMap((entry) => (entry.mayBeLive ? [entry.id] : [])).toSorted(),
          );
          return Object.fromEntries(flagged.map((entry) => [entry.id, entry.mayBeLive]));
        });
        assert.deepEqual(
          yield* mayBeLive,
          Object.fromEntries(cases.map(([id, , live]) => [id, live])),
        );
        // Incidental text such as paths and names must stay out of the watch index.
        const candidates = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
            INDEXED BY orchestration_v2_projection_threads_pull_request_watch_idx
          WHERE ${sql.literal(PULL_REQUEST_WATCH_CANDIDATE_CONDITION)}
            AND project_id = ${projectId}
        `;
        assert.deepEqual(
          candidates.map((row) => row.thread_id).toSorted(),
          cases.flatMap(([id, , live]) => (live ? [id] : [])).toSorted(),
        );

        yield* sql`UPDATE orchestration_v2_projection_threads
          SET payload_json = ${payload("thread:pr-later", [link(1), link(2)])}
          WHERE thread_id = 'thread:pr-later'`;
        assert.isFalse((yield* mayBeLive)["thread:pr-later"]);

        // The outer scan walks the shell index; only watch candidates read payloads.
        const traced = traceSqlStatements();
        yield* store.listActiveShellIndex().pipe(Effect.withTracer(traced.tracer));
        const query = traced.statements.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_threads t"),
        );
        assert.isDefined(query);
        const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
          .map((row) => row.detail)
          .join("\n");
        assert.include(
          plan,
          "SCAN t USING INDEX orchestration_v2_projection_threads_active_shell_idx",
        );
        assert.include(plan, "orchestration_v2_projection_threads_pull_request_watch_idx");
      }),
  );

  it.effect(
    "pages multi-run history in bounded index steps without scanning older items or work payloads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const threadId = ThreadId.make("thread:bounded-multi-run-history");
        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);

        yield* store.apply({
          id: EventId.make("event:bounded-multi-run-history:thread"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project:bounded-multi-run-history"),
            title: "Bounded multi-run history",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              rootThreadId: threadId,
              relationshipToParent: null,
              sideChat: false,
            },
            forkedFrom: null,
            lastVisitedAt: null,
            settledOverride: null,
            settledAt: null,
            archivedAt: null,
            pinnedAt: null,
            pinOrderKey: null,
            snoozedUntil: null,
            snoozedAt: null,
            autoSettleDisabledAt: null,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          },
        });

        // 200 runs with 1,000,000 ordinal stride crosses three 2^26 coarse buckets and 200 fine buckets.
        const runCount = 200;
        const itemsPerRun = 6;
        const itemIds: Array<string> = [];
        for (let runOrdinal = 1; runOrdinal <= runCount; runOrdinal += 1) {
          const runId = `run:bounded-multi-run:${runOrdinal}`;
          const rootNodeId = `node:bounded-multi-run:${runOrdinal}:root`;
          const attemptId = `attempt:bounded-multi-run:${runOrdinal}:1`;
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
            )
            VALUES (
              ${runId}, ${threadId}, ${runOrdinal}, 'codex', 'completed', ${nowIso}, ${nowIso},
              ${JSON.stringify({ id: runId, startedAt: nowIso, completedAt: nowIso })}
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_nodes (
              node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json
            )
            VALUES (
              ${rootNodeId}, ${threadId}, ${runId}, NULL, ${rootNodeId}, 'run', 'completed', '{}'
            )
          `;
          yield* sql`
            INSERT INTO orchestration_v2_projection_run_attempts (
              attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider,
              provider_thread_id, status, payload_json
            )
            VALUES (
              ${attemptId}, ${threadId}, ${runId}, 1, ${rootNodeId}, 'codex',
              'pt:bounded-multi-run', 'completed', '{}'
            )
          `;
          for (let offset = 1; offset <= itemsPerRun; offset += 1) {
            const ordinal = runOrdinal * 1_000_000 + offset;
            const itemId = `turn-item:bounded-multi-run:${runOrdinal}:${offset}`;
            itemIds.push(itemId);
            const nodeId =
              offset === 1 ? rootNodeId : `node:bounded-multi-run:${runOrdinal}:child:${offset}`;
            if (offset > 1) {
              yield* sql`
                INSERT INTO orchestration_v2_projection_nodes (
                  node_id, thread_id, run_id, parent_node_id, root_node_id, kind, status, payload_json
                )
                VALUES (
                  ${nodeId}, ${threadId}, ${runId}, ${rootNodeId}, ${rootNodeId}, 'tool_call',
                  'completed', '{}'
                )
              `;
            }
            const type =
              offset === 1
                ? "user_message"
                : offset === itemsPerRun
                  ? "assistant_message"
                  : "dynamic_tool";
            const payload =
              type === "user_message"
                ? {
                    id: itemId,
                    threadId,
                    runId,
                    nodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal,
                    status: "completed",
                    title: `Prompt ${runOrdinal}`,
                    startedAt: nowIso,
                    completedAt: nowIso,
                    updatedAt: nowIso,
                    type: "user_message",
                    createdBy: "user",
                    creationSource: "web",
                    messageId: `message:bounded-multi-run:u:${runOrdinal}`,
                    inputIntent: "turn_start",
                    text: `Prompt ${runOrdinal}`,
                    attachments: [],
                  }
                : type === "assistant_message"
                  ? {
                      id: itemId,
                      threadId,
                      runId,
                      nodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal,
                      status: "completed",
                      title: `Reply ${runOrdinal}`,
                      startedAt: nowIso,
                      completedAt: nowIso,
                      updatedAt: nowIso,
                      type: "assistant_message",
                      messageId: `message:bounded-multi-run:a:${runOrdinal}`,
                      text: `Reply ${runOrdinal}`,
                      streaming: false,
                    }
                  : {
                      id: itemId,
                      threadId,
                      runId,
                      nodeId,
                      providerThreadId: null,
                      providerTurnId: null,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal,
                      status: "completed",
                      title: `Tool ${runOrdinal}:${offset}`,
                      startedAt: nowIso,
                      completedAt: nowIso,
                      updatedAt: nowIso,
                      type: "dynamic_tool",
                      toolName: "read_file",
                      input: { path: "a.ts" },
                      output: "x".repeat(512),
                    };
            yield* sql`
              INSERT INTO orchestration_v2_projection_turn_items (
                turn_item_id, thread_id, run_id, node_id, parent_item_id, ordinal, type, status,
                updated_at, payload_json
              )
              VALUES (
                ${itemId}, ${threadId}, ${runId}, ${nodeId}, NULL, ${ordinal}, ${type}, 'completed',
                ${nowIso}, ${JSON.stringify(payload)}
              )
            `;
          }
        }

        const assertPagePlans = (
          cursorRun: number,
          cursorOffset: number,
          expectedCursorPosition: number,
        ) =>
          Effect.gen(function* () {
            const cursorItemId = `turn-item:bounded-multi-run:${cursorRun}:${cursorOffset}`;
            const cursor = encodeThreadHistoryCursor({
              snapshotSequence: 0,
              sourceThreadId: threadId,
              sourceItemId: TurnItemId.make(cursorItemId),
              position: expectedCursorPosition,
              ordinal: cursorRun * 1_000_000 + cursorOffset,
            });
            const traced = traceSqlStatements();
            const bound: Array<readonly [string, ReadonlyArray<unknown>]> = [];
            const page = yield* store
              .getThreadHistoryPage(threadId, cursor, undefined, false, "deferred-turns")
              .pipe(
                Effect.withTracer(traced.tracer),
                Effect.provideService(Statement.CurrentTransformer, (statement) => {
                  bound.push(statement.compile());
                  return Effect.succeed(statement);
                }),
              );
            assert.isAbove(page.items.length, 0);
            assert.isTrue(page.hasMoreHistory);

            const bucketCountQuery = traced.statements.find((statement) =>
              statement.includes("FROM orchestration_v2_projection_turn_item_ordinal_buckets"),
            );
            assert.isDefined(bucketCountQuery);
            const bucketPlan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${bucketCountQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            assert.include(
              bucketPlan,
              "orchestration_v2_projection_turn_item_ordinal_buckets USING PRIMARY KEY",
            );
            assert.include(
              bucketPlan,
              "USING COVERING INDEX orchestration_v2_projection_turn_items_thread_ordinal_idx (thread_id=? AND ordinal>? AND (ordinal,turn_item_id)<(?,?))",
            );

            const windowQuery = traced.statements.find(
              (statement) =>
                statement.includes("SELECT item.rowid AS rowid, item.turn_item_id") &&
                statement.includes("AND item.inline_work_output >= 0"),
            );
            assert.isDefined(windowQuery);
            const windowPlan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${windowQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            assert.include(
              windowPlan,
              "USING COVERING INDEX orchestration_v2_projection_turn_items_window_ordinal_idx",
            );

            const attemptQuery = traced.statements.find((statement) =>
              statement.includes("orchestration_v2_projection_run_attempts_root_latest_idx"),
            );
            assert.isDefined(attemptQuery);
            const attemptPlan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${attemptQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            assert.include(
              attemptPlan,
              "USING COVERING INDEX orchestration_v2_projection_run_attempts_root_latest_idx",
            );

            const nodeQuery = traced.statements.find(
              (statement) =>
                statement.includes("orchestration_v2_projection_nodes_root_idx") &&
                !statement.includes("orchestration_v2_projection_turn_items"),
            );
            assert.isDefined(nodeQuery);
            const nodePlan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${nodeQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            assert.include(
              nodePlan,
              "USING COVERING INDEX orchestration_v2_projection_nodes_root_idx (node_id=?)",
            );

            // The window read found each row; its payload is read by that rowid,
            // not by a second seek through the text key.
            const payloadSelect = "SELECT item.thread_id, item.turn_item_id, item.payload_json";
            const rowQuery = traced.statements.find((statement) =>
              statement.includes(payloadSelect),
            );
            assert.isDefined(rowQuery);
            const rowPlan = (yield* sql.unsafe<{ readonly detail: string }>(
              `EXPLAIN QUERY PLAN ${rowQuery}`,
            ))
              .map((row) => row.detail)
              .join("\n");
            assert.include(rowPlan, "SEARCH item USING INTEGER PRIMARY KEY (rowid=?)");
            const sources = bound
              .filter(([query]) => query.includes(payloadSelect))
              .flatMap(([, params]) => params)
              .flatMap((param) =>
                typeof param === "string" && param.startsWith("[{")
                  ? (JSON.parse(param) as ReadonlyArray<{ readonly rowid?: number }>)
                  : [],
              );
            assert.isNotEmpty(sources);
            assert.isTrue(sources.every((source) => typeof source.rowid === "number"));

            return { page, bucketCountQuery: bucketCountQuery! };
          });

        // Near-tail page across a run boundary AND deep mid-thread page across coarse buckets.
        const nearTail = yield* assertPagePlans(198, 3, 197 * itemsPerRun + 2);
        yield* assertPagePlans(110, 3, 109 * itemsPerRun + 2);

        const timelinePage = yield* store.getTimelinePage(threadId, {
          view: "activity",
          itemId: TurnItemId.make(itemIds[500]!),
          limit: 1,
        });
        assert.strictEqual(timelinePage.totalItems, runCount * itemsPerRun);
        assert.strictEqual(timelinePage.items[0]?.position, 500);

        // Verify visibleBefore does not scale linearly with older runs.
        const copyPath = "file:/bounded-multi-run-history-steps?vfs=memdb";
        using copy = new NodeSqlite.DatabaseSync(copyPath);
        yield* sql`VACUUM INTO ${copyPath}`;
        const probeOrdinal = 198 * 1_000_000 + 3;
        const fineBucket = Math.floor(probeOrdinal / 1024);
        const coarseBucket = Math.floor(fineBucket / 65_536);
        const countParams: ReadonlyArray<NodeSqlite.SQLInputValue> = [
          threadId,
          coarseBucket,
          threadId,
          coarseBucket * 65_536,
          fineBucket,
          threadId,
          fineBucket * 1024,
          probeOrdinal,
          "",
        ];
        const countSteps = () => {
          const stmt = copy.prepare(nearTail.bucketCountQuery);
          stmt.all(...countParams);
          return stmt.stat("vmStep");
        };
        const fullSteps = countSteps();
        copy
          .prepare("DELETE FROM orchestration_v2_projection_turn_items WHERE ordinal < ?")
          .run(100 * 1_000_000);
        const trimmedSteps = countSteps();
        // Deleting 100 runs (600 items) should barely change vmStep (only 1-2 fewer coarse bucket rows).
        assert.isAtMost(fullSteps, trimmedSteps * 1.25);
      }),
  );

  it.effect("threadTouch writes only updated_at and thread readers overlay it", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:column-only-touch");
      const createdAt = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      const touchedAt = DateTime.makeUnsafe("2026-12-01T00:05:00.000Z");
      yield* store.apply(
        threadCreatedEvent("event:column-only-touch:create", makeThread(threadId, createdAt)),
      );
      const [before] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      const runId = RunId.make("run:column-only-touch");
      const nodeId = NodeId.make("node:column-only-touch");
      yield* store.apply({
        id: EventId.make("event:column-only-touch:run"),
        type: "run.created",
        threadId,
        runId,
        nodeId,
        occurredAt: touchedAt,
        payload: {
          id: runId,
          threadId,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          providerThreadId: null,
          userMessageId: MessageId.make("message:column-only-touch"),
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "running",
          requestedAt: touchedAt,
          startedAt: touchedAt,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
      const [after] = yield* sql<{ readonly updated_at: string; readonly payload_json: string }>`
        SELECT updated_at, payload_json FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      const touchedIso = DateTime.formatIso(touchedAt);
      assert.strictEqual(after?.updated_at, touchedIso);
      assert.strictEqual(after?.payload_json, before?.payload_json);
      assert.strictEqual(
        DateTime.formatIso((yield* store.getThread(threadId)).updatedAt),
        touchedIso,
      );
      assert.strictEqual(
        DateTime.formatIso(
          (yield* store.getShellSnapshot({ threadIds: [threadId] })).threads[0]!.updatedAt,
        ),
        touchedIso,
      );
      assert.strictEqual(
        DateTime.formatIso(
          (yield* store.getPullRequestSnapshot({ threadId })).threads[0]!.updatedAt,
        ),
        touchedIso,
      );
    }),
  );
});

// A removed queue entry is hidden once an earlier run outlives it. The running run right before
// it proves that, so 5,000 older completed runs must not add to the shell's cost.
it.effect("shows the running run past removed queue entries without walking older runs", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* addRolledBackRecoveryCandidate("removed-queue");
    const first = (yield* store.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const at = (minutes: number) => DateTime.add(first.requestedAt, { minutes });
    const id = (ordinal: number) => RunId.make(`run:removed-queue:${ordinal}`);
    const history = 5_000;
    const running = history + 2;
    for (const [ordinal, patch] of [
      [2, { status: "completed", startedAt: at(1), completedAt: at(1) }],
      [running, { status: "running", startedAt: at(2), completedAt: null }],
      ...Array.from(
        { length: 8 },
        (_, i) =>
          [
            running + 1 + i,
            { status: "cancelled", startedAt: null, completedAt: at(10 + i) },
          ] as const,
      ),
    ] as const) {
      yield* store.apply({
        id: EventId.make(`event:removed-queue:${ordinal}`),
        type: "run.created",
        threadId,
        runId: id(ordinal),
        occurredAt: first.requestedAt,
        payload: { ...first, id: id(ordinal), ordinal, ...patch },
      });
    }
    yield* sql`
      WITH RECURSIVE n(i) AS (SELECT 3 UNION ALL SELECT i + 1 FROM n WHERE i < ${history + 1})
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, provider_thread_id, status,
        requested_at, completed_at, payload_json
      )
      SELECT 'run:removed-queue:' || i, thread_id, i, provider, provider_thread_id, status,
        requested_at, completed_at,
        json_set(payload_json, '$.id', 'run:removed-queue:' || i, '$.ordinal', i)
      FROM n, orchestration_v2_projection_runs WHERE run_id = ${id(2)}`;

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const shell = yield* store.getThreadShell(threadId).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    assert.equal(shell?.latestRunId, id(running));
    const path = "file:/removed-queue-steps?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(path);
    yield* sql`VACUUM INTO ${path}`;
    const steps = () =>
      statements.reduce((total, [query, params]) => {
        const statement = copy.prepare(query);
        statement.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return total + statement.stat("vmStep");
      }, 0);
    const withHistory = steps();
    copy.exec(
      `DELETE FROM orchestration_v2_projection_runs
       WHERE run_id LIKE 'run:removed-queue:%' AND ordinal BETWEEN 3 AND ${history + 1}`,
    );
    assert.isAtMost(withHistory, steps() * 1.1);
  }).pipe(Effect.provide(layerTest)),
);
