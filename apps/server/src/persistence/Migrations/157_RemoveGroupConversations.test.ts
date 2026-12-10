import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";
import * as OrchestrationEventStore from "../OrchestrationEventStore.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const stores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  OrchestrationEventStore.layer,
);

const at = DateTime.makeUnsafe("2026-11-20T00:00:00.000Z");
const atIso = DateTime.formatIso(at);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const hostId = ThreadId.make("thread:host");
const seatId = ThreadId.make("thread:group-seat:astra");
const sidebarId = ThreadId.make("thread:sidebar");
const ownRunId = RunId.make("run:host:1");
const peerRunId = RunId.make("run:thread:host:publication:seat-run");
const seatRunId = RunId.make("run:seat:1");
const peerItemId = TurnItemId.make("turn-item:publication:peer");
const wakeItemId = TurnItemId.make("turn-item:wake");
const speaker = { label: "Astra", model: "gpt-6-astra" };
const conversation = {
  status: "active",
  primary: { model: "gpt-5.4", label: "GPT", handle: "gpt" },
  seats: [
    { threadId: seatId, handle: "astra", label: "Astra", status: "seated", joinedAfterRun: 0 },
  ],
  discussion: { mode: "everyone", turnsLeft: 2, delivering: [] },
  closedBecause: null,
  closedAt: null,
};
const sidebarGroup = { id: "group-launch", name: "Launch" };

const thread = (id: ThreadId, extras: object = {}): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:thread:${id}`),
  type: "thread.created",
  threadId: id,
  occurredAt: at,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:groups"),
    title: String(id),
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...extras,
  },
});

const run = (id: RunId, threadId: ThreadId, ordinal: number): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:run:${id}`),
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
    providerThreadId: null,
    userMessageId: MessageId.make(`message:${id}`),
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

const itemBase = (id: TurnItemId, runId: RunId, ordinal: number) => ({
  id,
  threadId: hostId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: at,
  completedAt: at,
  updatedAt: at,
});

const item = (
  payload: Extract<OrchestrationV2DomainEvent, { type: "turn-item.updated" }>["payload"],
) =>
  ({
    id: EventId.make(`event:item:${payload.id}`),
    type: "turn-item.updated",
    threadId: payload.threadId,
    providerInstanceId,
    occurredAt: at,
    payload,
  }) satisfies OrchestrationV2DomainEvent;

const message = (
  id: string,
  threadId: ThreadId,
  runId: RunId,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at,
  payload: {
    createdBy: role === "user" ? "user" : "agent",
    creationSource: role === "user" ? "web" : "server",
    id: MessageId.make(id),
    threadId,
    runId,
    nodeId: null,
    role,
    text,
    attachments: [],
    streaming: false,
    createdAt: at,
    updatedAt: at,
  },
});

const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
  thread(hostId),
  thread(seatId, {
    lineage: {
      parentThreadId: hostId,
      relationshipToParent: "fork",
      rootThreadId: hostId,
      sideChat: true,
    },
  }),
  thread(sidebarId, { group: sidebarGroup }),
  run(ownRunId, hostId, 1),
  run(peerRunId, hostId, 2),
  run(seatRunId, seatId, 1),
  message("message:own", hostId, ownRunId, "user", "Which store should sessions use?"),
  message("message:peer", hostId, peerRunId, "assistant", "Use Postgres for sessions."),
  message("message:seat", seatId, seatRunId, "user", "Which store should sessions use?"),
  item({
    ...itemBase(TurnItemId.make("turn-item:own"), ownRunId, 1),
    type: "user_message",
    messageId: MessageId.make("message:own"),
    inputIntent: "turn_start",
    text: "Which store should sessions use?",
    attachments: [],
    createdBy: "user",
    creationSource: "web",
  }),
  item({
    ...itemBase(peerItemId, peerRunId, 2),
    type: "assistant_message",
    messageId: MessageId.make("message:peer"),
    text: "Use Postgres for sessions.",
    streaming: false,
  }),
  item({
    ...itemBase(wakeItemId, ownRunId, 3),
    type: "notification",
    source: { kind: "background_task" },
    outcome: "updated",
    summary: "Astra replied",
  }),
];

const handoffMessage = (kind: string, role: string, extras: object = {}) => ({
  role,
  text: "Use Postgres for sessions.",
  threadId: hostId,
  runId: peerRunId,
  itemId: peerItemId,
  providerThreadId: null,
  status: "completed",
  kind,
  ...extras,
});

