import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";
import { historyResponseItems } from "@t3tools/provider-core/server/handoffBudget";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  ConversationSummaryId,
  type ChatAttachment,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
} from "@t3tools/contracts";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  ConversationSummaryRuntime,
  type ConversationSummaryRuntimeShape,
} from "../project/conversationSummaries/conversationSummarySchedule.ts";

import {
  ClaudeAgentSdkQueryRunnerError,
  ClaudeAppendSystemPromptFileError,
  ClaudeBackgroundWorkBlocksQueryReplacementError,
  ClaudeProviderCapabilities,
} from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { canReuseCodexContextUsage } from "./Adapters/CodexAdapter.ts";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/adapter";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";
import { userFacingDispatchErrorMessage } from "./UserFacingErrors.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  GROK_MODEL_SELECTION,
} from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const threadId = ThreadId.make("thread:provider-switch");
const projectId = ProjectId.make("project:provider-switch");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const GROK_DRIVER = ProviderDriverKind.make("acp");

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  /** Like an ACP agent restarted under a loaded thread whose native session is gone. */
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  /** Like a replacement runtime whose initialize timed out. */
  readonly failForcedNativeThreadOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly failOpenSession?: boolean;
  readonly holdOpenSession?: Deferred.Deferred<void>;
  /** A tool call the held turn reports running before it holds. */
  readonly heldRunningToolCall?: {
    readonly id: TurnItemId;
    readonly toolName: string;
  };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly dropContinuationMetadata?: boolean;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  /** Like ACP: opening resumes the initial native id, and forcing a new thread restarts the runtime. */
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  // ACP cannot truncate, so its rollback answers with a fresh, empty native session.
  // Claude answers a rewind to the start of a thread with a new provider thread on an empty session.
  readonly rollbackTargets?: Array<ProviderAdapter.ProviderAdapterRollbackTarget>;
  readonly rollback?: "truncates" | "replaces_native_thread" | "replaces_provider_thread";
  readonly beforeForcedNativeThread?: Effect.Effect<void>;
  readonly unloadThread?: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.failOpenSession)
          return yield* new ProviderAdapter.ProviderAdapterOpenSessionError({
            driver: input.driver,
            providerSessionId: sessionInput.providerSessionId,
            cause: "Provider unavailable",
            requiresSignIn: true,
          });
        if (input.holdOpenSession !== undefined) yield* Deferred.await(input.holdOpenSession);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        if (input.closedSessions !== undefined) {
          const closedSessions = input.closedSessions;
          yield* Effect.addFinalizer(() =>
            Ref.update(closedSessions, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        }
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.unloadThread === undefined ? {} : { unloadThread: input.unloadThread }),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_thread, options) =>
                  input.subagentOnlyBackgroundWork && options?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                // Like Claude: native subagents are visible only to the session-wide
                // probe, never to the per-thread roster probe.
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined) {
                yield* Ref.update(input.runtimeStarts, (starts) => [...starts, "replacement"]);
              }
              if (threadInput.forceNewNativeThread && input.beforeForcedNativeThread !== undefined)
                yield* input.beforeForcedNativeThread;
              if (
                threadInput.forceNewNativeThread &&
                input.failForcedNativeThreadOnce !== undefined &&
                (yield* Ref.getAndSet(input.failForcedNativeThreadOnce, false))
              )
                return yield* unimplemented(input.driver, "initialize timed out");
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* unimplemented(input.driver, "simulated native resume failure");
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (left) => Math.max(0, left - 1))) > 0
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ?? new ClaudeBackgroundWorkBlocksQueryReplacementError(),
                });
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turnInput.providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: null,
                      ordinal: turnInput.runOrdinal,
                      status: "running",
                      startedAt,
                      completedAt: null,
                    },
                  });
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver: input.driver,
                    turnItem: {
                      id: input.heldRunningToolCall.id,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnInput.runOrdinal * 100 + 1,
                      status: "running",
                      title: null,
                      startedAt,
                      completedAt: null,
                      updatedAt: startedAt,
                      type: "dynamic_tool",
                      toolName: input.heldRunningToolCall.toolName,
                      input: {},
                    },
                  });
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (
                input.rejectedNativeThreads &&
                input.failedRunOrdinals?.has(turnInput.runOrdinal)
              ) {
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              }
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) || rejectedHistory
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                ...(input.dropContinuationMetadata
                  ? [
                      {
                        type: "provider_thread.updated" as const,
                        driver: input.driver,
                        providerThread: { ...turnInput.providerThread, nativeMetadata: null },
                      },
                    ]
                  : []),
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: terminalStatus,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                      ? { promptDropped: true as const }
                      : {}),
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                    ? { promptDropped: true as const }
                    : {}),
                },
              ];
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    status: "error",
                    updatedAt: eventTime,
                  },
                });
              }
              for (const event of providerEvents) {
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({ providerThread, target }) => {
            input.rollbackTargets?.push(target);
            return input.rollback === undefined
              ? unimplemented(input.driver, "rollbackThread unused in provider switch test")
              : Effect.succeed({
                  providerThread:
                    input.rollback === "truncates" || providerThread.nativeThreadRef === null
                      ? providerThread
                      : {
                          ...providerThread,
                          ...(input.rollback === "replaces_provider_thread"
                            ? {
                                id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                                firstRunOrdinal: null,
                                lastRunOrdinal: null,
                              }
                            : {}),
                          nativeThreadRef: {
                            ...providerThread.nativeThreadRef,
                            nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                          },
                          nativeConversationHeadRef: null,
                        },
                  providerTurns: [],
                  messages: [],
                  runtimeRequests: [],
                });
          },
          forkThread: () =>
            unimplemented(input.driver, "forkThread unused in provider switch test"),
        };
        return runtime;
      }),
  };
}

const waitForIdle = Effect.fn("ProviderSwitchTest.waitForIdle")(function* (
  targetThreadId: ThreadId,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const isIdle = (projection: OrchestrationV2ThreadProjection) =>
    projection.runs.every(
      (run) => !["queued", "starting", "running", "waiting"].includes(run.status),
    );
  const afterSequence = yield* eventSink.latestSequence();
  const current = yield* orchestrator.getThreadProjection(targetThreadId);
  if (isIdle(current)) {
    return current;
  }
  // Projections commit with their events, so each later event is the only time to re-read.
  const [idle] = yield* eventSink.stream({ afterSequence }).pipe(
    Stream.mapEffect(() => orchestrator.getThreadProjection(targetThreadId)),
    Stream.filter(isIdle),
    Stream.take(1),
    Stream.runCollect,
  );
  if (idle === undefined) {
    return yield* Effect.die(
      new Error("Provider switch test event stream ended before the thread went idle"),
    );
  }
  return idle;
});

// Same tag as the adapter's unexported error raised when Claude never answers setMcpServers.
class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  {},
) {}

function failInlineDeliveryWrite(eventSink: EventSink.EventSinkV2Shape) {
  const write = eventSink.write;
  return vi.spyOn(eventSink, "write").mockImplementation((input) =>
    input.events.some(
      (event) =>
        event.type === "context-handoff.updated" && event.payload.delivery?.status === "inline",
    )
      ? Effect.fail(
          new EventSink.EventSinkWriteError({
            eventCount: input.events.length,
            cause: "bookkeeping unavailable",
          }),
        )
      : write(input),
  );
}

