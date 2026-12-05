import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  GuestShareCreateError,
  GuestShareId,
  MessageId,
  NodeId,
  OrchestrationV2Subagent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadMessageIntake from "../../orchestration-v2/ThreadMessageIntake.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as McpThreadAccess from "../../mcp/threadAccess.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  assertScheduledTaskUpsertAllowed,
  checkSealedBeforeAttachments,
  getPrunedWorkerRecord,
  isAllowedOnSealedThread,
  isTerminalProviderSessionOnlyReconcile,
  OrchestratorWorkerHistoryPrunedError,
  PrunedWorkerHistoryError,
} from "./sealedWorkerThreads.ts";
import { planWorkerThreadPrune, pruneWorkerThreads } from "./workerThreadPrune.ts";

const NOW = "2026-11-06T12:00:00.000Z";
const OLD = "2026-10-20T12:00:00.000Z";
const at = (iso: string) => DateTime.makeUnsafe(iso);
const encodeSubagentJson = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2Subagent));

const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claude");
const codexModel = { instanceId: codexInstanceId, model: "gpt-5.1-codex" };
const claudeModel = { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" };

const makeAdapter = (instanceId: ProviderInstanceId, driver: "codex" | "claudeAgent") =>
  ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("No provider process needed for sealed-worker tests"),
  }) as ProviderAdapter.ProviderAdapterV2["Service"];

const makeOrchestratorTestLayer = () => {
  const databaseLayer = SqlitePersistence.layerMemory;
  const storesLayer = Layer.mergeAll(
    EventStore.layer,
    ProjectionStore.layer,
    CommandReceiptStore.layer,
  ).pipe(Layer.provideMerge(Layer.mergeAll(databaseLayer, NodeCrypto.layer)));
  return Layer.mergeAll(
    storesLayer,
    ProviderReplayHarness.layerWithRegistry(
      { name: "sealed-workers" },
      ProviderAdapterRegistry.layerFromAdapters([
        makeAdapter(codexInstanceId, "codex"),
        makeAdapter(claudeInstanceId, "claudeAgent"),
      ]),
      { databaseLayer, runEffectWorker: false },
    ),
  );
};

const makeSinkLayer = () =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(EventStore.layer, ProjectionStore.layer, CommandReceiptStore.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer)),
      ),
    ),
  );

function makeThreadRecord(
  id: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId: ProjectId.make("project:seal"),
    title: id,
    createdBy: "agent",
    creationSource: "mcp",
    providerInstanceId: codexInstanceId,
    modelSelection: codexModel,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: ThreadId.make("parent:root"),
      relationshipToParent: "subagent",
      rootThreadId: ThreadId.make("parent:root"),
    },
    forkedFrom: null,
    createdAt: at(OLD),
    updatedAt: at(OLD),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

