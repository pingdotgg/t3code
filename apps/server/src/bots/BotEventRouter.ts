import {
  BotInboxItemId,
  BotOperationError,
  type BotInboxDismissInput,
  type BotInboxItem,
  type BotInboxRespondInput,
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

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as BotHandoffService from "./BotHandoffService.ts";
import * as BotMemoryService from "./BotMemoryService.ts";
import { redactBotSummaryText } from "./BotMemoryService.ts";
import { isSilentBotReply, transitionBotInboxItem } from "./BotStateMachines.ts";
import * as BotStore from "./BotStore.ts";

export const BOT_ROUTER_CURSOR_KEY = "orchestration-v2-events";
const MAX_CACHED_THREADS = 512;
const MAX_SILENT_MARKERS = 1_024;
const MAX_PROCESSED_TERMINAL_RUNS = 2_048;
const MAX_CACHED_REPLY_CHARS = 2_048;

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
  const handoffs = yield* BotHandoffService.BotHandoffService;
  const random = yield* SecureRandom.SecureRandom;
  const orchestratorOpt = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);

  // Tracks explicit `bot_routine_no_update` tool calls & latest assistant replies per thread.
  const silentThreadMarkers = new Set<string>();
  const latestAssistantTextByThread = new Map<ThreadId, string>();
  const processedTerminalRuns = new Set<string>();

  const markRunSilent: BotEventRouter["Service"]["markRunSilent"] = Effect.fn(
    "BotEventRouter.markRunSilent",
  )((input) =>
    Effect.sync(() => {
      boundedSetAdd(silentThreadMarkers, input.runId ?? input.threadId, MAX_SILENT_MARKERS);
      boundedSetAdd(silentThreadMarkers, input.threadId, MAX_SILENT_MARKERS);
    }),
  );

  const handleEvent: BotEventRouter["Service"]["handleEvent"] = Effect.fn(
    "BotEventRouter.handleEvent",
  )(function* (event, sequence) {
    if (sequence !== undefined) {
      const lastSeq = yield* store
        .getRouterCursor(BOT_ROUTER_CURSOR_KEY)
        .pipe(Effect.mapError(mapStoreError));
      if (sequence <= lastSeq) {
        return { handled: false, suppressedSilent: false };
      }
    }

    const advanceCursor = () =>
      sequence === undefined
        ? Effect.void
        : store
            .setRouterCursor(BOT_ROUTER_CURSOR_KEY, sequence)
            .pipe(Effect.mapError(mapStoreError));

    const link = yield* store.getThreadLink(event.threadId).pipe(Effect.mapError(mapStoreError));
    if (link === null) {
      yield* advanceCursor();
      return { handled: false, suppressedSilent: false };
    }

    if (event.type === "message.updated") {
      if (event.payload.role === "assistant") {
        boundedMapSet(
          latestAssistantTextByThread,
          event.threadId,
          event.payload.text.slice(0, MAX_CACHED_REPLY_CHARS),
          MAX_CACHED_THREADS,
        );
      }
      yield* advanceCursor();
      return { handled: true, suppressedSilent: false };
    }

    const bot = yield* store.getBot(link.botId).pipe(Effect.mapError(mapStoreError));
    if (bot === null) {
      yield* advanceCursor();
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
        yield* advanceCursor();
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
      yield* advanceCursor();
      return { handled: true, suppressedSilent: false };
    }

    if (event.type === "run.updated") {
      const run = event.payload;
      if (run.status !== "completed" && run.status !== "failed") {
        yield* advanceCursor();
        return { handled: false, suppressedSilent: false };
      }

      const terminalKey = `${bot.id}:${run.id}:${run.status}`;
      if (processedTerminalRuns.has(terminalKey)) {
        yield* advanceCursor();
        return { handled: false, suppressedSilent: false };
      }

      const latestReply = latestAssistantTextByThread.get(event.threadId) ?? "";
      latestAssistantTextByThread.delete(event.threadId);
      const settings = yield* store.getGlobalSettings().pipe(Effect.mapError(mapStoreError));
      const explicitSilent =
        silentThreadMarkers.delete(run.id) || silentThreadMarkers.delete(event.threadId);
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
      yield* advanceCursor();
      return {
        handled: true,
        suppressedSilent,
        ...(handoffRootSettled === undefined ? {} : { handoffRootSettled }),
      };
    }

    yield* advanceCursor();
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
    const afterSequence = yield* store
      .getRouterCursor(BOT_ROUTER_CURSOR_KEY)
      .pipe(Effect.orElseSucceed(() => 0));
    const fiber = yield* orchestrator.streamStoredEventsFrom({ afterSequence }).pipe(
      Stream.runForEach((stored: OrchestrationV2StoredEvent) =>
        handleEvent(stored.event, stored.sequence).pipe(Effect.ignore),
      ),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() => Fiber.interrupt(fiber));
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
