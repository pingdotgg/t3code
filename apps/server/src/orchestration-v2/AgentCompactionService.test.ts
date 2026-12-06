import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  EventId,
  EnvironmentId,
  CheckpointScopeId,
  CheckpointId,
  NodeId,
  TurnItemId,
  ProviderTurnId,
  type ChatAttachment,
  idleCompactionOf,
  type ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { vi, describe } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as TestClock from "effect/testing/TestClock";
import * as Ref from "effect/Ref";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Settings from "../serverSettings.ts";
import { CODEX_DRIVER_KIND, CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { EffectOutboxError, EffectOutboxV2 } from "./EffectOutbox.ts";
import { OrchestrationEffectWorkerV2 } from "./EffectWorker.ts";
import { makeCapturingCodexAdapter, type CapturedTurn } from "./testkit/CapturingCodexAdapter.ts";
import { EventSinkV2 } from "./EventSink.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Recovery from "./ProviderRuntimeRecoveryService.ts";
import { layerSingle } from "./ProviderAdapterRegistry.ts";
import * as Harness from "./testkit/ProviderReplayHarness.ts";
import { repeatsAttachmentPrompt } from "./Adapters/promptSuggestion.ts";
import { queuedTurnInput } from "./testkit/fixtures/queued_turn/input.ts";
import { CODEX_MODEL_SELECTION, materializeFixtureInput } from "./testkit/fixtures/shared.ts";

const { instanceId } = CODEX_MODEL_SELECTION;
const registry = Layer.unwrap(
  Effect.map(Ref.make<readonly CapturedTurn[]>([]), (turns) => {
    const adapter = makeCapturingCodexAdapter(turns, {
      modelSelection: CODEX_MODEL_SELECTION,
      response: "",
    });
    const capabilities = {
      ...CodexProviderCapabilitiesV2,
      sessions: {
        ...CodexProviderCapabilitiesV2.sessions,
        supportsMultipleProviderThreadsPerSession: false,
      },
    };
    return layerSingle({
      ...adapter,
      getCapabilities: () => Effect.succeed(capabilities),
      openSession: (input) =>
        adapter.openSession(input).pipe(
          Effect.map((session) => ({
            ...session,
            providerSession: { ...session.providerSession, capabilities },
          })),
        ),
    });
  }),
);
const storeLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provide(Sqlite.layerMemory),
);
const runtime = Harness.layerWithRegistry({ name: "agent-compaction" }, registry, {
  runEffectWorker: false,
});
const layer = Layer.mergeAll(runtime, storeLayer, IdAllocator.layer);
const fixture = Effect.fn("test.compaction.fixture")(function* (name: string, delegated = false) {
  const app = yield* OrchestratorV2;
  const sink = yield* EventSinkV2;
  const now = yield* DateTime.now;
  const { commands, projectionThreadIds } = yield* materializeFixtureInput({
    scenario: name,
    driver: CODEX_DRIVER_KIND,
    modelSelection: CODEX_MODEL_SELECTION,
    fixtureInput: queuedTurnInput(),
  });
  let eventNumber = 0;
  const stamp = (threadId: ThreadId) => ({
    threadId,
    occurredAt: now,
    id: EventId.make(`${name}:${++eventNumber}`),
  });
  const update = (
    run: OrchestrationV2Run,
    status: "running" | "completed" | "failed",
    withoutCheckpoint = false,
  ) =>
    sink.write({
      events: [
        {
          ...stamp(run.threadId),
          runId: run.id,
          type: "run.updated",
          payload: {
            ...run,
            status,
            startedAt: now,
            checkpointId:
              status === "completed" && !withoutCheckpoint ? CheckpointId.make(run.id) : null,
            completedAt: status === "running" ? null : now,
          },
        },
      ],
    });
  yield* app.dispatch(commands[0]!);
  yield* app.dispatch(commands[1]!);
  const parentId = projectionThreadIds[0]!;
  let first = (yield* app.getThreadProjection(parentId)).runs[0]!;
  const compact = (threadId: ThreadId, continuationPrompt?: string) =>
    app.agentCompact({ threadId, providerInstanceId: instanceId }, { continuationPrompt });
  const manager = yield* ProviderSessionManagerV2;
  const open = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const p = yield* app.getThreadProjection(threadId);
      return yield* manager.open({
        threadId,
        providerSessionId: p.providerThreads[0]!.providerSessionId!,
        modelSelection: CODEX_MODEL_SELECTION,
        runtimePolicy: {
          cwd: process.cwd(),
          runtimeMode: "full-access",
          interactionMode: "default",
        },
      });
    });
  yield* open(parentId);
  const delegate = app.dispatch({
    type: "delegated_task.request",
    parentThreadId: parentId,
    parentRunId: first.id,
    parentNodeId: first.rootNodeId!,
    task: "Work",
    commandId: CommandId.make(name),
    modelSelection: CODEX_MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "agent",
    creationSource: "mcp",
  });
  if (delegated) {
    yield* update(first, "running");
    yield* delegate;
    const task = (yield* app.getThreadProjection(parentId)).subagents[0]!;
    assert.include(yield* compact(parentId), { blockedReason: "active_subagent" });
    first = (yield* app.getThreadProjection(task.childThreadId!)).runs[0]!;
  }
  const threadId = first.threadId;
  const session = yield* open(threadId);
  const read = app.getThreadProjection(threadId);
  const correction = commands[2]!;
  assert(correction.type === "message.dispatch");
  const send = app.dispatch({ ...correction, threadId });
  yield* update(first, "running");
  const request = (prompt?: string) => compact(threadId, prompt);
  const waitRun = (
    type: "run.created" | "run.updated",
    matches: (run: OrchestrationV2Run) => boolean,
  ) =>
    sink.stream({ threadId }).pipe(
      Stream.map((row) => row.event),
      Stream.filter((event) => event.type === "run.created" || event.type === "run.updated"),
      Stream.filter((event) => event.type === type && matches(event.payload)),
      Stream.runHead,
      Effect.map((event) => Option.getOrThrow(event).payload),
    );
  const next = (owner: OrchestrationV2Run, phase: "compact" | "continue") =>
    waitRun(
      "run.created",
      (run) => run.agentCompactionOwnerRunId === owner.id && run.agentCompactionPhase === phase,
    );
  const ended = (run: OrchestrationV2Run) =>
    waitRun("run.updated", (r) => r.id === run.id && r.status === "completed");
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const event = () => stamp(threadId);
  return {
    app,
    session,
    manager,
    detached: sink
      .stream({ threadId, eventType: "provider-session.detached" })
      .pipe(Stream.runHead),
    parentId,
    delegate,
    threadId,
    read,
    first,
    request,
    next,
    ended,
    waitRun,
    send,
    correction,
    sendText: (
      text: string,
      modelSelection = first.modelSelection,
      attachments: readonly ChatAttachment[] = [],
    ) => app.dispatch({ ...correction, threadId, text, modelSelection, attachments }),
    update,
    event,
    store,
  };
});

