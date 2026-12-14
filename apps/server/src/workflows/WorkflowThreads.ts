// An agent's thread as a workflow step reads it: the tokens its turns used, priced as the Usage page prices them,
// and run-less posts into a thread (such as keeper-less bot rooms) without starting an agent turn.
import {
  EventId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
  type UsageTokenTotals,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import { ClaudeManagedMcpConfig } from "../fork/claudeMcpWall.ts";
import type * as BotMemory from "../fork/botMemory.ts";
import type * as BotSeen from "../fork/botSeen.ts";
import type * as PlacementMachines from "../fork/placementMachines.ts";

export const ThreadUsage = Schema.Struct({
  turns: Schema.Number,
  /** Input tokens, cache reads and cache writes apart from the rest. */
  inputTokens: Schema.Number,
  cachedInputTokens: Schema.Number,
  cacheCreationTokens: Schema.Number,
  /** Output tokens, reasoning among them. */
  outputTokens: Schema.Number,
  reasoningTokens: Schema.Number,
  /** Turns whose tokens the provider gave only in part, or not at all. */
  incompleteTurns: Schema.Number,
  /** What the turns cost, in dollars: null unless every turn is complete and every token priced. */
  costUsd: Schema.NullOr(Schema.Number),
  /** What the priced tokens cost, in dollars: an estimate, not a floor; a long-context tier can overprice it. */
  pricedUsd: Schema.Number,
  /** Tokens nothing prices: a model without a rate, or usage reported with no model. */
  unpricedTokens: Schema.Number,
});
export type ThreadUsage = typeof ThreadUsage.Type;

export class WorkflowThreadError extends Schema.TaggedError<WorkflowThreadError>()(
  "WorkflowThreadError",
  { reason: Schema.String },
) {}

export interface WorkflowThreadPostInput {
  readonly threadId: string;
  readonly key: string;
  readonly text: string;
  readonly role: "user" | "assistant";
}

export interface WorkflowProviderInfo {
  readonly driver: string;
  readonly acpAgentId: string | null;
  /** Whether this server's host has administrator-managed Claude MCP config (`ClaudeManagedMcpConfig`). */
  readonly managedMcpConfig?: boolean;
}

export class WorkflowThreads extends Context.Service<
  WorkflowThreads,
  {
    readonly usage: (threadId: string) => Effect.Effect<ThreadUsage, WorkflowThreadError>;
    /** A linked machine's thread, asked there (`fork/peerThreadUsage.ts`); absent where none is asked. */
    readonly peerUsage?: (
      environment: string,
      threadId: string,
    ) => Effect.Effect<ThreadUsage, WorkflowThreadError>;
    /** Append one run-less message to a local thread without starting an agent turn. Idempotent by `key`. */
    readonly post: (input: WorkflowThreadPostInput) => Effect.Effect<void, WorkflowThreadError>;
    /** Resolve a configured provider instance's driver and managed ACP agent id, or null if unknown. */
    readonly provider: (
      instanceId: string,
    ) => Effect.Effect<WorkflowProviderInfo | null, WorkflowThreadError>;
    /** Here and each linked machine, as a bot's placement reads them (`fork/placementMachines.ts`). */
    readonly machines?: (input: {
      readonly project: string;
      readonly instanceId: string;
    }) => Effect.Effect<ReadonlyArray<PlacementMachines.Candidate>, WorkflowThreadError>;
    /** The owner's memory, as a bot's run records into it and recalls from it (`fork/botMemory.ts`). */
    readonly memory?: {
      readonly record: (
        items: ReadonlyArray<BotMemory.NewItem>,
        /** What the task saw through MCP servers, read from its thread and recorded with the rest (`fork/botSeen.ts`). */
        seen?: BotSeen.SeenRequest,
      ) => Effect.Effect<
        Effect.Success<ReturnType<typeof BotMemory.record>> & {
          readonly seen: number;
          readonly unseen: string | null;
        },
        WorkflowThreadError
      >;
      readonly recall: (
        query: Parameters<typeof BotMemory.recall>[0],
      ) => Effect.Effect<ReadonlyArray<BotMemory.Item>, WorkflowThreadError>;
    };
  }
>()("t3/workflows/WorkflowThreads") {}

type Price = (model: string, totals: UsageTokenTotals) => Effect.Effect<number | null>;

const ENDED: ReadonlySet<OrchestrationV2ProviderTurn["status"]> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
]);

const NATIVE_THREAD = ":native-thread:";

/** Whether the turn's provider thread never got a native session: its native id is still the `pending:` placeholder. */
const nativeThreadPending = (providerThreadId: string) => {
  const at = providerThreadId.lastIndexOf(NATIVE_THREAD);
  if (at === -1) return false;
  try {
    return decodeURIComponent(providerThreadId.slice(at + NATIVE_THREAD.length)).startsWith(
      "pending:",
    );
  } catch {
    return false;
  }
};

