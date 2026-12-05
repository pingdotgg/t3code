import {
  NodeId,
  ProviderInstanceId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  type ChatAttachment,
  type ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { refuseVibeCallback, vibeCallback, vibeQuestionResult } from "./callbacks.ts";
import type { VibeSettings } from "../settings.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as VibeAppServer from "@t3tools/vibe-app-server/client";
import * as VibeAppServerError from "@t3tools/vibe-app-server/errors";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { withAgentDeviceEnvironment } from "@t3tools/provider-core/server/mcpSession";
import { t3OrchestrationPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  applyVibeHistoryPatch,
  stripT3PromptInstructions,
  vibeMcpServers,
  VIBE_PROVIDER,
  VibeFullAccessUnavailableError,
  VibeSignInRequiredError,
  buildVibeSpawnInput,
  readVibeImageAttachments,
  readVibeTextFile,
  resolveVibeModelId,
  vibeAgentForRuntimeMode,
  vibeModelWriteError,
} from "./appServerSupport.ts";
import { vibeEffectSettled, vibeHistoryTurnItem } from "./historyItems.ts";

// Resume needs a visible native user entry as a rewind anchor. The display
// annotation lets T3 omit that synthetic entry from its conversation.
const VIBE_RESUME_DISPLAY_CONTENT = {
  version: "1",
  host: "t3-code",
  content: [{ type: "resume" }],
};

const VibeProviderCapabilitiesV2 = {
  sessions: {
    // A vibe-app-server connection streams events for only its last attached session.
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: false,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: true,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: false,
    supportsNativeResume: true,
    // T3 owns the waiting queue so model settings are applied only when a turn starts.
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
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
    supportsSubagents: true,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: true,
    providerCanRollbackConversation: true,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: true,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "weak",
    nativeRequestIds: "weak",
  },
  runtimePolicy: { enforcement: "native" },
} as const satisfies OrchestrationV2ProviderCapabilities;

export interface VibeAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly settings: VibeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly onSessionAttached?: (
    client: VibeClient,
    getSessionId: () => string | undefined,
  ) => Effect.Effect<void, never, Scope.Scope>;
  readonly onSessionAuthenticationRequired?: Effect.Effect<void>;
}

const decodeNativeSessionState = Schema.decodeUnknownOption(VibeAppServer.PublicSessionState);
const MAX_SETTLED_HISTORY_ENTRIES = 512;

type VibeClient = VibeAppServer.VibeAppServerClient["Service"];

const nativeRef = (nativeId: string) => ({
  driver: VIBE_PROVIDER,
  nativeId,
  strength: "strong" as const,
});

const utcFromMillis = (millis: number | null | undefined): DateTime.Utc | null =>
  millis === undefined || millis === null ? null : Option.getOrNull(DateTime.make(millis));

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const entryTime = (
  entry: Record<string, unknown>,
  key: "createdAt" | "updatedAt" | "startedAt" | "completedAt",
) => {
  const millis = entry[key];
  return typeof millis === "number" ? utcFromMillis(millis) : null;
};

function entryText(entry: unknown): string {
  const record = asRecord(entry);
  const content = record?.["content"];
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      const b = asRecord(block);
      return b?.["type"] === "text" && typeof b["text"] === "string" ? b["text"] : "";
    })
    .join("");
}

export function vibeTurnFailure(error: unknown): ReturnType<typeof makeProviderFailure> {
  const nativeError = asRecord(error);
  const code = nativeError?.["code"];
  const details = asRecord(nativeError?.["details"]);
  if (code === "invalid_api_key" || details?.["apiErrorCode"] === "invalid_api_key") {
    return makeProviderFailure({
      message: new VibeSignInRequiredError().message,
      class: "provider_error",
      code: "invalid_api_key",
    });
  }
  const exception = str(details?.["exceptionType"]);
  if (
    (code === "backend_error" || code === "model_stream_failed") &&
    exception !== undefined &&
    ["ConnectError", "ConnectTimeout", "ReadError", "ReadTimeout", "RemoteProtocolError"].includes(
      exception,
    )
  ) {
    return makeProviderFailure({
      message: "Vibe lost its connection to the model. Check the connection and try again.",
      class: "transport_error",
      code,
    });
  }
  const rateLimited = code === "rate_limit" || code === "usage_limit";
  return makeProviderFailure({
    message: rateLimited ? "Vibe usage limit reached." : "Vibe turn failed.",
    class: rateLimited ? "usage_limit" : "provider_error",
    code: typeof code === "number" || typeof code === "string" ? String(code) : null,
  });
}

interface RunIdentity {
  readonly runId: RunId;
  readonly runAttemptId: RunAttemptId;
  readonly rootNodeId: NodeId;
  readonly ordinal: number;
  readonly providerTurnOrdinal: number;
}

const isTurnTerminalNotification = (method: string) =>
  method === "turn/completed" || method === "turn/interrupted" || method === "turn/failed";

const unconfirmedRequest = (cause: VibeAppServerError.VibeAppServerError) =>
  cause._tag !== "VibeAppServerRequestError" || cause.code === "terminated";

const isOpenHistoryEntry = (entry: Record<string, unknown>) =>
  entry["type"] === "effect"
    ? !vibeEffectSettled(entry)
    : (entry["type"] === "message" || entry["type"] === "reasoning") &&
      entry["generationStatus"] === "in_progress";

const settledHistoryEntry = (
  entry: Record<string, unknown>,
  turn: Pick<OrchestrationV2ProviderTurn, "status"> & { readonly completedAt: DateTime.Utc },
) => ({
  ...entry,
  ...(entry["type"] === "effect"
    ? {
        state: {
          ...asRecord(entry["state"]),
          status: turn.status === "interrupted" ? "cancelled" : turn.status,
        },
      }
    : { generationStatus: "completed" }),
  updatedAt: DateTime.toEpochMillis(turn.completedAt),
});

const unconfirmedStart = (cause?: VibeAppServerError.VibeAppServerError) =>
  new ProviderAdapter.ProviderAdapterProtocolError({
    driver: VIBE_PROVIDER,
    detail: "Vibe did not confirm the turn start",
    outcomeUnknown: true,
    ...(cause === undefined ? {} : { cause }),
  });

interface AdoptionEvent {
  readonly replay: Effect.Effect<void>;
  readonly sessionId?: string | undefined;
  readonly startedTurnId?: string | undefined;
  readonly historyEntryId?: string | undefined;
  readonly eventId?: number | undefined;
  readonly cancel?: Effect.Effect<boolean>;
  readonly recover?: (sessionId: string) => Effect.Effect<void>;
}

interface ThreadAdoption {
  readonly notifications: AdoptionEvent[];
  unconfirmedOpen?: "timeout" | "interrupted" | "unconfirmed";
  historyUnconfirmed?: true;
  snapshot?: {
    readonly state: VibeAppServer.PublicSessionState;
    readonly watermark: number | undefined;
  };
}

interface AdapterState {
  session: OrchestrationV2ProviderSession;
  thread: OrchestrationV2ProviderThread | undefined;
  activeTurn:
    | {
        readonly providerTurn: OrchestrationV2ProviderTurn;
        readonly nativeTurnId: string;
        readonly run: RunIdentity | undefined;
        readonly runOrdinal: number;
      }
    | undefined;
  recoveredStop: AdapterState["activeTurn"];
  turnOrdinals: Map<string, number>;
  childSessions: Map<string, boolean>;
  observedTurns: Map<
    string,
    { readonly turn: OrchestrationV2ProviderTurn; readonly run: RunIdentity | undefined }
  >;
  startingRun: RunIdentity | undefined;
  adoptingThread: AdoptionEvent[] | undefined;
  planMode: boolean;
  /** History entries by native id, so `history/entryUpdated` patches can be applied. */
  entries: Map<string, Record<string, unknown>>;
  historyEventIds: Map<string, number>;
  settledEntries: Set<string>;
  /** Open text and tool entries that must settle with their turn. */
  openEntries: Set<string>;
  respondingCallbacks: Set<RuntimeRequestId>;
  deferredTerminal: { readonly method: string; readonly params: unknown } | undefined;
  /** T3 instructions ride on the prompt, so send each block once per app-server session. */
  instructionsDelivered: { orchestration: boolean; device: boolean };
  /** Maps a T3 runtime-request id to the native callback id answered via `callback/result`. */
  callbackByRequest: Map<
    RuntimeRequestId,
    {
      readonly callbackId: string;
      readonly sessionId: string;
      readonly runtimeRequest: OrchestrationV2RuntimeRequest;
      readonly turnItem: Extract<
        OrchestrationV2TurnItem,
        { type: "user_input_request" | "approval_request" }
      >;
    }
  >;
}

