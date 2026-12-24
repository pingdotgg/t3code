import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import {
  makePlacementBook,
  PlacementBookRef,
  releaseDelegateFailure,
} from "../placement/PlacementBook.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };

// Turns run until the test ends them with `terminal` or `fail`.
const turnAdapter = (cwd: string) => {
  const turns: Array<{
    readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
    readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterEvent>;
  }> = [];
  const terminal = (entry: (typeof turns)[number], status: "completed" | "interrupted") =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
      yield* Queue.offer(entry.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: entry.turn.providerThread.id,
          nodeId: entry.turn.rootNodeId,
          runAttemptId: entry.turn.attemptId,
          nativeTurnRef: null,
          ordinal: entry.turn.providerTurnOrdinal,
          status,
          startedAt: now,
          completedAt: now,
        },
      });
      yield* Queue.offer(entry.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: entry.turn.providerThread.id,
        providerTurnId,
        runOrdinal: entry.turn.runOrdinal,
        status,
        failure: null,
        threadDisposition: "reusable",
      });
    });
  const adapter: ProviderAdapter.ProviderAdapter["Service"] = {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (session) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerSession: {
            id: session.providerSessionId,
            driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd,
            model: modelSelection.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: instanceId,
              providerSessionId: session.providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) =>
            Effect.gen(function* () {
              turns.push({ turn, events });
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              });
            }),
          steerTurn: () => Effect.die("unused"),
          interruptTurn: ({ providerTurnId }) =>
            Effect.gen(function* () {
              const entry = turns.find(
                (candidate) =>
                  ProviderTurnId.make(`provider-turn:${candidate.turn.attemptId}`) ===
                  providerTurnId,
              );
              if (entry !== undefined) yield* terminal(entry, "interrupted");
            }),
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  };
  const fail = (entry: (typeof turns)[number], failure: OrchestrationV2ProviderFailure) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
      yield* Queue.offer(entry.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          id: providerTurnId,
          providerThreadId: entry.turn.providerThread.id,
          nodeId: entry.turn.rootNodeId,
          runAttemptId: entry.turn.attemptId,
          nativeTurnRef: null,
          ordinal: entry.turn.providerTurnOrdinal,
          status: "failed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* Queue.offer(entry.events, {
        type: "turn.terminal",
        driver,
        providerThreadId: entry.turn.providerThread.id,
        providerTurnId,
        runOrdinal: entry.turn.runOrdinal,
        failureItemOrdinal: 1,
        status: "failed",
        failure,
        threadDisposition: "reusable",
      });
    });
  return { turns, terminal, fail, adapter };
};

it.effect("a parent hears a profile delegate's usage limit only once placement leaves it", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("thread:delegated-placement-hold-parent");
    const cwd = yield* checkpointWorkspace("delegated-placement-hold");
    const { turns, terminal, fail, adapter } = turnAdapter(cwd);
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-placement-hold" },
      ProviderAdapterRegistry.layerSingle(adapter),
      { runEffectWorker: false },
    );
    const book = makePlacementBook();

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const settle = Effect.gen(function* () {
        for (let attempt = 0; attempt < 5; attempt++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
        }
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentId,
        projectId: ProjectId.make("project:delegated-placement-hold"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("start-parent"),
        threadId: parentId,
        messageId: MessageId.make("message:start-parent"),
        text: "Delegate a review",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* settle;
      const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("delegate"),
        parentThreadId: parentId,
        parentRunId: parentRun.id,
        parentNodeId: parentRun.rootNodeId!,
        task: "Review the change",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const task = (yield* orchestrator.getThreadProjection(parentId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      yield* orchestrator.dispatch({
        type: "thread.tag.set",
        commandId: CommandId.make("tag-child"),
        threadId: childThreadId,
        tag: "placement:review",
        tagged: true,
      });
      yield* terminal(
        turns.find((entry) => entry.turn.threadId === parentId)!,
        "completed",
      );
      yield* settle;

      yield* fail(
        turns.find((entry) => entry.turn.threadId === childThreadId)!,
        {
          class: "usage_limit",
          message: "You've hit your usage limit.",
          code: null,
          retryable: true,
        },
      );
      yield* settle;
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(childRun.status, "failed");
      const held = yield* orchestrator.getThreadProjection(parentId);
      assert.isNull(held.subagents.find((row) => row.id === task.id)?.result ?? null);
      assert.isFalse(
        held.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        "the parent waits while placement moves its delegate",
      );

      const now = DateTime.toEpochMillis(yield* DateTime.now);
      assert.isTrue(
        releaseDelegateFailure(
          book,
          childRun.id,
          DateTime.toEpochMillis(childRun.completedAt!),
          now,
        ),
      );
      yield* orchestrator.recoverDelegatedTask(childThreadId);
      yield* settle;
      const released = yield* orchestrator.getThreadProjection(parentId);
      assert.equal(released.subagents.find((row) => row.id === task.id)?.status, "failed");
      assert.isTrue(
        released.messages.some((message) => message.delegatedCompletion?.taskIds.includes(task.id)),
        "the parent hears the failure placement leaves",
      );
    }).pipe(Effect.provide(layerTest), Effect.provideService(PlacementBookRef, book));
  }),
);
