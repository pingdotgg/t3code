import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import {
  NATIVE_HISTORY_ITEM_PREFIX,
  TURN_ITEM_RUN_POSITION_RANGE,
} from "@t3tools/shared/orchestrationV2Timeline";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { encodeThreadHistoryCursor } from "./threadHistoryPaging.ts";

const layerTest = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");
const position = (runOrdinal: number, offset: number) =>
  runOrdinal * TURN_ITEM_RUN_POSITION_RANGE + offset;
const itemText = (row: OrchestrationV2ProjectedTurnItem) =>
  row.item.type === "user_message" ? row.item.text : row.item.type;

it.layer(layerTest)("Native mirror fork history projection", (it) => {
  it.effect.each([false, true])(
    "keeps only the mirrored turns before the fork (imported source: %s)",
    (imported) =>
      Effect.gen(function* () {
        const projection = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const variant = imported ? "imported" : "ordinary";
        const projectId = ProjectId.make("codex-fork-project:" + variant);
        const timestamp = DateTime.formatIso(now);
        yield* sql`
          INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
          VALUES (${projectId}, 'Codex fork project', ${"/tmp/codex-fork-" + variant}, '[]', ${timestamp}, ${timestamp})
        `;
        const source = ThreadId.make("native-fork-source:分叉:" + variant);
        const otherSource = ThreadId.make(source + ":other");
        const otherRun = RunId.make("native-fork-other-run:" + variant);
        const otherFork = ThreadId.make("native-fork-other-fork:" + variant);
        const forkA = ThreadId.make("codex-fork-A:" + variant);
        const forkC = ThreadId.make("codex-fork-C:" + variant);
        const runA = RunId.make("codex-fork-run-A:" + variant);
        const runC = RunId.make("codex-fork-run-C:" + variant);
        const create = (
          id: ThreadId,
          forkedFrom: Extract<OrchestrationV2AppThread["forkedFrom"], { type: "run" }> | null,
        ) =>
          projection.apply({
            id: EventId.make("thread:" + id),
            type: "thread.created",
            threadId: id,
            occurredAt: now,
            payload: {
              id,
              createdBy: "user",
              creationSource: "web",
              title: id,
              projectId,
              providerInstanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              forkedFrom,
              ...(id === source && imported ? { historyOrigin: "v1_import" as const } : {}),
              lineage: {
                rootThreadId: forkedFrom?.threadId ?? id,
                parentThreadId: forkedFrom?.threadId ?? null,
                relationshipToParent: forkedFrom === null ? null : "fork",
              },
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              deletedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
            },
          });
        const item = (
          id: string,
          text: string,
          ordinal: number,
          runId: RunId | null,
          threadId = source,
        ) =>
          projection.apply({
            id: EventId.make("item:" + id + ":" + variant),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(id + ":" + variant),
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
              type: "user_message",
              messageId: MessageId.make("message:" + id + ":" + variant),
              text,
              attachments: [],
              inputIntent: "turn_start",
              createdBy: "user",
              creationSource: "server",
            },
          });
        yield* create(source, null);
        yield* create(otherSource, null);
        if (imported) yield* item("imported-seed", "seed", 50, null);
        for (const [runId, ordinal, label, ownedBy] of [
          [runA, 1, "A", source],
          [runC, 2, "C", source],
          [otherRun, 1, "Other", otherSource],
        ] as const) {
          yield* projection.apply({
            id: EventId.make("run:" + runId),
            type: "run.created",
            threadId: ownedBy,
            runId,
            driver,
            occurredAt: now,
            payload: {
              id: runId,
              threadId: ownedBy,
              ordinal,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("message:" + label + ":" + variant),
              rootNodeId: null,
              activeAttemptId: null,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
          yield* item(label, label, position(ordinal, 1), runId, ownedBy);
        }
        const mirrorId = (owner: ThreadId, label: string) =>
          NATIVE_HISTORY_ITEM_PREFIX + encodeURIComponent(owner) + ":" + label;
        const itemB = mirrorId(source, "B");
        const mirrorBId = TurnItemId.make(itemB + ":" + variant);
        yield* item(itemB, "mirrored B", position(1, 900_000), null);
        yield* item(mirrorId(source, "D"), "mirrored D", position(2, 900_000), null);
        yield* item(
          mirrorId(otherSource, "external"),
          "Other external prompt",
          position(0, 900_000),
          null,
          otherSource,
        );
        yield* create(forkA, { type: "run", threadId: source, runId: runA });
        yield* create(forkC, { type: "run", threadId: source, runId: runC });
        yield* create(otherFork, { type: "run", threadId: otherSource, runId: otherRun });

        const seed = imported ? ["seed"] : [];
        const assertFork = (target: ThreadId, expected: readonly string[]) =>
          Effect.gen(function* () {
            const full = yield* projection.getThreadProjection(target);
            assert.deepStrictEqual(full.visibleTurnItems.map(itemText), expected);
            const bounded = yield* projection.getThreadSnapshotWindow(target, {
              rowLimit: 20,
              userTurnLimit: 10,
            });
            assert.deepStrictEqual(bounded.projection.visibleTurnItems.map(itemText), expected);
            const page = yield* projection.getTimelinePage(target, { view: "activity", limit: 20 });
            assert.deepStrictEqual(page.items.map(itemText), expected);
            const summary = yield* projection.getThreadShell(target);
            assert.strictEqual(summary?.visibleItemCount, expected.length);
            const snapshot = yield* projection.getShellSnapshot();
            assert.strictEqual(
              snapshot.threads.find((thread) => thread.id === target)?.visibleItemCount,
              expected.length,
            );
            const result = yield* projection.searchThread({ threadId: target, query: "mirrored" });
            assert.strictEqual(result.totalMatches, target === forkC ? 1 : 0);
            assert.strictEqual(
              result.match?.entryId,
              target === forkC ? "message:" + mirrorBId : undefined,
            );
          });
        yield* assertFork(forkA, [...seed, "A", "fork"]);
        yield* assertFork(forkC, [...seed, "A", "mirrored B", "C", "fork"]);
        yield* assertFork(otherFork, ["Other external prompt", "Other", "fork"]);

        const anchored = yield* projection.getThreadSnapshotWindow(forkC, {
          rowLimit: 20,
          anchorItemId: mirrorBId,
          anchorThreadId: source,
        });
        assert.deepStrictEqual(anchored.projection.visibleTurnItems.map(itemText), [
          ...seed,
          "A",
          "mirrored B",
          "fork",
        ]);

        const olderPage = yield* projection.getThreadHistoryPage(
          forkC,
          encodeThreadHistoryCursor({
            snapshotSequence: anchored.snapshotSequence,
            sourceThreadId: source,
            sourceItemId: mirrorBId,
            position: seed.length + 1,
            ordinal: position(1, 900_000),
            inclusive: true,
          }),
        );
        assert.deepStrictEqual(olderPage.items.map(itemText), [...seed, "A", "mirrored B"]);

        yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id = ${source} AND run_id IN (${runA}, ${runC})`;
        yield* projection.apply({
          id: EventId.make("refresh-after-prune:" + variant),
          type: "thread.metadata-updated",
          threadId: source,
          occurredAt: now,
          payload: (yield* projection.getThreadProjection(source)).thread,
        });
        yield* assertFork(forkA, [...seed, "fork"]);
        yield* assertFork(forkC, [...seed, "mirrored B", "fork"]);

        for (let ordinal = 1; ordinal <= 11; ordinal++) {
          yield* item("fork-local:" + ordinal, "local", ordinal, null, forkC);
        }
        const loadedLocalWindow = yield* projection.getThreadSnapshotWindow(forkC, {
          rowLimit: 20,
          userTurnLimit: 10,
        });
        const marker = loadedLocalWindow.projection.visibleTurnItems.find(
          (row) => row.item.type === "fork",
        );
        assert.strictEqual(marker?.position, seed.length + 1);
        assert.isFalse(
          loadedLocalWindow.projection.visibleTurnItems.some(
            (row) => row.sourceItemId === mirrorBId,
          ),
        );
      }),
  );
});