describe("orchestration v2 provider switching", () => {
  it.live.each([
    { failOpenSession: true, rollback: "replaces_native_thread", native: false },
    { failOpenSession: false, rollback: "replaces_native_thread", native: false },
    { failOpenSession: false, rollback: "truncates", native: true },
    { failOpenSession: true, rollback: "replaces_provider_thread", native: true },
    { failOpenSession: true, rollback: "truncates", native: true, pendingEditDelivery: true },
    { failOpenSession: true, rollback: "truncates", native: true, slashBeforeEdit: true },
    {
      failOpenSession: false,
      rollback: "replaces_native_thread",
      native: false,
      refuseEdit: true,
    },
  ] as const)(
    "edits the first handoff prompt after a failure (open=$failOpenSession, rollback=$rollback, refuseEdit=$refuseEdit, pendingEditDelivery=$pendingEditDelivery, slashBeforeEdit=$slashBeforeEdit)",
    (scenario) =>
      Effect.gen(function* () {
        const refuseEdit = "refuseEdit" in scenario;
        const pendingEditDelivery = "pendingEditDelivery" in scenario;
        const slashBeforeEdit = "slashBeforeEdit" in scenario;
        const editReply = "The lavender notebook was saved.";
        const name = `failed-predecessor-${scenario.failOpenSession}-${scenario.rollback}-${refuseEdit}-${pendingEditDelivery}-${slashBeforeEdit}`;
        const cwd = yield* checkpointWorkspace(name);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const refuseStarts = yield* Ref.make(0);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const rollbackTargets: Array<ProviderAdapter.ProviderAdapterRollbackTarget> = [];
        const source = scenario.native
          ? CODEX_MODEL_SELECTION
          : {
              ...GROK_MODEL_SELECTION,
              instanceId: ProviderInstanceId.make("acp-source"),
            };
        const target = scenario.native ? CLAUDE_MODEL_SELECTION : GROK_MODEL_SELECTION;
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: source.instanceId,
            driver: scenario.native ? CODEX_DRIVER : GROK_DRIVER,
            capabilities: scenario.native ? CodexProviderCapabilities : AcpProviderCapabilities,
            modelSelection: source,
            responseByRunOrdinal: {},
            capturedTurns,
            failOpenSession: scenario.failOpenSession,
            failedRunOrdinals: new Set([1]),
          }),
          makeTestAdapter({
            instanceId: target.instanceId,
            driver: scenario.native ? CLAUDE_DRIVER : GROK_DRIVER,
            capabilities: scenario.native ? ClaudeProviderCapabilities : AcpProviderCapabilities,
            modelSelection: target,
            responseByRunOrdinal: { 4: editReply },
            ...(pendingEditDelivery ? { nativeThreadGeneration: generation } : {}),
            capturedTurns,
            rollback: scenario.rollback,
            rollbackTargets,
            refuseStarts,
            failResumeOnce,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: name,
            modelSelection: source,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          const send = Effect.fnUntraced(function* (text: string, modelSelection: ModelSelection) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              threadId,
              messageId: MessageId.make(text),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* waitForIdle(threadId);
            yield* worker.drain();
          });
          const original = "retain my blue notebook";
          // Older servers left failed turns without a checkpoint. Preserve that history so
          // the handoff must use the next turn's conversation-only baseline.
          const sink = yield* EventSink.EventSinkV2;
          const write = sink.writeIfRunCurrent;
          const legacy = vi.spyOn(sink, "writeIfRunCurrent").mockImplementation((input) =>
            write({
              ...input,
              effects: (input.effects ?? []).filter(
                (effect) => effect.request.type !== "checkpoint.capture",
              ),
            }),
          );
          yield* send(original, source).pipe(
            Effect.ensuring(Effect.sync(() => legacy.mockRestore())),
          );
          yield* send("original destination", target);
          yield* send("discard later prompt", target);
          const before = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            before.runs.map((run) => run.status),
            ["failed", "completed", "completed"],
          );
          assert.isNull(before.runs[0]!.checkpointId);
          assert.equal(
            before.providerTurns.some(
              (turn) => turn.providerThreadId === before.runs[0]!.providerThreadId,
            ),
            !scenario.failOpenSession,
          );
          const [handoff] = before.contextHandoffs;
          assert.equal(handoff?.targetRunId, before.runs[1]!.id);
          assert.equal(handoff?.delivery?.status, "inline");
          const checkpoint = before.checkpoints.find(
            (record) => record.appRunOrdinal === null && record.ordinalWithinScope === 1,
          )!;
          assert.isTrue(
            projectThreadProjectionForWire(before).checkpoints.find(
              (record) => record.id === checkpoint.id,
            )?.conversationOnly,
          );
          const rollback = (restoreFiles: boolean) =>
            orchestrator.dispatch({
              type: "checkpoint.rollback",
              threadId,
              commandId: CommandId.make(`rewind-${restoreFiles}`),
              checkpointId: checkpoint.id,
              scopeId: checkpoint.scopeId,
              restoreFiles,
            });
          const fs = yield* FileSystem.FileSystem;
          const file = (yield* Path.Path).join(cwd, "README.md");
          yield* fs.writeFileString(file, "keep workspace edits");
          const denied = yield* Effect.flip(rollback(true));
          assert.include(userFacingDispatchErrorMessage(denied), "no file checkpoint");
          yield* rollback(false);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                (event.type === "run.updated" &&
                  event.payload.ordinal === 3 &&
                  event.payload.status === "rolled_back") ||
                (event.type === "thread.metadata-updated" && event.payload.rollbackFailure != null),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          assert.equal(yield* fs.readFileString(file), "keep workspace edits");
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(rollbackTargets, [
            { type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 },
          ]);
          assert.deepEqual(
            after.runs.map((run) => run.status),
            ["failed", "rolled_back", "rolled_back"],
          );
          assert.equal(
            after.providerThreads.find((pt) => pt.id === after.thread.activeProviderThreadId)
              ?.lastRunOrdinal,
            1,
          );
          if (refuseEdit) {
            // The refused edit stays in the conversation; a later fresh session still needs it.
            yield* Ref.set(refuseStarts, 1);
            yield* send("edited destination", target);
            const refused = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(refused.runs.at(-1)?.status, "failed");
            assert.isFalse(
              (yield* Ref.get(capturedTurns)).some((turn) =>
                turn.text.includes("edited destination"),
              ),
            );
            const providerSessionId = refused.providerThreads.find(
              (pt) => pt.id === refused.thread.activeProviderThreadId,
            )?.providerSessionId;
            if (providerSessionId == null) return yield* Effect.die("Expected a provider session.");
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach"),
              threadId,
              providerSessionId,
            });
            yield* worker.drain();
            yield* Ref.set(failResumeOnce, true);
            yield* send("continue after refusal", target);
            const delivered = (yield* Ref.get(capturedTurns)).at(-1)!.text;
            assert.include(delivered, original);
            assert.include(delivered, "edited destination");
            assert.include(delivered, "continue after refusal");
            assert.notInclude(delivered, "discard later prompt");
            return;
          }
          if (slashBeforeEdit) {
            yield* send("/goal", target);
            const afterSlash = yield* orchestrator.getThreadProjection(threadId);
            const slashRun = afterSlash.runs.at(-1)!;
            const slashTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(slashRun.status, "completed");
            assert.equal(slashTurn.text, "/goal");
            assert.isUndefined(
              afterSlash.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery,
            );

            yield* send("edited destination", target);
            yield* send("continue normally", target);
            const turns = yield* Ref.get(capturedTurns);
            const edited = turns.at(-2)!;
            assert.equal(edited.nativeThreadId, slashTurn.nativeThreadId);
            assert.include(edited.text, "edited destination");
            assert.lengthOf(edited.text.split(original), 2);
            assert.notInclude(edited.text, "original destination");
            assert.notInclude(edited.text, "discard later prompt");
            assert.equal(turns.at(-1)!.text, "continue normally");
            assert.equal(turns.at(-1)!.nativeThreadId, edited.nativeThreadId);
            const final = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              final.contextHandoffs.map((record) => record.id),
              [handoff!.id],
            );
            assert.equal(
              final.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery?.status,
              "inline",
            );
            assert.equal(
              final.turnItems.find(
                (item) => item.type === "handoff" && item.contextHandoffId === handoff!.id,
              )?.runId,
              slashRun.id,
            );

            // Editing the prompt that consumed the deferred handoff rolls back to the slash run's checkpoint.
            const slashCheckpoint = final.checkpoints.find(
              (record) => record.appRunOrdinal === slashRun.ordinal && record.status === "ready",
            )!;
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              threadId,
              commandId: CommandId.make("rewind-to-slash"),
              checkpointId: slashCheckpoint.id,
              scopeId: slashCheckpoint.scopeId,
              restoreFiles: false,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === final.runs.at(-1)!.ordinal &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const rewoundToSlash = yield* orchestrator.getThreadProjection(threadId);
            assert.isUndefined(
              rewoundToSlash.contextHandoffs.find((record) => record.id === handoff!.id)?.delivery,
            );

            yield* send("replacement destination", target);
            yield* send("continue after replacement", target);
            const afterReEditTurns = yield* Ref.get(capturedTurns);
            const reEdited = afterReEditTurns.at(-2)!;
            assert.equal(reEdited.nativeThreadId, slashTurn.nativeThreadId);
            assert.include(reEdited.text, "replacement destination");
            assert.lengthOf(reEdited.text.split(original), 2);
            assert.notInclude(reEdited.text, "edited destination");
            assert.notInclude(reEdited.text, "continue normally");
            assert.notInclude(reEdited.text, "original destination");
            assert.notInclude(reEdited.text, "discard later prompt");
            assert.equal(afterReEditTurns.at(-1)!.text, "continue after replacement");
            assert.equal(afterReEditTurns.at(-1)!.nativeThreadId, reEdited.nativeThreadId);
            return;
          }
          if (pendingEditDelivery) {
            const failure = failInlineDeliveryWrite(yield* EventSink.EventSinkV2);
            yield* send("edited destination", target).pipe(
              Effect.ensuring(Effect.sync(() => failure.mockRestore())),
            );
            const completed = yield* orchestrator.getThreadProjection(threadId);
            const edit = completed.runs.at(-1)!;
            const delivery = completed.contextHandoffs.find(
              (record) => record.id === handoff!.id,
            )?.delivery;
            assert.equal(edit.status, "completed");
            assert.equal(delivery?.status, "pending");

            yield* send("recover the conversation", target);
            yield* send("continue normally", target);
            const turns = yield* Ref.get(capturedTurns);
            const recovered = turns.at(-2)!;
            assert.notEqual(recovered.nativeThreadId, delivery!.nativeThreadId);
            for (const kept of [original, "edited destination", editReply]) {
              assert.lengthOf(recovered.text.split(kept), 2, kept);
            }
            assert.include(recovered.text, "recover the conversation");
            assert.notInclude(recovered.text, "original destination");
            assert.notInclude(recovered.text, "discard later prompt");
            assert.equal(turns.at(-1)!.text, "continue normally");
            assert.equal(turns.at(-1)!.nativeThreadId, recovered.nativeThreadId);
            const final = yield* orchestrator.getThreadProjection(threadId);
            assert.equal(
              final.turnItems.find(
                (item) => item.type === "handoff" && item.contextHandoffId === handoff!.id,
              )?.runId,
              edit.id,
            );
            return;
          }
          yield* send("edited destination", target);
          yield* send("continue normally", target);
          const turns = yield* Ref.get(capturedTurns);
          const edited = turns.at(-2)!.text;
          assert.include(edited, "edited destination");
          assert.lengthOf(edited.split(original), 2);
          assert.notInclude(edited, "discard later prompt");
          assert.notInclude(edited, "original destination");
          assert.equal(turns.at(-1)!.text, "continue normally");
          const final = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            final.contextHandoffs.map((record) => record.id),
            [handoff!.id],
          );
          assert.deepEqual(
            final.turnItems.filter((item) => item.type === "handoff").map((item) => item.runId),
            [final.runs[3]!.id],
          );
          const visible = final.visibleTurnItems.map(({ item }) => item);
          const handoffIndex = visible.findIndex((item) => item.type === "handoff");
          assert.isAtLeast(handoffIndex, 0);
          assert.isBelow(
            handoffIndex,
            visible.findIndex(
              (item) => item.runId === final.runs[3]!.id && item.type === "user_message",
            ),
          );
          assert.isFalse(
            final.turnItems.some(
              (item) =>
                item.runId === final.runs[3]!.id &&
                item.type === "user_message" &&
                item.modelSwitch !== undefined,
            ),
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    "compact-native",
    "compact-legacy",
    "large-current-input",
    "screenshot-fallback",
    "screenshot-reported-capacity-native",
    "screenshot-option-change-retry-native",
    "screenshot-exhausted-target-native",
    "screenshot-exhausted-target-fallback",
    "screenshot-exhausted-target-estimate-native",
    "screenshot-exhausted-target-oversized-native",
    "screenshot-exhausted-target-tight-native",
    "screenshot-exhausted-target-background-native",
    "screenshot-exhausted-target-subagent-native",
    "prior-images-reasoning-change-replacement-small-native",
    "imported-prior-images-fallback",
    "prior-images-telemetry-native",
    "prior-images-unsent-native",
    "prior-images-legacy-replacement-native",
    "delivery-write-failure",
  ] as const)("preserves handoffs through %s", (scenario) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`handoff-${scenario}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const reasoningScenario = scenario.includes("reasoning-change");
      const turnUsageScenario = reasoningScenario || scenario.includes("turn-usage");
      const modelScenario =
        scenario.includes("model") || scenario.includes("option-change") || reasoningScenario;
      const failStartOnce = yield* Ref.make(false);
      const failResumeOnce = yield* Ref.make(false);
      const generation = yield* Ref.make(0);
      const pendingBackgroundWork = yield* Ref.make(false);
      const priorImages = scenario.includes("prior-images");
      const exhaustedTarget = scenario.includes("exhausted-target");
      const replaceNative = scenario.includes("replacement");
      const capacityScenario = modelScenario || scenario.includes("reported-capacity");
      const returning =
        scenario === "large-current-input" ||
        scenario.includes("-change-") ||
        priorImages ||
        exhaustedTarget;
      const targetSelection: ModelSelection = !modelScenario
        ? CLAUDE_MODEL_SELECTION
        : {
            ...CLAUDE_MODEL_SELECTION,
            ...(reasoningScenario
              ? { options: [{ id: "reasoningEffort", value: "low" }] }
              : scenario.includes("option-change")
                ? { options: [{ id: "contextWindow", value: "1m" }] }
                : { model: `${CLAUDE_MODEL_SELECTION.model}-large` }),
          };
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Original partial work" },
          capturedTurns,
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: scenario.includes("target-estimate")
            ? { 2: "x".repeat(64_000) }
            : {},
          capturedTurns,
          ...(scenario.includes("retry") || scenario.includes("unsent") ? { failStartOnce } : {}),
          ...(replaceNative ? { failResumeOnce, nativeThreadGeneration: generation } : {}),
          ...(exhaustedTarget ? { nativeThreadGeneration: generation } : {}),
          ...(scenario.includes("target-background") || scenario.includes("target-subagent")
            ? {
                pendingBackgroundWork,
                subagentOnlyBackgroundWork: scenario.includes("target-subagent"),
              }
            : {}),
          ...(scenario.includes("reported-capacity")
            ? { initialContextUsage: { usedTokens: 999_999, maxTokens: 1_000_000 } }
            : {}),
          ...(turnUsageScenario
            ? {
                canReuseContextUsage: canReuseCodexContextUsage,
                tokenUsageByRunOrdinal: {
                  2: {
                    usedTokens: replaceNative ? 30_000 : 37_321,
                    maxTokens: replaceNative
                      ? scenario.includes("small")
                        ? 32_000
                        : 64_000
                      : 258_400,
                  },
                },
              }
            : modelScenario
              ? {
                  getModelContextWindow: (selection: ModelSelection) =>
                    selection.model.endsWith("-large") ||
                    selection.options?.some(
                      (option) => option.id === "contextWindow" && option.value === "1m",
                    )
                      ? 1_000_000
                      : 32_000,
                }
              : scenario === "large-current-input" || priorImages || exhaustedTarget
                ? {
                    getModelContextWindow: () =>
                      scenario.includes("target-tight") ? 18_241 : 32_000,
                  }
                : {}),
          ...(scenario.endsWith("-native") || scenario === "large-current-input"
            ? { injectedHistory }
            : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const screenshot: ChatAttachment = {
          type: "image",
          id: "screenshot",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const screenshots = Array.from(
          {
            length:
              scenario.includes("eight") || capacityScenario
                ? 8
                : scenario.includes("pair")
                  ? 2
                  : 1,
          },
          (_, index) => ({ ...screenshot, id: `screenshot-${index}` }),
        );
        const targetOrdinal = returning ? 4 : 2;
        const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`regression:${ordinal}`),
            threadId,
            messageId: MessageId.make(`regression:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments:
              turnUsageScenario && ordinal === 2
                ? Array.from({ length: 8 }, (_, index) => ({
                    ...screenshot,
                    id: `prior-${index}`,
                  }))
                : turnUsageScenario && ordinal >= targetOrdinal
                  ? [screenshot, { ...screenshot, id: "current-2" }]
                  : scenario.startsWith("screenshot") &&
                      ordinal >= targetOrdinal &&
                      (!exhaustedTarget || ordinal === targetOrdinal)
                    ? screenshots
                    : priorImages && ordinal === (scenario.startsWith("imported") ? 1 : 2)
                      ? [screenshot]
                      : [],
            modelSelection: selection,
            dispatchMode: { type: "start_immediately" },
          });
        const wait = (ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("regression:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Handoff regression",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
        yield* wait(1);
        const spy =
          scenario === "delivery-write-failure" ? failInlineDeliveryWrite(eventSink) : undefined;
        yield* Effect.addFinalizer(() => Effect.sync(() => spy?.mockRestore()));
        const current = scenario.startsWith("compact")
          ? "/compact"
          : scenario.includes("target-oversized")
            ? "x".repeat(40_000)
            : capacityScenario && !turnUsageScenario
              ? "x".repeat(70_000)
              : scenario === "large-current-input"
                ? "x".repeat(9_000)
                : "Continue work";
        if (returning) {
          if (scenario.includes("unsent")) yield* Ref.set(failStartOnce, true);
          yield* dispatch(
            2,
            turnUsageScenario
              ? "x".repeat(27_460)
              : scenario.includes("target-estimate")
                ? "x".repeat(12_000)
                : "Establish target",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2);
          if (exhaustedTarget) {
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          }
          if (exhaustedTarget && !scenario.includes("target-estimate")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("exhausted-target-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          if (modelScenario && !turnUsageScenario) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("old-model-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...target,
                    contextUsage: {
                      usedTokens: 30_000,
                      maxTokens: 32_000,
                      autoCompactThreshold: 31_000,
                    },
                  },
                },
              ],
            });
          }
          if (scenario.includes("legacy-replacement")) {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* eventSink.write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          if (scenario.includes("telemetry")) {
            const target = (yield* orchestrator.getThreadProjection(threadId)).providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("compacted-context-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 100, maxTokens: 32_000 } },
                },
              ],
            });
          }
          yield* dispatch(
            3,
            priorImages && !replaceNative
              ? "New source constraint " + "q".repeat(9_000)
              : "New source constraint",
            CODEX_MODEL_SELECTION,
          );
          yield* wait(3);
        }
        if (replaceNative) {
          // Switching back to Codex already released Claude's session.
          yield* Ref.set(failResumeOnce, true);
        }
        if (scenario.includes("retry")) yield* Ref.set(failStartOnce, true);
        if (scenario.includes("target-background") || scenario.includes("target-subagent"))
          yield* Ref.set(pendingBackgroundWork, true);
        yield* dispatch(targetOrdinal, current, targetSelection);
        yield* wait(targetOrdinal);
        if (scenario.includes("retry")) {
          const failed = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(failed.runs.at(-1)?.status, "failed");
          const failedUsage = failed.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!.contextUsage;
          if (reasoningScenario || scenario.includes("turn-usage")) {
            assert.deepEqual(failedUsage, { usedTokens: 37_321, maxTokens: 258_400 });
          } else {
            assert.deepEqual(failedUsage, { usedTokens: 30_000, maxTokens: 1_000_000 });
          }
          if (reasoningScenario) {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("detach-before-reasoning-retry"),
              threadId,
              providerSessionId: target.providerSessionId!,
            });
            yield* worker.drain();
          }
          yield* dispatch(targetOrdinal + 1, current, targetSelection);
          yield* wait(targetOrdinal + 1);
        }
        if (reasoningScenario && replaceNative) {
          const replaced = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            replaced.runs.at(-1)?.status,
            scenario.includes("small") ? "failed" : "completed",
          );
          const target = replaced.providerThreads.find(
            (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          assert.isNull(target.contextUsage);
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.driver,
            scenario.includes("small") ? CODEX_DRIVER : CLAUDE_DRIVER,
          );
          return;
        }
        if (replaceNative) {
          if (scenario.includes("legacy-replacement")) {
            const recovered = yield* orchestrator.getThreadProjection(threadId);
            const handoff = recovered.contextHandoffs.at(-1)!;
            const { history: _history, ...legacyHandoff } = handoff;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("legacy-replacement-handoff"),
                  type: "context-handoff.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: {
                    ...legacyHandoff,
                    delivery: {
                      nativeThreadId: handoff.delivery!.nativeThreadId,
                      status: handoff.delivery!.status,
                      itemIds: [],
                    },
                  },
                },
              ],
            });
          }
          yield* dispatch(
            targetOrdinal + 1,
            "Continue after native replacement",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 1);
          yield* dispatch(
            targetOrdinal + 2,
            "Another source constraint " + "q".repeat(9_000),
            CODEX_MODEL_SELECTION,
          );
          yield* wait(targetOrdinal + 2);
          yield* dispatch(targetOrdinal + 3, current, CLAUDE_MODEL_SELECTION);
          yield* wait(targetOrdinal + 3);
        }
        const projection = yield* orchestrator.getThreadProjection(threadId);
        if (
          scenario.includes("target-oversized") ||
          scenario.includes("target-tight") ||
          scenario.includes("target-background") ||
          scenario.includes("target-subagent")
        ) {
          assert.equal(projection.runs.at(-1)?.status, "failed");
          assert.equal(yield* Ref.get(generation), 1);
          assert.equal(projection.messages.at(-1)!.text, current);
          assert.deepEqual(projection.messages.at(-1)!.attachments, screenshots);
          if (scenario.includes("target-background") || scenario.includes("target-subagent")) {
            assert.isTrue(yield* Ref.get(pendingBackgroundWork));
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "The target provider still has background work running. Wait for it to finish or stop it before retrying the handoff.",
            );
          }
          return;
        }
        // A session that cannot take injected history has nothing native to compact yet.
        assert.equal(
          projection.runs.at(-1)?.status,
          scenario === "compact-legacy" ? "failed" : "completed",
        );
        if (exhaustedTarget) {
          assert.equal(yield* Ref.get(generation), 2);
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.driver === CLAUDE_DRIVER,
          );
          assert.notEqual(turns[0]!.nativeThreadId, turns[1]!.nativeThreadId);
          const latestRun = projection.runs.at(-1)!;
          assert.equal(
            projection.attempts.find((attempt) => attempt.id === latestRun.activeAttemptId)!
              .nativeThreadId,
            turns[1]!.nativeThreadId,
          );
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : turns[1]!.text;
          assert.include(context, "Original request with constraints");
          assert.include(context, "Original partial work");
          assert.include(context, "New source constraint");
          assert.include(turns[1]!.text, current);
          assert.deepEqual(turns[1]!.attachments, screenshots);
          const historyBeforeFollowup = yield* Ref.get(injectedHistory);
          yield* dispatch(5, "Continue after automatic recovery", CLAUDE_MODEL_SELECTION);
          yield* wait(5);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "completed",
          );
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Continue after automatic recovery",
          );
          assert.deepEqual(yield* Ref.get(injectedHistory), historyBeforeFollowup);
          if (scenario.includes("target-estimate")) {
            yield* dispatch(6, "Another source turn", CODEX_MODEL_SELECTION);
            yield* wait(6);
            yield* dispatch(7, "Return after recovery", CLAUDE_MODEL_SELECTION);
            yield* wait(7);
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
            assert.equal(yield* Ref.get(generation), 2);
          }
          return;
        }
        if (priorImages) {
          const handoff = projection.contextHandoffs.at(-1)!;
          const context = scenario.endsWith("-native")
            ? yield* encodeJson(yield* Ref.get(injectedHistory))
            : (yield* Ref.get(capturedTurns)).at(-1)!.text;
          const shouldFit =
            turnUsageScenario ||
            scenario.startsWith("imported") ||
            scenario.includes("telemetry") ||
            scenario.includes("unsent") ||
            replaceNative;
          const sourceText =
            `${replaceNative ? "Another" : "New"} source constraint ` + "q".repeat(9_000);
          const sourceItem = projection.turnItems.find(
            (item) => item.type === "user_message" && item.text === sourceText,
          )!;
          assert.isDefined(sourceItem);
          if (shouldFit) {
            assert.include(context, sourceText);
            assert.include(
              projection.contextHandoffs
                .filter(
                  (record) =>
                    record.targetRunId ===
                    (scenario.includes("retry")
                      ? projection.runs.find((run) => run.ordinal === targetOrdinal)!.id
                      : projection.runs.at(-1)!.id),
                )
                .flatMap((record) => record.delivery?.itemIds ?? []),
              sourceItem.id,
            );
          } else {
            assert.notInclude(context, "q".repeat(9_000));
            assert.isAbove(handoff.delivery!.omittedItemIds!.length, 0);
          }
          const latestRun = projection.runs.at(-1)!;
          const latestAttempt = projection.attempts.find(
            (attempt) => attempt.id === latestRun.activeAttemptId,
          )!;
          const target = projection.providerThreads.find(
            (thread) => thread.id === latestAttempt.providerThreadId,
          )!;
          assert.equal(latestAttempt.nativeThreadId, target.nativeThreadRef!.nativeId);
          if (turnUsageScenario) {
            if (replaceNative) assert.isNull(target.contextUsage);
            else assert.deepEqual(target.contextUsage, { usedTokens: 37_321, maxTokens: 258_400 });
            assert.lengthOf((yield* Ref.get(capturedTurns)).at(-1)!.attachments, 2);
          }
          if (replaceNative) assert.equal(yield* Ref.get(generation), 2);
          return;
        }
        const handoff = projection.contextHandoffs.at(-1)!;
        if (scenario.startsWith("screenshot")) {
          assert.deepEqual((yield* Ref.get(capturedTurns)).at(-1)!.attachments, screenshots);
        }
        if (scenario === "compact-legacy") {
          const { history: _history, ...legacyHandoff } = handoff;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make("legacy-handoff-shape"),
                type: "context-handoff.updated",
                threadId,
                runId: handoff.targetRunId,
                occurredAt: yield* DateTime.now,
                payload: {
                  ...legacyHandoff,
                  summaryText: "User: Original request with constraints",
                },
              },
            ],
          });
          assert.isUndefined(handoff.delivery);
          yield* dispatch(3, "Continue after compact", CLAUDE_MODEL_SELECTION);
          yield* wait(3);
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.at(-1)?.delivery
              ?.status,
            "inline",
          );
        } else if (
          scenario === "delivery-write-failure" ||
          (scenario.startsWith("screenshot") && scenario.endsWith("fallback"))
        ) {
          assert.equal(
            handoff.delivery?.status,
            scenario.startsWith("screenshot") ? "inline" : "pending",
          );
          assert.include(
            (yield* Ref.get(capturedTurns)).at(-1)!.text,
            "Original request with constraints",
          );
        } else {
          assert.equal(handoff.delivery?.status, "injected");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, current);
          assert.include(
            yield* encodeJson(yield* Ref.get(injectedHistory)),
            "Original request with constraints",
          );
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${scenario}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );
  it.live.each([
    "turn-start",
    "injection",
    "large-missed-request",
    "exhausted-target-retry",
  ] as const)(
    "recovers %s failure without duplicating history in the same native thread",
    (failure) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`handoff-retry-${failure}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const failOnce = yield* Ref.make(true);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "Original partial work" },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            getModelContextWindow: () => 32_000,
            ...(failure !== "injection"
              ? { failStartOnce: failOnce }
              : { failInjectionOnce: failOnce }),
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (ordinal: number, text: string, selection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`retry:${ordinal}`),
              threadId,
              messageId: MessageId.make(`retry:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const wait = (ordinal: number, status: "failed" | "completed") =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
              Effect.andThen(
                Effect.gen(function* () {
                  assert.equal(
                    (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
                    status,
                  );
                }),
              ),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("retry:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Handoff retry",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* dispatch(1, "Original request with constraints", CODEX_MODEL_SELECTION);
          yield* wait(1, "completed");
          yield* dispatch(
            2,
            failure === "large-missed-request" ? "x".repeat(7_000) : "First target request",
            CLAUDE_MODEL_SELECTION,
          );
          yield* wait(2, "failed");
          const failed = yield* orchestrator.getThreadProjection(threadId);
          const failedHandoff = failed.contextHandoffs.at(-1)!;
          assert.equal(
            failedHandoff.delivery?.status,
            failure !== "injection" ? "injected" : "pending",
          );
          const historyBeforeRetry = (yield* Ref.get(injectedHistory)).length;
          if (failure === "exhausted-target-retry") {
            const target = failed.providerThreads.find(
              (thread) => thread.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            )!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("exhausted-retry-usage"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: yield* DateTime.now,
                  payload: { ...target, contextUsage: { usedTokens: 30_000, maxTokens: 32_000 } },
                },
              ],
            });
          }
          const retryText =
            failure === "large-missed-request" ? "y".repeat(10_000) : "Retry target request";
          yield* dispatch(3, retryText, CLAUDE_MODEL_SELECTION);
          yield* wait(3, "completed");
          const retried = yield* orchestrator.getThreadProjection(threadId);
          const lastTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.equal(lastTurn.text, retryText);
          if (failure !== "injection" && failure !== "exhausted-target-retry") {
            const delta = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            if (failure === "large-missed-request") {
              assert.include(delta, "omitted 1 item.");
              const missedRequest = retried.turnItems.find(
                (item) => item.type === "user_message" && item.text === "x".repeat(7_000),
              )!;
              const delivery = retried.contextHandoffs.at(-1)!.delivery!;
              assert.include(delivery.omittedItemIds ?? [], missedRequest.id);
              assert.notInclude(delivery.itemIds, missedRequest.id);
            } else assert.include(delta, "First target request");
            assert.notInclude(delta, "Original request with constraints");
            assert.notInclude(delta, "Original partial work");
            assert.equal(yield* Ref.get(generation), 1);
          } else {
            assert.equal(yield* Ref.get(generation), 2);
            assert.notEqual(
              retried.contextHandoffs.at(-1)?.delivery?.nativeThreadId,
              failedHandoff.delivery?.nativeThreadId,
            );
            const newHistory = yield* encodeJson(
              (yield* Ref.get(injectedHistory)).slice(historyBeforeRetry),
            );
            assert.include(newHistory, "Original request with constraints");
            assert.include(newHistory, "Original partial work");
            assert.notInclude(newHistory, "Retry target request");
          }
          const beforeFollowup = yield* Ref.get(injectedHistory);
          const followup = "z".repeat(6_000);
          yield* dispatch(4, followup, CLAUDE_MODEL_SELECTION);
          yield* wait(4, "completed");
          assert.equal((yield* Ref.get(capturedTurns)).at(-1)!.text, followup);
          assert.deepEqual(yield* Ref.get(injectedHistory), beforeFollowup);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).contextHandoffs.length,
            retried.contextHandoffs.length,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `handoff-retry-${failure}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  const importedNativeSessionScenario = (
    scenario: "first-send" | "after-failed-switch" | "resume-fails",
  ) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`imported-native-session-${scenario}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const claudeOrdinal = scenario === "after-failed-switch" ? 2 : 1;
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { [claudeOrdinal]: "PELICAN" },
          capturedTurns,
          failResume: scenario === "resume-fails",
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          failedRunOrdinals: new Set([1]),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("imported-native:create"),
          threadId,
          projectId,
          createdBy: "system",
          creationSource: "server",
          title: "Imported Claude Code session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        // The rows AgentSessionImporter writes: imported messages without a run,
        // bound to the strong native session they came from.
        const created = yield* orchestrator.getThreadProjection(threadId);
        const at = created.thread.createdAt;
        const providerThread: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("provider-thread:imported-native"),
          driver: CLAUDE_DRIVER,
          providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
          providerSessionId: null,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver: CLAUDE_DRIVER,
            nativeId: "native-session",
            strength: "strong",
          },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: at,
          updatedAt: at,
        };
        const common = {
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          status: "completed" as const,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        };
        yield* (yield* EventSink.EventSinkV2).write({
          events: [
            {
              id: EventId.make("imported-native:thread"),
              type: "thread.metadata-updated",
              threadId,
              providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
              occurredAt: at,
              payload: {
                ...created.thread,
                historyOrigin: "v1_import",
                activeProviderThreadId: providerThread.id,
              },
            },
            {
              id: EventId.make("imported-native:user"),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...common,
                id: TurnItemId.make("imported-native:user"),
                ordinal: 1,
                createdBy: "user",
                creationSource: "server",
                type: "user_message",
                messageId: MessageId.make("imported-native:user"),
                inputIntent: "turn_start",
                text: "Remember the code word PELICAN.",
                attachments: [],
              },
            },
            {
              id: EventId.make("imported-native:assistant"),
              type: "turn-item.updated",
              threadId,
              occurredAt: at,
              payload: {
                ...common,
                id: TurnItemId.make("imported-native:assistant"),
                ordinal: 2,
                type: "assistant_message",
                messageId: MessageId.make("imported-native:assistant"),
                text: "OK",
                streaming: false,
              },
            },
            {
              id: EventId.make("imported-native:provider-thread"),
              type: "provider-thread.updated",
              threadId,
              driver: CLAUDE_DRIVER,
              providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
              occurredAt: at,
              payload: providerThread,
            },
          ],
        });
        const send = (ordinal: number, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`imported-native:${ordinal}`),
              threadId,
              messageId: MessageId.make(`imported-native:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: "What was the code word?",
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
          });
        if (scenario === "after-failed-switch") yield* send(1, CODEX_MODEL_SELECTION);
        yield* send(claudeOrdinal, CLAUDE_MODEL_SELECTION);

        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const claudeTurn = (yield* Ref.get(capturedTurns)).findLast(
          (turn) => turn.driver === CLAUDE_DRIVER,
        );
        const importHandoffTargets = projection.contextHandoffs
          .filter((handoff) => handoff.strategy === "manual_context")
          .map((handoff) => handoff.toProviderThreadId);
        if (scenario === "resume-fails") {
          // The replacement session is empty, so the recovery summary carries the import.
          assert.notEqual(claudeTurn?.nativeThreadId, "native-session");
          assert.deepEqual(
            projection.contextHandoffs.map((handoff) => handoff.strategy),
            ["full_thread_summary"],
          );
          assert.include(claudeTurn?.text ?? "", "Remember the code word PELICAN.");
          return;
        }
        assert.equal(claudeTurn?.nativeThreadId, "native-session");
        assert.notInclude(importHandoffTargets, providerThread.id);
        assert.lengthOf(importHandoffTargets, scenario === "after-failed-switch" ? 1 : 0);
        if (scenario === "first-send") assert.deepEqual(projection.contextHandoffs, []);
        if (scenario === "after-failed-switch") {
          const codexRun = projection.runs[0];
          const handoffItem = projection.turnItems.find(
            (item) => item.type === "handoff" && item.runId === codexRun?.id,
          );
          assert.equal(
            handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
            codexRun?.contextHandoffId,
          );
          assert.equal(handoffItem?.title, "Imported context");
        }
        assert.notInclude(claudeTurn?.text ?? "", "Remember the code word PELICAN.");
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `imported-native-session-${scenario}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    });
  it.live("resumes an imported native session without resending its history", () =>
    importedNativeSessionScenario("first-send"),
  );
  it.live("recovers an imported native session's history when its resume fails", () =>
    importedNativeSessionScenario("resume-fails"),
  );

  it.live.each([
    "live",
    "legacy",
    "raw-error",
    "other-error",
    "repaired-native",
    "background",
  ] as const)("recovers invalid encrypted Codex history on the next prompt: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("codex-rejected-history");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const rejectedNativeThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
        const pendingBackgroundWork = yield* Ref.make(false);
        const code =
          scenario === "raw-error"
            ? "other"
            : scenario === "other-error"
              ? "serverOverloaded"
              : "invalid_encrypted_content";
        const registry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            rejectedNativeThreads,
            pendingBackgroundWork,
            subagentOnlyBackgroundWork: true,
            failedRunOrdinals: new Set([2]),
            failure: makeProviderFailure({
              code,
              message:
                scenario === "raw-error"
                  ? JSON.stringify({
                      error: {
                        code: "invalid_encrypted_content",
                        message: "Encrypted content could not be verified",
                      },
                    })
                  : "Encrypted content could not be verified",
              class: "provider_error",
            }),
            responseByRunOrdinal: { 1: "BASELINE_OK", 3: "RECOVERY_OK", 4: "FOLLOWUP_OK" },
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = Effect.fn("rejectedHistory.dispatch")(function* (
            ordinal: number,
            text: string,
          ) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`rejected:${ordinal}`),
              threadId,
              messageId: MessageId.make(`rejected:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("rejected:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Rejected Codex history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          assert.equal(
            (yield* dispatch(1, "Reply BASELINE_OK; remember the constraint")).runs.at(-1)?.status,
            "completed",
          );
          const failed = yield* dispatch(2, "Continue using encrypted history");
          assert.equal(failed.runs.at(-1)?.status, "failed");
          assert.isTrue(
            failed.turnItems.some((item) => item.type === "error" && item.failure.code === code),
          );
          if (scenario === "legacy") {
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("rejected:detach"),
              threadId,
              providerSessionId: failed.providerThreads[0]!.providerSessionId!,
            });
            yield* worker.drain();
          }
          if (scenario === "legacy") {
            yield* (yield* EventSink.EventSinkV2).write({
              events: failed.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...attempt }, index) => ({
                  id: EventId.make(`rejected:legacy:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: attempt,
                }),
              ),
            });
          }
          if (scenario === "repaired-native") {
            const providerThread = failed.providerThreads[0]!;
            yield* (yield* EventSink.EventSinkV2).write({
              events: [
                {
                  id: EventId.make("rejected:repaired-native"),
                  type: "provider-thread.updated",
                  threadId,
                  occurredAt: failed.thread.createdAt,
                  payload: {
                    ...providerThread,
                    nativeThreadRef: {
                      ...providerThread.nativeThreadRef!,
                      nativeId: "already-repaired",
                    },
                  },
                },
              ],
            });
          }
          if (scenario === "background") yield* Ref.set(pendingBackgroundWork, true);
          const recovered = yield* dispatch(3, "huh");
          if (scenario === "repaired-native") {
            assert.equal(recovered.runs.at(-1)?.status, "completed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(recovered.contextHandoffs, 0);
            return;
          }
          if (scenario === "other-error" || scenario === "background") {
            assert.equal(recovered.runs.at(-1)?.status, "failed");
            assert.equal(yield* Ref.get(generation), 1);
            assert.lengthOf(yield* Ref.get(capturedTurns), scenario === "background" ? 2 : 3);
            if (scenario === "background") {
              yield* Ref.set(pendingBackgroundWork, false);
              assert.equal(
                (yield* dispatch(4, "Continue after the worker finished")).runs.at(-1)?.status,
                "completed",
              );
              assert.equal(yield* Ref.get(generation), 2);
            }
            return;
          }
          assert.equal(recovered.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, 3);
          assert.equal(turns[2]!.text, "huh");
          assert.notEqual(turns[2]!.nativeThreadId, turns[1]!.nativeThreadId);
          assert.equal(turns[2]!.providerThreadId, turns[1]!.providerThreadId);
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          assert.include(history, "remember the constraint");
          assert.include(history, "BASELINE_OK");
          assert.notInclude(history, '"encrypted_content"');
          assert.notInclude(history, "huh");
          assert.isTrue(
            recovered.turnItems.some(
              (item) => item.type === "assistant_message" && item.text === "RECOVERY_OK",
            ),
          );
          const next = yield* dispatch(4, "ok");
          assert.equal(next.runs.at(-1)?.status, "completed");
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns))[3]!.nativeThreadId,
            turns[2]!.nativeThreadId,
          );
          assert.equal(yield* encodeJson(yield* Ref.get(injectedHistory)), history);
          assert.equal(next.contextHandoffs.length, recovered.contextHandoffs.length);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "codex-rejected-history",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              registry,
            ),
          ),
        );
      }),
    ),
  );

  it.live.each(["native", "legacy"] as const)(
    "starts a replacement native thread as new after the resume fallback with %s attempts",
    (attempts) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("resume-fallback-native-turns");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failResumeOnce = yield* Ref.make(false);
        const generation = yield* Ref.make(0);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
            nativeThreadGeneration: generation,
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const runToCompletion = Effect.fn("runToCompletion")(function* (ordinal: number) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`resume-fallback:${ordinal}`),
              threadId,
              messageId: MessageId.make(`resume-fallback:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text: `Request ${ordinal}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" || event.payload.status === "failed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.equal(
              (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
              "completed",
            );
          });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("resume-fallback:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Resume fallback",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* runToCompletion(1);
          const providerThread = (yield* orchestrator.getThreadProjection(
            threadId,
          )).providerThreads.at(0);
          if (providerThread === undefined || providerThread.providerSessionId === null) {
            return yield* Effect.die("Expected a provider session after the first turn.");
          }
          yield* orchestrator.dispatch({
            type: "provider-session.detach",
            commandId: CommandId.make("resume-fallback:detach"),
            threadId,
            providerSessionId: providerThread.providerSessionId,
          });
          yield* worker.drain();
          if (attempts === "legacy") {
            const existing = yield* orchestrator.getThreadProjection(threadId);
            yield* (yield* EventSink.EventSinkV2).write({
              events: existing.attempts.map(
                ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                  id: EventId.make(`resume-fallback-legacy-attempt:${index}`),
                  type: "run-attempt.updated" as const,
                  threadId,
                  occurredAt: existing.thread.createdAt,
                  payload: legacy,
                }),
              ),
            });
          }
          yield* Ref.set(failResumeOnce, true);
          yield* runToCompletion(2);
          yield* runToCompletion(3);

          const turns = yield* Ref.get(capturedTurns);
          assert.equal(turns.length, 3);
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
          assert.isAbove(turns[1]?.providerTurnOrdinal ?? 0, 1);
          assert.isFalse(turns[1]?.nativeThreadHasTurns);
          assert.equal(turns[2]?.nativeThreadId, turns[1]?.nativeThreadId);
          assert.isTrue(turns[2]?.nativeThreadHasTurns);

          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run2 = projection.runs[1]!;
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.targetRunId === run2.id,
          );
          assert.deepEqual(
            projection.turnItems
              .filter((item) => item.runId === run2.id)
              .toSorted((left, right) => left.ordinal - right.ordinal)
              .slice(0, 2)
              .map((item) => (item.type === "handoff" ? item.contextHandoffId : item.type)),
            [handoff?.id, "user_message"],
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "resume-fallback-native-turns",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  const unverifiedReplacementHarness = <A, E, R>(
    name: string,
    adapters: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>,
    body: (helpers: {
      readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
      readonly worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
      readonly dispatchRequest: (
        ordinal: number,
        selection: ModelSelection,
      ) => ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>;
      readonly awaitSettled: (
        ordinal: number,
      ) => Effect.Effect<
        number,
        Orchestrator.OrchestratorV2Error | EffectWorker.OrchestrationEffectWorkerError
      >;
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(name);
        return yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("unverified-replacement:create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Unverified replacement",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          return yield* body({
            orchestrator,
            worker,
            dispatchRequest: (ordinal, selection) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`unverified-replacement:${ordinal}`),
                threadId,
                messageId: MessageId.make(`unverified-replacement:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text: `Request ${ordinal}`,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              }),
            awaitSettled: (ordinal) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" ||
                      event.payload.status === "failed" ||
                      event.payload.status === "interrupted"),
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              ),
          });
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              ProviderAdapterRegistry.layerFromAdapters(adapters),
            ),
          ),
        );
      }),
    );
  // Replacement bookkeeping is a full-thread summary handoff plus a resume-fallback transfer.
  const replacementRecordsFor = (projection: OrchestrationV2ThreadProjection, runId: string) => [
    ...projection.contextHandoffs.filter(
      (handoff) => handoff.targetRunId === runId && handoff.strategy === "full_thread_summary",
    ),
    ...projection.contextTransfers.filter(
      (transfer) =>
        transfer.targetRunId === runId && transfer.id.includes("provider_resume_fallback"),
    ),
  ];

  it.live("fails without retrying when a failed resume's replacement reuses the session", () =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failResumeOnce = yield* Ref.make(false);
      yield* unverifiedReplacementHarness(
        "unverified-replacement-reused-resume",
        [
          // Without a generation every ensureThread returns the same native id, like Muse.
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            failResumeOnce,
          }),
        ],
        ({ orchestrator, worker, dispatchRequest, awaitSettled }) =>
          Effect.gen(function* () {
            yield* dispatchRequest(1, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(1);
            const original = (yield* orchestrator.getThreadProjection(threadId))
              .providerThreads[0]!;
            yield* orchestrator.dispatch({
              type: "provider-session.detach",
              commandId: CommandId.make("unverified-replacement:detach"),
              threadId,
              providerSessionId: original.providerSessionId!,
            });
            yield* worker.drain();
            // Only the first attempt fails to resume; a retry would find the session loaded.
            yield* Ref.set(failResumeOnce, true);
            yield* dispatchRequest(2, CLAUDE_MODEL_SELECTION);
            yield* awaitSettled(2);

            const projection = yield* orchestrator.getThreadProjection(threadId);
            const run2 = projection.runs.at(-1)!;
            assert.equal(run2.status, "failed");
            assert.deepEqual(replacementRecordsFor(projection, run2.id), []);
            const failure = projection.turnItems.findLast((item) => item.type === "error");
            assert.equal(
              failure?.type === "error" ? failure.failure.message : null,
              "claudeAgent provider protocol error: the provider returned its existing session when asked for a fresh one, so the conversation context could not be moved to a new session.",
            );
            assert.equal((yield* Ref.get(capturedTurns)).length, 1);
          }),
      );
    }),
  );

  // regression: #44152 agy lost the trajectory while T3 still held the thread as loaded.
  it.live(
    "recovers in a fresh native session when the turn start finds the native session gone",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const loseNativeSessionOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "lost-native-session-on-start",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilities,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              loseNativeSessionOnce,
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ],
          ({ orchestrator, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* Ref.set(loseNativeSessionOnce, true);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);

              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run2 = projection.runs.at(-1)!;
              const failure = projection.turnItems.findLast((item) => item.type === "error");
              assert.equal(
                run2.status,
                "completed",
                `turn 2 failed: ${failure?.type === "error" ? failure.failure.message : "no error item"}`,
              );
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(turns.length, 2);
              assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
            }),
        );
      }),
  );

  // regression: #46045 the agent's stdout broke during session/load at turn start.
  it.live(
    "recovers in a fresh native session when session/load at turn start fails in transport",
    () =>
      Effect.gen(function* () {
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const loseNativeSessionOnce = yield* Ref.make(false);
        yield* unverifiedReplacementHarness(
          "lost-native-session-transport",
          [
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilities,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: {},
              capturedTurns,
              loseNativeSessionOnce,
              lostNativeSessionCause: new EffectAcpErrors.AcpTransportError({
                detail: "Antigravity sent a protocol line that is too large.",
                cause: new Error("protocol line too large"),
              }),
              nativeThreadGeneration: yield* Ref.make(0),
            }),
          ],
          ({ orchestrator, dispatchRequest, awaitSettled }) =>
            Effect.gen(function* () {
              yield* dispatchRequest(1, GROK_MODEL_SELECTION);
              yield* awaitSettled(1);
              yield* Ref.set(loseNativeSessionOnce, true);
              yield* dispatchRequest(2, GROK_MODEL_SELECTION);
              yield* awaitSettled(2);

              const projection = yield* orchestrator.getThreadProjection(threadId);
              const run2 = projection.runs.at(-1)!;
              const failure = projection.turnItems.findLast((item) => item.type === "error");
              assert.equal(
                run2.status,
                "completed",
                `turn 2 failed: ${failure?.type === "error" ? failure.failure.message : "no error item"}`,
              );
              const turns = yield* Ref.get(capturedTurns);
              assert.equal(turns.length, 2);
              assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
              assert.isNotEmpty(replacementRecordsFor(projection, run2.id));
            }),
        );
      }),
  );

  it.live.each([
    {
      name: "an ACP rollback that starts a fresh agent session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "a native rollback whose next resume fails",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "truncates",
      failResumeAfterRollback: true,
      history: "plain",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      // Pi forks into a new native thread that still holds the kept turns.
      name: "a native rollback that forks a new native thread",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "plain",
      delivers: [],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback where no attempt recorded its native session",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "legacy_all_turns",
      delivers: ["favourite colour is teal"],
      withholds: ["favourite animal is an otter"],
    },
    {
      name: "an ACP rollback of a forked thread to its baseline",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      delivers: ["home town is Oslo"],
      withholds: ["favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "a native rollback of a forked thread to its baseline, then fresh context",
      instanceId: CLAUDE_MODEL_SELECTION.instanceId,
      driver: CLAUDE_DRIVER,
      capabilities: ClaudeProviderCapabilities,
      modelSelection: CLAUDE_MODEL_SELECTION,
      rollback: "replaces_provider_thread",
      failResumeAfterRollback: false,
      history: "forked_to_baseline",
      freshAfterRollback: true,
      delivers: [],
      withholds: ["home town is Oslo", "favourite colour is teal", "favourite animal is an otter"],
    },
    {
      name: "an ACP rollback in a thread restarted with fresh context",
      instanceId: GROK_MODEL_SELECTION.instanceId,
      driver: GROK_DRIVER,
      capabilities: AcpProviderCapabilities,
      modelSelection: GROK_MODEL_SELECTION,
      rollback: "replaces_native_thread",
      failResumeAfterRollback: false,
      history: "after_fresh_context",
      delivers: ["favourite colour is teal"],
      withholds: ["home town is Oslo", "favourite animal is an otter"],
    },
  ] as const)(
    "gives the agent the kept conversation and not the rewound turn after $name",
    (scenario) =>
      Effect.scoped(
        Effect.gen(function* () {
          const name = `rollback-kept-context-${scenario.driver}-${scenario.history}`;
          const cwd = yield* checkpointWorkspace(name);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
          const failResumeOnce = yield* Ref.make(false);
          const nativeThreadGeneration = yield* Ref.make(0);
          const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: scenario.instanceId,
              driver: scenario.driver,
              capabilities: scenario.capabilities,
              modelSelection: scenario.modelSelection,
              responseByRunOrdinal: { 1: "noted", 2: "noted", 3: "noted" },
              capturedTurns,
              injectedHistory,
              failResumeOnce,
              nativeThreadGeneration,
              rollback: scenario.rollback,
              runtimeStarts,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const runToCompletion = Effect.fn("runToCompletion")(function* (
              ordinal: number,
              text: string,
              thread: ThreadId = threadId,
              freshContext = false,
            ) {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`${thread}:${ordinal}`),
                threadId: thread,
                messageId: MessageId.make(`${thread}:${ordinal}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection: scenario.modelSelection,
                ...(freshContext ? { freshContext: true } : {}),
                dispatchMode: { type: "start_immediately" },
              });
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === thread &&
                    event.payload.ordinal === ordinal &&
                    (event.payload.status === "completed" || event.payload.status === "failed"),
                ),
                Stream.runHead,
              );
              yield* worker.drain();
            });
            const createThread = (thread: ThreadId) =>
              orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make(`${thread}:create`),
                threadId: thread,
                projectId,
                createdBy: "user",
                creationSource: "web",
                title: "Edit from here",
                modelSelection: scenario.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
              });
            if (scenario.history === "forked_to_baseline") {
              const sourceThreadId = ThreadId.make(`${name}:source`);
              yield* createThread(sourceThreadId);
              yield* runToCompletion(
                1,
                "My home town is Oslo. Reply with only the word: noted",
                sourceThreadId,
              );
              yield* orchestrator.dispatch({
                type: "thread.fork",
                commandId: CommandId.make(`${name}:fork`),
                sourceThreadId,
                targetThreadId: threadId,
                sourcePoint: {
                  type: "run",
                  runId: (yield* orchestrator.getThreadProjection(sourceThreadId)).runs[0]!.id,
                },
                createdBy: "user",
                creationSource: "web",
              });
            } else {
              yield* createThread(threadId);
            }
            // Runs before a fresh-context run never reach a provider again.
            const first = scenario.history === "after_fresh_context" ? 2 : 1;
            if (first === 2) {
              yield* runToCompletion(1, "My home town is Oslo. Reply with only the word: noted");
            }
            yield* runToCompletion(
              first,
              "My favourite colour is teal. Reply with only the word: noted",
              threadId,
              first === 2,
            );
            yield* runToCompletion(
              first + 1,
              "My favourite animal is an otter. Reply with only the word: noted",
            );
            const beforeRollback = yield* orchestrator.getThreadProjection(threadId);
            if (scenario.history === "legacy_all_turns") {
              yield* (yield* EventSink.EventSinkV2).write({
                events: beforeRollback.attempts.map(
                  ({ nativeThreadId: _nativeThreadId, ...legacy }, index) => ({
                    id: EventId.make(`${name}:legacy-attempt:${index}`),
                    type: "run-attempt.updated" as const,
                    threadId,
                    occurredAt: beforeRollback.thread.createdAt,
                    payload: legacy,
                  }),
                ),
              });
            }
            const keptOrdinal = scenario.history === "forked_to_baseline" ? 0 : first;
            const keptCheckpoint = beforeRollback.checkpoints.find(
              (checkpoint) =>
                (checkpoint.appRunOrdinal ?? 0) === keptOrdinal && checkpoint.status === "ready",
            );
            if (keptCheckpoint === undefined) {
              return yield* Effect.die("Expected a checkpoint after the first turn.");
            }
            yield* orchestrator.dispatch({
              type: "checkpoint.rollback",
              commandId: CommandId.make(`${name}:rollback`),
              threadId,
              scopeId: keptCheckpoint.scopeId,
              checkpointId: keptCheckpoint.id,
              restoreFiles: false,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "run.updated" &&
                    event.payload.ordinal === first + 1 &&
                    event.payload.status === "rolled_back") ||
                  (event.type === "thread.metadata-updated" &&
                    event.payload.rollbackFailure != null),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(threadId)).runs.map((run) => run.status),
              scenario.history === "forked_to_baseline"
                ? ["rolled_back", "rolled_back"]
                : [...(first === 2 ? ["completed"] : []), "completed", "rolled_back"],
            );
            if (scenario.failResumeAfterRollback) {
              const providerSessionId = (yield* orchestrator.getThreadProjection(threadId))
                .providerThreads[0]?.providerSessionId;
              if (providerSessionId == null) {
                return yield* Effect.die("Expected a provider session after the rollback.");
              }
              yield* orchestrator.dispatch({
                type: "provider-session.detach",
                commandId: CommandId.make(`${name}:detach`),
                threadId,
                providerSessionId,
              });
              yield* worker.drain();
              yield* Ref.set(failResumeOnce, true);
            }
            const historyBeforeRun3 = (yield* Ref.get(injectedHistory)).length;
            yield* runToCompletion(
              first + 2,
              "What did I say first?",
              threadId,
              "freshAfterRollback" in scenario,
            );

            const run3 = (yield* Ref.get(capturedTurns)).at(-1);
            const delivered =
              (run3?.text ?? "") +
              (yield* encodeJson((yield* Ref.get(injectedHistory)).slice(historyBeforeRun3)));
            for (const kept of scenario.delivers) {
              assert.include(delivered, kept, "the agent's session lacks this kept turn");
            }
            for (const withheld of scenario.withholds) {
              assert.notInclude(delivered, withheld, "the session holds it or it was rewound");
            }
            if (scenario.name === "an ACP rollback that starts a fresh agent session") {
              assert.notInclude(
                yield* Ref.get(runtimeStarts),
                "replacement",
                "the rollback already opened an empty session, so the next turn reuses it",
              );
              const recoveries = (projection: OrchestrationV2ThreadProjection) =>
                projection.contextHandoffs.filter(
                  (handoff) => handoff.strategy === "full_thread_summary",
                ).length;
              const recoveriesBeforeRun4 = recoveries(
                yield* orchestrator.getThreadProjection(threadId),
              );
              const sessionsBeforeRun4 = yield* Ref.get(nativeThreadGeneration);
              yield* runToCompletion(4, "And what did I say second?");
              assert.strictEqual(
                recoveries(yield* orchestrator.getThreadProjection(threadId)),
                recoveriesBeforeRun4,
                "the recovered session holds the kept turns, so the next turn replays nothing",
              );
              assert.strictEqual(yield* Ref.get(nativeThreadGeneration), sessionsBeforeRun4);
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name,
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live.each([
    ["background work", new ClaudeBackgroundWorkBlocksQueryReplacementError()],
    ["an unreadable append file", new ClaudeAppendSystemPromptFileError({ path: "missing.md" })],
    [
      "an MCP registration timeout",
      new ClaudeAgentSdkQueryRunnerError({
        method: "setMcpServers",
        cause: new ClaudeMcpRegistrationTimeoutError(),
      }),
    ],
    // Claude Code ends the query with "No message found with message.uuid" before the prompt.
    [
      "a resume point Claude rejects",
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_DRIVER,
        detail: "Claude provider query ended before the turn could start.",
      }),
    ],
    // ACP rejects a model it cannot select before sending the prompt.
    [
      "an ACP start that rejected the model",
      new ProviderAdapter.ProviderAdapterTurnStartError({
        driver: GROK_DRIVER,
        threadId,
        providerThreadId: ProviderThreadId.make("provider-thread:acp-refused-start"),
        runId: RunId.make("run:acp-refused-start"),
        refusedBeforePrompt: true,
      }),
    ],
    // Injected history is text only, so a refusal after injection must not settle the image.
    [
      "background work after native history injection",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      true,
    ],
    [
      "background work followed by a lost native session",
      new ClaudeBackgroundWorkBlocksQueryReplacementError(),
      false,
      true,
    ],
  ] as const)("retains missed images after %s", ([, refusalCause, inject, loseSession]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("refused-start-keeps-native");
      const failResumeOnce = yield* Ref.make(false);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const refuseStarts = yield* Ref.make(0);
      const generation = yield* Ref.make(0);
      const registry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          refuseStarts,
          refusalCause,
          failResumeOnce,
          nativeThreadGeneration: generation,
          ...(inject === true ? { injectedHistory } : {}),
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const missedImage: ChatAttachment = {
          type: "image",
          id: "refused-start-image",
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: 100_000,
        };
        const run = Effect.fn("run")(function* (ordinal: number) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`refused-start:${ordinal}`),
            threadId,
            messageId: MessageId.make(`refused-start:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: `Request ${ordinal}`,
            attachments: ordinal === 2 ? [missedImage] : [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "start_immediately" },
          });
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          return (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status;
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("refused-start:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Refused start",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        assert.equal(yield* run(1), "completed");
        yield* Ref.set(refuseStarts, 2);
        assert.equal(yield* run(2), "failed");
        assert.equal(yield* run(3), "failed");
        yield* Ref.set(failResumeOnce, loseSession === true);
        assert.equal(yield* run(4), "completed");

        const turns = yield* Ref.get(capturedTurns);
        assert.equal(turns.length, 2);
        assert.equal(yield* Ref.get(generation), loseSession === true ? 2 : 1);
        if (loseSession !== true) {
          assert.equal(turns[1]?.nativeThreadId, turns[0]?.nativeThreadId);
        }
        const delivered = `${turns[1]?.text}${JSON.stringify(yield* Ref.get(injectedHistory))}`;
        assert.include(delivered, "Request 2");
        assert.include(delivered, "Request 3");
        assert.deepEqual(turns[1]?.attachments, [missedImage]);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "refused-start-keeps-native",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            registry,
          ),
        ),
      );
    }),
  );

  it.live.each(
    (
      [
        ["failed", false, false, false, false],
        ["failed", false, false, false, true],
        ["failed", true, true, true],
        ["interrupted", false, true, false],
        ["interrupted", true, false, true],
        ["cancelled", false, false, false],
        ["cancelled", true, true, false],
      ] as const
    ).map(
      ([status, queued, returning, native, broken]) =>
        [
          `${status}${broken ? " broken" : ""} context ${queued ? "through the queue" : "immediately"} to ${returning ? "a returning" : "a new"} provider via ${native ? "native history" : "text"}`,
          { status, queued, returning, native, broken },
        ] as const,
    ),
  )("hands off %s", ([, { status, queued, returning, native, broken }]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`handoff-${status}-${queued}-${returning}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const sourceOrdinal = returning ? 2 : 1;
      const sourceSelection = returning ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
      const targetSelection = returning ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
      const generation = yield* Ref.make(0);
      const originalPrompt = "Keep the release marker violet and preserve the existing API.";
      const partialResponse = "I checked the API and found the release configuration.";
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(
        (
          [
            [CODEX_MODEL_SELECTION, CODEX_DRIVER, CodexProviderCapabilities],
            [CLAUDE_MODEL_SELECTION, CLAUDE_DRIVER, ClaudeProviderCapabilities],
          ] as const
        ).map(([modelSelection, driver, capabilities]) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver,
            capabilities,
            modelSelection,
            responseByRunOrdinal: { [sourceOrdinal]: partialResponse },
            capturedTurns,
            ...(native && modelSelection.instanceId === targetSelection.instanceId
              ? { injectedHistory }
              : {}),
            ...(modelSelection.instanceId === sourceSelection.instanceId
              ? {
                  failedRunOrdinals: new Set(status === "failed" ? [sourceOrdinal] : []),
                  ...(broken
                    ? {
                        brokenRunOrdinals: new Set([sourceOrdinal]),
                        nativeThreadGeneration: generation,
                      }
                    : {}),
                  interruptedRunOrdinals: new Set(status === "interrupted" ? [sourceOrdinal] : []),
                  cancelledRunOrdinals: new Set(status === "cancelled" ? [sourceOrdinal] : []),
                  holdRunOrdinal: sourceOrdinal,
                  holdFirstTurn: started,
                  releaseFirstTurn: release,
                }
              : {}),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const waitForRun = (
          ordinal: number,
          expectedStatus: "completed" | "failed" | "interrupted" | "cancelled",
        ) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.threadId === threadId &&
                event.payload.ordinal === ordinal &&
                event.payload.status === expectedStatus,
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        const dispatch = (
          key: string,
          text: string,
          modelSelection: ModelSelection,
          queue = false,
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`command:handoff:${key}`),
            threadId,
            messageId: MessageId.make(`message:handoff:${key}`),
            createdBy: "user",
            creationSource: "web",
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:handoff:create"),
          threadId,
          projectId,
          createdBy: "user",
          creationSource: "web",
          title: "Interrupted provider handoff",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        if (returning) {
          yield* dispatch("initial", "Earlier successful request.", CODEX_MODEL_SELECTION);
          yield* waitForRun(1, "completed");
        }
        yield* dispatch("source", originalPrompt, sourceSelection);
        yield* Deferred.await(started);
        if (queued) {
          yield* dispatch("target", "Continue", targetSelection, true);
          assert.equal(
            (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)?.status,
            "queued",
          );
        }
        yield* Deferred.succeed(release, undefined);
        yield* waitForRun(sourceOrdinal, status);
        if (!queued) {
          yield* dispatch("target", "Continue", targetSelection);
        }
        yield* waitForRun(sourceOrdinal + 1, "completed");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const targetRun = projection.runs.at(-1)!;
        const handoff = projection.contextHandoffs.find(
          (candidate) => candidate.id === targetRun.contextHandoffId,
        );
        assert.isDefined(handoff);
        assert.equal(
          handoff?.strategy,
          returning ? "delta_since_target_last_seen" : "full_thread_summary",
        );
        assert.deepEqual(handoff?.coveredRunOrdinals, {
          from: sourceOrdinal,
          to: sourceOrdinal,
        });
        const delivered = (yield* Ref.get(capturedTurns)).at(-1)!;
        const history = yield* Ref.get(injectedHistory);
        const deliveredHistory = native ? yield* encodeJson(history) : delivered.text;
        assert.include(deliveredHistory, originalPrompt);
        assert.include(deliveredHistory, partialResponse);
        assert.include(deliveredHistory, `run-status=${status}`);
        if (native) {
          assert.equal(delivered.text, "Continue");
          assert.notInclude(deliveredHistory, '"text":"Continue"');
          assert.include(deliveredHistory, '"role":"assistant"');
          assert.include(deliveredHistory, '"role":"user"');
          assert.equal(handoff?.delivery?.status, "injected");
        } else {
          assert.include(delivered.text, "Current message:\nContinue");
          assert.equal(handoff?.delivery?.status, "inline");
        }
        assert.notInclude(deliveredHistory, "Earlier successful request.");
        yield* dispatch("back", "Finish the remaining work", sourceSelection);
        yield* waitForRun(sourceOrdinal + 2, "completed");
        const back = (yield* Ref.get(capturedTurns)).at(-1)!;
        if (broken) {
          const source = (yield* Ref.get(capturedTurns)).find(
            (turn) => turn.modelSelection.instanceId === sourceSelection.instanceId,
          )!;
          assert.notEqual(back.nativeThreadId, source.nativeThreadId);
          assert.include(back.text, originalPrompt);
          assert.include(back.text, partialResponse);
        } else {
          assert.notInclude(back.text, originalPrompt);
          assert.notInclude(back.text, partialResponse);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `handoff-${status}-${queued}-${returning}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #15993 t3_worktree_handoff releases the Claude session that runs it. Nothing
  // was left to report how the call ended, so it stayed running and the thread stayed Waiting.
  it.live("interrupts the handoff tool call that releases its own session", () =>
    Effect.gen(function* () {
      const key = "handoff-cuts-off-tool-call";
      const worktreePath = yield* checkpointWorkspace(key);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const toolCallId = TurnItemId.make(`turn-item:${key}`);
      const scenarioThreadId = ThreadId.make(`thread:${key}`);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          heldRunningToolCall: {
            id: toolCallId,
            toolName: "mcp__t3-code__t3_worktree_handoff",
          },
          backgroundTasksEndWithProcess: true,
        }),
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
        }),
      ]);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const awaitEvent = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          orchestrator.streamDomainEvents.pipe(
            Stream.filter(predicate),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped,
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:create`),
          threadId: scenarioThreadId,
          projectId: ProjectId.make(`project:${key}`),
          title: "Tool call releases its session",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const toolCallRunning = yield* awaitEvent(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.id === toolCallId &&
            event.payload.status === "running",
        );
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:${key}:message`),
          threadId: scenarioThreadId,
          messageId: MessageId.make(`message:${key}`),
          text: "Release this session",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* Fiber.join(toolCallRunning);

        // The handoff itself is not a failure: the run completes once the session closes.
        const runSettled = yield* awaitEvent(
          (event) => event.type === "run.updated" && event.payload.status === "completed",
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`command:${key}:release`),
          threadId: scenarioThreadId,
          branch: `t3/${key}`,
          worktreePath,
          expectedWorktreePath: null,
        });
        yield* worker.drain();
        yield* Fiber.join(runSettled);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(scenarioThreadId);
        assert.equal(projection.runs.at(-1)?.status, "completed");
        const toolCall = projection.turnItems.find((item) => item.id === toolCallId);
        assert.equal(toolCall?.status, "interrupted");
        assert.isNotNull(toolCall?.completedAt);
        assert.deepEqual(
          derivePendingBackgroundWork({
            latestRun: projection.runs.at(-1),
            providerThreads: projection.providerThreads,
            turnItems: projection.turnItems,
            activeProviderThreadId: projection.thread.activeProviderThreadId,
            runs: projection.runs,
          }),
          [],
        );
      }).pipe(
        Effect.provide(ProviderReplayHarness.layerWithRegistry({ name: key }, layerRegistry)),
      );
    }),
  );

  it.live.each([{ name: "a slash command", text: "/implement do X", verbatim: true }] as const)(
    "a switched ACP provider gets $name with the handoff where the command allows it",
    ({ text: firstMessage, verbatim }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace(`slash-command-handoff-${verbatim}`);
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const originalPrompt = "Keep the release marker violet and preserve the existing API.";
          const codexResponse = "I checked the API and found the release configuration.";
          const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
            makeTestAdapter({
              instanceId: CODEX_MODEL_SELECTION.instanceId,
              driver: CODEX_DRIVER,
              capabilities: CodexProviderCapabilities,
              modelSelection: CODEX_MODEL_SELECTION,
              responseByRunOrdinal: { 1: codexResponse },
              capturedTurns,
            }),
            makeTestAdapter({
              instanceId: GROK_MODEL_SELECTION.instanceId,
              driver: GROK_DRIVER,
              capabilities: AcpProviderCapabilities,
              modelSelection: GROK_MODEL_SELECTION,
              responseByRunOrdinal: { 2: "Implemented.", 3: "Continued." },
              capturedTurns,
            }),
          ]);
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const waitForRun = (ordinal: number) =>
              orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === threadId &&
                    event.payload.ordinal === ordinal &&
                    event.payload.status === "completed",
                ),
                Stream.runHead,
                Effect.andThen(worker.drain()),
              );
            const dispatch = (key: string, text: string, modelSelection: ModelSelection) =>
              orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`command:slash-handoff:${key}`),
                threadId,
                messageId: MessageId.make(`message:slash-handoff:${key}`),
                createdBy: "user",
                creationSource: "web",
                text,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
            yield* orchestrator.dispatch({
              type: "thread.create",
              commandId: CommandId.make("command:slash-handoff:create"),
              threadId,
              projectId,
              createdBy: "user",
              creationSource: "web",
              title: "Slash command provider handoff",
              modelSelection: CODEX_MODEL_SELECTION,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* dispatch("source", originalPrompt, CODEX_MODEL_SELECTION);
            yield* waitForRun(1);
            yield* dispatch("slash", firstMessage, GROK_MODEL_SELECTION);
            yield* waitForRun(2);
            const slashTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.equal(slashTurn.driver, GROK_DRIVER);
            if (!verbatim) {
              assert.include(slashTurn.text, originalPrompt);
              assert.include(slashTurn.text, `Current message:\n${firstMessage}`);
              return;
            }
            assert.equal(
              slashTurn.text,
              firstMessage,
              "ACP only expands a native slash command when the prompt starts with it",
            );

            yield* dispatch("next", "Continue", GROK_MODEL_SELECTION);
            yield* waitForRun(3);
            const next = (yield* Ref.get(capturedTurns)).at(-1)!;
            assert.include(next.text, originalPrompt);
            assert.include(next.text, codexResponse);
            assert.include(next.text, "Current message:\nContinue");
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "slash-command-handoff",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: {
                      type: "readOnly",
                      access: { type: "fullAccess" },
                      networkAccess: false,
                    },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  const steerProviderSwitchHarness = Effect.fn("steerProviderSwitchHarness")(function* (
    key: string,
    holdOpenSession?: Deferred.Deferred<void>,
  ) {
    const cwd = yield* checkpointWorkspace(`steer-provider-switch-${key}`);
    const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const threadId = ThreadId.make(`thread:steer-provider-switch:${key}`);
    const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
      makeTestAdapter({
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        driver: CLAUDE_DRIVER,
        capabilities: ClaudeProviderCapabilities,
        modelSelection: CLAUDE_MODEL_SELECTION,
        responseByRunOrdinal: { 1: "Claude finished the current turn" },
        capturedTurns,
        holdFirstTurn: started,
        releaseFirstTurn: release,
        ...(holdOpenSession === undefined ? {} : { holdOpenSession }),
      }),
      makeTestAdapter({
        instanceId: CODEX_MODEL_SELECTION.instanceId,
        driver: CODEX_DRIVER,
        capabilities: CodexProviderCapabilities,
        modelSelection: CODEX_MODEL_SELECTION,
        responseByRunOrdinal: { 2: "Codex continued" },
        capturedTurns,
      }),
    ]);
    const layer = ProviderReplayHarness.layerWithRegistry(
      {
        name: `steer-provider-switch-${key}`,
        runtimePolicyOverride: {
          cwd,
          approvalPolicy: "never",
          sandboxPolicy: {
            type: "readOnly",
            access: { type: "fullAccess" },
            networkAccess: false,
          },
        },
      },
      layerRegistry,
    );
    const startClaudeTurn = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:create`),
        threadId,
        projectId: ProjectId.make(`project:steer-provider-switch:${key}`),
        title: "Steer provider switch",
        modelSelection: CLAUDE_MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:first`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:first`),
        text: "Current Claude turn",
        attachments: [],
        modelSelection: CLAUDE_MODEL_SELECTION,
        dispatchMode: { type: "start_immediately" },
      });
    });
    const markClaudeTurnRunning = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const [claudeRun] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`event:steer-provider-switch:${key}:first-turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: claudeRun!.id,
            nodeId: claudeRun!.rootNodeId!,
            driver: CLAUDE_DRIVER,
            providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
            occurredAt: now,
            payload: {
              // The adapter's own turn id, so its completion ends this turn.
              id: ProviderTurnId.make(`provider-turn:${CLAUDE_DRIVER}:${threadId}:1`),
              providerThreadId: claudeRun!.providerThreadId!,
              nodeId: claudeRun!.rootNodeId!,
              runAttemptId: claudeRun!.activeAttemptId!,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    });
    const steerToCodex = Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      return yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`command:steer-provider-switch:${key}:codex`),
        threadId,
        messageId: MessageId.make(`message:steer-provider-switch:${key}:codex`),
        text: "Continue with Codex",
        attachments: [],
        modelSelection: CODEX_MODEL_SELECTION,
        deliveryIntent: "steer",
        dispatchMode: { type: "start_immediately" },
      });
    });
    return {
      threadId,
      started,
      release,
      capturedTurns,
      layer,
      startClaudeTurn,
      markClaudeTurnRunning,
      steerToCodex,
    };
  });

  it.live.each(["is running"] as const)(
    "runs a provider switch steered into a Claude turn that %s after that turn",
    (phase) =>
      Effect.gen(function* () {
        const sessionGate = yield* Deferred.make<void>();
        if (phase === "is running") yield* Deferred.succeed(sessionGate, undefined);
        const harness = yield* steerProviderSwitchHarness(
          phase === "is running" ? "running" : "before-session",
          sessionGate,
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const waitForRun = (ordinal: number) =>
            orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.threadId === harness.threadId &&
                  event.payload.ordinal === ordinal &&
                  event.payload.status === "completed",
              ),
              Stream.runHead,
              Effect.andThen(worker.drain()),
            );
          yield* harness.startClaudeTurn;
          if (phase === "is running") {
            yield* Deferred.await(harness.started);
            yield* worker.drain();
            yield* harness.markClaudeTurnRunning;
          } else {
            const beforeSession = yield* orchestrator.getThreadProjection(harness.threadId);
            assert.include(["preparing", "starting"], beforeSession.runs[0]?.status);
            assert.lengthOf(beforeSession.providerSessions, 0);
          }
          // Claude cannot restart its turn for new input, so the switch waits for the turn.
          yield* harness.steerToCodex;
          const queued = (yield* orchestrator.getThreadProjection(harness.threadId)).runs.at(-1);
          assert.equal(queued?.status, "queued");
          assert.equal(queued?.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
          assert.isUndefined(queued?.steerWhenReadyRunId);

          yield* Deferred.succeed(sessionGate, undefined);
          yield* Deferred.await(harness.started);
          yield* Deferred.succeed(harness.release, undefined);
          yield* waitForRun(1);
          yield* waitForRun(2);
          const projection = yield* orchestrator.getThreadProjection(harness.threadId);
          assert.deepEqual(
            projection.runs.map((run) => [run.status, run.providerInstanceId]),
            [
              ["completed", CLAUDE_MODEL_SELECTION.instanceId],
              ["completed", CODEX_MODEL_SELECTION.instanceId],
            ],
          );
          assert.deepEqual(projection.thread.modelSelection, CODEX_MODEL_SELECTION);
          const handoff = projection.contextHandoffs.find(
            (candidate) => candidate.id === projection.runs[1]?.contextHandoffId,
          );
          assert.isDefined(handoff);
          const codexTurn = (yield* Ref.get(harness.capturedTurns)).at(-1)!;
          assert.include(codexTurn.text, "Continue with Codex");
          assert.include(codexTurn.text, "Current Claude turn");
          assert.include(codexTurn.text, "Claude finished the current turn");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live.each([
    {
      name: "resumes a queued account switch without requiring a portable handoff",
      released: true,
    },
  ])("$name", ({ released }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-account-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const destinationSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const started = yield* Deferred.make<void>();
      const alternateSelection: ModelSelection = {
        ...CODEX_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("codex-alternate"),
      };
      const alternateCapabilities = {
        ...CodexProviderCapabilities,
        canConsumeHandoffSummaries: false,
      };
      const adapters = [
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          holdFirstTurn: started,
          unloadThread: ({ awaitClosed }) =>
            !released && awaitClosed
              ? Effect.fail(
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CODEX_DRIVER,
                    detail: "The source thread never closed.",
                  }),
                )
              : Effect.void,
        }),
        makeTestAdapter({
          instanceId: alternateSelection.instanceId,
          driver: CODEX_DRIVER,
          capabilities: alternateCapabilities,
          modelSelection: alternateSelection,
          responseByRunOrdinal: { 2: "Alternate account complete" },
          capturedTurns,
          runtimeStarts: destinationSessions,
        }),
      ];
      const layerRegistry = Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed(adapter);
          },
          list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
          getMetadata: (instanceId) => {
            const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
            return adapter === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed({
                  driver: CODEX_DRIVER,
                  continuationKey: "codex:shared-native-account-history",
                  enabled: true,
                  capabilities:
                    instanceId === alternateSelection.instanceId
                      ? alternateCapabilities
                      : CodexProviderCapabilities,
                });
          },
        }),
      );
      const queuedThreadId = ThreadId.make("thread:queued-account-switch");
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-account-switch"),
          title: "Queued account switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:first"),
          threadId: queuedThreadId,
          messageId: MessageId.make("message:queued-account-switch:first"),
          text: "First account turn",
          attachments: [],
          modelSelection: CODEX_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* Deferred.await(started);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-account-switch:second"),
          threadId: queuedThreadId,
          messageId: MessageId.make("message:queued-account-switch:second"),
          text: "Alternate account turn",
          attachments: [],
          modelSelection: alternateSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued"],
        );
        assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        const sourceNativeRef = queued.providerThreads.find(
          (providerThread) => providerThread.id === queued.runs[0]?.providerThreadId,
        )?.nativeThreadRef;
        assert.isNotNull(sourceNativeRef);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:queued-account-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[1]?.id &&
              event.event.payload.status === (released ? "completed" : "failed"),
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:system:start-queued:${queued.runs[1]!.id}`),
        );
        const detach = effects.find((effect) => effect.request.type === "provider-session.detach");
        assert.deepEqual(
          detach?.request.type === "provider-session.detach"
            ? detach.request.handoffProviderThread?.nativeThreadRef
            : undefined,
          sourceNativeRef,
        );
        const delivered = yield* orchestrator.getThreadProjection(queuedThreadId);
        const targetNativeRef = delivered.providerThreads.find(
          (providerThread) => providerThread.id === delivered.runs[1]?.providerThreadId,
        )?.nativeThreadRef;
        assert.deepEqual(targetNativeRef, sourceNativeRef);
        return delivered;
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "queued-account-switch",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          [CODEX_MODEL_SELECTION.instanceId, "completed"],
          [alternateSelection.instanceId, released ? "completed" : "failed"],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 0);
      assert.deepEqual(
        (yield* Ref.get(capturedTurns)).map((turn) => turn.text),
        released ? ["First account turn", "Alternate account turn"] : ["First account turn"],
      );
      assert.lengthOf(yield* Ref.get(destinationSessions), released ? 1 : 0);
    }),
  );

  it.live("finishes earlier queued Codex turns before handing context to queued Claude", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("queued-provider-switch");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const started = yield* Deferred.make<void>();
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("codex"),
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {
            1: "Codex current turn complete",
            2: "Codex first queued turn complete",
            3: "Codex second queued turn complete",
          },
          capturedTurns,
          holdFirstTurn: started,
        }),
        makeTestAdapter({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 4: "Claude turn complete" },
          capturedTurns,
        }),
      ]);
      const queuedThreadId = ThreadId.make("thread:queued-provider-switch");
      const layerDatabase = SqlitePersistence.layerMemory;
      const layerOutboxProvided = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
      const projection = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const effectOutbox = yield* EffectOutbox.EffectOutboxV2;
        const dispatch = (ordinal: number, modelSelection: ModelSelection) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:queued-provider-switch:${ordinal}`),
            threadId: queuedThreadId,
            messageId: MessageId.make(`message:queued-provider-switch:${ordinal}`),
            text: `Prompt ${ordinal}`,
            attachments: [],
            modelSelection,
            dispatchMode: {
              type: ordinal === 1 ? "start_immediately" : "queue_after_active",
            },
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:queued-provider-switch:create"),
          threadId: queuedThreadId,
          projectId: ProjectId.make("project:queued-provider-switch"),
          title: "Queued provider switch",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* dispatch(1, CODEX_MODEL_SELECTION);
        yield* Deferred.await(started);
        yield* dispatch(2, CODEX_MODEL_SELECTION);
        yield* dispatch(3, CODEX_MODEL_SELECTION);
        yield* dispatch(4, CLAUDE_MODEL_SELECTION);
        const queued = yield* orchestrator.getThreadProjection(queuedThreadId);
        assert.deepEqual(
          queued.runs.map((run) => run.status),
          ["running", "queued", "queued", "queued"],
        );
        assert.equal(queued.thread.activeProviderThreadId, queued.runs[0]?.providerThreadId);
        assert.equal(queued.thread.providerInstanceId, CODEX_MODEL_SELECTION.instanceId);
        assert.lengthOf(queued.contextHandoffs, 0);
        const activeSession = queued.providerSessions.find(
          (session) => session.providerInstanceId === CODEX_MODEL_SELECTION.instanceId,
        );
        assert.isDefined(activeSession);
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            ...(["stopped", "error"] as const).map((status) => ({
              id: EventId.make(`event:queued-provider-switch:dead-session:${status}`),
              type: "provider-session.updated" as const,
              threadId: queuedThreadId,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                ...activeSession!,
                id: ProviderSessionId.make(`provider-session:queued-provider-switch:${status}`),
                status,
              },
            })),
            {
              id: EventId.make("event:queued-provider-switch:first-response"),
              type: "turn-item.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              nodeId: queued.runs[0]!.rootNodeId!,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:queued-provider-switch:first-response"),
                threadId: queuedThreadId,
                runId: queued.runs[0]!.id,
                nodeId: queued.runs[0]!.rootNodeId!,
                providerThreadId: queued.runs[0]!.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "assistant_message",
                messageId: MessageId.make("message:queued-provider-switch:first-response"),
                text: "Codex current turn complete",
                streaming: false,
              },
            },
            {
              id: EventId.make("event:queued-provider-switch:first-complete"),
              type: "run.updated",
              threadId: queuedThreadId,
              runId: queued.runs[0]!.id,
              providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
              occurredAt: now,
              payload: { ...queued.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        yield* orchestrator.resumeQueuedRuns;
        yield* orchestrator.streamStoredEvents.pipe(
          Stream.filter(
            (event) =>
              event.event.type === "run.updated" &&
              event.event.runId === queued.runs[3]?.id &&
              event.event.payload.status === "completed",
          ),
          Stream.runHead,
        );
        yield* worker.drain();
        const detachEvents = yield* eventSink.stream({ threadId: queuedThreadId }).pipe(
          Stream.filter((stored) => stored.event.type === "provider-session.detached"),
          Stream.take(1),
          Stream.runCollect,
        );
        assert.equal(
          detachEvents[0]?.event.type === "provider-session.detached"
            ? detachEvents[0].event.payload.providerSessionId
            : null,
          activeSession?.id,
        );
        const startCommandId = CommandId.make(`command:system:start-queued:${queued.runs[3]!.id}`);
        const detachEffects = (yield* effectOutbox.listByCommandId(startCommandId)).filter(
          (effect) => effect.request.type === "provider-session.detach",
        );
        assert.deepEqual(
          detachEffects.map((effect) =>
            effect.request.type === "provider-session.detach"
              ? effect.request.providerSessionId
              : null,
          ),
          [activeSession?.id],
        );
        return yield* orchestrator.getThreadProjection(queuedThreadId);
      }).pipe(
        Effect.provide(
          Layer.merge(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "queued-provider-switch",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
              { databaseLayer: layerDatabase },
            ),
            layerOutboxProvided,
          ),
        ),
      );
      const turns = yield* Ref.get(capturedTurns);
      assert.deepEqual(
        projection.runs.map((run) => [run.providerInstanceId, run.status]),
        [
          ["codex", "completed"],
          ["codex", "completed"],
          ["codex", "completed"],
          ["claudeAgent", "completed"],
        ],
      );
      assert.deepEqual(
        turns.map((turn) => [turn.driver, turn.text.includes("Prompt 4")]),
        [
          ["codex", false],
          ["codex", false],
          ["codex", false],
          ["claudeAgent", true],
        ],
      );
      assert.lengthOf(projection.contextHandoffs, 1);
      assert.equal(projection.contextHandoffs[0]?.targetRunId, projection.runs[3]?.id);
      const handoffItem = projection.turnItems.find(
        (item) => item.type === "handoff" && item.runId === projection.runs[3]?.id,
      );
      assert.equal(
        handoffItem?.type === "handoff" ? handoffItem.contextHandoffId : null,
        projection.contextHandoffs[0]?.id,
      );
      const queuedUserItem = projection.turnItems.find(
        (item) => item.type === "user_message" && item.runId === projection.runs[3]?.id,
      );
      assert.isBelow(handoffItem?.ordinal ?? Infinity, queuedUserItem?.ordinal ?? -Infinity);
      const queuedHandoff = projection.contextHandoffs[0]!;
      assert.equal(
        handoffItem?.type === "handoff" ? handoffItem.summary : null,
        queuedHandoff.summaryText,
      );
      assert.include(queuedHandoff.summaryText, "Selected 6 intact items; omitted 0 items.");
      assert.notInclude(queuedHandoff.summaryText, "Codex second queued turn complete");
      assert.deepEqual(
        queuedHandoff.history?.messages.map((message) => message.text),
        [
          "Prompt 1",
          "Codex current turn complete",
          "Prompt 2",
          "Codex first queued turn complete",
          "Prompt 3",
          "Codex second queued turn complete",
        ],
      );
      assert.include(turns[3]?.text ?? "", "Codex current turn complete");
      assert.include(turns[3]?.text ?? "", "Codex first queued turn complete");
      assert.include(turns[3]?.text ?? "", "Codex second queued turn complete");
    }),
  );

  it.live.each([
    { driver: CODEX_DRIVER, queued: false, background: false },
    { driver: CODEX_DRIVER, queued: true, background: false },
    { driver: CLAUDE_DRIVER, queued: false, background: false },
    { driver: CLAUDE_DRIVER, queued: true, background: false },
    { driver: CLAUDE_DRIVER, queued: false, background: true },
    { driver: CLAUDE_DRIVER, queued: true, background: true },
  ])(
    "hands off canonical $driver home changes (queued=$queued, background=$background)",
    ({ driver, queued, background }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const cwd = yield* checkpointWorkspace("canonical-home-change");
          const selection =
            driver === CODEX_DRIVER ? CODEX_MODEL_SELECTION : CLAUDE_MODEL_SELECTION;
          const capabilities =
            driver === CODEX_DRIVER ? CodexProviderCapabilities : ClaudeProviderCapabilities;
          const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
          const generation = yield* Ref.make(0);
          const activeHome = yield* Ref.make(0);
          const backgroundWork = yield* Ref.make(false);
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
          const adapters = [0, 1].map((home) => ({
            ...makeTestAdapter({
              instanceId: selection.instanceId,
              driver,
              capabilities,
              modelSelection: selection,
              responseByRunOrdinal: { 1: "Native work complete", 2: "Proxy work complete" },
              capturedTurns,
              nativeThreadGeneration: generation,
              closedSessions,
              ...(home === 0 ? { backgroundWork } : {}),
              dropContinuationMetadata: true,
              ...(queued && home === 0
                ? { holdFirstTurn: started, releaseFirstTurn: release }
                : {}),
            }),
            continuationKey: `${driver}:home:${home}`,
          }));
          const layerRegistry = Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
              get: () => Ref.get(activeHome).pipe(Effect.map((home) => adapters[home]!)),
              list: () => Effect.succeed([selection.instanceId]),
              getMetadata: () =>
                Ref.get(activeHome).pipe(
                  Effect.map((home) => ({
                    driver,
                    continuationKey: adapters[home]!.continuationKey,
                    enabled: true,
                    capabilities,
                  })),
                ),
            }),
          );
          yield* Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            const id = ThreadId.make("thread:canonical-home-change");
            const send = (ordinal: number, suffix = "") =>
              orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:canonical-home-change:${ordinal}${suffix}`),
                threadId: id,
                messageId: MessageId.make(`message:canonical-home-change:${ordinal}${suffix}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
              });
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make("command:canonical-home-change:create"),
              threadId: id,
              projectId: ProjectId.make("project:canonical-home-change"),
              title: "Canonical home change",
              modelSelection: selection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: cwd,
            });
            yield* send(1);
            if (queued) yield* Deferred.await(started);
            else {
              yield* worker.drain();
              yield* waitForIdle(id);
              yield* worker.drain();
            }
            const first = yield* orchestrator.getThreadProjection(id);
            yield* Ref.set(activeHome, 1);
            yield* Ref.set(backgroundWork, background);
            if (background && !queued) {
              const refused = yield* send(2, ":blocked").pipe(Effect.flip);
              assert.include(String(refused.cause), "still running background agents or commands");
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
              assert.deepEqual(yield* Ref.get(closedSessions), []);
              yield* Ref.set(backgroundWork, false);
            }
            yield* send(2);
            if (queued) yield* Deferred.succeed(release, undefined);
            if (background && queued) {
              yield* orchestrator.streamStoredEvents.pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" &&
                    event.threadId === id &&
                    event.payload.queueHeld === true,
                ),
                Stream.runHead,
              );
              yield* worker.drain();
              assert.lengthOf(yield* Ref.get(capturedTurns), 1);
              assert.deepEqual(yield* Ref.get(closedSessions), []);
              yield* Ref.set(backgroundWork, false);
              yield* orchestrator.dispatch({
                type: "queue.resume",
                threadId: id,
                commandId: CommandId.make("command:canonical-home-change:resume"),
              });
            }
            yield* worker.drain();
            const second = yield* waitForIdle(id);
            assert.lengthOf(second.contextHandoffs, 1);
            assert.notEqual(second.runs[0]!.providerThreadId, second.runs[1]!.providerThreadId);
            assert.include((yield* Ref.get(capturedTurns))[1]!.text, "Native work complete");
            assert.isNotTrue(second.runs[1]!.freshContext);
            const firstSession = first.providerThreads.find(
              (thread) => thread.nativeThreadRef !== null,
            )!.providerSessionId;
            const proxyBinding = second.providerThreads.find(
              (thread) => thread.id === second.runs[1]!.providerThreadId,
            )!;
            assert.notEqual(proxyBinding.providerSessionId, firstSession);
            assert.notInclude(
              second.providerSessions.map((session) => session.id),
              firstSession,
            );
            if (driver === CLAUDE_DRIVER)
              assert.include(yield* Ref.get(closedSessions), firstSession!);
            assert.equal(proxyBinding.nativeMetadata?.continuationKey, `${driver}:home:1`);
            yield* Ref.set(activeHome, 0);
            yield* send(3);
            yield* worker.drain();
            const third = yield* waitForIdle(id);
            assert.lengthOf(third.contextHandoffs, 2);
            const turns = yield* Ref.get(capturedTurns);
            assert.equal(new Set(turns.map((turn) => turn.nativeThreadId)).size, 3);
            assert.include(turns[2]!.text, "Native work complete");
            assert.include(turns[2]!.text, "Proxy work complete");
            if (!queued && !background) {
              yield* Ref.set(activeHome, 1);
              const forkId = ThreadId.make("thread:canonical-home-change:fork");
              yield* orchestrator.dispatch({
                type: "thread.fork",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("command:canonical-home-change:fork"),
                sourceThreadId: id,
                targetThreadId: forkId,
                sourcePoint: { type: "run", runId: first.runs[0]!.id },
              });
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make("command:canonical-home-change:fork-message"),
                threadId: forkId,
                messageId: MessageId.make("message:canonical-home-change:fork"),
                text: "Continue from the native conversation",
                attachments: [],
                modelSelection: selection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              const fork = yield* waitForIdle(forkId);
              assert.equal(fork.runs[0]?.status, "completed");
              assert.equal(fork.contextTransfers[0]?.resolution?.strategy, "portable_context");
              const forkTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
              assert.equal(forkTurn.threadId, forkId);
              assert.include(forkTurn.text, "Native work complete");
              assert.notInclude(forkTurn.text, "Proxy work complete");
            }
          }).pipe(
            Effect.provide(
              ProviderReplayHarness.layerWithRegistry(
                {
                  name: "canonical-home-change",
                  runtimePolicyOverride: {
                    cwd,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "readOnly" },
                  },
                },
                layerRegistry,
              ),
            ),
          );
        }),
      ),
  );

  it.live("hands off when a thread returns to a provider whose home changed meanwhile", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("home-change-while-away");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const claudeHome = yield* Ref.make(0);
        const claude = makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Native work complete" },
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        });
        const codex = makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Codex work complete" },
          capturedTurns,
        });
        const claudeKey = Ref.get(claudeHome).pipe(
          Effect.map((home) => `${CLAUDE_DRIVER}:home:${home}`),
        );
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              instanceId === CODEX_MODEL_SELECTION.instanceId
                ? Effect.succeed(codex)
                : claudeKey.pipe(
                    Effect.map((continuationKey) => ({
                      ...claude,
                      continuationKey,
                    })),
                  ),
            list: () =>
              Effect.succeed([CLAUDE_MODEL_SELECTION.instanceId, CODEX_MODEL_SELECTION.instanceId]),
            getMetadata: (instanceId) =>
              instanceId === CODEX_MODEL_SELECTION.instanceId
                ? Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: `${CODEX_DRIVER}:instance:${instanceId}`,
                    enabled: true,
                    capabilities: CodexProviderCapabilities,
                  })
                : claudeKey.pipe(
                    Effect.map((continuationKey) => ({
                      driver: CLAUDE_DRIVER,
                      continuationKey,
                      enabled: true,
                      capabilities: ClaudeProviderCapabilities,
                    })),
                  ),
          }),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const id = ThreadId.make("thread:home-change-while-away");
          const send = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:home-change-while-away:${ordinal}`),
                threadId: id,
                messageId: MessageId.make(`message:home-change-while-away:${ordinal}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              return yield* waitForIdle(id);
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:home-change-while-away:create"),
            threadId: id,
            projectId: ProjectId.make("project:home-change-while-away"),
            title: "Home change while away",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, CLAUDE_MODEL_SELECTION);
          yield* send(2, CODEX_MODEL_SELECTION);
          yield* Ref.set(claudeHome, 1);
          const third = yield* send(3, CLAUDE_MODEL_SELECTION);
          assert.deepEqual(
            third.runs.map((run) => run.status),
            ["completed", "completed", "completed"],
          );
          assert.notEqual(third.runs[2]!.providerThreadId, third.runs[0]!.providerThreadId);
          const turns = yield* Ref.get(capturedTurns);
          assert.notEqual(turns[2]!.nativeThreadId, turns[0]!.nativeThreadId);
          assert.include(turns[2]!.text, "Native work complete");
          assert.include(turns[2]!.text, "Codex work complete");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "home-change-while-away",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  it.live("hands a thread to the normal provider after its route instance is retired", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("retired-route-instance");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const routeSelection = {
          ...CODEX_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("inference_codex_1ce3f6740fb26811"),
        };
        const adapters = [routeSelection, CODEX_MODEL_SELECTION].map((modelSelection) =>
          makeTestAdapter({
            instanceId: modelSelection.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection,
            responseByRunOrdinal: { 1: "Route work complete" },
            capturedTurns,
          }),
        );
        const retired = yield* Ref.make(false);
        const registered = Ref.get(retired).pipe(
          Effect.map((isRetired) => (isRetired ? adapters.slice(1) : adapters)),
        );
        const layerRegistry = Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: (instanceId) =>
              registered.pipe(
                Effect.flatMap((available) => {
                  const adapter = available.find(
                    (candidate) => candidate.instanceId === instanceId,
                  );
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                }),
              ),
            list: () =>
              registered.pipe(
                Effect.map((available) => available.map((adapter) => adapter.instanceId)),
              ),
          }),
        );
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const id = ThreadId.make("thread:retired-route-instance");
          const send = (ordinal: number, modelSelection: ModelSelection) =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "user",
                creationSource: "web",
                commandId: CommandId.make(`command:retired-route-instance:${ordinal}`),
                threadId: id,
                messageId: MessageId.make(`message:retired-route-instance:${ordinal}`),
                text: `Prompt ${ordinal}`,
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
              });
              yield* worker.drain();
              return yield* waitForIdle(id);
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:retired-route-instance:create"),
            threadId: id,
            projectId: ProjectId.make("project:retired-route-instance"),
            title: "Retired route instance",
            modelSelection: routeSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, routeSelection);
          // Migration 095 leaves the thread selecting the default instance.
          yield* Ref.set(retired, true);
          const projection = yield* send(2, CODEX_MODEL_SELECTION);
          assert.deepEqual(
            projection.runs.map((run) => [run.status, run.providerInstanceId]),
            [
              ["completed", routeSelection.instanceId],
              ["completed", CODEX_MODEL_SELECTION.instanceId],
            ],
          );
          assert.include((yield* Ref.get(capturedTurns))[1]!.text, "Route work complete");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "retired-route-instance",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  // regression: #20343 sending to an instance with separate history must release the old session
  it.live.each([
    [
      "detaches the previous instance's session when a send hands off to another instance",
      { background: false, queued: false, sharedHistory: false },
    ],
    [
      "keeps a busy previous session running when an immediate hand-off starts",
      { background: true, queued: false, sharedHistory: false },
    ],
    [
      "refuses an immediate account switch while the replaced session still runs background work",
      { background: true, queued: false, sharedHistory: true },
    ],
    [
      "keeps a busy previous session running when a queued hand-off starts",
      { background: true, queued: true, sharedHistory: false },
    ],
    [
      "holds a queued account switch while the replaced session still runs background work",
      { background: true, queued: true, sharedHistory: true },
    ],
  ] as const)("%s", ([, { background, queued, sharedHistory }]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("handoff-releases-session");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const backgroundWork = yield* Ref.make(background);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const firstStarted = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const secondSelection: ModelSelection = {
          ...CLAUDE_MODEL_SELECTION,
          instanceId: ProviderInstanceId.make("claude-second-account"),
        };
        const adapters = [
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "First account complete" },
            capturedTurns,
            backgroundWork,
            closedSessions,
            ...(queued ? { holdFirstTurn: firstStarted, releaseFirstTurn: releaseFirst } : {}),
          }),
          makeTestAdapter({
            instanceId: secondSelection.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: secondSelection,
            responseByRunOrdinal: { 2: "Second account complete" },
            capturedTurns,
          }),
        ];
        // Without a shared continuation key, each Claude instance owns its own native history.
        const layerRegistry = sharedHistory
          ? Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: (instanceId) => {
                  const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                },
                list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                getMetadata: () =>
                  Effect.succeed({
                    driver: CLAUDE_DRIVER,
                    continuationKey: "claude:shared-native-account-history",
                    enabled: true,
                    capabilities: ClaudeProviderCapabilities,
                  }),
              }),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        const handoffThreadId = ThreadId.make("thread:handoff-releases-session");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (ordinal: number, modelSelection: ModelSelection, attempt = "") =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:handoff-releases-session:${ordinal}${attempt}`),
              threadId: handoffThreadId,
              messageId: MessageId.make(`message:handoff-releases-session:${ordinal}${attempt}`),
              text: `Prompt ${ordinal}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:handoff-releases-session:create"),
            threadId: handoffThreadId,
            projectId: ProjectId.make("project:handoff-releases-session"),
            title: "Handoff releases session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* send(1, CLAUDE_MODEL_SELECTION);

          if (queued) {
            yield* Deferred.await(firstStarted);
            yield* send(2, secondSelection);
            const queuedRunId = (yield* orchestrator.getThreadProjection(handoffThreadId)).runs[1]
              ?.id;
            assert.isDefined(queuedRunId);
            yield* Deferred.succeed(releaseFirst, undefined);
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "run.updated" &&
                  event.runId === queuedRunId &&
                  (event.payload.queueHeld === true || event.payload.status === "completed"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            const afterQueue = yield* orchestrator.getThreadProjection(handoffThreadId);
            const firstSession = afterQueue.providerSessions.find(
              (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
            );
            // Detaching would end the background agents, so the busy session must stay up.
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(firstSession?.status, "ready");
            if (!sharedHistory) {
              assert.deepEqual(
                afterQueue.runs.map((run) => [run.providerInstanceId, run.status]),
                [
                  [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
                  [secondSelection.instanceId, "completed"],
                ],
              );
              return;
            }
            // Resuming the native thread beside the busy session would fork its history.
            assert.deepEqual(
              afterQueue.runs.map((run) => [run.status, run.queueHeld === true]),
              [
                ["completed", false],
                ["queued", true],
              ],
            );
            assert.lengthOf(yield* Ref.get(capturedTurns), 1);
            yield* Ref.set(backgroundWork, false);
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("command:handoff-releases-session:resume"),
              threadId: handoffThreadId,
            });
            yield* worker.drain();
            const resumed = yield* waitForIdle(handoffThreadId);
            assert.deepEqual(
              resumed.runs.map((run) => [run.providerInstanceId, run.status]),
              [
                [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
                [secondSelection.instanceId, "completed"],
              ],
            );
            assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
            return;
          }

          yield* worker.drain();
          yield* waitForIdle(handoffThreadId);
          yield* worker.drain();
          const afterFirst = yield* orchestrator.getThreadProjection(handoffThreadId);
          const firstSession = afterFirst.providerSessions.find(
            (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          );
          assert.equal(firstSession?.status, "ready");

          if (background && sharedHistory) {
            // Native subagents live only in the adapter's roster, so the projection's
            // pendingBackgroundTasks stays empty while the probe still reports work.
            assert.deepEqual(afterFirst.providerThreads[0]?.pendingBackgroundTasks ?? [], []);
            const refused = yield* send(2, secondSelection, ":refused").pipe(Effect.flip);
            assert.include(String(refused.cause), "still running background agents or commands");
            const unchanged = yield* orchestrator.getThreadProjection(handoffThreadId);
            assert.lengthOf(unchanged.runs, 1);
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(unchanged.thread.providerInstanceId, CLAUDE_MODEL_SELECTION.instanceId);
            assert.deepEqual(
              unchanged.providerSessions.map((session) => [session.id, session.status]),
              [[firstSession!.id, "ready"]],
            );
            yield* Ref.set(backgroundWork, false);
          }

          yield* send(2, secondSelection);
          yield* worker.drain();
          const afterSecond = yield* waitForIdle(handoffThreadId);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(handoffThreadId);

          assert.deepEqual(
            projection.runs.map((run) => [run.providerInstanceId, run.status]),
            [
              [CLAUDE_MODEL_SELECTION.instanceId, "completed"],
              [secondSelection.instanceId, "completed"],
            ],
          );
          assert.lengthOf(afterSecond.contextHandoffs, sharedHistory ? 0 : 1);
          if (background && !sharedHistory) {
            assert.deepEqual(yield* Ref.get(closedSessions), []);
            assert.equal(
              projection.providerSessions.find((session) => session.id === firstSession!.id)
                ?.status,
              "ready",
            );
            assert.equal(projection.thread.providerInstanceId, secondSelection.instanceId);
            assert.notEqual(
              projection.runs[0]?.providerThreadId,
              projection.runs[1]?.providerThreadId,
            );
            assert.include((yield* Ref.get(capturedTurns))[1]!.text, "First account complete");
            return;
          }
          assert.deepEqual(
            projection.providerSessions.map((session) => session.providerInstanceId),
            [secondSelection.instanceId],
          );
          // The detached event alone hides the session; the runtime must also close.
          assert.deepEqual(yield* Ref.get(closedSessions), [firstSession!.id]);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "handoff-releases-session",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
    ),
  );

  // regression: #16000 thread setting changes must not end a Claude session's background work
  // regression: #16000 thread setting changes must not end a Claude session's background work
  it.live.each([
    ["runtime mode", "runtime-mode"],
    ["worktree", "worktree"],
    ["provider instance", "instance"],
  ] as const)("keeps background work alive when the %s changes on an idle thread", ([, change]) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`settings-background-${change}`);
      const nextCwd = yield* checkpointWorkspace(`settings-background-${change}-next`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const backgroundWork = yield* Ref.make(false);
      const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
      const secondSelection: ModelSelection = {
        ...CLAUDE_MODEL_SELECTION,
        instanceId: ProviderInstanceId.make("claude-second-account"),
      };
      const threadId = ThreadId.make(`thread:settings-background-${change}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:settings-background-${change}:create`),
          threadId,
          projectId: ProjectId.make(`project:settings-background-${change}`),
          title: "Settings change with background work",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:settings-background-${change}:send`),
          threadId,
          messageId: MessageId.make(`message:settings-background-${change}:send`),
          text: "Start background work",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        const afterFirst = yield* waitForIdle(threadId);
        const session = afterFirst.providerSessions[0];
        assert.equal(session?.status, "ready");
        // The turn ended but a background subagent keeps running in the CLI process.
        yield* Ref.set(backgroundWork, true);

        const commandId = CommandId.make(`command:settings-background-${change}:change`);
        yield* orchestrator
          .dispatch(
            change === "runtime-mode"
              ? {
                  type: "thread.runtime-mode.set",
                  commandId,
                  threadId,
                  runtimeMode: "auto-accept-edits",
                }
              : change === "worktree"
                ? { type: "thread.metadata.update", commandId, threadId, worktreePath: nextCwd }
                : {
                    type: "thread.model-selection.set",
                    commandId,
                    threadId,
                    modelSelection: secondSelection,
                  },
          )
          .pipe(Effect.ignore);
        yield* worker.drain();

        const projection = yield* orchestrator.getThreadProjection(threadId);
        // Refusing or deferring are both fine; closing the busy process is not.
        assert.deepEqual(yield* Ref.get(closedSessions), []);
        assert.deepEqual(
          projection.providerSessions.map((candidate) => [candidate.id, candidate.status]),
          [[session!.id, "ready"]],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `settings-background-${change}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            ProviderAdapterRegistry.layerFromAdapters([
              makeTestAdapter({
                instanceId: CLAUDE_MODEL_SELECTION.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilities,
                modelSelection: CLAUDE_MODEL_SELECTION,
                responseByRunOrdinal: { 1: "Background work started" },
                capturedTurns,
                backgroundWork,
                closedSessions,
              }),
              makeTestAdapter({
                instanceId: secondSelection.instanceId,
                driver: CLAUDE_DRIVER,
                capabilities: ClaudeProviderCapabilities,
                modelSelection: secondSelection,
                responseByRunOrdinal: {},
                capturedTurns,
              }),
            ]),
          ),
        ),
      );
    }),
  );

  it.live.each([
    "immediately",
    "behind a running turn",
    "and recovers it after it breaks",
    "and recovers it after it breaks and the server restarts",
  ] as const)(
    "starts a fresh provider session %s and never hands earlier runs to a later provider",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant === "behind a running turn";
        const restarted = variant === "and recovers it after it breaks and the server restarts";
        const broken = restarted || variant === "and recovers it after it breaks";
        const key = queued ? "queued" : restarted ? "restarted" : broken ? "broken" : "immediate";
        const cwd = yield* checkpointWorkspace(`fresh-context-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const runtimeStarts = yield* Ref.make<ReadonlyArray<string>>([]);
        // A queued start has nobody to refuse, and it still ends the busy session.
        const backgroundWork = yield* Ref.make(queued);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            closedSessions,
            runtimeStarts,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
            ...(queued
              ? { holdFirstTurn: started, releaseFirstTurn: release, holdRunOrdinal: 2 }
              : {}),
            ...(broken
              ? {
                  failedRunOrdinals: new Set([3]),
                  brokenRunOrdinals: new Set([3]),
                }
              : {}),
          }),
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
          }),
        ]);
        const freshThreadId = ThreadId.make(`thread:fresh-context:${key}`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (
            name: string,
            modelSelection: ModelSelection,
            options: { readonly freshContext?: boolean } = {},
          ) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fresh-context:${key}:${name}`),
              threadId: freshThreadId,
              messageId: MessageId.make(`message:fresh-context:${key}:${name}`),
              text: `Prompt ${name}`,
              attachments: [],
              modelSelection,
              ...options,
              // A fresh send must never steer the running turn.
              deliveryIntent: "auto",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fresh-context:${key}:create`),
            threadId: freshThreadId,
            projectId: ProjectId.make(`project:fresh-context:${key}`),
            title: "Fresh context",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          // Codex keeps a native thread from before the fresh run that must not resume.
          yield* send("zero", CODEX_MODEL_SELECTION);
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          yield* send("alpha", CLAUDE_MODEL_SELECTION);
          if (queued) {
            yield* Deferred.await(started);
            yield* worker.drain();
          } else {
            yield* worker.drain();
            yield* waitForIdle(freshThreadId);
          }
          const firstSession = (yield* orchestrator.getThreadProjection(
            freshThreadId,
          )).providerSessions.find(
            (session) => session.providerInstanceId === CLAUDE_MODEL_SELECTION.instanceId,
          )!;
          yield* send("beta", CLAUDE_MODEL_SELECTION, { freshContext: true });
          if (queued) {
            // Queued before the fresh run started, so it is bound to the old conversation.
            yield* send("gamma", CLAUDE_MODEL_SELECTION);
            const waiting = yield* orchestrator.getThreadProjection(freshThreadId);
            assert.deepEqual(
              waiting.runs.map((run) => run.status),
              ["completed", "running", "queued", "queued"],
            );
            // Steering would send it into the conversation it is meant to leave.
            const promoted = yield* orchestrator
              .dispatch({
                type: "queued-message.promote-to-steer",
                commandId: CommandId.make(`command:fresh-context:${key}:promote`),
                threadId: freshThreadId,
                queuedRunId: waiting.runs.find((run) => run.freshContext === true)!.id,
                targetRunId: waiting.runs.find((run) => run.status === "running")!.id,
              })
              .pipe(Effect.flip);
            assert.instanceOf(promoted, Orchestrator.OrchestratorDispatchError);
            assert.include(String(promoted.cause), "fresh session");
            yield* Deferred.succeed(release, undefined);
          }
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          // Claude hosts one native thread per session, so the old one is closed. A busy one
          // left running would wake on its background work outside the new conversation.
          assert.deepEqual(yield* Ref.get(closedSessions), [firstSession.id]);
          yield* Ref.set(backgroundWork, false);
          let startsBeforeRecovery = 0;
          if (broken) {
            if (restarted) {
              const brokenProjection = yield* orchestrator.getThreadProjection(freshThreadId);
              const brokenThread = brokenProjection.providerThreads.find(
                (thread) => thread.id === brokenProjection.thread.activeProviderThreadId,
              )!;
              assert.equal(brokenThread.status, "error");
              const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
              yield* sessions.close(brokenThread.providerSessionId!);
            }
            startsBeforeRecovery = (yield* Ref.get(runtimeStarts)).length;
            yield* send("epsilon", CLAUDE_MODEL_SELECTION);
            yield* worker.drain();
            yield* waitForIdle(freshThreadId);
          }
          yield* send("delta", CODEX_MODEL_SELECTION);
          yield* worker.drain();
          yield* waitForIdle(freshThreadId);
          yield* worker.drain();
          const projection = yield* orchestrator.getThreadProjection(freshThreadId);
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Prompt ${name}`))!;

          const freshRun = projection.runs.find(
            (run) => run.userMessageId === `message:fresh-context:${key}:beta`,
          )!;
          assert.isTrue(freshRun.freshContext);
          assert.equal(freshRun.contextHandoffId, null);
          assert.isTrue(
            projection.turnItems.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === freshRun.userMessageId &&
                item.freshContext === true,
            ),
          );
          assert.notEqual(turnFor("beta").providerThreadId, turnFor("alpha").providerThreadId);
          assert.notEqual(turnFor("beta").nativeThreadId, turnFor("alpha").nativeThreadId);
          assert.equal(turnFor("beta").text, "Prompt beta");
          if (queued) {
            assert.equal(turnFor("gamma").providerThreadId, turnFor("beta").providerThreadId);
          }
          if (broken) {
            const recovered = turnFor("epsilon");
            assert.equal(recovered.providerThreadId, turnFor("beta").providerThreadId);
            assert.notEqual(recovered.nativeThreadId, turnFor("beta").nativeThreadId);
            assert.include(recovered.text, "Prompt beta");
            assert.notInclude(recovered.text, "Prompt alpha");
            assert.notInclude(recovered.text, "Prompt zero");
            // The broken native id is never reopened; a reopened session starts fresh only once.
            assert.deepEqual(
              (yield* Ref.get(runtimeStarts)).slice(startsBeforeRecovery),
              restarted ? ["new"] : ["replacement"],
            );
            const recoveredRun = projection.runs.find(
              (run) => run.userMessageId === `message:fresh-context:${key}:epsilon`,
            )!;
            assert.equal(
              projection.contextHandoffs.find((handoff) => handoff.targetRunId === recoveredRun.id)!
                .coveredRunOrdinals.from,
              3,
            );
          }
          const codexTurn = turnFor("delta");
          assert.notEqual(codexTurn.providerThreadId, turnFor("zero").providerThreadId);
          assert.include(codexTurn.text, "Prompt beta");
          assert.notInclude(codexTurn.text, "Prompt alpha");
          assert.notInclude(codexTurn.text, "Prompt zero");
          assert.equal(projection.contextHandoffs.at(-1)!.coveredRunOrdinals.from, 3);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `fresh-context-${key}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live(
    "starts a scheduled fresh run while the previous run's session still has background work",
    () =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("scheduled-fresh-background");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const closedSessions = yield* Ref.make<ReadonlyArray<string>>([]);
        const backgroundWork = yield* Ref.make(false);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            closedSessions,
            backgroundWork,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        const threadId = ThreadId.make("thread:scheduled-fresh-background");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          // The command ScheduledTaskService sends for a fresh-session schedule.
          const fire = (name: string) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`scheduled-task:scheduled-fresh-background:${name}`),
              threadId,
              messageId: MessageId.make(`message:scheduled-fresh-background:${name}`),
              scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-background"),
              text: `Scheduled ${name}`,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              freshContext: true,
              dispatchMode: { type: "queue_after_active" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:scheduled-fresh-background:create"),
            threadId,
            projectId: ProjectId.make("project:scheduled-fresh-background"),
            title: "Scheduled fresh session",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* fire("first");
          yield* worker.drain();
          yield* waitForIdle(threadId);
          // The first run left a background command running after its turn ended.
          yield* Ref.set(backgroundWork, true);
          yield* fire("second");
          yield* worker.drain();
          yield* waitForIdle(threadId);
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Scheduled ${name}`));
          assert.isDefined(turnFor("second"));
          assert.notEqual(turnFor("second")!.nativeThreadId, turnFor("first")!.nativeThreadId);
          // Closing the busy session would end its background work.
          assert.deepEqual(yield* Ref.get(closedSessions), []);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "scheduled-fresh-background",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live("keeps the user's conversation after a scheduled fresh run in the same thread", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-user-chat");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
          failedRunOrdinals: new Set([5]),
          brokenRunOrdinals: new Set([5]),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-user-chat");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const send = (name: string, scheduled: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:scheduled-fresh-user-chat:${name}`),
            threadId,
            messageId: MessageId.make(`message:scheduled-fresh-user-chat:${name}`),
            text: name,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode: { type: "queue_after_active" },
            ...(scheduled
              ? {
                  scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-user-chat"),
                  freshContext: true,
                }
              : {}),
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-user-chat:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-user-chat"),
          title: "User chat with a fresh-session schedule",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        const eventSink = yield* EventSink.EventSinkV2;
        for (const [name, scheduled] of [
          ["user-first", false],
          ["scheduled", true],
          ["user-second", false],
          ["compaction", false],
          ["scheduled-after-compaction", true],
          ["user-third", false],
          ["user-fourth", false],
        ] as const) {
          if (name === "compaction") {
            // The user's run compacts, so later dispatches no longer read the first scheduled run's message.
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            const compactedAt = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make("event:scheduled-fresh-user-chat:compaction"),
                  type: "turn-item.updated",
                  threadId,
                  runId: run.id,
                  nodeId: run.rootNodeId!,
                  occurredAt: compactedAt,
                  payload: {
                    id: TurnItemId.make("item:scheduled-fresh-user-chat:compaction"),
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 1_000,
                    status: "completed",
                    title: null,
                    startedAt: compactedAt,
                    completedAt: compactedAt,
                    updatedAt: compactedAt,
                    type: "compaction",
                    driver: CLAUDE_DRIVER,
                  },
                },
              ],
            });
            continue;
          }
          yield* send(name, scheduled);
          yield* worker.drain();
          yield* waitForIdle(threadId);
        }
        const turns = yield* Ref.get(capturedTurns);
        const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name));
        assert.notEqual(
          turnFor("scheduled")!.nativeThreadId,
          turnFor("user-first")!.nativeThreadId,
        );
        // The scheduled run's fresh session must not replace the user's conversation.
        assert.equal(turnFor("user-second")!.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        assert.equal(turnFor("user-third")!.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        // The user's session broke; recovery reads the whole thread, so scheduled runs do not cut it.
        const recovered = turnFor("user-fourth")!;
        assert.equal(recovered.providerThreadId, turnFor("user-first")!.providerThreadId);
        assert.notEqual(recovered.nativeThreadId, turnFor("user-first")!.nativeThreadId);
        assert.include(recovered.text, "user-first");
        assert.include(recovered.text, "user-third");
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const recoveredRun = projection.runs.find(
          (run) => run.userMessageId === "message:scheduled-fresh-user-chat:user-fourth",
        )!;
        assert.equal(
          projection.contextHandoffs.find((handoff) => handoff.targetRunId === recoveredRun.id)!
            .coveredRunOrdinals.from,
          1,
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-user-chat",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #50736 a follow-up in a thread a fresh-session schedule launched went to its first run's session;
  // a user who chatted in the launch session before the schedule went fresh keeps that session.
  it.live.each([
    { name: "only scheduled runs", userChatsInLaunchSession: false },
    { name: "a user chat in the launch session", userChatsInLaunchSession: true },
  ])(
    "continues the conversation in a thread a fresh-session schedule launched, after $name",
    ({ userChatsInLaunchSession }) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("scheduled-fresh-launched");
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            nativeThreadGeneration: yield* Ref.make(0),
          }),
        ]);
        const threadId = ThreadId.make("thread:scheduled-fresh-launched");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:scheduled-fresh-launched:create"),
            threadId,
            projectId: ProjectId.make("project:scheduled-fresh-launched"),
            title: "Thread launched by a fresh-session schedule",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          // The schedule's first run launches the thread without freshContext, like ThreadLaunchService.
          for (const [name, origin] of [
            ["scheduled-first", "launch"],
            ...(userChatsInLaunchSession ? ([["user-chat", "user"]] as const) : []),
            ["scheduled-second", "fresh"],
            ["scheduled-third", "fresh"],
            ["user-follow-up", "user"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:scheduled-fresh-launched:${name}`),
              threadId,
              messageId: MessageId.make(`message:scheduled-fresh-launched:${name}`),
              text: name,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "queue_after_active" },
              ...(origin === "user"
                ? {}
                : { scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-launched") }),
              ...(origin === "fresh" ? { freshContext: true } : {}),
            });
            yield* worker.drain();
            yield* waitForIdle(threadId);
          }
          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name))!;
          assert.notEqual(
            turnFor("scheduled-third").nativeThreadId,
            turnFor("scheduled-first").nativeThreadId,
          );
          assert.equal(
            turnFor("user-follow-up").nativeThreadId,
            turnFor(userChatsInLaunchSession ? "user-chat" : "scheduled-third").nativeThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "scheduled-fresh-launched",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  // regression: #44614 a delegated task's completion woke the scheduled fresh run's session
  it.live("wakes the thread's own session for a delegated task after a scheduled fresh run", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-delegated-wake");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-delegated-wake");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settle = Effect.gen(function* () {
          yield* worker.drain();
          yield* waitForIdle(threadId);
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-delegated-wake"),
          title: "Delegating thread with a fresh-session schedule",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:user"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-delegated-wake:user"),
          text: "user-first",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* settle;
        // The user's run dispatched a delegated task that is still running.
        const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const wakeMessageId = MessageId.make("message:scheduled-fresh-delegated-wake:wake");
        const taskId = NodeId.make("task:scheduled-fresh-delegated-wake");
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make("event:scheduled-fresh-delegated-wake:cohort"),
              type: "run.updated",
              threadId,
              runId: parentRun.id,
              occurredAt: now,
              payload: {
                ...parentRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
                },
              },
            },
            {
              id: EventId.make("event:scheduled-fresh-delegated-wake:task"),
              type: "subagent.updated",
              threadId,
              runId: parentRun.id,
              nodeId: taskId,
              occurredAt: now,
              payload: {
                id: taskId,
                threadId,
                runId: parentRun.id,
                parentNodeId: parentRun.rootNodeId!,
                origin: "app_owned",
                createdBy: "agent",
                driver: CLAUDE_DRIVER,
                providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Do background work",
                title: "Background work",
                model: null,
                completionWake: "always",
                completionDelivery: { state: "claimed", observedByRunId: null },
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-delegated-wake:scheduled"),
          text: "scheduled",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
          scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-delegated-wake"),
          freshContext: true,
        });
        yield* settle;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make("command:scheduled-fresh-delegated-wake:wake"),
          threadId,
          messageId: wakeMessageId,
          text: "delegated-wake",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          delegatedCompletion: { parentRunId: parentRun.id, generation: 1, taskIds: [taskId] },
        });
        yield* settle;
        const turns = yield* Ref.get(capturedTurns);
        const turnFor = (name: string) => turns.find((turn) => turn.text.endsWith(name));
        assert.notEqual(
          turnFor("scheduled")!.nativeThreadId,
          turnFor("user-first")!.nativeThreadId,
        );
        // The task belongs to the user's session; the scheduled side session never saw it.
        // Agent-sent wakes start with T3's message-source note.
        const wake = turns.find((turn) => turn.text.includes(`\n\nDelegated task ${taskId}`));
        assert.equal(wake?.nativeThreadId, turnFor("user-first")!.nativeThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-delegated-wake",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.live("keeps follow-up tasks a scheduled fresh run's session dispatched on that session", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("scheduled-fresh-follow-up-wake");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {},
          capturedTurns,
          nativeThreadGeneration: yield* Ref.make(0),
        }),
      ]);
      const threadId = ThreadId.make("thread:scheduled-fresh-follow-up-wake");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const settle = Effect.gen(function* () {
          yield* worker.drain();
          yield* waitForIdle(threadId);
        });
        // The latest run dispatched a delegated task that has since completed; its wake follows.
        const completeTaskOfLatestRun = (name: string) =>
          Effect.gen(function* () {
            const parentRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            const wakeMessageId = MessageId.make(`message:scheduled-fresh-follow-up-wake:${name}`);
            const taskId = NodeId.make(`task:scheduled-fresh-follow-up-wake:${name}`);
            const now = yield* DateTime.now;
            yield* eventSink.write({
              events: [
                {
                  id: EventId.make(`event:scheduled-fresh-follow-up-wake:${name}:cohort`),
                  type: "run.updated",
                  threadId,
                  runId: parentRun.id,
                  occurredAt: now,
                  payload: {
                    ...parentRun,
                    delegatedCompletion: {
                      disposition: "open",
                      nextGeneration: 2,
                      delivery: { generation: 1, messageId: wakeMessageId, taskIds: [taskId] },
                    },
                  },
                },
                {
                  id: EventId.make(`event:scheduled-fresh-follow-up-wake:${name}:task`),
                  type: "subagent.updated",
                  threadId,
                  runId: parentRun.id,
                  nodeId: taskId,
                  occurredAt: now,
                  payload: {
                    id: taskId,
                    threadId,
                    runId: parentRun.id,
                    parentNodeId: parentRun.rootNodeId!,
                    origin: "app_owned",
                    createdBy: "agent",
                    driver: CLAUDE_DRIVER,
                    providerInstanceId: CLAUDE_MODEL_SELECTION.instanceId,
                    providerThreadId: null,
                    childThreadId: null,
                    nativeTaskRef: null,
                    prompt: "Do background work",
                    title: "Background work",
                    model: null,
                    completionWake: "always",
                    completionDelivery: { state: "claimed", observedByRunId: null },
                    status: "completed",
                    result: "done",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                },
              ],
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make(`command:scheduled-fresh-follow-up-wake:${name}`),
              threadId,
              messageId: wakeMessageId,
              text: name,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
              delegatedCompletion: { parentRunId: parentRun.id, generation: 1, taskIds: [taskId] },
            });
            yield* settle;
            return taskId;
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:create"),
          threadId,
          projectId: ProjectId.make("project:scheduled-fresh-follow-up-wake"),
          title: "Fresh-session schedule that delegates follow-ups",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:user"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-follow-up-wake:user"),
          text: "user-first",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* settle;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:scheduled-fresh-follow-up-wake:scheduled"),
          threadId,
          messageId: MessageId.make("message:scheduled-fresh-follow-up-wake:scheduled"),
          text: "scheduled",
          attachments: [],
          modelSelection: CLAUDE_MODEL_SELECTION,
          dispatchMode: { type: "queue_after_active" },
          scheduledTaskId: ScheduledTaskId.make("scheduled-fresh-follow-up-wake"),
          freshContext: true,
        });
        yield* settle;
        const firstTask = yield* completeTaskOfLatestRun("first");
        // The first wake's run dispatched a follow-up task from the scheduled session.
        const followUpTask = yield* completeTaskOfLatestRun("follow-up");
        const turns = yield* Ref.get(capturedTurns);
        const scheduledThread = turns.find((turn) =>
          turn.text.endsWith("scheduled"),
        )!.nativeThreadId;
        assert.notEqual(
          scheduledThread,
          turns.find((turn) => turn.text.endsWith("user-first"))!.nativeThreadId,
        );
        const wakeFor = (taskId: string) =>
          turns.find((turn) => turn.text.includes(`\n\nDelegated task ${taskId}`));
        assert.equal(wakeFor(firstTask)?.nativeThreadId, scheduledThread);
        assert.equal(wakeFor(followUpTask)?.nativeThreadId, scheduledThread);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "scheduled-fresh-follow-up-wake",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  // regression: #21314 a queued PR update must follow the provider that took over the thread
  it.live.each([
    ["automatic", "Claude"],
    ["queue.resume", "compatible Codex"],
    ["queue.resume", "broken compatible Codex"],
  ] as const)(
    "delivers a queued PR update on the current provider through %s (%s)",
    ([delivery, target]) =>
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`pr-wake-${delivery}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const compatible = target !== "Claude";
        const broken = target === "broken compatible Codex";
        const generation = yield* Ref.make(0);
        const selection = {
          ...(compatible
            ? { ...CODEX_MODEL_SELECTION, instanceId: ProviderInstanceId.make("codex-alternate") }
            : CLAUDE_MODEL_SELECTION),
          options: [{ id: "reasoningEffort", value: "low" }],
        };
        const targetCapabilities = compatible
          ? {
              ...CodexProviderCapabilities,
              context: {
                ...CodexProviderCapabilities.context,
                canConsumeHandoffSummaries: broken,
              },
            }
          : ClaudeProviderCapabilities;
        const adapters = [
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            holdFirstTurn: started,
            releaseFirstTurn: release,
            failedRunOrdinals: new Set([1]),
            ...(broken
              ? { brokenRunOrdinals: new Set([1]), nativeThreadGeneration: generation }
              : {}),
            failure: makeProviderFailure({
              message: "Usage limit reached",
              class: "usage_limit",
              code: "usage_limit",
            }),
          }),
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: compatible ? CODEX_DRIVER : CLAUDE_DRIVER,
            capabilities: targetCapabilities,
            modelSelection: selection,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(broken
              ? { brokenRunOrdinals: new Set<number>(), nativeThreadGeneration: generation }
              : {}),
          }),
        ];
        const layerRegistry = compatible
          ? Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: (instanceId) => {
                  const adapter = adapters.find((candidate) => candidate.instanceId === instanceId);
                  return adapter === undefined
                    ? Effect.fail(
                        new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({
                          instanceId,
                        }),
                      )
                    : Effect.succeed(adapter);
                },
                list: () => Effect.succeed(adapters.map((adapter) => adapter.instanceId)),
                getMetadata: (instanceId) =>
                  Effect.succeed({
                    driver: CODEX_DRIVER,
                    continuationKey: "codex:shared-native-account-history",
                    enabled: true,
                    capabilities:
                      instanceId === selection.instanceId
                        ? targetCapabilities
                        : CodexProviderCapabilities,
                  }),
              }),
            )
          : ProviderAdapterRegistry.layerFromAdapters(adapters);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (text: string, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(text),
              messageId: MessageId.make(text),
              threadId,
              text,
              modelSelection,
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create"),
            threadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "PR wake",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
          });
          yield* dispatch("Original work", CODEX_MODEL_SELECTION);
          yield* Deferred.await(started);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake"),
            messageId: MessageId.make("wake"),
            threadId,
            text: "Review the new PR comments",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary: "New PR comments",
            },
          });
          const [active, wake] = (yield* orchestrator.getThreadProjection(threadId)).runs;
          assert.isDefined(active);
          assert.isDefined(wake);
          assert.equal(wake.status, "queued");
          yield* Deferred.succeed(release, undefined);
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === active.id &&
                event.payload.status === "failed",
            ),
            Stream.runHead,
          );
          yield* worker.drain();

          if (delivery === "automatic") {
            yield* dispatch("Take over the work", selection);
          } else {
            yield* orchestrator.dispatch({
              type: "thread.model-selection.set",
              commandId: CommandId.make("select"),
              threadId,
              modelSelection: selection,
            });
            yield* orchestrator.dispatch({
              type: "queue.resume",
              commandId: CommandId.make("resume"),
              threadId,
            });
          }
          yield* orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.runId === wake.id &&
                (event.payload.status === "completed" || event.payload.status === "failed"),
            ),
            Stream.runHead,
          );
          yield* worker.drain();
          const after = yield* orchestrator.getThreadProjection(threadId);
          const turns = yield* Ref.get(capturedTurns);
          assert.lengthOf(turns, delivery === "automatic" ? 3 : 2);
          const executed = turns.at(-1)!;
          assert.equal(executed.driver, compatible ? CODEX_DRIVER : CLAUDE_DRIVER);
          assert.include(executed.text, "Review the new PR comments");
          assert.deepEqual(executed.modelSelection, selection);
          assert.deepEqual(after.thread.modelSelection, selection);
          const delivered = after.runs.find((run) => run.id === wake.id)!;
          assert.equal(delivered.status, "completed");
          assert.deepEqual(delivered.modelSelection, selection);
          assert.equal(delivered.providerInstanceId, selection.instanceId);
          assert.equal(delivered.providerThreadId, executed.providerThreadId);
          assert.equal(after.thread.activeProviderThreadId, delivered.providerThreadId);
          if (delivery === "automatic") {
            assert.equal(executed.providerThreadId, turns[1]!.providerThreadId);
            assert.equal(executed.nativeThreadId, turns[1]!.nativeThreadId);
          }
          if (broken) {
            assert.notEqual(executed.nativeThreadId, turns[0]!.nativeThreadId);
            assert.isFalse(executed.nativeThreadHasTurns);
            assert.include(executed.text, "Original work");
          }
          if (compatible && !broken) {
            assert.equal(executed.nativeThreadId, turns[0]!.nativeThreadId);
            assert.isEmpty(after.contextHandoffs);
          }
          assert.equal(
            after.providerThreads.find((entry) => entry.id === delivered.providerThreadId)
              ?.providerInstanceId,
            selection.instanceId,
          );
          assert.equal(
            after.turnItems.find(
              (entry) => entry.type === "notification" && entry.runId === wake.id,
            )?.providerThreadId,
            delivered.providerThreadId,
          );
          const attempt = after.attempts.find((entry) => entry.id === delivered.activeAttemptId);
          const root = after.nodes.find((entry) => entry.id === delivered.rootNodeId);
          assert.equal(attempt?.providerInstanceId, selection.instanceId);
          assert.equal(attempt?.providerThreadId, delivered.providerThreadId);
          assert.equal(root?.providerThreadId, delivered.providerThreadId);
          assert.equal(
            after.checkpointScopes.find((entry) => entry.id === root?.checkpointScopeId)
              ?.providerThreadId,
            delivered.providerThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              { name: `pr-wake-${delivery}`, runtimePolicyOverride: { cwd } },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.live.each([
    "immediately",
    "behind a running turn",
    "after a cancelled queued switch",
  ] as const)(
    "hands a portable fork's inherited conversation to a provider switched %s",
    (variant) =>
      Effect.gen(function* () {
        const queued = variant !== "immediately";
        const cancelled = variant === "after a cancelled queued switch";
        const key = cancelled ? "cancelled" : queued ? "queued" : "immediate";
        const cwd = yield* checkpointWorkspace(`fork-switch-history-${key}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: CODEX_MODEL_SELECTION.instanceId,
            driver: CODEX_DRIVER,
            capabilities: CodexProviderCapabilities,
            modelSelection: CODEX_MODEL_SELECTION,
            responseByRunOrdinal: { 1: "The release marker is violet." },
            capturedTurns,
          }),
          makeTestAdapter({
            instanceId: CLAUDE_MODEL_SELECTION.instanceId,
            driver: CLAUDE_DRIVER,
            capabilities: ClaudeProviderCapabilities,
            modelSelection: CLAUDE_MODEL_SELECTION,
            responseByRunOrdinal: {},
            capturedTurns,
            ...(queued ? { holdFirstTurn: started, releaseFirstTurn: release } : {}),
          }),
        ]);
        const sourceThreadId = ThreadId.make(`thread:fork-switch-history:${key}:source`);
        const forkThreadId = ThreadId.make(`thread:fork-switch-history:${key}:fork`);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const send = (threadId: ThreadId, name: string, modelSelection: ModelSelection) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:fork-switch-history:${key}:${name}`),
              threadId,
              messageId: MessageId.make(`message:fork-switch-history:${key}:${name}`),
              text: `Prompt ${name}`,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
          const settle = (threadId: ThreadId) =>
            worker.drain().pipe(
              Effect.andThen(waitForIdle(threadId)),
              Effect.tap(() => worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fork-switch-history:${key}:create`),
            threadId: sourceThreadId,
            projectId,
            title: "Fork switch history",
            modelSelection: CODEX_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* send(sourceThreadId, "source", CODEX_MODEL_SELECTION);
          const source = yield* settle(sourceThreadId);
          yield* orchestrator.dispatch({
            type: "thread.fork",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:fork-switch-history:${key}:fork`),
            sourceThreadId,
            targetThreadId: forkThreadId,
            sourcePoint: { type: "run", runId: source.runs[0]!.id },
            title: "Fork",
          });
          // A first turn on another provider resolves the fork through portable context.
          yield* send(forkThreadId, "fork-claude", CLAUDE_MODEL_SELECTION);
          if (queued) {
            yield* Deferred.await(started);
            yield* worker.drain();
            yield* send(
              forkThreadId,
              cancelled ? "fork-codex-cancelled" : "fork-codex",
              CODEX_MODEL_SELECTION,
            );
            if (cancelled) {
              // The cancelled run leaves its reserved Codex row behind without a native thread.
              const pending = (yield* orchestrator.getThreadProjection(forkThreadId)).runs.at(-1)!;
              yield* orchestrator.dispatch({
                type: "queued-run.cancel",
                commandId: CommandId.make(`command:fork-switch-history:${key}:cancel`),
                threadId: forkThreadId,
                runId: pending.id,
              });
            }
            yield* Deferred.succeed(release, undefined);
            if (cancelled) {
              yield* settle(forkThreadId);
              yield* send(forkThreadId, "fork-codex", CODEX_MODEL_SELECTION);
            }
          } else {
            yield* settle(forkThreadId);
            yield* send(forkThreadId, "fork-codex", CODEX_MODEL_SELECTION);
          }
          yield* settle(forkThreadId);
          yield* send(forkThreadId, "fork-claude-again", CLAUDE_MODEL_SELECTION);
          yield* settle(forkThreadId);

          const turns = yield* Ref.get(capturedTurns);
          const turnFor = (name: string) =>
            turns.find((turn) => turn.text.endsWith(`Prompt ${name}`))!.text;
          const switched = turnFor("fork-codex");
          // The switched provider gets the conversation the fork shows, oldest first.
          assert.include(switched, "Prompt source");
          const positions = ["Prompt source", "release marker is violet", "Prompt fork-claude"].map(
            (text) => switched.indexOf(text),
          );
          assert.deepEqual(
            positions,
            positions.toSorted((a, b) => a - b),
          );
          // Claude already saw the inherited rows, so its return only carries the Codex run.
          const returned = turnFor("fork-claude-again");
          assert.include(returned, "Prompt fork-codex");
          assert.notInclude(returned, "Prompt source");
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `fork-switch-history-${key}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: {
                    type: "readOnly",
                    access: { type: "fullAccess" },
                    networkAccess: false,
                  },
                },
              },
              layerRegistry,
            ),
          ),
        );
      }),
  );

  it.effect.each([
    "same-provider-retry",
    "cancelled-dropped",
    "cancelled-by-restart",
    "switch-away-and-return",
    "persisted-failure",
  ] as const)("handles an inline context handoff after a failed returning turn (%s)", (variant) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`dropped-handoff-${variant}`);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      // A restart cancels the turn with no adapter left to report the drop.
      const cutByRestart = variant === "cancelled-by-restart";
      const dropped = variant !== "persisted-failure" && !cutByRestart;
      const cancelled = variant === "cancelled-dropped" || cutByRestart;
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: {
            1: "Morning Codex summary.",
            3: "",
            4: "Recovered Codex answer.",
            5: "Recovered Codex after round-trip.",
          },
          capturedTurns,
          ...(cancelled
            ? { cancelledRunOrdinals: new Set([3]) }
            : { failedRunOrdinals: new Set([3]) }),
          ...(dropped ? { promptDroppedRunOrdinals: new Set([3]) } : {}),
          ...(cutByRestart
            ? { nativeTurnKept: (nativeTurnId: string) => !nativeTurnId.endsWith(":3") }
            : {}),
        }),
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: {
            2: "Afternoon Claude shipped b63 live draft.",
            4: "Extra Claude turn after dropped handoff.",
          },
          capturedTurns,
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make(`thread:dropped-handoff:${variant}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:dropped-handoff:${variant}:create`),
          threadId: testThreadId,
          projectId,
          title: `Dropped handoff ${variant}`,
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string, modelSelection: ModelSelection) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:dropped-handoff:${variant}:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:dropped-handoff:${variant}:${step}`),
              text,
              attachments: [],
              modelSelection,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        // Run 1: establish native session on Codex.
        yield* send("Morning task", CODEX_MODEL_SELECTION);
        // Run 2: switch to Claude and do real work.
        yield* send("Build live draft b63", CLAUDE_MODEL_SELECTION);
        // Run 3: switch back to Codex (delta handoff covering run 2); fails.
        const afterRun3 = yield* send("Resume after failure", CODEX_MODEL_SELECTION);
        const run3 = afterRun3.runs.find((run) => run.ordinal === 3)!;
        assert.equal(run3.status, cancelled ? "cancelled" : "failed");
        const run3Handoff = afterRun3.contextHandoffs.find(
          (handoff) => handoff.targetRunId === run3.id,
        );
        assert.isDefined(run3Handoff);
        assert.deepEqual(run3Handoff?.coveredRunOrdinals, { from: 2, to: 2 });

        if (dropped) {
          assert.isUndefined(
            run3Handoff?.delivery,
            "dropping the failed prompt must clear inline handoff delivery",
          );
          const run3Turn = afterRun3.providerTurns.find(
            (turn) => turn.runAttemptId === run3.activeAttemptId,
          );
          assert.equal(run3Turn?.promptDropped, true);
        } else {
          assert.equal(run3Handoff?.delivery?.status, "inline");
        }

        if (variant === "same-provider-retry" || variant === "cancelled-dropped" || cutByRestart) {
          // Run 4: stay on Codex; must re-deliver run 2's handoff.
          const afterRun4 = yield* send("Resume", CODEX_MODEL_SELECTION);
          const turns = yield* Ref.get(capturedTurns);
          const run4Turn = turns.at(-1)!;
          assert.include(run4Turn.text, "Afternoon Claude shipped b63 live draft.");
          assert.include(run4Turn.text, "Resume after failure");
          assert.include(run4Turn.text, "Current message:\nResume");
          const updatedHandoff = afterRun4.contextHandoffs.find(
            (handoff) => handoff.id === run3Handoff!.id,
          );
          assert.equal(updatedHandoff?.delivery?.status, "inline");
          const run3Turn = afterRun4.providerTurns.find(
            (turn) => turn.runAttemptId === run3.activeAttemptId,
          );
          assert.equal(run3Turn?.promptDropped, true);
        } else if (variant === "switch-away-and-return") {
          // Run 4: bounce back to Claude, then Run 5: return to Codex.
          yield* send("Continue on Claude", CLAUDE_MODEL_SELECTION);
          const afterRun5 = yield* send("Back to Codex", CODEX_MODEL_SELECTION);
          const run5 = afterRun5.runs.find((run) => run.ordinal === 5)!;
          const run5Handoff = afterRun5.contextHandoffs.find(
            (handoff) => handoff.targetRunId === run5.id,
          );
          assert.isDefined(run5Handoff);
          assert.deepEqual(run5Handoff?.coveredRunOrdinals, { from: 2, to: 4 });
          const run5Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.include(run5Turn.text, "Afternoon Claude shipped b63 live draft.");
          assert.include(run5Turn.text, "Extra Claude turn after dropped handoff.");
        } else {
          // Control: run 3 persisted its prompt before failing, so run 4 must not re-send run 2.
          yield* send("Resume", CODEX_MODEL_SELECTION);
          const run4Turn = (yield* Ref.get(capturedTurns)).at(-1)!;
          assert.notInclude(run4Turn.text, "Afternoon Claude shipped b63 live draft.");
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: `dropped-handoff-${variant}`,
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );

  it.effect("resends a stopped request the provider dropped once its session closed", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("stopped-request-dropped");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CODEX_MODEL_SELECTION.instanceId,
          driver: CODEX_DRIVER,
          capabilities: CodexProviderCapabilities,
          modelSelection: CODEX_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "hello", 2: "", 3: "Answer." },
          capturedTurns,
          interruptedRunOrdinals: new Set([2]),
          // Stopped before its first checkpoint: the provider never kept run 2.
          nativeTurnKept: (nativeTurnId) => !nativeTurnId.endsWith(":2"),
        }),
      ]);

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const testThreadId = ThreadId.make("thread:stopped-request-dropped");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:stopped-request-dropped:create"),
          threadId: testThreadId,
          projectId,
          title: "Stopped request dropped",
          modelSelection: CODEX_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
        });
        let step = 0;
        const send = (text: string) =>
          Effect.gen(function* () {
            step += 1;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`command:stopped-request-dropped:msg-${step}`),
              threadId: testThreadId,
              messageId: MessageId.make(`message:stopped-request-dropped:${step}`),
              text,
              attachments: [],
              modelSelection: CODEX_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* worker.drain();
            yield* waitForIdle(testThreadId);
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(testThreadId);
          });

        yield* send("Say hello");
        const afterStop = yield* send("List every prime number below 300");
        const stopped = afterStop.runs.find((run) => run.ordinal === 2)!;
        assert.equal(stopped.status, "interrupted");

        const afterNext = yield* send("Did I ask you anything about math?");
        const nextTurn = (yield* Ref.get(capturedTurns)).at(-1)!;
        assert.include(nextTurn.text, "List every prime number below 300");
        const stoppedTurn = afterNext.providerTurns.find(
          (turn) => turn.runAttemptId === stopped.activeAttemptId,
        );
        assert.equal(stoppedTurn?.promptDropped, true);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "stopped-request-dropped",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: {
                  type: "readOnly",
                  access: { type: "fullAccess" },
                  networkAccess: false,
                },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }),
  );
});

