import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import type { ProviderAdapterV2 } from "@t3tools/provider-core/server/ProviderAdapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as NativeHistorySync from "./NativeHistorySync.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { importedMessageEvents } from "./importedHistory.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("sync-test-thread");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const providerThreadId = ProviderThreadId.make("sync-test-provider-thread");
const now = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
const nativeThreadRef = { driver, strength: "strong", nativeId: "native-thread-1" } as const;
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const providerThread: OrchestrationV2ProviderThread = {
  id: providerThreadId,
  driver,
  providerInstanceId,
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef,
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: 1,
  lastRunOrdinal: 2,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};

const baseEvent = { threadId, occurredAt: now } as const;
const binding = {
  ...baseEvent,
  id: EventId.make("binding"),
  type: "provider-thread.updated",
  driver,
  providerInstanceId,
  payload: providerThread,
} satisfies OrchestrationV2DomainEvent;
const created: OrchestrationV2DomainEvent = {
  ...baseEvent,
  id: EventId.make("created"),
  type: "thread.created",
  providerInstanceId,
  payload: {
    id: threadId,
    projectId: ProjectId.make("sync-test-project"),
    title: "T3 test title",
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThreadId,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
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
};

function localTurn(label: string, ordinal: number, at = now) {
  const event = { threadId, occurredAt: at } as const;
  const runId = RunId.make(label);
  const attemptId = RunAttemptId.make(label);
  const providerTurnId = ProviderTurnId.make(label);
  const nodeId = NodeId.make(label);
  const messageId = MessageId.make(label);
  const run: OrchestrationV2Run = {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId,
    modelSelection,
    providerThreadId,
    userMessageId: messageId,
    rootNodeId: nodeId,
    activeAttemptId: attemptId,
    status: "completed",
    requestedAt: at,
    startedAt: at,
    completedAt: at,
    checkpointId: null,
    contextHandoffId: null,
  };
  return [
    { ...event, id: EventId.make(label + "-run"), type: "run.created", payload: run },
    {
      ...event,
      id: EventId.make(label + "-attempt"),
      type: "run-attempt.updated",
      payload: {
        id: attemptId,
        runId,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        status: "completed",
        attemptOrdinal: 1,
        reason: "initial",
        startedAt: at,
        completedAt: at,
      },
    },
    {
      ...event,
      id: EventId.make(label + "-turn"),
      type: "provider-turn.updated",
      driver,
      providerInstanceId,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        ordinal,
        status: "completed",
        startedAt: at,
        completedAt: at,
        nativeThreadRef,
        nativeTurnRef: { driver, strength: "strong", nativeId: label },
      },
    },
    {
      ...event,
      id: EventId.make(label + "-item"),
      type: "turn-item.updated",
      payload: {
        id: TurnItemId.make(label),
        threadId,
        runId,
        nodeId,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        messageId,
        text: label,
        type: "user_message",
        inputIntent: "turn_start",
        createdBy: "user",
        creationSource: "web",
        attachments: [],
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
}

function nativeTurn(id: string) {
  return {
    id,
    startedAt: 1_800_000_000,
    completedAt: 1_800_000_010,
    messages: [
      { id: "same-user-id", role: "user", text: id },
      { id: "same-assistant-id", role: "assistant", text: id + " reply" },
    ],
  } as const;
}

const database = SqlitePersistence.layerMemory;
const stores = Layer.mergeAll(
  database,
  EventStore.layer.pipe(Layer.provide(database)),
  ProjectionStore.layer.pipe(Layer.provide(Layer.mergeAll(database, NodeCrypto.layerDigest))),
);
const dependencies = (
  readNativeHistory: NonNullable<ProviderAdapterV2["Service"]["readNativeHistory"]>,
) =>
  Layer.mergeAll(
    stores,
    IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
    EventSink.layer.pipe(Layer.provide(stores)),
    ThreadCommandExecutor.layer,
    Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
      get: () =>
        Effect.succeed({
          driver,
          instanceId: providerInstanceId,
          readNativeHistory,
          openSession: () => Effect.die("history sync must not open a writable session"),
          getCapabilities: () => Effect.die("history sync does not need capabilities"),
          planSelectionTransition: () =>
            Effect.die("history sync does not need selection transition"),
        }),
      list: () => Effect.succeed([providerInstanceId]),
    }),
  );

it.effect(
  "fills Codex turns between T3 turns in the persisted timeline without replaying T3 work",
  () => {
    let native: NonNullable<
      Effect.Success<ReturnType<NonNullable<ProviderAdapterV2["Service"]["readNativeHistory"]>>>
    > = {
      head: "initial",
      turnIds: ["older", "A", "B", "C", "active"],
      completedTurns: ["older", "A", "B", "C"].map(nativeTurn),
      completeInventory: true,
    };
    let readCount = 0;
    const testLayer = NativeHistorySync.layer.pipe(
      Layer.provideMerge(
        dependencies(({ providerThread: thread, previousHead }) => {
          assert.strictEqual(thread.nativeThreadRef?.nativeId, nativeThreadRef.nativeId);
          readCount++;
          return Effect.succeed(previousHead === native.head ? null : native);
        }),
      ),
    );
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sync = yield* NativeHistorySync.NativeHistorySync;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      yield* sink.write({ events: [created, binding, ...localTurn("A", 1), ...localTurn("C", 2)] });

      yield* sync.syncThread(threadId);
      const sequence = yield* sink.latestSequence({ threadId });
      yield* sync.syncThread(threadId);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);

      const records = yield* projection.getThreadRecords(threadId, [
        "runs",
        "turnItems",
        "messages",
      ]);
      assert.deepStrictEqual(
        records.runs.map((run) => run.id),
        ["A", "C"],
      );
      assert.strictEqual(records.thread.title, "T3 test title");
      assert.deepStrictEqual(
        records.turnItems.map((item) =>
          item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
        ),
        ["A", "B", "B reply", "C"],
      );
      assert.strictEqual(records.messages.length, 2);
      assert.strictEqual(readCount, 2);

      native = {
        ...native,
        head: "only-external-rewound",
        turnIds: ["older", "A", "C"],
        completedTurns: ["older", "A", "C"].map(nativeTurn),
      };
      yield* sync.syncThread(threadId);
      const afterRemoval = yield* projection.getThreadRecords(threadId, ["turnItems", "messages"]);
      assert.deepStrictEqual(
        afterRemoval.turnItems.map((item) => item.id),
        ["A", "C"],
      );
      assert.lengthOf(afterRemoval.messages, 0);

      native = {
        ...native,
        head: "external-replacement",
        turnIds: ["older", "A", "C", "D"],
        completedTurns: ["older", "A", "C", "D"].map(nativeTurn),
      };
      yield* sync.syncThread(threadId);
      const replacement = yield* projection.getThreadRecords(threadId, ["turnItems"]);
      assert.deepStrictEqual(
        replacement.turnItems.map((item) =>
          item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
        ),
        ["A", "C", "D", "D reply"],
      );

      const heldRun = localTurn("H", 3).find((event) => event.type === "run.created");
      assert.isDefined(heldRun);
      // A held prompt does not pause syncing, and a partial read keeps D but still appends E.
      yield* sink.write({
        events: [
          {
            ...baseEvent,
            id: EventId.make("held-run"),
            type: "run.created",
            payload: {
              ...heldRun.payload,
              activeAttemptId: null,
              status: "queued",
              queueHeld: true,
              startedAt: null,
              completedAt: null,
            },
          },
        ],
      });
      native = {
        head: "partial",
        turnIds: ["A", "C", "E"],
        completedTurns: ["A", "C", "E"].map(nativeTurn),
      };
      yield* sync.syncThread(threadId);
      const partial = yield* projection.getThreadRecords(threadId, ["turnItems"]);
      assert.deepStrictEqual(
        partial.turnItems.map((item) =>
          item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
        ),
        ["A", "C", "D", "D reply", "E", "E reply"],
      );
      const beforeLocalRewind = yield* sink.latestSequence({ threadId });
      yield* NativeHistorySync.NativeHistorySync.use((restarted) =>
        restarted.syncThread(threadId),
      ).pipe(Effect.provide(Layer.fresh(NativeHistorySync.layer)));
      assert.strictEqual(yield* sink.latestSequence({ threadId }), beforeLocalRewind);

      native = {
        ...native,
        head: "local-rewound",
        turnIds: ["A", "replacement"],
        completedTurns: ["A", "replacement"].map(nativeTurn),
      };
      yield* sync.syncThread(threadId);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), beforeLocalRewind);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect(
  "preserves native message times and keeps sidebar activity monotonic when filling history",
  () => {
    const aAt = DateTime.add(now, { hours: 1 });
    const bAt = DateTime.add(now, { hours: 2 });
    const cAt = DateTime.add(now, { hours: 3 });
    const dAt = DateTime.add(now, { hours: 4 });
    const bReplyAt = DateTime.add(bAt, { seconds: 10 });
    const dReplyAt = DateTime.add(dAt, { seconds: 10 });
    const datedTurn = (label: string, startedAt: DateTime.Utc, completedAt = startedAt) => ({
      ...nativeTurn(label),
      startedAt: DateTime.toEpochMillis(startedAt) / 1_000,
      completedAt: DateTime.toEpochMillis(completedAt) / 1_000,
    });
    const a = datedTurn("A", aAt);
    const b = datedTurn("B", bAt, bReplyAt);
    const c = datedTurn("C", cAt);
    const d = datedTurn("D", dAt, dReplyAt);
    const history = (head: string, turns: ReadonlyArray<ReturnType<typeof datedTurn>>) => ({
      head,
      turnIds: turns.map((turn) => turn.id),
      completedTurns: turns,
      completeInventory: true as const,
    });
    let native = history("backfill", [a, b, c]);
    const testLayer = NativeHistorySync.layer.pipe(
      Layer.provideMerge(
        dependencies(({ previousHead }) =>
          Effect.succeed(previousHead === native.head ? null : native),
        ),
      ),
    );
    return Effect.gen(function* () {
      const sync = yield* NativeHistorySync.NativeHistorySync;
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const siblingId = ThreadId.make("sidebar-sibling");
      const siblingAt = DateTime.add(bAt, { minutes: 30 });
      yield* sink.write({
        events: [
          created,
          binding,
          ...localTurn("A", 1, aAt),
          ...localTurn("C", 2, cAt),
          {
            ...created,
            id: EventId.make("sidebar-sibling-created"),
            threadId: siblingId,
            occurredAt: siblingAt,
            payload: {
              ...created.payload,
              id: siblingId,
              activeProviderThreadId: null,
              lineage: {
                rootThreadId: siblingId,
                parentThreadId: null,
                relationshipToParent: null,
              },
              createdAt: siblingAt,
              updatedAt: siblingAt,
            },
          },
        ],
      });
      const assertSidebar = (expectedAt: DateTime.Utc) =>
        Effect.gen(function* () {
          const snapshot = yield* yield* projection.readShellSnapshot();
          assert.deepStrictEqual(
            snapshot.threads.map((thread) => [thread.id, thread.updatedAt]),
            [
              [siblingId, siblingAt],
              [threadId, expectedAt],
            ],
          );
        });

      yield* assertSidebar(cAt);
      const localSequence = yield* sink.latestSequence({ threadId });
      yield* sync.syncThread(threadId);
      yield* assertSidebar(cAt);
      const backfilled = yield* projection.getThreadRecords(threadId, ["messages", "turnItems"]);
      assert.deepStrictEqual(
        backfilled.turnItems.map((item) => [
          item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
          item.startedAt,
          item.completedAt,
          item.updatedAt,
        ]),
        [
          ["A", aAt, aAt, aAt],
          ["B", bAt, bAt, bAt],
          ["B reply", bReplyAt, bReplyAt, bReplyAt],
          ["C", cAt, cAt, cAt],
        ],
      );
      assert.deepStrictEqual(
        backfilled.messages.map(({ text, createdAt, updatedAt }) => [text, createdAt, updatedAt]),
        [
          ["B", bAt, bAt],
          ["B reply", bReplyAt, bReplyAt],
        ],
      );
      const backfill = yield* eventStore
        .read({ threadId, afterSequence: localSequence })
        .pipe(Stream.runCollect);
      assert.deepStrictEqual(
        backfill.map(({ event }) => event.occurredAt),
        Array(4).fill(cAt),
      );

      native = history("removed", [a, c]);
      yield* sync.syncThread(threadId);
      yield* assertSidebar(cAt);
      const afterRemoval = yield* sink.latestSequence({ threadId });

      native = history("old-and-new", [a, b, c, d]);
      yield* sync.syncThread(threadId);
      yield* assertSidebar(dReplyAt);
      const appended = yield* eventStore
        .read({ threadId, afterSequence: afterRemoval })
        .pipe(Stream.runCollect);
      assert.deepStrictEqual(
        appended.map(({ event }) => event.occurredAt),
        Array(8).fill(dReplyAt),
      );
      const messages = (yield* projection.getThreadRecords(threadId, ["messages"])).messages;
      assert.deepStrictEqual(
        messages.map(({ text, createdAt, updatedAt }) => [text, createdAt, updatedAt]),
        [
          ["B", bAt, bAt],
          ["B reply", bReplyAt, bReplyAt],
          ["D", dAt, dAt],
          ["D reply", dReplyAt, dReplyAt],
        ],
      );

      const afterAppend = yield* sink.latestSequence({ threadId });
      yield* sync.syncThread(threadId);
      native = { ...native, head: "changed-head-without-new-messages" };
      yield* sync.syncThread(threadId);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), afterAppend);
      yield* assertSidebar(dReplyAt);
    }).pipe(Effect.provide(testLayer));
  },
);

