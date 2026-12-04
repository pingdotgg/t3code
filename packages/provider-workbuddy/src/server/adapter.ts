import {
  ProviderDriverKind,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderInstanceId,
  type RuntimeMode,
  type RuntimeRequestId,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";

import { WorkBuddySettings } from "../settings.ts";
import { loadWorkBuddyMemoryPrompt, resolveWorkBuddyHomeDir } from "./memory.ts";
import {
  buildWorkBuddyStreamLaunch,
  rewindWorkBuddyFiles,
  spawnWorkBuddyStreamConnection,
  type WorkBuddyPermissionMode,
  type WorkBuddyStreamConnection,
} from "./protocol.ts";
import {
  discoverWorkBuddyTranscriptFiles,
  readWorkBuddySessionTranscript,
  type WorkBuddyTranscript,
} from "./sessions.ts";
import { WORKBUDDY_DISPLAY_NAME, WORKBUDDY_DRIVER_KIND } from "./status.ts";
import {
  extractWorkBuddyToolResultText,
  workBuddyToolProjectionKind,
  workBuddyToolTurnItem,
} from "./toolItems.ts";

const WORKBUDDY_PROVIDER = ProviderDriverKind.make("workbuddy");

const DEFAULT_WORKBUDDY_SETTINGS = Schema.decodeSync(WorkBuddySettings)({});
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const decodeJsonUnknown = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encodeJsonUnknown = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const WorkBuddyProviderCapabilitiesV2 = {
  runtimePolicy: { enforcement: "native" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: true,
    canForkFromTurn: true,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
} satisfies OrchestrationV2ProviderCapabilities;

const SEED_MARKER = "wbseed";
const SEED_HISTORY_MAX_CHARS = 60_000;
const APPEND_SYSTEM_PROMPT_MAX_CHARS = 24_000;
const MEMORY_MAX_CHARS = 14_000;
const FLUSH_DELAY_MS = 50;
const INTERRUPT_CONFIRM_MS = 10_000;

type WorkBuddyAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
>[number];

function formatWorkBuddyAppContextEntry(entry: WorkBuddyAppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}

function unsentWorkBuddyAppContext(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seen: ReadonlyMap<string, string>,
): ReadonlyArray<WorkBuddyAppContextEntry> {
  if (appContext === undefined || appContext.length === 0) return [];
  return appContext.filter((entry) => seen.get(entry.key) !== entry.text);
}

export interface WorkBuddyAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: WorkBuddySettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ReadonlyArray<ServerProviderModel>>;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger | undefined;
}

type SeedSource = { readonly sessionId: string; readonly cutMessageId: string | undefined };

const encodeSeed = (seed: SeedSource) =>
  `${SEED_MARKER}:${seed.sessionId}:${seed.cutMessageId ?? "*"}`;

function decodeSeed(value: string | undefined): SeedSource | undefined {
  if (!value?.startsWith(`${SEED_MARKER}:`)) return undefined;
  const rest = value.slice(SEED_MARKER.length + 1);
  const split = rest.lastIndexOf(":");
  if (split <= 0) return undefined;
  const cut = rest.slice(split + 1);
  return { sessionId: rest.slice(0, split), cutMessageId: cut === "*" ? undefined : cut };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function permissionModeFor(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: string;
}): WorkBuddyPermissionMode {
  if (policy.interactionMode === "plan") return "plan";
  switch (policy.runtimeMode) {
    case "approval-required":
      return "default";
    case "auto-accept-edits":
      return "acceptEdits";
    case "auto":
      return "auto";
    case "full-access":
      return "bypassPermissions";
  }
}

function heuristicContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const slug = model.toLowerCase();
  if (slug.includes("claude")) return 200_000;
  if (slug.includes("gpt-5")) return 400_000;
  if (slug.includes("glm-5")) return 200_000;
  if (slug.includes("kimi")) return 256_000;
  if (slug.includes("minimax")) return 200_000;
  if (slug.includes("deepseek")) return 128_000;
  return undefined;
}

const nativeRef = (nativeId: string, strength: "strong" | "weak" = "strong") => ({
  driver: WORKBUDDY_PROVIDER,
  nativeId,
  strength,
});

interface Block {
  readonly key: string;
  readonly kind: "text" | "thinking" | "tool";
  readonly messageId: string;
  text: string;
  name: string;
  inputJson: string;
  input: Record<string, unknown>;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  output: string | undefined;
}

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeId: string;
  readonly blocks: Map<string, Block>;
  readonly ordinals: Map<string, number>;
  readonly started: Map<string, DateTime.Utc>;
  readonly dirty: Set<string>;
  readonly streamedMessages: Set<string>;
  readonly done: Deferred.Deferred<void>;
  currentMessageId: string;
  userMessageUuid: string | undefined;
  nextOrdinal: number;
  flushScheduled: boolean;
  interruptRequested: boolean;
  compact: boolean;
}

interface PendingRequest {
  readonly nativeRequestId: string;
  readonly toolName: string;
  readonly toolInput: Record<string, unknown>;
  readonly questions: ReadonlyArray<{
    readonly id: string;
    readonly question: string;
    readonly options: ReadonlyArray<string>;
    readonly multiSelect: boolean;
  }>;
  request: OrchestrationV2RuntimeRequest;
  node: OrchestrationV2ExecutionNode;
  item: OrchestrationV2TurnItem;
  response?: Pick<OrchestrationV2RuntimeRequest, "decision" | "answers">;
}

interface ConnectionState {
  readonly epoch: number;
  readonly connection: WorkBuddyStreamConnection;
  readonly scope: Scope.Closeable;
  readonly permissionMode: WorkBuddyPermissionMode;
  model: string | undefined;
  effort: string | undefined;
}

const formatTranscript = (
  transcript: WorkBuddyTranscript,
  cutMessageId: string | undefined,
): string => {
  const lines: Array<string> = [];
  for (const message of transcript.messages) {
    if (cutMessageId !== undefined && message.id === cutMessageId) break;
    if (message.role === "system" || message.text.length === 0) continue;
    lines.push(`[${message.role}]\n${message.text}`);
  }
  let joined = lines.join("\n\n");
  if (joined.length > SEED_HISTORY_MAX_CHARS) {
    joined = `[earlier conversation omitted]\n${joined.slice(joined.length - SEED_HISTORY_MAX_CHARS)}`;
  }
  return joined;
};