describe("orchestration v2 context restart", () => {
  const restartThreadId = ThreadId.make("thread:context-restart");
  const words = (label: string) => `${label} ${"w".repeat(8_000)}`;
  const summaryText = "[Generated summary] The earliest runs settled the plan.";
  const summaries = (gap: boolean): ConversationSummaryRuntimeShape => ({
    summarizeThread: () => Effect.succeed({ hasMore: false }),
    stalledThreads: () => Effect.succeed([]),
    hasPendingPass: () => Effect.succeed(false),
    forHandoff: ({ itemIds }) =>
      Effect.succeed(
        itemIds.size === 0
          ? []
          : [
              {
                id: ConversationSummaryId.make(`summary:${"a".repeat(64)}`),
                projectId: ProjectId.make("project:summary"),
                threadId: ThreadId.make("thread:summary"),
                text: summaryText,
                // The first offered item is the oldest one that does not arrive verbatim.
                coveredItemIds: [...itemIds].slice(gap ? 1 : 0).map((id) => TurnItemId.make(id)),
              },
            ],
      ),
  });

  it.live.each([
    "restarts",
    "claude",
    "setting-empty",
    "summaries-off",
    "background-work",
    "gap",
  ] as const)("a thread above the mark: %s", (scenario) =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace(`context-restart-${scenario}`);
        const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const injectedHistory = yield* Ref.make<ReadonlyArray<unknown>>([]);
        const generation = yield* Ref.make(0);
        const pendingBackgroundWork = yield* Ref.make(false);
        const claude = scenario === "claude";
        const selection = claude ? CLAUDE_MODEL_SELECTION : CODEX_MODEL_SELECTION;
        const usage = (usedTokens: number) => ({ usedTokens, maxTokens: 1_000_000 });
        const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
          makeTestAdapter({
            instanceId: selection.instanceId,
            driver: claude ? CLAUDE_DRIVER : CODEX_DRIVER,
            capabilities: claude ? ClaudeProviderCapabilities : CodexProviderCapabilities,
            modelSelection: selection,
            responseByRunOrdinal: Object.fromEntries(
              [1, 2, 3, 4, 5].map((ordinal) => [ordinal, words(`Answer ${ordinal}`)]),
            ),
            capturedTurns,
            injectedHistory,
            nativeThreadGeneration: generation,
            pendingBackgroundWork,
            getModelContextWindow: () => 1_000_000,
            tokenUsageByRunOrdinal: {
              1: usage(20_000),
              2: usage(80_000),
              3: usage(140_000),
              4: usage(190_000),
              5: usage(250_000),
              // Above the mark, but the fresh conversation has not grown since it started.
              6: usage(210_000),
              7: usage(215_000),
            },
          }),
        ]);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const dispatch = (ordinal: number, text: string) =>
            orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`context-restart:${ordinal}`),
              threadId: restartThreadId,
              messageId: MessageId.make(`context-restart:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: selection,
              dispatchMode: { type: "start_immediately" },
            });
          const run = (ordinal: number, text: string) =>
            dispatch(ordinal, text).pipe(
              Effect.andThen(
                orchestrator.streamStoredEvents.pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "run.updated" &&
                      event.payload.ordinal === ordinal &&
                      (event.payload.status === "completed" || event.payload.status === "failed"),
                  ),
                  Stream.runHead,
                ),
              ),
              Effect.andThen(worker.drain()),
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("context-restart:create"),
            threadId: restartThreadId,
            projectId,
            createdBy: "user",
            creationSource: "web",
            title: "Context restart",
            modelSelection: selection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          for (const ordinal of [1, 2, 3, 4, 5]) yield* run(ordinal, words(`Request ${ordinal}`));
          if (scenario === "background-work") yield* Ref.set(pendingBackgroundWork, true);
          yield* run(6, "Continue work");
          const projection = yield* orchestrator.getThreadProjection(restartThreadId);
          assert.equal(projection.runs.at(-1)?.status, "completed");
          const turns = yield* Ref.get(capturedTurns);
          const receipts = projection.turnItems.filter(
            (item) => item.type === "handoff" && item.contextRestart !== undefined,
          );
          if (scenario !== "restarts") {
            assert.equal(yield* Ref.get(generation), 1);
            assert.equal(turns[5]!.nativeThreadId, turns[4]!.nativeThreadId);
            assert.lengthOf(receipts, 0);
            return;
          }
          assert.equal(yield* Ref.get(generation), 2);
          assert.notEqual(turns[5]!.nativeThreadId, turns[4]!.nativeThreadId);
          assert.equal(turns[5]!.text, "Continue work");
          const history = yield* encodeJson(yield* Ref.get(injectedHistory));
          for (const ordinal of [3, 4, 5]) {
            assert.include(history, words(`Request ${ordinal}`));
            assert.include(history, words(`Answer ${ordinal}`));
          }
          assert.notInclude(history, words(`Request 2`));
          assert.include(history, summaryText);
          assert.deepEqual(
            receipts.map((item) => (item.type === "handoff" ? item.contextRestart : null)),
            [{ usedTokens: 250_000, aboveTokens: 200_000 }],
          );

          yield* run(7, "Next step");
          assert.equal(yield* Ref.get(generation), 2);
          assert.equal(
            (yield* Ref.get(capturedTurns))[6]!.nativeThreadId,
            turns[5]!.nativeThreadId,
          );
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: `context-restart-${scenario}`,
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
              {
                settings: {
                  enableConversationSummaries: scenario !== "summaries-off",
                  contextRestartAboveTokens: scenario === "setting-empty" ? null : 200_000,
                },
              },
            ),
          ),
          Effect.provideService(ConversationSummaryRuntime, summaries(scenario === "gap")),
        );
      }),
    ),
  );
});
