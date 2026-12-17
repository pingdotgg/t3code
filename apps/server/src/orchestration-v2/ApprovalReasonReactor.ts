import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { type OrchestrationV2TurnItem, type ThreadId, type TurnItemId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";

const MAX_CONCURRENT_REASONS = 4;
const MAX_ATTEMPTED_KEYS = 2048;
const MAX_CONTEXT_LINE_CHARS = 500;
const MAX_RECENT_CONTEXT_CHARS = 2_500;

type ApprovalRequestTurnItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "approval_request" }
>;

const clipContextText = (value: string, maxChars: number): string => {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) return normalized;
  let end = maxChars - 1;
  const previous = normalized.charCodeAt(end - 1);
  const next = normalized.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return `${normalized.slice(0, end).trimEnd()}…`;
};

const formatContextItem = (item: OrchestrationV2TurnItem): string | undefined => {
  switch (item.type) {
    case "user_message": {
      const text = item.text.trim();
      return text ? `User: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "assistant_message": {
      const text = item.text.trim();
      return text ? `Assistant: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "reasoning": {
      const text = item.text.trim();
      return text ? `Agent reasoning: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}` : undefined;
    }
    case "command_execution": {
      const command = item.input.trim();
      const description = item.description?.trim();
      const text = description && command ? `${description}: ${command}` : description || command;
      return text
        ? `Previous command: ${clipContextText(text, MAX_CONTEXT_LINE_CHARS)}`
        : undefined;
    }
    case "file_change": {
      const label = item.operation ? `${item.operation} ${item.fileName}` : item.fileName;
      return `Previous file change: ${clipContextText(label, MAX_CONTEXT_LINE_CHARS)}`;
    }
    default:
      return undefined;
  }
};

export class ApprovalReasonReactor extends Context.Service<
  ApprovalReasonReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/ApprovalReasonReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const semaphore = yield* Semaphore.make(MAX_CONCURRENT_REASONS);

  type InFlightEntry = { readonly threadId: ThreadId; fiber?: Fiber.Fiber<void, never> };
  const inFlight = new Map<string, InFlightEntry>();
  const attempted = new Map<string, string>();
  const runSets = new Set<FiberSet.FiberSet<void, never>>();

  const cancel = (key: string) => {
    const entry = inFlight.get(key);
    if (!entry) return;
    inFlight.delete(key);
    entry.fiber?.interruptUnsafe();
  };

  const cancelThread = (threadId: ThreadId) => {
    for (const [key, entry] of inFlight) {
      if (entry.threadId === threadId) cancel(key);
    }
  };

  const hasExplainableContent = (item: ApprovalRequestTurnItem) =>
    Boolean(item.prompt?.trim() || item.appName?.trim());

  const approvalContentKey = (item: ApprovalRequestTurnItem) =>
    JSON.stringify([
      item.requestKind,
      item.prompt ?? null,
      item.reason ?? null,
      item.appName ?? null,
      item.pushHooks === undefined ? 0 : 1,
    ]);

  const isEligibleApproval = (
    item: OrchestrationV2TurnItem | null | undefined,
  ): item is ApprovalRequestTurnItem =>
    item != null &&
    item.type === "approval_request" &&
    item.status === "waiting" &&
    !item.reason?.trim() &&
    item.pushHooks === undefined;

  const collectRecentContext = Effect.fn("ApprovalReasonReactor.collectRecentContext")(function* (
    threadId: ThreadId,
    item: ApprovalRequestTurnItem,
  ): Effect.fn.Return<string | undefined> {
    if (item.runId === null) return undefined;
    const runId = item.runId;
    const [runMessage, tail] = yield* Effect.all([
      projections.getRunMessage(threadId, runId).pipe(Effect.orElseSucceed(() => undefined)),
      projections
        .getTurnItemTail(threadId, {
          runIds: [runId],
          types: [
            "user_message",
            "assistant_message",
            "reasoning",
            "command_execution",
            "file_change",
          ],
          limit: 8,
          before: { ordinal: item.ordinal, id: item.id },
        })
        .pipe(Effect.orElseSucceed((): ReadonlyArray<OrchestrationV2TurnItem> => [])),
    ]);

    const lines: Array<string> = [];
    let hasUserMessage = false;
    for (const candidate of [...tail].reverse()) {
      const line = formatContextItem(candidate);
      if (line === undefined) continue;
      if (candidate.type === "user_message") hasUserMessage = true;
      lines.push(line);
    }

    const fallbackMessage = runMessage?.text.trim();
    if (!hasUserMessage && fallbackMessage) {
      lines.unshift(`User request: ${clipContextText(fallbackMessage, MAX_CONTEXT_LINE_CHARS)}`);
    }

    const selected: Array<string> = [];
    let totalLength = 0;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]!;
      const addedLength = selected.length === 0 ? line.length : line.length + 1;
      if (totalLength + addedLength > MAX_RECENT_CONTEXT_CHARS) break;
      selected.unshift(line);
      totalLength += addedLength;
    }

    return selected.length > 0 ? selected.join("\n") : undefined;
  });

  const clearReasonGenerating = Effect.fn("ApprovalReasonReactor.clearReasonGenerating")(
    function* (threadId: ThreadId, itemId: TurnItemId, contentKey: string) {
      const current = yield* projections.getTurnItem({ threadId, itemId });
      if (
        !isEligibleApproval(current) ||
        current.reasonGenerating !== true ||
        approvalContentKey(current) !== contentKey
      ) {
        return;
      }
      const id = yield* idAllocator.allocate.event({ threadId });
      const now = yield* DateTime.now;
      const { reasonGenerating: _omit, ...rest } = current;
      yield* eventSink.writeIfTurnItemUnchanged({
        expected: current,
        events: [
          {
            id,
            type: "turn-item.updated",
            threadId,
            ...(current.runId === null ? {} : { runId: current.runId }),
            ...(current.nodeId === null ? {} : { nodeId: current.nodeId }),
            occurredAt: now,
            payload: { ...rest, updatedAt: now },
          },
        ],
      });
    },
    (effect) => Effect.ignoreCause(effect),
  );

  const schedule = Effect.fn("ApprovalReasonReactor.schedule")(function* (
    threadId: ThreadId,
    item: ApprovalRequestTurnItem,
    runs: FiberSet.FiberSet<void, never>,
  ): Effect.fn.Return<void> {
    const key = `${threadId}:${item.requestId}`;
    if (!isEligibleApproval(item) || !hasExplainableContent(item)) {
      cancel(key);
      return;
    }
    const contentKey = approvalContentKey(item);
    if (attempted.get(key) === contentKey) {
      return;
    }
    cancel(key);
    if (!attempted.has(key) && attempted.size >= MAX_ATTEMPTED_KEYS) {
      const oldest = attempted.keys().next().value;
      if (oldest !== undefined) attempted.delete(oldest);
    }
    attempted.set(key, contentKey);
    // FiberSet.run with startImmediately: false forks and registers synchronously before the child can start.
    const entry: InFlightEntry = { threadId };
    inFlight.set(key, entry);
    const fiber = yield* FiberSet.run(runs, { startImmediately: false })(
      generateReason(threadId, item, contentKey, entry, runs).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (inFlight.get(key) === entry) inFlight.delete(key);
          }),
        ),
      ),
    );
    if (inFlight.get(key) === entry) {
      entry.fiber = fiber;
    } else if (fiber.pollUnsafe() === undefined) {
      fiber.interruptUnsafe();
    }
  });

  const generateReason = Effect.fn("ApprovalReasonReactor.generateReason")(
    function* (
      threadId: ThreadId,
      item: ApprovalRequestTurnItem,
      contentKey: string,
      entry: InFlightEntry,
      runs: FiberSet.FiberSet<void, never>,
    ) {
      const thread = yield* projections.findThread(threadId);
      if (thread === null || thread.deletedAt !== null) return;

      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return;

      const key = `${threadId}:${item.requestId}`;
      const initial = yield* projections.getTurnItem({ threadId, itemId: item.id });
      const initialRuntimeRequest = yield* projections.getRuntimeRequest(threadId, item.requestId);
      if (
        !isEligibleApproval(initial) ||
        (initialRuntimeRequest !== undefined && initialRuntimeRequest.status !== "pending")
      ) {
        return;
      }
      if (approvalContentKey(initial) !== contentKey) {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        yield* schedule(threadId, initial, runs);
        return;
      }

      if (initial.reasonGenerating !== true) {
        const startEventId = yield* idAllocator.allocate.event({ threadId });
        const startNow = yield* DateTime.now;
        const startWrite = yield* eventSink.writeIfTurnItemUnchanged({
          expected: initial,
          events: [
            {
              id: startEventId,
              type: "turn-item.updated",
              threadId,
              ...(initial.runId === null ? {} : { runId: initial.runId }),
              ...(initial.nodeId === null ? {} : { nodeId: initial.nodeId }),
              occurredAt: startNow,
              payload: { ...initial, reasonGenerating: true, updatedAt: startNow },
            },
          ],
        });
        if (!startWrite.committed) {
          const latest = yield* projections.getTurnItem({ threadId, itemId: item.id });
          const latestRuntimeRequest = yield* projections.getRuntimeRequest(
            threadId,
            item.requestId,
          );
          if (
            !isEligibleApproval(latest) ||
            (latestRuntimeRequest !== undefined && latestRuntimeRequest.status !== "pending")
          ) {
            return;
          }
          if (approvalContentKey(latest) !== contentKey) {
            if (inFlight.get(key) === entry) inFlight.delete(key);
            yield* schedule(threadId, latest, runs);
            return;
          }
        }
      }

      const settings = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
      ).settings;

      const worktreePath = thread.worktreePath;
      const worktreeExists =
        worktreePath !== null &&
        (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)));
      const cwd = worktreeExists ? worktreePath : project.value.workspaceRoot;

      const recentContext = yield* collectRecentContext(threadId, initial);
      const threadTitle = thread.title.trim();

      const result = yield* semaphore.withPermits(1)(
        textGeneration.generateApprovalReason({
          cwd,
          requestKind: item.requestKind,
          ...(item.prompt ? { prompt: item.prompt } : {}),
          ...(item.appName ? { appName: item.appName } : {}),
          projectTitle: project.value.title,
          ...(threadTitle ? { threadTitle } : {}),
          ...(recentContext ? { recentContext } : {}),
          modelSelection: settings.textGenerationModelSelection,
          projectId: thread.projectId,
          responseTimeout: "30 seconds",
        }),
      );

      const current = yield* projections.getTurnItem({ threadId, itemId: item.id });
      const runtimeRequest = yield* projections.getRuntimeRequest(threadId, item.requestId);
      if (
        !isEligibleApproval(current) ||
        (runtimeRequest !== undefined && runtimeRequest.status !== "pending")
      ) {
        return;
      }

      if (approvalContentKey(current) !== contentKey) {
        // Detach this run first so schedule's cancel(key) does not interrupt the active fiber before spawning the replacement.
        if (inFlight.get(key) === entry) inFlight.delete(key);
        yield* schedule(threadId, current, runs);
        return;
      }

      const id = yield* idAllocator.allocate.event({ threadId });
      const now = yield* DateTime.now;
      const { reasonGenerating: _omit, ...rest } = current;
      const write = yield* eventSink.writeIfTurnItemUnchanged({
        expected: current,
        events: [
          {
            id,
            type: "turn-item.updated",
            threadId,
            ...(current.runId === null ? {} : { runId: current.runId }),
            ...(current.nodeId === null ? {} : { nodeId: current.nodeId }),
            occurredAt: now,
            payload: { ...rest, reason: result.reason, updatedAt: now },
          },
        ],
      });
      if (!write.committed) {
        const latest = yield* projections.getTurnItem({ threadId, itemId: item.id });
        const latestRuntimeRequest = yield* projections.getRuntimeRequest(threadId, item.requestId);
        if (
          isEligibleApproval(latest) &&
          (latestRuntimeRequest === undefined || latestRuntimeRequest.status === "pending") &&
          approvalContentKey(latest) !== contentKey
        ) {
          if (inFlight.get(key) === entry) inFlight.delete(key);
          yield* schedule(threadId, latest, runs);
        }
      }
    },
    (effect, threadId, item, contentKey) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Approval reason generation failed", {
                threadId,
                requestId: item.requestId,
                cause,
              }).pipe(Effect.andThen(clearReasonGenerating(threadId, item.id, contentKey))),
        ),
      ),
  );

  const start: ApprovalReasonReactor["Service"]["start"] = Effect.fn("ApprovalReasonReactor.start")(
    function* () {
      const runs = yield* FiberSet.make<void, never>();
      runSets.add(runs);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          runSets.delete(runs);
        }),
      );
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          Effect.gen(function* () {
            if (event.type === "turn-item.updated" && event.payload.type === "approval_request") {
              yield* schedule(event.threadId, event.payload, runs);
              return;
            }
            if (event.type === "runtime-request.updated" && event.payload.status !== "pending") {
              cancel(`${event.threadId}:${event.payload.id}`);
              return;
            }
            if (event.type === "thread.deleted") {
              cancelThread(event.threadId);
            }
          }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Approval reason event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return ApprovalReasonReactor.of({
    start,
    drain: Effect.suspend(() =>
      Effect.forEach(Array.from(runSets), FiberSet.awaitEmpty, { discard: true }),
    ),
  });
});

export const layer = Layer.effect(ApprovalReasonReactor, make);
