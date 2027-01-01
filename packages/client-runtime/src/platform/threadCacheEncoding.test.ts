import { describe, expect, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { omitLocalVisibleTurnItems } from "@t3tools/shared/orchestrationV2BoundedSnapshot";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import {
  ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
  StoredOrchestrationThreadSnapshot,
} from "./orchestrationCache.ts";
import {
  COMPACT_THREAD_CACHE_SCHEMA_VERSION,
  decodeStoredThreadSnapshot,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  storedThreadIsOlderThan,
} from "./threadCacheEncoding.ts";

const environmentId = EnvironmentId.make("environment-thread-cache");
const otherThreadId = ThreadId.make("thread-parent");
const encodeOriginal = Schema.encodeEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);
const decodeOriginal = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredOrchestrationThreadSnapshot),
);

const itemBase = (index: number, threadId = v2ThreadId) => ({
  id: TurnItemId.make(`item-${threadId}-${index}`),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: index,
  status: "completed" as const,
  title: index % 2 === 0 ? null : `  Notice ${index}  `,
  startedAt: DateTime.add(v2Now, { seconds: index }),
  completedAt: index % 3 === 0 ? null : v2Now,
  updatedAt: v2Now,
});

const notice = (index: number, threadId = v2ThreadId) => ({
  ...itemBase(index, threadId),
  type: "system_notice" as const,
  message: `Notice ${index}`,
});

const everydayItems = (count: number): OrchestrationV2TurnItem[] =>
  Array.from({ length: count }, (_, index) => {
    const base = {
      ...itemBase(index),
      nativeItemRef: {
        driver: ProviderDriverKind.make("codex"),
        nativeId: `native-${index}`,
        strength: "strong" as const,
      },
    };
    const messageId = MessageId.make(`message-${index}`);
    switch (index % 6) {
      case 0:
        return {
          ...base,
          type: "user_message",
          createdBy: "user",
          creationSource: "web",
          messageId,
          inputIntent: "turn_start",
          text: "Question",
          attachments: [],
        };
      case 1:
        return { ...base, type: "assistant_message", messageId, text: "Answer", streaming: false };
      case 2:
        return { ...base, type: "reasoning", text: "Why", textOmitted: true, streaming: false };
      case 3:
        return { ...base, type: "command_execution", input: "ls", outputOmitted: true };
      case 4:
        return { ...base, type: "file_change", fileName: "src/a.ts", additions: 1, deletions: 0 };
      default:
        return {
          ...base,
          type: "checkpoint",
          checkpointId: CheckpointId.make(`checkpoint-${index}`),
          scopeId: CheckpointScopeId.make("scope"),
          files: [{ path: " a.ts", kind: "modified", additions: 1, deletions: 0 }],
        };
    }
  });

const everydayMessages = (count: number): OrchestrationV2ThreadProjection["messages"] =>
  Array.from({ length: count }, (_, index) => ({
    createdBy: "user",
    creationSource: "web",
    id: MessageId.make(`message-${index}`),
    threadId: v2ThreadId,
    runId: null,
    nodeId: null,
    role: index % 2 === 0 ? "user" : "assistant",
    text: "Hello",
    attachments: [],
    streaming: false,
    createdAt: v2Now,
    updatedAt: v2Now,
  }));