it.effect("rewinds, restores, and rewinds the same Codex mirror after a T3 checkpoint", () =>
  Effect.gen(function* () {
    const external = "external checkpoint message";
    const receivedTogether = yield* Deferred.make<void>();
    let overlappingReads = 0;
    let overlap = false;
    let native = {
      head: "before-rewind",
      turnIds: ["A", external, "C"],
      completedTurns: ["A", external, "C"].map(nativeTurn),
      completeInventory: true as const,
    };
    const testLayer = NativeHistorySync.layer.pipe(
      Layer.provideMerge(
        dependencies(({ previousHead }) =>
          Effect.gen(function* () {
            const observed = native;
            if (overlap) {
              overlappingReads++;
              if (overlappingReads === 2) yield* Deferred.succeed(receivedTogether, undefined);
              yield* Deferred.await(receivedTogether);
            }
            return previousHead === observed.head ? null : observed;
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sync = yield* NativeHistorySync.NativeHistorySync;
      const projection = yield* ProjectionStore.ProjectionStoreV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const hasSearch =
        (yield* sql`
        SELECT 1 FROM sqlite_master WHERE name = 'orchestration_v2_message_search'
      `).length > 0;
      const search = () =>
        hasSearch
          ? sql`SELECT rowid FROM orchestration_v2_message_search
              WHERE orchestration_v2_message_search MATCH '"external checkpoint"'`
          : sql`SELECT rowid FROM orchestration_v2_projection_messages
              WHERE thread_id = ${threadId} AND search_text LIKE '%external checkpoint%'`;

      const c = localTurn("C", 2);
      yield* sink.write({ events: [created, binding, ...localTurn("A", 1), ...c] });
      yield* sync.syncThread(threadId);
      const before = yield* projection.getThreadRecords(threadId, ["turnItems"]);
      const original = before.turnItems.find(
        (item) => item.type === "user_message" && item.text === external,
      )!;
      assert.isDefined(original);
      assert.isAbove((yield* search()).length, 0);

      // The checkpoint commits C's rollback and the native server has truncated its suffix.
      const cRun = c.find((event) => event.type === "run.created")!;
      yield* sink.write({
        events: [
          {
            ...cRun,
            id: EventId.make("checkpoint-rewound-c"),
            type: "run.updated",
            payload: { ...cRun.payload, status: "rolled_back" },
          },
        ],
      });
      native = { ...native, head: "rewound", turnIds: ["A"], completedTurns: [nativeTurn("A")] };
      yield* sync.syncThread(threadId);
      const rewind = yield* projection.getThreadProjection(threadId);
      assert.deepStrictEqual(
        rewind.visibleTurnItems.map((row) => row.sourceItemId),
        ["A"],
      );
      assert.strictEqual(rewind.runs.find((run) => run.id === "C")?.status, "rolled_back");
      assert.isTrue(rewind.turnItems.some((item) => item.id === "C"));
      assert.lengthOf(yield* search(), 0);

      native = {
        ...native,
        head: "restored",
        turnIds: ["A", external],
        completedTurns: [nativeTurn("A"), nativeTurn(external)],
      };
      overlap = true;
      yield* Effect.all([sync.syncThread(threadId), sync.syncThread(threadId)], { concurrency: 2 });
      overlap = false;
      assert.strictEqual(overlappingReads, 2);
      const restored = yield* projection.getThreadProjection(threadId);
      assert.deepStrictEqual(
        restored.visibleTurnItems.map((row) => row.sourceItemId),
        before.turnItems.filter((item) => item.id !== "C").map((item) => item.id),
      );
      assert.strictEqual(
        restored.turnItems.find((item) => item.id === original.id)?.ordinal,
        original.ordinal,
      );
      assert.isAbove((yield* search()).length, 0);
      const afterRestoral = yield* sink.latestSequence({ threadId });
      yield* sync.syncThread(threadId);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), afterRestoral);

      native = { ...native, head: "rewound", turnIds: ["A"], completedTurns: [nativeTurn("A")] };
      yield* sync.syncThread(threadId);
      assert.lengthOf(yield* search(), 0);
      const audit = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      const changes = audit.flatMap(({ event }) =>
        (event.type === "turn-item.updated" && event.payload.id === original.id) ||
        (event.type === "native-history.items-removed" &&
          event.payload.items.some((item) => item.turnItemId === original.id))
          ? [event]
          : [],
      );
      assert.deepStrictEqual(
        changes.map((event) => event.type),
        [
          "turn-item.updated",
          "native-history.items-removed",
          "turn-item.updated",
          "native-history.items-removed",
        ],
      );
      assert.strictEqual(new Set(changes.map((event) => event.id)).size, 4);
      yield* Effect.gen(function* () {
        const replay = yield* ProjectionStore.ProjectionStoreV2;
        for (const { event } of audit) yield* replay.apply(event);
        const projected = yield* replay.getThreadProjection(threadId);
        assert.deepStrictEqual(
          projected.visibleTurnItems.map((row) => row.sourceItemId),
          ["A"],
        );
        assert.isTrue(projected.turnItems.some((item) => item.id === "C"));
        assert.lengthOf(projected.messages, 0);
      }).pipe(
        Effect.provide(
          Layer.fresh(
            ProjectionStore.layer.pipe(
              Layer.provide(Layer.mergeAll(database, NodeCrypto.layerDigest)),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect("aligns an older import that includes injected Codex setup context", () => {
  type History = NonNullable<
    Effect.Success<ReturnType<NonNullable<ProviderAdapterV2["Service"]["readNativeHistory"]>>>
  >;
  const prefix = { length: 2, fingerprint: "verified-prefix" };
  let native: History = {
    head: "imported",
    turnIds: ["A", "B"],
    completedTurns: ["A", "B"].map(nativeTurn),
    prefix,
  };
  const testLayer = NativeHistorySync.layer.pipe(
    Layer.provideMerge(
      dependencies(({ previousPrefix }) => {
        if (native.reusedPrefix) assert.deepStrictEqual(previousPrefix, prefix);
        return Effect.succeed(native);
      }),
    ),
  );
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sync = yield* NativeHistorySync.NativeHistorySync;
    const projection = yield* ProjectionStore.ProjectionStoreV2;
    const imported = (
      [
        ["user", "<environment_context>Workspace configuration</environment_context>"],
        ["user", "A"],
        ["assistant", "A reply"],
      ] as const
    ).flatMap(([role, text], index) =>
      importedMessageEvents({
        prefix: "agent-session-import:v2",
        threadId,
        index,
        message: { role, text, createdAt: DateTime.formatIso(now) },
      }),
    );
    yield* sink.write({
      events: [
        { ...created, payload: { ...created.payload, historyOrigin: "v1_import" } },
        binding,
        ...imported,
      ],
    });
    yield* sync.syncThread(threadId);
    const { turnItems } = yield* projection.getThreadRecords(threadId, ["turnItems"]);
    assert.deepStrictEqual(
      turnItems.map((item) =>
        item.type === "user_message" || item.type === "assistant_message" ? item.text : null,
      ),
      [
        "<environment_context>Workspace configuration</environment_context>",
        "A",
        "A reply",
        "B",
        "B reply",
      ],
    );

    native = {
      head: "progressed",
      turnIds: ["A", "B", "C"],
      completedTurns: [nativeTurn("C")],
      prefix: { length: 3, fingerprint: "verified-longer-prefix" },
      reusedPrefix: true,
    };
    yield* sync.syncThread(threadId);
    assert.lengthOf((yield* projection.getThreadRecords(threadId, ["turnItems"])).turnItems, 7);
    const sequence = yield* sink.latestSequence({ threadId });
    native = {
      head: "ambiguous",
      turnIds: ["A", "B", "C", "duplicate", "D"],
      completedTurns: [
        nativeTurn("A"),
        nativeTurn("B"),
        nativeTurn("C"),
        { ...nativeTurn("A"), id: "duplicate" },
        nativeTurn("D"),
      ],
    };
    yield* sync.syncThread(threadId);
    assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);
  }).pipe(Effect.provide(testLayer));
});

it.effect("does not persist a history read after the bound thread changes", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const testLayer = NativeHistorySync.layer.pipe(
      Layer.provideMerge(
        dependencies(() =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({
              head: "old",
              turnIds: ["A", "B"],
              completedTurns: ["A", "B"].map(nativeTurn),
            }),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sync = yield* NativeHistorySync.NativeHistorySync;
      yield* sink.write({ events: [created, binding, ...localTurn("A", 1)] });
      const syncing = yield* sync.syncThread(threadId).pipe(Effect.forkScoped);
      yield* Deferred.await(reading);
      yield* sink.write({
        events: [
          {
            ...binding,
            id: EventId.make("binding-after-read"),
            payload: {
              ...binding.payload,
              nativeThreadRef: { ...nativeThreadRef, nativeId: "replacement-thread" },
            },
          },
        ],
      });
      const sequence = yield* sink.latestSequence({ threadId });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(syncing);
      assert.strictEqual(yield* sink.latestSequence({ threadId }), sequence);
    }).pipe(Effect.provide(testLayer));
  }),
);

it.effect(
  "shares reads, retries failures, stops after the last viewer, and catches up on reopen",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("shared-conversation");
      let reads = 0;
      const watch = yield* NativeHistorySync.makeNativeHistoryWatcher(() =>
        Effect.suspend(() => (++reads === 1 ? Effect.fail("offline") : Effect.void)),
      );
      const first = yield* Scope.make();
      const second = yield* Scope.make();
      yield* watch(threadId).pipe(Scope.provide(first));
      yield* watch(threadId).pipe(Scope.provide(second));
      yield* TestClock.adjust(0);
      assert.strictEqual(reads, 1);
      yield* Scope.close(first, Exit.void);
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual(reads, 2);
      yield* Scope.close(second, Exit.void);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(reads, 2);
      yield* watch(threadId);
      yield* TestClock.adjust(0);
      assert.strictEqual(reads, 3);
    }),
);
