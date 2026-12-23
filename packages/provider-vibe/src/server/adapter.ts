import {
  NodeId,
  ProviderInstanceId,
  RunId,
  RunAttemptId,
  RuntimeRequestId,
  type AgentFeedbackMode,
  type ChatAttachment,
  type ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  refuseVibeCallback,
  vibeApprovalResult,
  vibeCallback,
  vibeQuestionResult,
} from "./callbacks.ts";
import type { VibeSettings } from "../settings.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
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
import {
  makeLatestPromptSampler,
  offerablePromptSuggestion,
} from "@t3tools/provider-core/server/promptSuggestion";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { withAgentDeviceEnvironment } from "@t3tools/provider-core/server/mcpSession";
import { t3OrchestrationPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  applyVibeHistoryPatch,
  stripT3PromptInstructions,
  vibeMcpServers,
  VIBE_PROVIDER,
  VibeFullAccessUnavailableError,
  VibeSignInRequiredError,
  isVibeFileTool,
  readVibeImageAttachments,
  serveVibeFileTool,
  spawnVibeAppServer,
  resolveVibeModelId,
  vibeAgentForRuntimeMode,
  vibeModelPickError,
} from "./appServerSupport.ts";
import { VibeProviderCapabilities } from "./capabilities.ts";
import { vibeEffectSettled, vibeHistoryTurnItem } from "./historyItems.ts";
import { asRecord, entryText, nonEmpty } from "./record.ts";

// Resume needs a visible native user entry as a rewind anchor. The display
// annotation lets T3 omit that synthetic entry from its conversation.
const VIBE_RESUME_DISPLAY_CONTENT = {
  version: "1",
  host: "t3-code",
  content: [{ type: "resume" }],
};