// The rows each turn adds beside its items and messages.
const turnTables = (turns: number) => {
  const rows = Array.from({ length: turns }, (_, index) => {
    const runId = RunId.make(`run-${index}`);
    const nodeId = NodeId.make(`node-${index}`);
    const attemptId = RunAttemptId.make(`attempt-${index}`);
    const providerThreadId = ProviderThreadId.make("provider-thread");
    const providerTurnId = ProviderTurnId.make(`provider-turn-${index}`);
    const ordinal = index + 1;
    const times = { startedAt: DateTime.add(v2Now, { seconds: index }), completedAt: v2Now };
    const attempt: OrchestrationV2ThreadProjection["attempts"][number] = {
      ...times,
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId: v2Projection.thread.providerInstanceId,
      providerThreadId,
      providerTurnId,
      reason: "initial",
      status: "completed",
    };
    const node: OrchestrationV2ThreadProjection["nodes"][number] = {
      ...times,
      id: nodeId,
      threadId: v2ThreadId,
      runId,
      parentNodeId: null,
      rootNodeId: nodeId,
      kind: "root_turn",
      status: "completed",
      countsForRun: true,
      providerThreadId,
      providerTurnId,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
    };
    const providerTurn: OrchestrationV2ThreadProjection["providerTurns"][number] = {
      ...times,
      id: providerTurnId,
      providerThreadId,
      nodeId,
      runAttemptId: attemptId,
      nativeTurnRef: null,
      ordinal,
      status: "completed",
    };
    const checkpoint: OrchestrationV2ThreadProjection["checkpoints"][number] = {
      id: CheckpointId.make(`checkpoint-${index}`),
      threadId: v2ThreadId,
      scopeId: CheckpointScopeId.make("scope"),
      runId,
      nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: index,
      appRunOrdinal: ordinal,
      ref: CheckpointRef.make(`refs/${index}`),
      status: "ready",
      files: [{ path: " a.ts", kind: "modified", additions: 1, deletions: 0 }],
      capturedAt: v2Now,
    };
    return { attempt, node, providerTurn, checkpoint };
  });
  return {
    attempts: rows.map((row) => row.attempt),
    nodes: rows.map((row) => row.node),
    providerTurns: rows.map((row) => row.providerTurn),
    checkpoints: rows.map((row) => row.checkpoint),
  };
};

// Inherited rows come first, as in a fork, then local rows whose items alias turnItems.
function projectionWith(
  noticeCount: number,
  ...previews: OrchestrationV2TurnItem[]
): OrchestrationV2ThreadProjection {
  const inherited = Array.from({ length: 5 }, (_, index) => notice(index, otherThreadId));
  const turnItems = [
    ...previews,
    ...Array.from({ length: noticeCount }, (_, index) => notice(index + previews.length)),
  ];
  return {
    ...v2Projection,
    turnItems,
    visibleTurnItems: [
      ...inherited.map((item) => ({
        position: 0,
        visibility: "inherited" as const,
        sourceThreadId: otherThreadId,
        sourceItemId: item.id,
        item,
      })),
      ...turnItems.map((item) => ({
        position: 0,
        visibility: "local" as const,
        sourceThreadId: v2ThreadId,
        sourceItemId: item.id,
        item,
      })),
    ].map((row, position) => ({ ...row, position })),
  };
}

// Compact records omit visible local items, so keep the last one stored in turnItems.
const withHiddenLocalItem = (projection: OrchestrationV2ThreadProjection) => ({
  ...projection,
  visibleTurnItems: projection.visibleTurnItems.slice(0, -1),
});

const stored = (projection: OrchestrationV2ThreadProjection) => ({
  environmentId,
  threadId: v2ThreadId,
  snapshot: { snapshotSequence: 7, projection, historyCursor: null, hasMoreHistory: false },
});

