import {
  BotInboxItemId,
  BotOperationError,
  type BotInboxDismissInput,
  type BotInboxItem,
  type BotInboxRespondInput,
  type BotManagedThreadLink,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2StoredEvent,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import { redactBotSummaryText } from "./BotMemoryService.ts";
import { extractBotMentions } from "./BotMentionParser.ts";
import * as BotService from "./BotService.ts";
import { isSilentBotReply, transitionBotInboxItem } from "./BotStateMachines.ts";
import * as BotStore from "./BotStore.ts";

export const BOT_ROUTER_CURSOR_KEY = "orchestration-v2-events";
const MAX_CACHED_THREADS = 512;
const MAX_SILENT_MARKERS = 1_024;
const MAX_PROCESSED_TERMINAL_RUNS = 2_048;
const MAX_PROCESSED_MENTION_MESSAGES = 2_048;
const MAX_CACHED_REPLY_CHARS = 2_048;
const SKIPPED_CURSOR_FLUSH_INTERVAL = 128;

function boundedSetAdd<T>(set: Set<T>, value: T, maxSize: number): void {
  if (set.has(value)) return;
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function boundedMapSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

const APPROVAL_REQUEST_KINDS = new Set<OrchestrationV2RuntimeRequest["kind"]>([
  "command",
  "file-read",
  "file-change",
  "permission",
  "mcp-elicitation",
  "dynamic_tool_call",
]);

export interface BotRouterHandledResult {
  readonly handled: boolean;
  readonly suppressedSilent: boolean;
  readonly handoffRootSettled?: boolean | undefined;
}

export class BotEventRouter extends Context.Service<
  BotEventRouter,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly markRunSilent: (input: {
      readonly threadId: ThreadId;
      readonly runId?: RunId | undefined;
    }) => Effect.Effect<void>;
    readonly handleEvent: (
      event: OrchestrationV2DomainEvent,
      sequence?: number,
    ) => Effect.Effect<BotRouterHandledResult, BotOperationError>;
    readonly respondToInboxItem: (
      input: BotInboxRespondInput,
    ) => Effect.Effect<BotInboxItem, BotOperationError>;
    readonly dismissInboxItem: (
      input: BotInboxDismissInput,
    ) => Effect.Effect<BotInboxItem, BotOperationError>;
  }
>()("t3/bots/BotEventRouter") {}

const mapStoreError = (cause: BotStore.BotStoreError) =>
  new BotOperationError({ code: "io_error", message: cause.message });

const make = Effect.gen(function* () {
  const store = yield* BotStore.BotStore;
  const memory = yield* BotMemoryService.BotMemoryService;
  const botService = yield* BotService.BotService;
  const handoffs = yield* BotHandoffService.BotHandoffService;
  const random = yield* SecureRandom.SecureRandom;
  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);
  const eventStoreOpt = yield* Effect.serviceOption(EventStore.EventStoreV2);
  const eventSinkOpt = yield* Effect.serviceOption(EventSink.EventSinkV2);

  // Tracks explicit `bot_routine_no_update` tool calls & latest assistant replies per thread.
  const silentThreadMarkers = new Set<string>();
  const latestAssistantTextByThread = new Map<ThreadId, string>();
  const processedTerminalRuns = new Set<string>();
  const processedMentionMessageIds = new Set<string>();
  let cachedCursor: number | null = null;
  let persistedCursor: number | null = null;
  let pendingSkippedCursorWrites = 0;
  // Once a live stream event fails, never persist a cursor at or past that sequence so restart retries it.
  let blockedFailedSequence: number | null = null;

  const flushPendingCursor = () => {
    if (cachedCursor === null) {
      return Effect.void;
    }
    const maxSafeSeq =
      blockedFailedSequence === null
        ? cachedCursor
        : Math.min(cachedCursor, blockedFailedSequence - 1);
    if (
      maxSafeSeq < 0 ||
      (pendingSkippedCursorWrites === 0 &&
        persistedCursor !== null &&
        persistedCursor >= maxSafeSeq)
    ) {
      return Effect.void;
    }
    const seq = maxSafeSeq;
    return store.setRouterCursor(BOT_ROUTER_CURSOR_KEY, seq).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          persistedCursor = persistedCursor === null ? seq : Math.max(persistedCursor, seq);
          if (cachedCursor !== null && persistedCursor >= maxSafeSeq) {
            pendingSkippedCursorWrites = 0;
          }
        }),
      ),
      Effect.ignore,
    );
  };

  const markRunSilent: BotEventRouter["Service"]["markRunSilent"] = Effect.fn(
    "BotEventRouter.markRunSilent",
  )((input) =>
    Effect.sync(() => {
      const marker =
        input.runId === undefined ? input.threadId : `${input.threadId}\u0000${input.runId}`;
      boundedSetAdd(silentThreadMarkers, marker, MAX_SILENT_MARKERS);
    }),
  );

  const routeUserMessageMentions = Effect.fn("BotEventRouter.routeUserMessageMentions")(function* (
    event: Extract<OrchestrationV2DomainEvent, { readonly type: "message.updated" }>,
    link: BotManagedThreadLink | null,
  ) {
    const msg = event.payload;
    if (
      msg.role !== "user" ||
      msg.createdBy !== "user" ||
      msg.streaming ||
      msg.scheduledTaskId !== undefined ||
      msg.senderThreadId !== undefined ||
      msg.linkedSender !== undefined
    ) {
      return false;
    }
    if (link !== null && (link.kind === "routine" || link.kind === "handoff")) {
      return false;
    }
    if (processedMentionMessageIds.has(msg.id)) {
      return false;
    }
    boundedSetAdd(processedMentionMessageIds, msg.id, MAX_PROCESSED_MENTION_MESSAGES);

    const handles = extractBotMentions(msg.text);
    if (handles.length === 0) {
      return false;
    }

    const sourceShell = Option.isSome(orchestratorOpt)
      ? yield* orchestratorOpt.value
          .getThreadShell(event.threadId)
          .pipe(Effect.orElseSucceed(() => null))
      : null;
    const sourceProjectId = sourceShell?.projectId;

    let routedAny = false;
    for (const handle of handles) {
      const targetBot = yield* store.getBotByHandle(handle).pipe(Effect.mapError(mapStoreError));
      if (targetBot === null) continue;
      if (link !== null && targetBot.id === link.botId) continue;
      if (
        sourceProjectId !== undefined &&
        targetBot.assignedProjectIds.length > 0 &&
        !targetBot.assignedProjectIds.includes(sourceProjectId)
      ) {
        continue;
      }
      const projectId = sourceProjectId ?? targetBot.assignedProjectIds[0];
      if (projectId === undefined) continue;

      if (link !== null) {
        const created = yield* handoffs
          .create({
            fromBotId: link.botId,
            toBotIdOrHandle: targetBot.handle,
            sourceThreadId: event.threadId,
            prompt: msg.text,
          })
          .pipe(
            Effect.as(true),
            Effect.catchTags({
              BotOperationError: () => Effect.succeed(false),
            }),
          );
        if (created) routedAny = true;
      } else {
        const launched = yield* botService
          .launchThread(
            {
              botId: targetBot.id,
              projectId,
              kind: "handoff",
              parentThreadId: event.threadId,
              title: `@${targetBot.handle}`,
              prompt: msg.text,
            },
            { enforceRateLimit: true, autonomousSource: "handoff" },
          )
          .pipe(
            Effect.as(true),
            Effect.catchTags({
              BotOperationError: () => Effect.succeed(false),
            }),
          );
        if (launched) routedAny = true;
      }
    }
    return routedAny;
  });

  const handleEvent: BotEventRouter["Service"]["handleEvent"] = Effect.fn(
    "BotEventRouter.handleEvent",
  )(function* (event, sequence) {
    if (sequence !== undefined) {
      if (cachedCursor === null) {
        const stored = yield* store
          .getRouterCursor(BOT_ROUTER_CURSOR_KEY)
          .pipe(Effect.mapError(mapStoreError));
        cachedCursor = stored;
        persistedCursor = stored;
      }
      if (sequence <= cachedCursor) {
        return { handled: false, suppressedSilent: false };
      }
    }

    const advanceCursor = (flushNow: boolean): Effect.Effect<void, BotOperationError> => {
      if (sequence === undefined) return Effect.void;
      if (blockedFailedSequence !== null && sequence >= blockedFailedSequence) {
        return Effect.void;
      }
      const nextCursor = cachedCursor === null ? sequence : Math.max(cachedCursor, sequence);
      if (flushNow || pendingSkippedCursorWrites + 1 >= SKIPPED_CURSOR_FLUSH_INTERVAL) {
        return store.setRouterCursor(BOT_ROUTER_CURSOR_KEY, nextCursor).pipe(
          Effect.mapError(mapStoreError),
          Effect.tap(() =>
            Effect.sync(() => {
              cachedCursor = nextCursor;
              persistedCursor =
                persistedCursor === null ? nextCursor : Math.max(persistedCursor, nextCursor);
              pendingSkippedCursorWrites = 0;
            }),
          ),
        );
      }
      return Effect.sync(() => {
        cachedCursor = nextCursor;
        pendingSkippedCursorWrites += 1;
      });
    };

    if (
      event.type !== "message.updated" &&
      event.type !== "runtime-request.updated" &&
      event.type !== "run.updated"
    ) {
      yield* advanceCursor(false);
      return { handled: false, suppressedSilent: false };
    }

    if (
      event.type === "run.updated" &&
      event.payload.status !== "completed" &&
      event.payload.status !== "failed"
    ) {
      yield* advanceCursor(false);
      return { handled: false, suppressedSilent: false };
    }

    if (
      event.type === "runtime-request.updated" &&
      !APPROVAL_REQUEST_KINDS.has(event.payload.kind) &&
      event.payload.kind !== "user_input"
    ) {
      yield* advanceCursor(false);
      return { handled: false, suppressedSilent: false };
    }

    const link = yield* store.getThreadLink(event.threadId).pipe(Effect.mapError(mapStoreError));

    if (event.type === "message.updated") {
      if (event.payload.role === "assistant") {
        if (link === null) {
          yield* advanceCursor(false);
          return { handled: false, suppressedSilent: false };
        }
        boundedMapSet(
          latestAssistantTextByThread,
          event.threadId,
          event.payload.text.slice(0, MAX_CACHED_REPLY_CHARS),
          MAX_CACHED_THREADS,
        );
        yield* advanceCursor(false);
        return { handled: true, suppressedSilent: false };
      }
      if (event.payload.role === "user") {
        const hasMentionToken = event.payload.text.includes("@");
        const routedMentions = hasMentionToken
          ? yield* routeUserMessageMentions(event, link)
          : false;
        yield* advanceCursor(routedMentions || hasMentionToken);
        return { handled: link !== null || routedMentions, suppressedSilent: false };
      }
      yield* advanceCursor(false);
      return { handled: link !== null, suppressedSilent: false };
    }

    if (link === null) {
      yield* advanceCursor(false);
      return { handled: false, suppressedSilent: false };
    }

    const bot = yield* store.getBot(link.botId).pipe(Effect.mapError(mapStoreError));
    if (bot === null) {
      yield* advanceCursor(false);
      return { handled: false, suppressedSilent: false };
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);

    if (event.type === "runtime-request.updated") {
      const req = event.payload;
      const itemKind = APPROVAL_REQUEST_KINDS.has(req.kind)
        ? ("permission_approval" as const)
        : req.kind === "user_input"
          ? ("user_question" as const)
          : null;
      if (itemKind === null) {
        yield* advanceCursor(false);
        return { handled: false, suppressedSilent: false };
      }

      const mappedStatus =
        req.status === "pending"
          ? ("pending" as const)
          : req.status === "resolved"
            ? ("resolved" as const)
            : ("expired" as const);

      const existing = yield* store
        .findInboxByRuntimeRequest({
          botId: bot.id,
          threadId: event.threadId,
          runtimeRequestId: req.id,
        })
        .pipe(Effect.mapError(mapStoreError));

      const item: BotInboxItem = {
        id: existing?.id ?? BotInboxItemId.make(`bi_${yield* random.uuidV4()}`),
        botId: bot.id,
        kind: itemKind,
        status: mappedStatus,
        threadId: event.threadId,
        projectId: null,
        runtimeRequestId: req.id,
        runId: null,
        turnItemId: null,
        handoffId: null,
        title:
          itemKind === "permission_approval"
            ? `Approval required (${req.kind})`
            : "Bot question awaiting your answer",
        summary: null,
        payloadJson: null,
        createdAt: existing?.createdAt ?? nowIso,
        updatedAt: nowIso,
        resolvedAt: mappedStatus === "pending" ? null : nowIso,
      };
      yield* store.upsertInboxItem(item).pipe(Effect.mapError(mapStoreError));
      yield* advanceCursor(true);
      return { handled: true, suppressedSilent: false };
    }

    if (event.type === "run.updated") {
      const run = event.payload;
      if (run.status !== "completed" && run.status !== "failed") {
        yield* advanceCursor(false);
        return { handled: false, suppressedSilent: false };
      }

      const terminalKey = `${bot.id}:${run.id}:${run.status}`;
      if (processedTerminalRuns.has(terminalKey)) {
        yield* advanceCursor(false);
        return { handled: false, suppressedSilent: false };
      }

      const latestReply = latestAssistantTextByThread.get(event.threadId) ?? "";
      latestAssistantTextByThread.delete(event.threadId);
      const settings = yield* store.getGlobalSettings().pipe(Effect.mapError(mapStoreError));
      const explicitSilentRun = silentThreadMarkers.delete(`${event.threadId}\u0000${run.id}`);
      const explicitSilentThread = silentThreadMarkers.delete(event.threadId);
      const explicitSilent = explicitSilentRun || explicitSilentThread;
      const isRoutineOrHealthcheck = link.kind === "routine";
      const suppressedSilent =
        run.status === "completed" &&
        settings.silentNoUpdateEnabled &&
        (explicitSilent || (isRoutineOrHealthcheck && isSilentBotReply(latestReply)));

      // Check whether this thread belongs to an active handoff and settle it.
      let handoffRootSettled: boolean | undefined;
      const activeTargetHandoff = yield* store
        .findActiveHandoffByTargetThread(event.threadId)
        .pipe(Effect.mapError(mapStoreError));
      const matchingHandoff =
        activeTargetHandoff !== null && activeTargetHandoff.toBotId === bot.id
          ? activeTargetHandoff
          : undefined;
      if (matchingHandoff !== undefined) {
        const settled = yield* (
          run.status === "completed"
            ? handoffs.complete({
                handoffId: matchingHandoff.id,
                summary: latestReply.slice(0, 400) || null,
              })
            : handoffs.fail({
                handoffId: matchingHandoff.id,
                summary: "Handoff run failed.",
              })
        ).pipe(
          Effect.catchTags({
            BotOperationError: () => Effect.succeed(null),
          }),
        );
        if (settled !== null) {
          handoffRootSettled = settled.rootSettled;
        }
      }

      // Suppress noisy inbox item when silent OR when part of an unsettled multi-hop handoff chain.
      const suppressForUnsettledHandoff =
        run.status === "completed" && matchingHandoff !== undefined && handoffRootSettled === false;

      if (!suppressedSilent && !suppressForUnsettledHandoff) {
        const inboxId = BotInboxItemId.make(`bi_run_${bot.id}_${run.id}`);
        const existingItem = yield* store
          .getInboxItem(inboxId)
          .pipe(Effect.mapError(mapStoreError));
        if (existingItem === null) {
          const safeSummary =
            latestReply.length > 0 ? redactBotSummaryText(latestReply).slice(0, 300) : null;
          yield* store
            .upsertInboxItem({
              id: inboxId,
              botId: bot.id,
              kind: run.status === "completed" ? "run_completed" : "run_failed",
              status: "pending",
              threadId: event.threadId,
              projectId: null,
              runtimeRequestId: null,
              runId: run.id,
              turnItemId: null,
              handoffId: matchingHandoff?.id ?? null,
              title:
                run.status === "completed"
                  ? `${bot.name} finished a run`
                  : `${bot.name} encountered a run error`,
              summary: safeSummary,
              payloadJson: null,
              createdAt: nowIso,
              updatedAt: nowIso,
              resolvedAt: null,
            })
            .pipe(Effect.mapError(mapStoreError));
        }

        // Persist redacted outcome into recent-activity.md (best-effort).
        yield* memory
          .recordRunOutcome({
            bot,
            threadId: event.threadId,
            runId: run.id,
            threadTitle: `${bot.name} (${link.kind})`,
            projectTitle: bot.assignedProjectIds[0] ?? "workspace",
            status: run.status,
            summary: latestReply || (run.status === "completed" ? "Completed." : "Failed."),
          })
          .pipe(Effect.ignore);
      }

      boundedSetAdd(processedTerminalRuns, terminalKey, MAX_PROCESSED_TERMINAL_RUNS);
      yield* advanceCursor(true);
      return {
        handled: true,
        suppressedSilent,
        ...(handoffRootSettled === undefined ? {} : { handoffRootSettled }),
      };
    }

    yield* advanceCursor(false);
    return { handled: false, suppressedSilent: false };
  });

  const respondToInboxItem: BotEventRouter["Service"]["respondToInboxItem"] = Effect.fn(
    "BotEventRouter.respondToInboxItem",
  )(function* (input) {
    const existing = yield* store.getInboxItem(input.itemId).pipe(Effect.mapError(mapStoreError));
    if (existing === null) {
      return yield* new BotOperationError({
        code: "not_found",
        message: "Bot inbox item not found.",
      });
    }
    if (existing.botId !== input.botId) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "That inbox item belongs to a different bot.",
      });
    }
    const next = transitionBotInboxItem(existing.status, { type: "resolve" });
    if (Result.isFailure(next)) {
      return yield* new BotOperationError({
        code: "conflict",
        message: `Inbox item is already "${existing.status}".`,
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated: BotInboxItem = {
      ...existing,
      status: next.success,
      updatedAt: nowIso,
      resolvedAt: nowIso,
    };
    return yield* store.upsertInboxItem(updated).pipe(Effect.mapError(mapStoreError));
  });

  const dismissInboxItem: BotEventRouter["Service"]["dismissInboxItem"] = Effect.fn(
    "BotEventRouter.dismissInboxItem",
  )(function* (input) {
    const existing = yield* store.getInboxItem(input.itemId).pipe(Effect.mapError(mapStoreError));
    if (existing === null) {
      return yield* new BotOperationError({
        code: "not_found",
        message: "Bot inbox item not found.",
      });
    }
    if (existing.botId !== input.botId) {
      return yield* new BotOperationError({
        code: "invalid_request",
        message: "That inbox item belongs to a different bot.",
      });
    }
    const next = transitionBotInboxItem(existing.status, { type: "dismiss" });
    if (Result.isFailure(next)) {
      return yield* new BotOperationError({
        code: "conflict",
        message: `Inbox item is already "${existing.status}".`,
      });
    }
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const updated: BotInboxItem = {
      ...existing,
      status: next.success,
      updatedAt: nowIso,
      resolvedAt: nowIso,
    };
    return yield* store.upsertInboxItem(updated).pipe(Effect.mapError(mapStoreError));
  });

  const start: BotEventRouter["Service"]["start"] = Effect.fn("BotEventRouter.start")(function* () {
    if (Option.isNone(orchestratorOpt)) return;
    const orchestrator = orchestratorOpt.value;
    const cursorResult = yield* store.findRouterCursor(BOT_ROUTER_CURSOR_KEY).pipe(Effect.result);
    if (cursorResult._tag === "Failure") {
      yield* Effect.logWarning("BotEventRouter failed to read durable cursor; deferring startup.", {
        cause: cursorResult.failure,
      });
      return;
    }
    const existingCursor = cursorResult.success;
    let afterSequence: number;
    if (existingCursor !== null) {
      afterSequence = existingCursor;
    } else {
      afterSequence = Option.isSome(eventStoreOpt)
        ? yield* eventStoreOpt.value.latestSequence().pipe(Effect.orElseSucceed(() => 0))
        : Option.isSome(eventSinkOpt)
          ? yield* eventSinkOpt.value.latestSequence().pipe(Effect.orElseSucceed(() => 0))
          : yield* store.latestOrchestrationEventSequence().pipe(Effect.orElseSucceed(() => 0));
      yield* store.setRouterCursor(BOT_ROUTER_CURSOR_KEY, afterSequence).pipe(Effect.ignore);
    }
    cachedCursor = afterSequence;
    const fiber = yield* orchestrator.streamStoredEventsFrom({ afterSequence }).pipe(
      Stream.runForEach((stored: OrchestrationV2StoredEvent) =>
        handleEvent(stored.event, stored.sequence).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              if (blockedFailedSequence === null || stored.sequence < blockedFailedSequence) {
                blockedFailedSequence = stored.sequence;
              }
            }),
          ),
        ),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() =>
      Fiber.interrupt(fiber).pipe(Effect.andThen(flushPendingCursor())),
    );
  });

  return BotEventRouter.of({
    start,
    markRunSilent,
    handleEvent,
    respondToInboxItem,
    dismissInboxItem,
  });
});

export const layer = Layer.effect(BotEventRouter, make);