export interface VibeAdapterOptions {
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

type VibeClient = VibeAppServer.VibeAppServerClient;

const nativeRef = (nativeId: string) => ({
  driver: VIBE_PROVIDER,
  nativeId,
  strength: "strong" as const,
});

const entryTime = (
  entry: Record<string, unknown>,
  key: "createdAt" | "updatedAt" | "startedAt" | "completedAt",
) => {
  const millis = entry[key];
  return typeof millis === "number" ? Option.getOrNull(DateTime.make(millis)) : null;
};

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
  const exception = nonEmpty(details?.["exceptionType"]);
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
  const httpStatus = details?.["httpStatus"];
  const unavailable = typeof httpStatus === "number" && httpStatus >= 500;
  return makeProviderFailure({
    message: rateLimited
      ? "Vibe usage limit reached."
      : unavailable
        ? `Mistral's API is unavailable (HTTP ${httpStatus}). Try again later.`
        : "Vibe turn failed.",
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
  readonly model: string;
}

interface VibeConnection {
  readonly client: VibeClient;
  readonly scope: Scope.Closeable;
  closing: boolean;
  attachedSessionId: string | undefined;
  unreconciledSessionId: string | undefined;
  fileToolCwd: string | undefined;
}

const isTurnTerminalNotification = (method: string) =>
  method === "turn/completed" || method === "turn/interrupted" || method === "turn/failed";

const unconfirmedRequest = (cause: VibeAppServerError.VibeAppServerError) =>
  cause._tag !== "VibeAppServerRequestError" || cause.code === "terminated";

const isCallbackClosed = (cause: VibeAppServerError.VibeAppServerError) =>
  cause._tag === "VibeAppServerRequestError" && cause.code === "callback_closed";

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

const adapterError = (
  detail: string,
  extra?: { readonly cause?: unknown; readonly outcomeUnknown?: true },
) => new ProviderAdapter.ProviderAdapterProtocolError({ driver: VIBE_PROVIDER, detail, ...extra });

// Fixed detail only: raw server text stays in `cause` and must not reach the UI.
const protocolError = (cause: unknown) =>
  adapterError("Vibe app-server request failed.", { cause });

const planModeUnsupported = () => adapterError("Mistral Vibe does not support dedicated Plan mode");

/** The request may have reached Vibe, so it must not be sent again. */
const unconfirmed = (detail: string, cause?: unknown) =>
  adapterError(detail, { outcomeUnknown: true, ...(cause === undefined ? {} : { cause }) });

const unconfirmedStart = (cause?: VibeAppServerError.VibeAppServerError) =>
  unconfirmed("Vibe did not confirm the turn start", cause);

interface AdoptionEvent {
  readonly replay: Effect.Effect<void, ProviderAdapter.ProviderAdapterProtocolError>;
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
  thread: OrchestrationV2ProviderThread | undefined;
  activeTurn:
    | {
        readonly providerTurn: OrchestrationV2ProviderTurn;
        readonly nativeTurnId: string;
        readonly run: RunIdentity | undefined;
        readonly runOrdinal: number;
        readonly input?: ProviderAdapter.ProviderAdapterTurnInput;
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
  startingInput: ProviderAdapter.ProviderAdapterTurnInput | undefined;
  adoptingThread: AdoptionEvent[] | undefined;
  /** History entries by native id, so `history/entryUpdated` patches can be applied. */
  entries: Map<string, Record<string, unknown>>;
  historyEventIds: Map<string, number>;
  settledEntries: Set<string>;
  manualCompactions: Map<
    string,
    { readonly itemNativeId: string; readonly summary?: string | undefined }
  >;
  /** Terminals held back while a steer, callback reply or history reload is in flight, by native turn id. */
  deferredTerminals: Map<
    string,
    {
      readonly method: string;
      readonly params: unknown;
      readonly turn: NonNullable<AdapterState["activeTurn"]>;
    }
  >;
  steering: number;
  /** T3 instructions ride on the prompt, so send each block once per app-server session. */
  instructionsDelivered: {
    orchestration: boolean;
    device: boolean;
    browser: boolean;
    runtime?: string;
  };
  /** Resumed turns carry no feedback mode, so they reuse the last one sent. */
  agentFeedback: AgentFeedbackMode;
  /** Maps a T3 runtime-request id to the native callback id answered via `callback/result`. */
  callbackByRequest: Map<
    RuntimeRequestId,
    {
      readonly callbackId: string;
      readonly sessionId: string;
      /** An answer is on its way to Vibe. */
      responding: boolean;
      readonly runtimeRequest: OrchestrationV2RuntimeRequest;
      readonly turnItem: Extract<
        OrchestrationV2TurnItem,
        { type: "user_input_request" | "approval_request" }
      >;
    }
  >;
}

export const makeVibeAdapter = Effect.fn("makeVibeAdapter")(function* (
  options: VibeAdapterOptions,
) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const random = yield* SecureRandom.SecureRandom;

  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

  const openSession = Effect.fn("VibeAdapter.openSession")(function* (
    input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  ) {
    if (input.runtimePolicy.interactionMode === "plan") return yield* planModeUnsupported();
    const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
    const environment = withAgentDeviceEnvironment(
      // Lets tools run from the agent's shell find their T3 thread, as Claude and Codex do.
      {
        ...options.environment,
        ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),
        T3CODE_THREAD_ID: input.threadId,
      },
      yield* mcpSessions.read(input.threadId),
    );
    const sessionScope = yield* Scope.Scope;
    const termination = yield* Deferred.make<never, ProviderAdapter.ProviderAdapterProtocolError>();

    const spawnClient = Effect.fn("VibeAdapter.spawnClient")(function* () {
      const { client } = yield* spawnVibeAppServer({
        settings: options.settings,
        cwd,
        environment,
        clientName: "t3-code",
        capabilities: {
          callbackKinds: ["approval", "user_input"],
          clientTools: ["filesystem/read", "filesystem/write"],
        },
      }).pipe(
        Effect.timeout("30 seconds"),
        Effect.mapError(protocolError),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return client;
    });

    const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
    const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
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

    const findCallback = (callbackId: unknown, sessionId: unknown) =>
      [...state.callbackByRequest].find(
        ([, pending]) =>
          pending.callbackId === callbackId &&
          (sessionId === undefined || sessionId === pending.sessionId),
      );

    const forgetHistoryEntry = (id: string) => {
      state.entries.delete(id);
      state.historyEventIds.delete(id);
      state.settledEntries.delete(id);
    };

    const rememberHistoryEntry = (id: string, entry: Record<string, unknown>, eventId?: number) => {
      state.entries.set(id, entry);
      if (eventId !== undefined) state.historyEventIds.set(id, eventId);
      state.settledEntries.delete(id);
      if (isOpenHistoryEntry(entry)) return;
      state.settledEntries.add(id);
      if (state.settledEntries.size > MAX_SETTLED_HISTORY_ENTRIES) {
        forgetHistoryEntry(state.settledEntries.values().next().value!);
      }
    };

    const projectHistoryEntry = Effect.fnUntraced(function* (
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
        const pending =
          status === "expired" || status === "cancelled"
            ? findCallback(entry["callbackId"], entry["sessionId"])
            : undefined;
        if (pending) {
          yield* cancelCallback(pending[0], entryTime(entry, "updatedAt") ?? (yield* DateTime.now));
        }
        return;
      }
      const nativeTurnId = nonEmpty(entry["turnId"]);
      const observed =
        nativeTurnId === undefined ? undefined : state.observedTurns.get(nativeTurnId);
      const attribution = {
        runId: observed?.run?.runId ?? null,
        nodeId: observed?.turn.nodeId ?? null,
        providerTurnId: observed?.turn.id ?? null,
      };
      const streaming = entry["generationStatus"] === "in_progress";
      const manualCompaction =
        entry["type"] === "checkpoint" &&
        entry["kind"] === "compaction" &&
        nativeTurnId !== undefined
          ? state.manualCompactions.get(nativeTurnId)
          : undefined;
      const itemIdentity = {
        driver: VIBE_PROVIDER,
        providerThreadId: state.thread.id,
        nativeItemId: manualCompaction?.itemNativeId ?? nativeItemId,
      };
      if (entry["type"] !== "message") {
        const timestamp = entryTime(entry, "updatedAt") ?? (yield* DateTime.now);
        const projected = vibeHistoryTurnItem(
          {
            id: idAllocator.derive.turnItemFromProviderItem(itemIdentity),
            threadId,
            ...attribution,
            providerThreadId: state.thread.id,
            nativeItemRef: manualCompaction ? null : nativeRef(nativeItemId),
            parentItemId: null,
            ordinal: 0,
            startedAt: null,
            completedAt:
              ((entry["type"] === "reasoning" || entry["type"] === "checkpoint") && !streaming) ||
              vibeEffectSettled(entry)
                ? timestamp
                : null,
            updatedAt: timestamp,
          },
          entry,
        );
        const turnItem =
          projected?.type === "compaction"
            ? {
                ...projected,
                driver: VIBE_PROVIDER,
                ...(manualCompaction?.summary !== undefined
                  ? { summary: manualCompaction.summary }
                  : {}),
              }
            : projected;
        if (turnItem?.type === "compaction" && turnItem.status === "completed") {
          state.instructionsDelivered = { orchestration: false, device: false, browser: false };
        }
        if (turnItem?.type === "command_execution" && turnItem.completedAt === null) {
          const { output, ...lifecycle } = turnItem;
          const outputOnly = update?.patch?.every((operation) => {
            const path = asRecord(operation)?.["path"];
            return path === "/state/outputText" || path === "/updatedAt";
          });
          if (!outputOnly) {
            yield* emit({ type: "turn_item.updated", driver: VIBE_PROVIDER, turnItem: lifecycle });
          }
          const previous = nonEmpty(asRecord(update?.previous?.["state"])?.["outputText"]) ?? "";
          const current = nonEmpty(asRecord(entry["state"])?.["outputText"]) ?? output ?? "";
          if (current !== previous || update?.previous === undefined || update.replaceOutput) {
            // With no earlier entry the hub may still hold this command's output: replace it.
            const appended =
              update?.previous !== undefined &&
              !update.replaceOutput &&
              current.startsWith(previous);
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
      const role = nonEmpty(entry["role"]);
      // User input is echoed back as a history entry and the app already owns it; system
      // entries are not conversation. Only assistant entries become messages.
      if (role !== "assistant") return;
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
    const providerSession: OrchestrationV2ProviderSession = {
      id: providerSessionId,
      driver: VIBE_PROVIDER,
      providerInstanceId: options.instanceId,
      status: "ready",
      cwd,
      model: input.modelSelection.model || null,
      capabilities: VibeProviderCapabilities,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    };
    const state: AdapterState = {
      thread: undefined,
      activeTurn: undefined,
      recoveredStop: undefined,
      turnOrdinals: new Map(),
      childSessions: new Map(),
      observedTurns: new Map(),
      startingRun: undefined,
      startingInput: undefined,
      adoptingThread: undefined,
      entries: new Map(),
      historyEventIds: new Map(),
      settledEntries: new Set(),
      manualCompactions: new Map(),
      deferredTerminals: new Map(),
      steering: 0,
      callbackByRequest: new Map(),
      instructionsDelivered: { orchestration: false, device: false, browser: false },
      agentFeedback: "off",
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
        ? nonEmpty(record["entryId"])
        : method === "history/entryAdded"
          ? nonEmpty(asRecord(record["entry"])?.["id"])
          : undefined;

    const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
    const runPromptSampler = makeLatestPromptSampler(
      sessionScope,
      "orchestration-v2.vibe-prompt-suggestion-failed",
    );
    const samplePromptSuggestion = Effect.fn("VibeAdapter.samplePromptSuggestion")(function* (
      client: VibeClient,
      nativeSessionId: string,
      nativeTurnId: string,
      turnInput: ProviderAdapter.ProviderAdapterTurnInput,
      isCurrent: () => boolean,
    ) {
      if (!(yield* promptSuggestionsEnabled) || !isCurrent()) return;
      const result = yield* client
        .sessionSuggestPrompt({ sessionId: nativeSessionId })
        .pipe(Effect.timeout("15 seconds"));
      const text = offerablePromptSuggestion(turnInput, result.text ?? "");
      if (
        text === null ||
        !(yield* promptSuggestionsEnabled) ||
        !isCurrent() ||
        state.observedTurns.get(nativeTurnId)?.run?.runId !== turnInput.runId
      ) {
        return;
      }
      yield* emit({
        type: "prompt_suggestion.updated",
        driver: VIBE_PROVIDER,
        threadId: turnInput.threadId,
        runId: turnInput.runId,
        text,
      });
    });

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
      const id = nonEmpty(child?.["id"]);
      const status = asRecord(child?.["status"])?.["type"];
      if (!id) return;
      const active = status === "running" || status === "blocked";
      state.childSessions.set(id, active);
      if (!active && status !== undefined) {
        for (const [requestId, request] of state.callbackByRequest) {
          if (request.sessionId === id && !request.responding) {
            yield* cancelCallback(requestId, yield* DateTime.now);
          }
        }
      }
    });

    const applyCompactionHandoff = Effect.fnUntraced(function* (record: Record<string, unknown>) {
      const previousSessionId = nonEmpty(record["oldSessionId"]);
      const decoded = decodeNativeSessionState(record["state"]);
      if (previousSessionId === undefined || Option.isNone(decoded) || !state.thread) return;
      const nativeState = decoded.value;
      const nativeSessionId = nativeState.session.id;
      if ((nonEmpty(record["sessionId"]) ?? nativeSessionId) !== nativeSessionId) return;
      const currentSessionId = sessionIdOf() ?? connection.attachedSessionId;
      if (currentSessionId !== previousSessionId) return;

      const changedSession = nativeSessionId !== previousSessionId;
      const previousEntries = new Map(state.entries);
      const updatedAt = yield* DateTime.now;
      const watermark =
        typeof record["eventId"] === "number" ? record["eventId"] : nativeState.eventId;
      if (changedSession) {
        connection.attachedSessionId = nativeSessionId;
        connection.unreconciledSessionId = undefined;
        for (const [requestId, pending] of state.callbackByRequest) {
          if (pending.sessionId === previousSessionId) {
            state.callbackByRequest.set(requestId, { ...pending, sessionId: nativeSessionId });
          }
        }
        for (const [nativeTurnId, deferred] of state.deferredTerminals) {
          const params = asRecord(deferred.params);
          if (params?.["sessionId"] === previousSessionId) {
            state.deferredTerminals.set(nativeTurnId, {
              ...deferred,
              params: { ...params, sessionId: nativeSessionId },
              turn: {
                ...deferred.turn,
                providerTurn: {
                  ...deferred.turn.providerTurn,
                  nativeThreadRef: nativeRef(nativeSessionId),
                },
              },
            });
          }
        }
      }

      state.instructionsDelivered = { orchestration: false, device: false, browser: false };
      state.entries.clear();
      state.historyEventIds.clear();
      state.settledEntries.clear();
      historyReloads.clear();
      for (const item of nativeState.history ?? []) {
        const entry = asRecord(item);
        const entryId = nonEmpty(entry?.["id"]);
        if (entry && entryId) rememberHistoryEntry(entryId, entry, watermark);
      }
      if (nativeState.childSessions !== undefined) {
        const reported = new Set(
          nativeState.childSessions.map((child) => nonEmpty(asRecord(child)?.["id"])),
        );
        for (const id of state.childSessions.keys()) {
          if (reported.has(id)) continue;
          yield* recordChildSession({ id, status: { type: "closed" } });
          state.childSessions.delete(id);
        }
        state.childSessions.clear();
        for (const child of nativeState.childSessions) yield* recordChildSession(child);
      }

      if (changedSession) {
        state.thread = {
          ...state.thread,
          nativeThreadRef: nativeRef(nativeSessionId),
          updatedAt,
        };
        yield* emit({
          type: "provider_thread.updated",
          driver: VIBE_PROVIDER,
          providerThread: state.thread,
        });
        const active = state.activeTurn;
        if (active) {
          const providerTurn = {
            ...active.providerTurn,
            nativeThreadRef: nativeRef(nativeSessionId),
          };
          state.activeTurn = { ...active, providerTurn };
          state.observedTurns.set(active.nativeTurnId, { turn: providerTurn, run: active.run });
          yield* emit({ type: "provider_turn.updated", driver: VIBE_PROVIDER, providerTurn });
        }
      }

      for (const item of nativeState.history ?? []) {
        const entry = asRecord(item);
        const entryId = nonEmpty(entry?.["id"]);
        if (
          !entry ||
          !entryId ||
          entry["type"] !== "checkpoint" ||
          entry["kind"] !== "compaction"
        ) {
          continue;
        }
        const previous = previousEntries.get(entryId);
        if (
          previous?.["generationStatus"] === entry["generationStatus"] &&
          previous?.["message"] === entry["message"] &&
          Equal.equals(previous?.["details"], entry["details"])
        ) {
          continue;
        }
        yield* projectHistoryEntry(entry, entryId, input.threadId, { previous });
      }
    });

    // Notifications include streaming deltas; avoid a span for each update.
    const onNotification = Effect.fnUntraced(function* (
      method: string,
      params: unknown,
      persistedTurn?: OrchestrationV2ProviderTurn,
      deferredTurn?: AdapterState["activeTurn"],
    ) {
      const record = asRecord(params) ?? {};
      const notificationSessionId = nonEmpty(record["sessionId"]);
      const currentSessionId = sessionIdOf();
      if (method === "session/compacted") {
        yield* applyCompactionHandoff(record);
        return;
      }
      const childSession =
        notificationSessionId !== undefined && state.childSessions.has(notificationSessionId);
      if (
        notificationSessionId !== undefined &&
        currentSessionId !== undefined &&
        notificationSessionId !== currentSessionId
      ) {
        if (!childSession) return;
        const entryId = nonEmpty(record["entryId"]);
        const entry =
          method === "history/entryAdded"
            ? asRecord(record["entry"])
            : method === "history/entryUpdated" && entryId
              ? state.entries.get(entryId)
              : undefined;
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
        const nativeTurnId = nonEmpty(turn?.["id"]);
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
        const startingInput = state.startingInput;
        state.startingRun = undefined;
        state.startingInput = undefined;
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
        const model = run?.model ?? persistedTurn?.model;
        const providerTurn: OrchestrationV2ProviderTurn = {
          id: providerTurnId,
          providerThreadId: state.thread.id,
          nodeId:
            run?.rootNodeId ??
            persistedTurn?.nodeId ??
            state.thread.ownerNodeId ??
            NodeId.make(`vibe-root-${nativeTurnId}`),
          runAttemptId: run?.runAttemptId ?? persistedTurn?.runAttemptId ?? null,
          nativeTurnRef: persistedTurn?.nativeTurnRef ?? nativeRef(nativeTurnId),
          ...(persistedTurn?.nativeThreadRef === undefined
            ? {}
            : { nativeThreadRef: persistedTurn.nativeThreadRef }),
          ordinal,
          status: "running",
          startedAt,
          completedAt: null,
          ...(model ? { model } : {}),
        };
        state.activeTurn = {
          providerTurn,
          nativeTurnId,
          run,
          runOrdinal: run?.ordinal ?? state.thread.lastRunOrdinal ?? 1,
          ...(startingInput === undefined ? {} : { input: startingInput }),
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
        const nativeTurnId = nonEmpty(turn?.["id"]);
        if (!nativeTurnId || !state.thread) return;
        // A deferred terminal keeps its own turn: a resume may have made another turn active.
        const tracked =
          deferredTurn ??
          (state.activeTurn?.nativeTurnId === nativeTurnId
            ? state.activeTurn
            : state.recoveredStop?.nativeTurnId === nativeTurnId
              ? state.recoveredStop
              : undefined);
        if (!tracked) return;
        // A held terminal can be replayed after another one already settled its turn.
        if (state.observedTurns.get(nativeTurnId)?.turn.completedAt != null) return;
        const { providerTurn, runOrdinal, run, input: turnInput } = tracked;
        const providerTurnId = providerTurn.id;
        if (
          state.steering > 0 ||
          historyReloads.size > 0 ||
          [...state.callbackByRequest.values()].some(
            (pending) =>
              pending.responding && pending.runtimeRequest.providerTurnId === providerTurnId,
          )
        ) {
          // The reader must keep running to receive the in-flight reply, which belongs to this turn.
          state.deferredTerminals.set(nativeTurnId, { method, params, turn: tracked });
          return;
        }
        if (state.recoveredStop?.nativeTurnId === nativeTurnId) state.recoveredStop = undefined;
        const completedAt = entryTime(turn ?? {}, "completedAt") ?? (yield* DateTime.now);
        const status = nonEmpty(turn?.["status"]) ?? method.replace("turn/", "");
        // A user-cancelled turn is its own terminal status, not a failure.
        const terminalStatus =
          VibeAppServer.TERMINAL_TURN_STATUSES.find((terminal) => terminal === status) ??
          "completed";
        for (const [entryId, entry] of state.entries) {
          if (entry["turnId"] !== nativeTurnId || !isOpenHistoryEntry(entry)) continue;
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
        yield* emit({
          type: "turn.terminal",
          driver: VIBE_PROVIDER,
          providerThreadId: state.thread.id,
          providerTurnId,
          runOrdinal,
          threadDisposition: "reusable",
          ...(terminalStatus === "failed"
            ? {
                status: terminalStatus,
                failure: vibeTurnFailure(turn?.["error"]),
                failureItemOrdinal: 1,
              }
            : { status: terminalStatus, failure: null }),
        });
        if (
          terminalStatus === "completed" &&
          turnInput !== undefined &&
          run?.runId === turnInput.runId &&
          !turnInput.resume &&
          turnInput.restartContinuationOfRunId === undefined &&
          !(
            turnInput.message.createdBy === "agent" &&
            turnInput.message.creationSource === "provider"
          ) &&
          !turnInput.message.text.trim().startsWith("/")
        ) {
          const attached = connection;
          const nativeSessionId = sessionIdOf();
          if (nativeSessionId !== undefined) {
            yield* runPromptSampler(
              turnInput.threadId,
              samplePromptSuggestion(
                attached.client,
                nativeSessionId,
                nativeTurnId,
                turnInput,
                // The RPC names only a session, so publish only while this is still the latest turn.
                () =>
                  connection === attached &&
                  attached.attachedSessionId === nativeSessionId &&
                  state.activeTurn === undefined &&
                  state.startingRun === undefined &&
                  [...state.observedTurns.keys()].at(-1) === nativeTurnId,
              ),
            );
          }
        }
        return;
      }
      if (method === "history/entryAdded") {
        const entry = asRecord(record["entry"]);
        if (!entry || !state.thread) return;
        const nativeItemId = nonEmpty(entry["id"]) ?? `${method}:${yield* random.uuidV4()}`;
        const previous = state.entries.get(nativeItemId);
        rememberHistoryEntry(nativeItemId, entry, historyEventId);
        yield* projectHistoryEntry(entry, nativeItemId, input.threadId, { previous });
        return;
      }
      if (method === "history/entryUpdated") {
        // Updates carry `entryId` + a JSON patch, not the full entry: apply the patch to the stored entry.
        const entryId = nonEmpty(record["entryId"]);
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
    const flushDeferredTerminal = Effect.suspend(() => {
      const deferred = [...state.deferredTerminals.values()];
      state.deferredTerminals.clear();
      return Effect.forEach(
        deferred,
        ({ method, params, turn }) => onNotification(method, params, undefined, turn),
        { discard: true },
      );
    });

    const recoverNotification = Effect.fnUntraced(function* (
      sessionId: string,
      method: string,
      params: unknown,
    ) {
      const record = asRecord(params);
      const activeTurn = state.activeTurn;
      if (!activeTurn || record?.["sessionId"] !== sessionId) return;
      const entryId = nonEmpty(record["entryId"]);
      if (method === "history/entryUpdated" && entryId && !state.entries.has(entryId)) {
        // Only native history can say which turn an entry never seen belongs to.
        return yield* reloadHistoryEntry(sessionId, entryId, false, activeTurn.nativeTurnId);
      }
      const entry =
        method === "history/entryAdded"
          ? asRecord(record["entry"])
          : method === "history/entryUpdated" && entryId
            ? state.entries.get(entryId)
            : undefined;
      if (isTurnTerminalNotification(method) || entry?.["turnId"] === activeTurn.nativeTurnId) {
        yield* onNotification(method, params);
      }
    });

    const receiveNotification = (method: string, params: unknown) =>
      Effect.suspend(() => {
        const projection = onNotification(method, params);
        if (!state.adoptingThread) return projection;
        const record = asRecord(params) ?? {};
        state.adoptingThread.push({
          replay: projection,
          sessionId: nonEmpty(record["sessionId"]),
          startedTurnId:
            method === "turn/started" ? nonEmpty(asRecord(record["turn"])?.["id"]) : undefined,
          historyEntryId: historyNotificationEntryId(method, record),
          eventId: typeof record["eventId"] === "number" ? record["eventId"] : undefined,
          recover: (sessionId) => recoverNotification(sessionId, method, params),
        });
        return Effect.void;
      });

    // Approvals and structured questions arrive as the `callback/call` server request:
    // surface them as a live runtime request, ack the call, and answer later via `callback/result`.
    const projectCallback = Effect.fn("VibeAdapter.projectCallback")(function* (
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
      if (findCallback(callbackId, nativeSessionId)) return true;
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
              id: idAllocator.derive.approvalTurnItem({ requestId }),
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
        responding: false,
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

    const onServerRequest = Effect.fn("VibeAdapter.onServerRequest")(function* (
      client: VibeClient,
      method: string,
      params: unknown,
      fileToolCwd: string | undefined,
    ) {
      if (isVibeFileTool(method)) {
        return yield* serveVibeFileTool(method, params, fileToolCwd).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
      }
      if (method !== "callback/call") {
        return yield* new VibeAppServerError.VibeAppServerRequestError({
          method,
          code: "method_not_found",
          detail: "Unsupported vibe-app-server request.",
        });
      }
      const callback = vibeCallback(params);
      if (!callback) return refuseVibeCallback(params);
      const projection = projectCallback(callback);
      const callbackSessionId = callback.sessionId ?? sessionIdOf();
      if (state.adoptingThread) {
        if (!callbackSessionId) return refuseVibeCallback(params);
        const cancel = Effect.suspend(() => {
          if (findCallback(callback.callbackId, callbackSessionId)) return Effect.succeed(true);
          return client
            .callbackResult({
              sessionId: callbackSessionId,
              callbackId: callback.callbackId,
              result:
                callback.kind === "user_input"
                  ? vibeQuestionResult([], {}, true)
                  : vibeApprovalResult("cancel"),
            })
            .pipe(
              Effect.asVoid,
              Effect.catchIf(isCallbackClosed, () => Effect.void),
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
                        : Effect.suspend(() => {
                            const unsettled = adapterError(
                              "Could not settle an untracked Vibe callback.",
                            );
                            return Deferred.fail(termination, unsettled).pipe(
                              Effect.andThen(Effect.fail(unsettled)),
                            );
                          }),
                    ),
                  ),
            ),
          ),
          cancel,
        });
      } else if (!(yield* projection)) return refuseVibeCallback(params);
      return { callbackId: callback.callbackId, accepted: true };
    });

    const openConnection = Effect.fn("VibeAdapter.openConnection")(function* () {
      const scope = yield* Scope.fork(sessionScope);
      const client = yield* spawnClient().pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.onError(() => Scope.close(scope, Exit.void)),
      );
      const connection: VibeConnection = {
        client,
        scope,
        closing: false,
        attachedSessionId: undefined,
        unreconciledSessionId: undefined,
        fileToolCwd: undefined,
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
    let connection: VibeConnection = yield* openConnection();

    const retireConnection = Effect.fn("VibeAdapter.retireConnection")(function* (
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

    const replaceConnection = Effect.fn("VibeAdapter.replaceConnection")(function* () {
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

    const readAllHistoryEntries = Effect.fn("VibeAdapter.readAllHistoryEntries")(function* (
      nativeSessionId: string,
      client = connection.client,
    ) {
      const pages = yield* historyPages(nativeSessionId, client).pipe(
        Stream.runCollect,
        Effect.timeoutOrElse({
          duration: "30 seconds",
          orElse: () => Effect.fail(adapterError("Timed out reading Vibe session history.")),
        }),
      );
      // Vibe pages newest-first and `nextCursor` points at older items.
      return [...pages].reverse().flat();
    });

    const reloadHistoryEntry = Effect.fnUntraced(function* (
      sessionId: string,
      entryId: string,
      childSession: boolean,
      onlyTurnId?: string,
    ): Effect.fn.Return<void> {
      const pending = historyReloads.get(entryId);
      if (pending) {
        pending.revision++;
        return;
      }
      const attached = connection;
      if (attached.closing) return;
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
              const nativeTurnId = nonEmpty(entry.value["turnId"]);
              if (onlyTurnId !== undefined && nativeTurnId !== onlyTurnId) return false;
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
          Effect.suspend(() => {
            if (historyReloads.get(entryId) === reload) historyReloads.delete(entryId);
            return flushDeferredTerminal;
          }),
        ),
        // Started here: a fiber interrupted before it runs would never release a held terminal.
        Effect.forkIn(attached.scope, { startImmediately: true }),
      );
    });

    const retainedTurnIds = (
      history: ReadonlyArray<Record<string, unknown>>,
      turns: ReadonlyArray<VibeAppServer.PublicTurn>,
    ) => {
      const ids = new Set<string>();
      for (const entry of history) {
        const id = nonEmpty(entry["turnId"]);
        if (id) ids.add(id);
      }
      for (const turn of turns) ids.add(turn.id);
      return [...ids];
    };

    const trackedTerminalTurn = (turns: ReadonlyArray<VibeAppServer.PublicTurn>) =>
      turns.find(
        (turn) =>
          turn.id === state.activeTurn?.nativeTurnId &&
          VibeAppServer.TERMINAL_TURN_STATUSES.some((status) => status === turn.status),
      );

    const reconcileAdoptionHistory = Effect.fn("VibeAdapter.reconcileAdoptionHistory")(function* (
      sessionId: string,
      snapshot: NonNullable<ThreadAdoption["snapshot"]>,
      notifications: ReadonlyArray<AdoptionEvent>,
    ) {
      const covered = new Set<AdoptionEvent>();
      if (snapshot.watermark !== undefined) return Option.some({ ...snapshot, covered });
      const historyIds = (state: VibeAppServer.PublicSessionState) =>
        new Set((state.history ?? []).map((item) => nonEmpty(asRecord(item)?.["id"])));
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

    const recoverFailedAdoption = Effect.fn("VibeAdapter.recoverFailedAdoption")(function* (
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
          const entryId = nonEmpty(entry?.["id"]);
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

    const ensureNativeThread = Effect.fn("VibeAdapter.ensureThread")(function* (
      ensureInput: ProviderAdapter.ProviderAdapterEnsureThreadInput,
      adoption: ThreadAdoption,
    ) {
      if (connection.closing) yield* replaceConnection();
      const agent = vibeAgentForRuntimeMode(ensureInput.runtimePolicy.runtimeMode);
      const threadCwd = ensureInput.runtimePolicy.cwd ?? cwd;
      const checkout = yield* Effect.option(fileSystem.realPath(threadCwd));
      const nativeId = ensureInput.forceNewNativeThread
        ? undefined
        : (ensureInput.existingProviderThread?.nativeThreadRef?.nativeId ?? undefined);
      const mcpSession = yield* mcpSessions.read(ensureInput.threadId);
      // No `worktree`: T3 already owns the checkout, so Vibe runs in place at `cwd`. Vibe
      // rejects `worktree` on resume, and `existing` fails outside linked worktrees.
      const agentConfig = {
        mcpServers: vibeMcpServers(mcpSession),
        cwd: threadCwd,
        headless: true,
        trustWorkspace: false,
        ...agent,
      };
      const attached = connection;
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
              ? { model: resolveVibeModelId(ensureInput.modelSelection.model) }
              : {}),
            sessionOnly: true,
            reasoningEffort: getModelSelectionStringOptionValue(
              ensureInput.modelSelection,
              "thinking",
            ),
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
          const signInRequired =
            cause._tag === "VibeAppServerRequestError" && cause.code === "unauthorized";
          const harnessCode =
            cause._tag === "VibeAppServerRequestError"
              ? asRecord(asRecord(cause.cause)?.["data"])?.["harnessCode"]
              : undefined;
          const sessionBusy = harnessCode === "session_busy";
          const newerVibeRequired =
            harnessCode === "store_requires_newer_writer" ||
            harnessCode === "store_requires_newer_reader";
          // The user can recover the session in each case, so callers must not replace it.
          if (
            nativeId !== undefined &&
            providerThread !== undefined &&
            (signInRequired || sessionBusy || newerVibeRequired)
          ) {
            return new ProviderAdapter.ProviderAdapterThreadInUseError({
              driver: VIBE_PROVIDER,
              providerThreadId: providerThread.id,
              detail: signInRequired
                ? new VibeSignInRequiredError().message
                : newerVibeRequired
                  ? "This conversation was saved by a newer Mistral Vibe. Update Mistral Vibe and retry."
                  : "This conversation is open in another Vibe process. Close it there and retry.",
              cause,
            });
          }
          if (nativeId !== undefined && unconfirmedRequest(cause)) {
            return unconfirmed("Vibe did not confirm the session resume.", cause);
          }
          return protocolError(
            signInRequired
              ? new VibeSignInRequiredError()
              : vibeModelPickError(resolveVibeModelId(ensureInput.modelSelection.model), cause),
          );
        }),
      );
      const nativeThreadId = started.state.session.id;
      const sameNativeSession = nativeThreadId === sessionIdOf();
      // A same-session resume can settle the tracked turn even if adoption fails.
      attached.unreconciledSessionId = nativeId && sameNativeSession ? nativeThreadId : undefined;
      // The open response's history and event watermark describe the same instant.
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
          const denied = new VibeFullAccessUnavailableError();
          const providerThread = ensureInput.existingProviderThread;
          // A fresh native session gets no more access, so a resume fails with the error that
          // callers never answer by replacing the session.
          return yield* nativeId === undefined || providerThread === undefined
            ? protocolError(denied)
            : new ProviderAdapter.ProviderAdapterThreadInUseError({
                driver: VIBE_PROVIDER,
                providerThreadId: providerThread.id,
                detail: denied.message,
                cause: denied,
              });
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
        return yield* unconfirmed("Could not reconcile the resumed Vibe history.");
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
        state.deferredTerminals.clear();
        state.manualCompactions.clear();
        state.instructionsDelivered = { orchestration: false, device: false, browser: false };
      }
      for (const turn of ensureInput.providerThreadTurns ?? []) {
        const id = turn.nativeTurnRef?.nativeId;
        if (id != null) state.turnOrdinals.set(id, turn.ordinal);
      }
      if (nativeState.childSessions !== undefined) {
        const reported = new Set(
          nativeState.childSessions.map((child) => nonEmpty(asRecord(child)?.["id"])),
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
        const entryId = nonEmpty(entry?.["id"]);
        if (!entryId || !entry) continue;
        previousSnapshotEntries.set(entryId, state.entries.get(entryId));
        rememberHistoryEntry(entryId, entry, watermark);
      }
      state.thread = thread;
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

    const adoptThread: ProviderAdapter.ProviderAdapterSessionRuntime["ensureThread"] = (
      ensureInput,
    ) =>
      Effect.suspend(() => {
        if (ensureInput.runtimePolicy.interactionMode === "plan") return planModeUnsupported();
        const adoption: ThreadAdoption = { notifications: [] };
        state.adoptingThread = adoption.notifications;
        return ensureNativeThread(ensureInput, adoption).pipe(
          Effect.onError(() => {
            return Effect.gen(function* () {
              if (connection.attachedSessionId !== undefined) {
                // A committed adoption has already replayed its buffer.
                if (state.adoptingThread) {
                  for (const event of adoption.notifications) yield* Effect.ignore(event.replay);
                }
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
              // A tracked turn whose terminal is only held back has a known outcome.
              const unresolvedOpen =
                adoption.unconfirmedOpen !== undefined &&
                (sessionId === undefined ||
                  (state.activeTurn !== undefined &&
                    !state.deferredTerminals.has(state.activeTurn.nativeTurnId)) ||
                  state.startingRun !== undefined);
              // A failed callback replay has already failed `termination`; the connection is unusable.
              if (Deferred.isDoneUnsafe(termination)) {
                yield* retireConnection(connection);
                return;
              }
              if (!recovered || unresolvedOpen || outcomes.some((settled) => !settled)) {
                yield* retireConnection(connection);
                yield* Deferred.fail(
                  termination,
                  adapterError(
                    !recovered
                      ? "Could not reconcile final output from the Vibe session."
                      : unresolvedOpen
                        ? adoption.unconfirmedOpen === "timeout"
                          ? "Timed out recovering the Vibe session."
                          : adoption.unconfirmedOpen === "interrupted"
                            ? "Could not recover the Vibe session after an interrupted open."
                            : "Could not confirm the Vibe session opened."
                        : "Could not cancel a pending Vibe callback during session recovery.",
                  ),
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

    const ensureThread: ProviderAdapter.ProviderAdapterSessionRuntime["ensureThread"] = (input) =>
      turnInputLock.withPermits(1)(adoptThread(input));

    const prepareTurnMessage = Effect.fn("VibeAdapter.prepareTurnMessage")(function* (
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

    const startTurn: ProviderAdapter.ProviderAdapterSessionRuntime["startTurn"] = Effect.fn(
      "VibeAdapter.startTurn",
    )(function* (turnInput) {
      if (turnInput.runtimePolicy.interactionMode === "plan") return yield* planModeUnsupported();
      if (connection.attachedSessionId === undefined) {
        yield* adoptThread({
          threadId: turnInput.threadId,
          existingProviderThread: turnInput.providerThread,
          runtimePolicy: turnInput.runtimePolicy,
          modelSelection: turnInput.modelSelection,
        });
      }
      const adopted = state.activeTurn;
      const continuation = turnInput.resume || turnInput.restartContinuationOfRunId !== undefined;
      if (continuation && adopted && !adopted.run && !state.startingRun) {
        // Vibe resumes an interrupted turn when its session reopens; the continuation takes it over.
        state.activeTurn = undefined;
        state.observedTurns.delete(adopted.nativeTurnId);
        state.startingRun = {
          runId: turnInput.runId,
          runAttemptId: turnInput.attemptId,
          rootNodeId: turnInput.rootNodeId,
          ordinal: turnInput.runOrdinal,
          providerTurnOrdinal: turnInput.providerTurnOrdinal,
          model: resolveVibeModelId(turnInput.modelSelection.model),
        };
        state.startingInput = turnInput;
        return yield* onNotification(
          "turn/started",
          { sessionId: connection.attachedSessionId, turn: { id: adopted.nativeTurnId } },
          adopted.providerTurn,
        );
      }
      if (state.activeTurn || state.startingRun) {
        return yield* adapterError(
          "Wait for the active Vibe turn to finish before starting another.",
        );
      }
      const nativeSessionId = connection.attachedSessionId;
      if (nativeSessionId === undefined) {
        return yield* adapterError("No Mistral Vibe session owns this thread.");
      }
      const message = yield* prepareTurnMessage(
        turnInput.resume ? ProviderAdapter.RESUME_PROMPT : turnInput.message.text,
        turnInput.message.attachments,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: VIBE_PROVIDER,
              threadId: turnInput.threadId,
              providerThreadId: turnInput.providerThread.id,
              runId: turnInput.runId,
              cause,
              refusedBeforePrompt: true,
            }),
        ),
      );
      const modelAlias = resolveVibeModelId(turnInput.modelSelection.model);
      const modelWriteRejected = (cause: unknown) =>
        new ProviderAdapter.ProviderAdapterTurnStartError({
          driver: VIBE_PROVIDER,
          threadId: turnInput.threadId,
          providerThreadId: turnInput.providerThread.id,
          runId: turnInput.runId,
          cause: vibeModelPickError(modelAlias, cause),
          refusedBeforePrompt: true,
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
      const hasDeviceTools = mcpSession?.capabilities?.has("device") === true;
      const hasBrowserTools = mcpSession?.capabilities?.has("preview") === true;
      const agentFeedback = turnInput.agentFeedback ?? state.agentFeedback;
      // Leave out the model, which can change between turns; resend when the feedback mode changes.
      const runtimeInstructions = buildRuntimeInstructions({
        harness: "Mistral Vibe",
        agentFeedback,
        runtimePolicy: turnInput.runtimePolicy,
      });
      const promptText = t3OrchestrationPrompt({
        prompt: message.text,
        hasT3Mcp: mcpSession !== undefined,
        hasDeviceTools,
        hasBrowserTools,
        orchestrationDelivered: state.instructionsDelivered.orchestration,
        deviceInstructionsDelivered: state.instructionsDelivered.device,
        browserInstructionsDelivered: state.instructionsDelivered.browser,
        providerInstructions: runtimeInstructions,
        providerInstructionsDelivered: state.instructionsDelivered.runtime === runtimeInstructions,
      });
      const startingRun = {
        runId: turnInput.runId,
        runAttemptId: turnInput.attemptId,
        rootNodeId: turnInput.rootNodeId,
        ordinal: turnInput.runOrdinal,
        providerTurnOrdinal: turnInput.providerTurnOrdinal,
        model: modelAlias,
      } satisfies RunIdentity;
      state.startingRun = startingRun;
      state.startingInput = turnInput;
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
            Effect.suspend(
              (): Effect.Effect<
                undefined,
                | ProviderAdapter.ProviderAdapterProtocolError
                | ProviderAdapter.ProviderAdapterTurnStartError
              > => {
                // An answered error means Vibe did not admit the turn, so the prompt is unsent.
                if (!unconfirmedRequest(cause)) {
                  return Effect.fail(
                    new ProviderAdapter.ProviderAdapterTurnStartError({
                      driver: VIBE_PROVIDER,
                      threadId: turnInput.threadId,
                      providerThreadId: turnInput.providerThread.id,
                      runId: turnInput.runId,
                      cause: protocolError(cause),
                      refusedBeforePrompt: true,
                    }),
                  );
                }
                if (state.startingRun !== startingRun) return Effect.undefined;
                const failure = unconfirmedStart(cause);
                return retireUnconfirmedStart(failure).pipe(Effect.andThen(Effect.fail(failure)));
              },
            ),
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
              if (state.startingRun === startingRun) {
                state.startingRun = undefined;
                state.startingInput = undefined;
              }
            }),
          ),
        );
      if (turn !== undefined) {
        // Vibe already runs the turn, so finish projecting it even if this start is interrupted.
        yield* Effect.uninterruptible(
          onNotification("turn/started", { sessionId: nativeSessionId, turn }),
        );
      }
      state.agentFeedback = agentFeedback;
      if (mcpSession !== undefined) {
        state.instructionsDelivered = {
          orchestration: true,
          device: state.instructionsDelivered.device || hasDeviceTools,
          browser: state.instructionsDelivered.browser || hasBrowserTools,
          runtime: runtimeInstructions,
        };
      }
    }, turnInputLock.withPermits(1));

    const manualCompactionEntry = (
      sessionId: string,
      nativeTurnId: string,
      itemNativeId: string,
      startedAt: DateTime.Utc,
      completedAt?: DateTime.Utc,
      summary?: string,
    ) => ({
      id: itemNativeId,
      sessionId,
      turnId: nativeTurnId,
      type: "checkpoint",
      kind: "compaction",
      message: completedAt ? "Context compacted" : "Compacting context",
      generationStatus: completedAt ? "completed" : "in_progress",
      createdAt: DateTime.toEpochMillis(startedAt),
      updatedAt: DateTime.toEpochMillis(completedAt ?? startedAt),
      details: summary === undefined ? {} : { summary },
    });

    const runManualCompaction = Effect.fn("VibeAdapter.runManualCompaction")(function* (
      attached: VibeConnection,
      previousSessionId: string,
      nativeTurnId: string,
      startedAt: DateTime.Utc,
    ) {
      const outcome = yield* attached.client
        .sessionCompact({ sessionId: previousSessionId, extraInstructions: "" })
        .pipe(Effect.timeout("20 minutes"), Effect.result);
      if (outcome._tag === "Failure") {
        const sessionId = sessionIdOf() ?? previousSessionId;
        yield* onNotification("turn/failed", {
          sessionId,
          turn: { id: nativeTurnId, sessionId, status: "failed", error: outcome.failure },
        });
        return;
      }

      const response = outcome.success;
      yield* notificationProjectionLock.withPermits(1)(
        applyCompactionHandoff({
          sessionId: response.state.session.id,
          oldSessionId: previousSessionId,
          state: response.state,
          eventId: response.state.eventId,
        }),
      );
      const manual = state.manualCompactions.get(nativeTurnId);
      if (!manual) return;
      state.manualCompactions.set(nativeTurnId, { ...manual, summary: response.summary });
      const sessionId = sessionIdOf() ?? response.state.session.id;
      const completedAt = yield* DateTime.now;
      yield* onNotification("history/entryAdded", {
        sessionId,
        entry: manualCompactionEntry(
          sessionId,
          nativeTurnId,
          manual.itemNativeId,
          startedAt,
          completedAt,
          response.summary,
        ),
      });
      yield* onNotification("turn/completed", {
        sessionId,
        turn: {
          id: nativeTurnId,
          sessionId,
          status: "completed",
          completedAt: DateTime.toEpochMillis(completedAt),
        },
      });
    });

    const compactThread: ProviderAdapter.ProviderAdapterSessionRuntime["compactThread"] = Effect.fn(
      "VibeAdapter.compactThread",
    )(function* (turnInput) {
      if (turnInput.runtimePolicy.interactionMode === "plan") return yield* planModeUnsupported();
      if (connection.attachedSessionId === undefined) {
        yield* adoptThread({
          threadId: turnInput.threadId,
          existingProviderThread: turnInput.providerThread,
          runtimePolicy: turnInput.runtimePolicy,
          modelSelection: turnInput.modelSelection,
        });
      }
      if (state.activeTurn || state.startingRun) {
        return yield* adapterError("Wait for the active Vibe turn to finish before compacting it.");
      }
      const nativeSessionId = connection.attachedSessionId;
      if (nativeSessionId === undefined || !state.thread) {
        return yield* adapterError("No Mistral Vibe session owns this thread.");
      }

      yield* Effect.uninterruptible(
        Effect.gen(function* () {
          const startedAt = yield* DateTime.now;
          const nativeTurnId = `${nativeSessionId}:attempt:${turnInput.attemptId}`;
          const itemNativeId = `${nativeTurnId}:compaction`;
          const run = {
            runId: turnInput.runId,
            runAttemptId: turnInput.attemptId,
            rootNodeId: turnInput.rootNodeId,
            ordinal: turnInput.runOrdinal,
            providerTurnOrdinal: turnInput.providerTurnOrdinal,
            model: resolveVibeModelId(turnInput.modelSelection.model),
          } satisfies RunIdentity;
          const persistedTurn: OrchestrationV2ProviderTurn = {
            id: idAllocator.derive.providerTurn({
              driver: VIBE_PROVIDER,
              nativeTurnId,
            }),
            providerThreadId: state.thread!.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: {
              driver: VIBE_PROVIDER,
              nativeId: nativeTurnId,
              strength: "weak",
            },
            nativeThreadRef: nativeRef(nativeSessionId),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
            model: run.model,
          };
          state.startingRun = run;
          state.startingInput = turnInput;
          state.manualCompactions.set(nativeTurnId, { itemNativeId });
          yield* onNotification(
            "turn/started",
            {
              sessionId: nativeSessionId,
              turn: {
                id: nativeTurnId,
                sessionId: nativeSessionId,
                status: "in_progress",
                startedAt: DateTime.toEpochMillis(startedAt),
              },
            },
            persistedTurn,
          );
          yield* onNotification("history/entryAdded", {
            sessionId: nativeSessionId,
            entry: manualCompactionEntry(nativeSessionId, nativeTurnId, itemNativeId, startedAt),
          });
          const attached = connection;
          yield* runManualCompaction(attached, nativeSessionId, nativeTurnId, startedAt).pipe(
            Effect.forkIn(attached.scope),
          );
        }),
      );
    }, turnInputLock.withPermits(1));

    const steerTurn: ProviderAdapter.ProviderAdapterSessionRuntime["steerTurn"] = Effect.fn(
      "VibeAdapter.steerTurn",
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
        return yield* adapterError("The Vibe turn to steer is no longer active.");
      }
      const message = yield* prepareTurnMessage(
        steerInput.message.text,
        steerInput.message.attachments,
      );
      state.steering += 1;
      yield* Effect.gen(function* () {
        const delivery = yield* connection.client
          .turnSteer({
            sessionId: nativeSessionId,
            clientUserMessageId: steerInput.message.messageId,
            expectedTurnId: activeTurn.nativeTurnId,
            message: [{ type: "text", text: message.text }, ...message.images],
          })
          .pipe(Effect.timeoutOption("10 seconds"), Effect.result);
        if (delivery._tag === "Failure" && !unconfirmedRequest(delivery.failure)) {
          const cause = delivery.failure;
          // Vibe answers `conflict` or `stale_turn` when the turn can no longer take the steer.
          return yield* cause._tag === "VibeAppServerRequestError" &&
          (cause.code === "conflict" || cause.code === "stale_turn")
            ? new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver: VIBE_PROVIDER,
                providerThreadId: steerInput.providerThread.id,
                providerTurnId: steerInput.providerTurnId,
              })
            : protocolError(cause);
        }
        if (delivery._tag === "Success" && Option.isSome(delivery.success)) return;
        // Vibe may have taken the steer, so sending it again could deliver it twice.
        const now = yield* DateTime.now;
        const { messageId } = steerInput.message;
        yield* emit({
          type: "turn_item.updated",
          driver: VIBE_PROVIDER,
          turnItem: {
            id: idAllocator.derive.runSignalTurnItem({
              runId: steerInput.runId,
              signal: `unconfirmed-steer:${messageId}`,
            }),
            threadId: steerInput.threadId,
            runId: steerInput.runId,
            nodeId: activeTurn.providerTurn.nodeId,
            providerThreadId: steerInput.providerThread.id,
            providerTurnId: steerInput.providerTurnId,
            nativeItemRef: null,
            parentItemId: idAllocator.derive.userTurnItem({ messageId }),
            ordinal: 0,
            type: "system_notice",
            status: "completed",
            title: "Steer delivery not confirmed",
            message:
              "The provider did not confirm receipt. It may still have received your message.",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
          },
        });
      }).pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            state.steering -= 1;
            return flushDeferredTerminal;
          }),
        ),
      );
    });

    const interruptTurn: ProviderAdapter.ProviderAdapterSessionRuntime["interruptTurn"] = Effect.fn(
      "VibeAdapter.interruptTurn",
    )(function* (interruptInput) {
      const nativeSessionId = sessionIdOf();
      if (!nativeSessionId) {
        return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
          driver: VIBE_PROVIDER,
        });
      }
      const activeTurn = state.activeTurn;
      if (activeTurn && activeTurn.providerTurn.id !== interruptInput.providerTurnId) {
        if (interruptInput.requestRuntimeRestart) return;
        return yield* adapterError("The Vibe turn to stop is no longer active.");
      }
      if (activeTurn && state.manualCompactions.has(activeTurn.nativeTurnId)) {
        const completedAt = yield* DateTime.now;
        yield* onNotification("turn/interrupted", {
          sessionId: nativeSessionId,
          turn: {
            id: activeTurn.nativeTurnId,
            sessionId: nativeSessionId,
            status: "interrupted",
            completedAt: DateTime.toEpochMillis(completedAt),
          },
        });
        return;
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
          // Vibe answers `conflict` or `stale_turn` when the turn has already ended.
          Effect.catchIf(
            (cause) =>
              cause._tag === "VibeAppServerRequestError" &&
              (cause.code === "conflict" || cause.code === "stale_turn"),
            () => Effect.void,
          ),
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
        .sessionRead({ sessionId: nativeSessionId, history: null, turns: { limit: 500 } })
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

    const respondToRuntimeRequest: ProviderAdapter.ProviderAdapterSessionRuntime["respondToRuntimeRequest"] =
      Effect.fn("VibeAdapter.respondToRuntimeRequest")(function* (responseInput) {
        const nativeSessionId = sessionIdOf();
        if (!nativeSessionId) {
          return yield* adapterError("No Mistral Vibe session owns this runtime request.");
        }
        const pending = state.callbackByRequest.get(responseInput.requestId);
        if (!pending || pending.responding) {
          return yield* adapterError("The Vibe runtime request is no longer pending.");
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
          return yield* adapterError("Vibe did not offer this approval response.");
        }
        const output =
          requestKind === "user_input"
            ? vibeQuestionResult(
                pending.turnItem.type === "user_input_request" ? pending.turnItem.questions : [],
                responseInput.answers ?? {},
                decision === "cancel",
              )
            : vibeApprovalResult(decision, responseInput.feedback);
        pending.responding = true;
        yield* Effect.gen(function* () {
          const closed = yield* connection.client
            .callbackResult({
              sessionId,
              callbackId,
              result: output,
            })
            .pipe(
              Effect.as(false),
              Effect.catchIf(isCallbackClosed, () => Effect.succeed(true)),
              Effect.timeout("15 seconds"),
              Effect.mapError(protocolError),
            );
          const resolvedAt = yield* DateTime.now;
          if (closed) return yield* cancelCallback(responseInput.requestId, resolvedAt);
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
            threadId: input.threadId,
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
              pending.responding = false;
              if (state.childSessions.get(sessionId) === false) {
                yield* cancelCallback(responseInput.requestId, yield* DateTime.now);
              }
              yield* flushDeferredTerminal;
            }),
          ),
        );
      }, turnInputLock.withPermits(1));

    const buildThreadSnapshot = Effect.fn("VibeAdapter.buildThreadSnapshot")(function* (
      providerThread: OrchestrationV2ProviderThread,
      historyEntries: ReadonlyArray<Record<string, unknown>>,
    ) {
      const now = yield* DateTime.now;
      const messages: OrchestrationV2ConversationMessage[] = [];
      for (const entry of historyEntries) {
        const role = entry["role"];
        if (entry["type"] !== "message" || (role !== "user" && role !== "assistant")) continue;
        if (asRecord(entry["outcome"])?.["type"] === "discarded") continue;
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
        const nativeItemId = nonEmpty(entry["id"]) ?? `entry-${messages.length}`;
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
      } satisfies ProviderAdapter.ProviderAdapterThreadSnapshot;
    });

    const readThreadSnapshot = Effect.fn("VibeAdapter.readThreadSnapshot")(function* (
      snapshotInput: ProviderAdapter.ProviderAdapterReadThreadSnapshotInput,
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

    const rollbackThread: ProviderAdapter.ProviderAdapterSessionRuntime["rollbackThread"] =
      Effect.fn("VibeAdapter.rollbackThread")(function* (rollbackInput) {
        const nativeSessionId = rollbackInput.providerThread.nativeThreadRef?.nativeId;
        if (!nativeSessionId) {
          return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
          });
        }
        const target = rollbackInput.target;
        const rollbackError = (cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterRollbackThreadError({
            driver: VIBE_PROVIDER,
            providerThreadId: rollbackInput.providerThread.id,
            checkpointId: target.checkpointId,
            ...(cause === undefined ? {} : { cause }),
          });
        const targetTurnId =
          target.type === "provider_turn" ? target.providerTurn.nativeTurnRef?.nativeId : undefined;
        if (target.type === "provider_turn" && !targetTurnId) return yield* rollbackError();
        if (connection.attachedSessionId !== nativeSessionId) {
          yield* adoptThread({
            threadId: input.threadId,
            existingProviderThread: rollbackInput.providerThread,
            providerThreadTurns: rollbackInput.providerThreadTurns,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
          }).pipe(Effect.mapError(rollbackError));
        }
        const historyEntries = yield* readAllHistoryEntries(nativeSessionId);
        const targetIndex =
          targetTurnId === undefined
            ? -1
            : historyEntries.findIndex(
                (entry) =>
                  nonEmpty(entry["turnId"]) === targetTurnId && nonEmpty(entry["role"]) === "user",
              );
        if (targetTurnId !== undefined && targetIndex < 0) return yield* rollbackError();
        // Native rewind drops its anchor. At thread start the first user input is the anchor.
        const nextInput = historyEntries.findIndex(
          (entry, index) =>
            index > targetIndex &&
            nonEmpty(entry["role"]) === "user" &&
            (targetTurnId === undefined || nonEmpty(entry["turnId"]) !== targetTurnId),
        );
        const anchor = nextInput < 0 ? historyEntries.length : nextInput;
        if (
          target.type === "thread_start" &&
          nextInput < 0 &&
          historyEntries.some(
            (entry) => entry["type"] !== "checkpoint" && nonEmpty(entry["role"]) !== "system",
          )
        ) {
          return yield* rollbackError();
        }
        const rewind =
          nextInput < 0
            ? undefined
            : yield* connection.client
                .request("session/rewind", {
                  sessionId: nativeSessionId,
                  entryId: nonEmpty(historyEntries[anchor]?.["id"]),
                  inplace: true,
                })
                .pipe(Effect.timeoutOption("30 seconds"), Effect.result);
        // Vibe can cut the history and then answer `internal_error` while building its reply.
        if (
          rewind?._tag === "Failure" &&
          rewind.failure._tag === "VibeAppServerRequestError" &&
          rewind.failure.code !== "terminated" &&
          rewind.failure.code !== "internal_error"
        ) {
          return yield* rollbackError(rewind.failure);
        }
        const receipt = rewind?._tag === "Success" ? rewind.success : Option.none();
        const nativeState = decodeNativeSessionState(
          asRecord(Option.getOrUndefined(receipt))?.["state"],
        ).pipe(Option.filter(({ session }) => session.id === nativeSessionId));
        let retainedHistory = historyEntries.slice(0, anchor);
        if (rewind !== undefined && Option.isNone(nativeState)) {
          // A missing or malformed acknowledgement does not tell us whether Vibe removed the anchor.
          const unanswered =
            rewind._tag === "Failure"
              ? unconfirmedRequest(rewind.failure)
                ? protocolError(rewind.failure)
                : undefined
              : Option.isNone(rewind.success)
                ? adapterError("Vibe did not answer the rewind in time.")
                : undefined;
          const liveRead = yield* (
            unanswered ? Effect.fail(unanswered) : readAllHistoryEntries(nativeSessionId)
          ).pipe(Effect.result);
          const connectionLost = liveRead._tag === "Failure" ? liveRead.failure : undefined;
          if (connectionLost) yield* retireConnection(connection);
          const recovery = connectionLost
            ? yield* Effect.scoped(
                spawnClient().pipe(
                  Effect.flatMap((client) => readAllHistoryEntries(nativeSessionId, client)),
                ),
              ).pipe(Effect.result)
            : liveRead;
          // Vibe 3.2 leaves a `checkpoint` entry where it cut the history.
          const actual =
            recovery._tag === "Success"
              ? recovery.success.filter((entry) => entry["type"] !== "checkpoint")
              : undefined;
          const expected = retainedHistory.filter((entry) => entry["type"] !== "checkpoint");
          const matches =
            actual?.length === expected.length &&
            actual.every((entry, index) => {
              const id = nonEmpty(entry["id"]);
              return id !== undefined && id === nonEmpty(expected[index]?.["id"]);
            });
          if (!matches) {
            const failure = adapterError(
              "Could not confirm the Vibe rewind after losing its reply.",
              recovery._tag === "Failure" ? { cause: recovery.failure } : {},
            );
            if (!connection.closing) yield* retireConnection(connection);
            yield* Deferred.fail(termination, failure);
            return yield* rollbackError(failure);
          }
          retainedHistory = actual;
          if (connectionLost) yield* Deferred.fail(termination, connectionLost);
        }
        if (nativeSessionId === sessionIdOf()) {
          if (nextInput >= 0) {
            state.instructionsDelivered = { orchestration: false, device: false, browser: false };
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
          state.historyEventIds.clear();
          state.settledEntries.clear();
          historyReloads.clear();
          for (const entry of retainedHistory) {
            const id = nonEmpty(entry["id"]);
            if (id) rememberHistoryEntry(id, entry);
          }
          for (const nativeTurnId of state.observedTurns.keys()) {
            if (!state.turnOrdinals.has(nativeTurnId)) state.observedTurns.delete(nativeTurnId);
          }
        }
        return yield* buildThreadSnapshot(rollbackInput.providerThread, retainedHistory);
      }, turnInputLock.withPermits(1));

    const forkThread: ProviderAdapter.ProviderAdapterSessionRuntime["forkThread"] = (forkInput) =>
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
      providerSession,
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
      compactThread,
      resumeTurn: (resumeInput) => startTurn(ProviderAdapter.resumeTurnInput(resumeInput)),
      steerTurn,
      interruptTurn,
      hasPendingBackgroundWork: Effect.sync(() => !connection.closing && hasLiveChild()),
      backgroundTasksEndWithProcess: true,
      respondToRuntimeRequest,
      readThreadSnapshot,
      rollbackThread,
      forkThread,
    } satisfies ProviderAdapter.ProviderAdapterSessionRuntime;
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: VIBE_PROVIDER,
    getCapabilities: Effect.fn("VibeAdapter.getCapabilities")(function () {
      return Effect.succeed(VibeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("VibeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession,
  });
});

export type VibeAdapterEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;
