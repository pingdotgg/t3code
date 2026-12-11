import {
  type MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  PlanId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as Orchestrator from "../Orchestrator.ts";
import { clip } from "./Match.ts";
import { StepFailed } from "./Report.ts";
import type { StubTurn } from "./StubAdapter.ts";
import { projectionOf } from "./ThreadCommands.ts";

export interface EventContext {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly nextMessageId: (prefix: string) => MessageId;
}

export interface BuiltProviderEvents {
  readonly events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>;
  /** The committed domain event that shows the server finished ingesting `events`. */
  readonly ingested: (event: OrchestrationV2DomainEvent) => boolean;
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
): Extract<ProviderAdapter.ProviderAdapterV2Event, { readonly type: "provider_turn.updated" }> => ({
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
  (turn: StubTurn, status: "completed" | "interrupted") => (event: OrchestrationV2DomainEvent) =>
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
): ProviderAdapter.ProviderAdapterV2Event => ({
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

/** Native provider events for `Story.emit`, aimed at the latest turn of a thread. */
export const ProviderEvents = {
  turnRunning: (threadId: ThreadId) =>
    builder(threadId, "turn running", (turn) =>
      Effect.succeed({
        events: [providerTurn(turn, "running", null)],
        ingested: providerTurnIs(turn, "running"),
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

  turnCompleted: (threadId: ThreadId) =>
    builder(
      threadId,
      "turn completed",
      Effect.fn("Story.Provider.turnCompleted")(function* (turn) {
        const now = yield* DateTime.now;
        return {
          events: [
            providerTurn(turn, "completed", now),
            {
              type: "turn.terminal",
              driver: turn.driver,
              providerThreadId: turn.providerThreadId,
              providerTurnId: turn.providerTurnId,
              runOrdinal: turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            },
          ],
          ingested: runIs(turn, "completed"),
        };
      }),
    ),

  turnInterrupted: (threadId: ThreadId, options: { readonly promptDropped?: true } = {}) =>
    builder(
      threadId,
      "turn interrupted",
      Effect.fn("Story.Provider.turnInterrupted")(function* (turn, ctx) {
        const { runs } = yield* projectionOf(ctx.orchestrator, turn.threadId);
        const run = runs.find((candidate) => candidate.id === turn.runId);
        const now = yield* DateTime.now;
        const interrupted = providerTurn(turn, "interrupted", now);
        return {
          events: [
            {
              ...interrupted,
              providerTurn: { ...interrupted.providerTurn, ...options },
            },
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

  approvalRequest: (threadId: ThreadId, input: { readonly id: string }) =>
    builder(
      threadId,
      `approval (${input.id})`,
      Effect.fn("Story.Provider.approvalRequest")(function* (turn) {
        const requestId = RuntimeRequestId.make(input.id);
        const capability = { type: "live" as const, providerSessionId: turn.providerSessionId };
        return {
          events: [runtimeRequest(turn, requestId, "command", capability, yield* DateTime.now)],
          ingested: runtimeRequestIs(turn, requestId),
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
};