describe("cooperative thread cache encoding", () => {
  it.effect("reads a stored record's cursor from its head in both formats", () =>
    Effect.gen(function* () {
      // Thread ids have no length cap, so the sequence can sit far into the record.
      const longId = ThreadId.make("a".repeat(1100));
      const projection = projectionWith(3);
      const long = {
        ...stored({ ...projection, thread: { ...projection.thread, id: longId } }),
        threadId: longId,
      };
      for (const format of ["full", "compact"] as const) {
        const encode = makeStoredThreadSnapshotEncoder({ format });
        for (const record of [stored(projection), long]) {
          const raw = Option.getOrThrow(yield* encode(record));
          expect(storedThreadIsOlderThan(raw, { snapshotSequence: 8 })).toBe(true);
          expect(storedThreadIsOlderThan(raw, { snapshotSequence: 7 })).toBe(false);
        }
        const record = stored(projection);
        const raw = Option.getOrThrow(
          yield* encode({ ...record, snapshot: { ...record.snapshot, eventLogId: "run-1" } }),
        );
        const isOlderThan = (snapshotSequence: number, eventLogId?: string) =>
          storedThreadIsOlderThan(raw, {
            snapshotSequence,
            ...(eventLogId === undefined ? {} : { eventLogId }),
          });
        expect(isOlderThan(8, "run-1")).toBe(true);
        expect(isOlderThan(6, "run-1")).toBe(false);
        // A restored backup hands out lower sequences again, under a new id.
        expect(isOlderThan(6, "run-2")).toBe(true);
        // An older server sends no id, so only the sequence can tell.
        expect(isOlderThan(6)).toBe(false);
      }
      expect(storedThreadIsOlderThan(undefined, { snapshotSequence: 0 })).toBe(true);
      // A record whose sequence cannot be read is left for a reader to discard.
      expect(storedThreadIsOlderThan("{}", { snapshotSequence: 8 })).toBe(false);
    }),
  );

  it.effect("a cleared save no longer writes and does not drop the save that replaced it", () =>
    Effect.gen(function* () {
      const order = makeThreadCacheWriteOrder();
      const startSave = Effect.fn(function* (environment: string) {
        const started = yield* Deferred.make<() => boolean>();
        const finish = yield* Deferred.make<void>();
        const fiber = yield* order
          .save(environment, v2ThreadId, (isLatest) =>
            Deferred.succeed(started, isLatest).pipe(Effect.andThen(Deferred.await(finish))),
          )
          .pipe(Effect.forkChild);
        const isLatest = yield* Deferred.await(started);
        return {
          isLatest,
          end: Deferred.succeed(finish, undefined).pipe(Effect.andThen(Fiber.join(fiber))),
        };
      });
      const other = yield* startSave("other");
      const old = yield* startSave(environmentId);
      order.clearEnvironment(environmentId);
      expect(old.isLatest()).toBe(false);
      const current = yield* startSave(environmentId);
      yield* old.end;
      expect(current.isLatest()).toBe(true);
      order.removeThread(environmentId, v2ThreadId);
      expect(current.isLatest()).toBe(false);
      expect(other.isLatest()).toBe(true);
      yield* current.end;
      yield* other.end;
    }),
  );

  it.effect("matches the plain encoding across chunks, cold and after rows change", () =>
    Effect.gen(function* () {
      const original = Effect.fnUntraced(function* (
        projection: OrchestrationV2ThreadProjection,
        format: "full" | "compact",
      ) {
        const compact = format === "compact" ? omitLocalVisibleTurnItems(projection) : null;
        const raw = yield* encodeOriginal({
          ...stored(compact ?? projection),
          schemaVersion: ORCHESTRATION_THREAD_CACHE_SCHEMA_VERSION,
        });
        if (format === "full") return raw;
        const record = JSON.parse(raw);
        return JSON.stringify({
          ...record,
          schemaVersion: COMPACT_THREAD_CACHE_SCHEMA_VERSION,
          snapshot: {
            ...record.snapshot,
            turnItemsOmitLocalVisible: compact !== null,
            turnItemCount: projection.turnItems.length,
            visibleTurnItemCount: projection.visibleTurnItems.length,
          },
        });
      });
      const { attempts, nodes, providerTurns, checkpoints } = turnTables(71);
      const cold = {
        ...projectionWith(70),
        attempts: attempts.slice(0, -1),
        nodes: nodes.slice(0, -1),
        providerTurns: providerTurns.slice(0, -1),
        checkpoints: checkpoints.slice(0, -1),
      };
      const [first, ...rest] = cold.turnItems;
      const replaced = { ...first!, message: "Edited" };
      const added = notice(70);
      const warm: OrchestrationV2ThreadProjection = {
        ...cold,
        turnItems: [replaced, ...rest, added],
        visibleTurnItems: [
          ...cold.visibleTurnItems.map((row) =>
            row.item === first ? { ...row, item: replaced } : row,
          ),
          {
            position: cold.visibleTurnItems.length,
            visibility: "local",
            sourceThreadId: v2ThreadId,
            sourceItemId: added.id,
            item: added,
          },
        ],
        attempts: [{ ...attempts[0]!, status: "failed" }, ...attempts.slice(1)],
        nodes: [{ ...nodes[0]!, completedAt: null }, ...nodes.slice(1)],
        providerTurns: [{ ...providerTurns[0]!, model: "edited" }, ...providerTurns.slice(1)],
        checkpoints: [{ ...checkpoints[0]!, files: [] }, ...checkpoints.slice(1)],
      };
      for (const format of ["full", "compact"] as const) {
        const encode = makeStoredThreadSnapshotEncoder({ format });
        for (const projection of [cold, warm]) {
          const raw = Option.getOrThrow(yield* encode(stored(projection)));
          expect(raw).toBe(yield* original(projection, format));
          expect((yield* decodeStoredThreadSnapshot(raw)).snapshot.projection).toEqual(projection);
        }
      }
    }),
  );

  it.effect("encodes a turn's rows once while they are unchanged", () =>
    Effect.gen(function* () {
      for (const format of ["full", "compact"] as const) {
        // The codec formats every timestamp it encodes; the rest of the record is the same in both.
        const timestamps: number[] = [];
        for (const turns of [1, 41]) {
          const encode = makeStoredThreadSnapshotEncoder({ format });
          const thread = stored({ ...projectionWith(4), ...turnTables(turns) });
          yield* encode(thread);
          using toISOString = vi.spyOn(Date.prototype, "toISOString");
          yield* encode(thread);
          timestamps.push(toISOString.mock.calls.length);
        }
        expect(
          timestamps[1]! - timestamps[0]!,
          "timestamps encoded again for 40 unchanged turns",
        ).toBe(0);
      }
    }),
  );

  it.effect("keeps the markers for fetching full details in both cache formats", () =>
    Effect.gen(function* () {
      const projection = projectionWith(
        40,
        { ...itemBase(0), type: "reasoning", text: "Preview", textOmitted: true, streaming: false },
        {
          ...itemBase(1),
          type: "checkpoint",
          checkpointId: CheckpointId.make("checkpoint"),
          scopeId: CheckpointScopeId.make("scope"),
          files: [],
          filesTotal: { count: 3, additions: 7, deletions: 1 },
          filesOmitted: true,
        },
        {
          ...itemBase(2),
          type: "subagent",
          subagentId: NodeId.make("child"),
          origin: "app_owned",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: v2Projection.thread.providerInstanceId,
          childThreadId: null,
          prompt: "",
          promptOmitted: true,
          result: "Preview",
          resultOmitted: true,
        },
      );
      for (const format of ["full", "compact"] as const) {
        const encoded = yield* makeStoredThreadSnapshotEncoder({ format })(stored(projection));
        const decoded = yield* decodeStoredThreadSnapshot(Option.getOrThrow(encoded));
        expect(decoded.snapshot.projection).toEqual(projection);
      }
    }),
  );

  it.effect("writes versions that clients without deferred-turn folds discard", () =>
    Effect.gen(function* () {
      // Clients before deferred-turn folds read only 5 (full) and 6 (compact). They would open
      // a `deferredTurn` anchor as a work-only fold and hide its replies.
      const preDeferredTurnVersions = [5, 6];
      const projection = projectionWith(8);
      for (const format of ["full", "compact"] as const) {
        const payload = Option.getOrThrow(
          yield* makeStoredThreadSnapshotEncoder({ format })(stored(projection)),
        );
        const record = JSON.parse(payload) as { schemaVersion: number };
        expect(preDeferredTurnVersions).not.toContain(record.schemaVersion);
        // Their records hold no deferred-turn folds, so this client still reads them.
        const legacy = JSON.stringify({
          ...record,
          schemaVersion: format === "full" ? 5 : 6,
        });
        expect((yield* decodeStoredThreadSnapshot(legacy)).snapshot.projection).toEqual(projection);
      }
    }),
  );

  it.effect("drops cached items of unknown types but discards malformed known ones", () =>
    Effect.gen(function* () {
      const projection = withHiddenLocalItem(projectionWith(6));
      const raw = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "compact" })(stored(projection)),
      );
      const record = JSON.parse(raw);
      const { turnItems, visibleTurnItems } = record.snapshot.projection;
      expect(turnItems.map((item: { type: string }) => item.type)).toEqual(["system_notice"]);
      const withRows = (turnItem: unknown, visibleItem: unknown) =>
        JSON.stringify({
          ...record,
          snapshot: {
            ...record.snapshot,
            projection: {
              ...record.snapshot.projection,
              turnItems: [...turnItems, turnItem],
              visibleTurnItems: [
                ...visibleTurnItems,
                { ...visibleTurnItems[0], position: 999, item: visibleItem },
              ],
            },
          },
        });
      const future = { type: "future_item" };
      const decoded = yield* decodeStoredThreadSnapshot(withRows(future, future));
      expect(decoded.snapshot.projection).toEqual(projection);
      const malformed = { ...turnItems[0], message: 5 };
      for (const raw of [withRows(malformed, future), withRows(future, malformed)]) {
        expect((yield* Effect.exit(decodeStoredThreadSnapshot(raw)))._tag).toBe("Failure");
      }
    }),
  );

  it.effect("reads cached item rows without a codec pass per row", () =>
    Effect.gen(function* () {
      for (const format of ["full", "compact"] as const) {
        // The codec trims every id it decodes; the rest of the record is the same in both.
        // The first decode may also check a driver that the second one reuses.
        const trims: number[] = [];
        for (const count of [6, 60]) {
          const raw = Option.getOrThrow(
            yield* makeStoredThreadSnapshotEncoder({ format })(
              stored({
                ...projectionWith(0, ...everydayItems(count)),
                messages: everydayMessages(count),
              }),
            ),
          );
          using trim = vi.spyOn(String.prototype, "trim");
          yield* decodeStoredThreadSnapshot(raw);
          trims.push(trim.mock.calls.length);
        }
        expect(
          trims[1]! - trims[0]!,
          "ids the codec decoded in 54 added cached rows",
        ).toBeLessThanOrEqual(0);
      }
    }),
  );

  it.effect("decodes edited item rows exactly as the contract codec does", () =>
    Effect.gen(function* () {
      const raw = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "full" })(
          stored({
            ...projectionWith(1, ...everydayItems(6)),
            messages: everydayMessages(2),
          }),
        ),
      );
      const deferredWork = { cursor: "c", itemCount: 1, lastOrdinal: 0, deferredTurn: true };
      const accepted = [
        {},
        { id: " padded ", runId: "\u00a0run" },
        { updatedAt: "2026-06-20T02:00:00+02:00", startedAt: "2026-06-20" },
        { extra: 1 },
        { deferredWork },
        { type: "future_item" },
      ];
      const rejected = [
        { id: "  " },
        { updatedAt: "2026-13-01T00:00:00.000Z" },
        { ordinal: -1 },
        { status: "future_status" },
        { runId: undefined },
        { deferredWork: { ...deferredWork, itemCount: 0 } },
      ];
      for (const [table, edits, outcome] of [
        ["turnItems", accepted, "Some"],
        ["turnItems", rejected, "None"],
        ["visibleTurnItems", [{ sourceItemId: " padded " }], "Some"],
        ["visibleTurnItems", [{ position: -1 }], "None"],
        ["messages", [{}, { id: " padded " }, { extra: 1 }, { workflowScript: true }], "Some"],
        ["messages", [{ role: "future_role" }], "None"],
      ] as const) {
        for (const edit of edits) {
          const record = JSON.parse(raw);
          Object.assign(record.snapshot.projection[table][1], edit);
          const edited = JSON.stringify(record);
          const decoded = yield* Effect.option(decodeStoredThreadSnapshot(edited));
          expect(decoded._tag, JSON.stringify(edit)).toBe(outcome);
          expect(decoded).toEqual(yield* Effect.option(decodeOriginal(edited)));
        }
      }
    }),
  );

  it.effect("encodes nothing once the rows exceed the budget, warm or cold", () =>
    Effect.gen(function* () {
      const small = stored({ ...projectionWith(4), ...turnTables(4) });
      const manyItems = stored(projectionWith(200));
      const manyTurns = stored({ ...projectionWith(4), ...turnTables(200) });
      const limit = Option.getOrThrow(
        yield* makeStoredThreadSnapshotEncoder({ format: "full" })(small),
      ).length;
      for (const format of ["full", "compact"] as const) {
        const encode = makeStoredThreadSnapshotEncoder({ format, maxJsonLength: limit });
        expect(Option.isSome(yield* encode(small))).toBe(true);
        for (const large of [manyItems, manyItems, manyTurns, manyTurns]) {
          expect(Option.isNone(yield* encode(large))).toBe(true);
        }
      }
    }),
  );
});