export const makeWorkBuddyAdapterV2 = Effect.fn("makeWorkBuddyAdapterV2")(function* (
  options: WorkBuddyAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const homeDir = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;

  const protocolError = (detail: string, payload?: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: WORKBUDDY_PROVIDER,
      detail,
      ...(payload === undefined ? {} : { payload }),
    });

  const configDirFor = Effect.fnUntraced(function* () {
    return yield* resolveWorkBuddyHomeDir(options.settings.homePath, options.environment).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.HomeDirectory, homeDir),
    );
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: WORKBUDDY_PROVIDER,
    getCapabilities: Effect.fn("ProviderAdapter.ProviderAdapterV2.getCapabilities")(() =>
      Effect.succeed(WorkBuddyProviderCapabilitiesV2),
    ),
    planSelectionTransition: Effect.fn("ProviderAdapter.ProviderAdapterV2.planSelectionTransition")(
      () => Effect.succeed(turnScopedSelectionTransition()),
    ),
    openSession: Effect.fn("WorkBuddyAdapterV2.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
    ) {
      if (!options.settings.enabled) return yield* protocolError("WorkBuddy is disabled");
      const sessionScope = yield* Effect.scope;
      const cwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const now = yield* DateTime.now;
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver: WORKBUDDY_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: WorkBuddyProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
      >();
      const commands = yield* Semaphore.make(1);
      const eventPermit = yield* Semaphore.make(1);
      const pending = new Map<RuntimeRequestId, PendingRequest>();
      const contextWindows = new Map<string, number>();
      const sentAppContext = new Map<string, string>();
      let conn: ConnectionState | undefined;
      let epoch = 0;
      let closed = false;
      let nativeSessionId: string | undefined;
      let sessionHasHistory = false;
      let seed: SeedSource | undefined;
      let thread: OrchestrationV2ProviderThread | undefined;
      let active: ActiveTurn | undefined;
      let lastProviderTurn: OrchestrationV2ProviderTurn | undefined;
      let mcpConfigPath: string | undefined;

      const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        session = {
          ...session,
          status,
          lastError:
            lastError === null ? null : makeProviderFailure({ message: lastError }).message,
          updatedAt: yield* DateTime.now,
        };
        yield* emit({
          type: "provider_session.updated",
          driver: WORKBUDDY_PROVIDER,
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
          driver: WORKBUDDY_PROVIDER,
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
            driver: WORKBUDDY_PROVIDER,
            nativeItemId: identity,
          }),
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: WORKBUDDY_PROVIDER,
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

      const publishBlock = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        block: Block,
        terminal?: Block["status"],
      ) {
        if (terminal && block.status === "running") block.status = terminal;
        if (
          block.kind === "tool" &&
          block.name === "AskUserQuestion" &&
          block.status !== "failed"
        ) {
          return;
        }
        const time = yield* DateTime.now;
        const streaming = block.status === "running";
        const base = {
          ...baseItem(turn, block.key, time),
          status: block.status,
          completedAt: streaming ? null : time,
          title: block.kind === "tool" ? block.name : null,
        };
        let turnItem: OrchestrationV2TurnItem;
        let nodeKind: OrchestrationV2ExecutionNode["kind"];
        if (block.kind === "text") {
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: WORKBUDDY_PROVIDER,
            nativeItemId: itemIdentity(turn, block.key),
          });
          const message: OrchestrationV2ConversationMessage = {
            id: messageId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: base.nodeId,
            role: "assistant",
            text: block.text,
            attachments: [],
            streaming,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: base.startedAt,
            updatedAt: time,
          };
          yield* emit({ type: "message.updated", driver: WORKBUDDY_PROVIDER, message });
          turnItem = { ...base, type: "assistant_message", messageId, text: block.text, streaming };
          nodeKind = "assistant_message";
        } else if (block.kind === "thinking") {
          turnItem = { ...base, type: "reasoning", text: block.text, streaming };
          nodeKind = "reasoning";
        } else {
          turnItem = workBuddyToolTurnItem(base, {
            name: block.name,
            input: block.input,
            ...(block.output !== undefined ? { output: block.output } : {}),
          });
          nodeKind = "tool_call";
        }
        yield* emit({
          type: "node.updated",
          driver: WORKBUDDY_PROVIDER,
          node: {
            id: base.nodeId,
            threadId: base.threadId,
            runId: base.runId,
            parentNodeId: turn.input.rootNodeId,
            rootNodeId: turn.input.rootNodeId,
            kind: nodeKind,
            status: block.status,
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
        yield* emit({ type: "turn_item.updated", driver: WORKBUDDY_PROVIDER, turnItem });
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
          responseCapability: {
            type: "not_resumable",
            reason: "This WorkBuddy request has ended.",
          },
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
          driver: WORKBUDDY_PROVIDER,
          threadId: input.threadId,
          runtimeRequest: entry.request,
        });
        yield* emit({ type: "node.updated", driver: WORKBUDDY_PROVIDER, node: entry.node });
        yield* emit({
          type: "turn_item.updated",
          driver: WORKBUDDY_PROVIDER,
          turnItem: entry.item,
        });
        if (pending.size === 0) yield* updateSession(active ? "running" : "ready");
      });

      const updateContextUsage = Effect.fnUntraced(function* (
        usage: Record<string, unknown> | undefined,
        model: string | undefined,
      ) {
        if (!usage) return;
        const used =
          (asNumber(usage.input_tokens) ?? 0) +
          (asNumber(usage.cache_read_input_tokens) ?? 0) +
          (asNumber(usage.cache_creation_input_tokens) ?? 0);
        if (used <= 0) return;
        const currentTurn = active?.providerTurn ?? lastProviderTurn;
        const maxTokens =
          (model ? contextWindows.get(model) : undefined) ??
          heuristicContextWindow(model ?? session.model ?? undefined) ??
          thread?.contextUsage?.maxTokens ??
          undefined;
        const tokenUsage = {
          ...currentTurn?.tokenUsage,
          usedTokens: used,
          maxTokens,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        };
        yield* updateThread({ contextUsage: tokenUsage });
        if (currentTurn) {
          const updated = { ...currentTurn, tokenUsage };
          if (active) active.providerTurn = updated;
          else lastProviderTurn = updated;
          yield* emit({
            type: "provider_turn.updated",
            driver: WORKBUDDY_PROVIDER,
            providerTurn: updated,
          });
        }
      });

      const finish = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "cancelled" | "interrupted" | "failed",
        detail?: string,
      ) {
        if (active !== turn) return;
        const completedAt = yield* DateTime.now;
        const leftover: Block["status"] = status === "completed" ? "completed" : status;
        for (const block of turn.blocks.values()) {
          if (block.status === "running" || turn.dirty.has(block.key)) {
            yield* publishBlock(turn, block, leftover);
          }
        }
        turn.dirty.clear();
        for (const entry of pending.values()) yield* resolvePending(entry, "cancelled");
        turn.providerTurn = { ...turn.providerTurn, status, completedAt };
        lastProviderTurn = turn.providerTurn;
        yield* emit({
          type: "provider_turn.updated",
          driver: WORKBUDDY_PROVIDER,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: "idle",
          ...(status === "completed"
            ? { nativeConversationHeadRef: nativeRef(turn.nativeId, "weak") }
            : {}),
        });
        yield* updateSession("ready", status === "failed" ? (detail ?? null) : null);
        active = undefined;
        if (status === "completed" || turn.userMessageUuid !== undefined) {
          sessionHasHistory = true;
        }
        if (status === "failed") {
          const failure = makeProviderFailure({
            class: "provider_error",
            message: detail ?? "WorkBuddy turn failed.",
          });
          const base = baseItem(turn, `failure:${turn.nativeId}`, completedAt);
          yield* emit({
            type: "turn_item.updated",
            driver: WORKBUDDY_PROVIDER,
            turnItem: {
              ...base,
              type: "error",
              status: "failed",
              title: null,
              completedAt,
              failure,
            },
          });
          yield* emit({
            type: "turn.terminal",
            driver: WORKBUDDY_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure,
            failureItemOrdinal: base.ordinal,
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: WORKBUDDY_PROVIDER,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status,
            failure: null,
            threadDisposition: "reusable",
          });
        }
        yield* Deferred.succeed(turn.done, undefined);
      });

      const dropConnection = Effect.fnUntraced(function* () {
        const current = conn;
        conn = undefined;
        sentAppContext.clear();
        epoch++;
        if (!current) return;
        yield* current.connection.close().pipe(Effect.ignore);
        yield* Scope.close(current.scope, Exit.void).pipe(Effect.ignore);
      });

      const handleStreamEvent = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        event: Record<string, unknown>,
      ) {
        const kind = event.type;
        if (kind === "message_start") {
          const message = asRecord(event.message);
          const id = asString(message?.id);
          if (id) {
            turn.currentMessageId = id;
            turn.streamedMessages.add(id);
          }
          yield* updateContextUsage(asRecord(message?.usage), asString(message?.model));
          return;
        }
        if (kind === "content_block_start") {
          const index = asNumber(event.index) ?? 0;
          const content = asRecord(event.content_block);
          const type = content?.type;
          const messageId = turn.currentMessageId;
          let block: Block | undefined;
          if (type === "text") {
            block = {
              key: `${messageId}:${index}`,
              kind: "text",
              messageId,
              text: asString(content?.text) ?? "",
              name: "",
              inputJson: "",
              input: {},
              status: "running",
              output: undefined,
            };
          } else if (type === "thinking") {
            block = {
              key: `${messageId}:${index}`,
              kind: "thinking",
              messageId,
              text: asString(content?.thinking) ?? "",
              name: "",
              inputJson: "",
              input: {},
              status: "running",
              output: undefined,
            };
          } else if (type === "tool_use" || type === "server_tool_use") {
            const id = asString(content?.id) ?? `${messageId}:${index}`;
            block = turn.blocks.get(id) ?? {
              key: id,
              kind: "tool",
              messageId,
              text: "",
              name: asString(content?.name) ?? "tool",
              inputJson: "",
              input: asRecord(content?.input) ?? {},
              status: "running",
              output: undefined,
            };
          }
          if (!block) return;
          turn.blocks.set(block.key, block);
          yield* publishBlock(turn, block);
          return;
        }
        if (kind === "content_block_delta") {
          const index = asNumber(event.index) ?? 0;
          const delta = asRecord(event.delta);
          const textKey = `${turn.currentMessageId}:${index}`;
          let block = turn.blocks.get(textKey);
          if (!block) {
            block = [...turn.blocks.values()].findLast(
              (candidate) => candidate.kind === "tool" && candidate.status === "running",
            );
          }
          if (!block || !delta) return;
          if (delta.type === "text_delta" && block.kind === "text") {
            block.text += asString(delta.text) ?? "";
          } else if (delta.type === "thinking_delta" && block.kind === "thinking") {
            block.text += asString(delta.thinking) ?? "";
          } else if (delta.type === "input_json_delta" && block.kind === "tool") {
            block.inputJson += asString(delta.partial_json) ?? "";
            return;
          } else {
            return;
          }
          turn.dirty.add(block.key);
          if (!turn.flushScheduled) {
            turn.flushScheduled = true;
            yield* Effect.sleep(FLUSH_DELAY_MS).pipe(
              Effect.andThen(
                eventPermit.withPermits(1)(
                  Effect.gen(function* () {
                    turn.flushScheduled = false;
                    if (active !== turn) return;
                    for (const key of turn.dirty) {
                      const dirty = turn.blocks.get(key);
                      if (dirty) yield* publishBlock(turn, dirty);
                    }
                    turn.dirty.clear();
                  }),
                ),
              ),
              Effect.forkIn(sessionScope),
            );
          }
          return;
        }
        if (kind === "content_block_stop") {
          const index = asNumber(event.index) ?? 0;
          let block = turn.blocks.get(`${turn.currentMessageId}:${index}`);
          if (!block) {
            block = [...turn.blocks.values()].findLast(
              (candidate) => candidate.kind === "tool" && candidate.inputJson.length > 0,
            );
          }
          if (!block) return;
          if (block.kind === "tool") {
            if (block.inputJson.length > 0) {
              const parsed = Option.getOrUndefined(decodeJsonUnknown(block.inputJson));
              block.input = asRecord(parsed) ?? block.input;
            }
          } else {
            block.status = "completed";
          }
          turn.dirty.delete(block.key);
          yield* publishBlock(turn, block);
        }
      });

      const handleAssistant = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        payload: Record<string, unknown>,
      ) {
        const message = asRecord(payload.message);
        if (!message) return;
        const messageId =
          asString(message.id) ?? asString(payload.uuid) ?? `msg:${turn.blocks.size}`;
        const streamed = turn.streamedMessages.has(messageId);
        const content = Array.isArray(message.content) ? message.content : [];
        for (const [index, raw] of content.entries()) {
          const part = asRecord(raw);
          if (!part) continue;
          if (part.type === "tool_use" || part.type === "server_tool_use") {
            const id = asString(part.id);
            if (!id) continue;
            const input = asRecord(part.input) ?? {};
            const existing = turn.blocks.get(id);
            const block: Block = existing ?? {
              key: id,
              kind: "tool",
              messageId,
              text: "",
              name: asString(part.name) ?? "tool",
              inputJson: "",
              input,
              status: "running",
              output: undefined,
            };
            block.input = Object.keys(input).length > 0 ? input : block.input;
            turn.blocks.set(id, block);
            yield* publishBlock(turn, block);
          } else if (!streamed && (part.type === "text" || part.type === "thinking")) {
            const text = asString(part.type === "text" ? part.text : part.thinking);
            if (!text) continue;
            const key = `${messageId}:${asString(payload.uuid) ?? "a"}:${index}`;
            const block: Block = {
              key,
              kind: part.type === "text" ? "text" : "thinking",
              messageId,
              text,
              name: "",
              inputJson: "",
              input: {},
              status: "completed",
              output: undefined,
            };
            turn.blocks.set(key, block);
            yield* publishBlock(turn, block);
          }
        }
        yield* updateContextUsage(asRecord(message.usage), asString(message.model));
      });

      const handleUser = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        payload: Record<string, unknown>,
      ) {
        const message = asRecord(payload.message);
        const content = message?.content;
        let sawToolResult = false;
        if (Array.isArray(content)) {
          for (const raw of content) {
            const part = asRecord(raw);
            if (part?.type !== "tool_result") continue;
            sawToolResult = true;
            const id = asString(part.tool_use_id);
            const block = id ? turn.blocks.get(id) : undefined;
            if (!block) continue;
            block.output = extractWorkBuddyToolResultText(part.content);
            block.status = part.is_error === true ? "failed" : "completed";
            yield* publishBlock(turn, block);
          }
        }
        const uuid = asString(payload.uuid);
        if (!sawToolResult && uuid && !turn.userMessageUuid && !payload.parent_tool_use_id) {
          turn.userMessageUuid = uuid;
        }
      });

      const handleResult = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        payload: Record<string, unknown>,
      ) {
        const usage = asRecord(payload.usage);
        const modelUsage = asRecord(payload.modelUsage);
        if (modelUsage) {
          for (const [model, value] of Object.entries(modelUsage)) {
            const window = asNumber(asRecord(value)?.contextWindow);
            if (window) contextWindows.set(model, window);
          }
        }
        if (usage) {
          const cacheCreation = asNumber(usage.cache_creation_input_tokens);
          turn.providerTurn = {
            ...turn.providerTurn,
            turnTokenUsage: {
              usageScope: "main_agent",
              usageStatus: "complete",
              hasSubagents: false,
              inputTokens: asNumber(usage.input_tokens) ?? 0,
              outputTokens: asNumber(usage.output_tokens) ?? 0,
              cachedInputTokens: asNumber(usage.cache_read_input_tokens) ?? 0,
              reasoningTokens: 0,
              ...(cacheCreation === undefined ? {} : { cacheCreationTokens: cacheCreation }),
            },
          };
        }
        const subtype = asString(payload.subtype);
        const isError =
          payload.is_error === true || (subtype !== undefined && subtype !== "success");
        const errors = Array.isArray(payload.errors)
          ? payload.errors.filter((entry): entry is string => typeof entry === "string")
          : [];
        const detail =
          asString(payload.result) ?? (errors.length > 0 ? errors.join("\n") : subtype);
        if (!isError) return yield* finish(turn, "completed");
        if (turn.interruptRequested) return yield* finish(turn, "interrupted");
        return yield* finish(turn, "failed", detail ?? "WorkBuddy turn failed.");
      });

      const respondDeny = (requestId: string, message: string) =>
        conn
          ? conn.connection
              .sendControlResponse({ requestId, allow: false, denyMessage: message })
              .pipe(Effect.ignore)
          : Effect.void;

      const handleCanUseTool = Effect.fnUntraced(function* (
        turn: ActiveTurn | undefined,
        payload: Record<string, unknown>,
      ) {
        const requestId = asString(payload.request_id);
        const request = asRecord(payload.request);
        if (!requestId || !request) return;
        if (!turn || !thread) {
          yield* respondDeny(requestId, "No active WorkBuddy turn.");
          return;
        }
        const toolName = asString(request.tool_name) ?? "tool";
        const toolInput = asRecord(request.input) ?? {};
        const nativeId = asString(request.tool_use_id) ?? requestId;
        const time = yield* DateTime.now;
        const providerTurnId = turn.providerTurn.id;
        const runtimeRequestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver: WORKBUDDY_PROVIDER,
            providerTurnId,
            nativeRequestId: requestId,
          })
          .pipe(
            Effect.mapError((cause) => protocolError("Cannot allocate WorkBuddy request", cause)),
          );
        const nodeId = idAllocator.derive.approvalNode({ requestId: runtimeRequestId });
        const isQuestion = toolName === "AskUserQuestion";
        const projection = workBuddyToolProjectionKind(toolName);
        const kind = isQuestion
          ? ("user_input" as const)
          : projection === "command_execution"
            ? ("command" as const)
            : projection === "file_change"
              ? ("file-change" as const)
              : toolName.toLowerCase() === "read"
                ? ("file-read" as const)
                : ("permission" as const);
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: runtimeRequestId,
          nodeId,
          providerTurnId,
          nativeRequestRef: nativeRef(requestId),
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: input.providerSessionId },
          createdAt: time,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: isQuestion ? "user_input_request" : "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: thread.id,
          providerTurnId,
          nativeItemRef: nativeRef(nativeId),
          runtimeRequestId,
          checkpointScopeId: null,
          startedAt: time,
          completedAt: null,
        };
        const base = {
          ...baseItem(turn, `request:${requestId}`, time),
          id: idAllocator.derive.approvalTurnItem({ requestId: runtimeRequestId }),
          nodeId,
          status: "waiting" as const,
          title: null,
          completedAt: null,
        };
        const questions = isQuestion
          ? (Array.isArray(toolInput.questions) ? toolInput.questions : []).flatMap(
              (raw, index) => {
                const entry = asRecord(raw);
                const question = asString(entry?.question);
                if (!entry || !question) return [];
                const options = (Array.isArray(entry.options) ? entry.options : []).flatMap(
                  (option) => {
                    const record = asRecord(option);
                    const label = asString(record?.label);
                    return label
                      ? [{ label, description: asString(record?.description) ?? label }]
                      : [];
                  },
                );
                return [
                  {
                    id: `q${index}`,
                    header: asString(entry.header) ?? "Question",
                    question,
                    options,
                    multiSelect: entry.multiSelect === true,
                  },
                ];
              },
            )
          : [];
        const prompt =
          asString(toolInput.command) ??
          asString(toolInput.file_path) ??
          asString(toolInput.path) ??
          asString(request.display_name) ??
          `Allow WorkBuddy to use ${toolName}?`;
        const item: OrchestrationV2TurnItem = isQuestion
          ? {
              ...base,
              type: "user_input_request",
              requestId: runtimeRequestId,
              questions: questions.map((question) => ({
                id: question.id,
                header: question.header,
                question: question.question,
                options: question.options,
                multiSelect: question.multiSelect,
                allowCustomAnswer: true,
                required: true,
              })),
            }
          : {
              ...base,
              type: "approval_request",
              requestId: runtimeRequestId,
              requestKind: kind === "user_input" ? "command" : kind,
              prompt,
              options: [
                { decision: "accept", label: "Allow" },
                { decision: "decline", label: "Deny" },
              ],
            };
        const entry: PendingRequest = {
          nativeRequestId: requestId,
          toolName,
          toolInput,
          questions: questions.map((question) => ({
            id: question.id,
            question: question.question,
            options: question.options.map((option) => option.label),
            multiSelect: question.multiSelect,
          })),
          request: runtimeRequest,
          node,
          item,
        };
        pending.set(runtimeRequestId, entry);
        yield* emit({
          type: "runtime_request.updated",
          driver: WORKBUDDY_PROVIDER,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver: WORKBUDDY_PROVIDER, node });
        yield* emit({ type: "turn_item.updated", driver: WORKBUDDY_PROVIDER, turnItem: item });
        yield* updateSession("waiting");
      });

      const failConnection = Effect.fnUntraced(function* (detail: string, cause?: unknown) {
        if (closed) return;
        const turn = active;
        yield* dropConnection();
        if (turn) {
          yield* Effect.logWarning("WorkBuddy connection failed during a turn", cause ?? detail);
          yield* finish(turn, "failed", detail);
        } else {
          yield* updateSession("ready", null);
        }
      });

      const handleFrame = Effect.fnUntraced(function* (payload: Record<string, unknown>) {
        const type = payload.type;
        if (type === "system") {
          if (payload.subtype === "init") {
            const model = asString(payload.model);
            if (model) session = { ...session, model };
          }
          return;
        }
        if (type === "control_cancel_request") {
          const requestId = asString(payload.request_id);
          for (const entry of pending.values()) {
            if (entry.nativeRequestId === requestId) yield* resolvePending(entry, "cancelled");
          }
          return;
        }
        if (type === "control_request") {
          const subtype = asString(asRecord(payload.request)?.subtype);
          if (subtype === "can_use_tool") return yield* handleCanUseTool(active, payload);
          const requestId = asString(payload.request_id);
          if (requestId) yield* respondDeny(requestId, `Unsupported control request: ${subtype}`);
          return;
        }
        const turn = active;
        if (!turn) return;
        if (type === "stream_event") {
          const event = asRecord(payload.event);
          if (event) yield* handleStreamEvent(turn, event);
        } else if (type === "assistant") yield* handleAssistant(turn, payload);
        else if (type === "user") yield* handleUser(turn, payload);
        else if (type === "result") yield* handleResult(turn, payload);
      });

      const consumeFrames = (state: ConnectionState) =>
        Stream.fromQueue(state.connection.events).pipe(
          Stream.runForEach((entry) =>
            Effect.gen(function* () {
              if (state.epoch !== epoch || closed) return;
              if (entry.kind === "frame") {
                if (options.nativeEventLogger && asRecord(entry.payload)?.type !== "stream_event") {
                  yield* options.nativeEventLogger.write(
                    { provider: "workbuddy", frame: entry.payload },
                    input.threadId,
                  );
                }
                yield* handleFrame(entry.payload).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Skipped an unreadable WorkBuddy frame", cause),
                  ),
                );
              } else if (entry.kind === "stderr") {
                yield* Effect.logDebug("WorkBuddy stderr", entry.line);
              } else {
                yield* failConnection(
                  entry.stderr.trim() ||
                    `WorkBuddy exited unexpectedly (code ${entry.exitCode ?? "unknown"}).`,
                );
              }
            }).pipe(eventPermit.withPermits(1)),
          ),
          Effect.ignoreCause,
        );

      const writeMcpConfig = Effect.fnUntraced(function* (
        mcpSession: McpProviderSession.McpProviderSessionConfig,
      ) {
        const dir = `${providerHost.paths.providerStatusCacheDir}/workbuddy-mcp`;
        yield* fileSystem.makeDirectory(dir, { recursive: true });
        const nowMs = yield* Clock.currentTimeMillis;
        // Thread ids contain ":" (e.g. "thread:project:..."), which is illegal in Windows file names.
        const safeThreadId = input.threadId.replace(/[\\/:*?"<>|\p{Cc}]+/gu, "_");
        const path = `${dir}/${safeThreadId}-${nowMs}.json`;
        yield* fileSystem.writeFileString(
          path,
          encodeJsonUnknown({
            mcpServers: {
              "t3-code": {
                type: "http",
                url: mcpSession.endpoint,
                headers: { Authorization: mcpSession.authorizationHeader },
              },
            },
          }),
        );
        if (mcpConfigPath && mcpConfigPath !== path) {
          yield* fileSystem.remove(mcpConfigPath, { force: true }).pipe(Effect.ignore);
        }
        mcpConfigPath = path;
        return path;
      });

      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          closed = true;
          if (active) yield* finish(active, "cancelled", "WorkBuddy session closed");
          yield* dropConnection();
          if (mcpConfigPath) {
            yield* fileSystem.remove(mcpConfigPath, { force: true }).pipe(Effect.ignore);
          }
          yield* Queue.shutdown(events);
        }).pipe(eventPermit.withPermits(1)),
      );

      const launchConnection = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        permissionMode: WorkBuddyPermissionMode,
        model: string | undefined,
        effort: string | undefined,
      ) {
        if (!nativeSessionId) return yield* protocolError("WorkBuddy thread has no native session");
        const configDir = yield* configDirFor();
        const memory = yield* loadWorkBuddyMemoryPrompt(configDir, MEMORY_MAX_CHARS).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        const mcpSession = yield* mcpSessions.read(input.threadId);
        const instructions = buildRuntimeInstructions({
          agentFeedback: mcpSession ? (turnInput.agentFeedback ?? "off") : "off",
          harness: WORKBUDDY_DISPLAY_NAME,
          model,
          reasoningEffort: effort,
          runtimePolicy: turnInput.runtimePolicy,
        });
        const appendSystemPrompt = [instructions, memory]
          .filter((part): part is string => typeof part === "string" && part.length > 0)
          .join("\n\n")
          .slice(0, APPEND_SYSTEM_PROMPT_MAX_CHARS);
        const mcpPath = mcpSession ? yield* writeMcpConfig(mcpSession) : undefined;
        const spec = buildWorkBuddyStreamLaunch({
          settings: options.settings,
          homeDir,
          permissionMode,
          model,
          ...(sessionHasHistory
            ? { resumeSessionId: nativeSessionId }
            : { sessionId: nativeSessionId }),
          appendSystemPrompt,
          mcpConfigPath: mcpPath,
        });
        if (spec instanceof Error) return yield* protocolError(spec.message, spec);
        // Pin the CLI to the same config dir the scanner and desktop app read (~/.workbuddy-ai),
        // otherwise it defaults to ~/.codebuddy and the two never share sessions or context.
        const environment = McpProviderSession.withAgentDeviceEnvironment(
          {
            ...options.environment,
            CODEBUDDY_CONFIG_DIR: configDir,
          },
          mcpSession,
        );
        const scope = yield* Scope.fork(sessionScope);
        const connection = yield* spawnWorkBuddyStreamConnection({
          command: spec.command,
          args: spec.args,
          cwd: session.cwd,
          env: environment,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: WORKBUDDY_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
          Effect.tapError(() => Scope.close(scope, Exit.void)),
        );
        epoch++;
        const state: ConnectionState = {
          epoch,
          connection,
          scope,
          permissionMode,
          model,
          effort: undefined,
        };
        conn = state;
        yield* consumeFrames(state).pipe(Effect.forkIn(scope));
        return state;
      });

      const applyEffort = Effect.fnUntraced(function* (
        state: ConnectionState,
        effort: string | undefined,
      ) {
        if (effort === state.effort) return;
        state.effort = effort;
        if (effort === undefined) return;
        // The CLI has no set_max_thinking_tokens control; effort is set through set_config.
        yield* state.connection
          .sendControlRequest("set_config", { config: { reasoningEffort: effort } })
          .pipe(Effect.ignore);
      });

      /** Reuses the live process, switching mode/model in place or relaunching with --resume. */
      const ensureConnection = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        model: string | undefined,
        effort: string | undefined,
      ) {
        const permissionMode = permissionModeFor(turnInput.runtimePolicy);
        let state = conn;
        if (state) {
          let restart = false;
          if (state.permissionMode !== permissionMode) {
            restart = yield* state.connection
              .sendControlRequest("set_permission_mode", { mode: permissionMode })
              .pipe(
                Effect.as(false),
                Effect.orElseSucceed(() => true),
              );
            if (!restart) {
              state = { ...state, permissionMode };
              conn = state;
            }
          }
          if (!restart && model && state.model !== model) {
            restart = yield* state.connection.sendControlRequest("set_model", { model }).pipe(
              Effect.as(false),
              Effect.orElseSucceed(() => true),
            );
            if (!restart) state.model = model;
          }
          if (restart) {
            yield* dropConnection();
            state = undefined;
          }
        }
        if (!state) state = yield* launchConnection(turnInput, permissionMode, model, effort);
        yield* applyEffort(state, effort);
        return state;
      });

      const readTranscript = Effect.fnUntraced(function* (sessionId: string) {
        const configDir = yield* configDirFor();
        return yield* readWorkBuddySessionTranscript(configDir, sessionId).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
      });

      const sessionOnDisk = Effect.fnUntraced(function* (sessionId: string) {
        const configDir = yield* configDirFor();
        const files = yield* discoverWorkBuddyTranscriptFiles(configDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
        );
        return files.some((file) => file.sessionId === sessionId);
      });

      const register = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
        imported = false,
      ) {
        if (closed) return yield* protocolError("WorkBuddy session is closed; reopen it");
        if (active) return yield* protocolError("Cannot change WorkBuddy sessions during a turn");
        const existing = args.existingProviderThread;
        if (
          existing &&
          (existing.driver !== WORKBUDDY_PROVIDER ||
            existing.providerInstanceId !== options.instanceId)
        ) {
          return yield* protocolError("WorkBuddy thread belongs to another provider instance");
        }
        const requestedId = args.forceNewNativeThread
          ? undefined
          : existing
            ? (existing.nativeThreadRef?.nativeId ?? undefined)
            : input.initialNativeThreadId;
        if (thread && (!requestedId || requestedId === nativeSessionId)) {
          if (thread.appThreadId === args.threadId) return thread;
        }
        if (thread) return yield* protocolError("Open a new session to attach another thread");
        yield* dropConnection();
        nativeSessionId = requestedId ?? (yield* random.uuidV4());
        seed = decodeSeed(existing?.nativeMetadata?.forkHeadMessageId);
        const onDisk = requestedId ? yield* sessionOnDisk(nativeSessionId) : false;
        if (imported && requestedId && !onDisk) {
          return yield* protocolError("The WorkBuddy session for this thread no longer exists");
        }
        sessionHasHistory =
          onDisk || (requestedId !== undefined && existing?.lastRunOrdinal != null);
        const createdAt = yield* DateTime.now;
        thread = existing
          ? {
              ...existing,
              providerSessionId: input.providerSessionId,
              nativeThreadRef: nativeRef(nativeSessionId),
              status: "idle",
              updatedAt: createdAt,
            }
          : {
              id: idAllocator.derive.providerThread({
                driver: WORKBUDDY_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: nativeSessionId,
              }),
              driver: WORKBUDDY_PROVIDER,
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
        yield* emit({
          type: "provider_thread.updated",
          driver: WORKBUDDY_PROVIDER,
          providerThread: thread,
        });
        return thread;
      });

      const validateThread = (candidate: OrchestrationV2ProviderThread) =>
        thread !== undefined &&
        candidate.driver === WORKBUDDY_PROVIDER &&
        candidate.providerInstanceId === options.instanceId &&
        candidate.appThreadId === thread.appThreadId;

      const buildContent = Effect.fnUntraced(function* (
        message: ProviderAdapter.ProviderAdapterV2TurnMessage,
        prefix: string,
      ) {
        const text = yield* providerMessageTextWithAttachmentPaths({
          text: message.text,
          attachments: message.attachments,
          resolveAttachmentPath: providerHost.resolveAttachmentPath,
          resolveExtractedTextPath: providerHost.resolveExtractedTextPath,
        });
        const fullText = `${prefix}${text}`;
        const images: Array<unknown> = [];
        for (const attachment of message.attachments) {
          if (!isProviderNativeImageAttachment(attachment)) continue;
          const path = providerHost.resolveAttachmentPath(attachment);
          if (!path) return yield* protocolError("WorkBuddy image attachment is missing");
          const bytes = yield* fileSystem
            .readFile(path)
            .pipe(Effect.mapError((cause) => protocolError("Cannot read WorkBuddy image", cause)));
          images.push({
            type: "image",
            source: {
              type: "base64",
              media_type: attachment.mimeType,
              data: Buffer.from(bytes).toString("base64"),
            },
          });
        }
        if (fullText.length === 0 && images.length === 0) {
          return yield* protocolError("WorkBuddy needs text or an image");
        }
        if (images.length === 0) return fullText;
        return [...(fullText ? [{ type: "text", text: fullText }] : []), ...images];
      });

      const start = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        compact = false,
      ) {
        if (!validateThread(turnInput.providerThread) || closed || !nativeSessionId) {
          return yield* protocolError("WorkBuddy thread is not attached to this session");
        }
        if (active) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: WORKBUDDY_PROVIDER,
            detail: "WorkBuddy already has an active turn; queue through the orchestrator",
            reason: "previous_turn_active",
          });
        }
        if (turnInput.modelSelection.instanceId !== options.instanceId) {
          return yield* protocolError("Model selection belongs to another WorkBuddy instance");
        }
        const model =
          turnInput.modelSelection.model === "default" ? undefined : turnInput.modelSelection.model;
        const effort = getModelSelectionStringOptionValue(
          turnInput.modelSelection,
          "reasoningEffort",
        );

        let seedPrefix = "";
        const activeSeed = seed;
        if (activeSeed && !sessionHasHistory) {
          const transcript = yield* readTranscript(activeSeed.sessionId);
          const history = transcript ? formatTranscript(transcript, activeSeed.cutMessageId) : "";
          if (history) {
            seedPrefix = `<previous_conversation>\nThis conversation continues an earlier WorkBuddy session. Treat the transcript below as prior context.\n\n${history}\n</previous_conversation>\n\n`;
          }
        }
        const appContextEntries = compact
          ? []
          : unsentWorkBuddyAppContext(turnInput.appContext, sentAppContext);
        const appContextPrefix =
          appContextEntries.length > 0
            ? `${appContextEntries.map(formatWorkBuddyAppContextEntry).join("\n\n")}\n\n`
            : "";
        const content = compact
          ? "/compact"
          : yield* buildContent(turnInput.message, `${seedPrefix}${appContextPrefix}`);

        const state = yield* ensureConnection(turnInput, model, effort);
        if (model) session = { ...session, model };

        const nativeId = `${nativeSessionId}:${turnInput.runId}:${turnInput.providerTurnOrdinal}`;
        const startedAt = yield* DateTime.now;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: idAllocator.derive.providerTurn({
            driver: WORKBUDDY_PROVIDER,
            nativeTurnId: `${options.instanceId}:${nativeId}`,
          }),
          providerThreadId: turnInput.providerThread.id,
          nodeId: turnInput.rootNodeId,
          runAttemptId: turnInput.attemptId,
          nativeTurnRef: nativeRef(nativeId, "weak"),
          nativeThreadRef: nativeRef(nativeSessionId),
          ordinal: turnInput.providerTurnOrdinal,
          status: "running",
          startedAt,
          completedAt: null,
          ...(model ? { model } : {}),
        };
        const turn: ActiveTurn = {
          input: turnInput,
          providerTurn,
          nativeId,
          blocks: new Map(),
          ordinals: new Map(),
          started: new Map(),
          dirty: new Set(),
          streamedMessages: new Set(),
          done: yield* Deferred.make<void>(),
          currentMessageId: nativeId,
          userMessageUuid: undefined,
          nextOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
          flushScheduled: false,
          interruptRequested: false,
          compact,
        };
        yield* Effect.gen(function* () {
          thread = turnInput.providerThread;
          active = turn;
          yield* emit({
            type: "provider_turn.updated",
            driver: WORKBUDDY_PROVIDER,
            threadId: turnInput.threadId,
            providerTurn,
          });
          yield* updateThread({
            status: "active",
            firstRunOrdinal: thread.firstRunOrdinal ?? turnInput.runOrdinal,
            lastRunOrdinal: turnInput.runOrdinal,
            ...(activeSeed
              ? {
                  nativeMetadata: (({ forkHeadMessageId: _drop, ...rest }) =>
                    Object.keys(rest).length > 0 ? rest : null)(thread.nativeMetadata ?? {}),
                }
              : {}),
          });
          yield* updateSession("running");
        }).pipe(eventPermit.withPermits(1));
        if (activeSeed) seed = undefined;

        yield* state.connection.sendUserMessage({ content, sessionId: nativeSessionId }).pipe(
          Effect.onError((cause) => {
            const error = Cause.squash(cause);
            const detail = isProtocolError(error)
              ? error.detail
              : error instanceof Error
                ? error.message
                : "WorkBuddy could not start the turn.";
            return eventPermit.withPermits(1)(finish(turn, "failed", detail));
          }),
        );
        for (const entry of appContextEntries) {
          sentAppContext.set(entry.key, entry.text);
        }
      });

      const transcriptMessages = Effect.fnUntraced(function* (
        current: OrchestrationV2ProviderThread,
        sessionId: string | undefined,
        cutMessageId?: string,
      ) {
        const transcript = sessionId ? yield* readTranscript(sessionId) : null;
        const now = yield* DateTime.now;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        const reasoningMessageIds: Array<OrchestrationV2ConversationMessage["id"]> = [];
        for (const message of transcript?.messages ?? []) {
          if (cutMessageId !== undefined && message.id === cutMessageId) break;
          if (message.role === "system") continue;
          let createdAt = now;
          if (message.timestamp) {
            const parsed = Date.parse(message.timestamp);
            if (!Number.isNaN(parsed)) createdAt = DateTime.makeUnsafe(parsed);
          }
          const make = (suffix: string, role: "user" | "assistant", text: string) => ({
            id: idAllocator.derive.messageFromProviderItem({
              driver: WORKBUDDY_PROVIDER,
              nativeItemId: `${options.instanceId}:${current.id}:history:${message.id}${suffix}`,
            }),
            threadId: current.appThreadId ?? input.threadId,
            runId: null,
            nodeId: null,
            role,
            text,
            attachments: [],
            streaming: false,
            createdBy: role === "user" ? ("user" as const) : ("agent" as const),
            creationSource: "provider" as const,
            createdAt,
            updatedAt: createdAt,
          });
          if (message.thinking && message.role === "assistant") {
            const reasoning = make(":thinking", "assistant", message.thinking);
            reasoningMessageIds.push(reasoning.id);
            messages.push(reasoning);
          }
          if (message.text.length > 0) {
            messages.push(make("", message.role === "user" ? "user" : "assistant", message.text));
          }
        }
        return { transcript, messages, reasoningMessageIds };
      });

      const snapshot = Effect.fnUntraced(function* (
        current: OrchestrationV2ProviderThread,
      ): Effect.fn.Return<
        ProviderAdapter.ProviderAdapterV2ThreadSnapshot,
        ProviderAdapter.ProviderAdapterV2Error
      > {
        const sessionId = current.nativeThreadRef?.nativeId ?? nativeSessionId;
        const { messages, reasoningMessageIds } = yield* transcriptMessages(
          current,
          sessionId,
        ).pipe(
          Effect.mapError((cause) => protocolError("Cannot read WorkBuddy transcript", cause)),
        );
        return {
          providerThread: current,
          messages,
          reasoningMessageIds,
          runtimeRequests: [...pending.values()].map((entry) => entry.request),
        };
      });

      const keptTurnCount = (
        turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
        keepThroughOrdinal: number | undefined,
      ) =>
        keepThroughOrdinal === undefined
          ? turns.length
          : turns.filter((turn) => turn.ordinal <= keepThroughOrdinal).length;

      const runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
        instanceId: options.instanceId,
        driver: WORKBUDDY_PROVIDER,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        events: Stream.fromQueue(events),
        getModelContextWindow: (selection) =>
          contextWindows.get(selection.model) ?? heuristicContextWindow(selection.model),
        canReuseContextUsage: (previous, next) => previous.model === next.model,
        ensureThread: (args) =>
          register(args).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver: WORKBUDDY_PROVIDER,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          register(
            {
              threadId: args.threadId ?? args.providerThread.appThreadId ?? input.threadId,
              modelSelection: args.modelSelection ?? input.modelSelection,
              runtimePolicy: args.runtimePolicy ?? input.runtimePolicy,
              existingProviderThread: args.providerThread,
            },
            args.importedNativeSession === true,
          ).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver: WORKBUDDY_PROVIDER,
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
                  driver: WORKBUDDY_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        compactThread: (args) =>
          start(args, true).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: WORKBUDDY_PROVIDER,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: (args) =>
          Effect.fail(
            new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
              driver: WORKBUDDY_PROVIDER,
              providerThreadId: args.providerThread.id,
            }),
          ),
        applyModelSelection: Effect.fn("WorkBuddyAdapterV2.applyModelSelection")(
          function* (args) {
            const state = conn;
            const model =
              args.modelSelection.model === "default" ? undefined : args.modelSelection.model;
            if (!state || !model || state.model === model || active) return;
            const switched = yield* state.connection
              .sendControlRequest("set_model", { model })
              .pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              );
            if (switched) state.model = model;
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterEnsureThreadError({
                    driver: WORKBUDDY_PROVIDER,
                    threadId: args.providerThread.appThreadId ?? input.threadId,
                    cause,
                  }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("WorkBuddyAdapterV2.interruptTurn")(
          function* (args) {
            const turn = active;
            if (!turn && args.requestRuntimeRestart === true) return;
            if (
              !turn ||
              turn.providerTurn.id !== args.providerTurnId ||
              !validateThread(args.providerThread)
            ) {
              return yield* protocolError("This WorkBuddy turn is no longer active");
            }
            turn.interruptRequested = true;
            const state = conn;
            if (state) {
              yield* state.connection
                .sendControlRequest("interrupt", {}, 5_000)
                .pipe(Effect.ignore);
            }
            const confirmed = yield* Deferred.await(turn.done).pipe(
              Effect.timeoutOption(INTERRUPT_CONFIRM_MS),
            );
            if (confirmed._tag === "None") {
              yield* eventPermit.withPermits(1)(
                Effect.gen(function* () {
                  yield* dropConnection();
                  yield* finish(turn, "interrupted");
                }),
              );
            }
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver: WORKBUDDY_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("WorkBuddyAdapterV2.respondToRuntimeRequest")(
          function* (args) {
            const entry = pending.get(args.requestId);
            const state = conn;
            if (!entry || !state) {
              return yield* protocolError("This WorkBuddy request is no longer pending");
            }
            if (entry.toolName === "AskUserQuestion") {
              const answers: Record<string, string> = {};
              for (const question of entry.questions) {
                const raw = args.answers?.[question.id];
                const values =
                  typeof raw === "string"
                    ? [raw]
                    : Array.isArray(raw)
                      ? raw.filter((value): value is string => typeof value === "string")
                      : [];
                const joined = [...new Set(values)].join(", ");
                if (joined.length === 0) {
                  return yield* protocolError("WorkBuddy needs a nonempty answer");
                }
                answers[question.question] = joined;
              }
              if (args.answers) entry.response = { answers: args.answers };
              yield* state.connection.sendControlResponse({
                requestId: entry.nativeRequestId,
                allow: true,
                updatedInput: { ...entry.toolInput, answers },
              });
            } else {
              const decision: ProviderApprovalDecision | undefined = args.decision;
              const allow =
                decision === "accept" ||
                decision === "acceptForSession" ||
                decision === "acceptAlways";
              if (decision === undefined) {
                return yield* protocolError("WorkBuddy approval needs a decision");
              }
              entry.response = { decision };
              yield* state.connection.sendControlResponse({
                requestId: entry.nativeRequestId,
                allow,
                ...(allow
                  ? { updatedInput: entry.toolInput }
                  : {
                      denyMessage: args.feedback ?? "Denied by user.",
                      interrupt: decision === "cancel",
                    }),
              });
            }
            yield* eventPermit.withPermits(1)(resolvePending(entry, "resolved"));
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver: WORKBUDDY_PROVIDER,
                    requestId: args.requestId,
                    cause,
                  }),
              ),
            ),
        ),
        readThreadSnapshot: (args) =>
          (!validateThread(args.providerThread)
            ? protocolError("Snapshot requested for a different WorkBuddy thread")
            : snapshot(args.providerThread)
          ).pipe(
            commands.withPermits(1),
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                  driver: WORKBUDDY_PROVIDER,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        rollbackThread: Effect.fn("WorkBuddyAdapterV2.rollbackThread")(
          function* (args) {
            const current = thread;
            const sourceSession = nativeSessionId;
            if (!current || !sourceSession || !validateThread(args.providerThread)) {
              return yield* protocolError("Rollback requested for a different WorkBuddy thread");
            }
            if (active) return yield* protocolError("Cannot roll back during an active turn");
            const keepThrough =
              args.target.type === "thread_start" ? 0 : args.target.providerTurn.ordinal;
            const kept = keptTurnCount(
              args.providerThreadTurns.filter(
                (turn) => turn.ordinal <= keepThrough && turn.status !== "failed",
              ),
              undefined,
            );
            const transcript = yield* readTranscript(sourceSession);
            if (!transcript) {
              return yield* protocolError("The WorkBuddy transcript for this thread was not found");
            }
            const cutMessageId = transcript.userMessageIds[kept];
            if (cutMessageId === undefined) return yield* snapshot(current);
            // T3's own checkpoint also restores files; WorkBuddy's rewind is best effort.
            yield* rewindWorkBuddyFiles({
              settings: options.settings,
              cwd: session.cwd,
              env: options.environment,
              sessionId: sourceSession,
              userMessageId: cutMessageId,
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(HostProcess.HomeDirectory, homeDir),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.catch((error) =>
                Effect.logWarning("WorkBuddy file rewind failed during rollback", error),
              ),
            );
            yield* eventPermit.withPermits(1)(dropConnection());
            const fresh = yield* random.uuidV4();
            nativeSessionId = fresh;
            sessionHasHistory = false;
            seed = { sessionId: sourceSession, cutMessageId };
            yield* eventPermit.withPermits(1)(
              updateThread({
                nativeThreadRef: nativeRef(fresh),
                nativeConversationHeadRef: null,
                nativeMetadata: {
                  ...current.nativeMetadata,
                  forkHeadMessageId: encodeSeed(seed),
                },
              }),
            );
            return yield* transcriptMessages(thread ?? current, sourceSession, cutMessageId).pipe(
              Effect.map(({ messages, reasoningMessageIds }) => ({
                providerThread: thread ?? current,
                messages,
                reasoningMessageIds,
                runtimeRequests: [],
              })),
            );
          },
          (effect, args) =>
            effect.pipe(
              commands.withPermits(1),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver: WORKBUDDY_PROVIDER,
                    providerThreadId: args.providerThread.id,
                    checkpointId: args.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("WorkBuddyAdapterV2.forkThread")(
          function* (args) {
            const source = args.sourceProviderThread;
            const sourceSession = source.nativeThreadRef?.nativeId;
            if (!sourceSession) return yield* protocolError("The source thread has no session");
            const transcript = yield* readTranscript(sourceSession);
            if (!transcript) {
              return yield* protocolError("The WorkBuddy transcript for this thread was not found");
            }
            let cutMessageId: string | undefined;
            if (args.providerTurnId !== undefined) {
              const target = args.sourceProviderTurns?.find(
                (turn) => turn.id === args.providerTurnId,
              );
              if (!target) return yield* protocolError("The fork turn was not found");
              const kept = (args.sourceProviderTurns ?? []).filter(
                (turn) => turn.ordinal <= target.ordinal && turn.status !== "failed",
              ).length;
              cutMessageId = transcript.userMessageIds[kept];
            }
            const forkSession = yield* random.uuidV4();
            const createdAt = yield* DateTime.now;
            const forked: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver: WORKBUDDY_PROVIDER,
                providerInstanceId: options.instanceId,
                nativeThreadId: forkSession,
              }),
              driver: WORKBUDDY_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: null,
              appThreadId: args.targetThreadId,
              ownerNodeId: args.ownerNodeId ?? null,
              nativeThreadRef: nativeRef(forkSession),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: source.id,
                ...(args.providerTurnId ? { providerTurnId: args.providerTurnId } : {}),
              },
              nativeMetadata: {
                forkHeadMessageId: encodeSeed({ sessionId: sourceSession, cutMessageId }),
              },
              createdAt,
              updatedAt: createdAt,
            };
            return forked;
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver: WORKBUDDY_PROVIDER,
                    providerThreadId: args.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),
      };
      return runtime;
    }),
  });
});

export type WorkBuddyAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost
  | SecureRandom.SecureRandom;

export const WorkBuddyAdapterV2Driver: ProviderAdapterDriver<
  WorkBuddySettings,
  WorkBuddyAdapterV2DriverEnv
> = {
  driverKind: WORKBUDDY_DRIVER_KIND,
  configSchema: WorkBuddySettings,
  defaultConfig: (): WorkBuddySettings => DEFAULT_WORKBUDDY_SETTINGS,
  create: Effect.fn("WorkBuddyAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<WorkBuddySettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      return yield* makeWorkBuddyAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        nativeEventLogger: eventLoggers.native,
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: WORKBUDDY_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create WorkBuddy adapter.",
              cause,
            }),
        ),
      ),
  ),
};
