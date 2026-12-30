import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import { MspError, type ProcessExit, type SendUserTurnOptions } from "@muse-code/sdk";
import type { NodeId, PlanId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { MUSE_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItemStatus,
  OrchestrationV2TurnItem,
  OrchestrationV2PlanStep,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderApprovalDecision } from "@t3tools/contracts/providerPolicy";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import type { MuseSettings } from "../settings.ts";
import { TERMINAL_OUTPUT_TAIL_CHARS } from "@t3tools/shared/terminalOutput";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { trackAgentProcess, AgentScope, createScopeStopper } from "@t3tools/shared/AgentScope";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { T3_CODE_BROWSER_TOOL_INSTRUCTIONS } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { museModelCapabilities, resolveMuseReasoningEffort } from "./modelCatalog.ts";
import {
  MuseApproval,
  MuseCompactResult,
  MuseContextUsage,
  MuseDelta,
  MuseItemEvent,
  MuseSessionResult,
  MuseSubscriptionUsage,
  MuseTaskList,
  MuseTokenUsageEvent,
  MuseTodoList,
  MuseRetryScheduled,
  MuseTurnCompleted,
  MuseTurnStartResult,
  MuseUserInput,
  museApprovalChoices,
  museApprovalDecision,
  museApprovalOptions,
  type MuseItem,
} from "./protocol.ts";
import {
  isMuseUsageLimitFailure,
  museUsageLimitResetAt,
  museUsageToLimits,
} from "./usageLimits.ts";
import {
  createMuseSdkHostEffect,
  MuseSdkError,
  museApprovalMode,
  museCanonicalPath,
  musePermissionProfile,
  museWorkspaceRoot,
  type createMuseSdkHost,
  type MuseSdkHost,
} from "./sdk.ts";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  providerMessageTextWithAttachmentPaths,
  isProviderNativeImageAttachment,
} from "@t3tools/provider-core/server/attachmentPrompt";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  backgroundWorkNotification,
  type BackgroundWorkReport,
} from "@t3tools/provider-core/server/notification";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  isMuseCommand,
  museCommandLabel,
  museItemStatus,
  museToolPresentation,
} from "./itemPresentation.ts";

const MUSE_PROVIDER = ProviderDriverKind.make("muse");
import { MuseProviderCapabilities } from "./capabilities.ts";

const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

export interface MuseAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: MuseSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly createHost?: typeof createMuseSdkHost;
  readonly requestTimeoutMs?: number;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  /** Receives every account-wide usage report, whichever session's host sent it. */
  readonly onUsageLimits?: ManagedServerProvider["applyUsageLimits"];
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
}

const liveCommandTail = (output: string | undefined) =>
  (output ?? "").slice(-4 * TERMINAL_OUTPUT_TAIL_CHARS);

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeId: string;
  readonly joined: Set<string>;
  readonly items: Map<string, MuseItem>;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  readonly dirty: Set<string>;
  /** Commands whose viewers hold the output so far. */
  readonly streamedCommands: Set<string>;
  readonly settledRequests: Set<string>;
  readonly retries: Array<MuseRetryRow>;
  readonly done: Deferred.Deferred<void>;
  todoPlanId?: PlanId;
  nextOrdinal: number;
  flushScheduled: boolean;
  interruptRequested: boolean;
  foregroundCompleted: boolean;
  sawBackgroundCandidate: boolean;
  compact: boolean;
}

interface MuseRetryRow {
  readonly method: string;
  readonly nativeId: string;
  readonly retry: OrchestrationV2ProviderRetry;
  readonly cause: string;
  readonly code: string | undefined;
  running: boolean;
}

interface PendingRequest {
  readonly native:
    | { type: "approval"; value: MuseApproval }
    | { type: "question"; value: MuseUserInput };
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
  response?: Pick<OrchestrationV2RuntimeRequest, "decision" | "answers">;
  shown: boolean;
}

// Muse 1.4.4 cannot read/subscribe to inline child sessions; retain prompt, root status, and result here.
interface ChildContext {
  readonly childSessionId: string;
  readonly childThreadId: ThreadId;
  readonly appThread: OrchestrationV2AppThread;
  readonly rootNodeId: NodeId;
  readonly parentThreadId: ThreadId;
  status: OrchestrationV2TurnItemStatus;
  result?: string;
}

const nativeRef = (nativeId: string) => ({
  driver: MUSE_PROVIDER,
  nativeId,
  strength: "strong" as const,
});
/** The roster lists a child under its turn item's native id, so readers can pair the two. */
const backgroundTaskId = (item: MuseItem) =>
  item.kind === "subagent" ? item.childSessionId || item.subagentId || item.itemId : item.itemId;

/** One live background workload from `task/list` or a completed monitor tool call. */
interface LiveBackgroundTask {
  readonly kind: "monitor" | "command";
  readonly description?: string;
  readonly awaited: true;
}

/** A finished background task whose follow-up wake turn has not started yet. */
interface OwedWakeTask {
  readonly description?: string;
}

const isMonitorTask = (task: { readonly kind: string; readonly tool?: string | undefined }) =>
  task.tool?.toLowerCase() === "monitor" || task.kind.toLowerCase().includes("monitor");

/**
 * Muse marks a yielded or backgrounded tool call with `statusLine: "terminal process running"`,
 * `background: true`, or `backgroundStatus.state === "backgrounded"`.
 */
const isBackgroundedToolCall = (item: MuseItem) =>
  item.kind === "toolCall" &&
  (item.background === true ||
    item.statusLine === "terminal process running" ||
    item.backgroundStatus?.state === "backgrounded");

const isMonitorToolCall = (item: MuseItem) =>
  item.kind === "toolCall" && isMonitorTask({ kind: item.kind, tool: item.tool });

const backgroundKind = (item: MuseItem | undefined) =>
  item?.kind === "subagent"
    ? ("subagent" as const)
    : item?.kind === "toolCall"
      ? isMonitorTask({ kind: item.kind, tool: item.tool })
        ? ("monitor" as const)
        : ("command" as const)
      : ("background_task" as const);

const backgroundLabel = (item: MuseItem | undefined) =>
  item?.kind === "toolCall"
    ? isMonitorTask({ kind: item.kind, tool: item.tool })
      ? (item.tool ?? item.entryId)
      : (museCommandLabel(item) ?? item.tool ?? item.entryId)
    : (item?.objective ?? item?.entryId ?? item?.fallbackText);

const liveBackgroundTask = (
  task: {
    readonly kind: string;
    readonly tool?: string | undefined;
    readonly command?: string | undefined;
  },
  label?: string,
): LiveBackgroundTask => {
  const monitor = isMonitorTask(task);
  const command = task.command?.trim();
  const description =
    label ??
    (monitor ? (task.tool ?? "monitor") : command || task.tool || task.kind.replace(/^tool\./, ""));
  return {
    kind: monitor ? "monitor" : "command",
    ...(description ? { description } : {}),
    // Muse delivers a backgrounded task's terminal result as runtime context and wakes the session.
    awaited: true,
  };
};
const recordSchema = Schema.Record(Schema.String, Schema.Unknown);
const INFORMATIONAL_NOTIFICATIONS = new Set([
  "session/contextUsage",
  "session/tokenUsage",
  "session/todoListChanged",
  "turn/retryScheduled",
  "turn/modelRetryScheduled",
  "usage/changed",
]);
const TOOLS_WITH_NATIVE_ROWS = new Set(["write_todos", "request_user_input", "workflow"]);
// Reminder children and other runtime items can start while the model is still retrying.
const MODEL_OUTPUT_KINDS = new Set(["agentMessage", "reasoning", "toolCall"]);
const responseAnswerSchema = Schema.Union([Schema.String, Schema.Array(Schema.String)]);