function makeCompletedRun(threadId: ThreadId, runId: RunId, ordinal = 1): OrchestrationV2Run {
  return {
    id: runId,
    threadId,
    ordinal,
    providerInstanceId: codexInstanceId,
    modelSelection: codexModel,
    providerThreadId: null,
    userMessageId: MessageId.make(`msg:${runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: "completed",
    queuePosition: null,
    requestedAt: at(OLD),
    startedAt: at(OLD),
    completedAt: at(OLD),
    checkpointId: null,
    contextHandoffId: null,
  };
}

function seedAndSealWorker(workerIdStr: string) {
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(NOW));
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentId = ThreadId.make("parent:root");
    const workerId = ThreadId.make(workerIdStr);
    const runId = RunId.make(`run:${workerIdStr}`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`ev:create:${parentId}`),
          type: "thread.created",
          threadId: parentId,
          occurredAt: at(OLD),
          payload: makeThreadRecord(parentId, {
            createdBy: "user",
            creationSource: "web",
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: parentId },
          }),
        },
        {
          id: EventId.make(`ev:create:${workerId}`),
          type: "thread.created",
          threadId: workerId,
          occurredAt: at(OLD),
          payload: makeThreadRecord(workerId),
        },
        {
          id: EventId.make(`ev:run:${workerId}`),
          type: "run.created",
          threadId: workerId,
          runId,
          occurredAt: at(OLD),
          payload: makeCompletedRun(workerId, runId),
        },
        {
          id: EventId.make(`ev:msg:${workerId}`),
          type: "message.updated",
          threadId: workerId,
          occurredAt: at(OLD),
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make(`msg:${workerId}:1`),
            threadId: workerId,
            runId,
            nodeId: null,
            role: "assistant",
            text: "worker transcript",
            attachments: [],
            streaming: false,
            createdAt: at(OLD),
            updatedAt: at(OLD),
          },
        },
      ],
    });
    const plan = yield* planWorkerThreadPrune();
    assert.deepStrictEqual(plan.threadIds, [workerId]);
    const result = yield* pruneWorkerThreads(plan).pipe(TestClock.withLive);
    assert.strictEqual(result.prunedThreadCount, 1);
    const record = yield* getPrunedWorkerRecord(sql, workerId);
    assert.isNotNull(record);
    return { parentId, workerId, runId, prunedAt: record!.prunedAt };
  });
}

describe("fork/workerThreadPrune/sealedWorkerThreads", () => {
  it.effect(
    "EventSink enforces unconditional command gate, structural backstop, upward tombstone ancestry, and disposal diffs",
    () =>
      Effect.gen(function* () {
        const { workerId, runId } = yield* seedAndSealWorker("worker:sealed");
        const sink = yield* EventSink.EventSinkV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;

        // 1. Disallowed write (message.updated) on sealed worker fails loudly with PrunedWorkerHistoryError.
        const msgErr = yield* sink
          .write({
            events: [
              {
                id: EventId.make("ev:revive-msg"),
                type: "message.updated",
                threadId: workerId,
                occurredAt: at(NOW),
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: MessageId.make("msg:revive"),
                  threadId: workerId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "should fail",
                  attachments: [],
                  streaming: false,
                  createdAt: at(NOW),
                  updatedAt: at(NOW),
                },
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(msgErr, PrunedWorkerHistoryError);
        assert.strictEqual(msgErr.threadId, workerId);

        // 2. Disallowed effect on sealed worker fails loudly.
        const effErr = yield* sink
          .writeWithEffects({
            events: [],
            effects: [
              {
                id: "eff:start-turn",
                commandId: CommandId.make("cmd:start-turn"),
                threadId: workerId,
                request: {
                  type: "provider-turn.start",
                  runId,
                },
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(effErr, PrunedWorkerHistoryError);

        // 3. thread.created under sealed ancestor through a deleted tombstone fails loudly.
        const tombstoneId = ThreadId.make("tombstone:mid");
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
          ) VALUES (
            ${tombstoneId}, 'project:seal', 'tombstone', 'codex', 'full-access', 'default',
            NULL, ${OLD}, ${OLD}, NULL, ${OLD},
            ${JSON.stringify(
              makeThreadRecord(tombstoneId, {
                lineage: {
                  parentThreadId: workerId,
                  relationshipToParent: "subagent",
                  rootThreadId: ThreadId.make("parent:root"),
                },
                deletedAt: at(OLD),
              }),
            )}
          )
        `;
        const childUnderTombstoneErr = yield* sink
          .write({
            events: [
              {
                id: EventId.make("ev:child-under-tombstone"),
                type: "thread.created",
                threadId: ThreadId.make("child:revived"),
                occurredAt: at(NOW),
                payload: makeThreadRecord("child:revived", {
                  lineage: {
                    parentThreadId: tombstoneId,
                    relationshipToParent: "subagent",
                    rootThreadId: ThreadId.make("parent:root"),
                  },
                }),
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(childUnderTombstoneErr, PrunedWorkerHistoryError);
        assert.strictEqual(childUnderTombstoneErr.threadId, workerId);

        // 4. Zero-event disallowed commitCommand rejects loudly without writing a receipt.
        const zeroCmdId = CommandId.make("cmd:zero-disallowed");
        const zeroErr = yield* sink
          .commitCommand({
            commandId: zeroCmdId,
            threadId: workerId,
            commandType: "thread.stop",
            acceptedAt: at(NOW),
            events: [],
            effects: [],
            allowedOnSealed: false,
          })
          .pipe(Effect.flip);
        assert.instanceOf(zeroErr, PrunedWorkerHistoryError);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(zeroCmdId)));

        // 5. Cross-thread receipt collision on Sealed target still returns PrunedWorkerHistoryError (ahead of !reserved).
        const sharedCmdId = CommandId.make("cmd:cross-thread-collision");
        yield* sink.commitCommand({
          commandId: sharedCmdId,
          threadId: ThreadId.make("parent:root"),
          commandType: "thread.visit",
          acceptedAt: at(NOW),
          events: [],
          effects: [],
          allowedOnSealed: true,
        });
        const collisionErr = yield* sink
          .commitCommand({
            commandId: sharedCmdId,
            threadId: workerId,
            commandType: "message.dispatch",
            acceptedAt: at(NOW),
            events: [],
            effects: [],
            allowedOnSealed: false,
          })
          .pipe(Effect.flip);
        assert.instanceOf(collisionErr, PrunedWorkerHistoryError);

        // 6. run.updated allows ONLY delegatedCompletion disposal diff; mutating status is rejected.
        const currentRun = makeCompletedRun(workerId, runId);
        const badRunErr = yield* sink
          .write({
            events: [
              {
                id: EventId.make("ev:bad-run-update"),
                type: "run.updated",
                threadId: workerId,
                runId,
                occurredAt: at(NOW),
                payload: {
                  ...currentRun,
                  status: "running",
                  delegatedCompletion: {
                    disposition: "disposed",
                    nextGeneration: 1,
                    delivery: null,
                  },
                },
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(badRunErr, PrunedWorkerHistoryError);

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:good-run-disposal"),
              type: "run.updated",
              threadId: workerId,
              runId,
              occurredAt: at(NOW),
              payload: {
                ...currentRun,
                delegatedCompletion: { disposition: "disposed", nextGeneration: 1, delivery: null },
              },
            },
          ],
        });

        // 6b. subagent.updated allows ONLY completionDelivery disposal diff; mutating status is rejected.
        const subagentId = NodeId.make("sub:sealed");
        const currentSubagent: OrchestrationV2Subagent = {
          id: subagentId,
          threadId: workerId,
          runId,
          parentNodeId: NodeId.make("node:root"),
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: codexInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "subtask",
          title: "Subtask",
          model: "gpt-5.1-codex",
          status: "completed",
          result: "done",
          startedAt: at(OLD),
          completedAt: at(OLD),
          updatedAt: at(OLD),
        };
        const subagentJson = encodeSubagentJson(currentSubagent);
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents (
            subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json
          )
          VALUES (${subagentId}, ${workerId}, ${runId}, 'node:root', 'codex', 'app_owned', 'completed', ${OLD}, ${subagentJson})
        `;
        const badSubagentErr = yield* sink
          .write({
            events: [
              {
                id: EventId.make("ev:bad-subagent-update"),
                type: "subagent.updated",
                threadId: workerId,
                occurredAt: at(NOW),
                payload: {
                  ...currentSubagent,
                  status: "running",
                  completionDelivery: { state: "disposed", observedByRunId: null },
                },
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(badSubagentErr, PrunedWorkerHistoryError);

        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:good-subagent-disposal"),
              type: "subagent.updated",
              threadId: workerId,
              occurredAt: at(NOW),
              payload: {
                ...currentSubagent,
                completionDelivery: { state: "disposed", observedByRunId: null },
              },
            },
          ],
        });

        // 7. provider-session.updated allows terminal with empty extensionStatuses, rejects active/non-empty.
        const sessionId = ProviderSessionId.make("sess:sealed");
        const badSessionEvent: OrchestrationV2DomainEvent = {
          id: EventId.make("ev:sess-active"),
          type: "provider-session.updated",
          threadId: workerId,
          occurredAt: at(NOW),
          payload: {
            id: sessionId,
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: codexInstanceId,
            cwd: "/tmp",
            status: "running",
            model: "gpt-5.1-codex",
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: at(NOW),
            updatedAt: at(NOW),
            lastError: null,
          },
        };
        assert.isFalse(isTerminalProviderSessionOnlyReconcile([badSessionEvent]));
        const badSessErr = yield* sink.write({ events: [badSessionEvent] }).pipe(Effect.flip);
        assert.instanceOf(badSessErr, PrunedWorkerHistoryError);

        const terminalSessionEvent: OrchestrationV2DomainEvent = {
          ...badSessionEvent,
          id: EventId.make("ev:sess-stopped"),
          payload: { ...badSessionEvent.payload, status: "stopped" },
        };
        assert.isTrue(isTerminalProviderSessionOnlyReconcile([terminalSessionEvent]));
        yield* sink.write({ events: [terminalSessionEvent] });

        // 8. thread.metadata-updated allows title rename, rejects newly armed titleRegeneration/handoff/limitRecovery.
        const currentThread = makeThreadRecord(workerId);
        yield* sink.write({
          events: [
            {
              id: EventId.make("ev:meta-rename"),
              type: "thread.metadata-updated",
              threadId: workerId,
              occurredAt: at(NOW),
              payload: { ...currentThread, title: "Renamed Worker", updatedAt: at(NOW) },
            },
          ],
        });
        const badMetaErr = yield* sink
          .write({
            events: [
              {
                id: EventId.make("ev:meta-regen"),
                type: "thread.metadata-updated",
                threadId: workerId,
                occurredAt: at(NOW),
                payload: {
                  ...currentThread,
                  title: "Renamed Worker",
                  titleRegeneration: {
                    requestId: CommandId.make("cmd:regen"),
                    startedAt: at(NOW),
                  },
                  updatedAt: at(NOW),
                },
              },
            ],
          })
          .pipe(Effect.flip);
        assert.instanceOf(badMetaErr, PrunedWorkerHistoryError);

        // 9. commitRejectedCommand throws PrunedWorkerHistoryError (no receipt) unless earlierLifecycleRefusal=true or concurrently deleted.
        const rejNoReceiptId = CommandId.make("cmd:rej-sealed");
        const rejErr = yield* sink
          .commitRejectedCommand({
            commandId: rejNoReceiptId,
            threadId: workerId,
            commandType: "message.dispatch",
            rejectedAt: at(NOW),
            error: "some content error",
            allowedOnSealed: false,
            earlierLifecycleRefusal: false,
          })
          .pipe(Effect.flip);
        assert.instanceOf(rejErr, PrunedWorkerHistoryError);
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(rejNoReceiptId)));

        const rejLifecycleId = CommandId.make("cmd:rej-lifecycle");
        const lifecycleReceipt = yield* sink.commitRejectedCommand({
          commandId: rejLifecycleId,
          threadId: workerId,
          commandType: "message.dispatch",
          rejectedAt: at(NOW),
          error: "archived",
          allowedOnSealed: false,
          earlierLifecycleRefusal: true,
        });
        assert.strictEqual(lifecycleReceipt.status, "rejected");

        // 10. Soft-deleting a sealed worker succeeds AND preserves its seal in fork_pruned_worker_threads.
        yield* sink.commitCommand({
          commandId: CommandId.make("cmd:soft-delete-sealed"),
          threadId: workerId,
          commandType: "thread.delete",
          acceptedAt: at(NOW),
          allowedOnSealed: true,
          events: [
            {
              id: EventId.make("ev:delete-sealed"),
              type: "thread.deleted",
              threadId: workerId,
              occurredAt: at(NOW),
              payload: {
                ...currentThread,
                title: "Renamed Worker",
                deletedAt: at(NOW),
                updatedAt: at(NOW),
              },
            },
          ],
          effects: [],
        });
        assert.isNotNull(yield* getPrunedWorkerRecord(sql, workerId));

        // 11. Forking a soft-deleted+sealed source returns deleted-source refusal ahead of Sealed.
        const forkRes = yield* sink.commitCommand({
          commandId: CommandId.make("cmd:fork-deleted-sealed"),
          threadId: ThreadId.make("fork:target"),
          targetThreadIds: [ThreadId.make("fork:target"), workerId],
          commandType: "thread.fork",
          acceptedAt: at(NOW),
          allowedOnSealed: false,
          effects: [],
          events: [
            {
              id: EventId.make("ev:fork-deleted-sealed"),
              type: "thread.created",
              threadId: ThreadId.make("fork:target"),
              occurredAt: at(NOW),
              payload: makeThreadRecord("fork:target", {
                forkedFrom: { type: "run", threadId: workerId, runId },
              }),
            },
          ],
        });
        assert.strictEqual(forkRes.receipt.status, "rejected");
        assert.include(forkRes.receipt.error ?? "", "deleted");
      }).pipe(Effect.provide(makeSinkLayer())),
  );

  it.effect(
    "Orchestrator fails loud on sealed workers, blocks pre-seal receipt replay, allows benign lifecycle, and keeps archived/deleted ahead of Sealed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const sql = yield* SqlClient.SqlClient;

        // Seed worker + record a pre-seal accepted receipt (queue.resume) BEFORE pruning.
        const { workerId, runId } = yield* seedAndSealWorker("worker:orch");
        const preSealResumeId = CommandId.make("cmd:pre-seal-queue-resume");
        yield* receipts.upsert({
          commandId: preSealResumeId,
          threadId: workerId,
          commandType: "queue.resume",
          acceptedAt: at(OLD),
          resultSequence: 1,
          status: "accepted",
          error: null,
        });

        // 1. Replaying pre-seal accepted queue.resume receipt throws OrchestratorWorkerHistoryPrunedError.
        const replayErr = yield* orchestrator
          .dispatch({
            type: "queue.resume",
            commandId: preSealResumeId,
            threadId: workerId,
          })
          .pipe(Effect.flip);
        assert.instanceOf(replayErr, OrchestratorWorkerHistoryPrunedError);
        assert.strictEqual(replayErr.threadId, workerId);

        // 2. Disallowed mutating commands fail with OrchestratorWorkerHistoryPrunedError and write zero receipts.
        const disallowedCommands = [
          {
            type: "message.dispatch" as const,
            commandId: CommandId.make("cmd:sealed-send"),
            threadId: workerId,
            messageId: MessageId.make("msg:sealed-send"),
            text: "continue please",
            attachments: [],
            dispatchMode: { type: "start_immediately" as const },
            createdBy: "user" as const,
            creationSource: "web" as const,
          },
          {
            type: "thread.fork" as const,
            commandId: CommandId.make("cmd:sealed-fork"),
            sourceThreadId: workerId,
            targetThreadId: ThreadId.make("fork:from-sealed"),
            sourcePoint: { type: "run" as const, runId },
            createdBy: "user" as const,
            creationSource: "web" as const,
          },
          {
            type: "provider.switch" as const,
            commandId: CommandId.make("cmd:sealed-switch"),
            threadId: workerId,
            modelSelection: claudeModel,
          },
          {
            type: "thread.model-selection.set" as const,
            commandId: CommandId.make("cmd:sealed-cross-provider"),
            threadId: workerId,
            modelSelection: claudeModel,
          },
          {
            type: "thread.metadata.update" as const,
            commandId: CommandId.make("cmd:sealed-regen-title"),
            threadId: workerId,
            regenerateTitle: true,
          },
          {
            type: "thread.stop" as const,
            commandId: CommandId.make("cmd:sealed-stop"),
            threadId: workerId,
          },
          {
            type: "thread.guest-share.open" as const,
            commandId: CommandId.make("cmd:sealed-share"),
            threadId: workerId,
            shareId: GuestShareId.make("share:sealed"),
            host: "example.t3.codes",
            expiresAt: "2026-11-07T12:00:00.000Z",
          },
        ];

        for (const cmd of disallowedCommands) {
          const err = yield* orchestrator.dispatch(cmd).pipe(Effect.flip);
          assert.instanceOf(err, OrchestratorWorkerHistoryPrunedError, cmd.type);
          assert.isTrue(Option.isNone(yield* receipts.getByCommandId(cmd.commandId)), cmd.type);
        }

        // 3. Benign lifecycle commands succeed on sealed worker.
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("cmd:sealed-rename"),
          threadId: workerId,
          title: "Still Renameable",
        });
        yield* orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("cmd:sealed-same-provider"),
          threadId: workerId,
          modelSelection: { instanceId: codexInstanceId, model: "gpt-6.1" },
        });
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("cmd:sealed-archive"),
          threadId: workerId,
        });

        // 4. Once archived, archived refusal stays AHEAD of Sealed on split sites (e.g. limitRecovery & manualContinuation).
        const archivedLimitErr = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("cmd:archived-sealed-limit"),
            threadId: workerId,
            limitRecovery: {
              runId,
              resetAt: "2026-11-07T12:00:00.000Z",
              autoResume: true,
              snooze: false,
            },
          })
          .pipe(Effect.flip);
        assert.notInstanceOf(archivedLimitErr, OrchestratorWorkerHistoryPrunedError);

        const archivedManualContErr = yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:archived-sealed-manual-cont"),
            threadId: workerId,
            messageId: MessageId.make("msg:archived-cont"),
            text: "resume",
            attachments: [],
            manualContinuationOfRunId: runId,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.flip);
        assert.notInstanceOf(archivedManualContErr, OrchestratorWorkerHistoryPrunedError);

        // Unarchive + delete preserves seal in ledger.
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("cmd:sealed-unarchive"),
          threadId: workerId,
        });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("cmd:sealed-delete"),
          threadId: workerId,
        });
        assert.isNotNull(yield* getPrunedWorkerRecord(sql, workerId));
      }).pipe(Effect.provide(makeOrchestratorTestLayer())),
  );

  it.effect(
    "ScheduledTask transactional guard rejects new/changed/enabled Sealed bindings and running rebinds while allowing unchanged disabled edits",
    () =>
      Effect.gen(function* () {
        const { workerId, parentId } = yield* seedAndSealWorker("worker:sched-gate");
        const sql = yield* SqlClient.SqlClient;

        // 1. New binding to a sealed worker (even disabled) is rejected.
        const newDisabledErr = yield* assertScheduledTaskUpsertAllowed(sql, {
          taskId: ScheduledTaskId.make("task:1"),
          projectId: "project:seal",
          threadId: workerId,
          threadMode: "continue",
          enabled: false,
          unboundThreadId: null,
        }).pipe(Effect.flip);
        assert.include(newDisabledErr, "pruned");

        // 2. Existing disabled schedule bound to sealed worker: unchanged disabled edit is ALLOWED,
        //    but enabling it is REJECTED.
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, last_run_error, run_count
          ) VALUES (
            'task:existing-disabled', 't', 'p', 0, '{"type":"interval","intervalMinutes":60}',
            'project:seal', ${workerId}, 'continue', '{"type":"root"}',
            '{"instanceId":"codex","model":"gpt-5.1-codex"}', 'full-access', 'default',
            'user', 'web', ${OLD}, ${OLD}, NULL, NULL, 'succeeded', NULL, 1
          )
        `;
        yield* assertScheduledTaskUpsertAllowed(sql, {
          taskId: "task:existing-disabled",
          projectId: "project:seal",
          threadId: workerId,
          threadMode: "continue",
          enabled: false,
          unboundThreadId: null,
        });
        const enableErr = yield* assertScheduledTaskUpsertAllowed(sql, {
          taskId: "task:existing-disabled",
          projectId: "project:seal",
          threadId: workerId,
          threadMode: "continue",
          enabled: true,
          unboundThreadId: null,
        }).pipe(Effect.flip);
        assert.include(enableErr, "pruned");

        // 3. Running schedule cannot change thread_id.
        yield* sql`
          INSERT INTO scheduled_tasks (
            task_id, title, prompt, enabled, schedule_json, project_id, thread_id, thread_mode,
            workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
            created_by, creation_source, created_at, updated_at, next_run_at, last_run_at,
            last_run_status, last_run_error, run_count
          ) VALUES (
            'task:running', 't', 'p', 1, '{"type":"interval","intervalMinutes":60}',
            'project:seal', ${parentId}, 'continue', '{"type":"root"}',
            '{"instanceId":"codex","model":"gpt-5.1-codex"}', 'full-access', 'default',
            'user', 'web', ${OLD}, ${OLD}, NULL, ${NOW}, 'running', NULL, 1
          )
        `;
        const runningRebindErr = yield* assertScheduledTaskUpsertAllowed(sql, {
          taskId: "task:running",
          projectId: "project:seal",
          threadId: null,
          threadMode: "new_thread",
          enabled: true,
          unboundThreadId: parentId,
        }).pipe(Effect.flip);
        assert.include(runningRebindErr, "running");
      }).pipe(Effect.provide(makeSinkLayer())),
  );

  it.effect(
    "ThreadMessageIntake pre-check & error mappings keep deleted/archived ahead of Sealed and map cleanly",
    () =>
      Effect.gen(function* () {
        const { workerId } = yield* seedAndSealWorker("worker:intake");
        const sql = yield* SqlClient.SqlClient;

        // Pre-check rejects live sealed worker before attachments.
        const err = yield* checkSealedBeforeAttachments(workerId).pipe(Effect.flip);
        assert.instanceOf(err, OrchestratorWorkerHistoryPrunedError);
        assert.isTrue(ThreadMessageIntake.dispatchWasNotAccepted(err));

        // MCP dispatchFailure maps OrchestratorWorkerHistoryPrunedError to invalid_request with message.
        const mcpFailure = McpThreadAccess.dispatchFailure(err);
        assert.strictEqual(mcpFailure.code, "invalid_request");
        assert.strictEqual(mcpFailure.message, err.message);

        // GuestShareCreateError supports worker_history_pruned reason.
        const guestErr = new GuestShareCreateError({ reason: "worker_history_pruned" });
        assert.include(guestErr.message, "pruned");

        // idleOnly=true skips pre-check so idleOnly stays ahead of Sealed.
        yield* checkSealedBeforeAttachments(workerId, true);

        // Archived worker skips pre-check so archived stays ahead of Sealed.
        yield* sql`
          UPDATE orchestration_v2_projection_threads
          SET archived_at = ${NOW}
          WHERE thread_id = ${workerId}
        `;
        yield* checkSealedBeforeAttachments(workerId);

        // Pure command classifier covers model-selection same vs cross provider.
        assert.isTrue(
          isAllowedOnSealedThread(
            {
              type: "thread.model-selection.set",
              commandId: CommandId.make("c1"),
              threadId: workerId,
              modelSelection: codexModel,
            },
            { providerInstanceId: codexInstanceId },
          ),
        );
        assert.isFalse(
          isAllowedOnSealedThread(
            {
              type: "thread.model-selection.set",
              commandId: CommandId.make("c2"),
              threadId: workerId,
              modelSelection: claudeModel,
            },
            { providerInstanceId: codexInstanceId },
          ),
        );
      }).pipe(Effect.provide(makeSinkLayer())),
  );
});
