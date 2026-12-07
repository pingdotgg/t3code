import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Tracer from "effect/Tracer";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const makeLayer = () => {
  const databaseLayer = NodeSqliteClient.layer({ filename: ":memory:" });
  return Layer.merge(
    databaseLayer,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
  );
};

const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") {
          statements.push(query);
        }
      };
      return span;
    },
  });
  return {
    statements,
    trace: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.withTracer(tracer),
        Effect.provideService(Statement.SpanPropagationEnabled, true),
      ),
  };
};

const explainPlan = Effect.fn("explainPlan")(function* (statement: string | undefined) {
  assert.isDefined(statement);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${statement}`);
  return rows.map((row) => row.detail);
});

it.effect("lists messages by sender in index order and uses the sender index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    yield* runMigrations({ toMigrationInclusive: 133 });
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      )
      VALUES
        (
          'a-later', 'thread-a2', 'run-a-later', 'assistant', 0,
          '2026-11-14T00:02:00.000Z', '2026-11-14T00:02:00.000Z', '{"senderThreadId":"sender-a"}'
        ),
        (
          'b-first', 'thread-b1', 'run-b-first', 'assistant', 0,
          '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{"senderThreadId":"sender-b"}'
        ),
        (
          'a-z', 'thread-a1', NULL, 'assistant', 0,
          '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
        ),
        (
          'a-b', 'thread-a0', 'run-a-b', 'assistant', 0,
          '2026-11-14T00:01:00.000Z', '2026-11-14T00:01:00.000Z', '{"senderThreadId":"sender-a"}'
        ),
        (
          'no-sender', 'thread-none', NULL, 'assistant', 0,
          '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{}'
        ),
        (
          'invalid-json', 'thread-invalid', NULL, 'assistant', 0,
          '2026-11-14T00:00:00.000Z', '2026-11-14T00:00:00.000Z', '{not json'
        )
    `;
    yield* runMigrations();

    const trace = traceSqlStatements();
    const sentMessages = yield* trace.trace(store.listMessagesSentBy(ThreadId.make("sender-a")));
    assert.deepEqual(
      sentMessages.map((row) => [
        row.threadId,
        row.messageId,
        DateTime.formatIso(row.createdAt),
        row.runId,
      ]),
      [
        [
          ThreadId.make("thread-a0"),
          MessageId.make("a-b"),
          "2026-11-14T00:01:00.000Z",
          RunId.make("run-a-b"),
        ],
        [ThreadId.make("thread-a1"), MessageId.make("a-z"), "2026-11-14T00:01:00.000Z", null],
        [
          ThreadId.make("thread-a2"),
          MessageId.make("a-later"),
          "2026-11-14T00:02:00.000Z",
          RunId.make("run-a-later"),
        ],
      ],
    );

    const plan = yield* explainPlan(
      trace.statements.find((statement) =>
        statement.includes("FROM orchestration_v2_projection_messages"),
      ),
    );
    assert.isTrue(
      plan.some((detail) =>
        detail.includes("orchestration_v2_projection_messages_sender_thread_idx"),
      ),
      `Expected query plan to use sender thread index, got: ${JSON.stringify(plan)}`,
    );
    assert.isFalse(
      plan.some((detail) => detail.includes("TEMP B-TREE")),
      `Expected sender thread index to satisfy ORDER BY without TEMP B-TREE, got: ${JSON.stringify(plan)}`,
    );
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "reads delegated completion messages through their index and ignores malformed JSON",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* runMigrations({ toMigrationInclusive: 133 });

      const threadId = ThreadId.make("thread-delegated-parent");
      const providerInstanceId = ProviderInstanceId.make("codex");
      const createdAt = DateTime.makeUnsafe("2026-11-14T00:00:00.000Z");
      yield* store.apply({
        id: EventId.make("event:thread:created"),
        type: "thread.created",
        threadId,
        providerInstanceId,
        occurredAt: createdAt,
        payload: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project:1"),
          title: "Delegated parent thread",
          providerInstanceId,
          modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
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
        },
      } as never);

      const insertMessage = (
        id: string,
        second: number,
        runId: string,
        delegatedCompletionParentRunId?: string,
      ) =>
        store.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId,
          occurredAt: DateTime.makeUnsafe(`2026-11-14T00:00:0${second}.000Z`),
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: MessageId.make(id),
            threadId,
            runId: RunId.make(runId),
            nodeId: NodeId.make(`node:${id}`),
            role: "user",
            text: id,
            ...(delegatedCompletionParentRunId === undefined
              ? {}
              : {
                  delegatedCompletion: {
                    parentRunId: RunId.make(delegatedCompletionParentRunId),
                    generation: 1,
                    taskIds: [],
                  },
                }),
            attachments: [],
            streaming: false,
            createdAt: DateTime.makeUnsafe(`2026-11-14T00:00:0${second}.000Z`),
            updatedAt: DateTime.makeUnsafe(`2026-11-14T00:00:0${second}.000Z`),
          },
        } as never);

      yield* insertMessage("wake-a-1", 1, "run:wake-1", "run:parent-a");
      yield* insertMessage("wake-b", 2, "run:wake-2", "run:parent-b");
      yield* insertMessage("plain-user", 3, "run:plain");
      yield* insertMessage("wake-a-2", 4, "run:wake-3", "run:parent-a");
      yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
      )
      VALUES (
        'invalid-json', ${threadId}, 'run:invalid', 'user', 0,
        '2026-11-14T00:00:05.000Z', '2026-11-14T00:00:05.000Z', '{not json'
      )
    `;

      yield* runMigrations();

      const trace = traceSqlStatements();
      const result = yield* trace.trace(
        store.getThreadRecords(threadId, ["messages"], {
          messageDelegatedCompletionParentRunIds: [RunId.make("run:parent-a")],
        }),
      );
      assert.deepEqual(
        result.messages.map((message) => message.id),
        [MessageId.make("wake-a-1"), MessageId.make("wake-a-2")],
      );

      const plan = yield* explainPlan(
        trace.statements.find((statement) =>
          statement.includes("FROM orchestration_v2_projection_messages"),
        ),
      );
      assert.isTrue(
        plan.some((detail) =>
          detail.includes(
            "orchestration_v2_projection_messages_delegated_completion_parent_run_idx",
          ),
        ),
        `Expected query plan to use delegated completion parentRunId index, got: ${JSON.stringify(plan)}`,
      );
    }).pipe(Effect.provide(makeLayer())),
);
