import {
  MessageId,
  NodeId,
  PlanId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  TurnItemId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import { clip } from "./Match.ts";
import { StepFailed } from "./Report.ts";
import type { StubTurn } from "./StubAdapter.ts";
import { projectionOf } from "./ThreadCommands.ts";

export interface EventContext {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly nextMessageId: (prefix: string) => MessageId;
}

export interface BuiltProviderEvents {
  readonly events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
  /**
   * The committed domain event that shows the server finished ingesting `events`. Unset when
   * the server may store nothing, such as for an event it ignores; the step then only settles.
   */
  readonly ingested?: (event: OrchestrationV2DomainEvent) => boolean;
  /** Ends the session's event stream after `events`: at EOF, or failed as a process exit does. */
  readonly end?: "eof" | ProviderAdapter.ProviderAdapterError;
}

/** `build` receives the latest turn of the (alias-resolved) thread. */
export interface ProviderEventBuilder {
  readonly _tag: "ProviderEventBuilder";
  readonly label: string;
  readonly threadId: ThreadId;
  readonly build: (
    turn: StubTurn,
    ctx: EventContext,
  ) => Effect.Effect<BuiltProviderEvents, StepFailed>;
}

const providerTurn = (
  turn: StubTurn,
  status: OrchestrationV2ProviderTurn["status"],
  completedAt: DateTime.Utc | null,
  usedTokens?: number,
): Extract<ProviderAdapter.ProviderAdapterEvent, { readonly type: "provider_turn.updated" }> => ({
  type: "provider_turn.updated",
  driver: turn.driver,
  providerTurn: {
    id: turn.providerTurnId,
    providerThreadId: turn.providerThreadId,
    nodeId: turn.rootNodeId,
    runAttemptId: turn.attemptId,
    nativeTurnRef: {
      driver: turn.driver,
      nativeId: `native:${turn.attemptId}`,
      strength: "strong",
    },
    ordinal: turn.ordinal,
    status,
    startedAt: turn.startedAt,
    completedAt,
    ...(turn.contextDeferred === true ? { contextDeferred: true } : {}),
    ...(usedTokens === undefined
      ? {}
      : { tokenUsage: { usedTokens, updatedAt: DateTime.formatIso(turn.startedAt) } }),
  },
});

const providerTurnIs =
  (turn: StubTurn, status: OrchestrationV2ProviderTurn["status"]) =>
  (event: OrchestrationV2DomainEvent) =>
    event.type === "provider-turn.updated" &&
    event.threadId === turn.threadId &&
    event.payload.id === turn.providerTurnId &&
    event.payload.status === status;

const runIs =
  (turn: StubTurn, status: "completed" | "interrupted" | "failed") =>
  (event: OrchestrationV2DomainEvent) =>
    event.type === "run.updated" &&
    event.threadId === turn.threadId &&
    event.payload.id === turn.runId &&
    event.payload.status === status;

const turnItemIs = (turn: StubTurn, id: TurnItemId) => (event: OrchestrationV2DomainEvent) =>
  event.type === "turn-item.updated" && event.threadId === turn.threadId && event.payload.id === id;

const runtimeRequestIs =
  (turn: StubTurn, id: RuntimeRequestId) => (event: OrchestrationV2DomainEvent) =>
    event.type === "runtime-request.updated" &&
    event.threadId === turn.threadId &&
    event.payload.id === id;

const builder = (
  threadId: ThreadId,
  label: string,
  build: ProviderEventBuilder["build"],
): ProviderEventBuilder => ({ _tag: "ProviderEventBuilder", label, threadId, build });

const runtimeRequest = (
  turn: StubTurn,
  id: RuntimeRequestId,
  kind: OrchestrationV2RuntimeRequest["kind"],
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
  createdAt: DateTime.Utc,
): ProviderAdapter.ProviderAdapterEvent => ({
  type: "runtime_request.updated",
  driver: turn.driver,
  threadId: turn.threadId,
  runtimeRequest: {
    id,
    nodeId: turn.rootNodeId,
    providerTurnId: turn.providerTurnId,
    nativeRequestRef: { driver: turn.driver, nativeId: `native-req:${id}`, strength: "strong" },
    kind,
    status: "pending",
    responseCapability,
    createdAt,
    resolvedAt: null,
  },
});

type WorkflowAgent = NonNullable<OrchestrationV2Subagent["workflow"]>["agents"][number];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A turn item without the ids and times the latest turn supplies. */
export type StoryTurnItem = DistributiveOmit<
  OrchestrationV2TurnItem,
  | "id"
  | "threadId"
  | "runId"
  | "nodeId"
  | "providerThreadId"
  | "providerTurnId"
  | "nativeItemRef"
  | "parentItemId"
  | "ordinal"
  | "title"
  | "startedAt"
  | "completedAt"
  | "updatedAt"
> & { readonly id: string };

const settledItemStatuses = new Set<OrchestrationV2TurnItem["status"]>([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const retained = (ids: ReadonlyArray<string> | undefined) =>
  ids === undefined
    ? {}
    : { retainedRuntimeRequestIds: ids.map((id) => RuntimeRequestId.make(id)) };

const childProviderThreadId = (child: ThreadId) =>
  ProviderThreadId.make(`provider-thread:native:${child}`);
const childSubagentId = (child: ThreadId) => NodeId.make(`node:native:${child}`);

/** Native provider events for `Story.emit`, aimed at the latest turn of a thread. */
export const ProviderEvents = {
  turnRunning: (threadId: ThreadId, usedTokens?: number) =>
    builder(threadId, "turn running", (turn) =>
      Effect.succeed({
        events: [providerTurn(turn, "running", null, usedTokens)],
        ingested: providerTurnIs(turn, "running"),
      }),
    ),

  turnCompletedSnapshot: (threadId: ThreadId) =>
    builder(
      threadId,
      "turn completed snapshot",
      Effect.fn("Story.Provider.turnCompletedSnapshot")(function* (turn) {
        const now = yield* DateTime.now;
        return {
          events: [providerTurn(turn, "completed", now)],
          ingested: providerTurnIs(turn, "completed"),
        };
      }),
    ),

  /** Running snapshots of one turn whose usage climbs from `from`, against a known compaction point. */
  usageTicks: (threadId: ThreadId, from: number, count: number, autoCompactThreshold: number) =>
    builder(threadId, `${count} usage ticks from ${from}`, (turn) =>
      Effect.succeed({
        events: Array.from({ length: count }, (_, tick) => {
          const event = providerTurn(turn, "running", null, from + tick);
          return {
            ...event,
            providerTurn: {
              ...event.providerTurn,
              tokenUsage: { ...event.providerTurn.tokenUsage!, autoCompactThreshold },
            },
          };
        }),
      }),
    ),

  assistantMessage: (threadId: ThreadId, text: string) =>
    builder(
      threadId,
      `assistant ${JSON.stringify(clip(text, 28))}`,
      Effect.fn("Story.Provider.assistantMessage")(function* (turn, ctx) {
        const { turnItems } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const now = yield* DateTime.now;
        const messageId = ctx.nextMessageId("assistant");
        const itemId = TurnItemId.make(`item:${messageId}`);
        const scope = { threadId: turn.threadId, runId: turn.runId, nodeId: turn.rootNodeId };
        return {
          events: [
            {
              type: "message.updated",
              driver: turn.driver,
              message: {
                id: messageId,
                ...scope,
                role: "assistant",
                text,
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              type: "turn_item.updated",
              driver: turn.driver,
              turnItem: {
                id: itemId,
                ...scope,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal:
                  turn.runOrdinal * 100 +
                  turnItems.filter((item) => item.runId === turn.runId).length +
                  1,
                type: "assistant_message",
                status: "completed",
                title: null,
                messageId,
                text,
                streaming: false,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
          ],
          ingested: turnItemIs(turn, itemId),
        };
      }),
    ),

  /** `retainRequests` names runtime requests that outlive the turn, such as a child's question. */
  turnCompleted: (
    threadId: ThreadId,
    options: {
      readonly retainRequests?: ReadonlyArray<string>;
      readonly childTurnsContinue?: true;
    } = {},
  ) =>
    builder(
      threadId,
      "turn completed",
      Effect.fn("Story.Provider.turnCompleted")(function* (turn, ctx) {
        const { runs } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const run = runs.find((candidate) => candidate.id === turn.runId);
        return {
          events: [
            {
              type: "turn.terminal",
              driver: turn.driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
              ...(options.childTurnsContinue === true ? { childTurnsContinue: true } : {}),
              ...retained(options.retainRequests),
            },
          ],
          // A run a Stop already ended emits no run update.
          ingested:
            run?.status === "interrupted"
              ? providerTurnIs(turn, "completed")
              : runIs(turn, "completed"),
        };
      }),
    ),

  turnInterrupted: (
    threadId: ThreadId,
    options: { readonly promptDropped?: true; readonly childTurnsContinue?: true } = {},
  ) =>
    builder(
      threadId,
      "turn interrupted",
      Effect.fn("Story.Provider.turnInterrupted")(function* (turn, ctx) {
        const { runs } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const run = runs.find((candidate) => candidate.id === turn.runId);
        return {
          events: [
            {
              type: "turn.terminal",
              driver: turn.driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "interrupted",
              ...options,
              failure: null,
              threadDisposition: "reusable",
            },
          ],
          // A run this turn no longer owns (restarted, already settled) emits no run update.
          ingested:
            run?.status === "running" && run.activeAttemptId === turn.attemptId
              ? runIs(turn, "interrupted")
              : providerTurnIs(turn, "interrupted"),
        };
      }),
    ),

  approvalRequest: (
    threadId: ThreadId,
    input: {
      readonly id: string;
      readonly supportsFeedback?: boolean;
      /** Asked by background work, so it belongs to the session and not to the latest turn. */
      readonly background?: true;
    },
  ) =>
    builder(
      threadId,
      `approval (${input.id})`,
      Effect.fn("Story.Provider.approvalRequest")(function* (turn) {
        const requestId = RuntimeRequestId.make(input.id);
        const capability = {
          type: "live" as const,
          providerSessionId: turn.providerSessionId,
          ...(input.supportsFeedback === undefined
            ? {}
            : { supportsFeedback: input.supportsFeedback }),
        };
        const now = yield* DateTime.now;
        const request = runtimeRequest(turn, requestId, "command", capability, now);
        if (input.background !== true || request.type !== "runtime_request.updated") {
          return { events: [request], ingested: runtimeRequestIs(turn, requestId) };
        }
        const nodeId = NodeId.make(`node:${input.id}`);
        const itemId = TurnItemId.make(`item:${input.id}`);
        const shared = {
          threadId: turn.threadId,
          runId: null,
          providerThreadId: turn.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          status: "waiting" as const,
          startedAt: now,
          completedAt: null,
        };
        return {
          events: [
            {
              type: "node.updated",
              driver: turn.driver,
              node: {
                ...shared,
                id: nodeId,
                parentNodeId: turn.rootNodeId,
                rootNodeId: turn.rootNodeId,
                kind: "approval_request",
                countsForRun: false,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
              },
            },
            {
              ...request,
              runtimeRequest: { ...request.runtimeRequest, nodeId, providerTurnId: null },
            },
            {
              type: "turn_item.updated",
              driver: turn.driver,
              turnItem: {
                ...shared,
                id: itemId,
                nodeId,
                parentItemId: null,
                ordinal: 1,
                title: null,
                updatedAt: now,
                type: "approval_request",
                requestId,
                requestKind: "command",
                prompt: "rm -rf build",
              },
            },
          ],
          ingested: turnItemIs(turn, itemId),
        };
      }),
    ),

  userInputRequest: (
    threadId: ThreadId,
    input: { readonly id: string; readonly responseMode?: "live" | "message" },
  ) =>
    builder(
      threadId,
      `question (${input.id})`,
      Effect.fn("Story.Provider.userInputRequest")(function* (turn) {
        const now = yield* DateTime.now;
        const requestId = RuntimeRequestId.make(input.id);
        if (input.responseMode !== "message") {
          const capability = { type: "live" as const, providerSessionId: turn.providerSessionId };
          return {
            events: [runtimeRequest(turn, requestId, "user_input", capability, now)],
            ingested: runtimeRequestIs(turn, requestId),
          };
        }
        const itemId = TurnItemId.make(`item:${input.id}`);
        return {
          events: [
            runtimeRequest(turn, requestId, "user_input", { type: "message" }, now),
            {
              type: "turn_item.updated",
              driver: turn.driver,
              turnItem: {
                id: itemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turn.runOrdinal * 100 + 50,
                type: "user_input_request",
                status: "waiting",
                title: null,
                requestId,
                questions: [],
                responseMode: "message",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
          ingested: turnItemIs(turn, itemId),
        };
      }),
    ),

  plan: (
    threadId: ThreadId,
    input:
      | { readonly id: string; readonly kind: "proposed_plan"; readonly markdown: string }
      | {
          readonly id: string;
          readonly kind: "todo_list";
          readonly steps: ReadonlyArray<{
            readonly id: string;
            readonly text: string;
            readonly status: "pending" | "running" | "completed";
          }>;
        },
  ) =>
    builder(threadId, `plan ${input.id} (${input.kind})`, (turn) => {
      const planId = PlanId.make(input.id);
      const scope = {
        id: planId,
        threadId: turn.threadId,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        status: "active" as const,
      };
      return Effect.succeed({
        events: [
          {
            type: "plan.updated",
            driver: turn.driver,
            plan:
              input.kind === "proposed_plan"
                ? { ...scope, kind: "proposed_plan", markdown: input.markdown }
                : { ...scope, kind: "todo_list", steps: [...input.steps] },
          },
        ],
        ingested: (event) =>
          event.type === "plan.updated" &&
          event.threadId === turn.threadId &&
          event.payload.id === planId,
      });
    }),

  /** Claude retires a task list this way when a later one, also in a later turn, replaces it. */
  supersedePlan: (threadId: ThreadId, id: string) =>
    builder(
      threadId,
      `supersede plan ${id}`,
      Effect.fn("Story.Provider.supersedePlan")(function* (turn, ctx) {
        const { plans } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const plan = plans.find((candidate) => candidate.id === id);
        if (plan === undefined) {
          return yield* new StepFailed({ message: `Provider.supersedePlan: no plan ${id}` });
        }
        return {
          events: [
            {
              type: "plan.updated",
              driver: turn.driver,
              plan:
                plan.kind === "todo_list"
                  ? { ...plan, status: "superseded", replacedByRunId: turn.runId }
                  : { ...plan, status: "superseded" },
            },
          ],
          ingested: (event) =>
            event.type === "plan.updated" &&
            event.payload.id === plan.id &&
            event.payload.status === "superseded",
        };
      }),
    ),

  /** ACP session plans keep their first run while a later turn edits and then removes them. */
  editAndRemoveTaskList: (threadId: ThreadId, id: string, text: string) =>
    builder(
      threadId,
      `edit and remove task list ${id}`,
      Effect.fn("Story.Provider.editAndRemoveTaskList")(function* (turn, ctx) {
        const { plans } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const plan = plans.find((candidate) => candidate.id === id);
        if (plan?.kind !== "todo_list") {
          return yield* new StepFailed({
            message: `Provider.editAndRemoveTaskList: no task list ${id}`,
          });
        }
        const edited = { ...plan, steps: [{ id: "step-1", text, status: "pending" as const }] };
        return {
          events: [
            { type: "plan.updated", driver: turn.driver, plan: edited },
            {
              type: "plan.updated",
              driver: turn.driver,
              plan: { ...edited, status: "superseded" },
            },
          ],
          ingested: (event) =>
            event.type === "plan.updated" &&
            event.payload.id === plan.id &&
            event.payload.status === "superseded",
        };
      }),
    ),

  contextUsage: (
    threadId: ThreadId,
    usage: { readonly usedTokens: number; readonly maxTokens: number },
  ) =>
    builder(
      threadId,
      `contextUsage (${usage.usedTokens}/${usage.maxTokens})`,
      Effect.fn("Story.Provider.contextUsage")(function* (turn, ctx) {
        const { providerThreads } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const providerThread = providerThreads.find((pt) => pt.id === turn.providerThreadId);
        if (providerThread === undefined) {
          return yield* new StepFailed({
            message: `Provider.contextUsage: no provider thread ${turn.providerThreadId}`,
          });
        }
        const now = yield* DateTime.now;
        return {
          events: [
            {
              type: "provider_thread.updated",
              driver: turn.driver,
              providerThread: {
                ...providerThread,
                contextUsage: { ...usage, updatedAt: now },
                updatedAt: now,
              },
            },
          ],
          ingested: (event) =>
            event.type === "provider-thread.updated" &&
            event.threadId === turn.threadId &&
            event.payload.id === turn.providerThreadId &&
            event.payload.contextUsage?.usedTokens === usage.usedTokens,
        };
      }),
    ),

  commandItem: (
    threadId: ThreadId,
    input: {
      readonly id: string;
      readonly command: string;
      readonly status?: "running" | "completed" | "failed" | "interrupted";
    },
  ) =>
    builder(
      threadId,
      `command ${input.id} (${input.status ?? "running"})`,
      Effect.fn("Story.Provider.commandItem")(function* (turn) {
        const now = yield* DateTime.now;
        const itemId = TurnItemId.make(input.id);
        const status = input.status ?? "running";
        return {
          events: [
            {
              type: "turn_item.updated",
              driver: turn.driver,
              turnItem: {
                id: itemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId: turn.rootNodeId,
                providerThreadId: turn.providerThreadId,
                providerTurnId: turn.providerTurnId,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "command_execution",
                status,
                title: null,
                input: input.command,
                startedAt: now,
                completedAt: status === "running" ? null : now,
                updatedAt: now,
              },
            },
          ],
          ingested: (event) =>
            turnItemIs(turn, itemId)(event) &&
            event.type === "turn-item.updated" &&
            event.payload.status === status,
        };
      }),
    ),
  /** The root turn fails; `childTurnsContinue` leaves its native children running. */
  turnFailed: (
    threadId: ThreadId,
    input: {
      readonly message: string;
      readonly class?: OrchestrationV2ProviderFailure["class"];
      readonly code?: string;
      readonly resetInMs?: number;
      readonly childTurnsContinue?: boolean;
      readonly promptDropped?: true;
      /** The provider's last retry before giving up, which started this long ago. */
      readonly retry?: OrchestrationV2ProviderRetry & { readonly startedMsAgo: number };
    },
  ) =>
    builder(
      threadId,
      `turn failed${input.childTurnsContinue === true ? " (children continue)" : ""}`,
      Effect.fn("Story.Provider.turnFailed")(function* (turn) {
        const now = yield* DateTime.now;
        return {
          events: [
            {
              type: "turn.terminal",
              driver: turn.driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.runOrdinal,
              failureItemOrdinal: turn.runOrdinal * 100 + 99,
              status: "failed",
              failure: {
                class: input.class ?? "provider_error",
                message: input.message,
                code: input.code ?? null,
                retryable: false,
                ...(input.resetInMs === undefined
                  ? {}
                  : {
                      resetAt: DateTime.formatIso(
                        DateTime.add(now, { milliseconds: input.resetInMs }),
                      ),
                    }),
              },
              ...(input.promptDropped === true ? { promptDropped: true } : {}),
              ...(input.retry === undefined
                ? {}
                : {
                    retry: {
                      attempt: input.retry.attempt,
                      maxAttempts: input.retry.maxAttempts,
                      retryDelayMs: input.retry.retryDelayMs,
                    },
                    retryStartedAt: DateTime.subtract(now, {
                      milliseconds: input.retry.startedMsAgo,
                    }),
                  }),
              threadDisposition: "reusable",
              ...(input.childTurnsContinue === true ? { childTurnsContinue: true } : {}),
            },
          ],
          ingested: runIs(turn, "failed"),
        };
      }),
    ),

  /**
   * The event stream ends without a terminal for the turn. The run stops the provider turn
   * before it settles, so the step waits for nothing.
   */
  streamEnded: (threadId: ThreadId) =>
    builder(threadId, "event stream ended", () => Effect.succeed({ events: [], end: "eof" })),

  /** The event stream fails; `raisedByT3` marks a release T3 started, not a dead process. */
  streamFailed: (
    threadId: ThreadId,
    input: { readonly cause: string; readonly raisedByT3?: boolean },
  ) =>
    builder(
      threadId,
      `event stream failed (${input.raisedByT3 === true ? "released by T3" : input.cause})`,
      (turn) =>
        Effect.succeed({
          events: [],
          end: new ProviderAdapter.ProviderAdapterEventStreamError({
            driver: turn.driver,
            providerSessionId: turn.providerSessionId,
            cause: input.cause,
            ...(input.raisedByT3 === undefined ? {} : { raisedByT3: input.raisedByT3 }),
          }),
        }),
    ),

  /**
   * A native child the provider runs for the thread's latest run, reported through the parent's
   * stream. `members` enrolls workflow member threads the child may create later.
   */
  nativeChild: (
    threadId: ThreadId,
    input: {
      readonly child: ThreadId;
      readonly status: "running" | "completed" | "failed" | "interrupted";
      readonly nativeTaskId?: string;
      readonly members?: ReadonlyArray<ThreadId>;
      readonly result?: string;
      /** The model the provider reports the child running on, once it knows. */
      readonly model?: string;
      readonly modelSelection?: ModelSelection;
    },
  ) =>
    builder(
      threadId,
      `native child ${input.child} (${input.status})`,
      Effect.fn("Story.Provider.nativeChild")(function* (turn, ctx) {
        const { thread } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const now = yield* DateTime.now;
        const subagentId = childSubagentId(input.child);
        const settled = input.status !== "running";
        const childRootNodeId = NodeId.make(`node:native:${input.child}:root`);
        return {
          events: [
            {
              type: "app_thread.created",
              driver: turn.driver,
              createOnly: true,
              appThread: {
                ...thread,
                id: input.child,
                title: `native ${input.child}`,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: turn.threadId,
                  relationshipToParent: "subagent",
                  rootThreadId: thread.lineage.rootThreadId,
                },
                forkedFrom: null,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              type: "subagent.updated",
              driver: turn.driver,
              subagent: {
                id: subagentId,
                threadId: turn.threadId,
                runId: turn.runId,
                parentNodeId: turn.rootNodeId,
                origin: "provider_native",
                createdBy: "agent",
                driver: turn.driver,
                providerInstanceId: turn.instanceId,
                providerThreadId: childProviderThreadId(input.child),
                childThreadId: input.child,
                nativeTaskRef:
                  input.nativeTaskId === undefined
                    ? null
                    : { driver: turn.driver, nativeId: input.nativeTaskId, strength: "strong" },
                prompt: `work for ${input.child}`,
                title: input.child,
                model: input.model ?? null,
                ...(input.modelSelection === undefined
                  ? {}
                  : { modelSelection: input.modelSelection }),
                status: input.status,
                result: input.result ?? null,
                startedAt: now,
                completedAt: settled ? now : null,
                updatedAt: now,
                ...(input.members === undefined
                  ? {}
                  : {
                      workflow: {
                        phases: [],
                        agents: input.members.map((member, index): WorkflowAgent => ({
                          index,
                          label: `member ${index}`,
                          state: "running",
                          childThreadId: member,
                        })),
                      },
                    }),
              },
            },
            // Like the Claude adapter: the child's runless root turn follows the task.
            {
              type: "node.updated",
              driver: turn.driver,
              node: {
                id: childRootNodeId,
                threadId: input.child,
                runId: null,
                parentNodeId: null,
                rootNodeId: childRootNodeId,
                kind: "root_turn",
                status: input.status,
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: settled ? now : null,
              },
            },
          ],
          ingested: (event) =>
            event.type === "subagent.updated" &&
            event.payload.id === subagentId &&
            event.payload.status === input.status,
        };
      }),
    ),

  /**
   * A thread a native child creates under itself, such as a workflow member. With `title` or
   * `modelSelection` the provider offers that metadata for the thread each time it reports it.
   */
  nativeGrandchild: (
    threadId: ThreadId,
    input: {
      readonly parent: ThreadId;
      readonly child: ThreadId;
      readonly title?: string;
      readonly modelSelection?: ModelSelection;
    },
  ) =>
    builder(
      threadId,
      `native thread ${input.child} under ${input.parent}${input.title === undefined ? "" : ` (${input.title})`}`,
      Effect.fn("Story.Provider.nativeGrandchild")(function* (turn, ctx) {
        const { thread } = yield* projectionOf(ctx.orchestrator, input.parent);
        const now = yield* DateTime.now;
        const offersMetadata = input.title !== undefined || input.modelSelection !== undefined;
        return {
          events: [
            {
              type: "app_thread.created",
              driver: turn.driver,
              ...(offersMetadata ? {} : { createOnly: true }),
              appThread: {
                ...thread,
                id: input.child,
                title: input.title ?? `native ${input.child}`,
                modelSelection: input.modelSelection ?? thread.modelSelection,
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: input.parent,
                  relationshipToParent: "subagent",
                  rootThreadId: thread.lineage.rootThreadId,
                },
                forkedFrom: null,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
          ingested: (event) =>
            (event.type === "thread.created" || event.type === "thread.metadata-updated") &&
            event.threadId === input.child,
        };
      }),
    ),

  /** A turn on a native child's own provider thread, reported through the parent's stream. */
  nativeChildTurn: (
    threadId: ThreadId,
    input: {
      readonly child: ThreadId;
      readonly ordinal: number;
      readonly status: "running" | "completed";
    },
  ) =>
    builder(
      threadId,
      `native child ${input.child} turn ${input.ordinal} (${input.status})`,
      Effect.fn("Story.Provider.nativeChildTurn")(function* (turn) {
        const now = yield* DateTime.now;
        const id = ProviderTurnId.make(`provider-turn:native:${input.child}:${input.ordinal}`);
        return {
          events: [
            {
              type: "provider_turn.updated",
              driver: turn.driver,
              threadId: input.child,
              providerTurn: {
                id,
                providerThreadId: childProviderThreadId(input.child),
                nodeId: NodeId.make(`node:native:${input.child}:turn:${input.ordinal}`),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: input.ordinal,
                status: input.status,
                startedAt: now,
                completedAt: input.status === "running" ? null : now,
              },
            },
          ],
          ingested: (event) =>
            event.type === "provider-turn.updated" &&
            event.payload.id === id &&
            event.payload.status === input.status,
        };
      }),
    ),

  /**
   * An assistant message snapshot on `threadId`'s latest run, or on a native `child` thread.
   * Streaming snapshots may be held back by paragraph streaming, so the step only settles.
   */
  assistantSnapshot: (
    threadId: ThreadId,
    input: {
      readonly id: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly child?: ThreadId;
    },
  ) =>
    builder(
      threadId,
      `assistant ${input.streaming ? "streaming" : "final"} ${JSON.stringify(clip(input.text, 24))}`,
      Effect.fn("Story.Provider.assistantSnapshot")(function* (turn) {
        const now = yield* DateTime.now;
        const messageId = MessageId.make(input.id);
        const itemId = TurnItemId.make(`item:${input.id}`);
        const scope =
          input.child === undefined
            ? { threadId: turn.threadId, runId: turn.runId, nodeId: turn.rootNodeId }
            : { threadId: input.child, runId: null, nodeId: null };
        return {
          events: [
            {
              type: "message.updated",
              driver: turn.driver,
              message: {
                id: messageId,
                ...scope,
                role: "assistant",
                text: input.text,
                attachments: [],
                streaming: input.streaming,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              type: "turn_item.updated",
              driver: turn.driver,
              turnItem: {
                id: itemId,
                ...scope,
                providerThreadId:
                  input.child === undefined
                    ? turn.providerThreadId
                    : childProviderThreadId(input.child),
                providerTurnId: input.child === undefined ? turn.providerTurnId : null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: turn.runOrdinal * 100 + 10,
                type: "assistant_message",
                status: input.streaming ? "running" : "completed",
                title: null,
                messageId,
                text: input.text,
                streaming: input.streaming,
                startedAt: now,
                completedAt: input.streaming ? null : now,
                updatedAt: now,
              },
            },
          ],
          ...(input.streaming
            ? {}
            : {
                ingested: (event: OrchestrationV2DomainEvent) =>
                  event.type === "turn-item.updated" &&
                  event.payload.id === itemId &&
                  event.payload.status === "completed",
              }),
        };
      }),
    ),

  /** The provider thread's background task roster, as a snapshot after each change. */
  backgroundTasks: (
    threadId: ThreadId,
    tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  ) =>
    builder(
      threadId,
      `background tasks [${tasks.map((task) => task.taskId).join(", ")}]`,
      Effect.fn("Story.Provider.backgroundTasks")(function* (turn, ctx) {
        const { providerThreads } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const providerThread = providerThreads.find((pt) => pt.id === turn.providerThreadId);
        if (providerThread === undefined) {
          return yield* new StepFailed({
            message: `Provider.backgroundTasks: no provider thread ${turn.providerThreadId}`,
          });
        }
        const now = yield* DateTime.now;
        return {
          events: [
            {
              type: "provider_thread.updated",
              driver: turn.driver,
              providerThread: { ...providerThread, pendingBackgroundTasks: tasks, updatedAt: now },
              pendingBackgroundWork: tasks.length > 0,
            },
          ],
          ingested: (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.id === turn.providerThreadId &&
            (event.payload.pendingBackgroundTasks ?? []).length === tasks.length,
        };
      }),
    ),

  /** Any turn item on the latest turn, such as a tool call, file change or answer. */
  turnItem: (threadId: ThreadId, item: StoryTurnItem) =>
    builder(
      threadId,
      `${item.type} ${item.id} (${item.status})`,
      Effect.fn("Story.Provider.turnItem")(function* (turn, ctx) {
        const { turnItems } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const now = yield* DateTime.now;
        const itemId = TurnItemId.make(item.id);
        const turnItem: OrchestrationV2TurnItem = {
          ...item,
          id: itemId,
          threadId: turn.threadId,
          runId: turn.runId,
          nodeId: turn.rootNodeId,
          providerThreadId: turn.providerThreadId,
          providerTurnId: turn.providerTurnId,
          nativeItemRef: null,
          parentItemId: null,
          ordinal:
            turn.runOrdinal * 100 +
            turnItems.filter((existing) => existing.runId === turn.runId).length +
            1,
          title: null,
          startedAt: now,
          completedAt: settledItemStatuses.has(item.status) ? now : null,
          updatedAt: now,
        };
        return {
          events: [{ type: "turn_item.updated", driver: turn.driver, turnItem }],
          ingested: (event) =>
            turnItemIs(turn, itemId)(event) &&
            event.type === "turn-item.updated" &&
            event.payload.status === item.status,
        };
      }),
    ),

  restartPromptRecorded: (threadId: ThreadId) =>
    builder(threadId, "restart prompt recorded", (turn) =>
      Effect.succeed({
        events: turn.carriedSteerMessageIds.map((messageId) => ({
          type: "steer.updated" as const,
          driver: turn.driver,
          threadId,
          runId: turn.runId,
          messageId,
          status: "completed" as const,
        })),
      }),
    ),

  /** The provider reports the thread's latest steer as queued (`pending`), read (`completed`) or dropped (`cancelled`). */
  steerUpdated: (
    threadId: ThreadId,
    input: {
      readonly status: "pending" | "completed" | "cancelled";
      readonly atPromptStart?: true;
    },
  ) =>
    builder(
      threadId,
      `steer ${input.status}${input.atPromptStart === true ? " at prompt start" : ""}`,
      Effect.fn("Story.Provider.steerUpdated")(function* (turn, ctx) {
        const { turnItems, messages, runs } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const run = runs.find((candidate) => candidate.id === turn.runId);
        const steer = turnItems.findLast(
          (item) =>
            (item.type === "user_message" &&
              (item.inputIntent === "steer" || item.inputIntent === "promoted_queued_to_steer")) ||
            (item.type === "notification" &&
              item.runId === turn.runId &&
              (run === undefined ||
                item.id !== IdAllocator.derive.userTurnItem({ messageId: run.userMessageId }))),
        );
        const messageId = messages.find(
          (message) => IdAllocator.derive.userTurnItem({ messageId: message.id }) === steer?.id,
        )?.id;
        if (steer?.runId == null || messageId === undefined) {
          return yield* new StepFailed({
            message: `Provider.steerUpdated: ${turn.threadId} has no steer`,
          });
        }
        return {
          events: [
            {
              type: "steer.updated",
              driver: turn.driver,
              threadId: turn.threadId,
              runId: steer.runId,
              messageId,
              status: input.status,
              ...(input.atPromptStart === undefined ? {} : { atPromptStart: input.atPromptStart }),
            },
          ],
          // A repeated status, or a launch notice dropped unread, changes nothing.
          ...(steer.status === input.status ||
          (steer.type === "notification" && input.status === "cancelled")
            ? {}
            : {
                ingested: (event: OrchestrationV2DomainEvent) =>
                  event.type === "turn-item.updated" &&
                  event.payload.id === steer.id &&
                  event.payload.status === input.status,
              }),
        };
      }),
    ),

  /**
   * The provider rewound its native thread: only the turns of the runs at `keepRuns` ordinals
   * remain in its history, as after a native `/rewind`.
   */
  threadRewound: (threadId: ThreadId, input: { readonly keepRuns: ReadonlyArray<number> }) =>
    builder(
      threadId,
      `native thread rewound (keeps runs [${input.keepRuns.join(", ")}])`,
      Effect.fn("Story.Provider.threadRewound")(function* (turn, ctx) {
        const projection = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const providerThread = projection.providerThreads.find(
          (candidate) => candidate.id === turn.providerThreadId,
        );
        if (providerThread === undefined) {
          return yield* new StepFailed({
            message: `Provider.threadRewound: no provider thread ${turn.providerThreadId}`,
          });
        }
        const retainedNativeTurnIds = projection.runs
          .filter((run) => input.keepRuns.includes(run.ordinal))
          .flatMap(
            (run) =>
              projection.providerTurns.find((pt) => pt.runAttemptId === run.activeAttemptId)
                ?.nativeTurnRef?.nativeId ?? [],
          );
        const now = yield* DateTime.now;
        return {
          events: [
            {
              type: "provider_thread.updated",
              driver: turn.driver,
              providerThread: { ...providerThread, updatedAt: now },
              retainedNativeTurnIds,
            },
          ],
          ingested: (event) =>
            event.type === "provider-thread.updated" && event.payload.id === turn.providerThreadId,
        };
      }),
    ),

  /** The agent changed a selected option itself, such as leaving plan mode. */
  optionChanged: (
    threadId: ThreadId,
    input: {
      readonly id: string;
      readonly from: string;
      readonly to: string;
      readonly instanceId?: ProviderInstanceId;
    },
  ) =>
    builder(threadId, `option ${input.id}: ${input.from} → ${input.to}`, (turn) =>
      Effect.succeed({
        events: [
          {
            type: "thread_model_selection.updated",
            driver: turn.driver,
            threadId: turn.threadId,
            instanceId: input.instanceId ?? turn.instanceId,
            changes: [{ id: input.id, from: input.from, to: input.to }],
          },
        ],
        ingested: (event) =>
          event.type === "thread.model-selection-updated" && event.threadId === turn.threadId,
      }),
    ),

  /** The adapter sends the turn's stored root node again unchanged, as it does with each delta. */
  rootNodeRepeated: (threadId: ThreadId) =>
    builder(
      threadId,
      "root node repeated",
      Effect.fn("Story.Provider.rootNodeRepeated")(function* (turn, ctx) {
        const { nodes } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const node = nodes.find((candidate) => candidate.id === turn.rootNodeId);
        if (node === undefined) {
          return yield* new StepFailed({
            message: `Provider.rootNodeRepeated: no stored node ${turn.rootNodeId}`,
          });
        }
        return { events: [{ type: "node.updated", driver: turn.driver, node }] };
      }),
    ),

  /** Emits `event` without waiting for what it stores, for events the server may ignore. */
  noWait: (event: ProviderEventBuilder): ProviderEventBuilder =>
    builder(event.threadId, `${event.label} (no wait)`, (turn, ctx) =>
      event.build(turn, ctx).pipe(
        Effect.map((built) => ({
          events: built.events,
          ...(built.end === undefined ? {} : { end: built.end }),
        })),
      ),
    ),

  /** Sends `event` from the thread's previous turn, as a superseded attempt's late output. */
  fromPreviousTurn: (event: ProviderEventBuilder): ProviderEventBuilder =>
    builder(event.threadId, `${event.label} (previous turn)`, (turn, ctx) =>
      turn.previous === undefined
        ? Effect.fail(new StepFailed({ message: `${turn.threadId} has no previous turn` }))
        : event.build(turn.previous, ctx),
    ),
};