export const makeMuseAdapter = Effect.fn("makeMuseAdapter")(function* (
  options: MuseAdapterOptions,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const agentScope = yield* AgentScope;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: MUSE_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });
  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: MUSE_PROVIDER,
    getCapabilities: Effect.fn("MuseAdapter.getCapabilities")(function () {
      return Effect.succeed(MuseProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("MuseAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("MuseAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* protocolError("Muse Code is disabled");
      if (input.runtimePolicy.interactionMode === "plan")
        return yield* protocolError("Muse Code does not support dedicated Plan mode");
      const scope = yield* Effect.scope;
      // Native realpath also corrects filesystem case, which Muse validates.
      const requestedCwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const cwd = yield* museCanonicalPath(requestedCwd);
      const workspaceRoot = yield* museWorkspaceRoot(cwd);
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: MUSE_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: MuseProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      type Inbox =
        | { type: "notification"; method: string; params: unknown; epoch: number }
        | { type: "failure"; cause: unknown; epoch: number }
        | { type: "flush"; turn: ActiveTurn }
        | { type: "refreshBackgroundTasks" }
        | {
            type: "applyBackgroundTasks";
            generation: number;
            epoch: number;
            listed: Option.Option<Option.Option<typeof MuseTaskList.Type>>;
          };
      const inbox = yield* Queue.unbounded<Inbox>();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      let host: MuseSdkHost;
      let hostEpoch = 0;
      let closed = false;
      let broken = false;
      // Only idle host failures can be retried on this runtime.
      let relaunchable = false;
      let nativeSessionId: string | undefined;
      let thread: OrchestrationV2ProviderThread | undefined;
      let hasT3Mcp = false;
      let hasBrowserTools = false;
      let active: ActiveTurn | undefined;
      let lastProviderTurn: OrchestrationV2ProviderTurn | undefined;
      let latestSubscriptionUsage: MuseSubscriptionUsage | undefined;
      const agentEndedAt = new Map<string, DateTime.Utc>();
      const resolveModel = Effect.fnUntraced(function* (selection: ModelSelection) {
        if (selection.model !== MUSE_DEFAULT_MODEL) return selection.model;
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        return catalog.find((model) => model.isDefault && !model.isCustom)?.slug;
      });
      const pending = new Map<RuntimeRequestId, PendingRequest>();
      const seenTerminals = new Set<string>();
      const observedChildren = new Map<string, ActiveTurn>();
      // Stop publishes these as interrupted while the native item stays inProgress.
      // Foreground finish must not synthesize a second terminal for them.
      const stopSettledItems = new Set<string>();
      const liveTasks = new Map<string, LiveBackgroundTask>();
      const owedWakes = new Map<string, OwedWakeTask>();
      // Monitors whose own wake already ran. A later row still owes a wake when only an earlier one joined.
      const consumedWakeTaskIds = new Set<string>();
      const consumeOwedWakes = () => {
        for (const taskId of owedWakes.keys()) consumedWakeTaskIds.add(taskId);
        owedWakes.clear();
      };
      // Stop invalidates an in-flight `task/list` read so stale rows cannot reappear.
      let taskListGeneration = 0;
      let taskListRefreshScheduled = false;
      let taskListReadInFlight = false;
      let taskListRefreshPending = false;
      // Consecutive failed reconciliations; a fresh trigger or a good listing resets the budget.
      let taskListRetryCount = 0;
      const MAX_TASK_LIST_RETRIES = 5;
      // Muse starts a wake turn to report work ended by Stop; mute those wakes until the next user turn.
      let muteWakes = false;
      // A Stop whose `task/stopAll` failed; the cancelled turn no longer lists the work it left running.
      let backgroundStopOwed = false;
      const childrenByItemId = new Map<string, ChildContext>();
      const agentTitles = new Map<string, string>();
      const finishedBackground: Array<BackgroundWorkReport> = [];
      let wake:
        | { readonly nativeId: string; readonly events: Array<[string, unknown]> }
        | undefined;
      const hasObservedBackgroundTools = () =>
        [...observedChildren].some(
          ([itemId, owner]) => owner.items.get(itemId)?.kind === "toolCall",
        );
      // Only unresolved work justifies a (re)conciliation read; an empty session must not probe forever.
      const hasUnresolvedBackgroundWork = () =>
        liveTasks.size > 0 ||
        hasObservedBackgroundTools() ||
        owedWakes.size > 0 ||
        (thread?.pendingBackgroundTasks?.length ?? 0) > 0;
      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);
      const decode = <A, I>(schema: Schema.Codec<A, I>, data: unknown) =>
        Schema.decodeUnknownEffect(schema)(data).pipe(
          Effect.mapError((cause) => protocolError("Invalid Muse protocol response", cause)),
        );
      const request = (
        method: string,
        params: Record<string, unknown>,
        command = true,
        commandId?: string,
      ) =>
        Effect.tryPromise({
          try: () =>
            command
              ? host.connection.command(
                  method,
                  { ...(nativeSessionId ? { sessionId: nativeSessionId } : {}), ...params },
                  {
                    ...(method === "turn/start" ? {} : { maxAttempts: 1 }),
                    ...(commandId ? { commandId } : {}),
                  },
                )
              : host.connection.request(method, {
                  ...(nativeSessionId ? { sessionId: nativeSessionId } : {}),
                  ...params,
                }),
          catch: (cause) =>
            protocolError(
              cause instanceof Error && cause.message
                ? `Muse ${method} failed: ${cause.message}`
                : `Muse ${method} failed`,
              cause,
            ),
        }).pipe(
          Effect.timeout(options.requestTimeoutMs ?? 30_000),
          Effect.catchTags({
            // The enclosing operation owns the span for this inline handler.
            TimeoutError: Effect.fnUntraced(function* (cause) {
              yield* eventPermit.withPermits(1)(failHost(cause));
              return yield* protocolError(`Muse ${method} timed out; its host was closed`, cause);
            }),
          }),
        );
      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = {
          ...session,
          status,
          // lastError is the thread banner, so it gets the failure item's bounded, redacted text.
          lastError:
            lastError === null ? null : makeProviderFailure({ message: lastError }).message,
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: MUSE_PROVIDER,
          providerSession: session,
        });
      });
      const reportStartupPhase = Effect.fn("MuseAdapter.reportStartupPhase")(function* (
        phase: string | undefined,
      ) {
        if (session.startupPhase === phase) return;
        const { startupPhase: _reported, ...current } = session;
        session = {
          ...current,
          ...(phase === undefined ? {} : { startupPhase: phase }),
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: MUSE_PROVIDER,
          providerSession: session,
        });
      });
      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        if (!thread) return;
        thread = { ...thread, ...patch, updatedAt: yield* DateTime.now };
        yield* emit({
          type: "provider_thread.updated",
          driver: MUSE_PROVIDER,
          providerThread: thread,
        });
      });
      const itemIdentity = (turn: ActiveTurn, nativeId: string) =>
        `${options.instanceId}:${turn.input.providerThread.id}:${turn.nativeId}:${nativeId}`;
      const baseItem = (turn: ActiveTurn, nativeId: string, time: DateTime.Utc) => {
        if (!turn.ordinals.has(nativeId)) turn.ordinals.set(nativeId, turn.nextOrdinal++);
        if (!turn.started.has(nativeId)) turn.started.set(nativeId, time);
        const identity = itemIdentity(turn, nativeId);
        return {
          id: idAllocator.derive.turnItemFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: nativeRef(nativeId),
          parentItemId: null,
          ordinal: turn.ordinals.get(nativeId)!,
          startedAt: turn.started.get(nativeId)!,
          updatedAt: time,
        };
      };
      const emitRetry = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        row: MuseRetryRow,
        status: "running" | "completed" | "interrupted",
      ) {
        const time = yield* DateTime.now;
        const base = baseItem(turn, row.nativeId, time);
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: {
            ...makeProviderRetryTurnItem({
              ...base,
              driver: MUSE_PROVIDER,
              nodeId: turn.input.rootNodeId,
              itemOrdinal: base.ordinal,
              failure: makeProviderFailure({
                // Clients append the wait from `retry` after this sentence.
                message: status === "running" ? `${row.cause}.` : row.cause,
                code: row.code,
                class: "provider_error",
                retryable: true,
              }),
              retry: row.retry,
              status,
              updatedAt: time,
            }),
            // The shared helper keys one row per turn; a long Muse turn can retry several times.
            id: base.id,
          },
        });
      });
      // Muse sends no recovered event, so model output or the turn's end closes open retry rows.
      const settleRetries = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "interrupted",
      ) {
        for (const row of turn.retries) {
          if (!row.running) continue;
          row.running = false;
          yield* emitRetry(turn, row, status);
        }
      });
      const childItemIdentity = (context: ChildContext, nativeId: string) =>
        `${options.instanceId}:child:${context.childSessionId}:${nativeId}`;
      const itemStatus = (item: MuseItem): OrchestrationV2TurnItemStatus => {
        const status = museItemStatus(item);
        return status === "running" &&
          item.kind === "subagent" &&
          item.controlStatus === "resultReady"
          ? "completed"
          : status;
      };
      const publishChildRoot = Effect.fnUntraced(function* (
        context: ChildContext,
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        context.status = status;
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: context.rootNodeId,
            threadId: context.childThreadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: context.rootNodeId,
            kind: "root_turn",
            status,
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: nativeRef(context.childSessionId),
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: context.appThread.createdAt,
            completedAt: status === "running" || status === "pending" ? null : time,
          },
        });
      });
      const publishChildMessage = Effect.fnUntraced(function* (
        context: ChildContext,
        role: "user" | "assistant",
        text: string,
        suffix: "prompt" | "result",
        time: DateTime.Utc,
      ) {
        const identity = childItemIdentity(context, suffix);
        const artifacts = makeSubagentConversationArtifacts({
          messageId: idAllocator.derive.messageFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          ...(role === "user" ? { senderThreadId: context.parentThreadId } : {}),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: identity,
          }),
          threadId: context.childThreadId,
          rootNodeId: context.rootNodeId,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: nativeRef(context.childSessionId),
          role,
          text,
          ordinal: suffix === "prompt" ? 1 : 2,
          now: time,
        });
        yield* emit({ type: "message.updated", driver: MUSE_PROVIDER, message: artifacts.message });
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: artifacts.turnItem,
        });
      });
      const ensureChildContext = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        parentNodeId: NodeId,
        title: string,
        prompt: string,
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        const existing = childrenByItemId.get(item.itemId);
        const childSessionId = item.childSessionId;
        if (existing || !childSessionId) return existing;
        const childThreadId = idAllocator.derive.subagentThread({
          driver: MUSE_PROVIDER,
          providerInstanceId: options.instanceId,
          nativeThreadId: childSessionId,
        });
        const appThread = makeSubagentChildThread({
          parentThread: turn.input.appThread,
          childThreadId,
          parentNodeId,
          activeProviderThreadId: null,
          providerInstanceId: options.instanceId,
          modelSelection: turn.input.modelSelection,
          title,
          now: time,
          createdBy: "agent",
          creationSource: "provider",
        });
        const context: ChildContext = {
          childSessionId,
          childThreadId,
          appThread,
          rootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: `${options.instanceId}:child:${childSessionId}:thread-root`,
          }),
          parentThreadId: turn.input.threadId,
          status,
        };
        childrenByItemId.set(item.itemId, context);
        yield* emit({ type: "app_thread.created", driver: MUSE_PROVIDER, appThread });
        yield* publishChildRoot(context, status, time);
        if (prompt) yield* publishChildMessage(context, "user", prompt, "prompt", time);
        return context;
      });
      const publishNativeSubagent = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        base: ReturnType<typeof baseItem> & {
          readonly status: OrchestrationV2TurnItemStatus;
          readonly completedAt: DateTime.Utc | null;
          readonly title: string | null;
        },
        status: OrchestrationV2TurnItemStatus,
        time: DateTime.Utc,
      ) {
        const prompt = item.objective ?? item.fallbackText ?? "";
        const settled = status !== "running" && status !== "pending";
        const endKey = `subagent:${item.itemId}`;
        if (settled && !agentEndedAt.has(endKey)) agentEndedAt.set(endKey, time);
        if (!settled) agentEndedAt.delete(endKey);
        const completedAt = settled ? (agentEndedAt.get(endKey) ?? time) : null;
        if (!agentTitles.has(endKey))
          agentTitles.set(
            endKey,
            subagentThreadTitle({
              parentTitle: turn.input.appThread.title,
              prompt,
              title: item.role ?? null,
              ordinal: childrenByItemId.size + 1,
            }),
          );
        const title = agentTitles.get(endKey)!;
        const context = yield* ensureChildContext(
          turn,
          item,
          base.nodeId,
          title,
          prompt,
          status,
          time,
        );
        const resultText =
          item.result?.text ??
          item.result?.summary ??
          (status === "failed" ? item.failureReason : undefined);
        const result = resultText ?? null;
        const nativeTaskRef = nativeRef(backgroundTaskId(item));
        const subagent: OrchestrationV2Subagent = {
          id: base.nodeId,
          threadId: base.threadId,
          runId: base.runId,
          parentNodeId: turn.input.rootNodeId,
          origin: "provider_native",
          createdBy: "agent",
          driver: MUSE_PROVIDER,
          providerInstanceId: options.instanceId,
          providerThreadId: base.providerThreadId,
          childThreadId: context?.childThreadId ?? null,
          nativeTaskRef,
          prompt,
          title,
          model: null,
          status,
          result,
          startedAt: base.startedAt,
          completedAt,
          updatedAt: time,
        };
        yield* emit({ type: "subagent.updated", driver: MUSE_PROVIDER, subagent });
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: "subagent",
            status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: nativeTaskRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt,
          },
        });
        yield* emit({
          type: "turn_item.updated",
          driver: MUSE_PROVIDER,
          turnItem: {
            ...base,
            nativeItemRef: nativeTaskRef,
            type: "subagent",
            status,
            title,
            completedAt,
            subagentId: subagent.id,
            origin: "provider_native",
            driver: MUSE_PROVIDER,
            providerInstanceId: options.instanceId,
            childThreadId: subagent.childThreadId,
            prompt,
            result,
          },
        });
        if (context) {
          if (context.status !== status) yield* publishChildRoot(context, status, time);
          if (settled && result?.trim() && context.result !== result) {
            context.result = result;
            yield* publishChildMessage(context, "assistant", result, "result", time);
          }
        }
      });
      const syncBackground = Effect.fnUntraced(function* () {
        const tasks: OrchestrationV2PendingBackgroundTask[] = [];
        const listed = new Set<string>();
        for (const [itemId, owner] of observedChildren) {
          const item = owner.items.get(itemId);
          const taskId = item ? backgroundTaskId(item) : itemId;
          if (listed.has(taskId)) continue;
          listed.add(taskId);
          const kind = backgroundKind(item);
          const description = backgroundLabel(item);
          tasks.push({
            taskId,
            kind,
            // Muse always wakes the session when a yielded command or monitor finishes.
            ...(kind === "command" || kind === "monitor" ? { awaited: true as const } : {}),
            ...(description ? { description } : {}),
          });
        }
        // Monitors and resumed tasks may have no running turn item; `task/list` reports them.
        for (const [taskId, task] of liveTasks) {
          if (listed.has(taskId)) continue;
          listed.add(taskId);
          tasks.push({ taskId, ...task });
        }
        // Keep completion held between background completion and the wake continuation's start.
        for (const [taskId, owed] of owedWakes) {
          if (listed.has(taskId)) continue;
          listed.add(taskId);
          tasks.push({
            taskId,
            kind: "background_task",
            awaited: true,
            ...(owed.description ? { description: owed.description } : {}),
          });
        }
        if (wake && owedWakes.size === 0 && !listed.has(wake.nativeId)) {
          tasks.push({
            taskId: wake.nativeId,
            kind: "background_task",
            awaited: true,
          });
        }
        yield* updateThread({ pendingBackgroundTasks: tasks });
      });
      // Reconcile against Muse's `task/list` without tearing down the host if unsupported or slow.
      const readTaskList = Effect.tryPromise({
        try: () =>
          host.connection.request(
            "task/list",
            nativeSessionId ? { sessionId: nativeSessionId } : {},
          ),
        catch: (cause) => protocolError("Muse task/list failed", cause),
      }).pipe(
        Effect.flatMap((value) => decode(MuseTaskList, value)),
        Effect.timeoutOption(5_000),
        Effect.option,
      );
      // Per-row reconciliation shares the MuseAdapter.refreshBackgroundTasks span.
      const applyTaskList = Effect.fnUntraced(function* (
        generation: number,
        listed: Option.Option<Option.Option<typeof MuseTaskList.Type>>,
      ) {
        if (generation !== taskListGeneration || closed || broken) return;
        const storedPending = (thread?.pendingBackgroundTasks?.length ?? 0) > 0;
        if (Option.isNone(listed) || Option.isNone(listed.value)) {
          // An unreadable listing cannot confirm a live row finished. Keep the hold so idle
          // cleanup cannot drop a running monitor. A stored roster with nothing live is stale.
          if (liveTasks.size === 0 && storedPending) yield* syncBackground();
          if (!hasUnresolvedBackgroundWork()) {
            taskListRetryCount = 0;
            return;
          }
          taskListRetryCount++;
          if (taskListRetryCount > MAX_TASK_LIST_RETRIES) {
            // Terminal for this trigger: keep the last known roster and let the next fresh
            // trigger (turn completion, resume) earn a new retry budget.
            yield* Effect.logWarning(
              `Muse task/list reconciliation failed ${MAX_TASK_LIST_RETRIES} times; keeping the last known background roster`,
            );
            return;
          }
          yield* scheduleTaskListRefresh;
          return;
        }
        taskListRetryCount = 0;
        const previousSize = liveTasks.size;
        const previousLabels = new Map(liveTasks);
        liveTasks.clear();
        for (const task of listed.value.value.tasks) {
          if (task.status !== "inProgress" || task.executionMode === "foreground") continue;
          const existing = previousLabels.get(task.taskId);
          const observedItem = observedChildren.get(task.taskId)?.items.get(task.taskId);
          const label =
            existing?.description ?? (observedItem ? backgroundLabel(observedItem) : undefined);
          liveTasks.set(task.taskId, liveBackgroundTask(task, label));
        }
        // A monitor's tool call already completed, so its watch ending shows only as a vanished row.
        // Owe a wake per row this turn started whose own wake has not run, even if an earlier wake joined.
        const owner = active;
        if (owner?.foregroundCompleted && options.continuationRequests !== undefined && !muteWakes)
          for (const [taskId, task] of previousLabels) {
            if (
              liveTasks.has(taskId) ||
              observedChildren.has(taskId) ||
              !owner.items.has(taskId) ||
              consumedWakeTaskIds.has(taskId)
            )
              continue;
            finishedBackground.push({
              kind: task.kind === "command" ? "command" : "background_task",
              label: task.description,
              outcome: "completed",
            });
            owedWakes.set(taskId, task.description ? { description: task.description } : {});
          }
        if (previousSize > 0 || liveTasks.size > 0 || storedPending) yield* syncBackground();
      });
      const scheduleTaskListRefresh = Effect.gen(function* () {
        if (taskListRefreshScheduled || closed || broken) return;
        if (!hasUnresolvedBackgroundWork()) return;
        if (taskListRetryCount > MAX_TASK_LIST_RETRIES) return;
        taskListRefreshScheduled = true;
        const delayMs = Math.min(500 * 2 ** Math.max(0, taskListRetryCount - 1), 8_000);
        yield* Effect.sleep(delayMs).pipe(
          Effect.andThen(
            Effect.sync(() => {
              taskListRefreshScheduled = false;
            }),
          ),
          Effect.andThen(Queue.offer(inbox, { type: "refreshBackgroundTasks" })),
          Effect.forkIn(scope),
        );
      });
      // Scheduled retries run their `task/list` read off the inbox: the sequential consumer
      // only applies the result (generation- and epoch-checked), so a stalled read cannot
      // block native events or Stop acquiring `eventPermit`.
      const forkTaskListRefresh: Effect.Effect<void> = Effect.gen(function* () {
        if (closed || broken) return;
        if (taskListReadInFlight) {
          taskListRefreshPending = true;
          return;
        }
        if (!hasUnresolvedBackgroundWork()) return;
        taskListReadInFlight = true;
        const generation = taskListGeneration;
        const epoch = hostEpoch;
        yield* Effect.gen(function* () {
          const listed = yield* readTaskList;
          yield* Queue.offer(inbox, { type: "applyBackgroundTasks", generation, epoch, listed });
          taskListReadInFlight = false;
          if (taskListRefreshPending && !closed && !broken) {
            taskListRefreshPending = false;
            yield* forkTaskListRefresh;
          }
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              taskListReadInFlight = false;
            }),
          ),
          Effect.forkIn(scope),
        );
      });
      // Direct callers only (turn completion, resume): these must land before the caller
      // proceeds. Scheduled retries go through forkTaskListRefresh instead.
      const refreshBackgroundTasks = Effect.fn("MuseAdapter.refreshBackgroundTasks")(function* (
        releasePermit = false,
      ) {
        taskListRetryCount = 0;
        const generation = taskListGeneration;
        // Drop the event permit during the read so Stop can clear rows before a stale result lands.
        const listed = yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            if (releasePermit) yield* eventPermit.release(1);
            return yield* restore(readTaskList).pipe(
              Effect.ensuring(releasePermit ? eventPermit.take(1) : Effect.void),
            );
          }),
        );
        yield* applyTaskList(generation, listed);
      });
      const publishItem = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        terminal?: OrchestrationV2TurnItem["status"],
      ) {
        // Muse's skill-reminder child runs on every model step; it is housekeeping, not work.
        if (item.kind === "userMessage" || item.kind === "reminderChild") return;
        if (
          item.kind === "toolCall" &&
          item.tool &&
          TOOLS_WITH_NATIVE_ROWS.has(item.tool) &&
          item.status !== "failed"
        )
          return;
        const time = yield* DateTime.now;
        const status = terminal ?? itemStatus(item);
        const trackedBackgroundTool =
          isBackgroundedToolCall(item) ||
          (item.kind === "toolCall" && observedChildren.has(item.itemId));
        if (isBackgroundedToolCall(item) || isMonitorToolCall(item)) {
          turn.sawBackgroundCandidate = true;
        }
        if (item.kind === "subagent" || item.kind === "workflow" || trackedBackgroundTool) {
          const wasRunning = observedChildren.has(item.itemId);
          const taskId = backgroundTaskId(item);
          let wakeQueued = false;
          if (status === "running") {
            observedChildren.set(item.itemId, turn);
            if (owedWakes.delete(taskId)) wakeQueued = true;
          } else if (observedChildren.delete(item.itemId)) {
            liveTasks.delete(item.itemId);
            const reportKind = backgroundKind(item);
            const label = backgroundLabel(item);
            // Work ending while idle, or after foreground work ended on the active turn,
            // cannot drain into the current turn: Muse starts a follow-up wake turn for it.
            const awaitsFollowUpWake =
              terminal === undefined &&
              !muteWakes &&
              (active === undefined || active.foregroundCompleted);
            if (awaitsFollowUpWake) {
              finishedBackground.push({
                kind: reportKind === "monitor" ? "background_task" : reportKind,
                label,
                outcome:
                  status === "completed"
                    ? "completed"
                    : status === "cancelled"
                      ? "cancelled"
                      : "failed",
              });
              if (options.continuationRequests !== undefined) {
                owedWakes.set(taskId, label ? { description: label } : {});
                wakeQueued = true;
              }
            }
          }
          const running = observedChildren.has(item.itemId);
          // Muse reveals a subagent's ids over several revisions, so a running child is
          // relisted whenever the id its turn item carries moves.
          const listed = thread?.pendingBackgroundTasks?.some((task) => task.taskId === taskId);
          if (wasRunning !== running || (running && !listed) || wakeQueued) yield* syncBackground();
        }
        // A monitor call completes as a tool call while its watch remains live in `task/list`.
        if (isMonitorToolCall(item) && status === "completed") {
          const task = liveBackgroundTask(
            { kind: item.kind, tool: item.tool },
            backgroundLabel(item),
          );
          if (liveTasks.get(item.itemId)?.description !== task.description) {
            liveTasks.set(item.itemId, task);
            yield* syncBackground();
          }
        }
        const streaming = status === "running";
        const base = {
          ...baseItem(turn, item.itemId, time),
          status,
          completedAt: streaming ? null : time,
          title: item.tool ?? null,
        };
        if (item.kind === "subagent") {
          yield* publishNativeSubagent(turn, item, base, status, time);
          return;
        }
        const text = item.text ?? item.summary?.join("\n") ?? item.fallbackText ?? "";
        let turnItem: OrchestrationV2TurnItem;
        if (item.kind === "agentMessage") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: MUSE_PROVIDER,
            nativeItemId: itemIdentity(turn, item.itemId),
          });
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            role: "assistant",
            text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: base.startedAt,
            updatedAt: time,
          };
          yield* emit({ type: "message.updated", driver: MUSE_PROVIDER, message });
          turnItem = { ...base, type: "assistant_message", messageId, text, streaming };
        } else if (item.kind === "reasoning") {
          turnItem = { ...base, type: "reasoning", text, streaming };
        } else if (item.kind === "compaction") {
          turnItem = {
            ...base,
            type: "compaction",
            driver: MUSE_PROVIDER,
            summary: text || item.reason,
          };
        } else {
          turnItem = { ...base, ...museToolPresentation(item, status) };
        }
        yield* emit({
          type: "node.updated",
          driver: MUSE_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind:
              item.kind === "agentMessage"
                ? "assistant_message"
                : item.kind === "reasoning"
                  ? "reasoning"
                  : "tool_call",
            status,
            countsForRun: false,
            providerThreadId: base.providerThreadId,
            providerTurnId: base.providerTurnId,
            nativeItemRef: base.nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: base.startedAt,
            completedAt: base.completedAt,
          },
        });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem });
        if (
          streaming &&
          turnItem.type === "command_execution" &&
          turn.streamedCommands.has(item.itemId)
        ) {
          yield* emit({
            type: "command_output.delta",
            driver: MUSE_PROVIDER,
            threadId: turnItem.threadId,
            itemId: turnItem.id,
            chunk: liveCommandTail(turnItem.output),
            replace: true,
          });
        }
        if (item.kind === "workflow") yield* publishWorkflowAgents(turn, item, base, status);
      });
      const publishWorkflowAgents = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        item: MuseItem,
        workflow: { readonly id: OrchestrationV2TurnItem["id"]; readonly nodeId: NodeId },
        workflowStatus: OrchestrationV2TurnItemStatus,
      ) {
        const latest = new Map((item.children ?? []).map((child) => [child.childId, child]));
        for (const [index, child] of [...latest.values()].entries()) {
          const time = yield* DateTime.now;
          const base = baseItem(turn, `${item.itemId}:agent:${child.childId}`, time);
          // Muse marks a failed attempt with `failureKind`, even when its terminal is `completed`.
          const status: OrchestrationV2TurnItemStatus =
            child.terminal === "completed" && child.failureKind === undefined
              ? "completed"
              : child.terminal === "cancelled"
                ? "cancelled"
                : child.terminal !== undefined
                  ? "failed"
                  : workflowStatus !== "running"
                    ? workflowStatus
                    : child.status === "scheduled"
                      ? "pending"
                      : "running";
          const settled = status !== "running" && status !== "pending";
          // Children are re-sent on every workflow change; keep each one's first end time.
          const endKey = `${item.itemId}:${child.childId}:${child.attempt}`;
          if (settled && !agentEndedAt.has(endKey)) agentEndedAt.set(endKey, time);
          // Later revisions drop the label; keep the last one seen.
          if (child.label?.trim()) agentTitles.set(endKey, child.label.trim());
          const title = agentTitles.get(endKey) || `Agent ${index + 1}`;
          const result = child.failureReason ?? child.failureKind ?? null;
          const subagent: OrchestrationV2Subagent = {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: workflow.nodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: MUSE_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: base.providerThreadId,
            childThreadId: null,
            nativeTaskRef: nativeRef(child.childId),
            prompt: title,
            title,
            model: null,
            status,
            result,
            startedAt: base.startedAt,
            completedAt: settled ? (agentEndedAt.get(endKey) ?? time) : null,
            updatedAt: time,
          };
          yield* emit({ type: "subagent.updated", driver: MUSE_PROVIDER, subagent });
          yield* emit({
            type: "node.updated",
            driver: MUSE_PROVIDER,
            node: {
              id: base.nodeId,
              threadId: base.threadId,
              runId: base.runId,
              parentNodeId: workflow.nodeId,
              rootNodeId: turn.input.rootNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: base.providerThreadId,
              providerTurnId: base.providerTurnId,
              nativeItemRef: subagent.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: base.startedAt,
              completedAt: subagent.completedAt,
            },
          });
          yield* emit({
            type: "turn_item.updated",
            driver: MUSE_PROVIDER,
            turnItem: {
              ...base,
              nativeItemRef: subagent.nativeTaskRef,
              parentItemId: workflow.id,
              type: "subagent",
              status,
              title,
              completedAt: subagent.completedAt,
              subagentId: subagent.id,
              origin: "provider_native",
              driver: MUSE_PROVIDER,
              providerInstanceId: options.instanceId,
              childThreadId: null,
              prompt: title,
              result,
            },
          });
        }
      });
      const settleObservedChildren = Effect.fnUntraced(function* (
        status: "failed" | "cancelled" | "interrupted",
      ) {
        taskListGeneration++;
        for (const [itemId, owner] of observedChildren) {
          const item = owner.items.get(itemId);
          if (!item) continue;
          if (status === "interrupted") stopSettledItems.add(itemId);
          yield* publishItem(owner, item, status);
        }
        observedChildren.clear();
        liveTasks.clear();
        owedWakes.clear();
        consumedWakeTaskIds.clear();
        backgroundStopOwed = false;
        finishedBackground.length = 0;
        if (thread?.pendingBackgroundTasks?.length) yield* syncBackground();
        for (const entry of pending.values()) yield* resolvePending(entry, "cancelled");
      });
      // `task/stopAll` only acknowledges admission. Confirm settlement against a post-Stop
      // `task/list` read (bounded polls) before Stop may clear the roster; an unreadable or
      // still-running listing leaves the stop retryable instead of reporting success.
      const confirmBackgroundStopped = Effect.fnUntraced(function* (targets: ReadonlySet<string>) {
        for (let attempt = 0; attempt < 20; attempt++) {
          const listed = yield* readTaskList;
          if (Option.isSome(listed) && Option.isSome(listed.value)) {
            const remaining = listed.value.value.tasks.filter(
              (task) =>
                task.status === "inProgress" &&
                task.executionMode !== "foreground" &&
                (targets.size === 0 || targets.has(task.taskId)),
            );
            if (remaining.length === 0) return true;
          }
          if (attempt < 19) yield* Effect.sleep(250);
        }
        return false;
      });
      const resolvePending = Effect.fnUntraced(function* (
        entry: PendingRequest,
        status: "resolved" | "cancelled",
      ) {
        const time = yield* DateTime.now;
        entry.request = {
          ...entry.request,
          ...(status === "resolved" ? entry.response : undefined),
          status,
          resolvedAt: time,
          responseCapability: { type: "not_resumable", reason: "This Muse request has ended." },
        };
        entry.node = {
          ...entry.node,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
        };
        entry.item = {
          ...entry.item,
          status: status === "resolved" ? "completed" : "cancelled",
          completedAt: time,
          updatedAt: time,
        };
        pending.delete(entry.request.id);
        yield* emit({
          type: "runtime_request.updated",
          driver: MUSE_PROVIDER,
          threadId: input.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: MUSE_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem: entry.item });
      });
      const finish = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "cancelled" | "interrupted" | "failed",
        detail?: string,
        disposition: "reusable" | "broken" = "reusable",
        quota?: { readonly resetsAtMs: number },
      ) {
        if (active !== turn || seenTerminals.has(turn.nativeId)) return;
        seenTerminals.add(turn.nativeId);
        const completedAt = yield* DateTime.now;
        for (const item of turn.items.values()) {
          if (stopSettledItems.has(item.itemId)) continue;
          const running = itemStatus(item) === "running";
          // A subagent without a childSessionId never launched (e.g. a failed subagent_spawn), so
          // nothing will ever finish it once its turn has.
          const launched =
            item.kind === "workflow" || (item.kind === "subagent" && Boolean(item.childSessionId));
          const heldBackground =
            item.kind === "workflow"
              ? true
              : item.kind === "subagent"
                ? launched
                : observedChildren.has(item.itemId);
          if (heldBackground && running && status === "completed" && disposition === "reusable")
            continue;
          if (turn.dirty.has(item.itemId) || running)
            yield* publishItem(
              turn,
              item,
              running
                ? item.kind === "subagent" && status === "completed"
                  ? "failed"
                  : status
                : undefined,
            );
        }
        turn.dirty.clear();
        // A failed turn has its own failure row; its retry rows only record that retrying stopped.
        yield* settleRetries(turn, status === "completed" ? "completed" : "interrupted");
        for (const entry of pending.values())
          if (entry.request.providerTurnId !== null) yield* resolvePending(entry, "cancelled");
        turn.providerTurn = { ...turn.providerTurn, status, completedAt };
        lastProviderTurn = turn.providerTurn;
        yield* emit({
          type: "provider_turn.updated",
          driver: MUSE_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: disposition === "broken" ? "error" : "idle",
          ...(!turn.compact && status === "completed"
            ? { nativeConversationHeadRef: nativeRef(turn.nativeId) }
            : {}),
        });
        yield* updateSession(disposition === "broken" ? "error" : "ready", detail ?? null);
        active = undefined;
        if (status === "failed") {
          const usageLimited =
            disposition === "reusable" && (quota !== undefined || isMuseUsageLimitFailure(detail));
          const failure = makeProviderFailure({
            class:
              disposition === "broken"
                ? "transport_error"
                : usageLimited
                  ? "usage_limit"
                  : "provider_error",
            message: detail ?? "Muse turn failed.",
            ...(usageLimited
              ? {
                  resetAt: museUsageLimitResetAt(
                    latestSubscriptionUsage,
                    DateTime.toEpochMillis(completedAt),
                    { quota, message: detail },
                  ),
                }
              : {}),
          });
          const base = baseItem(turn, `failure:${turn.nativeId}`, completedAt);
          yield* emit({
            type: "turn_item.updated",
            driver: MUSE_PROVIDER,
            turnItem: {
              ...base,
              type: "error",
              status: "failed",
              title: usageLimited ? "Usage limit reached" : null,
              completedAt,
              failure,
            },
          });
          yield* emit({
            type: "turn.terminal",
            driver: MUSE_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure,
            failureItemOrdinal: base.ordinal,
            threadDisposition: disposition,
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: MUSE_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: disposition,
          });
        }
        yield* Deferred.succeed(turn.done, undefined);
      });
      const failHost = Effect.fnUntraced(function* (cause: unknown) {
        if (closed || broken) return;
        hostEpoch++;
        // Registration can replace the host while failure events are consumed.
        const failed = host;
        const turn = active;
        broken = true;
        relaunchable = !turn;
        wake = undefined;
        const rootCause = Cause.isCause(cause) ? Cause.squash(cause) : cause;
        const failure = isOpenSessionError(rootCause) ? rootCause.cause : rootCause;
        const detail = isProtocolError(failure)
          ? failure.detail
          : failure instanceof Error
            ? failure.message
            : "Muse transport failed.";
        if (turn) yield* finish(turn, "failed", detail, "broken");
        else {
          yield* updateThread({ status: "error" });
          yield* updateSession("error", detail);
        }
        yield* settleObservedChildren("failed");
        if (turn) yield* Queue.fail(events, protocolError(detail, cause));
        yield* Effect.tryPromise({
          try: () => failed.close(),
          catch: (cause) => new MuseSdkError({ operation: "close", cause }),
        }).pipe(Effect.ignore, Effect.forkIn(scope));
      });
      const owns = (turn: ActiveTurn, turnId: string) =>
        turnId === turn.nativeId || turn.joined.has(turnId);
      const decideApproval = Effect.fnUntraced(function* (
        entry: PendingRequest,
        decision: ProviderApprovalDecision | undefined,
      ) {
        if (entry.native.type !== "approval") return;
        const approval = entry.native.value;
        const choice = decision && museApprovalChoices(approval).get(decision);
        if (!choice) return yield* protocolError("Muse did not offer this approval decision");
        // Recorded first: Muse can settle the approval before it acknowledges the command.
        entry.response = { decision };
        yield* request("approval/decide", {
          approvalId: approval.approvalId,
          requirementId: approval.currentRequirementId,
          choiceId: choice.choiceId,
        }).pipe(Effect.tapError(() => Effect.sync(() => delete entry.response)));
      });
      const showRequest = Effect.fnUntraced(function* (entry: PendingRequest) {
        entry.shown = true;
        yield* emit({
          type: "runtime_request.updated",
          driver: MUSE_PROVIDER,
          threadId: entry.node.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: MUSE_PROVIDER, node: entry.node });
        yield* emit({ type: "turn_item.updated", driver: MUSE_PROVIDER, turnItem: entry.item });
        yield* updateSession("waiting");
      });
      /**
       * A workflow child's approval is runless: the turn that started the workflow
       * may end long before the child asks, and T3 keeps a runless request on the
       * thread until Muse settles it.
       */
      const publishRequest = Effect.fnUntraced(function* (native: PendingRequest["native"]) {
        const child = native.type === "approval" && native.value.subagentOrigin !== undefined;
        const turn = child ? undefined : active;
        if (
          !thread ||
          (!child && !turn) ||
          native.value.sessionId !== nativeSessionId ||
          (turn && native.value.turnId && !owns(turn, native.value.turnId))
        )
          return;
        const nativeId =
          native.type === "approval" ? native.value.approvalId : native.value.userInputId;
        if (turn?.settledRequests.has(`${native.type}:${nativeId}`)) return;
        const previous = [...pending.values()].find(
          (entry) =>
            entry.native.type === native.type &&
            entry.request.nativeRequestRef?.nativeId === nativeId,
        );
        const providerTurnId = turn?.providerTurn.id ?? null;
        const threadId = turn?.input.threadId ?? thread.appThreadId ?? input.threadId;
        const requestId =
          previous?.request.id ??
          (yield* idAllocator.allocate
            .runtimeRequest({
              driver: MUSE_PROVIDER,
              ...(providerTurnId ? { providerTurnId } : {}),
              nativeRequestId: nativeId,
            })
            .pipe(
              Effect.mapError((cause) => protocolError("Cannot allocate Muse request", cause)),
            ));
        const time = yield* DateTime.now;
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const subject = native.type === "approval" ? native.value.subject : undefined;
        const kind = !subject
          ? "user_input"
          : subject.kind === "shell"
            ? "command"
            : subject.kind !== "fileAccess"
              ? "permission"
              : subject.access === "read"
                ? "file-read"
                : "file-change";
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: nativeRef(nativeId),
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt: previous?.request.createdAt ?? time,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId,
          runId: turn?.input.runId ?? null,
          parentNodeId: turn?.input.rootNodeId ?? null,
          rootNodeId: turn?.input.rootNodeId ?? nodeId,
          kind: native.type === "approval" ? "approval_request" : "user_input_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: thread.id,
          providerTurnId,
          nativeItemRef: nativeRef(nativeId),
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: runtimeRequest.createdAt,
          completedAt: null,
        };
        const latestTurn = active?.providerTurn ?? lastProviderTurn;
        const base = {
          ...(turn
            ? baseItem(turn, `request:${nativeId}`, time)
            : {
                threadId,
                runId: null,
                providerThreadId: thread.id,
                providerTurnId: null,
                nativeItemRef: nativeRef(nativeId),
                parentItemId: null,
                ordinal: previous?.item.ordinal ?? ((latestTurn?.ordinal ?? 0) + 1) * 100,
                startedAt: runtimeRequest.createdAt,
                updatedAt: time,
              }),
          id: idAllocator.derive.approvalTurnItem({ requestId }),
          nodeId,
          status: "waiting" as const,
          title: null,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem =
          native.type === "approval"
            ? {
                ...base,
                type: "approval_request",
                requestId,
                requestKind: kind === "user_input" ? "command" : kind,
                prompt:
                  native.value.subject.command ??
                  native.value.subject.path ??
                  native.value.subject.host ??
                  native.value.subject.target ??
                  native.value.toolName ??
                  "Muse requests permission",
                options: museApprovalOptions(native.value),
              }
            : {
                ...base,
                type: "user_input_request",
                requestId,
                questions: native.value.questions.map((question) => {
                  const { mode, maxSelections = 0 } = question.selection;
                  return {
                    id: question.id,
                    header: question.header || "Question",
                    question: question.question,
                    options: question.options.map((option) => ({
                      label: option.label,
                      description: option.description || option.label,
                    })),
                    multiSelect: mode === "multiple",
                    ...(mode === "multiple" &&
                    maxSelections > 0 &&
                    maxSelections < question.options.length
                      ? { maxSelections }
                      : {}),
                    allowCustomAnswer: true,
                    required: true,
                  };
                }),
              };
        // Muse does not propagate allowAll to workflow children; T3 answers for them.
        const autoApprove = child && input.runtimePolicy.runtimeMode === "full-access";
        const entry: PendingRequest = {
          native,
          request: runtimeRequest,
          node,
          item,
          shown: !autoApprove || previous?.shown === true,
        };
        pending.set(requestId, entry);
        if (entry.shown) yield* showRequest(entry);
        if (autoApprove)
          yield* decideApproval(entry, "accept").pipe(
            Effect.catch(() =>
              Effect.gen(function* () {
                // Native updates may settle or replace this entry while the RPC is in flight.
                if (!closed && !broken && pending.get(requestId) === entry)
                  yield* showRequest(entry);
              }).pipe(eventPermit.withPermits(1)),
            ),
            Effect.forkIn(scope),
          );
      });
      const handleRequestEvent = Effect.fnUntraced(function* (
        method: string,
        params: Record<string, unknown>,
        turn: ActiveTurn | undefined,
      ) {
        switch (method) {
          case "approval/requested":
          case "approval/updated":
            if (
              method === "approval/updated" &&
              ![...pending.values()].some(
                (entry) =>
                  entry.native.type === "approval" &&
                  entry.native.value.approvalId === params.approvalId,
              )
            )
              return;
            return yield* publishRequest({
              type: "approval",
              value: yield* decode(MuseApproval, params),
            });
          case "userInput/requested":
            return yield* publishRequest({
              type: "question",
              value: yield* decode(MuseUserInput, params),
            });
          case "approval/resolved":
          case "userInput/settled": {
            const id = method === "approval/resolved" ? params.approvalId : params.userInputId;
            if (typeof id === "string")
              turn?.settledRequests.add(
                `${method === "approval/resolved" ? "approval" : "question"}:${id}`,
              );
            const entry = [...pending.values()].find(
              (candidate) => candidate.request.nativeRequestRef?.nativeId === id,
            );
            if (entry) {
              const native =
                method === "approval/resolved" && typeof params.decision === "string"
                  ? museApprovalDecision({ decision: params.decision, scope: "once" })
                  : undefined;
              if (!entry.response && native) entry.response = { decision: native };
              yield* resolvePending(entry, "resolved");
            }
            if (![...pending.values()].some((candidate) => candidate.shown))
              yield* updateSession(active ? "running" : "ready");
          }
        }
      });
      const handleNotification = Effect.fnUntraced(function* (method: string, data: unknown) {
        const params = yield* decode(recordSchema, data);
        // usage/changed is account-wide and carries no session ID.
        if (method === "usage/changed") {
          latestSubscriptionUsage = yield* decode(MuseSubscriptionUsage, params);
          if (options.onUsageLimits) {
            yield* options.onUsageLimits(museUsageToLimits(latestSubscriptionUsage));
          }
          return;
        }
        if (params.sessionId !== nativeSessionId) return;
        if (method === "view/gap")
          return yield* protocolError("Muse delivery gap requires session recovery");
        if (method === "session/contextUsage") {
          const usage = yield* decode(MuseContextUsage, params);
          const currentTurn = active?.providerTurn ?? lastProviderTurn;
          const updatedAt = DateTime.formatIso(yield* DateTime.now);
          const tokenUsage = {
            ...currentTurn?.tokenUsage,
            usedTokens: usage.usedTokens,
            maxTokens: usage.windowTokens ?? currentTurn?.tokenUsage?.maxTokens ?? undefined,
            updatedAt,
          };
          yield* updateThread({ contextUsage: tokenUsage });
          if (currentTurn) {
            const updated = { ...currentTurn, tokenUsage };
            if (active) active.providerTurn = updated;
            else lastProviderTurn = updated;
            yield* emit({
              type: "provider_turn.updated",
              driver: MUSE_PROVIDER,
              providerTurn: updated,
            });
          }
          return;
        }
        const itemEvent = ["item/started", "item/updated", "item/completed"].includes(method)
          ? (yield* decode(MuseItemEvent, params)).item
          : undefined;
        if (itemEvent) {
          const owner = observedChildren.get(itemEvent.itemId);
          if (
            owner &&
            owner !== active &&
            typeof itemEvent.turnId === "string" &&
            owns(owner, itemEvent.turnId)
          ) {
            const previous = owner.items.get(itemEvent.itemId);
            if (!previous || itemEvent.revision > previous.revision) {
              owner.items.set(itemEvent.itemId, itemEvent);
              yield* publishItem(owner, itemEvent);
            }
            return;
          }
        }
        // Child approvals use their own run IDs and can outlive turns; bypass turn routing.
        if (params.subagentOrigin !== undefined && method.startsWith("approval/"))
          return yield* handleRequestEvent(method, params, undefined);
        if (
          method === "turn/started" &&
          typeof params.turnId === "string" &&
          params.turnId !== active?.nativeId &&
          params.turnId !== wake?.nativeId
        ) {
          if (muteWakes)
            yield* request("turn/interrupt", { turnId: params.turnId }).pipe(
              Effect.ignore,
              Effect.forkIn(scope),
            );
          else if (active && !active.compact) active.joined.add(params.turnId);
          else if (!active && !wake) {
            const held = { nativeId: params.turnId, events: [] };
            wake = held;
            yield* syncBackground();
            const notification = backgroundWorkNotification(finishedBackground.splice(0));
            if (thread?.appThreadId && options.continuationRequests)
              yield* options.continuationRequests.offer({
                threadId: thread.appThreadId,
                providerThreadId: thread.id,
                driver: MUSE_PROVIDER,
                detail: null,
                ...(notification ? { notification } : {}),
                dispatchIfCurrent: (dispatch) =>
                  wake === held ? Effect.asSome(dispatch) : Effect.succeedNone,
                clearIfCurrent: () =>
                  eventPermit.withPermits(1)(
                    Effect.gen(function* () {
                      if (wake !== held) return;
                      wake = undefined;
                      owedWakes.clear();
                      yield* syncBackground();
                    }),
                  ),
              });
          }
        }
        // Muse compacts the latest run, which can be the held wake; its compaction item ends this turn.
        if (
          wake &&
          active?.nativeId !== wake.nativeId &&
          !(active?.compact && itemEvent?.kind === "compaction")
        ) {
          const turnId = typeof params.turnId === "string" ? params.turnId : itemEvent?.turnId;
          if (turnId === wake.nativeId) {
            wake.events.push([method, data]);
            return;
          }
        }
        const turn = active;
        if (!turn) return;
        if (typeof params.turnId === "string" && !owns(turn, params.turnId) && !turn.compact)
          return;
        switch (method) {
          case "item/started":
          case "item/updated":
          case "item/completed": {
            let item = itemEvent!;
            if (
              item.turnId &&
              !owns(turn, item.turnId) &&
              !(turn.compact && item.kind === "compaction")
            )
              return;
            const previous = turn.items.get(item.itemId);
            if (previous && previous.revision >= item.revision) return;
            if (
              previous?.kind === item.kind &&
              (item.tool === undefined || item.tool === previous.tool) &&
              isMuseCommand(previous)
            ) {
              item = {
                ...item,
                tool: item.tool ?? previous.tool,
                args: item.args ?? previous.args,
              };
            }
            if (method === "item/started" && MODEL_OUTPUT_KINDS.has(item.kind)) {
              yield* settleRetries(turn, "completed");
              if (turn.foregroundCompleted) {
                turn.foregroundCompleted = false;
                if (owedWakes.size > 0) {
                  consumeOwedWakes();
                  yield* syncBackground();
                }
              }
            }
            turn.items.set(item.itemId, item);
            turn.dirty.delete(item.itemId);
            yield* publishItem(turn, item);
            if (turn.compact && item.kind === "compaction" && item.status !== "inProgress") {
              yield* finish(
                turn,
                item.status === "completed" && (!item.outcome || item.outcome === "compacted")
                  ? "completed"
                  : item.status === "cancelled"
                    ? "cancelled"
                    : "failed",
                item.failureReason ?? item.reason,
              );
            }
            break;
          }
          case "item/delta": {
            const delta = yield* decode(MuseDelta, params);
            const previous = turn.items.get(delta.itemId);
            if (!previous || previous.status !== "inProgress") return;
            const field = delta.field ?? "text";
            let item = previous;
            if (field === "text") item = { ...previous, text: (previous.text ?? "") + delta.delta };
            else if (field === "output" || field === "visibleOutput")
              item = { ...previous, visibleOutput: (previous.visibleOutput ?? "") + delta.delta };
            else if (field.startsWith("summary.")) {
              const index = Number(field.slice(8));
              if (Number.isSafeInteger(index) && index >= 0 && index < 100) {
                const summary = [...(previous.summary ?? [])];
                summary[index] = (summary[index] ?? "") + delta.delta;
                item = { ...previous, summary };
              }
            }
            if (item === previous) return;
            turn.items.set(item.itemId, item);
            if (item.visibleOutput !== previous.visibleOutput && isMuseCommand(item)) {
              // A stored update repeats the whole output; viewers of the row get only the chunk.
              const streamed = turn.streamedCommands.has(item.itemId);
              turn.streamedCommands.add(item.itemId);
              yield* emit({
                type: "command_output.delta",
                driver: MUSE_PROVIDER,
                threadId: turn.input.threadId,
                itemId: baseItem(turn, item.itemId, yield* DateTime.now).id,
                ...(streamed
                  ? { chunk: delta.delta, snapshot: () => liveCommandTail(item.visibleOutput) }
                  : { chunk: liveCommandTail(item.visibleOutput), replace: true }),
              });
              return;
            }
            turn.dirty.add(item.itemId);
            if (!turn.flushScheduled) {
              turn.flushScheduled = true;
              yield* Effect.sleep(50).pipe(
                Effect.andThen(Queue.offer(inbox, { type: "flush", turn })),
                Effect.forkIn(scope),
              );
            }
            break;
          }
          case "turn/foregroundCompleted": {
            turn.foregroundCompleted = true;
            break;
          }
          case "turn/completed": {
            if (turn.compact) return;
            const result = yield* decode(MuseTurnCompleted, params);
            // A joined Muse turn ending does not end this run; its own turn does.
            if (result.turnId !== turn.nativeId) break;
            if (result.usage) {
              const usage = result.usage;
              turn.providerTurn = {
                ...turn.providerTurn,
                turnTokenUsage: {
                  usageScope: "main_agent",
                  usageStatus: "complete",
                  hasSubagents: [...turn.items.values()].some((item) => item.kind === "subagent"),
                  inputTokens: turn.providerTurn.turnTokenUsage?.inputTokens ?? usage.inputTokens,
                  outputTokens: usage.outputTokens,
                  cachedInputTokens: usage.cacheReadTokens ?? usage.cachedTokens,
                  reasoningTokens: usage.reasoningTokens,
                  ...(usage.cacheWriteTokens === undefined
                    ? {}
                    : { cacheCreationTokens: usage.cacheWriteTokens }),
                },
              };
            }
            const status =
              result.terminal === "completed"
                ? "completed"
                : result.terminal === "cancelled"
                  ? turn.interruptRequested
                    ? "interrupted"
                    : "cancelled"
                  : "failed";
            // Reconcile live backgrounded commands and monitors BEFORE turn.terminal is emitted
            // so delegated-task finalization sees accurate pendingBackgroundTasks.
            if (status !== "interrupted" && (turn.sawBackgroundCandidate || liveTasks.size > 0))
              yield* refreshBackgroundTasks(true);
            yield* finish(
              turn,
              status,
              result.error?.message ?? result.reason,
              "reusable",
              result.error?.quota,
            );
            break;
          }
          case "approval/requested":
          case "approval/updated":
          case "approval/resolved":
          case "userInput/requested":
          case "userInput/settled":
            yield* handleRequestEvent(method, params, turn);
            break;
          case "session/tokenUsage": {
            const usage = yield* decode(MuseTokenUsageEvent, params);
            yield* settleRetries(turn, "completed");
            const previous = turn.providerTurn.turnTokenUsage;
            const contextUsage = thread?.contextUsage;
            turn.providerTurn = {
              ...turn.providerTurn,
              ...(contextUsage
                ? {
                    tokenUsage: {
                      ...turn.providerTurn.tokenUsage,
                      usedTokens: contextUsage.usedTokens,
                      inputTokens: usage.usage.inputTokens,
                      outputTokens: usage.usage.outputTokens,
                      cachedInputTokens: usage.usage.cacheReadTokens ?? usage.usage.cachedTokens,
                      reasoningOutputTokens: usage.usage.reasoningTokens,
                      updatedAt: DateTime.formatIso(yield* DateTime.now),
                    },
                  }
                : {}),
              turnTokenUsage: {
                usageScope: "main_agent",
                usageStatus: "partial",
                hasSubagents: [...turn.items.values()].some((item) => item.kind === "subagent"),
                inputTokens: (previous?.inputTokens ?? 0) + usage.promptTokens,
                outputTokens: (previous?.outputTokens ?? 0) + usage.usage.outputTokens,
                cachedInputTokens:
                  (previous?.cachedInputTokens ?? 0) +
                  (usage.usage.cacheReadTokens ?? usage.usage.cachedTokens),
                ...(usage.usage.cacheWriteTokens === undefined &&
                previous?.cacheCreationTokens === undefined
                  ? {}
                  : {
                      cacheCreationTokens:
                        (previous?.cacheCreationTokens ?? 0) + (usage.usage.cacheWriteTokens ?? 0),
                    }),
                reasoningTokens: (previous?.reasoningTokens ?? 0) + usage.usage.reasoningTokens,
              },
            };
            yield* emit({
              type: "provider_turn.updated",
              driver: MUSE_PROVIDER,
              providerTurn: turn.providerTurn,
            });
            break;
          }
          case "session/todoListChanged": {
            const todo = yield* decode(MuseTodoList, params);
            const steps: ReadonlyArray<OrchestrationV2PlanStep> = todo.items
              .filter((item) => item.text.trim() && item.status !== "cancelled")
              .map((item, index) => ({
                id: `${turn.nativeId}:todo:${index}`,
                text: item.text.trim(),
                status:
                  item.status === "completed"
                    ? "completed"
                    : item.status === "inProgress"
                      ? "running"
                      : "pending",
              }));
            const time = yield* DateTime.now;
            const base = baseItem(turn, "todo", time);
            const planId =
              turn.todoPlanId ??
              (yield* idAllocator.allocate
                .plan({
                  threadId: turn.input.threadId,
                  runId: turn.input.runId,
                  driver: MUSE_PROVIDER,
                })
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("Cannot allocate Muse todo list", cause),
                  ),
                ));
            turn.todoPlanId = planId;
            yield* emit({
              type: "plan.updated",
              driver: MUSE_PROVIDER,
              plan: {
                id: planId,
                threadId: turn.input.threadId,
                runId: turn.input.runId,
                nodeId: base.nodeId,
                kind: "todo_list",
                status: steps.every((step) => step.status === "completed") ? "completed" : "active",
                steps,
              },
            });
            yield* emit({
              type: "node.updated",
              driver: MUSE_PROVIDER,
              node: {
                id: base.nodeId,
                threadId: base.threadId,
                runId: base.runId,
                parentNodeId: turn.input.rootNodeId,
                rootNodeId: turn.input.rootNodeId,
                kind: "todo_list",
                status: "completed",
                countsForRun: false,
                providerThreadId: base.providerThreadId,
                providerTurnId: base.providerTurnId,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: base.startedAt,
                completedAt: time,
              },
            });
            yield* emit({
              type: "turn_item.updated",
              driver: MUSE_PROVIDER,
              turnItem: {
                ...base,
                nativeItemRef: null,
                type: "todo_list",
                status: "completed",
                title: null,
                completedAt: time,
                planId,
                steps,
              },
            });
            break;
          }
          case "turn/retryScheduled":
          case "turn/modelRetryScheduled": {
            const retry = yield* decode(MuseRetryScheduled, params);
            const cause =
              retry.httpStatus === undefined ? retry.errorKind : `HTTP ${retry.httpStatus}`;
            // A chain's first retry opens a row; its later attempts update that row.
            const index =
              retry.attempt > 1 ? turn.retries.findLastIndex((row) => row.method === method) : -1;
            const row: MuseRetryRow = {
              method,
              nativeId: turn.retries[index]?.nativeId ?? `retry:${retry.sourceRange.first.id}`,
              // Muse counts the first request as attempt 1; T3 counts retries.
              retry: {
                attempt: retry.attempt,
                maxAttempts: Math.max(1, retry.maxAttempts - 1),
                retryDelayMs: Math.trunc(retry.retryDelayMs),
              },
              cause:
                retry.reason ??
                (cause ? `Model request failed (${cause})` : "Model request failed"),
              code: retry.errorKind,
              running: true,
            };
            if (index === -1) turn.retries.push(row);
            else turn.retries[index] = row;
            yield* emitRetry(turn, row, "running");
            break;
          }
        }
      });
      yield* Stream.fromQueue(inbox).pipe(
        Stream.runForEach((entry) =>
          Effect.gen(function* () {
            if (entry.type === "flush") {
              const turn = entry.turn;
              turn.flushScheduled = false;
              if (active !== turn) return;
              for (const id of turn.dirty) {
                const item = turn.items.get(id);
                if (item) yield* publishItem(turn, item);
              }
              turn.dirty.clear();
            } else if (entry.type === "refreshBackgroundTasks") {
              // Fork the read off the inbox; only its generation-checked result re-enters here.
              yield* forkTaskListRefresh;
            } else if (entry.type === "applyBackgroundTasks") {
              if (entry.epoch === hostEpoch) yield* applyTaskList(entry.generation, entry.listed);
            } else if (entry.epoch === hostEpoch) {
              if (entry.type === "failure") yield* failHost(entry.cause);
              else {
                if (options.nativeEventLogger && entry.method !== "item/delta")
                  yield* options.nativeEventLogger.write(
                    { provider: "muse", method: entry.method, params: entry.params },
                    input.threadId,
                  );
                yield* handleNotification(entry.method, entry.params).pipe(
                  Effect.catch((cause) =>
                    INFORMATIONAL_NOTIFICATIONS.has(entry.method)
                      ? Effect.logWarning(`Skipped an unreadable Muse ${entry.method}`, cause)
                      : failHost(cause),
                  ),
                );
              }
            }
          }).pipe(eventPermit.withPermits(1)),
        ),
        Effect.forkIn(scope),
      );
      const launchHost = Effect.fnUntraced(function* () {
        const epoch = ++hostEpoch;
        const mcpSession = yield* mcpSessions.read(input.threadId);
        const environment = McpProviderSession.withAgentDeviceEnvironment(
          {
            ...options.environment,
            ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),
            // PortScanner.AGENT_THREAD_ENV, as a literal because this package cannot reach apps/server.
            T3CODE_THREAD_ID: input.threadId,
            [LISTENER_OWNER_ENV]: listenerOwner(input.providerSessionId),
          },
          mcpSession,
        );
        const launch = yield* agentScope.wrap({
          command: options.settings.binaryPath || "muse",
          args: [],
          name: "muse",
          threadId: input.threadId,
          env: environment,
        });
        // Finalizers run in reverse order: reap detached work after closing the host.
        const scopeUnit = launch.unit;
        const stopper = createScopeStopper(agentScope, scopeUnit);
        yield* Scope.addFinalizer(scope, stopper.stop());
        const runSync = Effect.runSyncWith(yield* Effect.context<never>());
        const processExited = yield* Deferred.make<ProcessExit>();
        let stopAfterExit = stopper.stop();
        // Observe raw exit before acquisition: inherited stdout can also block startup cleanup.
        yield* Deferred.await(processExited).pipe(
          Effect.andThen(Effect.suspend(() => stopAfterExit)),
          Effect.forkIn(scope),
        );
        const created = yield* Effect.acquireRelease(
          createMuseSdkHostEffect(
            {
              binaryPath: launch.command,
              launchArgs: launch.args,
              cwd,
              environment,
              runtimeMode: input.runtimePolicy.runtimeMode,
              onProcessExit: (exit) => {
                stopAfterExit = stopper.stop(exit.signal === "SIGKILL");
                Deferred.doneUnsafe(processExited, Effect.succeed(exit));
              },
              onProcessSpawn: (pid) =>
                runSync(
                  scopeUnit === undefined
                    ? trackAgentProcess(agentScope, scope, pid, "muse", input.threadId)
                    : agentScope.hold(scopeUnit, pid),
                ),
            },
            options.createHost,
          ).pipe(
            Effect.mapError(
              (error) =>
                new ProviderAdapter.ProviderAdapterOpenSessionError({
                  driver: MUSE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  cause: error.cause,
                }),
            ),
          ),
          (created) =>
            Effect.gen(function* () {
              if (host === created) {
                closed = true;
                hostEpoch++;
              }
              stopper.beginTeardown();
              const close = Effect.tryPromise({
                try: () => created.close(),
                catch: (cause) => new MuseSdkError({ operation: "close", cause }),
              });
              // SDK shutdown sends SIGKILL after 10s + 2s, but inherited pipes can
              // keep its close promise pending. Let the scope reap those holders.
              yield* (
                scopeUnit === undefined
                  ? close
                  : close.pipe(Effect.interruptible, Effect.timeoutOption("13 seconds"))
              ).pipe(Effect.ignore);
            }),
          { interruptible: true },
        ).pipe(Effect.provideService(Scope.Scope, scope));
        host = created;
        created.connection.onNotification((notification) => {
          Queue.offerUnsafe(inbox, {
            type: "notification",
            method: notification.method,
            params: notification.params,
            epoch,
          });
        });
        created.connection.onProtocolError((cause) => {
          Queue.offerUnsafe(inbox, { type: "failure", cause, epoch });
        });
        created.connection.onServerRequest(async (request) => {
          if (request.method === "approval/request" || request.method === "userInput/request")
            return {};
          throw new Error(`Unsupported Muse server request: ${request.method}`);
        });
        void created.connection.closed.then(() => {
          if (!closed && epoch === hostEpoch)
            Queue.offerUnsafe(inbox, {
              type: "failure",
              cause: new Error("Muse connection closed unexpectedly"),
              epoch,
            });
        });
        const reportExit = (exit: ProcessExit) => {
          if (!closed && epoch === hostEpoch) {
            const reason = created
              .stderrTail?.()
              .findLast((line) => line.trim())
              ?.trim();
            Queue.offerUnsafe(inbox, {
              type: "failure",
              cause: new Error(
                `Muse exited unexpectedly (${exit.code ?? exit.signal})${reason ? `: ${reason}` : ""}`,
              ),
              epoch,
            });
          }
        };
        void created.exited.then(reportExit);
        yield* Deferred.await(processExited).pipe(
          Effect.tap((exit) => Effect.sync(() => reportExit(exit))),
          Effect.forkIn(scope),
        );
      });
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          hostEpoch++;
          if (active) yield* finish(active, "cancelled", "Muse session closed", "broken");
          yield* settleObservedChildren("cancelled");
          yield* Queue.shutdown(inbox);
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );
      yield* launchHost();

      const register = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
      ) {
        if (closed || (broken && !relaunchable))
          return yield* protocolError("Muse host is unavailable; reopen the session");
        if (broken) {
          yield* Effect.logWarning("Relaunching the Muse host after a failure");
          yield* launchHost();
          broken = false;
          relaunchable = false;
          thread = undefined;
          nativeSessionId = undefined;
          yield* updateSession("ready", null);
        }
        if (active)
          return yield* protocolError("Cannot change Muse sessions during an active turn");
        const existing = args.existingProviderThread;
        if (
          existing &&
          (existing.driver !== MUSE_PROVIDER || existing.providerInstanceId !== options.instanceId)
        )
          return yield* protocolError("Muse thread belongs to another provider instance");
        const requestedId = existing
          ? (existing.nativeThreadRef?.nativeId ?? undefined)
          : input.initialNativeThreadId;
        if (
          thread &&
          (!requestedId || requestedId === nativeSessionId) &&
          thread.appThreadId === args.threadId
        )
          return thread;
        if (thread) return yield* protocolError("Open a new host to attach another Muse session");
        let missingNativeSession = false;
        return yield* Effect.gen(function* () {
          nativeSessionId = requestedId ?? host.connection.mintCommandId();
          const mcpSession = yield* mcpSessions.read(args.threadId);
          if (mcpSession && !host.initializeResult.grantedCapabilities.includes("sessionMcp"))
            return yield* protocolError(
              "Update Muse Code to a version that supports session MCP servers",
            );
          const config = mcpSession
            ? {
                mcpServers: {
                  // Muse's required default fails runs if T3 tools are unreachable; make them optional.
                  "t3-code": {
                    transport: "streamableHttp",
                    mode: "optional",
                    url: mcpSession.endpoint,
                    headers: { Authorization: mcpSession.authorizationHeader },
                  },
                },
              }
            : undefined;
          const startModel = yield* resolveModel(args.modelSelection);
          const permissionProfile = musePermissionProfile(args.runtimePolicy.runtimeMode);
          if (requestedId) yield* reportStartupPhase("resume");
          const result = yield* request(
            requestedId ? "session/resume" : "session/start",
            requestedId
              ? { excludeItems: true, ...(config ? { config } : {}), permissionProfile }
              : {
                  workspaceRoot: cwd,
                  ...(config ? { config } : {}),
                  ...(startModel ? { modelId: startModel } : {}),
                  providerId: "meta",
                  approvalMode: museApprovalMode(args.runtimePolicy.runtimeMode),
                  permissionProfile,
                },
          ).pipe(
            Effect.catch((error) => {
              missingNativeSession =
                requestedId !== undefined &&
                error.payload instanceof MspError &&
                (error.payload.kind === "sessionNotFound" || error.payload.kind === "notFound");
              return Effect.fail(error);
            }),
            Effect.flatMap((value) => decode(MuseSessionResult, value)),
            Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))),
          );
          if (result.session.sessionId !== nativeSessionId)
            return yield* protocolError("Muse returned a different session identity");
          if (result.history?.noneReason === "projectionUnavailable")
            return yield* protocolError(
              "Muse cannot stream this session because its live view is unavailable",
            );
          if (requestedId)
            yield* request("session/setApprovalMode", {
              mode: museApprovalMode(args.runtimePolicy.runtimeMode),
            });
          const createdAt = yield* DateTime.now;
          thread = existing
            ? {
                ...existing,
                providerSessionId: input.providerSessionId,
                nativeThreadRef: nativeRef(result.session.sessionId),
                status: "idle",
                updatedAt: createdAt,
              }
            : {
                id: idAllocator.derive.providerThread({
                  driver: MUSE_PROVIDER,
                  providerInstanceId: options.instanceId,
                  nativeThreadId: nativeSessionId,
                }),
                driver: MUSE_PROVIDER,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: nativeRef(nativeSessionId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              };
          hasT3Mcp = mcpSession !== undefined;
          hasBrowserTools = mcpSession?.capabilities?.has("preview") === true;
          session = {
            ...session,
            model: result.session.modelId ?? args.modelSelection.model,
          };
          yield* emit({
            type: "provider_thread.updated",
            driver: MUSE_PROVIDER,
            providerThread: thread,
          });
          // Resuming an existing session may attach to a monitor or background command already running.
          if (requestedId) yield* refreshBackgroundTasks();
          return thread;
        }).pipe(
          Effect.onError((cause) =>
            missingNativeSession ? Effect.void : eventPermit.withPermits(1)(failHost(cause)),
          ),
        );
      });
      const prompt = Effect.fnUntraced(function* (
        message: ProviderAdapter.ProviderAdapterTurnMessage,
      ) {
        const parts: SendUserTurnOptions<unknown>["input"] = [];
        const text = yield* providerMessageTextWithAttachmentPaths({
          text: message.text,
          attachments: message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
          resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
        });
        if (text) parts.push({ type: "text", text });
        for (const attachment of message.attachments)
          if (isProviderNativeImageAttachment(attachment)) {
            const path = providerHost.resolveAttachmentPath(attachment);
            if (!path) return yield* protocolError("Muse image attachment is missing");
            const bytes = yield* fileSystem
              .readFile(path)
              .pipe(Effect.mapError((cause) => protocolError("Cannot read Muse image", cause)));
            parts.push({
              type: "image",
              base64Data: Buffer.from(bytes).toString("base64"),
              mediaType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
            });
          }
        if (!parts.length) return yield* protocolError("Muse needs text or an image");
        return parts;
      });
      const validateThread = (candidate: OrchestrationV2ProviderThread) =>
        thread !== undefined &&
        candidate.driver === MUSE_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId &&
        candidate.nativeThreadRef?.nativeId === nativeSessionId;
      const selectionEffort = Effect.fnUntraced(function* (selection: ModelSelection) {
        if (selection.instanceId !== options.instanceId)
          return yield* protocolError("Model selection belongs to another Muse instance");
        const catalog = options.modelCatalog ? yield* options.modelCatalog : [];
        const model = yield* resolveModel(selection);
        const selected = getModelSelectionStringOptionValue(selection, "reasoningEffort");
        return resolveMuseReasoningEffort(
          catalog.find((entry) => entry.slug === model)?.capabilities ?? museModelCapabilities(),
          selected,
        );
      });
      const start = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        compact = false,
      ) {
        if (!validateThread(turnInput.providerThread) || broken || closed)
          return yield* protocolError("Muse thread is not attached to this host");
        if (active)
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: MUSE_PROVIDER,
            detail: "Muse already has an active turn; queue through the orchestrator",
            reason: "previous_turn_active",
          });
        if (turnInput.runtimePolicy.interactionMode === "plan")
          return yield* protocolError("Muse does not support dedicated Plan mode");
        if (turnInput.runtimePolicy.runtimeMode !== input.runtimePolicy.runtimeMode)
          return yield* protocolError("Runtime policy changes require a fresh Muse host");
        const continuation =
          turnInput.message.createdBy === "agent" &&
          turnInput.message.creationSource === "provider";
        const adopted = continuation ? wake : undefined;
        const effort = continuation ? undefined : yield* selectionEffort(turnInput.modelSelection);
        const parts = compact || continuation ? [] : yield* prompt(turnInput.message);
        const targetModel = continuation
          ? undefined
          : yield* resolveModel(turnInput.modelSelection);
        if (targetModel && session.model !== targetModel) {
          yield* request("session/setModel", {
            model: { modelId: targetModel, providerId: "meta" },
          });
          session = { ...session, model: targetModel };
        }
        const nativeId = adopted?.nativeId ?? host.connection.mintCommandId();
        const startedAt = yield* DateTime.now;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: MUSE_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeSessionId}:${nativeId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: compact
            ? { ...nativeRef(nativeId), strength: "weak" }
            : nativeRef(nativeId),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
          ...(session.model && session.model !== MUSE_DEFAULT_MODEL
            ? { model: session.model }
            : {}),
        };
        const turn: ActiveTurn = {
          input: turnInput,
          providerTurn,
          nativeId,
          joined: new Set(),
          items: new Map(),
          ordinals: new Map(),
          started: new Map(),
          dirty: new Set(),
          streamedCommands: new Set(),
          settledRequests: new Set(),
          retries: [],
          done: yield* Deferred.make<void>(),
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          flushScheduled: false,
          interruptRequested: false,
          foregroundCompleted: false,
          sawBackgroundCandidate: false,
          compact,
        };
        let restoreRejectedAdmission = false;
        let owedWakeSnapshot: Map<string, OwedWakeTask> | undefined;
        let consumedWakeSnapshot: Set<string> | undefined;
        let heldWakeSnapshot:
          | { readonly nativeId: string; readonly events: Array<[string, unknown]> }
          | undefined;
        let heldWakeEventsSnapshot: Array<[string, unknown]> | undefined;
        yield* Effect.gen(function* () {
          thread = turnInput.providerThread;
          active = turn;
          stopSettledItems.clear();
          // A rejected user turn must not drop wakes it never admitted.
          restoreRejectedAdmission = !continuation && !compact;
          if (restoreRejectedAdmission) {
            owedWakeSnapshot = new Map(owedWakes);
            consumedWakeSnapshot = new Set(consumedWakeTaskIds);
            heldWakeSnapshot = wake;
            heldWakeEventsSnapshot = wake ? [...wake.events] : undefined;
          }
          if (!continuation) {
            muteWakes = false;
            consumedWakeTaskIds.clear();
          }
          yield* emit({
            type: "provider_turn.updated",
            driver: MUSE_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* updateThread({
            status: "active",
            firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
          });
          yield* updateSession("running");
          // Compaction cannot join a running wake, so the wake stays held for its continuation.
          const held = compact ? undefined : wake;
          if (held) wake = undefined;
          if (!compact && (owedWakes.size > 0 || held !== undefined)) {
            consumeOwedWakes();
            yield* syncBackground();
          }
          if (continuation && !held) return yield* finish(turn, "completed");
          if (held && !continuation) turn.joined.add(held.nativeId);
          const replay = [...(held?.events ?? [])];
          if (held && restoreRejectedAdmission) held.events.length = 0;
          for (const [method, data] of replay)
            yield* handleNotification(method, data).pipe(Effect.catch(failHost));
        }).pipe(eventPermit.withPermits(1));
        if (continuation) return;
        yield* Effect.gen(function* () {
          if (compact) {
            // The turn's terminal reports a declined compaction; only a broken host fails the command.
            const declined = yield* request("session/compact", {}, true, nativeId).pipe(
              Effect.flatMap((value) => decode(MuseCompactResult, value)),
              Effect.map((result) =>
                result.status === "accepted"
                  ? undefined
                  : result.status === "noop"
                    ? (result.reason ?? "Muse has no context to compact.")
                    : `Muse returned an unsupported compaction status: ${result.status}`,
              ),
              Effect.catch((error) => (broken ? Effect.fail(error) : Effect.succeed(error.detail))),
            );
            if (declined !== undefined)
              yield* eventPermit.withPermits(1)(finish(turn, "failed", declined));
          } else {
            const extraWorkspaceRoots = yield* Effect.forEach(
              turnInput.runtimePolicy.workspace?.extraRoots ?? [],
              (root) => museCanonicalPath(root).pipe(Effect.flatMap(museWorkspaceRoot)),
            );
            yield* turnInput.onPromptOffer ?? Effect.void;
            const result = yield* request(
              "turn/start",
              {
                input: [
                  {
                    type: "text",
                    text:
                      buildRuntimeInstructions({
                        agentFeedback: hasT3Mcp ? (turnInput.agentFeedback ?? "off") : "off",
                        harness: "Muse Code",
                        model: session.model ?? undefined,
                        reasoningEffort: effort,
                        runtimePolicy: turnInput.runtimePolicy,
                      }) +
                      (hasBrowserTools ? `\n${T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()}\n` : ""),
                  },
                  ...parts,
                ],
                displayText: turnInput.message.text || "Image attachment",
                // Resumed sessions retain old roots; pin edits to the current checkouts.
                // Extra roots list a junction and its target; both resolve to one root.
                workspaceRoots: [...new Set([workspaceRoot, ...extraWorkspaceRoots])],
                ifBusy: "queue",
                ...(effort ? { reasoningEffort: effort } : {}),
              },
              true,
              nativeId,
            ).pipe(Effect.flatMap((value) => decode(MuseTurnStartResult, value)));
            if (result.turnId !== nativeId) {
              yield* eventPermit.withPermits(1)(
                failHost(new Error("Muse admitted an unowned turn")),
              );
              return yield* protocolError("Muse admitted the turn under an unexpected identity");
            }
          }
        }).pipe(
          Effect.onError((cause) => {
            const error = Cause.squash(cause);
            const detail = isProtocolError(error)
              ? error.detail
              : error instanceof Error
                ? error.message
                : "Muse could not start the turn.";
            return eventPermit.withPermits(1)(
              Effect.gen(function* () {
                if (
                  restoreRejectedAdmission &&
                  !broken &&
                  owedWakeSnapshot &&
                  consumedWakeSnapshot
                ) {
                  owedWakes.clear();
                  for (const [taskId, owed] of owedWakeSnapshot) owedWakes.set(taskId, owed);
                  consumedWakeTaskIds.clear();
                  for (const taskId of consumedWakeSnapshot) consumedWakeTaskIds.add(taskId);
                  wake = heldWakeSnapshot;
                  if (wake && heldWakeEventsSnapshot) {
                    wake.events.length = 0;
                    for (const event of heldWakeEventsSnapshot) wake.events.push(event);
                  }
                  yield* syncBackground();
                }
                yield* finish(turn, "failed", detail);
              }),
            );
          }),
        );
      });
      const snapshot = Effect.fnUntraced(function* (
        current: OrchestrationV2ProviderThread,
      ): Effect.fn.Return<
        ProviderAdapter.ProviderAdapterThreadSnapshot,
        ProviderAdapter.ProviderAdapterError
      > {
        const result = yield* request("session/read", { excludeItems: false }, false).pipe(
          Effect.flatMap((value) => decode(MuseSessionResult, value)),
        );
        if (result.session.sessionId !== nativeSessionId)
          return yield* protocolError("Muse snapshot belongs to a different session");
        const items = result.history?.items ?? result.history?.snapshot?.state.items ?? [];
        const now = yield* DateTime.now;
        return {
          providerThread: current,
          messages: items.flatMap((item): OrchestrationV2ConversationMessage[] =>
            item.kind === "agentMessage" || item.kind === "userMessage"
              ? [
                  {
                    id: idAllocator.derive.messageFromProviderItem({
                      driver: MUSE_PROVIDER,
                      nativeItemId: `${options.instanceId}:${current.id}:${item.turnId ?? "history"}:${item.itemId}`,
                    }),
                    threadId: current.appThreadId ?? input.threadId,
                    runId: null,
                    nodeId: null,
                    role: item.kind === "agentMessage" ? "assistant" : "user",
                    text: item.text ?? "",
                    attachments: [],
                    streaming: item.status === "inProgress",
                    createdBy: item.kind === "agentMessage" ? "agent" : "user",
                    creationSource: "provider",
                    createdAt: now,
                    updatedAt: now,
                  },
                ]
              : [],
          ),
          runtimeRequests: [...pending.values()]
            .filter((entry) => entry.shown)
            .map((entry) => entry.request),
          providerPayload: items,
        };
      });
      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver: MUSE_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        backgroundTasksEndWithProcess: true,
        // Running background work, owed wakes, a held Muse turn, or a failed background stop
        // keeps the host: idle release must wait until that stop succeeds or the session ends.
        hasPendingBackgroundWork: Effect.sync(
          () =>
            observedChildren.size > 0 ||
            liveTasks.size > 0 ||
            owedWakes.size > 0 ||
            wake !== undefined ||
            backgroundStopOwed,
        ),
        ensureThread: (args) =>
          register(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: MUSE_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          register({
            threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
            modelSelection: args.modelSelection ?? input.modelSelection,
            runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
            existingProviderThread: args.providerThread,
          }).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: MUSE_PROVIDER,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (args) =>
          start(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: MUSE_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        compactThread: (args) => start(args, true).pipe(commands.withPermits(1)),
        steerTurn: Effect.fn("MuseAdapter.steerTurn")(
          function* (args) {
            const turn = active;
            if (
              !turn ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateThread(args.providerThread) ||
              turn.compact
            )
              return yield* protocolError("This Muse turn cannot be steered");
            const parts = yield* prompt(args.message);
            const result = yield* request("turn/steer", {
              expectedTurnId: turn.nativeId,
              input: parts,
            }).pipe(Effect.flatMap((value) => decode(MuseTurnStartResult, value)));
            if (result.turnId !== turn.nativeId)
              return yield* protocolError("Muse steering targeted a different turn");
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterSteerRunError({
                    driver: MUSE_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("MuseAdapter.interruptTurn")(
          function* (args) {
            const turn = active;
            // Recovering an ended turn stops Muse background commands/monitors when present,
            // and is a no-op when the thread is already idle.
            if (
              !turn &&
              args.requestRuntimeRestart === true &&
              validateThread(args.providerThread)
            ) {
              const hasBackgroundTools =
                backgroundStopOwed || liveTasks.size > 0 || hasObservedBackgroundTools();
              if (!hasBackgroundTools && owedWakes.size === 0) {
                if (observedChildren.size === 0 && wake === undefined) return;
              } else {
                // Mute Muse's stop-report wakes before stopping; restore on failure so retry works.
                muteWakes = true;
                const stopTargets = new Set([
                  ...liveTasks.keys(),
                  ...observedChildren.keys(),
                  ...owedWakes.keys(),
                ]);
                yield* Effect.gen(function* () {
                  if (hasBackgroundTools) {
                    yield* request("task/stopAll", {}).pipe(
                      Effect.tapError(() =>
                        Effect.sync(() => {
                          backgroundStopOwed = true;
                        }),
                      ),
                    );
                    backgroundStopOwed = false;
                  }
                  if (wake) yield* request("turn/interrupt", { turnId: wake.nativeId });
                }).pipe(
                  Effect.tapError(() =>
                    Effect.sync(() => {
                      muteWakes = false;
                    }),
                  ),
                );
                if (hasBackgroundTools && !(yield* confirmBackgroundStopped(stopTargets))) {
                  backgroundStopOwed = true;
                  muteWakes = false;
                  return yield* protocolError("Muse did not confirm stopped background work");
                }
                yield* eventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    wake = undefined;
                    yield* settleObservedChildren("interrupted");
                  }),
                );
                return;
              }
            }
            if (
              !turn ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateThread(args.providerThread)
            )
              return yield* protocolError("This Muse turn is no longer active");
            turn.interruptRequested = true;
            if (turn.compact) {
              yield* eventPermit.withPermits(1)(
                Effect.gen(function* () {
                  if (active !== turn) return;
                  hostEpoch++;
                  yield* Effect.tryPromise({
                    try: () => host.close(),
                    catch: (cause) => protocolError("Cannot stop Muse compaction", cause),
                  }).pipe(Effect.onError(failHost));
                  broken = true;
                  wake = undefined;
                  yield* finish(turn, "interrupted", undefined, "broken");
                  yield* settleObservedChildren("interrupted");
                  yield* updateSession("stopped");
                  yield* Queue.end(events);
                }),
              );
              return;
            }
            // Muse runs a joined turn first, so Stop must end it too.
            for (const joined of turn.joined)
              yield* request("turn/interrupt", { turnId: joined }).pipe(Effect.ignore);
            // A foreground turn that already settled must not skip the background sweep.
            const foregroundInterrupt = yield* request("turn/interrupt", {
              turnId: turn.nativeId,
            }).pipe(Effect.result);
            const interruptFailure =
              foregroundInterrupt._tag === "Failure" &&
              active === turn &&
              !seenTerminals.has(turn.nativeId)
                ? foregroundInterrupt.failure
                : undefined;
            const shouldStopBackground =
              args.requestRuntimeRestart === true &&
              (backgroundStopOwed ||
                liveTasks.size > 0 ||
                hasObservedBackgroundTools() ||
                turn.sawBackgroundCandidate);
            let stopFailure: ProviderAdapter.ProviderAdapterProtocolError | undefined;
            let stoppedBackground = false;
            let stopTargets = new Set<string>();
            let heldWake:
              | { readonly nativeId: string; readonly events: Array<[string, unknown]> }
              | undefined;
            if (shouldStopBackground) {
              muteWakes = true;
              stopTargets = new Set([
                ...liveTasks.keys(),
                ...observedChildren.keys(),
                ...owedWakes.keys(),
              ]);
              stoppedBackground = yield* request("task/stopAll", {}).pipe(
                Effect.as(true),
                Effect.catch((cause) =>
                  Effect.sync(() => {
                    // Leave listings in place so a later Stop can retry the sweep.
                    backgroundStopOwed = true;
                    muteWakes = false;
                    stopFailure = cause;
                    return false;
                  }),
                ),
              );
              if (stoppedBackground) {
                backgroundStopOwed = false;
                heldWake = wake && wake.nativeId !== turn.nativeId ? wake : undefined;
                if (heldWake)
                  yield* request("turn/interrupt", { turnId: heldWake.nativeId }).pipe(
                    Effect.tapError(() =>
                      Effect.sync(() => {
                        muteWakes = false;
                      }),
                    ),
                  );
              }
            }
            // The stopAll ack alone does not prove settlement: confirm against a post-Stop
            // task/list read before clearing the roster, so a surviving workload stays
            // retryable. Confirmation precedes the turn.done wait because the consumer may
            // be blocked in its own in-flight read, which only the settle supersedes.
            let stopUnconfirmed = false;
            if (stoppedBackground) {
              if (yield* confirmBackgroundStopped(stopTargets)) {
                // Clear while an in-flight task/list has dropped eventPermit, and bump the generation
                // inside settle so that late read cannot restore the roster.
                yield* eventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    if (heldWake && wake === heldWake) wake = undefined;
                    yield* settleObservedChildren("interrupted");
                  }),
                );
              } else {
                backgroundStopOwed = true;
                muteWakes = false;
                stopUnconfirmed = true;
              }
            }
            // A rejected foreground interrupt will not produce turn/completed. Return it
            // before the turn.done wait. A failed task/stopAll still waits so the turn
            // can settle, then surfaces stopFailure.
            if (interruptFailure) return yield* interruptFailure;
            yield* Deferred.await(turn.done).pipe(
              Effect.timeout(options.requestTimeoutMs ?? 30_000),
              Effect.mapError((cause) => protocolError("Muse did not confirm interruption", cause)),
              Effect.onError((cause) => eventPermit.withPermits(1)(failHost(cause))),
            );
            if (stopFailure) return yield* stopFailure;
            if (stopUnconfirmed)
              return yield* protocolError("Muse did not confirm stopped background work");
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: MUSE_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("MuseAdapter.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            if (!entry) return yield* protocolError("This Muse request is no longer pending");
            if (entry.native.type === "approval") yield* decideApproval(entry, args.decision);
            else {
              const questionRequest = entry.native.value;
              const answers = [];
              for (const question of questionRequest.questions) {
                const raw = yield* decode(responseAnswerSchema, args.answers?.[question.id]);
                const values = typeof raw === "string" ? [raw] : [...new Set(raw)];
                const selected = values.filter((value) =>
                  question.options.some((option) => option.label === value),
                );
                const freeText = values.filter((value) => !selected.includes(value)).join("\n");
                if (freeText.length > 500 || (!freeText && !selected.length))
                  return yield* protocolError(
                    "Muse needs a nonempty answer with at most 500 custom characters",
                  );
                if (
                  (question.selection.mode === "single" && selected.length > 1) ||
                  (selected.length > 0 &&
                    (selected.length < (question.selection.minSelections ?? 0) ||
                      selected.length > (question.selection.maxSelections ?? Infinity)))
                )
                  return yield* protocolError("Muse question selection count is invalid");
                answers.push({
                  questionId: question.id,
                  ...(selected.length
                    ? question.selection.mode === "single"
                      ? { selectedLabel: selected[0]! }
                      : { selectedLabels: selected }
                    : {}),
                  ...(freeText ? (selected.length ? { note: freeText } : { freeText }) : {}),
                });
              }
              if (args.answers) entry.response = { answers: args.answers };
              yield* request("userInput/answer", {
                userInputId: questionRequest.userInputId,
                answers,
              }).pipe(Effect.tapError(() => Effect.sync(() => delete entry.response)));
            }
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: MUSE_PROVIDER,
                    requestId: args.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: (args) =>
          (!validateThread(args.providerThread)
            ? protocolError("Snapshot requested for a different Muse thread")
            : snapshot(args.providerThread)
          ).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: MUSE_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        // Muse rejects completed-turn forks with InvalidCut; use portable handoff without rewinding.
        rollbackThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterRollbackThreadError({
              driver: MUSE_PROVIDER,
              providerThreadId: args.providerThread.id,
              checkpointId: args.target.checkpointId,
              cause: "Muse Code does not support conversation rollback in T3 Code.",
            }),
          ),
        forkThread: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterForkThreadError({
              driver: MUSE_PROVIDER,
              providerThreadId: args.sourceProviderThread.id,
              cause: "Muse Code does not support native forks in T3 Code.",
            }),
          ),
      };
      return runtime;
    }),
  });
});