export const makeVibeAdapterV2 = Effect.fn("makeVibeAdapterV2")(function* (
  options: VibeAdapterV2Options,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const random = yield* SecureRandom.SecureRandom;

  // Fixed detail only: raw server text stays in `cause` and must not reach the UI.
  const protocolError = (cause: unknown) =>
    new ProviderAdapter.ProviderAdapterProtocolError({
      driver: VIBE_PROVIDER,
      detail: "Vibe app-server request failed.",
      cause,
    });

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

  const openSessionInner = Effect.fnUntraced(function* (
    input: ProviderAdapter.ProviderAdapterV2OpenSessionInput,
  ) {
    const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
    const spawn = buildVibeSpawnInput(
      options.settings,
      cwd,
      withAgentDeviceEnvironment(
        // Lets tools run from the agent's shell find their T3 thread, as Claude and Codex do.
        { ...(options.environment ?? process.env), T3CODE_THREAD_ID: input.threadId },
        yield* mcpSessions.read(input.threadId),
      ),
    );
    const sessionScope = yield* Scope.Scope;
    const termination = yield* Deferred.make<never, ProviderAdapter.ProviderAdapterProtocolError>();

    const spawnClient = Effect.fn("VibeAdapterV2.spawnClient")(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(spawn.command, [...spawn.args], {
            forceKillAfter: "1 second",
            ...(spawn.cwd !== undefined ? { cwd: spawn.cwd } : {}),
            ...(spawn.env !== undefined ? { env: spawn.env, extendEnv: false } : {}),
          }),
        )
        .pipe(Effect.mapError(protocolError));
      const client: VibeClient = Context.get(
        yield* Layer.build(VibeAppServer.layerChildProcess(child)),
        VibeAppServer.VibeAppServerClient,
      );
      yield* Effect.addFinalizer(() =>
        child.kill({ forceKillAfter: "1 second" }).pipe(Effect.ignore),
      );
      yield* Effect.mapError(
        client
          .initialize({
            clientName: "t3-code",
            clientVersion: "0.0.0",
            capabilities: {
              callbackKinds: ["approval", "user_input"],
              clientTools: ["filesystem/read", "filesystem/write"],
            },
          })
          .pipe(Effect.timeout("30 seconds")),
        protocolError,
      );
      yield* Effect.mapError(client.initialized(), protocolError);

      return client;
    });

    const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const emit = (event: ProviderAdapter.ProviderAdapterV2Event) =>
      Effect.asVoid(PubSub.publish(events, event));

    const cancelCallback = Effect.fnUntraced(function* (
      requestId: RuntimeRequestId,
      resolvedAt: DateTime.Utc,
    ) {
      const pending = state.callbackByRequest.get(requestId);
      if (!pending) return;
      state.callbackByRequest.delete(requestId);
      yield* emit({
        type: "turn_item.updated",
        driver: VIBE_PROVIDER,
        turnItem: {
          ...pending.turnItem,
          status: "cancelled",
          completedAt: resolvedAt,
          updatedAt: resolvedAt,
        },
      });
      yield* emit({
        type: "runtime_request.updated",
        driver: VIBE_PROVIDER,
        threadId: input.threadId,
        runtimeRequest: { ...pending.runtimeRequest, status: "cancelled", resolvedAt },
      });
    });

    const forgetHistoryEntry = (id: string) => {
      state.entries.delete(id);
      state.historyEventIds.delete(id);
      state.openEntries.delete(id);
      state.settledEntries.delete(id);
    };

    const rememberHistoryEntry = (id: string, entry: Record<string, unknown>, eventId?: number) => {
      state.entries.set(id, entry);
      if (eventId !== undefined) state.historyEventIds.set(id, eventId);
      state.settledEntries.delete(id);
      if (isOpenHistoryEntry(entry)) {
        state.openEntries.add(id);
        return;
      }
      state.openEntries.delete(id);
      state.settledEntries.add(id);
      if (state.settledEntries.size > MAX_SETTLED_HISTORY_ENTRIES) {
        forgetHistoryEntry(state.settledEntries.values().next().value!);
      }
    };

    const projectHistoryEntry = Effect.fn("VibeAdapterV2.projectHistoryEntry")(function* (
      entry: Record<string, unknown>,
      nativeItemId: string,
      threadId: ThreadId,
      update?: {
        readonly previous: Record<string, unknown> | undefined;
        readonly patch?: ReadonlyArray<unknown>;
        readonly replaceOutput?: boolean;
      },
    ) {
      if (!state.thread) return;
      if (entry["type"] === "callback") {
        const status = asRecord(entry["state"])?.["status"];
        if (status === "expired" || status === "cancelled") {
          const callbackId = entry["callbackId"];
          for (const [requestId, pending] of state.callbackByRequest) {
            if (
              pending.callbackId === callbackId &&
              (entry["sessionId"] === undefined || entry["sessionId"] === pending.sessionId)
            ) {
              yield* cancelCallback(
                requestId,
                entryTime(entry, "updatedAt") ?? (yield* DateTime.now),
              );
              break;
            }
          }
        }
        return;
      }
      const nativeTurnId = str(entry["turnId"]);
      const observed =
        nativeTurnId === undefined ? undefined : state.observedTurns.get(nativeTurnId);
      const attribution = {
        runId: observed?.run?.runId ?? null,
        nodeId: observed?.turn.nodeId ?? null,
        providerTurnId: observed?.turn.id ?? null,
      };
      const streaming = entry["generationStatus"] === "in_progress";
      const itemIdentity = {
        driver: VIBE_PROVIDER,
        providerThreadId: state.thread.id,
        nativeItemId,
      };
      if (entry["type"] !== "message") {
        const timestamp = entryTime(entry, "updatedAt") ?? (yield* DateTime.now);
        const turnItem = vibeHistoryTurnItem(
          {
            id: idAllocator.derive.turnItemFromProviderItem(itemIdentity),
            threadId,
            ...attribution,
            providerThreadId: state.thread.id,
            nativeItemRef: nativeRef(nativeItemId),
            parentItemId: null,
            ordinal: 0,
            startedAt: null,
            completedAt:
              (entry["type"] === "reasoning" && !streaming) || vibeEffectSettled(entry)
                ? timestamp
                : null,
            updatedAt: timestamp,
          },
          entry,
        );
        if (turnItem?.type === "command_execution" && turnItem.completedAt === null) {
          const { output, ...lifecycle } = turnItem;
          const outputOnly = update?.patch?.every((operation) => {
            const path = asRecord(operation)?.["path"];
            return path === "/state/outputText" || path === "/updatedAt";
          });
          if (!outputOnly) {
            yield* emit({ type: "turn_item.updated", driver: VIBE_PROVIDER, turnItem: lifecycle });
          }
          const previous = str(asRecord(update?.previous?.["state"])?.["outputText"]) ?? "";
          const current = str(asRecord(entry["state"])?.["outputText"]) ?? output ?? "";
          if (current !== previous || update?.replaceOutput) {
            const appended = !update?.replaceOutput && current.startsWith(previous);
            yield* emit({
              type: "command_output.delta",
              driver: VIBE_PROVIDER,
              threadId,
              itemId: turnItem.id,
              chunk: appended ? current.slice(previous.length) : current,
              ...(appended ? {} : { replace: true as const }),
            });
          }
          return;
        }
        if (turnItem) yield* emit({ type: "turn_item.updated", driver: VIBE_PROVIDER, turnItem });
        return;
      }
      const role = str(entry["role"]);
      // User input is echoed back as a history entry and the app already owns it; system
      // entries are not conversation. Only assistant entries become messages.
      if (str(entry["type"]) !== "message" || role !== "assistant") return;
      const text = entryText(entry);
      if (!text) return;
      const messageId = idAllocator.derive.messageFromProviderItem(itemIdentity);
      const turnItemId = idAllocator.derive.turnItemFromProviderItem(itemIdentity);
      const timestamp = entryTime(entry, "updatedAt") ?? (yield* DateTime.now);
      const message: OrchestrationV2ConversationMessage = {
        createdBy: "agent",
        creationSource: "provider",
        id: messageId,
        threadId,
        runId: attribution.runId,
        nodeId: attribution.nodeId,
        role: "assistant",
        text,
        attachments: [],
        streaming,
        createdAt: entryTime(entry, "createdAt") ?? timestamp,
        updatedAt: timestamp,
      };
      const item = {
        id: turnItemId,
        threadId,
        ...attribution,
        providerThreadId: state.thread.id,
        nativeItemRef: nativeRef(nativeItemId),
        parentItemId: null,
        ordinal: 0,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: null,
        completedAt: streaming ? null : timestamp,
        updatedAt: timestamp,
        type: "assistant_message" as const,
        messageId,
        text,
        textOmitted: true as const,
        streaming,
      };
      yield* emit({ type: "message.updated", driver: VIBE_PROVIDER, message });
      yield* emit({
        type: "turn_item.updated",
        driver: VIBE_PROVIDER,
        turnItem: item as OrchestrationV2TurnItem,
      });
    });

    const now = yield* DateTime.now;
    const providerSessionId = input.providerSessionId;
    const state: AdapterState = {
      session: {
        id: providerSessionId,
        driver: VIBE_PROVIDER,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model || null,
        capabilities: VibeProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
      thread: undefined,
      activeTurn: undefined,
      recoveredStop: undefined,
      turnOrdinals: new Map(),
      childSessions: new Map(),
      observedTurns: new Map(),
      startingRun: undefined,
      adoptingThread: undefined,
      planMode: input.runtimePolicy.interactionMode === "plan",
      entries: new Map(),
      historyEventIds: new Map(),
      openEntries: new Set(),
      settledEntries: new Set(),
      respondingCallbacks: new Set(),
      deferredTerminal: undefined,
      callbackByRequest: new Map(),
      instructionsDelivered: { orchestration: false, device: false },
    };

    const sessionIdOf = () => state.thread?.nativeThreadRef?.nativeId ?? undefined;
    const historyReloads = new Map<string, { revision: number }>();
    const historyReloadLock = yield* Semaphore.make(1);
    const notificationProjectionLock = yield* Semaphore.make(1);
    const hasLiveChild = () =>
      [...state.childSessions.values()].includes(true) ||
      [...state.callbackByRequest.values()].some(({ sessionId }) => sessionId !== sessionIdOf());
    const historyNotificationEntryId = (method: string, record: Record<string, unknown>) =>
      method === "history/entryUpdated"
        ? str(record["entryId"])
        : method === "history/entryAdded"
          ? str(asRecord(record["entry"])?.["id"])
          : undefined;

    const updateThread = Effect.fnUntraced(function* (
      status: "active" | "idle",
      expectedTurnId: string | undefined,
    ) {
      const updatedAt = yield* DateTime.now;
      if (!state.thread || state.activeTurn?.nativeTurnId !== expectedTurnId) return;
      state.thread = { ...state.thread, status, updatedAt };
      yield* emit({
        type: "provider_thread.updated",
        driver: VIBE_PROVIDER,
        providerThread: state.thread,
      });
    });

    const recordChildSession = Effect.fnUntraced(function* (value: unknown) {
      const child = asRecord(value);
      const id = str(child?.["id"]);
      const status = asRecord(child?.["status"])?.["type"];
      if (!id) return;
      const active = status === "running" || status === "blocked";
      state.childSessions.set(id, active);
      if (!active && status !== undefined) {
        for (const [requestId, request] of state.callbackByRequest) {
          if (request.sessionId === id && !state.respondingCallbacks.has(requestId)) {
            yield* cancelCallback(requestId, yield* DateTime.now);
          }
        }
      }
    });

    // Translate app-server notifications into V2 projection events.
    const onNotification = Effect.fn("VibeAdapterV2.onNotification")(function* (
      method: string,
      params: unknown,
      persistedTurn?: OrchestrationV2ProviderTurn,
    ) {
      const record = asRecord(params) ?? {};
      const notificationSessionId = str(record["sessionId"]);
      const currentSessionId = sessionIdOf();
      const childSession =
        notificationSessionId !== undefined && state.childSessions.has(notificationSessionId);
      if (
        notificationSessionId !== undefined &&
        currentSessionId !== undefined &&
        notificationSessionId !== currentSessionId
      ) {
        const entryId = str(record["entryId"]);
        const entry =
          method === "history/entryAdded"
            ? asRecord(record["entry"])
            : method === "history/entryUpdated" && entryId
              ? state.entries.get(entryId)
              : undefined;
        if (!childSession) return;
        if (
          entry?.["type"] !== "callback" &&
          !(method === "history/entryUpdated" && entry === undefined)
        )
          return;
      }
      if (method === "session/childSessionUpdated") {
        if (notificationSessionId === currentSessionId)
          yield* recordChildSession(record["childSession"]);
        return;
      }
      const eventId = record["eventId"];
      const historyEntryId = historyNotificationEntryId(method, record);
      const historyEventId = !childSession && typeof eventId === "number" ? eventId : undefined;
      const projectedEventId =
        historyEntryId === undefined ? undefined : state.historyEventIds.get(historyEntryId);
      if (
        historyEventId !== undefined &&
        projectedEventId !== undefined &&
        historyEventId <= projectedEventId
      )
        return;
      if (method === "turn/started") {
        const turn = asRecord(record["turn"]);
        const nativeTurnId = str(turn?.["id"]);
        if (!nativeTurnId || !state.thread) return;
        const startedAt =
          entryTime(turn ?? {}, "startedAt") ?? persistedTurn?.startedAt ?? (yield* DateTime.now);
        const providerTurnId =
          persistedTurn?.id ??
          idAllocator.derive.providerTurn({
            driver: VIBE_PROVIDER,
            nativeTurnId,
          });
        if (state.observedTurns.has(nativeTurnId)) return;
        const run = state.startingRun;
        state.startingRun = undefined;
        let ordinal =
          run?.providerTurnOrdinal ??
          persistedTurn?.ordinal ??
          state.turnOrdinals.get(nativeTurnId);
        if (ordinal === undefined) {
          ordinal = 1;
          for (const assigned of state.turnOrdinals.values())
            ordinal = Math.max(ordinal, assigned + 1);
        }
        state.turnOrdinals.set(nativeTurnId, ordinal);
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: providerTurnId,
          providerThreadId: state.thread.id,
          nodeId:
            run?.rootNodeId ??
            persistedTurn?.nodeId ??
            state.thread.ownerNodeId ??
            NodeId.make(`vibe-root-${nativeTurnId}`),
          runAttemptId: run?.runAttemptId ?? persistedTurn?.runAttemptId ?? null,
          nativeTurnRef: nativeRef(nativeTurnId),
          ordinal,
          status: "running",
          startedAt,
          completedAt: null,
        };
        state.activeTurn = {
          providerTurn,
          nativeTurnId,
          run,
          runOrdinal: run?.ordinal ?? state.thread.lastRunOrdinal ?? 1,
        };
        state.observedTurns.set(nativeTurnId, { turn: providerTurn, run });
        yield* updateThread("active", nativeTurnId);
        if (state.activeTurn?.providerTurn !== providerTurn) return;
        yield* emit({
          type: "provider_turn.updated",
          driver: VIBE_PROVIDER,
          providerTurn,
        });
        return;
      }
      if (isTurnTerminalNotification(method)) {
        const turn = asRecord(record["turn"]);
        const nativeTurnId = str(turn?.["id"]);
        if (!nativeTurnId || !state.thread) return;
        const tracked =
          state.activeTurn?.nativeTurnId === nativeTurnId
            ? state.activeTurn
            : state.recoveredStop?.nativeTurnId === nativeTurnId
              ? state.recoveredStop
              : undefined;
        if (!tracked) return;
        const { providerTurn, runOrdinal, run } = tracked;
        const providerTurnId = providerTurn.id;
        if (
          [...state.respondingCallbacks].some(
            (id) =>
              state.callbackByRequest.get(id)?.runtimeRequest.providerTurnId === providerTurnId,
          )
        ) {
          // The reader must keep running to receive the in-flight callback result.
          state.deferredTerminal = { method, params };
          return;
        }
        if (state.recoveredStop?.nativeTurnId === nativeTurnId) state.recoveredStop = undefined;
        const completedAt = entryTime(turn ?? {}, "completedAt") ?? (yield* DateTime.now);
        const status = str(turn?.["status"]) ?? method.replace("turn/", "");
        // A user-cancelled turn is its own terminal status, not a failure.
        const terminalStatus =
          status === "failed"
            ? "failed"
            : status === "cancelled"
              ? "cancelled"
              : status === "interrupted"
                ? "interrupted"
                : "completed";
        for (const entryId of state.openEntries) {
          const entry = state.entries.get(entryId);
          if (entry?.["turnId"] !== nativeTurnId) continue;
          const finalEntry = settledHistoryEntry(entry, { status: terminalStatus, completedAt });
          rememberHistoryEntry(entryId, finalEntry);
          yield* projectHistoryEntry(finalEntry, entryId, input.threadId);
        }
        const completedTurn = {
          ...providerTurn,
          status: terminalStatus,
          completedAt,
        } satisfies OrchestrationV2ProviderTurn;
        state.observedTurns.set(nativeTurnId, { turn: completedTurn, run });
        yield* emit({
          type: "provider_turn.updated",
          driver: VIBE_PROVIDER,
          providerTurn: completedTurn,
        });
        for (const [requestId, { runtimeRequest }] of state.callbackByRequest) {
          if (runtimeRequest.providerTurnId !== providerTurnId) continue;
          // The ingestor cancels questions and their timeline cards together.
          if (runtimeRequest.kind === "user_input") state.callbackByRequest.delete(requestId);
          else yield* cancelCallback(requestId, completedAt);
        }
        if (state.activeTurn === tracked) state.activeTurn = undefined;
        if (!state.activeTurn) yield* updateThread("idle", undefined);
        const failure = terminalStatus === "failed" ? vibeTurnFailure(turn?.["error"]) : undefined;
        if (failure === undefined) {
          yield* emit({
            type: "turn.terminal",
            driver: VIBE_PROVIDER,
            providerThreadId: state.thread.id,
            providerTurnId,
            runOrdinal,
            status: terminalStatus as "cancelled" | "completed" | "interrupted",
            failure: null,
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver: VIBE_PROVIDER,
            providerThreadId: state.thread.id,
            providerTurnId,
            runOrdinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
        }
        return;
      }
      if (method === "history/entryAdded") {
        const entry = asRecord(record["entry"]);
        if (!entry || !state.thread) return;
        const nativeItemId = str(entry["id"]) ?? `${method}:${yield* random.uuidV4()}`;
        const previous = state.entries.get(nativeItemId);
        rememberHistoryEntry(nativeItemId, entry, historyEventId);
        yield* projectHistoryEntry(entry, nativeItemId, input.threadId, { previous });
        return;
      }
      if (method === "history/entryUpdated") {
        // Updates carry `entryId` + a JSON patch, not the full entry: apply the patch to the stored entry.
        const entryId = str(record["entryId"]);
        if (!entryId || !state.thread) return;
        const stored = state.entries.get(entryId);
        if (!stored) {
          const sessionId = notificationSessionId ?? currentSessionId;
          if (sessionId) yield* reloadHistoryEntry(sessionId, entryId, childSession);
          return;
        }
        const patch = Array.isArray(record["patch"]) ? record["patch"] : [];
        const patched = applyVibeHistoryPatch(stored, patch);
        rememberHistoryEntry(entryId, patched, historyEventId);
        yield* projectHistoryEntry(patched, entryId, input.threadId, { previous: stored, patch });
        return;
      }
    }, notificationProjectionLock.withPermits(1));
    const recoverNotification = Effect.fn("VibeAdapterV2.recoverNotification")(function* (
      sessionId: string,
      method: string,
      params: unknown,
    ) {
      const record = asRecord(params);
      const activeTurn = state.activeTurn;
      if (!activeTurn || record?.["sessionId"] !== sessionId) return;
      if (isTurnTerminalNotification(method)) return yield* onNotification(method, params);
      if (method === "history/entryAdded") {
        if (asRecord(record["entry"])?.["turnId"] === activeTurn.nativeTurnId) {
          yield* onNotification(method, params);
        }
      } else if (method === "history/entryUpdated") {
        const entryId = str(record["entryId"]);
        if (entryId && state.entries.get(entryId)?.["turnId"] === activeTurn.nativeTurnId) {
          yield* onNotification(method, params);
        }
      }
    });

    const receiveNotification = (method: string, params: unknown) =>
      Effect.suspend(() => {
        const projection = onNotification(method, params);
        if (!state.adoptingThread) return projection;
        const record = asRecord(params) ?? {};
        state.adoptingThread.push({
          replay: projection,
          sessionId: str(record["sessionId"]),
          startedTurnId:
            method === "turn/started" ? str(asRecord(record["turn"])?.["id"]) : undefined,
          historyEntryId: historyNotificationEntryId(method, record),
          eventId: typeof record["eventId"] === "number" ? record["eventId"] : undefined,
          recover: (sessionId) => recoverNotification(sessionId, method, params),
        });
        return Effect.void;
      });

    // Approvals and structured questions arrive as the `callback/call` server request:
    // surface them as a live runtime request, ack the call, and answer later via `callback/result`.
    const fileSystem = yield* FileSystem.FileSystem;
    const projectCallback = Effect.fn("VibeAdapterV2.projectCallback")(function* (
      callback: NonNullable<ReturnType<typeof vibeCallback>>,
    ) {
      const { callbackId, kind, questions, sessionId, turnId, prompt, reason, options } = callback;
      const rootSessionId = sessionIdOf();
      const nativeSessionId = sessionId ?? rootSessionId;
      if (!nativeSessionId) return false;
      const turn = nativeSessionId === rootSessionId ? state.activeTurn : undefined;
      if (nativeSessionId === rootSessionId) {
        if (turnId !== undefined && turnId !== turn?.nativeTurnId) return false;
      } else if (!state.childSessions.has(nativeSessionId)) {
        return false;
      }
      if (
        [...state.callbackByRequest.values()].some(
          (request) => request.callbackId === callbackId && request.sessionId === nativeSessionId,
        )
      ) {
        return true;
      }
      const requestId = yield* idAllocator.allocate
        .runtimeRequest({
          driver: VIBE_PROVIDER,
          ...(turn !== undefined ? { providerTurnId: turn.providerTurn.id } : {}),
          nativeRequestId: callbackId,
        })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (requestId === undefined) return false;
      const createdAt = yield* DateTime.now;
      const itemBase = {
        threadId: input.threadId,
        runId: turn?.run?.runId ?? null,
        nodeId: turn?.providerTurn.nodeId ?? null,
        providerThreadId: state.thread?.id ?? null,
        providerTurnId: turn?.providerTurn.id ?? null,
        nativeItemRef: nativeRef(callbackId),
        parentItemId: null,
        ordinal: 0,
        status: "waiting" as const,
        title: null,
        startedAt: createdAt,
        completedAt: null,
        updatedAt: createdAt,
        requestId,
      };
      const turnItem: OrchestrationV2TurnItem =
        kind === "user_input"
          ? {
              ...itemBase,
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: VIBE_PROVIDER,
                nativeItemId: callbackId,
              }),
              type: "user_input_request",
              questions,
            }
          : {
              ...itemBase,
              id: idAllocator.derive.approvalTurnItem({ requestId }),
              type: "approval_request",
              requestKind: kind,
              ...(prompt === undefined ? {} : { prompt }),
              ...(reason === undefined ? {} : { reason }),
              ...(options === undefined ? {} : { options }),
            };
      const runtimeRequest: OrchestrationV2RuntimeRequest = {
        id: requestId,
        nodeId: turn?.providerTurn.nodeId ?? NodeId.make(`vibe-request-${requestId}`),
        providerTurnId: turn?.providerTurn.id ?? null,
        nativeRequestRef: nativeRef(callbackId),
        kind,
        status: "pending",
        responseCapability: { type: "live", providerSessionId },
        createdAt,
        resolvedAt: null,
      };
      state.callbackByRequest.set(requestId, {
        callbackId,
        sessionId: nativeSessionId,
        runtimeRequest,
        turnItem,
      });
      yield* emit({ type: "turn_item.updated", driver: VIBE_PROVIDER, turnItem });
      yield* emit({
        type: "runtime_request.updated",
        driver: VIBE_PROVIDER,
        threadId: input.threadId,
        runtimeRequest,
      });
      return true;
    });

    const onServerRequest = Effect.fn("VibeAdapterV2.onServerRequest")(function* (
      client: VibeClient,
      method: string,
      params: unknown,
      fileToolCwd: string | undefined,
    ) {
      // Advertised client tools get matching handlers: serve file read/write from the session checkout.
      if (method === "clientTool/readTextFile" || method === "clientTool/writeTextFile") {
        if (fileToolCwd === undefined) {
          return yield* new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "conflict",
            detail: "No attached Vibe checkout.",
          });
        }
        if (state.planMode && method === "clientTool/writeTextFile") {
          return yield* new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "permission_denied",
            detail: "Vibe Plan mode cannot write files.",
          });
        }
        const record = asRecord(params) ?? {};
        const filePath = str(record["path"]);
        if (!filePath) {
          return yield* new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "invalid_params",
            detail: "path is required",
          });
        }
        // Confine reads/writes to the session checkout: resolve and reject paths outside it.
        const outsideWorkspace = () =>
          new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "invalid_params",
            detail: "path is outside the workspace",
          });
        const root = fileToolCwd;
        const absolute = path.resolve(root, filePath);
        const isInside = (candidate: string) => {
          const relative = path.relative(root, candidate);
          return (
            relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
          );
        };
        // Canonicalize the parent directory so a symlinked ancestor cannot redirect the I/O
        // outside the checkout, then contain-check the canonical target. The canonical path is
        // what gets read/written, so the check and the I/O cannot diverge.
        const parent = yield* fileSystem
          .realPath(path.dirname(absolute))
          .pipe(Effect.orElseSucceed(() => path.dirname(absolute)));
        const candidate = path.join(parent, path.basename(absolute));
        const resolvedOption = yield* Effect.option(fileSystem.realPath(candidate));
        const resolved = Option.getOrElse(resolvedOption, () => candidate);
        // A dangling symlink at the final component resolves nowhere: reject it explicitly.
        const linkOption = yield* Effect.option(fileSystem.readLink(candidate));
        if (Option.isSome(linkOption) && Option.isNone(resolvedOption)) {
          return yield* new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "invalid_params",
            detail: "path is a dangling symlink",
          });
        }
        if (!isInside(resolved)) {
          return yield* outsideWorkspace();
        }
        if (method === "clientTool/readTextFile") {
          const line = record["line"] ?? 1;
          const limit = record["limit"];
          if (
            typeof line !== "number" ||
            !Number.isSafeInteger(line) ||
            line < 1 ||
            (limit != null &&
              (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1))
          ) {
            return yield* new VibeAppServerError.VibeAppServerRequestError({
              method,
              code: "invalid_params",
              detail: "line and limit must be positive integers.",
            });
          }
          const content = yield* readVibeTextFile(resolved, line, limit ?? undefined).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          );
          return { content };
        }
        const content = record["content"];
        if (typeof content !== "string") {
          return yield* new VibeAppServerError.VibeAppServerRequestError({
            method,
            code: "invalid_params",
            detail: "content is required",
          });
        }
        yield* fileSystem.writeFileString(resolved, content).pipe(
          Effect.mapError(
            (cause) =>
              new VibeAppServerError.VibeAppServerRequestError({
                method,
                code: "internal_error",
                detail: "write failed",
                cause,
              }),
          ),
        );
        return {};
      }
      if (method !== "callback/call") {
        return yield* new VibeAppServerError.VibeAppServerRequestError({
          method,
          code: "method_not_found",
          detail: `Unsupported vibe-app-server request: ${method}`,
        });
      }
      const callback = vibeCallback(params);
      if (!callback) return refuseVibeCallback(params);
      const projection = projectCallback(callback);
      const callbackSessionId = callback.sessionId ?? sessionIdOf();
      if (state.adoptingThread) {
        if (!callbackSessionId) return refuseVibeCallback(params);
        const cancel = Effect.suspend(() => {
          if (
            [...state.callbackByRequest.values()].some(
              (pending) =>
                pending.sessionId === callbackSessionId &&
                pending.callbackId === callback.callbackId,
            )
          )
            return Effect.succeed(true);
          return client
            .callbackResult({
              sessionId: callbackSessionId,
              callbackId: callback.callbackId,
              result:
                callback.kind === "user_input"
                  ? vibeQuestionResult([], {}, true)
                  : { type: "approval", decision: { type: "cancel_turn" } },
            })
            .pipe(
              Effect.timeoutOption("2 seconds"),
              Effect.map(Option.isSome),
              Effect.orElseSucceed(() => false),
              Effect.interruptible,
            );
        });
        state.adoptingThread.push({
          replay: projection.pipe(
            Effect.flatMap((accepted) =>
              accepted
                ? Effect.void
                : cancel.pipe(
                    Effect.flatMap((settled) =>
                      settled
                        ? Effect.void
                        : Deferred.fail(
                            termination,
                            new ProviderAdapter.ProviderAdapterProtocolError({
                              driver: VIBE_PROVIDER,
                              detail: "Could not settle an untracked Vibe callback.",
                            }),
                          ).pipe(Effect.asVoid),
                    ),
                  ),
            ),
          ),
          cancel,
        });
      } else if (!(yield* projection)) return refuseVibeCallback(params);
      return { callbackId: callback.callbackId, accepted: true };
    });

    const openConnection = Effect.fn("VibeAdapterV2.openConnection")(function* () {
      const scope = yield* Scope.fork(sessionScope);
      const client = yield* spawnClient().pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      const connection = {
        client,
        scope,
        closing: false,
        attachedSessionId: undefined as string | undefined,
        unreconciledSessionId: undefined as string | undefined,
        fileToolCwd: undefined as string | undefined,
        planMode: undefined as boolean | undefined,
      };
      const acceptsEvents = () =>
        !connection.closing &&
        (connection.attachedSessionId !== undefined || state.adoptingThread !== undefined);
      yield* client.handleUnknownServerNotification((method, params) =>
        Effect.suspend(() => {
          if (acceptsEvents()) return receiveNotification(method, params);
          if (!connection.closing && connection.unreconciledSessionId !== undefined) {
            return recoverNotification(connection.unreconciledSessionId, method, params);
          }
          return Effect.void;
        }),
      );
      yield* client.handleUnknownServerRequest((method, params) =>
        Effect.suspend(() => {
          if (acceptsEvents()) {
            return onServerRequest(
              client,
              method,
              params,
              state.adoptingThread === undefined ? connection.fileToolCwd : undefined,
            );
          }
          if (method === "callback/call")
            return Effect.succeed<unknown>(refuseVibeCallback(params));
          return Effect.fail(
            new VibeAppServerError.VibeAppServerRequestError({
              method,
              code: "conflict",
              detail: "No attached Vibe session.",
            }),
          );
        }),
      );
      yield* client.awaitTermination.pipe(
        Effect.catch((cause) =>
          connection.closing
            ? Effect.void
            : Deferred.fail(
                termination,
                state.startingRun ? unconfirmedStart(cause) : protocolError(cause),
              ),
        ),
        Effect.forkIn(scope),
      );
      return connection;
    });
    let connection = yield* openConnection();

    const retireConnection = Effect.fn("VibeAdapterV2.retireConnection")(function* (
      retiring: typeof connection,
    ) {
      retiring.closing = true;
      const nativeSessionId = retiring.attachedSessionId;
      retiring.attachedSessionId = undefined;
      if (nativeSessionId) {
        yield* retiring.client
          .sessionStop({ sessionId: nativeSessionId })
          .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore);
      }
      yield* Scope.close(retiring.scope, Exit.void);
    });

    const replaceConnection = Effect.fn("VibeAdapterV2.replaceConnection")(function* () {
      const old = connection;
      connection = yield* openConnection();
      yield* retireConnection(old);
    });

    const historyPages = (sessionId: string, client: VibeClient) =>
      Stream.paginate(
        { cursor: null as string | null, seen: new Set<string>() },
        ({ cursor, seen }) =>
          Effect.gen(function* () {
            const page = yield* client
              .sessionHistoryList({ sessionId, limit: 500, cursor })
              .pipe(Effect.mapError(protocolError));
            const next = page.nextCursor;
            if (next != null && seen.has(next))
              return yield* protocolError("Vibe history pagination repeated a cursor.");
            if (next != null) seen.add(next);
            const entries = page.items.flatMap((item) => {
              const entry = asRecord(item);
              return entry ? [entry] : [];
            });
            return [
              [entries],
              next == null ? Option.none() : Option.some({ cursor: next, seen }),
            ] as const;
          }),
      );

    const readAllHistoryEntries = Effect.fn("VibeAdapterV2.readAllHistoryEntries")(function* (
      nativeSessionId: string,
      client = connection.client,
    ) {
      const pages = yield* historyPages(nativeSessionId, client).pipe(
        Stream.runCollect,
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: VIBE_PROVIDER,
                detail: "Timed out reading Vibe session history.",
              }),
            ),
        }),
      );
      // Vibe pages newest-first and `nextCursor` points at older items.
      return [...pages].reverse().flat();
    });

    const reloadHistoryEntry = Effect.fnUntraced(function* (
      sessionId: string,
      entryId: string,
      childSession: boolean,
    ): Effect.fn.Return<void> {
      const pending = historyReloads.get(entryId);
      if (pending) {
        pending.revision++;
        return;
      }
      const attached = connection;
      const reload = { revision: 0 };
      historyReloads.set(entryId, reload);
      yield* Effect.gen(function* () {
        while (
          historyReloads.get(entryId) === reload &&
          !attached.closing &&
          (childSession ? state.childSessions.has(sessionId) : sessionIdOf() === sessionId)
        ) {
          const revision = reload.revision;
          const entry = yield* historyPages(sessionId, attached.client).pipe(
            Stream.flattenIterable,
            Stream.filter((item) => item["id"] === entryId),
            Stream.runHead,
          );
          const reread = yield* notificationProjectionLock.withPermits(1)(
            Effect.gen(function* () {
              if (
                historyReloads.get(entryId) !== reload ||
                attached.closing ||
                state.entries.has(entryId)
              )
                return false;
              // The page has no watermark, so a patch received during the read needs another read.
              if (revision !== reload.revision) return true;
              if (Option.isNone(entry))
                return yield* protocolError("Vibe history no longer contains the updated entry.");
              if (
                childSession &&
                (entry.value["type"] !== "callback" || !state.childSessions.has(sessionId))
              )
                return false;
              const nativeTurnId = str(entry.value["turnId"]);
              const turn =
                nativeTurnId === undefined
                  ? undefined
                  : state.observedTurns.get(nativeTurnId)?.turn;
              const recovered =
                turn?.completedAt != null && isOpenHistoryEntry(entry.value)
                  ? settledHistoryEntry(entry.value, {
                      status: turn.status,
                      completedAt: turn.completedAt,
                    })
                  : entry.value;
              rememberHistoryEntry(entryId, recovered);
              yield* projectHistoryEntry(recovered, entryId, input.threadId, {
                previous: undefined,
                replaceOutput: true,
              });
              return false;
            }),
          );
          if (!reread) return;
        }
      }).pipe(
        historyReloadLock.withPermits(1),
        Effect.timeout("10 seconds"),
        Effect.catch(() => Effect.logWarning("Could not reload an updated Vibe history entry")),
        Effect.ensuring(
          Effect.sync(() => {
            if (historyReloads.get(entryId) === reload) historyReloads.delete(entryId);
          }),
        ),
        Effect.forkIn(attached.scope),
      );
    });

    const retainedTurnIds = (
      history: ReadonlyArray<Record<string, unknown>>,
      turns: ReadonlyArray<VibeAppServer.PublicTurn>,
    ) => {
      const ids = new Set<string>();
      for (const entry of history) {
        const id = str(entry["turnId"]);
        if (id) ids.add(id);
      }
      for (const turn of turns) ids.add(turn.id);
      return [...ids];
    };

    const trackedTerminalTurn = (turns: ReadonlyArray<VibeAppServer.PublicTurn>) =>
      turns.find(
        (turn) =>
          turn.id === state.activeTurn?.nativeTurnId &&
          (turn.status === "completed" ||
            turn.status === "failed" ||
            turn.status === "interrupted" ||
            turn.status === "cancelled"),
      );

    const reconcileAdoptionHistory = Effect.fn("VibeAdapterV2.reconcileAdoptionHistory")(function* (
      sessionId: string,
      snapshot: NonNullable<ThreadAdoption["snapshot"]>,
      notifications: ReadonlyArray<AdoptionEvent>,
    ) {
      const covered = new Set<AdoptionEvent>();
      if (snapshot.watermark !== undefined) return Option.some({ ...snapshot, covered });
      const historyIds = (state: VibeAppServer.PublicSessionState) =>
        new Set((state.history ?? []).map((item) => str(asRecord(item)?.["id"])));
      const belongsToHistory = (event: AdoptionEvent, ids: ReadonlySet<string | undefined>) =>
        event.historyEntryId !== undefined &&
        ids.has(event.historyEntryId) &&
        (event.sessionId === undefined || event.sessionId === sessionId);
      const originalIds = historyIds(snapshot.state);
      const beforeRead = notifications.length;
      const overlap = notifications.filter((event) => belongsToHistory(event, originalIds));
      if (overlap.length === 0) return Option.some({ ...snapshot, covered });

      // Events already received when we request a fresh snapshot precede that read.
      const current = yield* connection.client
        .sessionRead({ sessionId, history: { limit: 500 }, turns: { limit: 500 } })
        .pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.orElseSucceed(Option.none),
          Effect.interruptible,
        );
      if (Option.isNone(current) || current.value.state.session.id !== sessionId)
        return Option.none();
      const watermark = current.value.state.eventId ?? current.value.lastEventId;
      const confirmedIds = historyIds(current.value.state);
      if (
        overlap.some((event) => !confirmedIds.has(event.historyEntryId)) ||
        notifications
          .slice(beforeRead)
          .some(
            (event) =>
              belongsToHistory(event, confirmedIds) &&
              (watermark === undefined || event.eventId === undefined),
          )
      )
        return Option.none();
      for (const event of notifications.slice(0, beforeRead)) {
        if (belongsToHistory(event, confirmedIds)) covered.add(event);
      }
      return Option.some({ state: current.value.state, watermark, covered });
    });

    const recoverFailedAdoption = Effect.fn("VibeAdapterV2.recoverFailedAdoption")(function* (
      sessionId: string,
      adoption: ThreadAdoption,
    ) {
      const activeTurn = state.activeTurn;
      let snapshot = adoption.snapshot;
      const terminalSnapshot = trackedTerminalTurn(snapshot?.state.turns ?? []);
      let covered: ReadonlySet<AdoptionEvent> = new Set();
      if (activeTurn && snapshot && terminalSnapshot && snapshot.watermark === undefined) {
        const current = yield* reconcileAdoptionHistory(
          sessionId,
          snapshot,
          adoption.notifications,
        );
        if (Option.isNone(current) || !trackedTerminalTurn(current.value.state.turns ?? []))
          return false;
        snapshot = current.value;
        covered = current.value.covered;
      }
      if (activeTurn && snapshot && (snapshot.watermark !== undefined || terminalSnapshot)) {
        for (const item of snapshot.state.history ?? []) {
          const entry = asRecord(item);
          const entryId = str(entry?.["id"]);
          if (!entryId || entry?.["turnId"] !== activeTurn.nativeTurnId) continue;
          const previous = state.entries.get(entryId);
          rememberHistoryEntry(entryId, entry, snapshot.watermark);
          yield* projectHistoryEntry(entry, entryId, input.threadId, { previous });
        }
      }
      for (const event of adoption.notifications) {
        if (covered.has(event)) continue;
        yield* event.recover?.(sessionId) ?? Effect.void;
      }
      const settled = trackedTerminalTurn(snapshot?.state.turns ?? []);
      if (settled) {
        connection.unreconciledSessionId = undefined;
        yield* onNotification("turn/completed", { sessionId, turn: settled });
      }
      state.adoptingThread = undefined;
      return true;
    });

    const ensureNativeThread = Effect.fn("VibeAdapterV2.ensureThread")(function* (
      ensureInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput,
      adoption: ThreadAdoption,
    ) {
      const planMode = ensureInput.runtimePolicy.interactionMode === "plan";
      if (
        connection.closing ||
        (connection.planMode !== undefined && planMode !== connection.planMode)
      ) {
        if (!connection.closing && (state.activeTurn || state.startingRun || hasLiveChild())) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: VIBE_PROVIDER,
            detail: "Let active Vibe work finish before switching interaction mode.",
          });
        }
        yield* replaceConnection();
      }
      const agent = vibeAgentForRuntimeMode(
        ensureInput.runtimePolicy.runtimeMode,
        ensureInput.runtimePolicy.interactionMode,
      );
      const threadCwd = ensureInput.runtimePolicy.cwd ?? cwd;
      const checkout = yield* Effect.option(fileSystem.realPath(threadCwd));
      const nativeId = ensureInput.forceNewNativeThread
        ? undefined
        : (ensureInput.existingProviderThread?.nativeThreadRef?.nativeId ?? undefined);
      const mcpSession = yield* mcpSessions.read(ensureInput.threadId);
      // No `worktree`: T3 already owns the checkout, so Vibe runs in place at `cwd`. Vibe
      // rejects `worktree` on resume, and `existing` fails outside linked worktrees.
      const agentConfig = {
        mcpServers: planMode ? [] : vibeMcpServers(mcpSession),
        cwd: threadCwd,
        headless: true,
        trustWorkspace: false,
        ...agent,
      };
      const attached = connection;
      attached.planMode = planMode;
      const previousAttachment = attached.attachedSessionId;
      const previousUnreconciled = attached.unreconciledSessionId;
      const previousSessionId = previousAttachment ?? previousUnreconciled;
      attached.attachedSessionId = undefined;
      attached.unreconciledSessionId =
        nativeId === previousSessionId ? previousSessionId : undefined;
      const open = nativeId
        ? attached.client.sessionResume({ sessionId: nativeId, agentConfig, historyLimit: 500 })
        : attached.client.sessionStart({
            agentConfig,
            ...(ensureInput.title ? { title: ensureInput.title } : {}),
            ...(ensureInput.modelSelection.model
              ? {
                  model: resolveVibeModelId(ensureInput.modelSelection.model),
                  sessionOnly: true,
                }
              : {}),
            ...(getModelSelectionStringOptionValue(ensureInput.modelSelection, "thinking") !==
            undefined
              ? {
                  reasoningEffort: getModelSelectionStringOptionValue(
                    ensureInput.modelSelection,
                    "thinking",
                  ),
                }
              : {}),
          });
      const started = yield* open.pipe(
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () =>
            Effect.suspend(() => {
              adoption.unconfirmedOpen = "timeout";
              return Effect.fail(
                new VibeAppServerError.VibeAppServerProtocolError({
                  detail: "Timed out opening the Vibe session.",
                }),
              );
            }),
        }),
        Effect.tapError((cause) =>
          Effect.sync(() => {
            if (!unconfirmedRequest(cause)) {
              attached.attachedSessionId = previousAttachment;
              attached.unreconciledSessionId = previousUnreconciled;
            } else if (
              attached.unreconciledSessionId === undefined ||
              cause._tag !== "VibeAppServerProtocolError"
            ) {
              adoption.unconfirmedOpen ??= "unconfirmed";
            }
          }),
        ),
        Effect.tapError((cause) =>
          cause._tag === "VibeAppServerRequestError" && cause.code === "unauthorized"
            ? (options.onSessionAuthenticationRequired ?? Effect.void)
            : Effect.void,
        ),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            adoption.unconfirmedOpen = "interrupted";
          }),
        ),
        Effect.mapError((cause) => {
          const providerThread = ensureInput.existingProviderThread;
          if (
            nativeId !== undefined &&
            providerThread !== undefined &&
            cause._tag === "VibeAppServerRequestError" &&
            cause.code === "conflict" &&
            asRecord(asRecord(cause.cause)?.["data"])?.["harnessCode"] === "session_busy"
          ) {
            return new ProviderAdapter.ProviderAdapterThreadInUseError({
              driver: VIBE_PROVIDER,
              providerThreadId: providerThread.id,
              detail:
                "This conversation is open in another Vibe process. Close it there and retry.",
              cause,
            });
          }
          if (nativeId !== undefined && unconfirmedRequest(cause)) {
            return new ProviderAdapter.ProviderAdapterProtocolError({
              driver: VIBE_PROVIDER,
              detail: "Vibe did not confirm the session resume.",
              outcomeUnknown: true,
              cause,
            });
          }
          return protocolError(
            cause._tag === "VibeAppServerRequestError" && cause.code === "unauthorized"
              ? new VibeSignInRequiredError()
              : cause,
          );
        }),
      );
      const nativeThreadId = started.state.session.id;
      const sameNativeSession = nativeThreadId === sessionIdOf();
      // A same-session resume can settle the tracked turn even if adoption fails.
      attached.unreconciledSessionId = nativeId && sameNativeSession ? nativeThreadId : undefined;
      const initialSnapshot = {
        state: started.state,
        watermark: started.state.eventId ?? started.lastEventId,
      };
      if (attached.unreconciledSessionId !== undefined) {
        adoption.snapshot = initialSnapshot;
      }
      if (agent.autoApprove) {
        const effectiveRuntime = yield* attached.client
          .request("runtime/read", { sessionId: nativeThreadId })
          .pipe(Effect.timeoutOption("2 seconds"), Effect.orElseSucceed(Option.none));
        const runtime = asRecord(asRecord(Option.getOrUndefined(effectiveRuntime))?.["runtime"]);
        if (runtime?.["bypassToolPermissions"] !== true) {
          return yield* protocolError(new VibeFullAccessUnavailableError());
        }
      }
      const reportedCwd = started.state.session.cwd;
      const nativeCheckout =
        reportedCwd == null ? checkout : yield* Effect.option(fileSystem.realPath(reportedCwd));
      const fileToolCwd =
        Option.isSome(checkout) &&
        Option.isSome(nativeCheckout) &&
        checkout.value === nativeCheckout.value
          ? checkout.value
          : undefined;
      const updatedAt = yield* DateTime.now;
      const reconciled = yield* reconcileAdoptionHistory(
        nativeThreadId,
        initialSnapshot,
        adoption.notifications,
      );
      if (Option.isNone(reconciled)) {
        adoption.historyUnconfirmed = true;
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: VIBE_PROVIDER,
          detail: "Could not reconcile the resumed Vibe history.",
          outcomeUnknown: true,
        });
      }
      const { state: nativeState, watermark, covered } = reconciled.value;
      const nativeTurns = nativeState.turns ?? [];
      if (!sameNativeSession) {
        for (const requestId of state.callbackByRequest.keys()) {
          yield* cancelCallback(requestId, updatedAt);
        }
        state.activeTurn = undefined;
        state.recoveredStop = undefined;
        state.observedTurns.clear();
        state.turnOrdinals.clear();
        state.childSessions.clear();
        historyReloads.clear();
        state.deferredTerminal = undefined;
      }
      for (const turn of ensureInput.providerThreadTurns ?? []) {
        const id = turn.nativeTurnRef?.nativeId;
        if (id != null) state.turnOrdinals.set(id, turn.ordinal);
      }
      if (nativeState.childSessions !== undefined) {
        const reported = new Set(
          nativeState.childSessions.map((child) => str(asRecord(child)?.["id"])),
        );
        for (const id of state.childSessions.keys()) {
          if (reported.has(id)) continue;
          yield* recordChildSession({ id, status: { type: "closed" } });
          state.childSessions.delete(id);
        }
        for (const child of nativeState.childSessions) yield* recordChildSession(child);
      }
      const thread: OrchestrationV2ProviderThread = {
        ...(ensureInput.existingProviderThread ?? {
          id: idAllocator.derive.providerThread({
            driver: VIBE_PROVIDER,
            providerInstanceId: options.instanceId,
            nativeThreadId,
          }),
          driver: VIBE_PROVIDER,
          ownerNodeId: null,
          nativeConversationHeadRef: null,
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: updatedAt,
        }),
        providerInstanceId: options.instanceId,
        providerSessionId,
        appThreadId: ensureInput.threadId,
        nativeThreadRef: nativeRef(nativeThreadId),
        status: state.activeTurn ? "active" : "idle",
        updatedAt,
      };
      const runningTurn = nativeTurns.find((turn) => turn.status === "in_progress");
      const trackedTurnId = state.activeTurn?.nativeTurnId;
      let settledTurn = trackedTerminalTurn(nativeTurns);
      const settleTrackedTurn = Effect.suspend(() => {
        const turn = settledTurn;
        settledTurn = undefined;
        return turn
          ? onNotification("turn/completed", { sessionId: nativeThreadId, turn })
          : Effect.void;
      });
      // The open response's history and event watermark describe the same instant.
      const previousSnapshotEntries = new Map<string, Record<string, unknown> | undefined>();
      // The same live session has already supplied the pre-resume baseline for tracked entries.
      for (const [id, entry] of state.entries) {
        if (
          !sameNativeSession ||
          trackedTurnId === undefined ||
          entry["turnId"] !== trackedTurnId
        ) {
          forgetHistoryEntry(id);
        }
      }
      for (const item of nativeState.history ?? []) {
        const entry = asRecord(item);
        const entryId = str(entry?.["id"]);
        if (!entryId || !entry) continue;
        previousSnapshotEntries.set(entryId, state.entries.get(entryId));
        rememberHistoryEntry(entryId, entry, watermark);
      }
      state.thread = thread;
      state.planMode = planMode;
      yield* emit({
        type: "provider_thread.updated",
        driver: VIBE_PROVIDER,
        providerThread: thread,
      });
      const projectSnapshotEntries = Effect.fnUntraced(function* (nativeTurnId: string) {
        for (const [entryId, entry] of state.entries) {
          if (entry["turnId"] === nativeTurnId && previousSnapshotEntries.has(entryId)) {
            yield* projectHistoryEntry(entry, entryId, ensureInput.threadId, {
              previous: previousSnapshotEntries.get(entryId),
            });
          }
        }
      });
      if (trackedTurnId !== undefined) yield* projectSnapshotEntries(trackedTurnId);
      if (runningTurn) {
        yield* settleTrackedTurn;
        const persistedTurn = ensureInput.providerThreadTurns?.find(
          (turn) =>
            turn.providerThreadId === thread.id && turn.nativeTurnRef?.nativeId === runningTurn.id,
        );
        yield* onNotification(
          "turn/started",
          { sessionId: nativeThreadId, turn: runningTurn },
          persistedTurn,
        );
        if (runningTurn.id !== trackedTurnId) yield* projectSnapshotEntries(runningTurn.id);
      }
      let replayed = 0;
      for (const event of adoption.notifications) {
        if (settledTurn && event.startedTurnId && event.startedTurnId !== settledTurn.id) {
          yield* settleTrackedTurn;
        }
        if (!covered.has(event)) yield* event.replay;
        replayed++;
      }
      if (settledTurn) {
        yield* settleTrackedTurn;
        // Settling the snapshot can suspend while the reader buffers more events.
        for (; replayed < adoption.notifications.length; replayed++) {
          const event = adoption.notifications[replayed]!;
          if (!covered.has(event)) yield* event.replay;
        }
      }
      attached.attachedSessionId = nativeThreadId;
      attached.fileToolCwd = fileToolCwd;
      attached.unreconciledSessionId = undefined;
      state.adoptingThread = undefined;
      if (options.onSessionAttached !== undefined) {
        yield* options
          .onSessionAttached(attached.client, () =>
            attached.closing ? undefined : attached.attachedSessionId,
          )
          .pipe(Effect.provideService(Scope.Scope, attached.scope));
      }
      return state.thread ?? thread;
    });

    const turnInputLock = yield* Semaphore.make(1);

    const adoptThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"] = (
      ensureInput,
    ) =>
      Effect.suspend(() => {
        const adoption: ThreadAdoption = { notifications: [] };
        state.adoptingThread = adoption.notifications;
        return ensureNativeThread(ensureInput, adoption).pipe(
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void;
            return Effect.gen(function* () {
              if (connection.attachedSessionId !== undefined) {
                for (const event of adoption.notifications) yield* event.replay;
                state.adoptingThread = undefined;
                return;
              }
              const sessionId = connection.unreconciledSessionId;
              const recovered =
                !adoption.historyUnconfirmed &&
                (sessionId === undefined || (yield* recoverFailedAdoption(sessionId, adoption)));
              state.adoptingThread = undefined;
              const outcomes = yield* Effect.forEach(
                adoption.notifications,
                (event) => event.cancel ?? Effect.succeed(true),
                { concurrency: "unbounded" },
              );
              const unresolvedOpen =
                adoption.unconfirmedOpen !== undefined &&
                (sessionId === undefined ||
                  state.activeTurn !== undefined ||
                  state.startingRun !== undefined);
              if (!recovered || unresolvedOpen || outcomes.some((settled) => !settled)) {
                yield* retireConnection(connection);
                yield* Deferred.fail(
                  termination,
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: VIBE_PROVIDER,
                    detail: !recovered
                      ? "Could not reconcile final output from the Vibe session."
                      : unresolvedOpen
                        ? adoption.unconfirmedOpen === "timeout"
                          ? "Timed out recovering the Vibe session."
                          : adoption.unconfirmedOpen === "interrupted"
                            ? "Could not recover the Vibe session after an interrupted open."
                            : "Could not confirm the Vibe session opened."
                        : "Could not cancel a pending Vibe callback during session recovery.",
                  }),
                );
              }
            });
          }),
          Effect.ensuring(
            Effect.sync(() => {
              state.adoptingThread = undefined;
            }),
          ),
        );
      });

    const ensureThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["ensureThread"] = (input) =>
      turnInputLock.withPermits(1)(adoptThread(input));

    const prepareTurnMessage = Effect.fn("VibeAdapterV2.prepareTurnMessage")(function* (
      text: string,
      attachments: ReadonlyArray<ChatAttachment>,
    ) {
      const images = yield* readVibeImageAttachments(attachments, host.resolveAttachmentPath).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      const message = yield* providerMessageTextWithAttachmentPaths({
        text,
        attachments,
        includeAttachmentPath: (attachment) => !isProviderNativeImageAttachment(attachment),
        resolveAttachmentPath: host.resolveAttachmentPath,
        resolveExtractedTextPath: host.resolveExtractedTextPath,
      });
      return { text: message, images };
    });

    const startTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["startTurn"] = Effect.fn(
      "VibeAdapterV2.startTurn",
    )(function* (turnInput) {
      if (
        connection.attachedSessionId === undefined ||
        (turnInput.runtimePolicy.interactionMode === "plan") !== state.planMode
      ) {
        yield* adoptThread({
          threadId: turnInput.threadId,
          existingProviderThread: turnInput.providerThread,
          runtimePolicy: turnInput.runtimePolicy,
          modelSelection: turnInput.modelSelection,
        });
      }
      if (state.activeTurn || state.startingRun) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: VIBE_PROVIDER,
          detail: "Wait for the active Vibe turn to finish before starting another.",
        });
      }
      const nativeSessionId = connection.attachedSessionId;
      if (nativeSessionId === undefined) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: VIBE_PROVIDER,
          detail: "No Mistral Vibe session owns this thread.",
        });
      }
      const message = yield* prepareTurnMessage(
        turnInput.resume ? ProviderAdapter.RESUME_PROMPT : turnInput.message.text,
        turnInput.message.attachments,
      );
      const modelAlias = resolveVibeModelId(turnInput.modelSelection.model);
      const modelWriteRejected = (cause: unknown) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: VIBE_PROVIDER,
          threadId: turnInput.threadId,
          providerThreadId: turnInput.providerThread.id,
          runId: turnInput.runId,
          cause: vibeModelWriteError(modelAlias, cause),
        });
      const modelWrite = yield* connection.client
        .configModelWrite({
          sessionId: nativeSessionId,
          modelAlias,
          reasoningEffort: getModelSelectionStringOptionValue(turnInput.modelSelection, "thinking"),
          sessionOnly: true,
        })
        .pipe(Effect.timeout("10 seconds"), Effect.mapError(modelWriteRejected));
      if (modelWrite.rejected || modelWrite.failures?.length) {
        return yield* modelWriteRejected(modelWrite);
      }
      const mcpSession = yield* mcpSessions.read(turnInput.threadId);
      const hasDeviceTools = !state.planMode && mcpSession?.capabilities?.has("device") === true;
      const promptText = t3OrchestrationPrompt({
        prompt: message.text,
        hasT3Mcp: !state.planMode && mcpSession !== undefined,
        hasDeviceTools,
        orchestrationDelivered: state.instructionsDelivered.orchestration,
        deviceInstructionsDelivered: state.instructionsDelivered.device,
        providerInstructions: PULL_REQUEST_LINKING_INSTRUCTIONS,
        providerInstructionsDelivered: state.instructionsDelivered.orchestration,
      });
      const startingRun = {
        runId: turnInput.runId,
        runAttemptId: turnInput.attemptId,
        rootNodeId: turnInput.rootNodeId,
        ordinal: turnInput.runOrdinal,
        providerTurnOrdinal: turnInput.providerTurnOrdinal,
      } satisfies RunIdentity;
      state.startingRun = startingRun;
      const startingConnection = connection;
      const retireUnconfirmedStart = (error: ProviderAdapter.ProviderAdapterProtocolError) =>
        retireConnection(startingConnection).pipe(
          Effect.andThen(Deferred.fail(termination, error)),
        );
      const turn = yield* startingConnection.client
        .turnStart({
          sessionId: nativeSessionId,
          clientUserMessageId: turnInput.message.messageId,
          ...(turnInput.resume ? { userDisplayContent: VIBE_RESUME_DISPLAY_CONTENT } : {}),
          message: [{ type: "text", text: promptText }, ...message.images],
        })
        .pipe(
          Effect.map(({ turn }) => turn),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(
                new VibeAppServerError.VibeAppServerProtocolError({
                  detail: "Timed out waiting for Vibe to start the turn.",
                }),
              ),
          }),
          Effect.catch((cause) =>
            Effect.suspend(() => {
              if (!unconfirmedRequest(cause)) return Effect.fail(protocolError(cause));
              if (state.startingRun !== startingRun) return Effect.undefined;
              const failure = unconfirmedStart(cause);
              return retireUnconfirmedStart(failure).pipe(Effect.andThen(Effect.fail(failure)));
            }),
          ),
          Effect.onInterrupt(() =>
            Effect.suspend(() =>
              state.startingRun === startingRun
                ? retireUnconfirmedStart(unconfirmedStart())
                : Effect.void,
            ),
          ),
          Effect.onError(() =>
            Effect.sync(() => {
              if (state.startingRun === startingRun) state.startingRun = undefined;
            }),
          ),
        );
      if (turn !== undefined) {
        yield* onNotification("turn/started", { sessionId: nativeSessionId, turn });
      }
      if (!state.planMode && mcpSession !== undefined) {
        state.instructionsDelivered = {
          orchestration: true,
          device: state.instructionsDelivered.device || hasDeviceTools,
        };
      }
    }, turnInputLock.withPermits(1));

    const steerTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"] = Effect.fn(
      "VibeAdapterV2.steerTurn",
    )(function* (steerInput) {
      const nativeSessionId = sessionIdOf();
      if (!nativeSessionId || !state.activeTurn) {
        return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
          driver: VIBE_PROVIDER,
          providerThreadId: steerInput.providerThread.id,
        });
      }
      const activeTurn = state.activeTurn;
      if (activeTurn.providerTurn.id !== steerInput.providerTurnId) {
        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
          driver: VIBE_PROVIDER,
          detail: "The Vibe turn to steer is no longer active.",
        });
      }
      const message = yield* prepareTurnMessage(
        steerInput.message.text,
        steerInput.message.attachments,
      );
      yield* connection.client
        .turnSteer({
          sessionId: nativeSessionId,
          clientUserMessageId: steerInput.message.messageId,
          expectedTurnId: activeTurn.nativeTurnId,
          message: [{ type: "text", text: message.text }, ...message.images],
        })
        .pipe(
          Effect.mapError((cause) =>
            unconfirmedRequest(cause)
              ? new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: VIBE_PROVIDER,
                  detail: "Vibe did not confirm the steering message.",
                  outcomeUnknown: true,
                  cause,
                })
              : protocolError(cause),
          ),
          Effect.timeoutOrElse({
            duration: "10 seconds",
            orElse: () =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: VIBE_PROVIDER,
                  detail: "Vibe did not confirm the steering message.",
                  outcomeUnknown: true,
                }),
              ),
          }),
        );
    });

    const interruptTurn: ProviderAdapter.ProviderAdapterV2SessionRuntime["interruptTurn"] =
      Effect.fn("VibeAdapterV2.interruptTurn")(function* (interruptInput) {
        const nativeSessionId = sessionIdOf();
        if (!nativeSessionId) {
          return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
            driver: VIBE_PROVIDER,
          });
        }
        const activeTurn = state.activeTurn;
        if (activeTurn && activeTurn.providerTurn.id !== interruptInput.providerTurnId) {
          if (interruptInput.requestRuntimeRestart) return;
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: VIBE_PROVIDER,
            detail: "The Vibe turn to stop is no longer active.",
          });
        }
        const recorded = interruptInput.providerTurn;
        const recordedNativeTurnId = recorded?.nativeTurnRef?.nativeId;
        let recovered: typeof state.activeTurn;
        if (!activeTurn) {
          if (
            state.startingRun ||
            connection.attachedSessionId !== nativeSessionId ||
            interruptInput.providerThread.nativeThreadRef?.nativeId !== nativeSessionId ||
            recorded?.id !== interruptInput.providerTurnId ||
            recorded.status !== "running" ||
            recorded.providerThreadId !== state.thread?.id ||
            recorded.nativeTurnRef?.driver !== VIBE_PROVIDER ||
            recorded.nativeTurnRef.strength !== "strong" ||
            recordedNativeTurnId == null ||
            state.observedTurns.has(recordedNativeTurnId)
          )
            return;
          recovered = {
            nativeTurnId: recordedNativeTurnId,
            providerTurn: recorded,
            runOrdinal: state.thread.lastRunOrdinal ?? recorded.ordinal,
            run: undefined,
          };
          state.recoveredStop = recovered;
        }
        const target = activeTurn ?? recovered;
        if (!target) return;
        const timeoutMs = 10_000;
        const unconfirmedStop = () =>
          new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
            driver: VIBE_PROVIDER,
            providerThreadId: interruptInput.providerThread.id,
            providerTurnId: interruptInput.providerTurnId,
            timeoutMs,
          });
        const attached = connection;
        yield* attached.client
          .turnInterrupt({
            sessionId: nativeSessionId,
            expectedTurnId: target.nativeTurnId,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.sync(() => {
                if (!unconfirmedRequest(cause) && recovered && state.recoveredStop === recovered) {
                  state.recoveredStop = undefined;
                }
              }),
            ),
            Effect.mapError((cause) =>
              unconfirmedRequest(cause) ? unconfirmedStop() : protocolError(cause),
            ),
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => Effect.fail(unconfirmedStop()),
            }),
          );
        if (!recovered || state.recoveredStop !== recovered) return;
        const recent = yield* attached.client
          .sessionRead({ sessionId: nativeSessionId, history: null, turns: { limit: 1 } })
          .pipe(Effect.timeoutOption("2 seconds"), Effect.orElseSucceed(Option.none));
        if (state.recoveredStop !== recovered) return;
        if (
          Option.isNone(recent) ||
          recent.value.state.session.id !== nativeSessionId ||
          recent.value.state.turns == null
        ) {
          return yield* unconfirmedStop();
        }
        const saved = recent.value.state.turns.find((turn) => turn.id === recovered.nativeTurnId);
        if (saved?.status === "in_progress") {
          if (!state.activeTurn) {
            state.activeTurn = recovered;
            state.recoveredStop = undefined;
            state.observedTurns.set(recovered.nativeTurnId, {
              turn: recovered.providerTurn,
              run: recovered.run,
            });
          }
          return;
        }
        yield* onNotification("turn/interrupted", {
          sessionId: nativeSessionId,
          turn: saved ?? { id: recovered.nativeTurnId, status: "interrupted" },
        });
      });

    const respondToRuntimeRequest: ProviderAdapter.ProviderAdapterV2SessionRuntime["respondToRuntimeRequest"] =
      Effect.fn("VibeAdapterV2.respondToRuntimeRequest")(function* (responseInput) {
        const nativeSessionId = sessionIdOf();
        if (!nativeSessionId) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: VIBE_PROVIDER,
            detail: "No Mistral Vibe session owns this runtime request.",
          });
        }
        const pending = state.callbackByRequest.get(responseInput.requestId);
        if (!pending || state.respondingCallbacks.has(responseInput.requestId)) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: VIBE_PROVIDER,
            detail: "The Vibe runtime request is no longer pending.",
          });
        }
        const { callbackId, sessionId, runtimeRequest } = pending;
        const requestKind = runtimeRequest.kind;
        // An answer-only response (no decision) on a user_input callback must still deliver the
        // answers; defaulting to cancel here would discard them.
        const decision =
          responseInput.decision ?? (requestKind === "user_input" ? undefined : "cancel");
        if (
          pending.turnItem.type === "approval_request" &&
          pending.turnItem.options !== undefined &&
          !pending.turnItem.options.some((option) => option.decision === decision)
        ) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver: VIBE_PROVIDER,
            detail: "Vibe did not offer this approval response.",
          });
        }
        // vibe-app-server CallbackOutput contract: approvals and user input have distinct envelopes.
        const output =
          requestKind === "user_input"
            ? vibeQuestionResult(
                pending.turnItem.type === "user_input_request" ? pending.turnItem.questions : [],
                responseInput.answers ?? {},
                decision === "cancel",
              )
            : {
                type: "approval" as const,
                decision: {
                  type: (decision === "accept"
                    ? "approve"
                    : decision === "acceptForSession"
                      ? "approve_for_session"
                      : decision === "acceptAlways"
                        ? "approve_permanently"
                        : decision === "decline"
                          ? "deny"
                          : "cancel_turn") as string,
                },
                ...(responseInput.feedback ? { feedback: responseInput.feedback } : {}),
              };
        state.respondingCallbacks.add(responseInput.requestId);
        yield* Effect.gen(function* () {
          yield* connection.client
            .callbackResult({
              sessionId,
              callbackId,
              result: output,
            })
            .pipe(Effect.timeout("15 seconds"), Effect.mapError(protocolError));
          const resolvedAt = yield* DateTime.now;
          yield* emit({
            type: "turn_item.updated",
            driver: VIBE_PROVIDER,
            turnItem: {
              ...pending.turnItem,
              status: decision === "cancel" ? "cancelled" : "completed",
              completedAt: resolvedAt,
              updatedAt: resolvedAt,
            },
          });
          yield* emit({
            type: "runtime_request.updated",
            driver: VIBE_PROVIDER,
            runtimeRequest: {
              ...runtimeRequest,
              status: "resolved",
              resolvedAt,
              decision,
              ...(responseInput.answers ? { answers: responseInput.answers } : {}),
            } satisfies OrchestrationV2RuntimeRequest,
          });
          state.callbackByRequest.delete(responseInput.requestId);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              state.respondingCallbacks.delete(responseInput.requestId);
              if (state.childSessions.get(sessionId) === false) {
                yield* cancelCallback(responseInput.requestId, yield* DateTime.now);
              }
              const deferred = state.deferredTerminal;
              state.deferredTerminal = undefined;
              if (deferred) yield* onNotification(deferred.method, deferred.params);
            }),
          ),
        );
      }, turnInputLock.withPermits(1));

    const buildThreadSnapshot = Effect.fn("VibeAdapterV2.buildThreadSnapshot")(function* (
      providerThread: OrchestrationV2ProviderThread,
      historyEntries: ReadonlyArray<Record<string, unknown>>,
    ) {
      const now = yield* DateTime.now;
      const messages: OrchestrationV2ConversationMessage[] = [];
      for (const entry of historyEntries) {
        const role = entry["role"];
        if (entry["type"] !== "message" || (role !== "user" && role !== "assistant")) continue;
        const display = asRecord(entry["userDisplayContent"]);
        if (
          role === "user" &&
          display?.["host"] === VIBE_RESUME_DISPLAY_CONTENT.host &&
          Array.isArray(display["content"]) &&
          asRecord(display["content"][0])?.["type"] === VIBE_RESUME_DISPLAY_CONTENT.content[0]?.type
        )
          continue;
        const text =
          role === "user" ? stripT3PromptInstructions(entryText(entry)) : entryText(entry);
        if (!text) continue;
        const nativeItemId = str(entry["id"]) ?? `entry-${messages.length}`;
        const createdAt = entryTime(entry, "createdAt") ?? now;
        messages.push({
          createdBy: role === "user" ? "user" : "agent",
          creationSource: "provider",
          id: idAllocator.derive.messageFromProviderItem({
            driver: VIBE_PROVIDER,
            providerThreadId: providerThread.id,
            nativeItemId,
          }),
          threadId: input.threadId,
          runId: null,
          nodeId: null,
          role,
          text,
          attachments: [],
          streaming: false,
          createdAt,
          updatedAt: entryTime(entry, "updatedAt") ?? createdAt,
        });
      }
      return {
        providerThread,
        messages,
        runtimeRequests: [],
      } satisfies ProviderAdapter.ProviderAdapterV2ThreadSnapshot;
    });

    const readThreadSnapshot = Effect.fn("VibeAdapterV2.readThreadSnapshot")(function* (
      snapshotInput: ProviderAdapter.ProviderAdapterV2ReadThreadSnapshotInput,
    ) {
      const nativeSessionId = snapshotInput.providerThread.nativeThreadRef?.nativeId;
      if (!nativeSessionId) {
        return yield* new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
          driver: VIBE_PROVIDER,
          providerThreadId: snapshotInput.providerThread.id,
        });
      }
      const historyEntries = yield* readAllHistoryEntries(nativeSessionId);
      return yield* buildThreadSnapshot(snapshotInput.providerThread, historyEntries);
    });

    const rollbackThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["rollbackThread"] =
      Effect.fn("VibeAdapterV2.rollbackThread")(function* (rollbackInput) {
        const nativeSessionId = rollbackInput.providerThread.nativeThreadRef?.nativeId;
        if (!nativeSessionId) {
          return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
          });
        }
        const target = rollbackInput.target;
        const targetTurnId =
          target.type === "provider_turn" ? target.providerTurn.nativeTurnRef?.nativeId : undefined;
        if (target.type === "provider_turn" && !targetTurnId) {
          return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
            checkpointId: rollbackInput.target.checkpointId,
          });
        }
        if (connection.attachedSessionId !== nativeSessionId) {
          yield* adoptThread({
            threadId: input.threadId,
            existingProviderThread: rollbackInput.providerThread,
            providerThreadTurns: rollbackInput.providerThreadTurns,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
          }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterRollbackThreadError({
                  driver: VIBE_PROVIDER,
                  providerThreadId: rollbackInput.providerThread.id,
                  checkpointId: rollbackInput.target.checkpointId,
                  cause,
                }),
            ),
          );
        }
        const historyEntries = yield* readAllHistoryEntries(nativeSessionId);
        const targetIndex =
          targetTurnId === undefined
            ? -1
            : historyEntries.findIndex(
                (entry) => str(entry["turnId"]) === targetTurnId && str(entry["role"]) === "user",
              );
        if (targetTurnId !== undefined && targetIndex < 0) {
          return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
            checkpointId: rollbackInput.target.checkpointId,
          });
        }
        // Native rewind drops its anchor. At thread start the first user input is the anchor.
        const nextInput = historyEntries.findIndex(
          (entry, index) =>
            index > targetIndex &&
            str(entry["role"]) === "user" &&
            (targetTurnId === undefined || str(entry["turnId"]) !== targetTurnId),
        );
        const anchor = nextInput < 0 ? historyEntries.length : nextInput;
        if (
          target.type === "thread_start" &&
          nextInput < 0 &&
          historyEntries.some((entry) => str(entry["role"]) !== "system")
        ) {
          return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
            checkpointId: target.checkpointId,
          });
        }
        const rollbackError = (cause: unknown) =>
          new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
            checkpointId: target.checkpointId,
            cause,
          });
        const rewind =
          nextInput < 0
            ? undefined
            : yield* connection.client
                .request("session/rewind", {
                  sessionId: nativeSessionId,
                  entryId: str(historyEntries[anchor]?.["id"]),
                  inplace: true,
                })
                .pipe(Effect.timeoutOption("30 seconds"), Effect.result);
        if (rewind?._tag === "Failure" && !unconfirmedRequest(rewind.failure)) {
          return yield* rollbackError(rewind.failure);
        }
        const receipt = rewind?._tag === "Success" ? rewind.success : Option.none();
        const nativeState = decodeNativeSessionState(
          asRecord(Option.getOrUndefined(receipt))?.["state"],
        ).pipe(Option.filter(({ session }) => session.id === nativeSessionId));
        let retainedHistory = historyEntries.slice(0, anchor);
        if (rewind !== undefined && Option.isNone(nativeState)) {
          // A missing or malformed acknowledgement does not tell us whether Vibe removed the anchor.
          if (rewind._tag === "Failure") {
            yield* retireConnection(connection);
          }
          const recovery = yield* (
            rewind._tag === "Failure"
              ? Effect.scoped(
                  spawnClient().pipe(
                    Effect.flatMap((client) => readAllHistoryEntries(nativeSessionId, client)),
                  ),
                )
              : readAllHistoryEntries(nativeSessionId)
          ).pipe(Effect.result);
          const actual = recovery._tag === "Success" ? recovery.success : undefined;
          const matches =
            actual?.length === retainedHistory.length &&
            actual.every((entry, index) => {
              const id = str(entry["id"]);
              return id !== undefined && id === str(retainedHistory[index]?.["id"]);
            });
          if (!matches) {
            const failure = new ProviderAdapter.ProviderAdapterProtocolError({
              driver: VIBE_PROVIDER,
              detail: "Could not confirm the Vibe rewind after losing its reply.",
              ...(recovery._tag === "Failure" ? { cause: recovery.failure } : {}),
            });
            if (!connection.closing) yield* retireConnection(connection);
            yield* Deferred.fail(termination, failure);
            return yield* rollbackError(failure);
          }
          retainedHistory = actual;
          if (rewind._tag === "Failure") {
            yield* Deferred.fail(termination, protocolError(rewind.failure));
          }
        }
        if (nativeSessionId === sessionIdOf()) {
          if (nextInput >= 0) {
            state.instructionsDelivered = { orchestration: false, device: false };
          }
          const retainedIds = retainedTurnIds(
            retainedHistory,
            Option.getOrUndefined(nativeState)?.turns ?? [],
          );
          const persistedOrdinals = new Map(
            rollbackInput.providerThreadTurns.map((turn) => [
              turn.nativeTurnRef?.nativeId,
              turn.ordinal,
            ]),
          );
          state.turnOrdinals = new Map(
            retainedIds.map((id, index) => [
              id,
              state.observedTurns.get(id)?.turn.ordinal ??
                persistedOrdinals.get(id) ??
                state.turnOrdinals.get(id) ??
                index + 1,
            ]),
          );
          state.entries.clear();
          state.openEntries.clear();
          state.historyEventIds.clear();
          state.settledEntries.clear();
          historyReloads.clear();
          for (const entry of retainedHistory) {
            const id = str(entry["id"]);
            if (id) rememberHistoryEntry(id, entry);
          }
          for (const nativeTurnId of state.observedTurns.keys()) {
            if (!state.turnOrdinals.has(nativeTurnId)) state.observedTurns.delete(nativeTurnId);
          }
        }
        return yield* buildThreadSnapshot(rollbackInput.providerThread, retainedHistory);
      }, turnInputLock.withPermits(1));

    const forkThread: ProviderAdapter.ProviderAdapterV2SessionRuntime["forkThread"] = (forkInput) =>
      Effect.fail(
        new ProviderAdapter.ProviderAdapterForkThreadError({
          driver: VIBE_PROVIDER,
          providerThreadId: forkInput.sourceProviderThread.id,
          cause: "Vibe forks go through T3's context handoff.",
        }),
      );

    return {
      instanceId: options.instanceId,
      driver: VIBE_PROVIDER,
      providerSessionId,
      providerSession: state.session,
      // Fail the event stream when the app-server process dies so pumps don't wait forever.
      events: Stream.merge(
        Stream.fromPubSub(events),
        Stream.fromEffect(Deferred.await(termination)),
      ),
      ensureThread,
      resumeThread: (resumeInput) =>
        ensureThread({
          threadId: resumeInput.threadId ?? input.threadId,
          modelSelection: resumeInput.modelSelection ?? input.modelSelection,
          runtimePolicy: resumeInput.runtimePolicy ?? input.runtimePolicy,
          providerSessionId,
          existingProviderThread: resumeInput.providerThread,
          ...(resumeInput.providerThreadTurns === undefined
            ? {}
            : { providerThreadTurns: resumeInput.providerThreadTurns }),
        }),
      startTurn,
      resumeTurn: (resumeInput) => startTurn(ProviderAdapter.resumeTurnInput(resumeInput)),
      steerTurn,
      interruptTurn,
      hasPendingBackgroundWork: Effect.sync(() => !connection.closing && hasLiveChild()),
      backgroundTasksEndWithProcess: true,
      respondToRuntimeRequest,
      readThreadSnapshot,
      rollbackMutatesNativeThreadInPlace: true,
      rollbackThread,
      forkThread,
    } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver: VIBE_PROVIDER,
    getCapabilities: Effect.fn("VibeAdapterV2.getCapabilities")(function () {
      return Effect.succeed(VibeProviderCapabilitiesV2);
    }),
    planSelectionTransition: Effect.fn("VibeAdapterV2.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("VibeAdapterV2.openSession")(function* (input) {
      return yield* Effect.provideService(
        Effect.provideService(
          Effect.provideService(
            openSessionInner(input),
            ChildProcessSpawner.ChildProcessSpawner,
            spawner,
          ),
          FileSystem.FileSystem,
          fileSystem,
        ),
        Path.Path,
        path,
      );
    }),
  });
});

export type VibeAdapterV2Env =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