describe("agent compaction", () => {
  it.effect.each(["end_of_turn", "continue", "failed compact", "correction"] as const)(
    "delegated %s keeps maintenance out of the task result",
    (mode) =>
      Effect.gen(function* () {
        const t = yield* fixture(mode, true);
        const p = yield* t.read;
        const report = (run: OrchestrationV2Run, text: string) =>
          t.store.apply({
            ...t.event(),
            type: "message.updated",
            payload: {
              ...p.messages[0]!,
              id: MessageId.make(`report:${run.id}`),
              runId: run.id,
              role: "assistant",
              text,
            },
          });
        yield* report(t.first, "Owner report");
        const task = (yield* t.app.getThreadProjection(t.parentId)).subagents[0]!;
        const follow = mode !== "end_of_turn";
        assert.include(yield* t.request("  /compact notes"), {
          blockedReason: "slash_command_continuation",
        });
        const owner = { ...t.first, outputSchema: { type: "object" } };
        const prompt = follow ? "/mnt/d/project resume here" : undefined;
        yield* t.update(owner, "running");
        assert.include(yield* t.request(prompt), {
          accepted: false,
          blockedReason: "pending_structured_output",
        });
        yield* t.update(
          { ...owner, output: { value: {}, submittedAt: DateTime.formatIso(yield* DateTime.now) } },
          "running",
        );
        assert.include(yield* t.request(prompt), {
          accepted: true,
          mode: follow ? "continue" : "end_of_turn",
        });
        assert.include(yield* t.request(), { accepted: true, alreadyPending: true });
        yield* t.update(t.first, "completed");
        assert.equal(
          yield* t.app.checkDelegatedTaskResult(t.threadId, task.id),
          follow ? "pending" : "ready",
        );
        yield* t.app.recoverDelegatedTasks;
        const compact = yield* t.next(t.first, "compact");
        assert.isUndefined(compact.delegatedTaskId);
        const command = (yield* t.read).messages.find((m) => m.id === compact.userMessageId)!;
        assert.isUndefined(idleCompactionOf(command));
        const worker = yield* OrchestrationEffectWorkerV2;
        assert.isTrue(yield* t.manager.isLive(t.session.providerSessionId));
        const maintenance = vi.spyOn(t.session, "compactThread");
        assert.isNotEmpty((yield* t.read).providerSessions);
        if (mode === "failed compact") {
          yield* t.update(compact, "failed");
        } else {
          yield* worker.drain();
          yield* t.ended(compact);
          assert.equal(maintenance.mock.calls.length, 1);
        }
        if (follow)
          assert.equal(yield* t.app.checkDelegatedTaskResult(t.threadId, task.id), "pending");
        yield* worker.drain();
        if (follow) {
          const continuation = yield* t.next(t.first, "continue");
          assert.isUndefined(continuation.delegatedTaskId);
          let lastRun = continuation;
          if (mode === "correction") {
            // A tagged original continuation can be followed by an untagged human correction.
            const tagged = { ...continuation, delegatedTaskId: task.id };
            yield* t.update(tagged, "running");
            yield* t.send;
            const correction = (yield* t.read).runs.find((run) => run.status === "queued")!;
            assert.isUndefined(correction.delegatedTaskId);
            yield* t.update(tagged, "completed");
            lastRun = yield* t.waitRun(
              "run.updated",
              (r) => r.id === correction.id && r.status === "starting",
            );
            assert.equal(yield* t.app.checkDelegatedTaskResult(t.threadId, task.id), "pending");
            yield* report(lastRun, "Corrected report");
          }
          yield* worker.drain();
          yield* t.ended(lastRun);
          assert.equal(
            yield* t.app.checkDelegatedTaskResult(t.threadId, task.id, {
              runId: t.first.id,
              unsettled: true,
            }),
            "changed",
          );
          yield* worker.drain();
        }
        yield* t.app.recoverDelegatedTask(t.threadId);
        assert.equal(
          (yield* t.app.getThreadProjection(t.parentId)).subagents[0]!.result,
          mode === "correction" ? "Corrected report" : "Owner report",
        );
        yield* t.detached;
        assert.isEmpty((yield* t.read).providerSessions);
      }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["same model", "larger model", "compacted", "external"] as const)(
    "the %s turn receives only current, actionable context usage",
    (scenario) =>
      Effect.gen(function* () {
        const t = yield* fixture(scenario);
        const p = yield* t.read;
        const providerThread = p.providerThreads[0]!;
        const now = yield* DateTime.now;
        yield* t.store.apply({
          ...t.event(),
          type: "provider-thread.updated",
          payload: {
            ...providerThread,
            status: "idle",
            nativeThreadRef: {
              driver: providerThread.driver,
              strength: "strong",
              nativeId: `codex:${t.threadId}`,
            },
            contextUsage: { usedTokens: 100_000, maxTokens: 200_000 },
          },
        });
        if (scenario === "compacted")
          yield* t.store.apply({
            ...t.event(),
            type: "turn-item.updated",
            payload: {
              id: TurnItemId.make("completed-compaction"),
              type: "compaction",
              threadId: t.threadId,
              runId: t.first.id,
              nodeId: t.first.rootNodeId,
              providerThreadId: providerThread.id,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              driver: providerThread.driver,
            },
          });
        const start = vi.fn(t.session.startTurn);
        vi.spyOn(t.manager, "open").mockReturnValue(
          Effect.succeed({
            ...t.session,
            startTurn: start,
            exposesT3Mcp: scenario !== "external",
            getModelContextWindow: () => 1_000_000,
          }),
        );
        yield* t.update(t.first, "completed");
        const text = "Inspect the attachment";
        yield* t.sendText(
          text,
          scenario === "larger model"
            ? { ...t.first.modelSelection, model: "larger-window" }
            : t.first.modelSelection,
          [{ id: "notes", name: "notes.txt", type: "file", mimeType: "text/plain", sizeBytes: 5 }],
        );
        const worker = yield* OrchestrationEffectWorkerV2;
        yield* worker.drain();
        const received = start.mock.calls.find(([turn]) => turn.message.text.startsWith(text))?.[0];
        assert.isDefined(received);
        if (scenario === "same model") {
          assert.include(received.message.text, "[T3 context: 50% (100k/200k)");
          assert.isUndefined(received.inlineContextLength);
          assert.isTrue(repeatsAttachmentPrompt(received, text));
        } else assert.equal(received.message.text, text);
      }).pipe(Effect.provide(layer)),
  );

  it.effect("human input resets the two-continuation limit", () =>
    Effect.gen(function* () {
      const t = yield* fixture("chain");
      let owner = t.first;
      for (let count = 0; count < 2; count++) {
        yield* t.update(owner, "running");
        assert.isTrue((yield* t.request("Keep going")).accepted);
        yield* t.update(owner, "completed");
        const compact = yield* t.next(owner, "compact");
        yield* t.update(compact, "completed");
        owner = yield* t.next(owner, "continue");
      }
      yield* t.update(owner, "running");
      assert.include(yield* t.request("Again"), { blockedReason: "continuation_limit" });
      yield* t.send;
      assert.isUndefined((yield* t.read).thread.agentCompactionContinuations);
      assert.include(yield* t.request("Continue corrected work"), {
        accepted: false,
        blockedReason: "human_message_queued",
      });
      const queued = (yield* t.read).runs.find((run) => run.status === "queued")!;
      yield* t.update(owner, "completed");
      const corrected = yield* t.waitRun(
        "run.updated",
        (run) => run.id === queued.id && run.status === "starting",
      );
      yield* t.update(corrected, "running");
      yield* t.store.apply({
        ...t.event(),
        type: "provider-turn.updated",
        runId: corrected.id,
        payload: {
          id: ProviderTurnId.make("corrected-turn"),
          providerThreadId: corrected.providerThreadId!,
          runAttemptId: corrected.activeAttemptId!,
          nodeId: corrected.rootNodeId!,
          ordinal: 1,
          nativeTurnRef: {
            driver: CODEX_DRIVER_KIND,
            nativeId: "corrected",
            strength: "strong",
          },
          status: "running",
          startedAt: yield* DateTime.now,
          completedAt: null,
        },
      });
      assert.isTrue((yield* t.request("Continue corrected work")).accepted);
      assert.include(yield* t.request("Continue corrected work"), {
        accepted: true,
        alreadyPending: true,
      });
      yield* t.app.dispatch({
        ...t.correction,
        commandId: CommandId.make("command:steer-after-compact"),
        messageId: MessageId.make("message:steer-after-compact"),
        threadId: t.threadId,
        text: "Steer mid-turn",
        dispatchMode: { type: "steer_active", targetRunId: corrected.id },
      });
      assert.isUndefined((yield* t.read).thread.pendingAgentCompaction);
      assert.isTrue((yield* t.request("After steer")).accepted);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["human", "snooze", "Stop", "model", "departing", "departed"] as const)(
    "%s during /compact supersedes its continuation",
    (action) =>
      Effect.gen(function* () {
        const t = yield* fixture(action);
        yield* t.request("stale work");
        yield* t.update(t.first, "completed");
        const compact = yield* t.next(t.first, "compact");
        yield* t.update(compact, "running");
        if (action === "human") yield* t.send;
        else if (action === "model")
          yield* t.app.dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make(action),
            threadId: t.threadId,
            modelSelection: { ...compact.modelSelection, model: "new-selection" },
          });
        else if (action === "departing" || action === "departed") {
          const thread = (yield* t.read).thread;
          yield* t.store.apply({
            ...t.event(),
            type: "thread.metadata-updated",
            payload: {
              ...thread,
              handoff: {
                handoffId: "move",
                environmentId: EnvironmentId.make("other"),
                label: "Other",
                ...(action === "departing"
                  ? { state: action, projectId: thread.projectId }
                  : { state: action, threadId: thread.id }),
              },
            },
          });
          assert.include(yield* t.request(), { accepted: false, blockedReason: "no_active_run" });
        } else if (action === "snooze")
          yield* t.app.dispatch({
            type: "thread.snooze",
            threadId: t.threadId,
            commandId: CommandId.make("snooze"),
            snoozedUntil: DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 })),
          });
        else
          yield* t.app.dispatch({
            type: "thread.stop",
            threadId: t.threadId,
            commandId: CommandId.make("late-stop"),
          });
        yield* t.update(compact, "completed");
        yield* t.app.recoverDelegatedTasks;
        const p = yield* t.read;
        if (action === "model") assert.equal(p.thread.modelSelection.model, "new-selection");
        if (action === "snooze") assert.isNotNull(p.thread.snoozedUntil);
        assert.isUndefined(p.thread.pendingAgentCompaction);
        assert.isFalse(p.messages.some((m) => m.text === "stale work"));
      }).pipe(Effect.provide(layer)),
  );

  it.effect("a human restart replaces the running compaction continuation", () =>
    Effect.gen(function* () {
      const t = yield* fixture("restart-continuation");
      yield* t.request("Continue the old prompt");
      yield* t.update(t.first, "completed");
      const compact = yield* t.next(t.first, "compact");
      yield* t.update(compact, "completed");
      const continuation = yield* t.next(t.first, "continue");
      yield* t.update(continuation, "running");
      yield* t.store.apply({
        ...t.event(),
        type: "provider-turn.updated",
        runId: continuation.id,
        payload: {
          id: ProviderTurnId.make("continuation-turn"),
          providerThreadId: continuation.providerThreadId!,
          runAttemptId: continuation.activeAttemptId!,
          nodeId: continuation.rootNodeId!,
          ordinal: 1,
          nativeTurnRef: {
            driver: CODEX_DRIVER_KIND,
            nativeId: "continuation",
            strength: "strong",
          },
          status: "running",
          startedAt: yield* DateTime.now,
          completedAt: null,
        },
      });
      const start = vi.spyOn(t.session, "startTurn");
      yield* t.app.dispatch({
        ...t.correction,
        threadId: t.threadId,
        text: "Use the replacement prompt",
        dispatchMode: { type: "restart_active", targetRunId: continuation.id },
      });
      yield* (yield* OrchestrationEffectWorkerV2).drain();
      assert.deepEqual(
        start.mock.calls.map(([turn]) => turn.message.text),
        ["Use the replacement prompt"],
      );
      yield* t.ended(continuation);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a human message during session open supersedes an automatic phase", () =>
    Effect.gen(function* () {
      const t = yield* fixture("superseded-open");
      yield* t.request();
      yield* t.update(t.first, "completed");
      const compact = yield* t.next(t.first, "compact");
      const maintenance = vi.spyOn(t.session, "compactThread");
      vi.spyOn(t.manager, "open").mockReturnValueOnce(
        t.send.pipe(Effect.orDie, Effect.as(t.session)),
      );
      const worker = yield* OrchestrationEffectWorkerV2;
      yield* worker.drain();
      const runs = (yield* t.read).runs;
      assert.equal(runs.find((run) => run.id === compact.id)?.status, "cancelled");
      const human = runs.find((run) => run.ordinal > compact.ordinal)!;
      yield* worker.drain();
      yield* t.ended(human);
      assert.isEmpty(maintenance.mock.calls);
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "a delayed startup scan preserves a live request when restart continuation is disabled",
    () =>
      Effect.gen(function* () {
        const t = yield* fixture("live-after-startup");
        vi.spyOn(t.store, "getRecoveryThreadIds").mockReturnValueOnce(
          Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: t.threadId })),
        );
        yield* t.app.recoverDelegatedTasks;
        assert.isTrue((yield* t.request()).accepted);
        const retry = yield* Deferred.make<void>();
        const read = t.store.getThreadRecords;
        vi.spyOn(t.store, "getThreadRecords").mockImplementation((id, fields, filter) =>
          read(id, fields, filter).pipe(
            Effect.tap(() =>
              filter?.includeLatestExecutedRun ? Deferred.succeed(retry, undefined) : Effect.void,
            ),
          ),
        );
        yield* TestClock.adjust("100 millis");
        yield* Deferred.await(retry);
        assert.include(yield* t.request(), { accepted: true, alreadyPending: true });
        yield* t.update(t.first, "completed");
        yield* t.next(t.first, "compact");
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Harness.layerWithRegistry({ name: "agent-compaction-restart-disabled" }, registry, {
              runEffectWorker: false,
              continueThreadsAfterServerUpdate: false,
            }),
            storeLayer,
            IdAllocator.layer,
          ),
        ),
      ),
  );

  it.effect("drains a send queued by a failed checkpoint lookup after the run already ended", () =>
    Effect.gen(function* () {
      const t = yield* fixture("late-capture-lookup");
      const now = yield* DateTime.now;
      yield* t.store.apply({
        ...t.event(),
        type: "run.updated",
        payload: { ...t.first, status: "completed", startedAt: now, completedAt: now },
      });
      const outbox = yield* EffectOutboxV2;
      vi.spyOn(outbox, "get").mockReturnValueOnce(
        Effect.fail(new EffectOutboxError({ operation: "get" })),
      );
      yield* t.send;
      yield* t.waitRun("run.updated", (r) => r.id !== t.first.id && r.status === "starting");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("drops an exhausted delegated compaction and releases the parent task", () =>
    Effect.gen(function* () {
      const t = yield* fixture("exhausted", true);
      yield* t.request("Finish the report");
      const failed = yield* Deferred.make<void>();
      vi.spyOn(t.store, "hasActiveSubagent").mockReturnValue(
        Deferred.succeed(failed, undefined).pipe(
          Effect.andThen(
            Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: t.threadId })),
          ),
        ),
      );
      yield* t.update(t.first, "completed");
      yield* Deferred.await(failed);
      yield* TestClock.adjust("1 minute");
      yield* t.detached;
      assert.isUndefined((yield* t.read).thread.pendingAgentCompaction);
      assert.equal(
        (yield* t.app.getThreadProjection(t.parentId)).subagents[0]?.status,
        "interrupted",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("recovery waits for checkpoint settlement and redelivers each unaccepted phase", () =>
    Effect.gen(function* () {
      const t = yield* fixture("recovery");
      const outbox = yield* EffectOutboxV2;
      const recovery = yield* Recovery.make.pipe(Effect.provide(Settings.layerTest()));
      yield* t.app.dispatch({
        type: "thread.agent-compaction.set",
        commandId: CommandId.make("persisted-request"),
        threadId: t.threadId,
        ownerRunId: t.first.id,
        pending: {
          ownerRunId: t.first.id,
          modelSelection: t.first.modelSelection,
          providerThreadId: t.first.providerThreadId!,
          providerInstanceId: t.first.providerInstanceId,
          stage: "awaiting_owner_end",
          continuationPrompt: "Resume",
        },
      });
      const runId = t.first.id;
      const capture = `effect:checkpoint.capture:${runId}`;
      yield* outbox.enqueue([
        {
          id: capture,
          threadId: t.threadId,
          commandId: CommandId.make("capture"),
          request: { type: "checkpoint.capture", runId, scopeId: CheckpointScopeId.make("scope") },
        },
      ]);
      yield* t.update(t.first, "completed", true);
      const scan = t.store.getRecoveryThreadIds;
      const retry = yield* Deferred.make<void>();
      const scans = vi.spyOn(t.store, "getRecoveryThreadIds").mockImplementation((kind) => {
        if (kind !== "agent-compactions") return scan(kind);
        if (scans.mock.calls.filter(([k]) => k === kind).length === 1)
          return Effect.fail(
            new ProjectionStore.ProjectionStoreReadError({ threadId: t.threadId }),
          );
        return scan(kind).pipe(Effect.tap(() => Deferred.succeed(retry, undefined)));
      });
      yield* t.app.recoverDelegatedTasks;
      yield* TestClock.adjust("100 millis");
      yield* Deferred.await(retry);
      assert.lengthOf((yield* t.read).runs, 1);
      let claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test" }));
      while (claimed.id !== capture) {
        yield* outbox.succeed({ effectId: claimed.id, workerId: "test" });
        claimed = Option.getOrThrow(yield* outbox.claimNext({ workerId: "test" }));
      }
      const failed = yield* Deferred.make<void>();
      vi.spyOn(t.store, "hasActiveSubagent").mockImplementationOnce((threadId) =>
        Deferred.succeed(failed, undefined).pipe(
          Effect.andThen(Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))),
        ),
      );
      yield* outbox.fail({ effectId: capture, workerId: "test", error: "checkpoint failed" });
      yield* Deferred.await(failed);
      yield* TestClock.adjust("100 millis");
      const compact = yield* t.next(t.first, "compact");
      for (const phase of ["compact", "continue"]) {
        const run = phase === "compact" ? compact : yield* t.next(t.first, "continue");
        yield* recovery.recover;
        assert.lengthOf(
          yield* outbox.listByCommandId(CommandId.make(`command:restart-resend:${run.id}`)),
          1,
        );
        yield* t.update(run, "completed");
      }
      assert.lengthOf((yield* t.read).runs, 3);
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["restart disabled", "queued /clear"] as const)(
    "%s prevents restart from resending unaccepted maintenance",
    (scenario) =>
      Effect.gen(function* () {
        const t = yield* fixture(scenario, true);
        yield* t.request("Finish the task");
        yield* t.update(t.first, "completed");
        const compact = yield* t.next(t.first, "compact");
        const enabled = scenario === "queued /clear";
        if (enabled) yield* t.sendText("/clear");
        const recovery = yield* Recovery.make.pipe(
          Effect.provide(Settings.layerTest({ continueThreadsAfterServerUpdate: enabled })),
        );
        yield* recovery.recover;
        const outbox = yield* EffectOutboxV2;
        assert.isEmpty(
          yield* outbox.listByCommandId(CommandId.make(`command:restart-resend:${compact.id}`)),
        );
        yield* t.app.recoverDelegatedTasks;
        const p = yield* t.read;
        assert.isUndefined(p.thread.pendingAgentCompaction);
        assert.isFalse(p.runs.some((run) => run.agentCompactionPhase === "continue"));
        if (!enabled)
          assert.equal(
            (yield* t.app.getThreadProjection(t.parentId)).subagents[0]!.status,
            "interrupted",
          );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses a session without compactThread or an advertised capability", () =>
    Effect.gen(function* () {
      const t = yield* fixture("unsupported");
      const runtime = t.session;
      const { compactThread: _compact, ...unsupported } = runtime;
      for (const session of [
        unsupported,
        { ...runtime, canCompactThread: () => Effect.succeed(false) },
      ]) {
        vi.spyOn(t.manager, "get").mockReturnValueOnce(Effect.succeedSome(session));
        assert.include(yield* t.request("Continue"), {
          accepted: false,
          blockedReason: "compaction_unsupported",
        });
      }
      assert.isUndefined((yield* t.read).thread.pendingAgentCompaction);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("cancelling a delegated continuation records the owner with Stop", () =>
    Effect.gen(function* () {
      const t = yield* fixture("child-cancel", true);
      const task = (yield* t.app.getThreadProjection(t.parentId)).subagents[0]!;
      assert.isTrue((yield* t.request("Finish the task")).accepted);
      yield* t.update(t.first, "completed");
      const maintenance = yield* t.next(t.first, "compact");
      yield* t.update(maintenance, "running");
      yield* t.app.cancelDelegatedTask({
        parentThreadId: t.parentId,
        taskId: task.id,
        command: {
          type: "thread.stop",
          threadId: t.threadId,
          commandId: CommandId.make("task-cancel"),
        },
        stopDescendants: () => Effect.void,
      });
      yield* t.update(maintenance, "completed");
      yield* t.app.recoverDelegatedTasks;
      const ended = (yield* t.app.getThreadProjection(t.parentId)).subagents[0]!;
      assert.equal(ended.cancelledRunId, t.first.id);
      assert.equal(ended.status, "interrupted");
      assert.isFalse((yield* t.read).runs.some((r) => r.agentCompactionPhase === "continue"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect.each(["native", "background", "delegated"] as const)(
    "%s child blocks both admission and a previously accepted dispatch",
    (kind) =>
      Effect.gen(function* () {
        const t = yield* fixture("native");
        const p = yield* t.read;
        const node = { ...p.nodes[0]!, id: NodeId.make("native-child"), kind: "subagent" as const };
        const child = (status: "running" | "completed") =>
          kind === "background"
            ? t.store.apply({
                ...t.event(),
                type: "provider-thread.updated",
                payload: {
                  ...p.providerThreads[0]!,
                  pendingBackgroundTasks:
                    status === "running" ? [{ taskId: "native-child", kind: "subagent" }] : [],
                },
              })
            : t.store.apply({ ...t.event(), type: "node.updated", payload: { ...node, status } });
        if (kind !== "delegated") {
          if (kind === "background")
            vi.spyOn(t.manager, "get").mockReturnValueOnce(
              Effect.succeedSome({
                ...t.session,
                canCompactThread: () => child("running").pipe(Effect.orDie, Effect.as(true)),
              }),
            );
          else yield* child("running");
          assert.include(yield* t.request(), { blockedReason: "active_subagent" });
          yield* child("completed");
        }
        assert.isTrue((yield* t.request()).accepted);
        yield* kind === "delegated" ? t.delegate : child("running");
        assert.include(yield* t.request(), { blockedReason: "active_subagent" });
        yield* t.update(t.first, "completed", true);
        yield* t.app.recoverDelegatedTasks;
        assert.isUndefined((yield* t.read).thread.pendingAgentCompaction);
        assert.lengthOf((yield* t.read).runs, 1);
      }).pipe(Effect.provide(layer)),
  );
});