layer("157_RemoveGroupConversations", (it) => {
  it.effect("turns stored group conversations into threads the stores can load", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 156 });

      yield* Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
        yield* eventStore.appendAgentEvents({ events });
        yield* Effect.forEach(events, projections.apply, { discard: true });
      }).pipe(Effect.provide(stores));

      // What the removed feature stored on top of those rows.
      const group = JSON.stringify(conversation);
      const publication = JSON.stringify({
        type: "peer_reply",
        seatThreadId: seatId,
        seatRunId,
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.group', json(${group}))
        WHERE thread_id = ${hostId}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.group', json(${group}))
        WHERE stream_id = ${hostId} AND event_type = 'thread.created'
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json, application_event_version
        )
        SELECT 'event:group-updated', aggregate_kind, stream_id, 1000, 'thread.group-updated',
          occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json,
          metadata_json, application_event_version
        FROM orchestration_events
        WHERE stream_id = ${hostId} AND event_type = 'thread.created'
      `;
      for (const table of ["orchestration_v2_projection_runs", "orchestration_events"]) {
        yield* sql`
          UPDATE ${sql(table)}
          SET payload_json = json_set(payload_json, '$.publication', json(${publication}))
          WHERE json_extract(payload_json, '$.id') = ${peerRunId}
        `;
        yield* sql`
          UPDATE ${sql(table)}
          SET payload_json = json_set(payload_json, '$.groupThrough', 2)
          WHERE json_extract(payload_json, '$.id') = ${seatRunId}
        `;
      }
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.groupThrough', 2)
        WHERE message_id = 'message:seat'
      `;
      for (const table of ["orchestration_v2_projection_turn_items", "orchestration_events"]) {
        yield* sql`
          UPDATE ${sql(table)}
          SET payload_json = json_set(payload_json, '$.speaker', json(${JSON.stringify(speaker)}))
          WHERE json_extract(payload_json, '$.id') = ${peerItemId}
        `;
      }
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = json_set(payload_json, '$.source.kind', 'group')
        WHERE turn_item_id = ${wakeItemId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_messages
        SET payload_json = json_set(payload_json, '$.notification', json(${JSON.stringify({
          source: { kind: "group" },
          outcome: "updated",
          summary: "Astra replied",
        })}))
        WHERE message_id = 'message:own'
      `;
      for (const [id, type] of [
        ["effect:deliver", "thread-group.deliver"],
        ["effect:title", "thread-title.generate"],
      ]) {
        yield* sql`
          INSERT INTO orchestration_v2_effect_outbox (
            effect_id, command_id, thread_id, effect_type, payload_json, status,
            available_at, created_at, updated_at
          ) VALUES (
            ${id}, 'command:1', ${hostId}, ${type}, '{}', 'pending', ${atIso}, ${atIso}, ${atIso}
          )
        `;
      }
      yield* sql`
        INSERT INTO orchestration_v2_projection_context_handoffs (
          context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status,
          updated_at, payload_json
        ) VALUES (
          'handoff:1', ${seatId}, ${seatRunId}, 'provider-thread:seat', 'full_thread_summary',
          'ready', ${atIso}, ${JSON.stringify({
            history: {
              messages: [
                handoffMessage("peer_reply", "user", { speaker }),
                handoffMessage("user_message", "user"),
              ],
              coverage: "complete",
              omittedItems: 0,
            },
          })}
        )
      `;

      const itemCount = sql<{ readonly item_count: number }>`
        SELECT item_count FROM orchestration_v2_projection_thread_item_counts
        WHERE thread_id = ${hostId}
      `;
      const countBefore = yield* itemCount;
      const read = Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventStore = yield* OrchestrationEventStore.OrchestrationEventStore;
        return {
          host: yield* projections.getThreadProjection(hostId),
          sidebar: yield* projections.getThreadProjection(sidebarId),
          hostEvents: Array.from(
            yield* eventStore.readAgentEvents({ threadId: hostId }).pipe(Stream.runCollect),
          ),
        };
      }).pipe(Effect.provide(stores));
      assert.isTrue((yield* Effect.exit(read))._tag === "Failure");

      yield* runMigrations({ toMigrationInclusive: 157 });

      const { host, sidebar, hostEvents } = yield* read;
      assert.isUndefined(host.thread.group);
      assert.deepStrictEqual(sidebar.thread.group, sidebarGroup);
      assert.deepStrictEqual(
        host.runs.map((entry) => entry.id),
        [ownRunId],
      );
      assert.deepStrictEqual(
        host.turnItems.map((entry) => [
          entry.id,
          entry.runId,
          entry.type === "notification" ? entry.source.kind : null,
        ]),
        [
          [TurnItemId.make("turn-item:own"), ownRunId, null],
          [peerItemId, null, null],
          [wakeItemId, ownRunId, "system"],
        ],
      );
      assert.deepStrictEqual(
        host.messages.map((entry) => [
          entry.id,
          entry.runId,
          entry.text,
          entry.notification?.source.kind,
        ]),
        [
          [MessageId.make("message:own"), ownRunId, "Which store should sessions use?", "system"],
          [MessageId.make("message:peer"), null, "Use Postgres for sessions.", undefined],
        ],
      );
      assert.deepStrictEqual(yield* itemCount, countBefore);
      assert.deepStrictEqual(
        hostEvents.map(({ event }) => [
          event.type,
          event.type === "turn-item.updated" ? event.payload.runId : null,
        ]),
        [
          ["thread.created", null],
          ["run.created", null],
          ["message.updated", null],
          ["message.updated", null],
          ["turn-item.updated", ownRunId],
          ["turn-item.updated", null],
          ["turn-item.updated", ownRunId],
        ],
      );

      const [leftovers] = yield* sql<{ readonly total: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_projection_turn_items
            WHERE instr(payload_json, '"speaker"') > 0)
          + (SELECT COUNT(*) FROM orchestration_events WHERE instr(payload_json, '"speaker"') > 0)
          + (SELECT COUNT(*) FROM orchestration_v2_projection_runs
            WHERE instr(payload_json, '"groupThrough"') > 0)
          + (SELECT COUNT(*) FROM orchestration_v2_projection_messages
            WHERE instr(payload_json, '"groupThrough"') > 0) AS total
      `;
      assert.strictEqual(leftovers?.total, 0);
      assert.deepStrictEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, [
        { effect_id: "effect:title" },
      ]);
      const [handoff] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_context_handoffs
      `;
      assert.deepStrictEqual(JSON.parse(handoff!.payload_json).history.messages, [
        handoffMessage("assistant_message", "assistant"),
        handoffMessage("user_message", "user"),
      ]);
    }),
  );
});