/**
 * A turn that ended without its native session ever being established, reporting no token of any kind, did no model
 * work, so it cost nothing: as Claude Code records a turn the API refused before answering (a key it won't take, an
 * account not signed in), "partial" with every count 0 on a provider thread still pending. A turn still running, one
 * whose usage wasn't counted at all, or one on an established session (it may have run and lost its usage) stays unknown.
 */
const endedWithoutModelWork = (
  turn: Pick<OrchestrationV2ProviderTurn, "status" | "providerThreadId">,
  reported: NonNullable<OrchestrationV2ProviderTurn["turnTokenUsage"]>,
) =>
  ENDED.has(turn.status) &&
  nativeThreadPending(turn.providerThreadId) &&
  // Counted, and none: a usage the provider couldn't read ("unavailable", or no counts) says nothing either way.
  reported.usageStatus === "partial" &&
  reported.inputTokens === 0 &&
  reported.outputTokens === 0 &&
  reported.otherUsage === undefined &&
  [reported.cachedInputTokens, reported.cacheCreationTokens, reported.reasoningTokens].every(
    (count) => (count ?? 0) === 0,
  );

/** The turns' tokens added up, each turn's priced by the model it reports. */
export const sumUsage = Effect.fn("WorkflowThreads.sumUsage")(function* (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  price: Price,
) {
  const usage = {
    turns: turns.length,
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    incompleteTurns: 0,
    pricedUsd: 0,
    unpricedTokens: 0,
  };
  for (const turn of turns) {
    const reported = turn.turnTokenUsage;
    if (
      reported === undefined ||
      (reported.usageStatus !== "complete" && !endedWithoutModelWork(turn, reported))
    ) {
      usage.incompleteTurns += 1;
    }
    // A local command's counters describe its result, not model work.
    if (reported === undefined || reported.localCommand === true) continue;
    const cached = reported.cachedInputTokens ?? 0;
    const written = reported.cacheCreationTokens ?? 0;
    const totals: UsageTokenTotals = {
      uncachedInputTokens: Math.max(0, (reported.inputTokens ?? 0) - cached - written),
      cachedInputTokens: cached,
      cacheCreationTokens: written,
      outputTokens: reported.outputTokens ?? 0,
      reasoningTokens: reported.reasoningTokens ?? 0,
    };
    usage.inputTokens += totals.uncachedInputTokens;
    usage.cachedInputTokens += cached;
    usage.cacheCreationTokens += written;
    usage.outputTokens += totals.outputTokens;
    usage.reasoningTokens += totals.reasoningTokens;
    const tokens = totals.uncachedInputTokens + cached + written + totals.outputTokens;
    const model = turn.model ?? (reported.models?.length === 1 ? reported.models[0] : undefined);
    const cost = model === undefined ? null : yield* price(model, totals);
    if (cost === null) usage.unpricedTokens += tokens;
    else usage.pricedUsd += cost;
    // Subagents' and compaction's tokens come with no model to price them by.
    if (reported.otherUsage !== undefined) {
      usage.inputTokens += reported.otherUsage.inputTokens;
      usage.outputTokens += reported.otherUsage.outputTokens;
      usage.unpricedTokens += reported.otherUsage.inputTokens + reported.otherUsage.outputTokens;
    }
  }
  const known = usage.incompleteTurns === 0 && usage.unpricedTokens === 0;
  return { ...usage, costUsd: known ? usage.pricedUsd : null } satisfies ThreadUsage;
});

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const usage = yield* UsageService.UsageService;
  const eventSink = yield* EventSink.EventSinkV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const turnItemPositions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const digest = yield* Digest.Digest;

  return WorkflowThreads.of({
    usage: Effect.fn("WorkflowThreads.usage")(function* (threadId) {
      const { providerTurns } = yield* threads
        .getThreadRecords(ThreadId.make(threadId), ["providerTurns"])
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkflowThreadError({ reason: `The thread can't be read: ${error.message}` }),
          ),
        );
      return yield* sumUsage(providerTurns, (model, totals) =>
        usage.priceTokens({ model, totals }),
      );
    }),
    post: Effect.fn("WorkflowThreads.post")(function* (input) {
      if (input.key.trim() === "") {
        return yield* new WorkflowThreadError({ reason: "Post key cannot be empty." });
      }
      if (input.text.trim() === "") {
        return yield* new WorkflowThreadError({ reason: "Post text cannot be empty." });
      }
      const threadId = ThreadId.make(input.threadId);
      const shell = yield* threads
        .getThreadShell(threadId)
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkflowThreadError({ reason: `The thread can't be read: ${error.message}` }),
          ),
        );
      if (shell === null || shell.deletedAt !== null) {
        return yield* new WorkflowThreadError({
          reason: `Thread ${input.threadId} no longer exists, so it cannot be posted to.`,
        });
      }
      const nextOrdinal = yield* projectionStore.getNextTurnItemOrdinal(threadId).pipe(
        Effect.mapError(
          (error) =>
            new WorkflowThreadError({
              reason: `Could not determine the thread's next item position: ${error.message}`,
            }),
        ),
      );
      const hash = yield* digest
        .digest(Digest.sha256, new TextEncoder().encode(`${input.threadId}\n${input.key}`))
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkflowThreadError({
                reason: `Could not derive the post's id: ${String(error)}`,
              }),
          ),
        );
      const id = Hex.encode(hash).slice(0, 32);
      const messageId = MessageId.make(`workflow-post:${id}`);
      const turnItemId = TurnItemId.make(`workflow-post:item:${id}`);
      const at = yield* DateTime.now;
      const message: OrchestrationV2ConversationMessage = {
        createdBy: input.role === "user" ? "user" : "agent",
        creationSource: "server",
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: input.role,
        text: input.text,
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      };
      const common = {
        id: turnItemId,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: nextOrdinal,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
      };
      const turnItem: OrchestrationV2TurnItem =
        input.role === "user"
          ? {
              ...common,
              createdBy: "user",
              creationSource: "server",
              type: "user_message",
              messageId,
              inputIntent: "turn_start",
              text: input.text,
              attachments: [],
            }
          : {
              ...common,
              type: "assistant_message",
              messageId,
              text: input.text,
              streaming: false,
            };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make(`workflow-post:msg:${id}`),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: message,
        },
        {
          id: EventId.make(`workflow-post:turn-item:${id}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: turnItem,
        },
      ];
      const preCheck = yield* threads.getMessagesById(threadId, [messageId]).pipe(
        Effect.mapError(
          (error) =>
            new WorkflowThreadError({
              reason: `Could not verify thread post state: ${error.message}`,
            }),
        ),
      );
      if (preCheck.has(messageId)) return;

      const onlyIfError = yield* Ref.make<WorkflowThreadError | null>(null);
      yield* eventSink
        .write({
          // Legacy hydration finished above; read ProjectionStore directly under the writer lock.
          onlyIf: projectionStore.getMessagesById(threadId, [messageId]).pipe(
            Effect.flatMap((found) => {
              if (found.has(messageId)) return Effect.succeed(false);
              // Keep run-less posts after existing completed runs rather than entering the 0..999_999 pre-run band.
              return projectionStore.getNextTurnItemOrdinal(threadId).pipe(
                Effect.flatMap((liveOrdinal) => {
                  const band = Math.floor((liveOrdinal - 1) / 1_000_000);
                  return band > 0
                    ? turnItemPositions
                        .allocate({
                          threadId,
                          turnItemId,
                          runId: null,
                          runOrdinal: band,
                        })
                        .pipe(Effect.as(true))
                    : Effect.succeed(true);
                }),
              );
            }),
            Effect.catch((error) =>
              Ref.set(
                onlyIfError,
                new WorkflowThreadError({
                  reason: `Could not verify thread post state: ${error instanceof Error ? error.message : String(error)}`,
                }),
              ).pipe(Effect.as(false)),
            ),
          ),
          events,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new WorkflowThreadError({ reason: `Could not post to the thread: ${error.message}` }),
          ),
        );
      const lookupFailure = yield* Ref.get(onlyIfError);
      if (lookupFailure !== null) {
        return yield* lookupFailure;
      }
    }),
    provider: Effect.fn("WorkflowThreads.provider")(function* (instanceId) {
      const allProviders = yield* providers.getProviders.pipe(
        Effect.mapError(
          (error) =>
            new WorkflowThreadError({
              reason: `Could not read configured providers: ${String(error)}`,
            }),
        ),
      );
      const match = allProviders.find((candidate) => String(candidate.instanceId) === instanceId);
      if (match === undefined) return null;
      let acpAgentId: string | null = null;
      if (match.driver === "acpRegistry") {
        const currentSettings = yield* settings.getSettings.pipe(
          Effect.mapError(
            (error) =>
              new WorkflowThreadError({
                reason: `Could not read server settings: ${String(error)}`,
              }),
          ),
        );
        const entry = currentSettings.providerInstances[match.instanceId];
        const config = entry?.config;
        if (typeof config === "object" && config !== null) {
          const record = config as { readonly source?: unknown; readonly agentId?: unknown };
          if (record.source !== "local" && typeof record.agentId === "string") {
            const trimmed = record.agentId.trim();
            acpAgentId = trimmed.length > 0 ? trimmed : null;
          }
        }
      }
      return {
        driver: match.driver,
        acpAgentId,
        managedMcpConfig: (yield* ClaudeManagedMcpConfig)(),
      } satisfies WorkflowProviderInfo;
    }),
  });
});

export const layer = Layer.effect(WorkflowThreads, make);

/** For an engine with no threads behind it: every read or post says so. */
export const unavailable = WorkflowThreads.of({
  usage: Effect.fn("WorkflowThreads.usage")(function* () {
    return yield* new WorkflowThreadError({
      reason: "Threads are not available to workflows on this server.",
    });
  }),
  post: Effect.fn("WorkflowThreads.post")(function* () {
    return yield* new WorkflowThreadError({
      reason: "Threads are not available to workflows on this server.",
    });
  }),
  provider: Effect.fn("WorkflowThreads.provider")(function* () {
    return yield* new WorkflowThreadError({
      reason: "Threads are not available to workflows on this server.",
    });
  }),
});
