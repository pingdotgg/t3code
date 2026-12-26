import type {
  Event as OpenCodeEvent,
  Message as OpenCodeMessage,
  Part as OpenCodePart,
  PermissionRequest,
  PermissionRuleset,
  QuestionRequest,
  Session as OpenCodeSession,
  Todo as OpenCodeTodo,
  ToolPart,
} from "@opencode-ai/sdk/v2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { getModelSelectionStringOptionValue, trimMessageText } from "@t3tools/shared/model";
import { causeErrorTag } from "@t3tools/shared/observability";
import { mcpServerVariableRecord } from "@t3tools/contracts/agentTools";
import type {
  PlanId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanStep,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderRetry,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { AgentFeedbackMode } from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import type { OpenCodeSettings } from "../settings.ts";
import * as Cause from "effect/Cause";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { brokenVersionDetail } from "@t3tools/provider-core/server/compatibility";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import { resolveOpenCodeServedModel, type ServedModelCache } from "./automaticModels.ts";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  structuralProtocolMethod,
  summarizeNativeProtocolPayload,
} from "@t3tools/provider-core/server/nativeProtocolLogging";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { t3OrchestrationSystemPrompt } from "@t3tools/provider-core/server/orchestrationInstructions";
import { currentFreeAgentSetupBlock } from "@t3tools/provider-core/server/freeAgentSetup";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { readableProviderErrorMessage } from "./providerErrorMessage.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeNativeProviderFailure,
  makeProviderCrashFailure,
  makeProviderFailure,
  makeProviderRetryTurnItem,
  usageLimitMessage,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  makeSubagentChildThread,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  appNotesText,
  recordAppNotes,
  unseenAppNotes,
  type AppNotes,
  type DeliveredAppNotes,
} from "./appNotes.ts";
import { openCodeCommandFailed, openCodeToolOutput, openCodeToolTurnItem } from "./toolItems.ts";
import { openCodePermissionPrompt } from "./permissionPrompt.ts";

export const OPENCODE_PROVIDER = ProviderDriverKind.make("opencode");
export const OPENCODE_DEFAULT_INSTANCE_ID = defaultInstanceIdForDriver(OPENCODE_PROVIDER);
export const OPENCODE_SDK_PROTOCOL = "opencode-sdk.sse" as const;
const OPENCODE_STOP_CONFIRM_TIMEOUT_MS = 10_000;

const makeOpenCodeMessageId = Effect.fnUntraced(function* (
  clock: Ref.Ref<{ readonly epochMillis: number; readonly counter: number }>,
) {
  const epochMillis = DateTime.toEpochMillis(yield* DateTime.now);
  const counter = yield* Ref.modify(clock, (previous) => {
    const next = previous.epochMillis === epochMillis ? previous.counter + 1 : 1;
    return [next, { epochMillis, counter: next }] as const;
  });
  const encodedTime = BigInt.asUintN(48, BigInt(epochMillis) * 0x1000n + BigInt(counter))
    .toString(16)
    .padStart(12, "0");
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const random = (yield* Effect.forEach(Array.from({ length: 28 }), () =>
    Random.nextIntBetween(0, alphabet.length - 1),
  ))
    .map((index) => alphabet[index])
    .join("");
  return `msg_${encodedTime}${random}`;
});

import { OpenCodeProviderCapabilities } from "./capabilities.ts";

type TerminalTurnStatus = Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
>;

type OpenCodeRetryStatus = Extract<
  Extract<OpenCodeEvent, { type: "session.status" }>["properties"]["status"],
  { type: "retry" }
>;

interface ActiveOpenCodeRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
}

const isUsageLimitMessage = (message: string) =>
  /^You've hit your [^\n·]*\blimit\b/.test(message) ||
  /\b(?:usage|rate)[ _-]?limit\b|\btoo[ _]many[ _]requests\b|\bquota\b|\busage exceeded\b|\bfree messages\b/iu.test(
    message,
  );

// OpenCode may run in a different time zone, so only accept an explicit offset or UTC.
const explicitResetAt = (message: string) =>
  /\bResets at (\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d))\.?\s*$/iu.exec(message)?.[1] ?? null;

const withRetryResetAt = (
  failure: OrchestrationV2ProviderFailure,
  retryFailure: OrchestrationV2ProviderFailure | undefined,
): OrchestrationV2ProviderFailure =>
  failure.class === "usage_limit" &&
  failure.resetAt === undefined &&
  retryFailure?.resetAt !== undefined
    ? { ...failure, resetAt: retryFailure.resetAt }
    : failure;

const openCodeRetryFailure = (
  status: OpenCodeRetryStatus,
  nowMs: number,
): Pick<ActiveOpenCodeRetry, "failure"> & { readonly retryDelayMs: number } => {
  const message = readableProviderErrorMessage(status.message);
  const reason = status.action?.reason;
  const usageLimit =
    reason === "account_rate_limit" ||
    reason === "free_tier_limit" ||
    isUsageLimitMessage(message ?? "");
  // OpenCode may use retry-after-ms for next and retry-after for the reset message.
  const next = Number.isFinite(status.next) ? status.next : nowMs;
  return {
    failure: makeProviderFailure({
      message,
      code: reason ?? null,
      class: usageLimit ? "usage_limit" : "provider_error",
      retryable: true,
      resetAt: usageLimit ? explicitResetAt(message ?? "") : null,
    }),
    retryDelayMs: Math.max(0, Math.trunc(next - nowMs)),
  };
};

type OpenCodeStepUsage = Pick<
  Extract<OpenCodePart, { readonly type: "step-finish" }>,
  "id" | "tokens"
>;

interface OpenCodeTurnTokenUsageAccumulator {
  readonly partIds: Set<string>;
  readonly promptMessageIds: Set<string>;
  readonly assistantOwnershipByMessageId: Map<string, "owned" | "other" | "unknown">;
  readonly unresolvedStepsByMessageId: Map<string, Map<string, OpenCodeStepUsage>>;
  inputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  hasSubagents: boolean;
  complete: boolean;
  lastStep: OpenCodeStepUsage | null;
}

function makeOpenCodeTurnTokenUsageAccumulator(): OpenCodeTurnTokenUsageAccumulator {
  return {
    partIds: new Set(),
    promptMessageIds: new Set(),
    assistantOwnershipByMessageId: new Map(),
    unresolvedStepsByMessageId: new Map(),
    inputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    hasSubagents: false,
    complete: true,
    lastStep: null,
  };
}

function accumulateOpenCodeStepUsage(
  accumulator: OpenCodeTurnTokenUsageAccumulator,
  part: OpenCodeStepUsage,
): void {
  if (accumulator.partIds.has(part.id)) return;
  accumulator.partIds.add(part.id);
  accumulator.inputTokens += part.tokens.input + part.tokens.cache.read + part.tokens.cache.write;
  accumulator.cachedInputTokens += part.tokens.cache.read;
  accumulator.cacheCreationTokens += part.tokens.cache.write;
  accumulator.outputTokens += part.tokens.output + part.tokens.reasoning;
  accumulator.reasoningTokens += part.tokens.reasoning;
  accumulator.lastStep = part;
}

// The last step's prompt plus output is the context the next request starts from.
function openCodeContextUsage(
  lastStep: OpenCodeStepUsage | null,
  contextWindow: number | undefined,
  completedAt: DateTime.Utc,
): Pick<OrchestrationV2ProviderTurn, "tokenUsage"> {
  if (lastStep === null) return {};
  const { tokens } = lastStep;
  const inputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  return {
    tokenUsage: {
      usedTokens: inputTokens + tokens.output,
      maxTokens: contextWindow ?? null,
      inputTokens,
      cachedInputTokens: tokens.cache.read,
      outputTokens: tokens.output,
      reasoningOutputTokens: tokens.reasoning,
      updatedAt: DateTime.formatIso(completedAt),
    },
  };
}

// OpenCode 1.x's own constants: session/overflow.ts COMPACTION_BUFFER and
// provider/transform.ts OUTPUT_TOKEN_MAX (OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX overrides it).
const OPENCODE_COMPACTION_BUFFER = 20_000;
const OPENCODE_OUTPUT_TOKEN_MAX = 32_000;

interface OpenCodeCompactionConfig {
  readonly auto?: boolean;
  readonly reserved?: number;
}

/** Where OpenCode 1.x starts compacting on its own (session/overflow.ts), or undefined when it never does. */
function openCodeAutoCompactThreshold(input: {
  readonly limit: OpenCodeRuntime.OpenCodeCatalogModel["limit"];
  readonly compaction: OpenCodeCompactionConfig | undefined;
  readonly outputTokenMax: number;
}): number | undefined {
  const { limit, compaction } = input;
  if (limit === undefined || limit.context === 0 || compaction?.auto === false) return undefined;
  const maxOutput = Math.min(limit.output, input.outputTokenMax) || input.outputTokenMax;
  const usable = limit.input
    ? limit.input - (compaction?.reserved ?? Math.min(OPENCODE_COMPACTION_BUFFER, maxOutput))
    : limit.context - maxOutput;
  return usable > 0 ? Math.floor(usable) : undefined;
}

type OpenCodeMessageWithParts = {
  readonly info: OpenCodeMessage;
  readonly parts: ReadonlyArray<OpenCodePart>;
};

const openCodeMessageComplete = (message: OpenCodeMessageWithParts) =>
  message.info.role === "user" || message.info.time.completed !== undefined;

// OpenCode can edit a message in place without changing its id.
const encodeMessages = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const openCodeSnapshot = (messages: ReadonlyArray<OpenCodeMessageWithParts>) =>
  Digest.Digest.use((digest) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(encodeMessages(messages))),
  ).pipe(Effect.provide(Digest.layerWebCrypto));

// A fork regenerates message and part IDs. Compare the content and the links between messages
// before treating the copy as ours, even if another client has already seen session.created.
function openCodeForkContent(messages: ReadonlyArray<OpenCodeMessageWithParts>) {
  const indices = new Map(messages.map(({ info }, index) => [info.id, index]));
  const link = (id: string) => indices.get(id) ?? id;
  return encodeMessages(
    messages.map(({ info, parts }) => ({
      info: {
        ...info,
        id: undefined,
        sessionID: undefined,
        ...(info.role === "assistant" ? { parentID: link(info.parentID) } : {}),
      },
      parts: parts.map((part) => ({
        ...part,
        id: undefined,
        sessionID: undefined,
        messageID: undefined,
        ...(part.type === "compaction" && part.tail_start_id !== undefined
          ? { tail_start_id: link(part.tail_start_id) }
          : {}),
      })),
    })),
  );
}

/** The last assistant message with nothing incomplete before it: what a background compaction copies. */
function openCodeCompactionCutIndex(messages: ReadonlyArray<OpenCodeMessageWithParts>): number {
  const firstIncomplete = messages.findIndex((message) => !openCodeMessageComplete(message));
  const end = firstIncomplete < 0 ? messages.length : firstIncomplete;
  return messages.slice(0, end).findLastIndex((message) => message.info.role === "assistant");
}

const hasOpenCodeAttachment = (message: OpenCodeMessageWithParts) =>
  message.parts.some(
    (part) =>
      part.type === "file" ||
      (part.type === "tool" && part.state.status === "completed" && part.state.attachments?.length),
  );

const isOpenCodeCompaction = (message: OpenCodeMessageWithParts) =>
  (message.info.role === "assistant" && message.info.summary === true) ||
  message.parts.some((part) => part.type === "compaction");

/** The copy's summary when it holds exactly the cut's messages, then one finished compaction. */
function openCodeCopySummary(
  copy: ReadonlyArray<OpenCodeMessageWithParts>,
  cutIndex: number,
): Extract<OpenCodeMessage, { role: "assistant" }> | undefined {
  const request = copy[cutIndex + 1];
  const summary = copy[cutIndex + 2];
  return copy.length === cutIndex + 3 &&
    request?.parts.some((part) => part.type === "compaction") === true &&
    summary?.info.role === "assistant" &&
    summary.info.summary === true &&
    summary.info.finish !== undefined &&
    summary.info.error === undefined &&
    summary.info.time.completed !== undefined &&
    summary.parts.some(
      (part) => part.type === "text" && !part.ignored && part.text.trim().length > 0,
    )
    ? summary.info
    : undefined;
}

/**
 * The source's messages after the cut, turn by turn, as text for the compacted copy. OpenCode
 * has no API to copy messages between sessions, so the copy gets them as one user message.
 */
function renderOpenCodeCompactionTail(messages: ReadonlyArray<OpenCodeMessageWithParts>): string {
  const blocks: Array<string> = [];
  for (const { info, parts } of messages) {
    const lines: Array<string> = [];
    const speaker = info.role === "user" ? "User" : "Assistant";
    for (const part of parts) {
      switch (part.type) {
        case "text":
          if (part.ignored !== true && part.text.trim().length > 0) {
            lines.push(`${speaker}: ${part.text.trim()}`);
          }
          break;
        case "file":
          lines.push(
            `${speaker} attached ${part.filename ?? (part.url.startsWith("data:") ? "a file" : part.url)} (${part.mime})`,
          );
          break;
        case "subtask":
          lines.push(`User asked the ${part.agent} agent: ${part.prompt}`);
          break;
        case "tool": {
          const { state } = part;
          lines.push(`Assistant called ${part.tool} with ${JSON.stringify(state.input)}`);
          if (state.status === "completed") {
            lines.push(`${part.tool} returned: ${state.output}`);
          } else if (state.status === "error") {
            lines.push(`${part.tool} failed: ${state.error}`);
          }
          break;
        }
        default:
          break;
      }
    }
    if (lines.length > 0) blocks.push(lines.join("\n"));
  }
  return blocks.join("\n\n");
}

// Metadata on the compacted copy's tail message naming the session it was copied from; earlier
// turns' message ids live there, since a fork gives every message a new id.
const OPENCODE_COMPACTED_FROM = "t3CompactedFrom";
const isCompactionSource = Schema.is(
  Schema.Struct({
    id: Schema.String,
    count: Schema.Int,
    snapshot: Schema.String,
  }),
);

// OpenCode's own estimate (util/token.ts): four characters a token.
const openCodeTokenEstimate = (text: string) => Math.round(text.length / 4);

// Summarizing a large session takes minutes; one still running after this is stuck.
const OPENCODE_BACKGROUND_COMPACTION_TIMEOUT = "20 minutes";

// OpenCode 1.x sends a delta per model chunk; running text is republished at most this often.
const OPENCODE_TEXT_COALESCE_WINDOW = "50 millis";

type OpenCodeTextPart = Extract<OpenCodePart, { type: "text" | "reasoning" }>;

// Other running node fields are fixed by the turn and part ID.
const runningTextNodeKey = (
  state: OpenCodeThreadState,
  part: OpenCodeTextPart,
  startedAtMs: number,
) => `${part.id}\u0000${part.type}\u0000${startedAtMs}\u0000${state.providerThread.id}`;

interface ActiveOpenCodeTurn {
  readonly usage: OpenCodeTurnTokenUsageAccumulator;
  readonly isRoot: boolean;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly rootNodeId: ProviderAdapter.ProviderAdapterTurnInput["rootNodeId"];
  readonly appThread: OrchestrationV2AppThread;
  /** Cue: a free Zen model the server no longer serves is swapped when prompted. */
  modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly turnInstructions?: string;
  readonly agentFeedback: AgentFeedbackMode;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerThreadId: OrchestrationV2ProviderTurn["providerThreadId"];
  readonly runOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly parts: Map<string, Exclude<OpenCodePart, ToolPart>>;
  readonly partIdsByMessage: Map<string, Set<string>>;
  readonly toolNamesByCallId: Map<string, string>;
  readonly toolInputsByCallId: Map<string, unknown>;
  mcpServerNames?: ReadonlyArray<string>;
  readonly providerTurn: OrchestrationV2ProviderTurn;
  // The last running text or reasoning node sent; deltas repeat it until the part completes.
  lastRunningTextNode: string | null;
  nextItemOrdinal: number;
  nativeUserMessageId: string | null;
  unsentRootPromptId: string | null;
  admissionMessageId: string | null;
  readonly priorWakePromptIds: Set<string>;
  priorWakeSettled: Deferred.Deferred<void> | null;
  interrupted: boolean;
  /** The user declined a request whose rejection ends OpenCode's run, such as its doom-loop guard. */
  stoppedByDecline: boolean;
  finalized: boolean;
  contextOverflow: OrchestrationV2ProviderFailure | null;
  /** Why the adapter stopped this turn instead of letting OpenCode retry. */
  retryStop: OrchestrationV2ProviderFailure | null;
  planId: PlanId | null;
  admissionGeneration: number;
  admissionReconciliationGeneration: number | null;
  admissionPending: boolean;
  admissionAccepted: boolean;
  admissionMessageObserved: boolean;
  idleDuringAdmission: boolean;
  admissionUncertain: boolean;
  admissionStatusSequence: number;
  admissionSettled: Deferred.Deferred<void>;
  admissionAbortController: AbortController | null;
  retry: ActiveOpenCodeRetry | null;
}

type OpenCodeAdmissionSignal =
  | "accepted"
  | "assistant-completed"
  | "busy"
  | "idle"
  | "user-message";
type OpenCodeAdmissionAction = "hold" | "reconcile-idle" | "release";

export function advanceOpenCodePromptAdmission(
  admission: Pick<
    ActiveOpenCodeTurn,
    "admissionAccepted" | "admissionMessageObserved" | "admissionPending" | "idleDuringAdmission"
  >,
  signal: OpenCodeAdmissionSignal,
): OpenCodeAdmissionAction {
  if (!admission.admissionPending) return "release";
  if (signal === "assistant-completed") {
    admission.admissionAccepted = true;
    admission.admissionMessageObserved = true;
    admission.admissionPending = false;
    return "release";
  }
  if (signal === "idle") {
    admission.idleDuringAdmission = true;
    return "hold";
  }
  if (signal === "accepted") admission.admissionAccepted = true;
  if (signal === "busy" || signal === "user-message") admission.admissionMessageObserved = true;
  if (!admission.admissionAccepted || !admission.admissionMessageObserved) return "hold";
  if (admission.idleDuringAdmission) return "reconcile-idle";
  admission.admissionPending = false;
  return "release";
}

function cancelOpenCodePromptAdmission(
  admission: Pick<ActiveOpenCodeTurn, "admissionGeneration" | "admissionPending">,
  nextGeneration: number,
): void {
  admission.admissionGeneration = nextGeneration;
  admission.admissionPending = false;
}

const reconcileOpenCodePromptAdmissionStatus = Effect.fn("reconcileOpenCodePromptAdmissionStatus")(
  function* (
    admission: Pick<ActiveOpenCodeTurn, "admissionGeneration" | "admissionPending">,
    generation: number,
    readStatus: Effect.Effect<"busy" | "idle" | "unknown">,
  ) {
    if (admission.admissionGeneration !== generation || !admission.admissionPending) {
      return "stale" as const;
    }
    const status = yield* readStatus.pipe(
      Effect.timeoutOption("10 seconds"),
      Effect.map(Option.getOrElse(() => "unknown" as const)),
    );
    if (admission.admissionGeneration !== generation || !admission.admissionPending) {
      return "stale" as const;
    }
    if (status !== "unknown") admission.admissionPending = false;
    return status;
  },
);

interface OpenCodeSubagentContext {
  readonly nativeItemId: string;
  readonly nodeId: OrchestrationV2Subagent["id"];
  readonly parentState: OpenCodeThreadState;
  readonly parentTurn: ActiveOpenCodeTurn;
  readonly prompt: string;
  readonly title: string | null;
  readonly startedAt: DateTime.Utc;
  childSessionId: string | null;
  childThreadId: ThreadId | null;
  childProviderThreadId: OrchestrationV2ProviderThread["id"] | null;
  model: string | null;
  result: string | null;
  // A background task call returns at launch; held here until its child session stops.
  launch: ToolPart | null;
}

/** Root work OpenCode began with no T3 turn, such as a background task's result; held until a run admits it. */
interface OpenCodeWake {
  readonly events: Array<OpenCodeEvent>;
  // A user message alone can be a late update; only a busy root is work worth a run.
  offered: boolean;
  cancelling: boolean;
  readonly admission: Deferred.Deferred<boolean>;
  settled: Deferred.Deferred<void>;
}

interface OpenCodeThreadState {
  readonly nativeSessionId: string;
  compactionModel?: string;
  providerThread: OrchestrationV2ProviderThread;
  appThread: OrchestrationV2AppThread | null;
  activeTurn: ActiveOpenCodeTurn | null;
  readonly providerTurns: Map<string, OrchestrationV2ProviderTurn>;
  readonly runtimeRequests: Map<string, OrchestrationV2RuntimeRequest>;
  readonly messageRoles: Map<string, "user" | "assistant">;
  readonly userMessageIds: Array<string>;
  parentSubagent: OpenCodeSubagentContext | null;
  // null: a child resumed after a restart, whose next ordinal is recovered from OpenCode.
  nextChildTurnOrdinal: number | null;
  nextAdmissionGeneration: number;
  wake: OpenCodeWake | null;
  readonly lifecyclePermit: Semaphore.Semaphore;
  permission: PermissionRuleset;
  /** Parent rules last written into this child's `permission`; empty for root sessions. */
  inheritedPermission: PermissionRuleset;
  readonly deliveredAppNotes: DeliveredAppNotes;
}

interface OpenCodeRequestOwner {
  readonly state: OpenCodeThreadState;
  readonly turn: ActiveOpenCodeTurn;
  readonly subagent: OpenCodeSubagentContext | null;
}

function topLevelRequestOwner(state: OpenCodeThreadState): OpenCodeRequestOwner | undefined {
  let owner = state;
  let subagent: OpenCodeSubagentContext | null = null;
  while (owner.parentSubagent !== null) {
    subagent = owner.parentSubagent;
    owner = subagent.parentState;
  }
  return owner.activeTurn === null ? undefined : { state: owner, turn: owner.activeTurn, subagent };
}

interface PendingOpenCodeRequest {
  readonly requestId: RuntimeRequestId;
  readonly nativeRequestId: string;
  readonly nativeSessionId: string;
  readonly turn: ActiveOpenCodeTurn;
  readonly state: OpenCodeThreadState;
  readonly nodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly requestKind: OpenCodePermissionRequestKind | "user_input";
  readonly createdAt: DateTime.Utc;
  readonly permission?: PermissionRequest;
  /** The arguments of the tool call a permission asks about, when OpenCode named it. */
  readonly toolInput?: unknown;
  readonly question?: QuestionRequest;
}

export interface OpenCodeAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: OpenCodeSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
}

export interface OpenCodeProtocolLogEvent {
  readonly direction: "incoming" | "outgoing";
  readonly messageKind: "request" | "response" | "notification" | "error";
  readonly method: string;
  readonly payload: unknown;
}

function formatOpenCodeProtocolLogPayload(event: OpenCodeProtocolLogEvent) {
  return {
    direction: event.direction,
    messageKind: event.messageKind,
    method: structuralProtocolMethod(event.method),
    payload: summarizeNativeProtocolPayload(event.payload),
  };
}

export function makeOpenCodeProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: ProviderSessionId;
  readonly threadId: ThreadId;
}): (event: OpenCodeProtocolLogEvent) => Effect.Effect<void, never> {
  return (event) =>
    Effect.gen(function* () {
      // Per-token deltas; the part's final message.part.updated is still logged.
      if (!input.nativeEventLogger || event.method === "message.part.delta") return;
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const method = structuralProtocolMethod(event.method);
      yield* input.nativeEventLogger.write(
        {
          observedAt,
          event: {
            id: yield* input.idAllocator.allocate.rawEvent({
              providerSessionId: input.providerSessionId,
              method,
            }),
            kind: "protocol",
            protocol: OPENCODE_SDK_PROTOCOL,
            provider: OPENCODE_PROVIDER,
            providerInstanceId: input.providerInstanceId,
            providerSessionId: input.providerSessionId,
            createdAt: observedAt,
            threadId: input.threadId,
            payload: formatOpenCodeProtocolLogPayload(event),
          },
        },
        input.threadId,
      );
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterrupts(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to write native OpenCode event log.", {
              errorTag: causeErrorTag(cause),
              reasonCount: cause.reasons.length,
              provider: OPENCODE_PROVIDER,
              threadId: input.threadId,
            }),
      ),
    );
}

function protocolError(
  detail: string,
  payload?: unknown,
): ProviderAdapter.ProviderAdapterProtocolError {
  return new ProviderAdapter.ProviderAdapterProtocolError({
    driver: OPENCODE_PROVIDER,
    detail,
    ...(payload === undefined ? {} : { payload }),
  });
}

function nativeThreadId(providerThread: OrchestrationV2ProviderThread): string {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === null || nativeId === undefined) {
    throw protocolError(`Provider thread ${providerThread.id} has no OpenCode session id`);
  }
  return nativeId;
}

function dateTimeFromEpoch(value: number | undefined, fallback: DateTime.Utc): DateTime.Utc {
  if (value === undefined) return fallback;
  return Option.getOrElse(DateTime.make(value), () => fallback);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function recordValue(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null && key in input
    ? (input as Record<string, unknown>)[key]
    : undefined;
}

function recordString(input: unknown, ...keys: ReadonlyArray<string>): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(recordValue(input, key));
    if (value !== undefined) return value;
  }
  return undefined;
}

function sdkResponseForRawLog(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  if ("data" in value) return { data: (value as { readonly data?: unknown }).data ?? null };
  if ("stream" in value) return { subscribed: true };
  return value;
}

type OpenCodePermissionRequestKind = Extract<
  ProviderRequestKind,
  "command" | "file-read" | "file-change"
>;

export function openCodePermissionRequestKind(
  permission: string,
  toolName?: string,
): OpenCodePermissionRequestKind {
  const normalized = permission.toLowerCase();
  const normalizedTool = toolName?.toLowerCase() ?? "";
  if (
    normalized === "edit" ||
    normalized === "write" ||
    normalized === "patch" ||
    normalized === "apply_patch" ||
    normalizedTool === "edit" ||
    normalizedTool === "write" ||
    normalizedTool === "patch" ||
    normalizedTool === "apply_patch"
  ) {
    return "file-change";
  }
  if (
    normalized === "read" ||
    normalized === "glob" ||
    normalized === "grep" ||
    normalized === "lsp" ||
    normalized === "external_directory" ||
    normalizedTool === "read" ||
    normalizedTool.includes("glob") ||
    normalizedTool.includes("grep") ||
    normalizedTool.includes("search")
  ) {
    return "file-read";
  }
  return "command";
}

const OPENCODE_ALWAYS_ALLOWED_PERMISSIONS = [
  "question",
  "read",
  "glob",
  "grep",
  "lsp",
  "todowrite",
  "task",
  "skill",
] as const;

const OPENCODE_RESTRICTED_PERMISSIONS = [
  "bash",
  "edit",
  "webfetch",
  "websearch",
  "codesearch",
  "external_directory",
  "doom_loop",
] as const;

const T3_MCP_SERVER_NAME = "t3-code";

const OPENCODE_DECLINED_MESSAGE = "Continue without it, or ask the user how to proceed.";

/**
 * OpenAI-compatible APIs reject over 128 tools and the T3 MCP server has about 150, so
 * OpenCode asks it to leave computer use, the browser and rare groups to `tool_search`
 * (OpenCode re-lists on `tools/list_changed`). Models that never search keep the rest.
 */
export const openCodeT3McpHeaders = (authorizationHeader: string) => ({
  Authorization: authorizationHeader,
  [McpProviderSession.MCP_TOOL_EXPOSURE_HEADER]: "core",
});

export const OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS =
  "Cue's MCP server leaves several tool groups out of your tool list. Call `tool_search` to load them, then call them by name: search `computer` for the `computer_*` tools that see and control apps on this computer (computer use), `preview` for the `preview_*` browser you share with the user, `task`, `agent`, `automation` or `instructions` for additional Cue task/automation/instruction tools, or `issue`, `pull_request`, `ci`, `device`, `environment`, `theme`, `attachment`, `worktree`, `parley`, `deploy` or `scheduled` for those tools. Core orchestration, thread, and everyday task tools (`delegate_task`, `task_cancel`, `t3_thread_launch`, `task_create`, `task_get`, `task_update`) are already listed: call them directly. After Cue restarts, tools you loaded earlier are not listed until you search for them again: when a tool you used before is missing, search for its exact name instead of calling another tool.";

function openCodeRequiresApproval(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): boolean {
  const rawApprovalPolicy = runtimePolicy.approvalPolicy;
  const approvalPolicy = nonEmptyString(rawApprovalPolicy);
  return approvalPolicy === undefined
    ? (typeof rawApprovalPolicy === "object" && rawApprovalPolicy !== null) ||
        runtimePolicy.runtimeMode !== "full-access"
    : approvalPolicy !== "never";
}

/** Full access: nothing asks the user, so no OpenCode request should wait for one. */
function openCodeAllowsEverything(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): boolean {
  const sandboxType = recordString(recordValue(runtimePolicy, "sandboxPolicy"), "type");
  return (
    !openCodeRequiresApproval(runtimePolicy) &&
    (sandboxType === "externalSandbox" ||
      sandboxType === "dangerFullAccess" ||
      (sandboxType === undefined && runtimePolicy.runtimeMode === "full-access"))
  );
}

/** OpenCode has no OS sandbox; permission rules must enforce non-interactive policies too. */
export function openCodePermissionRules(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  disabledSkills: ReadonlyArray<string> = [],
): PermissionRuleset {
  // Skills the user switched off; the last matching rule wins, so
  // these follow every allow below.
  const skillRules = disabledSkills.map((name) => ({
    permission: "skill",
    pattern: name,
    action: "deny" as const,
  }));
  return [...openCodeRuntimePermissionRules(runtimePolicy), ...skillRules];
}

function openCodeRuntimePermissionRules(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): PermissionRuleset {
  const sandboxPolicy = recordValue(runtimePolicy, "sandboxPolicy");
  const sandboxType = recordString(sandboxPolicy, "type");
  const requiresApproval = openCodeRequiresApproval(runtimePolicy);

  if (openCodeAllowsEverything(runtimePolicy)) {
    // Task children copy only external_directory and deny rules before their first tool call.
    return [
      { permission: "*", pattern: "*", action: "allow" },
      { permission: "external_directory", pattern: "*", action: "allow" },
    ];
  }

  // Children initially inherit only denies; seed them before overrides to protect the policy-install gap.
  const rules: PermissionRuleset = [
    { permission: "*", pattern: "*", action: "deny" },
    ...OPENCODE_RESTRICTED_PERMISSIONS.map((permission) => ({
      permission,
      pattern: "*",
      action: "deny" as const,
    })),
  ];

  if (requiresApproval) {
    rules.push({ permission: "*", pattern: "*", action: "ask" });
    for (const permission of OPENCODE_RESTRICTED_PERMISSIONS) {
      rules.push({ permission, pattern: "*", action: "ask" });
    }
  }

  rules.push(
    ...OPENCODE_ALWAYS_ALLOWED_PERMISSIONS.map((permission) => ({
      permission,
      pattern: "*",
      action: "allow" as const,
    })),
  );

  rules.push(
    { permission: "read", pattern: "*.env", action: requiresApproval ? "ask" : "deny" },
    { permission: "read", pattern: "*.env.*", action: requiresApproval ? "ask" : "deny" },
    { permission: "read", pattern: "*.env.example", action: "allow" },
  );

  if (
    runtimePolicy.runtimeMode === "auto-accept-edits" ||
    (!requiresApproval && sandboxType === "workspaceWrite")
  ) {
    rules.push({ permission: "edit", pattern: "*", action: "allow" });
  }

  if (!requiresApproval && recordValue(sandboxPolicy, "networkAccess") === true) {
    for (const permission of ["webfetch", "websearch", "codesearch"] as const) {
      rules.push({ permission, pattern: "*", action: "allow" });
    }
  }

  if (!requiresApproval && sandboxType === "readOnly") {
    const access = recordValue(sandboxPolicy, "access");
    if (recordString(access, "type") === "fullAccess") {
      rules.push({ permission: "external_directory", pattern: "*", action: "allow" });
    }
  }

  if (!requiresApproval && sandboxType === "workspaceWrite") {
    const writableRoots = recordValue(sandboxPolicy, "writableRoots");
    if (Array.isArray(writableRoots)) {
      for (const root of writableRoots) {
        if (typeof root === "string" && root.trim().length > 0) {
          rules.push({
            permission: "external_directory",
            pattern: `${root.replace(/\/$/, "")}/*`,
            action: "allow",
          });
        }
      }
    }
  }

  // The thread's other folders count as workspace; `edit` still decides whether writes ask.
  for (const root of runtimePolicy.workspace?.extraRoots ?? []) {
    // A glob character in the path would allow sibling folders, so such a root keeps asking.
    if (/[*?]/.test(root)) continue;
    rules.push({
      permission: "external_directory",
      pattern: `${root.replace(/\/$/, "")}/*`,
      action: "allow",
    });
  }

  return rules;
}

function permissionRuleEquals(
  left: PermissionRuleset[number],
  right: PermissionRuleset[number],
): boolean {
  return (
    left.permission === right.permission &&
    left.pattern === right.pattern &&
    left.action === right.action
  );
}

/**
 * Separates the parent rules T3 writes into a child from the child's own rules, so a restarted
 * server can drop stale parent rules. OpenCode names tools with `[A-Za-z0-9_-]` only, so no tool
 * has this permission, and an `ask` is neither forwarded to grandchildren nor an allow config adds.
 */
const OPENCODE_CHILD_RULES_MARKER = {
  permission: "t3code/child-rules",
  pattern: "*",
  action: "ask",
} as const;

/** The denies T3 writes for any policy below full access; in a child they came from its parent. */
const OPENCODE_POLICY_DENIES: PermissionRuleset = [
  { permission: "*", pattern: "*", action: "deny" },
  ...OPENCODE_RESTRICTED_PERMISSIONS.map((permission) => ({
    permission,
    pattern: "*",
    action: "deny" as const,
  })),
  { permission: "read", pattern: "*.env", action: "deny" },
  { permission: "read", pattern: "*.env.*", action: "deny" },
];

/**
 * Children inherit only deny/external-directory rules; restore parent policy while retaining agent restrictions.
 * `previousParentRules` are the parent rules already written into `childRules` by a T3 that wrote no marker.
 * The last matching rule wins, so a child keeps only its own denies: anything else could widen the parent policy.
 */
export function openCodeChildPermissionRules(
  parentRules: PermissionRuleset,
  childRules: PermissionRuleset,
  previousParentRules: PermissionRuleset = [],
): PermissionRuleset {
  const marker = childRules.findLastIndex((rule) =>
    permissionRuleEquals(rule, OPENCODE_CHILD_RULES_MARKER),
  );
  const inheritedRules = [
    ...parentRules.filter(
      (rule) => rule.permission === "external_directory" || rule.action === "deny",
    ),
    ...(marker === -1 ? previousParentRules : []),
  ];
  const childSpecificRules = childRules
    .slice(marker + 1)
    .filter(
      (childRule) =>
        childRule.action === "deny" &&
        !inheritedRules.some((inheritedRule) => permissionRuleEquals(childRule, inheritedRule)),
    );
  return [...parentRules, OPENCODE_CHILD_RULES_MARKER, ...childSpecificRules];
}

/** Boundaries are exclusive: use the next user message, or omit at head to retain the selected turn. */
export function openCodeBoundaryAfterProviderTurn(
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  selectedProviderTurnId: OrchestrationV2ProviderTurn["id"],
): string | undefined {
  const selected = providerTurns.find((turn) => turn.id === selectedProviderTurnId);
  if (selected === undefined) return undefined;
  return providerTurns
    .filter((turn) => turn.ordinal > selected.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .map((turn) => turn.nativeTurnRef?.nativeId)
    .find((nativeId): nativeId is string => nativeId !== null && nativeId !== undefined);
}

function toolStatus(part: ToolPart): {
  readonly node: OrchestrationV2ExecutionNode["status"];
  readonly item: OrchestrationV2TurnItem["status"];
} {
  switch (part.state.status) {
    case "pending":
      return { node: "pending", item: "pending" };
    case "running":
      return { node: "running", item: "running" };
    case "completed":
      return openCodeCommandFailed(part.tool, part.state.metadata)
        ? { node: "failed", item: "failed" }
        : { node: "completed", item: "completed" };
    case "error":
      // Stop marks in-flight tools this way; OpenCode's own UI shows them as cancelled.
      return part.state.metadata?.["interrupted"] === true ||
        part.state.error === "Tool execution aborted" ||
        (part.tool === "task" && part.state.error === "Task cancelled")
        ? { node: "interrupted", item: "interrupted" }
        : { node: "failed", item: "failed" };
  }
}

function toolInput(part: ToolPart): Record<string, unknown> {
  return part.state.input;
}

function toolOutput(part: ToolPart): string | undefined {
  if (part.state.status === "completed") return part.state.output;
  if (part.state.status === "error") return part.state.error;
  return undefined;
}

function toolStartedAt(part: ToolPart, now: DateTime.Utc): DateTime.Utc {
  return dateTimeFromEpoch(
    part.state.status === "pending" ? undefined : part.state.time.start,
    now,
  );
}

function toolCompletedAt(part: ToolPart, now: DateTime.Utc): DateTime.Utc | null {
  return part.state.status === "completed" || part.state.status === "error"
    ? dateTimeFromEpoch(part.state.time.end, now)
    : null;
}

function toolTitle(part: ToolPart): string | null {
  return part.state.status === "running" || part.state.status === "completed"
    ? (part.state.title ?? null)
    : null;
}

function toolModel(part: ToolPart): string | null {
  const metadata =
    part.state.status === "running" ||
    part.state.status === "completed" ||
    part.state.status === "error"
      ? part.state.metadata
      : undefined;
  const model = recordValue(metadata, "model");
  const providerId = recordString(model, "providerID", "providerId");
  const modelId = recordString(model, "modelID", "modelId", "id");
  return providerId !== undefined && modelId !== undefined ? `${providerId}/${modelId}` : null;
}

function taskSessionId(part: ToolPart): string | null {
  const metadata =
    part.state.status === "running" ||
    part.state.status === "completed" ||
    part.state.status === "error"
      ? part.state.metadata
      : undefined;
  return recordString(metadata, "sessionId", "sessionID") ?? null;
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly nativeSession: OpenCodeSession;
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  const createdAt = dateTimeFromEpoch(input.nativeSession.time.created, input.now);
  return {
    id: input.idAllocator.derive.providerThread({
      driver: OPENCODE_PROVIDER,
      nativeThreadId: input.nativeSession.id,
    }),
    driver: OPENCODE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: OPENCODE_PROVIDER,
      nativeId: input.nativeSession.id,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    createdAt,
    updatedAt: dateTimeFromEpoch(input.nativeSession.time.updated, input.now),
  };
}

function providerRef(nativeId: string, strength: "strong" | "weak" = "strong") {
  return {
    driver: OPENCODE_PROVIDER,
    nativeId,
    strength,
  } satisfies OrchestrationV2ProviderRef;
}

function openCodeErrorMessage(event: Extract<OpenCodeEvent, { type: "session.error" }>): string {
  const error = event.properties.error;
  if (error === undefined) return "OpenCode session failed without an error payload.";
  const statusCode = recordValue(error.data, "statusCode");
  return (
    readableProviderErrorMessage(
      recordString(error.data, "message"),
      typeof statusCode === "number" ? statusCode : undefined,
      recordString(error.data, "responseBody"),
    ) ?? error.name
  );
}

function openCodeFreeLimitFailure(
  status: OpenCodeRetryStatus,
  resetAtMs: number | null,
): OrchestrationV2ProviderFailure {
  const link = status.action?.link?.trim();
  return makeProviderFailure({
    driver: OPENCODE_PROVIDER,
    class: "usage_limit",
    code: "free_tier_limit",
    retryable: true,
    resetAt: resetAtMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(resetAtMs)),
    message: `OpenCode's free limit is reached. Switch to another provider to keep working now${link ? `, or upgrade at ${link}` : ""}.`,
    detail: status.message,
  });
}

function terminalStatusForError(
  event: Extract<OpenCodeEvent, { type: "session.error" }>,
  turn: ActiveOpenCodeTurn,
): TerminalTurnStatus {
  return turn.interrupted || turn.stoppedByDecline || isMessageAbortedError(event)
    ? "interrupted"
    : "failed";
}

// Events of one session's work; other events update adapter bookkeeping and are never held.
function sessionWorkEventSessionId(event: OpenCodeEvent): string | undefined {
  switch (event.type) {
    case "message.part.updated":
      return event.properties.part.sessionID;
    case "message.updated":
    case "message.part.delta":
    case "todo.updated":
    case "session.compacted":
    case "session.status":
    case "session.idle":
    case "session.error":
    case "permission.asked":
    case "question.asked":
      return event.properties.sessionID;
    default:
      return undefined;
  }
}

// Which pending running text must be published before this event's output: none for events
// that emit nothing, one session's for its own part, message and todo updates, else all.
function textFlushScope(event: OpenCodeEvent): { readonly sessionId?: string } | null {
  switch (event.type) {
    case "message.part.updated":
      return { sessionId: event.properties.part.sessionID };
    case "message.updated":
    case "todo.updated":
    case "session.compacted":
      return { sessionId: event.properties.sessionID };
    case "session.status":
    case "session.idle":
    case "session.error":
    case "session.deleted":
    case "permission.asked":
    case "question.asked":
    case "permission.replied":
    case "question.replied":
    case "question.rejected":
      return {};
    default:
      return null;
  }
}

function isMessageAbortedError(event: Extract<OpenCodeEvent, { type: "session.error" }>): boolean {
  return event.properties.error?.name === "MessageAbortedError";
}

// Node's fetch reports these when the connection failed before the request was sent.
const OPENCODE_UNSENT_REQUEST_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

// Only an HTTP error reply (the SDK puts its status on `cause`) or an unsent request
// proves OpenCode did not take a prompt; a reset or timeout after sending is ambiguous.
function isOpenCodePromptRejected(error: unknown): boolean {
  const cause = OpenCodeRuntime.isOpenCodeRuntimeError(error) ? error.cause : error;
  if (!(cause instanceof Error)) return false;
  const reason = cause.cause as { readonly status?: unknown; readonly code?: unknown } | undefined;
  return (
    typeof reason?.status === "number" ||
    (typeof reason?.code === "string" && OPENCODE_UNSENT_REQUEST_CODES.has(reason.code))
  );
}

function isOpenCodeNotFound(cause: unknown): boolean {
  const seen = new Set<unknown>();
  const queue: Array<unknown> = [cause];
  for (let steps = 0; queue.length > 0 && steps < 32; steps += 1) {
    const node = queue.shift();
    if (node === null || typeof node !== "object" || seen.has(node)) {
      continue;
    }
    seen.add(node);
    const record = node as Record<string, unknown>;

    const response = record.response;
    const statuses = [
      record.status,
      record.statusCode,
      response !== null && typeof response === "object"
        ? (response as { readonly status?: unknown }).status
        : undefined,
    ].filter((status): status is number => typeof status === "number");
    if (statuses.includes(404)) {
      return true;
    }
    if (statuses.length > 0) {
      continue;
    }

    const name = record.name;
    if (typeof name === "string" && name.toLowerCase() === "notfounderror") {
      return true;
    }

    for (const key of ["cause", "body", "error", "data"] as const) {
      if (record[key] !== undefined) {
        queue.push(record[key]);
      }
    }
  }
  return false;
}

function unwrapData<A>(operation: string, result: { readonly data?: A }): NonNullable<A> {
  if (result.data === undefined) {
    throw new OpenCodeRuntime.OpenCodeRuntimeError({
      operation,
      detail: `OpenCode ${operation} returned no response payload.`,
    });
  }
  return result.data as NonNullable<A>;
}

export const makeOpenCodeAdapter = Effect.fn("makeOpenCodeAdapter")(function* (
  options: OpenCodeAdapterOptions,
) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const messageIdClock = yield* Ref.make({ epochMillis: -1, counter: 0 });

  // The user's skill switches ride along, or a turn would drop them. Subagents
  // get their root thread's.
  const parentPermissionRules = Effect.fnUntraced(function* (
    state: OpenCodeThreadState,
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ) {
    let root = state;
    while (root.parentSubagent !== null) root = root.parentSubagent.parentState;
    const appThreadId = root.providerThread.appThreadId;
    const tools = appThreadId === null ? undefined : (yield* mcpSessions.read(appThreadId))?.tools;
    return openCodePermissionRules(policy, tools?.disabledSkills);
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver: OPENCODE_PROVIDER,
    checksVersionAtHandshake: true,
    getCapabilities: Effect.fn("OpencodeAdapter.getCapabilities")(function () {
      return Effect.succeed(OpenCodeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("OpencodeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("OpenCodeAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const scope = yield* Effect.scope;
        const cwd = input.runtimePolicy.cwd ?? host.paths.cwd;
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const environment = {
          ...options.environment,
          ...ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy),
        };
        const connection = yield* runtime.connectToOpenCodeServer({
          binaryPath: options.settings.binaryPath,
          directory: cwd,
          serverUrl: options.settings.serverUrl,
          ...(settingsSecretLiteral(options.settings.serverPassword)
            ? { serverPassword: settingsSecretLiteral(options.settings.serverPassword) }
            : {}),
          // An external server keeps the environment it was started with.
          environment,
        });
        const broken = brokenVersionDetail({
          name: "OpenCode",
          version: connection.version,
          advisory: yield* host.compatibility(OPENCODE_PROVIDER, connection.version),
        });
        if (broken !== undefined) {
          return yield* new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "runtime",
            detail: broken,
          });
        }
        const client = yield* runtime.createOpenCodeSdkClient({
          baseUrl: connection.url,
          directory: cwd,
          ...(connection.serverPassword !== undefined
            ? { serverPassword: connection.serverPassword }
            : {}),
        });

        const mcpSession = yield* mcpSessions.read(input.threadId);
        const hasT3Mcp = mcpSession !== undefined && !connection.external;
        const orchestrationSystemPrompt = t3OrchestrationSystemPrompt(
          hasT3Mcp && McpProviderSession.wantsOrchestrationInstructions(mcpSession),
          mcpSession?.capabilities?.has("device") === true,
          mcpSession?.capabilities?.has("preview") === true,
        );
        if (hasT3Mcp) {
          yield* OpenCodeRuntime.runOpenCodeSdk("mcp.add", () =>
            client.mcp.add({
              name: T3_MCP_SERVER_NAME,
              config: {
                type: "remote",
                url: mcpSession.endpoint,
                headers: openCodeT3McpHeaders(mcpSession.authorizationHeader),
                oauth: false,
              },
            }),
          );
        }
        // A server T3 starts serves this session alone. An external one shares
        // added servers with every client in the directory, including threads
        // that switched them off, so it gets none, like T3's own. One that fails
        // to register must not stop the session.
        yield* Effect.forEach(
          connection.external
            ? []
            : ((yield* McpProviderSession.withCommandsOnFirstUse(mcpSession, {
                agent: "opencode",
                cwd,
                environment,
              }))?.tools?.servers ?? []),
          (server) =>
            OpenCodeRuntime.runOpenCodeSdk("mcp.add", () =>
              client.mcp.add({
                name: server.name,
                config:
                  server.transport.type === "stdio"
                    ? {
                        type: "local",
                        command: [server.transport.command, ...server.transport.args],
                        environment: mcpServerVariableRecord(server.transport.env),
                      }
                    : {
                        type: "remote",
                        url: server.transport.url,
                        headers: mcpServerVariableRecord(server.transport.headers),
                      },
              }),
            ).pipe(
              Effect.flatMap((response) => {
                const status = response.data?.[server.name]?.status;
                return status === undefined || status === "connected"
                  ? Effect.void
                  : Effect.logWarning("OpenCode did not connect an MCP server.", {
                      server: server.name,
                      status,
                    });
              }),
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not add an MCP server to OpenCode.", {
                  server: server.name,
                  errorTag: causeErrorTag(cause),
                  reasonCount: cause.reasons.length,
                }),
              ),
              // OpenCode answers when the server is up, or after 30 seconds or more. The session waits
              // as long as Codex does for a cold npx or uvx server, a later one still joins.
              Effect.forkIn(scope, { startImmediately: true }),
              Effect.flatMap((start) => Effect.timeoutOption(Fiber.await(start), "10 seconds")),
            ),
          { concurrency: "unbounded", discard: true },
        );

        const now = yield* DateTime.now;
        let sessionEntity: OrchestrationV2ProviderSession = {
          id: input.providerSessionId,
          driver: OPENCODE_PROVIDER,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd,
          model: input.modelSelection.model,
          capabilities: OpenCodeProviderCapabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent, Cause.Done>();
        let nativeStreamFailure: OrchestrationV2ProviderFailure | null = null;
        const threads = new Map<string, OpenCodeThreadState>();
        const variantCache: OpenCodeRuntime.OpenCodeVariantCache = new Map();
        const servedModels: ServedModelCache = new Map();
        // OpenCode reads its config once per server; undefined until read.
        let compactionConfig: { readonly value: OpenCodeCompactionConfig | undefined } | undefined;
        // A server T3 did not start may run with another output cap; OpenCode does not report it.
        const outputTokenMax =
          (connection.external
            ? undefined
            : Number.parseInt(
                options.environment.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX ?? "",
                10,
              )) || OPENCODE_OUTPUT_TOKEN_MAX;
        const readCompactionConfig = Effect.fnUntraced(function* () {
          if (compactionConfig !== undefined) return;
          const response = yield* OpenCodeRuntime.runOpenCodeSdk("config.get", (signal) =>
            client.config.get({}, { signal }),
          ).pipe(
            Effect.timeout("10 seconds"),
            Effect.orElseSucceed(() => undefined),
          );
          if (response?.data !== undefined) compactionConfig = { value: response.data.compaction };
        });
        const autoCompactThresholdFor = (model: string) =>
          compactionConfig === undefined
            ? undefined
            : openCodeAutoCompactThreshold({
                limit: variantCache.get(model.trim())?.limit,
                compaction: compactionConfig.value,
                outputTokenMax,
              });
        // Kept out of stored token usage so nothing outside background compaction changes.
        const compactionThreshold = Effect.fnUntraced(function* (nativeThreadId: string) {
          const model = threads.get(nativeThreadId)?.compactionModel;
          return model !== undefined && (yield* backgroundCompactionEnabled)
            ? autoCompactThresholdFor(model)
            : undefined;
        });
        const commandReceipts = new Map<string, Deferred.Deferred<void>>();
        const commandControllers = new Map<string, Set<AbortController>>();
        const pendingRequests = new Map<string, PendingOpenCodeRequest>();
        const pendingRequestsByNativeId = new Map<string, PendingOpenCodeRequest>();
        const declineStoppedTurnIds = new Set<string>();
        const subagentsByNativeItemId = new Map<string, OpenCodeSubagentContext>();
        const subagentsByChildSessionId = new Map<string, OpenCodeSubagentContext>();
        const relatedSessionOwners = new Map<string, OpenCodeThreadState>();
        // Busy children outlive parent settlement; keep their server open.
        const busySessionIds = new Set<string>();
        // A background task returns before its new child session reports busy.
        const unstartedSessionIds = new Set<string>();
        // A child can error before any turn of it is projected; its next idle settles the launch.
        const sessionErrorOutcomes = new Map<string, TerminalTurnStatus>();
        // Remember settled requests across routing retries to prevent resurrection; only recent IDs matter.
        const settledNativeRequestIds = new Set<string>();
        const pendingChildRequestRoutes = new Set<string>();
        const rememberSettledRequest = (nativeRequestId: string) => {
          if (settledNativeRequestIds.size >= 2_048) settledNativeRequestIds.clear();
          settledNativeRequestIds.add(nativeRequestId);
        };
        // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Session closure aborts this stream independently of the creation fiber.
        const abortController = new AbortController();
        let closing = false;
        let hasConnected = false;
        // Orders native events with turn installation, so a held wake replays before later events.
        const eventPermit = Semaphore.makeUnsafe(1);

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) =>
          Queue.offer(events, event).pipe(Effect.asVoid);

        const logProtocolEvent = makeOpenCodeProtocolLogger({
          nativeEventLogger: options.nativeEventLogger,
          idAllocator,
          providerInstanceId: options.instanceId,
          providerSessionId: input.providerSessionId,
          threadId: input.threadId,
        });

        const sdkCall = <A>(
          method: string,
          payload: unknown,
          call: (signal: AbortSignal) => Promise<A>,
        ): Effect.Effect<A, OpenCodeRuntime.OpenCodeRuntimeError> =>
          logProtocolEvent({
            direction: "outgoing",
            messageKind: "request",
            method,
            payload,
          }).pipe(
            Effect.andThen(OpenCodeRuntime.runOpenCodeSdk(method, call)),
            Effect.tap((response) =>
              logProtocolEvent({
                direction: "incoming",
                messageKind: "response",
                method,
                payload: sdkResponseForRawLog(response),
              }),
            ),
          );

        const abortDescendants = Effect.fn("OpencodeAdapter.abortDescendants")(function* (
          rootId: string,
        ) {
          const visited = new Set([rootId]);
          const semaphore = Semaphore.makeUnsafe(8);
          const visit = Effect.fn("OpencodeAdapter.visit")(function* (
            sessionId: string,
            abort: boolean,
          ): Effect.fn.Return<OpenCodeRuntime.OpenCodeRuntimeError | undefined> {
            const abortResult = abort
              ? yield* sdkCall("session.abort", { sessionID: sessionId }, (signal) =>
                  client.session.abort({ sessionID: sessionId }, { signal }),
                ).pipe(
                  semaphore.withPermit,
                  Effect.catchIf(isOpenCodeNotFound, () => Effect.void),
                  Effect.result,
                )
              : undefined;
            const childrenResult = yield* sdkCall(
              "session.children",
              { sessionID: sessionId },
              (signal) => client.session.children({ sessionID: sessionId }, { signal }),
            ).pipe(
              semaphore.withPermit,
              Effect.catchIf(isOpenCodeNotFound, () => Effect.void),
              Effect.result,
            );
            const firstFailure = abortResult?._tag === "Failure" ? abortResult.failure : undefined;
            if (childrenResult._tag === "Failure") return firstFailure ?? childrenResult.failure;
            const fresh = (childrenResult.success?.data ?? []).filter((child) => {
              if (visited.has(child.id)) return false;
              visited.add(child.id);
              return true;
            });
            const failures = yield* Effect.forEach(fresh, (child) => visit(child.id, true), {
              concurrency: 8,
            });
            return firstFailure ?? failures.find((failure) => failure !== undefined);
          });
          const failure = yield* visit(rootId, false);
          if (failure) return yield* failure;
        }, Effect.timeout("15 seconds"));

        const updateProviderSession =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            status: OrchestrationV2ProviderSession["status"],
            lastError: string | null = sessionEntity.lastError,
          ) {
            const updatedAt = yield* DateTime.now;
            sessionEntity = { ...sessionEntity, status, lastError, updatedAt };
            yield* emitProviderEvent({
              type: "provider_session.updated",
              driver: OPENCODE_PROVIDER,
              providerSession: sessionEntity,
            });
          });

        const updateProviderThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            state: OpenCodeThreadState,
            patch: Partial<OrchestrationV2ProviderThread>,
          ) {
            const updatedAt = yield* DateTime.now;
            state.providerThread = { ...state.providerThread, ...patch, updatedAt };
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: OPENCODE_PROVIDER,
              providerThread: state.providerThread,
            });
          });

        const itemOrdinal = (turn: ActiveOpenCodeTurn, nativeItemId: string): number => {
          const existing = turn.itemOrdinals.get(nativeItemId);
          if (existing !== undefined) return existing;
          const ordinal = turn.nextItemOrdinal++;
          turn.itemOrdinals.set(nativeItemId, ordinal);
          return ordinal;
        };

        // Untraced: running turns report after every step.
        const emitProviderTurn = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          status: OrchestrationV2ProviderTurn["status"],
          completedAt: DateTime.Utc | null,
          promptDropped = false,
          runningUsageAt: DateTime.Utc | null = null,
        ) {
          const contextWindow = variantCache.get(turn.modelSelection.model.trim())?.contextWindow;
          const providerTurn: OrchestrationV2ProviderTurn = {
            ...turn.providerTurn,
            ...(completedAt === null && runningUsageAt !== null
              ? openCodeContextUsage(turn.usage.lastStep, contextWindow, runningUsageAt)
              : {}),
            nativeTurnRef:
              turn.nativeUserMessageId === null
                ? turn.providerTurn.nativeTurnRef
                : providerRef(turn.nativeUserMessageId, "weak"),
            status,
            completedAt,
            ...(promptDropped ? { promptDropped: true } : {}),
            ...(completedAt === null
              ? {}
              : {
                  turnTokenUsage:
                    turn.usage.partIds.size === 0
                      ? {
                          usageScope: "main_agent" as const,
                          usageStatus: "unavailable" as const,
                          hasSubagents: turn.usage.hasSubagents,
                        }
                      : {
                          usageScope: "main_agent" as const,
                          usageStatus:
                            status === "completed" &&
                            turn.usage.complete &&
                            turn.usage.unresolvedStepsByMessageId.size === 0
                              ? ("complete" as const)
                              : ("partial" as const),
                          inputTokens: turn.usage.inputTokens,
                          cachedInputTokens: turn.usage.cachedInputTokens,
                          cacheCreationTokens: turn.usage.cacheCreationTokens,
                          outputTokens: turn.usage.outputTokens,
                          reasoningTokens: turn.usage.reasoningTokens,
                          hasSubagents: turn.usage.hasSubagents,
                        },
                  ...openCodeContextUsage(turn.usage.lastStep, contextWindow, completedAt),
                }),
          };
          state.providerTurns.set(String(providerTurn.id), providerTurn);
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: OPENCODE_PROVIDER,
            threadId: turn.threadId,
            providerTurn,
          });
        });

        const emitRetry = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          status: "running" | TerminalTurnStatus,
          failure?: OrchestrationV2ProviderFailure,
        ) {
          const retry = turn.retry;
          const reason = failure ?? retry?.failure;
          if (retry === null || reason === undefined) return;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: OPENCODE_PROVIDER,
              failure: reason,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              itemOrdinal: itemOrdinal(turn, `terminal-failure:${turn.providerTurnId}`),
              retry: retry.retry,
              status,
              startedAt: retry.startedAt,
              updatedAt: now,
            }),
          });
        });

        const updateRetry = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          status: OpenCodeRetryStatus,
        ) {
          const now = yield* DateTime.now;
          const nowMs = DateTime.toEpochMillis(now);
          const { failure, retryDelayMs } = openCodeRetryFailure(status, nowMs);
          turn.retry = {
            retry: {
              attempt: Number.isFinite(status.attempt)
                ? Math.max(1, Math.trunc(status.attempt))
                : 1,
              maxAttempts: null,
              retryDelayMs,
            },
            failure: withRetryResetAt(failure, turn.retry?.failure),
            startedAt: turn.retry?.startedAt ?? now,
          };
          yield* emitRetry(state, turn, "running");
        });

        const settleRetry = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
        ) {
          if (turn.retry === null) return;
          yield* emitRetry(state, turn, "completed");
          turn.retry = null;
        });

        // Background compaction starts from usage a running turn reports after each step.
        const reportRunningUsage = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
        ) {
          if (
            !turn.isRoot ||
            turn.finalized ||
            turn.usage.lastStep === null ||
            !(yield* backgroundCompactionEnabled)
          )
            return;
          yield* emitProviderTurn(state, turn, "running", null, false, yield* DateTime.now);
        });

        const emitTextPart = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          part: OpenCodeTextPart,
          forceCompleted = false,
          coalesced = false,
        ) {
          if (part.type === "text" && (part.ignored === true || part.synthetic === true)) return;
          if (part.text.length === 0) return;
          // Completion replays parts that may predate the retry.
          if (!forceCompleted && turn.retry !== null) yield* settleRetry(state, turn);
          const emittedAt = yield* DateTime.now;
          const isCompleted = forceCompleted || part.time?.end !== undefined;
          const startedAt = dateTimeFromEpoch(part.time?.start, emittedAt);
          const completedAt = isCompleted ? dateTimeFromEpoch(part.time?.end, emittedAt) : null;
          const nativeItemRef = providerRef(part.id);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          const ordinal = itemOrdinal(turn, part.id);
          const kind = part.type === "text" ? "assistant_message" : "reasoning";
          const runningNode = isCompleted
            ? null
            : runningTextNodeKey(state, part, DateTime.toEpochMillis(startedAt));
          const out: Array<ProviderAdapter.ProviderAdapterEvent> = [];
          const sendsNode = runningNode === null || runningNode !== turn.lastRunningTextNode;
          if (sendsNode) {
            out.push({
              type: "node.updated",
              driver: OPENCODE_PROVIDER,
              node: {
                id: nodeId,
                threadId: turn.threadId,
                runId: turn.runId,
                parentNodeId: turn.rootNodeId,
                rootNodeId: turn.rootNodeId,
                kind,
                status: isCompleted ? "completed" : "running",
                countsForRun: false,
                providerThreadId: state.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt,
                completedAt,
              },
            });
          }
          if (part.type === "text") {
            const messageId = idAllocator.derive.messageFromProviderItem({
              driver: OPENCODE_PROVIDER,
              nativeItemId: part.id,
            });
            const message: OrchestrationV2ConversationMessage = {
              createdBy: "agent",
              creationSource: "provider",
              id: messageId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId,
              role: "assistant",
              text: part.text,
              attachments: [],
              streaming: !isCompleted,
              createdAt: startedAt,
              updatedAt: emittedAt,
            };
            out.push({
              type: "message.updated",
              driver: OPENCODE_PROVIDER,
              message,
            });
            out.push({
              type: "turn_item.updated",
              driver: OPENCODE_PROVIDER,
              turnItem: {
                id: turnItemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId,
                providerThreadId: state.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status: isCompleted ? "completed" : "running",
                title: null,
                startedAt,
                completedAt,
                updatedAt: emittedAt,
                type: "assistant_message",
                messageId,
                text: part.text,
                streaming: !isCompleted,
              },
            });
          } else {
            out.push({
              type: "turn_item.updated",
              driver: OPENCODE_PROVIDER,
              turnItem: {
                id: turnItemId,
                threadId: turn.threadId,
                runId: turn.runId,
                nodeId,
                providerThreadId: state.providerThread.id,
                providerTurnId: turn.providerTurnId,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status: isCompleted ? "completed" : "running",
                title: null,
                startedAt,
                completedAt,
                updatedAt: emittedAt,
                type: "reasoning",
                text: part.text,
                streaming: !isCompleted,
              },
            });
          }
          // A deferred snapshot is published in one step so it never lands after the turn's completion.
          yield* Effect.sync(() => {
            if (coalesced && turn.finalized) return;
            Queue.offerAllUnsafe(events, out);
            if (sendsNode) turn.lastRunningTextNode = runningNode;
          });
        });

        // Running text deltas of the part last sent wait here; the latest snapshot is sent once per
        // window, and before any other native event or a switch to another part.
        const pendingText = new Map<
          ActiveOpenCodeTurn,
          { readonly state: OpenCodeThreadState; readonly part: OpenCodeTextPart }
        >();
        let textFlusher: object | null = null;

        const flushPendingText = Effect.fnUntraced(function* (sessionId?: string) {
          for (const [turn, { state, part }] of Array.from(pendingText)) {
            if (sessionId !== undefined && state.nativeSessionId !== sessionId) continue;
            if (pendingText.get(turn)?.part !== part) continue;
            pendingText.delete(turn);
            yield* emitTextPart(state, turn, part, false, true);
          }
        });

        const scheduleTextFlush = Effect.suspend(() => {
          if (textFlusher !== null) return Effect.void;
          const flusher = {};
          textFlusher = flusher;
          return Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(OPENCODE_TEXT_COALESCE_WINDOW);
              const clean = yield* eventPermit.withPermit(
                Effect.suspend(() => {
                  if (pendingText.size > 0) return flushPendingText().pipe(Effect.as(false));
                  // Released under the permit, so the next deferred delta starts a new flusher.
                  textFlusher = null;
                  return Effect.succeed(true);
                }),
              );
              if (clean) return;
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (textFlusher === flusher) textFlusher = null;
              }),
            ),
            Effect.forkIn(scope),
            Effect.asVoid,
          );
        });

        // A child turn's ordinal never exceeds its user message's position in the session, and that
        // position survives restarts, so it stays above every ordinal allocated before.
        const storedUserMessagePosition = Effect.fnUntraced(function* (
          childSessionId: string,
          messageId: string,
        ) {
          const response = yield* sdkCall("session.messages", { sessionID: childSessionId }, () =>
            client.session.messages({ sessionID: childSessionId }),
          );
          const userMessageIds = unwrapData("session.messages", response).flatMap((entry) =>
            entry.info.role === "user" ? [entry.info.id] : [],
          );
          const index = userMessageIds.indexOf(messageId);
          return (index === -1 ? userMessageIds.length : index) + 1;
        });

        const emitSubagent = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          part: ToolPart,
          childOutcome?: TerminalTurnStatus,
        ) {
          const now = yield* DateTime.now;
          const nativeItemRef = providerRef(part.id);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          turn.usage.hasSubagents = true;
          const input = toolInput(part);
          const prompt = recordString(input, "prompt") ?? "";
          const title = toolTitle(part) ?? recordString(input, "description") ?? null;
          let context = subagentsByNativeItemId.get(part.id);
          if (context === undefined) {
            context = {
              nativeItemId: part.id,
              nodeId,
              parentState: state,
              parentTurn: turn,
              prompt,
              title,
              startedAt: toolStartedAt(part, now),
              childSessionId: null,
              childThreadId: null,
              childProviderThreadId: null,
              model: null,
              result: null,
              launch: null,
            };
            subagentsByNativeItemId.set(part.id, context);
          }
          context.model = toolModel(part) ?? context.model;
          const childSessionId = taskSessionId(part);
          if (childSessionId !== null && context.childSessionId === null) {
            context.childSessionId = childSessionId;
            context.childThreadId = idAllocator.derive.subagentThread({
              driver: OPENCODE_PROVIDER,
              nativeThreadId: childSessionId,
            });
            context.childProviderThreadId = idAllocator.derive.providerThread({
              driver: OPENCODE_PROVIDER,
              nativeThreadId: childSessionId,
            });
            subagentsByChildSessionId.set(childSessionId, context);
            relatedSessionOwners.set(childSessionId, state);
            const childModelSelection: ModelSelection = {
              instanceId: options.instanceId,
              model: context.model ?? turn.modelSelection.model,
            };
            const childThread = makeSubagentChildThread({
              parentThread: turn.appThread,
              childThreadId: context.childThreadId,
              parentNodeId: nodeId,
              activeProviderThreadId: context.childProviderThreadId,
              providerInstanceId: options.instanceId,
              modelSelection: childModelSelection,
              title: subagentThreadTitle({
                parentTitle: turn.appThread.title,
                title,
                prompt,
                ordinal: itemOrdinal(turn, part.id),
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            const childProviderThread: OrchestrationV2ProviderThread = {
              id: context.childProviderThreadId,
              driver: OPENCODE_PROVIDER,
              providerInstanceId: options.instanceId,
              providerSessionId: inputProviderSessionId,
              appThreadId: context.childThreadId,
              ownerNodeId: nodeId,
              nativeThreadRef: providerRef(childSessionId),
              nativeConversationHeadRef: null,
              status: "active",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            };
            const childSessionResponse = yield* sdkCall(
              "session.get",
              { sessionID: childSessionId },
              () => client.session.get({ sessionID: childSessionId }),
            );
            const nativeChildSession = unwrapData("session.get", childSessionResponse);
            const parentRules = yield* parentPermissionRules(state, turn.runtimePolicy);
            const knownChild = threads.get(childSessionId);
            const resumedChild = knownChild?.parentSubagent == null ? undefined : knownChild;
            const resumingUnknownChild =
              resumedChild === undefined && recordString(input, "task_id") === childSessionId;
            // A child T3 wrote before the marker existed holds parent rules T3 no longer knows.
            const childPermission = openCodeChildPermissionRules(
              parentRules,
              nativeChildSession.permission ?? [],
              resumedChild?.inheritedPermission ??
                (resumingUnknownChild ? OPENCODE_POLICY_DENIES : []),
            );
            yield* sdkCall(
              "session.update",
              { sessionID: childSessionId, permission: childPermission },
              () =>
                client.session.update({
                  sessionID: childSessionId,
                  permission: childPermission,
                }),
            );
            // A Task call with task_id resumes the child, whose earlier turns already hold ordinals.
            const nextChildTurnOrdinal =
              resumedChild === undefined
                ? resumingUnknownChild
                  ? null
                  : 1
                : resumedChild.nextChildTurnOrdinal;
            threads.set(childSessionId, {
              nativeSessionId: childSessionId,
              providerThread: childProviderThread,
              appThread: childThread,
              activeTurn: null,
              providerTurns: new Map(),
              runtimeRequests: new Map(),
              messageRoles: resumedChild?.messageRoles ?? new Map(),
              userMessageIds: resumedChild?.userMessageIds ?? [],
              parentSubagent: context,
              nextChildTurnOrdinal,
              nextAdmissionGeneration: 1,
              wake: null,
              lifecyclePermit: Semaphore.makeUnsafe(1),
              permission: childPermission,
              inheritedPermission: parentRules,
              deliveredAppNotes: new Map(),
            });
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: OPENCODE_PROVIDER,
              appThread: childThread,
            });
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: OPENCODE_PROVIDER,
              providerThread: childProviderThread,
            });
          }
          const output = toolOutput(part);
          if (part.state.status === "completed" && output !== undefined) context.result = output;
          const launchStatus = toolStatus(part);
          context.launch =
            childOutcome === undefined &&
            launchStatus.item === "completed" &&
            context.childSessionId !== null &&
            (busySessionIds.has(context.childSessionId) ||
              unstartedSessionIds.has(context.childSessionId))
              ? part
              : null;
          const status =
            context.launch !== null
              ? ({ node: "running", item: "running" } as const)
              : childOutcome === undefined
                ? launchStatus
                : { node: childOutcome, item: childOutcome };
          const completedAt =
            context.launch !== null
              ? null
              : childOutcome === undefined
                ? toolCompletedAt(part, now)
                : now;
          const subagentStatus: OrchestrationV2Subagent["status"] = status.item;
          const subagent: OrchestrationV2Subagent = {
            id: nodeId,
            threadId: turn.threadId,
            runId: turn.runId,
            parentNodeId: turn.rootNodeId,
            origin: "provider_native",
            createdBy: "agent",
            driver: OPENCODE_PROVIDER,
            providerInstanceId: options.instanceId,
            providerThreadId: context.childProviderThreadId,
            childThreadId: context.childThreadId,
            nativeTaskRef: nativeItemRef,
            prompt,
            title,
            model: context.model,
            status: subagentStatus,
            result: context.result,
            startedAt: context.startedAt,
            completedAt,
            updatedAt: now,
          };
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: nodeId,
              threadId: turn.threadId,
              runId: turn.runId,
              parentNodeId: turn.rootNodeId,
              rootNodeId: turn.rootNodeId,
              kind: "subagent",
              status: status.node,
              countsForRun: false,
              providerThreadId: context.childProviderThreadId ?? state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: context.startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: OPENCODE_PROVIDER,
            subagent,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: itemOrdinal(turn, part.id),
              status: status.item,
              title,
              startedAt: context.startedAt,
              completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: nodeId,
              origin: "provider_native",
              driver: OPENCODE_PROVIDER,
              providerInstanceId: options.instanceId,
              childThreadId: context.childThreadId,
              prompt,
              result: context.result,
            },
          });
        });

        const settleLaunchedSubagents = Effect.fnUntraced(function* (
          childSessionId: string,
          outcome?: TerminalTurnStatus,
        ) {
          const lastTurn = Array.from(threads.get(childSessionId)?.providerTurns.values() ?? []).at(
            -1,
          )?.status;
          const errorOutcome = sessionErrorOutcomes.get(childSessionId);
          sessionErrorOutcomes.delete(childSessionId);
          const childOutcome =
            outcome ??
            errorOutcome ??
            (lastTurn === "interrupted" || lastTurn === "failed" || lastTurn === "cancelled"
              ? lastTurn
              : "completed");
          for (const context of subagentsByNativeItemId.values()) {
            if (context.childSessionId === childSessionId && context.launch !== null) {
              yield* emitSubagent(
                context.parentState,
                context.parentTurn,
                context.launch,
                childOutcome,
              );
            }
          }
        });

        // No idle event settles a launched child that Stop aborts before it reports busy.
        const interruptLaunchedSubagents = Effect.fnUntraced(function* (rootSessionId: string) {
          for (const context of subagentsByNativeItemId.values()) {
            let owner = context.parentState;
            while (owner.parentSubagent !== null) owner = owner.parentSubagent.parentState;
            if (owner.nativeSessionId === rootSessionId && context.launch !== null) {
              yield* emitSubagent(
                context.parentState,
                context.parentTurn,
                context.launch,
                "interrupted",
              );
            }
          }
        });

        const emitToolPart = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          part: ToolPart,
        ) {
          const normalizedTool = part.tool.toLowerCase();
          if (normalizedTool === "task") {
            yield* emitSubagent(state, turn, part);
            return;
          }
          if (normalizedTool === "question") return;
          const now = yield* DateTime.now;
          const status = toolStatus(part);
          const startedAt = toolStartedAt(part, now);
          const completedAt = toolCompletedAt(part, now);
          const nativeItemRef = providerRef(part.id);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.id,
          });
          const base = {
            id: turnItemId,
            threadId: turn.threadId,
            runId: turn.runId,
            nodeId,
            providerThreadId: state.providerThread.id,
            providerTurnId: turn.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal: itemOrdinal(turn, part.id),
            status: status.item,
            title: toolTitle(part),
            startedAt,
            completedAt,
            updatedAt: now,
          } satisfies Pick<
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
            | "status"
            | "title"
            | "startedAt"
            | "completedAt"
            | "updatedAt"
          >;
          const input = toolInput(part);
          const output = toolOutput(part);
          const isNativeTool = part.tool === "code_search" || part.tool === "apply_patch";
          if (!isNativeTool && part.tool.includes("_") && turn.mcpServerNames === undefined) {
            const serverNames = yield* OpenCodeRuntime.runOpenCodeSdk("mcp.status", (signal) =>
              client.mcp.status(undefined, { signal, throwOnError: true }),
            ).pipe(
              Effect.timeout("1 second"),
              Effect.map((response) => Object.keys(response.data ?? {})),
              Effect.catch(() => Effect.void),
            );
            if (serverNames !== undefined) turn.mcpServerNames = serverNames;
          }
          const matchingServers = turn.mcpServerNames?.filter(
            (name) =>
              !isNativeTool && part.tool.startsWith(`${name.replace(/[^a-zA-Z0-9_-]/g, "_")}_`),
          );
          const serverName = matchingServers?.length === 1 ? matchingServers[0] : undefined;
          const presentation =
            serverName === undefined
              ? {}
              : mcpToolPresentation({
                  serverName,
                  toolName: part.tool.slice(serverName.replace(/[^a-zA-Z0-9_-]/g, "_").length + 1),
                  title: toolTitle(part) === part.tool ? undefined : toolTitle(part),
                });
          const files =
            part.state.status === "completed"
              ? part.state.attachments?.map((file) => ({ uri: file.url, mime: file.mime }))
              : undefined;
          const turnItem: OrchestrationV2TurnItem = matchingServers?.length
            ? {
                ...base,
                type: "dynamic_tool",
                ...presentation,
                toolName: part.tool,
                input,
                ...(output === undefined && !files?.length
                  ? {}
                  : { output: openCodeToolOutput(output, files) }),
              }
            : openCodeToolTurnItem(base, {
                name: part.tool,
                input,
                output,
                files,
                completedMetadata:
                  part.state.status === "completed" ? part.state.metadata : undefined,
              });
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: nodeId,
              threadId: turn.threadId,
              runId: turn.runId,
              parentNodeId: turn.rootNodeId,
              rootNodeId: turn.rootNodeId,
              kind: "tool_call",
              status: status.node,
              countsForRun: false,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem,
          });
        });

        const emitTodo = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          todos: ReadonlyArray<OpenCodeTodo>,
        ) {
          const now = yield* DateTime.now;
          if (turn.planId === null) {
            turn.planId = yield* idAllocator.allocate.plan({
              threadId: turn.threadId,
              ...(turn.runId === null ? {} : { runId: turn.runId }),
              driver: OPENCODE_PROVIDER,
            });
          }
          const planId = turn.planId;
          const nativeItemId = `${state.nativeSessionId}:todo:${turn.providerTurnId}`;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId,
          });
          // A cancelled todo is not outstanding work, and plan steps have no
          // cancelled status, so drop it rather than show it as pending.
          const steps: Array<OrchestrationV2PlanStep> = todos.flatMap((todo, index) =>
            todo.status === "cancelled"
              ? []
              : [
                  {
                    id: `${nativeItemId}:${index + 1}`,
                    text: todo.content.trim() || `Todo ${index + 1}`,
                    status:
                      todo.status === "completed"
                        ? "completed"
                        : todo.status === "in_progress"
                          ? "running"
                          : "pending",
                  },
                ],
          );
          const completed = todos.length > 0 && steps.every((step) => step.status === "completed");
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: nodeId,
              threadId: turn.threadId,
              runId: turn.runId,
              parentNodeId: turn.rootNodeId,
              rootNodeId: turn.rootNodeId,
              kind: "todo_list",
              status: completed ? "completed" : "running",
              countsForRun: false,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(nativeItemId, "weak"),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: turn.startedAt,
              completedAt: completed ? now : null,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver: OPENCODE_PROVIDER,
            plan: {
              id: planId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId,
              status: completed ? "completed" : "active",
              kind: "todo_list",
              steps,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: {
              id: turnItemId,
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(nativeItemId, "weak"),
              parentItemId: null,
              ordinal: itemOrdinal(turn, nativeItemId),
              status: completed ? "completed" : "running",
              title: "Todo list",
              startedAt: turn.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "todo_list",
              planId,
              steps,
            },
          });
        });

        const requestQuestions = (request: QuestionRequest) =>
          request.questions.map((question, index) => ({
            id: OpenCodeRuntime.openCodeQuestionId(index, question),
            header: question.header.trim() || `Question ${index + 1}`,
            question: question.question.trim() || question.header.trim() || `Question ${index + 1}`,
            ...(question.multiple === undefined ? {} : { multiSelect: question.multiple }),
            ...(question.custom === undefined ? {} : { allowCustomAnswer: question.custom }),
            options: question.options.map((option) => ({
              label: option.label.trim() || "Option",
              description: option.description.trim() || option.label.trim() || "Option",
            })),
          }));

        const runtimeRequestTurnItem = (
          pending: PendingOpenCodeRequest,
          status: OrchestrationV2TurnItem["status"],
          completedAt: DateTime.Utc | null,
          updatedAt: DateTime.Utc,
        ): OrchestrationV2TurnItem => {
          const base = {
            id: pending.turnItemId,
            threadId: pending.turn.threadId,
            runId: pending.turn.runId,
            nodeId: pending.nodeId,
            providerThreadId: pending.state.providerThread.id,
            providerTurnId: pending.turn.providerTurnId,
            nativeItemRef: providerRef(pending.nativeRequestId),
            parentItemId: null,
            ordinal: itemOrdinal(pending.turn, pending.nativeRequestId),
            status,
            startedAt: pending.createdAt,
            completedAt,
            updatedAt,
          };
          if (pending.question !== undefined) {
            return {
              ...base,
              title: "User input",
              type: "user_input_request",
              requestId: pending.requestId,
              questions: requestQuestions(pending.question),
            };
          }
          const permission = pending.permission;
          if (permission === undefined) {
            throw protocolError(`OpenCode request ${pending.requestId} has no native payload`);
          }
          return {
            ...base,
            title: permission.permission,
            type: "approval_request",
            requestId: pending.requestId,
            requestKind: pending.requestKind === "user_input" ? "command" : pending.requestKind,
            prompt: openCodePermissionPrompt(permission, pending.toolInput),
          };
        };

        const emitRuntimeRequest = Effect.fnUntraced(function* (
          owner: OpenCodeRequestOwner,
          nativeRequestId: string,
          request:
            | { readonly type: "permission"; readonly value: PermissionRequest }
            | { readonly type: "question"; readonly value: QuestionRequest },
        ) {
          if (pendingRequestsByNativeId.has(nativeRequestId)) return;
          const { state, turn, subagent } = owner;
          const now = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: OPENCODE_PROVIDER,
            providerTurnId: turn.providerTurnId,
            nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const turnItemId = idAllocator.derive.approvalTurnItem({ requestId });
          const permissionCallId =
            request.type === "permission" ? request.value.tool?.callID : undefined;
          const permissionTurn =
            permissionCallId === undefined
              ? undefined
              : threads.get(request.value.sessionID)?.activeTurn;
          const permissionToolName =
            permissionCallId === undefined
              ? undefined
              : permissionTurn?.toolNamesByCallId.get(permissionCallId);
          const permissionRequestKind =
            request.type === "permission"
              ? openCodePermissionRequestKind(request.value.permission, permissionToolName)
              : undefined;
          const requestKind: OrchestrationV2RuntimeRequest["kind"] =
            permissionRequestKind ?? "user_input";
          const pending: PendingOpenCodeRequest = {
            requestId,
            nativeRequestId,
            nativeSessionId: request.value.sessionID,
            turn,
            state,
            nodeId,
            parentNodeId: subagent?.nodeId ?? turn.rootNodeId,
            turnItemId,
            requestKind,
            createdAt: now,
            ...(request.type === "permission"
              ? {
                  permission: request.value,
                  ...(permissionCallId === undefined
                    ? {}
                    : { toolInput: permissionTurn?.toolInputsByCallId.get(permissionCallId) }),
                }
              : { question: request.value }),
          };
          pendingRequests.set(String(requestId), pending);
          pendingRequestsByNativeId.set(nativeRequestId, pending);
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: turn.providerTurnId,
            nativeRequestRef: providerRef(nativeRequestId),
            kind: requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: inputProviderSessionId,
              // A rejection's message reaches the model, except the doom-loop guard's, which ends the run.
              ...(request.type === "permission" && request.value.permission !== "doom_loop"
                ? { supportsFeedback: true }
                : {}),
            },
            createdAt: now,
            resolvedAt: null,
          };
          state.runtimeRequests.set(String(requestId), runtimeRequest);
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: nodeId,
              threadId: turn.threadId,
              runId: turn.runId,
              parentNodeId: pending.parentNodeId,
              rootNodeId: turn.rootNodeId,
              kind: request.type === "question" ? "user_input_request" : "approval_request",
              status: "waiting",
              countsForRun: false,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(nativeRequestId),
              runtimeRequestId: requestId,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: runtimeRequestTurnItem(pending, "waiting", null, now),
          });
          // A response can commit as soon as the actionable request is published.
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver: OPENCODE_PROVIDER,
            threadId: turn.threadId,
            runtimeRequest,
          });
          yield* updateProviderSession("waiting", null);
        });

        // OpenCode can ask before the tool part carries its arguments, so a waiting approval
        // gains them when they arrive.
        const refreshPermissionPrompt = Effect.fnUntraced(function* (part: ToolPart) {
          for (const pending of pendingRequests.values()) {
            if (pending.permission?.tool?.callID !== part.callID) continue;
            const updated = { ...pending, toolInput: part.state.input };
            if (
              openCodePermissionPrompt(pending.permission, pending.toolInput) ===
              openCodePermissionPrompt(pending.permission, updated.toolInput)
            )
              continue;
            pendingRequests.set(String(pending.requestId), updated);
            pendingRequestsByNativeId.set(pending.nativeRequestId, updated);
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: OPENCODE_PROVIDER,
              turnItem: runtimeRequestTurnItem(updated, "waiting", null, now),
            });
          }
        });

        const resolveRuntimeRequest = Effect.fnUntraced(function* (
          nativeRequestId: string,
          status: "resolved" | "cancelled",
        ) {
          const pending = pendingRequestsByNativeId.get(nativeRequestId);
          if (pending === undefined) return;
          const now = yield* DateTime.now;
          const current = pending.state.runtimeRequests.get(String(pending.requestId));
          if (current !== undefined) {
            const resolved: OrchestrationV2RuntimeRequest = {
              ...current,
              status,
              resolvedAt: now,
            };
            pending.state.runtimeRequests.set(String(pending.requestId), resolved);
            yield* emitProviderEvent({
              type: "runtime_request.updated",
              driver: OPENCODE_PROVIDER,
              threadId: pending.turn.threadId,
              runtimeRequest: resolved,
            });
          }
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: pending.nodeId,
              threadId: pending.turn.threadId,
              runId: pending.turn.runId,
              parentNodeId: pending.parentNodeId,
              rootNodeId: pending.turn.rootNodeId,
              kind: pending.question === undefined ? "approval_request" : "user_input_request",
              status: status === "resolved" ? "completed" : "cancelled",
              countsForRun: false,
              providerThreadId: pending.state.providerThread.id,
              providerTurnId: pending.turn.providerTurnId,
              nativeItemRef: providerRef(nativeRequestId),
              runtimeRequestId: pending.requestId,
              checkpointScopeId: null,
              startedAt: pending.createdAt,
              completedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: runtimeRequestTurnItem(
              pending,
              status === "resolved" ? "completed" : "cancelled",
              now,
              now,
            ),
          });
          pendingRequests.delete(String(pending.requestId));
          pendingRequestsByNativeId.delete(nativeRequestId);
          const hasOtherPending = Array.from(pendingRequests.values()).some(
            (candidate) => candidate.turn.isRoot,
          );
          if (!hasOtherPending) yield* updateProviderSession("running", null);
        });

        const resolveSessionOwner = Effect.fnUntraced(function* (sessionId: string) {
          const known = threads.get(sessionId) ?? relatedSessionOwners.get(sessionId);
          if (known !== undefined) return known;
          let cursor = sessionId;
          const hops: string[] = [];
          for (let depth = 0; depth < 5; depth += 1) {
            const response = yield* sdkCall("session.get", { sessionID: cursor }, () =>
              client.session.get({ sessionID: cursor }),
            ).pipe(Effect.option);
            const info = Option.getOrUndefined(response)?.data;
            const parentId = info?.parentID;
            if (parentId === undefined) return undefined;
            hops.push(cursor);
            const owner = threads.get(parentId) ?? relatedSessionOwners.get(parentId);
            if (owner !== undefined) {
              for (const hop of hops) relatedSessionOwners.set(hop, owner);
              return owner;
            }
            cursor = parentId;
          }
          return undefined;
        });

        // Full access sets `*: allow`, but OpenCode's doom-loop guard asks with only the agent's
        // rules, so it still asks. "once": an "always" grant would reach every session of the server.
        const answerWithoutAsking = (nativeRequestId: string) =>
          sdkCall("permission.reply", { requestID: nativeRequestId, reply: "once" }, (signal) =>
            client.permission.reply({ requestID: nativeRequestId, reply: "once" }, { signal }),
          ).pipe(
            Effect.timeout("10 seconds"),
            Effect.as(true),
            Effect.tap(() => Effect.sync(() => rememberSettledRequest(nativeRequestId))),
            Effect.catch((cause) =>
              Effect.logWarning("OpenCode request could not be answered for full access", {
                nativeRequestId,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );

        const routeRuntimeRequest = Effect.fnUntraced(function* (
          nativeRequestId: string,
          sessionId: string,
          request:
            | { readonly type: "permission"; readonly value: PermissionRequest }
            | { readonly type: "question"; readonly value: QuestionRequest },
        ) {
          if (pendingChildRequestRoutes.has(nativeRequestId)) return;
          const attempt = Effect.gen(function* () {
            if (
              settledNativeRequestIds.has(nativeRequestId) ||
              pendingRequestsByNativeId.has(nativeRequestId)
            ) {
              return true;
            }
            const state = yield* resolveSessionOwner(sessionId);
            const owner = state === undefined ? undefined : topLevelRequestOwner(state);
            if (owner === undefined) return false;
            if (
              request.type === "permission" &&
              openCodeAllowsEverything(owner.turn.runtimePolicy) &&
              (yield* answerWithoutAsking(nativeRequestId))
            ) {
              return true;
            }
            yield* emitRuntimeRequest(owner, nativeRequestId, request);
            return true;
          });
          if (yield* attempt) return;
          pendingChildRequestRoutes.add(nativeRequestId);
          yield* Effect.gen(function* () {
            for (let retry = 0; retry < 5; retry += 1) {
              yield* Effect.sleep(Duration.millis(Math.min(200 * 2 ** retry, 2_000)));
              if (yield* attempt) return;
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => pendingChildRequestRoutes.delete(nativeRequestId))),
            Effect.forkIn(scope),
          );
        });

        const finalizeTurn = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          status: TerminalTurnStatus,
          terminal?: {
            readonly failure?: OrchestrationV2ProviderFailure;
            readonly threadDisposition?: "reusable" | "broken";
          },
        ) {
          // Once claimed, terminal publication must finish even if the routing budget expires.
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (turn.finalized) return;
              if (nativeStreamFailure !== null) {
                status = "failed";
                terminal = { failure: nativeStreamFailure, threadDisposition: "broken" };
              }
              let lastError = sessionEntity.lastError;
              if (status === "completed" && turn.contextOverflow !== null) {
                status = "failed";
                terminal = { failure: turn.contextOverflow };
                lastError = turn.contextOverflow.message;
              }
              if (turn.retryStop !== null && nativeStreamFailure === null) {
                status = "failed";
                terminal = { failure: turn.retryStop };
                lastError = turn.retryStop.message;
              }
              if (status === "failed" && terminal?.failure !== undefined) {
                terminal = {
                  ...terminal,
                  failure: withRetryResetAt(terminal.failure, turn.retry?.failure),
                };
              }
              turn.finalized = true;
              // Its completed parts below replace any deferred running text.
              pendingText.delete(turn);
              if (turn.priorWakeSettled !== null)
                yield* Deferred.succeed(turn.priorWakeSettled, undefined);
              const completedAt = yield* DateTime.now;
              for (const part of turn.parts.values()) {
                if (part.type === "text" || part.type === "reasoning") {
                  yield* emitTextPart(state, turn, part, true);
                }
              }
              for (const pending of Array.from(pendingRequests.values())) {
                if (
                  pending.turn.providerTurnId === turn.providerTurnId ||
                  pending.nativeSessionId === state.nativeSessionId
                ) {
                  yield* resolveRuntimeRequest(pending.nativeRequestId, "cancelled");
                }
              }
              // Prompts read the catalog only for variants; a completed turn needs its context window.
              const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(turn.modelSelection.model);
              if (status === "completed" && turn.usage.lastStep !== null && parsedModel !== null) {
                yield* restore(
                  OpenCodeRuntime.readOpenCodeCatalogModel(
                    client,
                    parsedModel,
                    undefined,
                    variantCache,
                  ),
                ).pipe(Effect.exit);
              }
              // OpenCode can save a submitted prompt after acknowledging Stop.
              const promptDropped = status === "interrupted" && turn.unsentRootPromptId !== null;
              yield* emitRetry(
                state,
                turn,
                status,
                status === "failed" ? terminal?.failure : undefined,
              );
              yield* emitProviderTurn(state, turn, status, completedAt, promptDropped);
              const threadDisposition = terminal?.threadDisposition ?? "reusable";
              yield* updateProviderThread(state, {
                status: turn.isRoot ? "active" : threadDisposition === "broken" ? "error" : "idle",
                nativeConversationHeadRef:
                  turn.nativeUserMessageId === null
                    ? state.providerThread.nativeConversationHeadRef
                    : providerRef(turn.nativeUserMessageId, "weak"),
              });
              state.activeTurn = null;
              if (!turn.isRoot) {
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver: OPENCODE_PROVIDER,
                  node: {
                    id: turn.rootNodeId,
                    threadId: turn.threadId,
                    runId: null,
                    parentNodeId: null,
                    rootNodeId: turn.rootNodeId,
                    kind: "root_turn",
                    status,
                    countsForRun: false,
                    providerThreadId: state.providerThread.id,
                    providerTurnId: turn.providerTurnId,
                    nativeItemRef: providerRef(state.nativeSessionId),
                    runtimeRequestId: null,
                    checkpointScopeId: null,
                    startedAt: turn.startedAt,
                    completedAt,
                  },
                });
                return;
              }
              const anotherTurnIsActive = Array.from(threads.values()).some(
                (candidate) => candidate.activeTurn?.isRoot === true,
              );
              yield* updateProviderSession(
                anotherTurnIsActive ? "running" : status === "failed" ? "error" : "ready",
                status === "failed" ? lastError : null,
              );
              yield* emitProviderEvent(
                status === "failed"
                  ? {
                      type: "turn.terminal",
                      driver: OPENCODE_PROVIDER,
                      providerThreadId: turn.providerThreadId,
                      providerTurnId: turn.providerTurnId,
                      runOrdinal: turn.runOrdinal,
                      failureItemOrdinal: itemOrdinal(
                        turn,
                        `terminal-failure:${turn.providerTurnId}`,
                      ),
                      status,
                      failure:
                        terminal?.failure ??
                        makeNativeProviderFailure({
                          driver: OPENCODE_PROVIDER,
                          text: sessionEntity.lastError,
                        }),
                      ...(turn.retry === null
                        ? {}
                        : { retry: turn.retry.retry, retryStartedAt: turn.retry.startedAt }),
                      threadDisposition,
                    }
                  : {
                      type: "turn.terminal",
                      driver: OPENCODE_PROVIDER,
                      providerThreadId: turn.providerThreadId,
                      providerTurnId: turn.providerTurnId,
                      runOrdinal: turn.runOrdinal,
                      status,
                      failure: null,
                      ...(promptDropped ? { promptDropped: true as const } : {}),
                      threadDisposition,
                    },
              );
            }),
          );
        });

        // A call, not inline checks: TS keeps earlier narrowing of these mutable fields across yields.
        const turnIsLive = (state: OpenCodeThreadState, turn: ActiveOpenCodeTurn) =>
          state.activeTurn === turn && !turn.finalized && !turn.interrupted;

        const promptAdmissionIsCurrent = (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          generation: number,
        ) =>
          state.activeTurn === turn &&
          !turn.finalized &&
          !turn.interrupted &&
          turn.admissionPending &&
          turn.admissionGeneration === generation;

        const runPromptAdmissionReconciliation = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          generation: number,
        ) {
          while (promptAdmissionIsCurrent(state, turn, generation)) {
            const statusSequence = turn.admissionStatusSequence;
            const status = yield* reconcileOpenCodePromptAdmissionStatus(
              turn,
              generation,
              sdkCall(
                "session.status",
                { sessionID: state.nativeSessionId, generation },
                (signal) => client.session.status(undefined, { signal }),
              ).pipe(
                Effect.match({
                  onFailure: () => "unknown" as const,
                  onSuccess: (response) => {
                    const statuses = unwrapData("session.status", response);
                    const sessionStatus = statuses[state.nativeSessionId];
                    return sessionStatus === undefined || sessionStatus.type === "idle"
                      ? ("idle" as const)
                      : ("busy" as const);
                  },
                }),
              ),
            );
            if (
              state.activeTurn !== turn ||
              status === "stale" ||
              turn.finalized ||
              turn.interrupted ||
              turn.admissionGeneration !== generation
            ) {
              return;
            }
            if (turn.admissionStatusSequence !== statusSequence) {
              turn.admissionPending = true;
              continue;
            }
            if (status === "idle") {
              yield* finalizeTurn(state, turn, "completed");
              return;
            }
            if (status === "busy") return;
            yield* Effect.sleep("250 millis");
          }
        });

        const reconcilePromptAdmission = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
        ) {
          const generation = turn.admissionGeneration;
          if (
            !promptAdmissionIsCurrent(state, turn, generation) ||
            turn.admissionReconciliationGeneration === generation
          ) {
            return;
          }
          turn.admissionReconciliationGeneration = generation;
          yield* runPromptAdmissionReconciliation(state, turn, generation).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (turn.admissionReconciliationGeneration === generation) {
                  turn.admissionReconciliationGeneration = null;
                }
              }),
            ),
            Effect.forkIn(scope),
          );
        });

        const createChildTurn = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          message: Extract<OpenCodeMessage, { role: "user" }>,
        ) {
          if (state.appThread === null || state.parentSubagent === null) return null;
          const ordinal =
            state.nextChildTurnOrdinal ??
            (yield* storedUserMessagePosition(state.nativeSessionId, message.id));
          state.nextChildTurnOrdinal = ordinal + 1;
          const now = yield* DateTime.now;
          const startedAt = dateTimeFromEpoch(message.time.created, now);
          const rootNodeId = idAllocator.derive.nodeFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: `${state.nativeSessionId}:root:${message.id}`,
          });
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: OPENCODE_PROVIDER,
            nativeTurnId: message.id,
          });
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: providerTurnId,
            providerThreadId: state.providerThread.id,
            nodeId: rootNodeId,
            runAttemptId: null,
            nativeTurnRef: providerRef(message.id, "weak"),
            ordinal,
            status: "running",
            startedAt,
            completedAt: null,
          };
          const turn: ActiveOpenCodeTurn = {
            isRoot: false,
            threadId: state.appThread.id,
            runId: null,
            rootNodeId,
            appThread: state.appThread,
            modelSelection: state.appThread.modelSelection,
            runtimePolicy: state.parentSubagent.parentTurn.runtimePolicy,
            agentFeedback: state.parentSubagent.parentTurn.agentFeedback,
            providerTurnId,
            providerThreadId: providerTurn.providerThreadId,
            runOrdinal: state.parentSubagent.parentTurn.runOrdinal,
            startedAt,
            itemOrdinals: new Map(),
            usage: makeOpenCodeTurnTokenUsageAccumulator(),
            parts: new Map(),
            partIdsByMessage: new Map(),
            toolNamesByCallId: new Map(),
            toolInputsByCallId: new Map(),
            providerTurn,
            lastRunningTextNode: null,
            nextItemOrdinal: 1,
            nativeUserMessageId: message.id,
            unsentRootPromptId: null,
            admissionMessageId: null,
            priorWakePromptIds: new Set(),
            priorWakeSettled: null,
            interrupted: false,
            stoppedByDecline: false,
            finalized: false,
            contextOverflow: null,
            retryStop: null,
            planId: null,
            admissionGeneration: 0,
            admissionReconciliationGeneration: null,
            admissionPending: false,
            admissionAccepted: true,
            admissionMessageObserved: true,
            idleDuringAdmission: false,
            admissionUncertain: false,
            admissionStatusSequence: 0,
            admissionSettled: Deferred.makeUnsafe<void>(),
            admissionAbortController: null,
            retry: null,
          };
          state.activeTurn = turn;
          state.providerTurns.set(String(providerTurnId), providerTurn);
          yield* emitProviderEvent({
            type: "node.updated",
            driver: OPENCODE_PROVIDER,
            node: {
              id: rootNodeId,
              threadId: turn.threadId,
              runId: null,
              parentNodeId: null,
              rootNodeId,
              kind: "root_turn",
              status: "running",
              countsForRun: false,
              providerThreadId: state.providerThread.id,
              providerTurnId,
              nativeItemRef: providerRef(message.id, "weak"),
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt: null,
            },
          });
          yield* emitProviderTurn(state, turn, "running", null);
          return turn;
        });

        const projectChildUserPart = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          part: Extract<OpenCodePart, { type: "text" }>,
        ) {
          const now = yield* DateTime.now;
          const messageId = idAllocator.derive.messageFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.messageID,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: OPENCODE_PROVIDER,
            nativeItemId: part.messageID,
          });
          const projected: OrchestrationV2ConversationMessage = {
            createdBy: "agent",
            creationSource: "provider",
            id: messageId,
            threadId: turn.threadId,
            runId: null,
            nodeId: turn.rootNodeId,
            role: "user",
            text: part.text,
            attachments: [],
            streaming: false,
            createdAt: turn.startedAt,
            updatedAt: now,
          };
          yield* emitProviderEvent({
            type: "message.updated",
            driver: OPENCODE_PROVIDER,
            message: projected,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: {
              createdBy: "agent",
              creationSource: "provider",
              id: turnItemId,
              threadId: turn.threadId,
              runId: null,
              nodeId: turn.rootNodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(part.messageID),
              parentItemId: null,
              ordinal: itemOrdinal(turn, part.messageID),
              status: "completed",
              title: null,
              startedAt: projected.createdAt,
              completedAt: now,
              updatedAt: now,
              type: "user_message",
              messageId,
              inputIntent: "turn_start",
              text: part.text,
              attachments: [],
            },
          });
        });

        const emitCompactionItem = Effect.fn("OpenCodeAdapter.emitCompactionItem")(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
        ) {
          const nativeItemId = `${turn.providerTurnId}:compaction`;
          if (turn.itemOrdinals.has(nativeItemId)) return;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: OPENCODE_PROVIDER,
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: OPENCODE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.threadId,
              runId: turn.runId,
              nodeId: turn.rootNodeId,
              providerThreadId: state.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: providerRef(nativeItemId, "weak"),
              parentItemId: null,
              ordinal: itemOrdinal(turn, nativeItemId),
              type: "compaction",
              driver: OPENCODE_PROVIDER,
              status: "completed",
              title: "Context compacted",
              startedAt: turn.startedAt,
              completedAt: now,
              updatedAt: now,
            },
          });
          // The pre-compaction step would otherwise settle the turn as its newest usage.
          turn.usage.lastStep = null;
          if (state.providerThread.contextUsage !== null) {
            yield* updateProviderThread(state, { contextUsage: null });
          }
        });

        const handleMessageUpdated = Effect.fnUntraced(function* (
          event: Extract<OpenCodeEvent, { type: "message.updated" }>,
        ) {
          const state = threads.get(event.properties.sessionID);
          if (state === undefined) return;
          const message = event.properties.info;
          state.messageRoles.set(message.id, message.role);
          if (message.role === "assistant") {
            const usage = state.activeTurn?.usage;
            if (usage === undefined) return;
            const prior = usage.assistantOwnershipByMessageId.get(message.id);
            const ownership =
              prior !== undefined && prior !== "unknown"
                ? prior
                : !message.parentID
                  ? "unknown"
                  : usage.promptMessageIds.has(message.parentID)
                    ? "owned"
                    : "other";
            usage.assistantOwnershipByMessageId.set(message.id, ownership);
            if (ownership !== "unknown") {
              const steps = usage.unresolvedStepsByMessageId.get(message.id);
              if (ownership === "owned") {
                for (const step of steps?.values() ?? []) {
                  accumulateOpenCodeStepUsage(usage, step);
                }
              }
              usage.unresolvedStepsByMessageId.delete(message.id);
              if (ownership === "owned" && steps !== undefined && state.activeTurn !== null) {
                yield* reportRunningUsage(state, state.activeTurn);
              }
            }
            return;
          }
          const commandReceipt = commandReceipts.get(message.id);
          if (commandReceipt) yield* Deferred.succeed(commandReceipt, undefined);
          const isNewUserMessage = !state.userMessageIds.includes(message.id);
          if (isNewUserMessage) state.userMessageIds.push(message.id);
          let turn = state.activeTurn;
          if (turn === null && state.parentSubagent !== null && isNewUserMessage) {
            turn = yield* createChildTurn(state, message);
          }
          const matchesAdmission =
            turn !== null &&
            (turn.admissionMessageId === null || turn.admissionMessageId === message.id);
          if (turn !== null && matchesAdmission) turn.usage.promptMessageIds.add(message.id);
          // Fork and rollback cut here, so a wake this turn took over marks its start.
          if (
            turn !== null &&
            (matchesAdmission || turn.priorWakePromptIds.has(message.id)) &&
            turn.nativeUserMessageId === null
          ) {
            turn.nativeUserMessageId = message.id;
            yield* emitProviderTurn(state, turn, "running", null);
          }
          if (turn !== null && matchesAdmission && turn.admissionPending) {
            if (advanceOpenCodePromptAdmission(turn, "user-message") === "reconcile-idle") {
              yield* reconcilePromptAdmission(state, turn);
            }
          }
        });

        const handlePartUpdated = Effect.fnUntraced(function* (
          event: Extract<OpenCodeEvent, { type: "message.part.updated" }>,
        ) {
          const part = event.properties.part;
          const state = threads.get(part.sessionID);
          const turn = state?.activeTurn;
          if (state === undefined || turn === null || turn === undefined || turn.finalized) return;
          if (part.type === "text" && state.messageRoles.get(part.messageID) === "user") {
            if (!turn.isRoot) yield* projectChildUserPart(state, turn, part);
            return;
          }
          if (part.type === "step-finish") {
            const usage = turn.usage;
            const ownership = usage.assistantOwnershipByMessageId.get(part.messageID);
            if (ownership === "owned") {
              const counted = usage.partIds.has(part.id);
              accumulateOpenCodeStepUsage(usage, part);
              if (!counted) yield* reportRunningUsage(state, turn);
            } else if (
              ownership === "unknown" ||
              (ownership === undefined && !state.messageRoles.has(part.messageID))
            ) {
              const steps =
                usage.unresolvedStepsByMessageId.get(part.messageID) ??
                new Map<string, OpenCodeStepUsage>();
              steps.set(part.id, { id: part.id, tokens: part.tokens });
              usage.unresolvedStepsByMessageId.set(part.messageID, steps);
            }
            return;
          }
          if (part.type === "tool") {
            turn.toolNamesByCallId.set(part.callID, part.tool);
            turn.toolInputsByCallId.set(part.callID, part.state.input);
            yield* refreshPermissionPrompt(part);
          } else {
            turn.parts.set(part.id, part);
            const ids = turn.partIdsByMessage.get(part.messageID) ?? new Set<string>();
            ids.add(part.id);
            turn.partIdsByMessage.set(part.messageID, ids);
          }
          switch (part.type) {
            case "text":
            case "reasoning":
              yield* settleRetry(state, turn);
              yield* emitTextPart(state, turn, part);
              return;
            case "tool":
              yield* settleRetry(state, turn);
              yield* emitToolPart(state, turn, part);
              return;
            default:
              return;
          }
        });

        const handlePartDelta = Effect.fnUntraced(function* (
          event: Extract<OpenCodeEvent, { type: "message.part.delta" }>,
        ) {
          if (event.properties.field !== "text" || event.properties.delta.length === 0) return;
          const state = threads.get(event.properties.sessionID);
          const turn = state?.activeTurn;
          const current = turn?.parts.get(event.properties.partID);
          if (
            state === undefined ||
            turn === null ||
            turn === undefined ||
            current === undefined ||
            (current.type !== "text" && current.type !== "reasoning")
          ) {
            return;
          }
          const updated = { ...current, text: current.text + event.properties.delta };
          turn.parts.set(updated.id, updated);
          const start = updated.time?.start;
          const pending = pendingText.get(turn);
          // Later deltas of the running part last sent only change its text.
          if (
            start !== undefined &&
            updated.time?.end === undefined &&
            turn.retry === null &&
            !turn.finalized &&
            turn.lastRunningTextNode === runningTextNodeKey(state, updated, start)
          ) {
            pendingText.set(turn, { state, part: updated });
            yield* scheduleTextFlush;
            return;
          }
          if (pending !== undefined) {
            pendingText.delete(turn);
            if (pending.part.id !== updated.id) yield* emitTextPart(state, turn, pending.part);
          }
          yield* emitTextPart(state, turn, updated);
        });

        const handleAssistantCompleted = Effect.fnUntraced(function* (
          event: Extract<OpenCodeEvent, { type: "message.updated" }>,
          admitsPrompt = true,
        ) {
          const message = event.properties.info;
          if (message.role !== "assistant" || message.time.completed === undefined) return;
          const state = threads.get(message.sessionID);
          const turn = state?.activeTurn;
          if (state === undefined || turn === null || turn === undefined) return;
          // Versions may ignore supplied message IDs; completed assistant output admits settlement on idle.
          if (admitsPrompt && !turn.priorWakePromptIds.has(message.parentID ?? "")) {
            advanceOpenCodePromptAdmission(turn, "assistant-completed");
          }
          for (const partId of turn.partIdsByMessage.get(message.id) ?? []) {
            const part = turn.parts.get(partId);
            if (part?.type === "text" || part?.type === "reasoning") {
              yield* emitTextPart(state, turn, part, true);
            }
          }
        });

        const abortRootSession = (state: OpenCodeThreadState) =>
          sdkCall("session.abort", { sessionID: state.nativeSessionId }, (signal) =>
            client.session.abort({ sessionID: state.nativeSessionId }, { signal }),
          ).pipe(Effect.timeout("10 seconds"));

        // Native aborts target the whole session, so replacement admission waits for all cleanup.
        const cleanupSessionWork = Effect.fn("OpencodeAdapter.cleanupSessionWork")(function* (
          state: OpenCodeThreadState,
          rootAbort: Effect.Effect<
            unknown,
            | Effect.Error<ReturnType<typeof abortRootSession>>
            | ProviderAdapter.ProviderAdapterInterruptTimeoutError
          >,
        ) {
          const root = yield* rootAbort.pipe(Effect.result);
          const descendants = yield* abortDescendants(state.nativeSessionId).pipe(Effect.result);
          yield* interruptLaunchedSubagents(state.nativeSessionId);
          if (root._tag === "Failure") return yield* root.failure;
          if (descendants._tag === "Failure") return yield* descendants.failure;
        });

        const cancelWake = Effect.fn("OpencodeAdapter.cancelWake")(
          function* (state: OpenCodeThreadState, wake: OpenCodeWake) {
            if (closing || nativeStreamFailure !== null || state.wake !== wake) return;
            wake.cancelling = true;
            // prompt.ts publishes its user message before run-state.ts registers a cancellable runner.
            // A noReply prompt saves one and never runs, so an undecided wake is aborted anyway.
            const running =
              wake.offered ||
              (yield* Deferred.await(wake.admission).pipe(
                Effect.timeoutOption("10 seconds"),
                Effect.map(Option.getOrElse(() => true)),
              ));
            yield* cleanupSessionWork(state, running ? abortRootSession(state) : Effect.void).pipe(
              Effect.tapError(() =>
                Effect.gen(function* () {
                  if (yield* Deferred.isDone(wake.settled)) return;
                  nativeStreamFailure = makeProviderFailure({
                    message:
                      "OpenCode cancellation failed before native idle; reconnect the provider session.",
                    class: "transport_error",
                  });
                  yield* updateProviderSession("error", nativeStreamFailure.message);
                }),
              ),
            );
          },
          (effect, state, wake) =>
            effect.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (state.wake === wake) state.wake = null;
                }),
              ),
            ),
        );

        const stopWake = (state: OpenCodeThreadState, wake: OpenCodeWake) =>
          state.lifecyclePermit.withPermit(
            cancelWake(state, wake).pipe(Effect.ignore({ log: true })),
          );

        const offerWake = (state: OpenCodeThreadState, wake: OpenCodeWake, threadId: ThreadId) =>
          continuationRequests.offer({
            threadId,
            providerThreadId: state.providerThread.id,
            driver: OPENCODE_PROVIDER,
            detail: null,
            delivery: "adapter_buffered",
            dispatchIfCurrent: (dispatch) =>
              eventPermit.withPermit(
                Effect.suspend(() =>
                  state.wake === wake &&
                  !wake.cancelling &&
                  !closing &&
                  nativeStreamFailure === null
                    ? Effect.asSome(dispatch)
                    : Effect.succeedNone,
                ),
              ),
            clearIfCurrent: () => stopWake(state, wake),
            onRunEndedWithoutStarting: () => stopWake(state, wake),
          });

        // OpenCode's retry state otherwise looks like a busy turn that never answers.
        const handleRetryStatus = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          status: OpenCodeRetryStatus,
        ) {
          const turn = state.activeTurn;
          if (turn === null) return;
          yield* updateProviderThread(state, { status: "active" });
          if (
            turn.isRoot &&
            !turn.finalized &&
            !turn.interrupted &&
            status.action?.reason === "free_tier_limit"
          ) {
            if (turn.retryStop !== null) return;
            const now = yield* DateTime.now;
            const retryDelayMs = Math.max(0, Math.round(status.next - DateTime.toEpochMillis(now)));
            // OpenCode would retry hours later, so stop here and let the user choose what's next.
            turn.retryStop = openCodeFreeLimitFailure(
              status,
              retryDelayMs > 0 ? status.next : null,
            );
            yield* runtimeSession
              .interruptTurn({
                providerThread: state.providerThread,
                providerTurnId: turn.providerTurnId,
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("OpenCode could not stop a turn at its free limit", {
                    cause,
                  }).pipe(Effect.andThen(finalizeTurn(state, turn, "failed"))),
                ),
                Effect.forkIn(scope),
              );
            return;
          }
          yield* updateRetry(state, turn, status);
        });

        // Callers hold eventPermit. A root user message with no T3 turn starts a wake; its work stays
        // held, with that of children no turn has claimed yet, until startTurn takes it.
        const acceptEvent = Effect.fnUntraced(function* (event: OpenCodeEvent) {
          const sessionId = sessionWorkEventSessionId(event);
          const owner =
            sessionId === undefined
              ? undefined
              : (threads.get(sessionId) ?? relatedSessionOwners.get(sessionId));
          if (owner === undefined || sessionId === undefined) return yield* routeEvent(event);
          const wake = owner.wake;
          const isRoot = sessionId === owner.nativeSessionId;
          const rootStatus =
            isRoot && event.type === "session.status" ? event.properties.status.type : undefined;
          // A later execution buffered into the same wake is unsettled until its own idle. Its new
          // user message comes before busy, while prompt.ts may still be registering it.
          const newRootUserMessage =
            wake !== null &&
            isRoot &&
            event.type === "message.updated" &&
            event.properties.info.role === "user" &&
            !wake.events.some(
              (held) =>
                held.type === "message.updated" &&
                held.properties.info.id === event.properties.info.id,
            );
          if (
            wake !== null &&
            (rootStatus === "busy" || rootStatus === "retry" || newRootUserMessage) &&
            (yield* Deferred.isDone(wake.settled))
          ) {
            wake.settled = Deferred.makeUnsafe<void>();
          }
          if (wake?.cancelling) {
            if (!isRoot) return yield* routeEvent(event);
            wake.events.push(event);
            if (isRoot && (rootStatus === "busy" || rootStatus === "retry")) {
              wake.offered = true;
              yield* Deferred.succeed(wake.admission, true);
            } else if (
              isRoot &&
              (rootStatus === "idle" ||
                event.type === "session.idle" ||
                // OpenCode stays busy and auto-compacts after an overflow.
                (event.type === "session.error" &&
                  event.properties.error?.name !== "ContextOverflowError"))
            ) {
              yield* Deferred.succeed(wake.admission, false);
              yield* Deferred.succeed(wake.settled, undefined);
            }
            return;
          }
          if (wake !== null && isRoot && (rootStatus === "idle" || event.type === "session.idle")) {
            yield* Deferred.succeed(wake.settled, undefined);
          }
          // Idle before busy: nothing ran, so the held user message was only an update.
          if (
            wake !== null &&
            !wake.offered &&
            isRoot &&
            (rootStatus === "idle" ||
              event.type === "session.idle" ||
              event.type === "session.error")
          ) {
            yield* Deferred.succeed(wake.admission, false);
            owner.wake = null;
          } else if (wake !== null && (wake.offered || isRoot)) {
            wake.events.push(event);
            if (!wake.offered && (rootStatus === "busy" || rootStatus === "retry")) {
              wake.offered = true;
              yield* Deferred.succeed(wake.admission, true);
              const threadId = owner.providerThread.appThreadId;
              if (threadId !== null) yield* offerWake(owner, wake, threadId);
            }
            return;
          }
          if (
            event.type === "message.updated" &&
            event.properties.info.role === "user" &&
            isRoot &&
            owner.parentSubagent === null &&
            owner.activeTurn === null &&
            owner.providerThread.appThreadId !== null &&
            !owner.userMessageIds.includes(event.properties.info.id) &&
            !closing &&
            nativeStreamFailure === null
          ) {
            owner.userMessageIds.push(event.properties.info.id);
            owner.wake = {
              events: [event],
              offered: false,
              cancelling: false,
              admission: Deferred.makeUnsafe<boolean>(),
              settled: Deferred.makeUnsafe<void>(),
            };
            return;
          }
          yield* routeEvent(event);
        });

        const handleEvent = Effect.fnUntraced(function* (event: OpenCodeEvent) {
          yield* logProtocolEvent({
            direction: "incoming",
            messageKind: "notification",
            method: event.type,
            payload: event,
          });
          // A slow native call only delays events, as on main; Stop goes through lifecyclePermit.
          yield* eventPermit.withPermit(acceptEvent(event));
        });

        const routeEvent = Effect.fnUntraced(function* (
          event: OpenCodeEvent,
          historicalRootSessionId?: string,
        ) {
          const historicalRoot =
            historicalRootSessionId !== undefined &&
            sessionWorkEventSessionId(event) === historicalRootSessionId;
          // A foreground prompt inherits held output, but has not submitted its own native work yet.
          if (
            historicalRoot &&
            (event.type === "session.status" ||
              event.type === "session.idle" ||
              event.type === "session.error")
          )
            return;
          if (pendingText.size > 0) {
            const flush = textFlushScope(event);
            if (flush !== null) yield* flushPendingText(flush.sessionId);
          }
          switch (event.type) {
            case "server.connected":
              if (hasConnected) {
                for (const state of threads.values()) {
                  // The gap may have hidden a compaction.
                  state.deliveredAppNotes.clear();
                  if (state.activeTurn !== null) state.activeTurn.usage.complete = false;
                }
              }
              hasConnected = true;
              return;
            case "message.updated":
              yield* handleMessageUpdated(event);
              yield* handleAssistantCompleted(event, !historicalRoot);
              return;
            case "session.compacted": {
              const state = threads.get(event.properties.sessionID);
              state?.deliveredAppNotes.clear();
              if (state?.activeTurn !== undefined && state.activeTurn !== null) {
                state.activeTurn.contextOverflow = null;
                yield* emitCompactionItem(state, state.activeTurn);
              }
              return;
            }
            case "message.part.updated":
              yield* handlePartUpdated(event);
              return;
            case "message.part.delta":
              yield* handlePartDelta(event);
              return;
            case "todo.updated": {
              const state = threads.get(event.properties.sessionID);
              if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
                yield* emitTodo(state, state.activeTurn, event.properties.todos);
              }
              return;
            }
            case "permission.asked":
              yield* routeRuntimeRequest(event.properties.id, event.properties.sessionID, {
                type: "permission",
                value: event.properties,
              });
              return;
            case "question.asked":
              yield* routeRuntimeRequest(event.properties.id, event.properties.sessionID, {
                type: "question",
                value: event.properties,
              });
              return;
            case "permission.replied":
            case "question.replied":
              rememberSettledRequest(event.properties.requestID);
              yield* resolveRuntimeRequest(event.properties.requestID, "resolved");
              return;
            case "question.rejected":
              rememberSettledRequest(event.properties.requestID);
              yield* resolveRuntimeRequest(event.properties.requestID, "cancelled");
              return;
            case "session.created":
            case "session.updated": {
              const info = event.properties.info;
              if (event.type === "session.created" && info.parentID !== undefined) {
                unstartedSessionIds.add(info.id);
              }
              if (info.parentID !== undefined && !threads.has(info.id)) {
                const owner = threads.get(info.parentID) ?? relatedSessionOwners.get(info.parentID);
                if (owner !== undefined) {
                  relatedSessionOwners.set(info.id, owner);
                }
              }
              return;
            }
            case "session.deleted":
              relatedSessionOwners.delete(event.properties.info.id);
              busySessionIds.delete(event.properties.info.id);
              unstartedSessionIds.delete(event.properties.info.id);
              yield* settleLaunchedSubagents(event.properties.info.id, "interrupted");
              return;
            case "session.status": {
              const sessionId = event.properties.sessionID;
              unstartedSessionIds.delete(sessionId);
              switch (event.properties.status.type) {
                case "busy":
                case "retry":
                  if (threads.has(sessionId) || relatedSessionOwners.has(sessionId)) {
                    busySessionIds.add(sessionId);
                  }
                  break;
                case "idle":
                  busySessionIds.delete(sessionId);
                  break;
              }
              const state = threads.get(sessionId);
              if (state === undefined) return;
              if (state.activeTurn?.admissionPending) {
                state.activeTurn.admissionStatusSequence++;
              }
              if (event.properties.status.type === "retry") {
                yield* handleRetryStatus(state, event.properties.status);
                return;
              }
              if (event.properties.status.type === "busy") {
                if (state.activeTurn !== null) yield* settleRetry(state, state.activeTurn);
                yield* updateProviderThread(state, { status: "active" });
                return;
              }
              if (event.properties.status.type === "idle" && state.activeTurn !== null) {
                if (state.activeTurn.priorWakeSettled !== null) {
                  if (state.activeTurn.contextOverflow !== null) {
                    yield* finalizeTurn(state, state.activeTurn, "completed");
                  } else yield* Deferred.succeed(state.activeTurn.priorWakeSettled, undefined);
                  return;
                }
                if (state.activeTurn.admissionPending) {
                  advanceOpenCodePromptAdmission(state.activeTurn, "idle");
                  return;
                }
                yield* finalizeTurn(
                  state,
                  state.activeTurn,
                  state.activeTurn.interrupted ? "interrupted" : "completed",
                );
              }
              if (event.properties.status.type === "idle") {
                yield* settleLaunchedSubagents(sessionId);
              }
              return;
            }
            case "session.idle": {
              busySessionIds.delete(event.properties.sessionID);
              unstartedSessionIds.delete(event.properties.sessionID);
              const state = threads.get(event.properties.sessionID);
              if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
                if (state.activeTurn.priorWakeSettled !== null) {
                  if (state.activeTurn.contextOverflow !== null) {
                    yield* finalizeTurn(state, state.activeTurn, "completed");
                  } else yield* Deferred.succeed(state.activeTurn.priorWakeSettled, undefined);
                  return;
                }
                if (state.activeTurn.admissionPending) {
                  state.activeTurn.admissionStatusSequence++;
                  advanceOpenCodePromptAdmission(state.activeTurn, "idle");
                  return;
                }
                yield* finalizeTurn(
                  state,
                  state.activeTurn,
                  state.activeTurn.interrupted ? "interrupted" : "completed",
                );
              }
              yield* settleLaunchedSubagents(event.properties.sessionID);
              return;
            }
            case "session.error": {
              const overflowTurn =
                event.properties.error?.name === "ContextOverflowError" &&
                event.properties.sessionID !== undefined
                  ? threads.get(event.properties.sessionID)?.activeTurn
                  : undefined;
              if (overflowTurn !== undefined && overflowTurn !== null) {
                // OpenCode stays busy and auto-compacts; the turn fails only if it idles uncompacted.
                overflowTurn.contextOverflow = makeProviderFailure({
                  message: openCodeErrorMessage(event),
                  code: "ContextOverflowError",
                  class: "provider_error",
                });
                return;
              }
              if (event.properties.sessionID !== undefined) {
                sessionErrorOutcomes.set(
                  event.properties.sessionID,
                  isMessageAbortedError(event) ? "interrupted" : "failed",
                );
              }
              const states =
                event.properties.sessionID === undefined
                  ? Array.from(threads.values()).filter((state) => state.activeTurn !== null)
                  : [threads.get(event.properties.sessionID)].filter(
                      (state): state is OpenCodeThreadState => state !== undefined,
                    );
              const error = event.properties.error;
              const message = openCodeErrorMessage(event);
              const usageLimit =
                error?.name === "APIError"
                  ? error.data.statusCode === 429 ||
                    (error.data.statusCode !== 402 && isUsageLimitMessage(message))
                  : error?.name === "UnknownError" && isUsageLimitMessage(message);
              const failure = usageLimit
                ? makeProviderFailure({
                    driver: OPENCODE_PROVIDER,
                    class: "usage_limit",
                    code: error?.name ?? null,
                    retryable: true,
                    resetAt: explicitResetAt(message),
                    message: usageLimitMessage("OpenCode", message),
                    detail: message,
                  })
                : makeNativeProviderFailure({
                    driver: OPENCODE_PROVIDER,
                    text: message,
                    code: error?.name ?? null,
                  });
              // A run the user's decline ended stops like a Stop, not as an error.
              const stoppedByDecline = states.some(
                (state) => state.activeTurn?.stoppedByDecline === true,
              );
              if (
                !isMessageAbortedError(event) &&
                !stoppedByDecline &&
                (event.properties.sessionID === undefined ||
                  states.some((state) => state.parentSubagent === null))
              ) {
                yield* updateProviderSession("error", failure.message);
              }
              for (const state of states) {
                if (state.activeTurn !== null) {
                  yield* finalizeTurn(
                    state,
                    state.activeTurn,
                    terminalStatusForError(event, state.activeTurn),
                    {
                      failure,
                      threadDisposition:
                        event.properties.sessionID === undefined ? "broken" : "reusable",
                    },
                  );
                }
              }
              return;
            }
            default:
              return;
          }
        });

        const inputProviderSessionId = input.providerSessionId;

        const subscription = yield* sdkCall("event.subscribe", {}, () =>
          client.event.subscribe(undefined, { signal: abortController.signal }),
        );
        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => abortController.abort()),
        );
        yield* Stream.fromAsyncIterable(
          subscription.stream,
          (cause) =>
            new OpenCodeRuntime.OpenCodeRuntimeError({
              operation: "event.subscribe",
              detail: OpenCodeRuntime.openCodeRuntimeErrorDetail(cause),
              cause,
            }),
        ).pipe(
          Stream.runForEach(handleEvent),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              busySessionIds.clear();
              unstartedSessionIds.clear();
              sessionErrorOutcomes.clear();
              if (closing || abortController.signal.aborted) return;
              const detail = Exit.isSuccess(exit)
                ? "OpenCode event stream ended unexpectedly."
                : OpenCodeRuntime.openCodeRuntimeErrorDetail(Cause.squash(exit.cause));
              const streamFailure = makeProviderCrashFailure({
                driver: OPENCODE_PROVIDER,
                reason: "it lost its connection to Cue",
                detail,
              });
              nativeStreamFailure = streamFailure;
              yield* updateProviderSession("error", detail);
              for (const state of threads.values()) {
                // No continuation can admit a wake this stream will never finish.
                state.wake = null;
                if (state.activeTurn !== null)
                  yield* finalizeTurn(state, state.activeTurn, "failed", {
                    failure: streamFailure,
                    threadDisposition: "broken",
                  });
                yield* settleLaunchedSubagents(state.nativeSessionId, "failed");
              }
              yield* Queue.end(events);
            }),
          ),
          Effect.forkIn(scope),
        );

        if (!connection.external && connection.exitCode !== null) {
          yield* connection.exitCode.pipe(
            Effect.flatMap((code) =>
              abortController.signal.aborted
                ? Effect.void
                : Effect.gen(function* () {
                    const detail =
                      code === null
                        ? "OpenCode server stopped unexpectedly."
                        : `OpenCode server exited unexpectedly (exit code ${code}).`;
                    nativeStreamFailure = makeProviderFailure({
                      message: detail,
                      class: "transport_error",
                    });
                    yield* updateProviderSession("error", detail);
                    for (const state of threads.values()) {
                      state.wake = null;
                      if (state.activeTurn !== null) {
                        yield* finalizeTurn(state, state.activeTurn, "failed", {
                          failure: makeProviderCrashFailure({
                            driver: OPENCODE_PROVIDER,
                            reason: code === null ? undefined : `exit code ${code}`,
                            detail,
                          }),
                          threadDisposition: "broken",
                        });
                      }
                    }
                    // The SDK's event stream retries a dead port forever. Ending the session
                    // lets the next turn start a fresh server instead of reusing this one.
                    yield* Queue.end(events);
                  }),
            ),
            Effect.forkIn(scope),
          );
        }

        if (connection.external) {
          yield* Scope.addFinalizer(
            scope,
            Effect.suspend(() =>
              Effect.forEach(
                Array.from(threads.values()).filter((state) => state.parentSubagent === null),
                (state) =>
                  sdkCall("session.abort", { sessionID: state.nativeSessionId }, (signal) =>
                    client.session.abort({ sessionID: state.nativeSessionId }, { signal }),
                  ).pipe(
                    Effect.timeout("1 second"),
                    Effect.ignore({ log: true }),
                    Effect.andThen(
                      abortDescendants(state.nativeSessionId).pipe(
                        Effect.timeout("1 second"),
                        Effect.ignore({ log: true }),
                      ),
                    ),
                  ),
                { concurrency: 8, discard: true },
              ),
            ),
          );
        }

        yield* Scope.addFinalizer(
          scope,
          Effect.sync(() => {
            closing = true;
            for (const state of threads.values()) state.wake = null;
          }),
        );

        const registerThread = (
          nativeSession: OpenCodeSession,
          providerThread: OrchestrationV2ProviderThread,
          appThread: OrchestrationV2AppThread | null,
        ): OpenCodeThreadState => {
          const existing = threads.get(nativeSession.id);
          if (existing !== undefined) {
            existing.providerThread = providerThread;
            if (appThread !== null) existing.appThread = appThread;
            if (nativeSession.permission !== undefined)
              existing.permission = nativeSession.permission;
            return existing;
          }
          const parentSubagent = subagentsByChildSessionId.get(nativeSession.id) ?? null;
          const state: OpenCodeThreadState = {
            nativeSessionId: nativeSession.id,
            providerThread,
            appThread,
            activeTurn: null,
            providerTurns: new Map(),
            runtimeRequests: new Map(),
            messageRoles: new Map(),
            userMessageIds: [],
            parentSubagent,
            nextChildTurnOrdinal: 1,
            nextAdmissionGeneration: 1,
            wake: null,
            lifecyclePermit: Semaphore.makeUnsafe(1),
            permission: nativeSession.permission ?? [],
            inheritedPermission: parentSubagent?.parentState.permission ?? [],
            deliveredAppNotes: new Map(),
          };
          threads.set(nativeSession.id, state);
          return state;
        };

        // OpenCode copies parent rules into a child only at creation, so children are updated here too.
        const applyPermissionRules = Effect.fnUntraced(function* (
          state: OpenCodeThreadState,
          policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
        ) {
          const parentRules = yield* parentPermissionRules(state, policy);
          const pending = [state];
          for (let target = pending.pop(); target !== undefined; target = pending.pop()) {
            const previous = target.permission;
            const permission =
              target.parentSubagent === null
                ? parentRules
                : openCodeChildPermissionRules(parentRules, previous, target.inheritedPermission);
            if (
              permission.length !== previous.length ||
              !permission.every((rule, index) => permissionRuleEquals(rule, previous[index]!))
            ) {
              const sessionID = target.nativeSessionId;
              yield* sdkCall("session.update", { sessionID, permission }, () =>
                client.session.update({ sessionID, permission }),
              );
              target.permission = permission;
            }
            if (target.parentSubagent !== null) target.inheritedPermission = parentRules;
            for (const child of threads.values()) {
              if (child.parentSubagent?.parentState === target) pending.push(child);
            }
          }
        });

        const resolvePromptParts = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          if (turnInput.resume) return [];
          const text = trimMessageText(
            yield* providerMessageTextWithAttachmentPaths({
              text: turnInput.message.text,
              attachments: turnInput.message.attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              resolveExtractedTextPath: host.resolveExtractedTextPath,
            }),
          );
          const files = yield* OpenCodeRuntime.toOpenCodeFileParts({
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            fileSystem,
          });
          if (text.length === 0 && files.length === 0) {
            throw protocolError("OpenCode turns require text or at least one valid attachment");
          }
          return [...(text.length === 0 ? [] : [{ type: "text" as const, text }]), ...files];
        });

        const readSnapshot = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const sessionId = nativeThreadId(providerThread);
          const sessionResponse = yield* sdkCall("session.get", { sessionID: sessionId }, () =>
            client.session.get({ sessionID: sessionId }),
          );
          const nativeSession = unwrapData("session.get", sessionResponse);
          const response = yield* sdkCall("session.messages", { sessionID: sessionId }, () =>
            client.session.messages({ sessionID: sessionId }),
          );
          const nativeMessages = [];
          for (const entry of unwrapData("session.messages", response)) {
            // Reverted records remain in messages; stop at the revert marker to avoid resurrecting work.
            if (entry.info.id === nativeSession.revert?.messageID) break;
            nativeMessages.push(entry);
          }
          const state = threads.get(sessionId);
          const snapshotNow = yield* DateTime.now;
          const messages: Array<OrchestrationV2ConversationMessage> = nativeMessages.flatMap(
            ({ info, parts }) => {
              const text = parts
                .filter(
                  (part): part is Extract<OpenCodePart, { type: "text" }> => part.type === "text",
                )
                .filter((part) => part.ignored !== true && part.synthetic !== true)
                .map((part) => part.text)
                .join("\n");
              if (text.length === 0) return [];
              const createdAt = dateTimeFromEpoch(info.time.created, snapshotNow);
              return [
                {
                  createdBy: info.role === "user" ? "user" : "agent",
                  creationSource: "provider",
                  id: idAllocator.derive.messageFromProviderItem({
                    driver: OPENCODE_PROVIDER,
                    nativeItemId: info.id,
                  }),
                  threadId: providerThread.appThreadId ?? input.threadId,
                  runId: null,
                  nodeId: null,
                  role: info.role,
                  text,
                  attachments: [],
                  streaming: false,
                  createdAt,
                  updatedAt:
                    info.role === "assistant"
                      ? dateTimeFromEpoch(info.time.completed, createdAt)
                      : createdAt,
                },
              ];
            },
          );
          const lastUser = nativeMessages.findLast(({ info }) => info.role === "user")?.info.id;
          return {
            providerThread: {
              ...providerThread,
              providerSessionId: input.providerSessionId,
              nativeConversationHeadRef:
                lastUser === undefined ? null : providerRef(lastUser, "weak"),
              status: "idle" as const,
              updatedAt: snapshotNow,
            },
            messages,
            runtimeRequests: state === undefined ? [] : [...state.runtimeRequests.values()],
            providerPayload: nativeMessages,
          };
        });

        // OpenCode runs each step with the agent and system prompt of the latest
        // user message, so every prompt in a turn, steers included, repeats them.
        const turnPromptOptions = (turn: ActiveOpenCodeTurn) => {
          const agent =
            getModelSelectionStringOptionValue(turn.modelSelection, "agent") ??
            (turn.runtimePolicy.interactionMode === "plan" ? "plan" : undefined);
          const variant = OpenCodeRuntime.openCodeVariant(turn.modelSelection);
          return {
            ...(agent === undefined ? {} : { agent }),
            ...(variant === undefined ? {} : { variant }),
          };
        };
        // Built from the variant actually sent, which drops one the catalog does not list.
        const turnSystemPrompt = (turn: ActiveOpenCodeTurn, variant: string | undefined) =>
          [
            orchestrationSystemPrompt,
            hasT3Mcp ? OPENCODE_T3_TOOL_SEARCH_INSTRUCTIONS : undefined,
            buildRuntimeInstructions({
              harness: "OpenCode",
              model: turn.modelSelection.model,
              reasoningEffort: variant,
              agentFeedback: hasT3Mcp ? turn.agentFeedback : "off",
              runtimePolicy: turn.runtimePolicy,
            }),
            currentFreeAgentSetupBlock(turn.modelSelection.model),
            turn.turnInstructions,
          ]
            .filter(Boolean)
            .join("\n\n");

        // Native commands await generation; user-message receipts admit their background requests.
        const submitPrompt = Effect.fn("OpenCode.submitPrompt")(function* (
          state: OpenCodeThreadState,
          turn: ActiveOpenCodeTurn,
          inputPayload: Parameters<typeof client.session.promptAsync>[0] & {
            messageID: string;
            sessionID: string;
          },
          abortController: AbortController,
          messageText: string,
          appContext: AppNotes | undefined,
          onPromptOffer: NonNullable<
            ProviderAdapter.ProviderAdapterTurnInput["onPromptOffer"]
          > = Effect.void,
        ) {
          const sendIfLive =
            <A>(send: (signal: AbortSignal) => Promise<A>) =>
            async (signal: AbortSignal) => {
              const requestSignal = AbortSignal.any([signal, abortController.signal]);
              if (requestSignal.aborted || !turnIsLive(state, turn)) return;
              if (turn.unsentRootPromptId === inputPayload.messageID) {
                turn.unsentRootPromptId = null;
              }
              return send(requestSignal);
            };
          const { variant, model: selectedModel, ...payloadWithoutModel } = inputPayload;
          const model =
            selectedModel &&
            (yield* resolveOpenCodeServedModel(
              client,
              selectedModel,
              servedModels,
              abortController.signal,
            ));
          if (model !== selectedModel && model !== undefined) {
            turn.modelSelection = {
              ...turn.modelSelection,
              model: `${model.providerID}/${model.modelID}`,
            };
          }
          const selectedVariant = yield* OpenCodeRuntime.resolveOpenCodeVariant(
            client,
            model,
            variant,
            abortController.signal,
            variantCache,
          );
          const payload = {
            ...payloadWithoutModel,
            ...(model === undefined ? {} : { model }),
            system: turnSystemPrompt(turn, selectedVariant),
            ...(selectedVariant === undefined ? {} : { variant: selectedVariant }),
          };
          const match = messageText.trim().match(/^\/(\S+)(?:\s+([\s\S]*))?$/);
          const command = match
            ? (yield* OpenCodeRuntime.loadOpenCodeCommands(client, abortController.signal).pipe(
                Effect.timeout("10 seconds"),
                Effect.orElseSucceed(() => []),
              )).find((entry) => entry.name === match[1])
            : undefined;
          yield* onPromptOffer;
          if (!command) {
            const appNotes = unseenAppNotes(appContext, state.deliveredAppNotes);
            const prompt =
              appNotes.length === 0
                ? payload
                : {
                    ...payload,
                    parts: [
                      { type: "text" as const, text: appNotesText(appNotes), synthetic: true },
                      ...(payload.parts ?? []),
                    ],
                  };
            let sent = false;
            yield* sdkCall(
              "session.promptAsync",
              prompt,
              sendIfLive((signal) => {
                sent = true;
                return client.session.promptAsync(prompt, { signal });
              }),
            );
            if (sent) recordAppNotes(state.deliveredAppNotes, appNotes);
            return;
          }
          const receipt = Deferred.makeUnsafe<void>();
          commandReceipts.set(payload.messageID, receipt);
          const controllers =
            commandControllers.get(payload.sessionID) ?? new Set<AbortController>();
          controllers.add(abortController);
          commandControllers.set(payload.sessionID, controllers);
          const generation = turn.admissionGeneration;
          const commandPayload = {
            sessionID: payload.sessionID,
            messageID: payload.messageID,
            command: command.name,
            arguments: match?.[2] ?? "",
            ...(payload.model
              ? { model: `${payload.model.providerID}/${payload.model.modelID}` }
              : {}),
            ...(payload.agent ? { agent: payload.agent } : {}),
            ...(payload.variant ? { variant: payload.variant } : {}),
            parts: payload.parts?.filter((part) => part.type === "file") ?? [],
          };
          const request = yield* sdkCall(
            "session.command",
            commandPayload,
            sendIfLive((signal) => client.session.command(commandPayload, { signal })),
          ).pipe(
            Effect.asVoid,
            // OpenCode answers only when generation ends; once admitted, the event stream owns the outcome.
            Effect.tapError((cause) =>
              Deferred.isDoneUnsafe(receipt) ||
              abortController.signal.aborted ||
              turn.finalized ||
              turn.admissionGeneration !== generation
                ? Effect.void
                : finalizeTurn(state, turn, "failed", {
                    failure: makeProviderFailure({
                      cause,
                      class: "provider_error",
                      driver: OPENCODE_PROVIDER,
                    }),
                  }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                commandReceipts.delete(payload.messageID);
                controllers.delete(abortController);
                if (controllers.size === 0) commandControllers.delete(payload.sessionID);
              }),
            ),
            Effect.forkIn(scope),
          );
          yield* Effect.raceFirst(Fiber.join(request), Deferred.await(receipt)).pipe(
            Effect.timeout("10 seconds"),
            Effect.catchTags({
              TimeoutError: (cause) => {
                const error = new OpenCodeRuntime.OpenCodeRuntimeError({
                  operation: "session.command",
                  detail: "OpenCode command admission did not complete within 10 seconds.",
                  cause,
                });
                abortController.abort();
                return finalizeTurn(state, turn, "failed", {
                  failure: makeProviderFailure({
                    cause: error,
                    class: "provider_error",
                    driver: OPENCODE_PROVIDER,
                  }),
                }).pipe(Effect.andThen(Effect.fail(error)));
              },
            }),
          );
        });

        // Ending the session lets the next message start a fresh OpenCode server.
        const endedSessionError = Effect.suspend(() =>
          (closing ? Effect.void : Queue.end(events)).pipe(
            Effect.andThen(
              Effect.fail(
                protocolError("OpenCode's server stopped; it starts again with your next message"),
              ),
            ),
          ),
        );

        const readMessages = (sessionID: string) =>
          sdkCall("session.messages", { sessionID }, (signal) =>
            client.session.messages({ sessionID }, { signal }),
          ).pipe(Effect.map((response) => unwrapData("session.messages", response)));
        const readSession = (sessionID: string) =>
          sdkCall("session.get", { sessionID }, (signal) =>
            client.session.get({ sessionID }, { signal }),
          ).pipe(Effect.map((response) => unwrapData("session.get", response)));

        // A turn from before a background compaction switch names a message of the session the
        // copy was made from. That session still holds it, uncompacted, so a rewind forks it there.
        const findBoundarySession = Effect.fnUntraced(function* (
          sessionId: string,
          messages: ReadonlyArray<OpenCodeMessageWithParts>,
          boundaryMessageId: string,
        ) {
          let current = { sessionId, messages };
          const visited = new Set<string>();
          while (!visited.has(current.sessionId)) {
            visited.add(current.sessionId);
            const index = current.messages.findIndex(({ info }) => info.id === boundaryMessageId);
            if (index >= 0) return { ...current, index };
            const source = current.messages
              .flatMap(({ parts }) => parts)
              .map((part) =>
                part.type === "text" && part.synthetic
                  ? part.metadata?.[OPENCODE_COMPACTED_FROM]
                  : undefined,
              )
              .findLast((value) => value !== undefined);
            if (!isCompactionSource(source) || source.count <= 0) return undefined;
            // Another client can continue the old session, but edits to its original history
            // would silently change what a rewind restores.
            const prefix = (yield* readMessages(source.id)).slice(0, source.count);
            if (
              prefix.length !== source.count ||
              (yield* openCodeSnapshot(prefix)) !== source.snapshot
            )
              return undefined;
            current = { sessionId: source.id, messages: prefix };
          }
          return undefined;
        });

        const forkAtBoundary = Effect.fnUntraced(function* (
          sessionId: string,
          messageID: string | undefined,
          rewindMessages?: ReadonlyArray<OpenCodeMessageWithParts>,
        ) {
          const boundary =
            messageID === undefined
              ? undefined
              : yield* findBoundarySession(
                  sessionId,
                  rewindMessages ?? (yield* readMessages(sessionId)),
                  messageID,
                );
          if (messageID !== undefined && !boundary)
            return yield* protocolError(
              "The OpenCode fork or rewind boundary is no longer available.",
            );
          const params = {
            sessionID: boundary?.sessionId ?? sessionId,
            ...(messageID === undefined ? {} : { messageID }),
          };
          const fork = unwrapData(
            "session.fork",
            yield* sdkCall("session.fork", params, (signal) =>
              client.session.fork(params, { signal }),
            ),
          );
          // The old session may change between validation and the native fork.
          if (boundary && (rewindMessages || boundary.sessionId !== sessionId)) {
            const retained = yield* readMessages(fork.id);
            if (
              retained.length !== boundary.index ||
              (boundary.sessionId !== sessionId &&
                openCodeForkContent(retained) !==
                  openCodeForkContent(boundary.messages.slice(0, boundary.index)))
            )
              return yield* protocolError(
                "OpenCode did not preserve the requested fork or rewind boundary.",
              );
          }
          return fork;
        });

        const backgroundCompactionError = (detail: string, cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: OPENCODE_PROVIDER,
            detail,
            ...(cause === undefined ? {} : { cause }),
          });

        const rootSessionOf = (sessionId: string) => {
          let owner = threads.get(sessionId) ?? relatedSessionOwners.get(sessionId);
          while (owner?.parentSubagent) owner = owner.parentSubagent.parentState;
          return owner?.nativeSessionId;
        };

        // A fork is visible to other OpenCode clients. Only adopt or delete it while it still
        // contains exactly what we left there. A failed commit also needs the old registration.
        type Prepared = ProviderAdapter.ProviderAdapterPreparedCompaction;
        type OwnedCopy = { snapshot: string } & (
          | { state: "ready" | "discard" }
          | { readonly state: "abort"; summaryId: string | undefined }
        );
        const cleanup = Semaphore.makeUnsafe(1);
        const copyLock = yield* KeyedLock.make<Prepared>();
        const copies = new Map<Prepared, OwnedCopy>();
        // Turn start owns a claimed copy until commit or rollback. A committed fork is live
        // history and must never be collected when the provider connection closes.
        const claimed = new WeakMap<Prepared, { snapshot: string; source: OpenCodeThreadState }>();
        const readOwnedCopy = Effect.fnUntraced(function* (
          prepared: Prepared,
          owned: OwnedCopy,
          tail?: { readonly id: string; readonly text: string; readonly source: string },
        ) {
          const id = prepared.nativeThreadId;
          // OpenCode deletes children recursively. A client can create one without touching the parent.
          const params = { sessionID: id };
          const [session, messages, children] = yield* Effect.all(
            [
              readSession(id),
              readMessages(id),
              sdkCall("session.children", params, (signal) =>
                client.session.children(params, { signal }),
              ),
            ],
            { concurrency: "unbounded" },
          );
          if (
            session.revert !== undefined ||
            !Array.isArray(children.data) ||
            children.data.length !== 0
          )
            return;
          if (tail !== undefined) {
            // OpenCode runs mutable chat.message hooks even for noReply prompts.
            const last = messages.at(-1);
            const part = last?.parts[0];
            if (
              last?.info.id !== tail.id ||
              last.info.role !== "user" ||
              last.parts.length !== 1 ||
              part?.type !== "text" ||
              !part.synthetic ||
              part.ignored ||
              part.text !== tail.text ||
              encodeMessages(part.metadata?.[OPENCODE_COMPACTED_FROM] ?? null) !== tail.source
            )
              return;
          }
          let before = tail === undefined ? messages : messages.slice(0, -1);
          if (owned.state === "abort") {
            // The native summary can keep streaming after a failed abort.
            const last = messages.at(-1)?.info;
            const { summaryId } = owned;
            if (last?.role === "assistant") {
              if (
                !last.summary ||
                last.parentID !== messages.at(-2)?.info.id ||
                (summaryId !== undefined && last.id !== summaryId)
              )
                return;
              // The summary may first appear between the failed request and the abort.
              owned.summaryId ??= last.id;
              before = messages.slice(0, -1);
            } else if (summaryId !== undefined) return;
          }
          if ((yield* openCodeSnapshot(before)) !== owned.snapshot) {
            // OpenCode can add a retained-tail pointer when the summary finishes.
            // Remove just that addition and check the original request and prefix again.
            const summary = messages.at(-1)?.info;
            const request = before.at(-1);
            const part = request?.parts[0];
            const prefix = before.slice(0, -1);
            if (
              owned.state !== "abort" ||
              summary?.role !== "assistant" ||
              summary.time.completed === undefined ||
              request?.parts.length !== 1 ||
              part?.type !== "compaction" ||
              !prefix.some(({ info }) => info.id === part.tail_start_id)
            )
              return;
            const original = { ...part };
            delete original.tail_start_id;
            if (
              (yield* openCodeSnapshot([...prefix, { ...request, parts: [original] }])) !==
              owned.snapshot
            )
              return;
          }
          if (tail !== undefined) owned.snapshot = yield* openCodeSnapshot(messages);
          return { session, messages };
        });
        const discardCopy = Effect.fn("OpencodeAdapter.discardPreparedCompaction")(
          function* (prepared: Prepared, reason: "discard" | "shutdown") {
            if (prepared.nativeThreadId === prepared.sourceNativeThreadId) return;
            // A turn can claim a later fork while shutdown waits for an earlier abort.
            const rollback = reason === "discard" ? claimed.get(prepared) : undefined;
            if (rollback) {
              claimed.delete(prepared);
              threads.delete(prepared.nativeThreadId);
              threads.set(rollback.source.nativeSessionId, rollback.source);
              copies.set(prepared, { state: "discard", snapshot: rollback.snapshot });
            }
            const owned = copies.get(prepared);
            if (owned === undefined) return;
            // Keep failed deletes for shutdown without making the fork adoptable again.
            if (owned.state === "ready") owned.state = "discard";
            yield* Effect.gen(function* () {
              if (!(yield* readOwnedCopy(prepared, owned))) return;
              const params = { sessionID: prepared.nativeThreadId };
              if (owned.state === "abort") {
                yield* sdkCall("session.abort", params, (signal) =>
                  client.session.abort(params, { signal }),
                );
                // An external client can replace the request or summary while abort runs.
                const stopped = yield* readOwnedCopy(prepared, owned);
                if (!stopped) return;
                copies.set(prepared, {
                  state: "discard",
                  snapshot: yield* openCodeSnapshot(stopped.messages),
                });
              }
              yield* sdkCall("session.delete", params, (signal) =>
                client.session.delete(params, { signal }),
              );
            }).pipe(Effect.interruptible, Effect.timeout("10 seconds"));
            copies.delete(prepared);
          },
          (effect, prepared) =>
            copyLock.withLock(prepared, effect).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("OpenCode could not delete a background compaction copy.", {
                  nativeSessionId: prepared.nativeThreadId,
                  errorTag: causeErrorTag(cause),
                }),
              ),
            ),
        );

        const discardPreparedCompaction = (copy: Prepared) =>
          cleanup.withPermit(discardCopy(copy, "discard"));

        // Explicit detach can already be deleting a copy. Wait for that operation, then
        // collect any remaining unused forks before the local server exits on idle expiry.
        yield* Scope.addFinalizer(
          scope,
          cleanup.withPermit(
            Effect.suspend(() =>
              Effect.forEach([...copies.keys()], (copy) => discardCopy(copy, "shutdown"), {
                discard: true,
              }),
            ),
          ),
        );

        // Forks the session at its latest completed step and summarizes the fork. OpenCode
        // serves the fork beside the busy source, so the live turn is never touched.
        const prepareCopy = Effect.fn("OpencodeAdapter.prepareCompaction")(
          function* (prepareInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread } = prepareInput;
            const sourceId = providerThread.nativeThreadRef?.nativeId;
            const model = OpenCodeRuntime.parseOpenCodeModelSlug(prepareInput.modelSelection.model);
            if (!(yield* backgroundCompactionEnabled)) {
              return yield* backgroundCompactionError("Background compaction is off");
            }
            if (sourceId == null) {
              return yield* backgroundCompactionError(
                "OpenCode has no session for this thread, so it cannot compact a copy of it",
              );
            }
            if (model === null) {
              return yield* backgroundCompactionError(
                `OpenCode model '${prepareInput.modelSelection.model}' must use provider/model format`,
              );
            }
            if (
              (yield* readSession(sourceId).pipe(Effect.timeout("10 seconds"))).revert !== undefined
            ) {
              return yield* backgroundCompactionError("OpenCode's session has a pending revert");
            }
            const messages = yield* readMessages(sourceId).pipe(Effect.timeout("10 seconds"));
            const cutIndex = openCodeCompactionCutIndex(messages);
            if (cutIndex < 0) return null;
            const before = messages[cutIndex + 1]?.info.id;
            const prefix = messages.slice(0, cutIndex + 1);
            const cutPoint = yield* openCodeSnapshot(prefix);
            const params = {
              sessionID: sourceId,
              ...(before === undefined ? {} : { messageID: before }),
            };
            const matchesCut = (fork: ReadonlyArray<OpenCodeMessageWithParts>) =>
              fork.length === prefix.length &&
              openCodeForkContent(fork) === openCodeForkContent(prefix);
            let forkSnapshot: string | undefined;
            const prepared = yield* Effect.acquireRelease(
              sdkCall("session.fork", params, (signal) =>
                client.session.fork(params, { signal }),
              ).pipe(
                Effect.interruptible,
                Effect.timeout("10 seconds"),
                Effect.map((response) => ({
                  nativeThreadId: unwrapData("session.fork", response).id,
                  sourceNativeThreadId: sourceId,
                  cutPoint,
                })),
              ),
              (copy, exit) => {
                if (Exit.isSuccess(exit) || copy.nativeThreadId === sourceId) return Effect.void;
                // Summarize may already have appended its request and partial response.
                // Never claim any other new work, even on an interrupted copy.
                const snapshot = forkSnapshot;
                const readAbandoned = Effect.gen(function* () {
                  const messages = yield* readMessages(copy.nativeThreadId);
                  // The first read or hash can itself be interrupted, before we ask for a summary.
                  if (snapshot === undefined) return matchesCut(messages) ? messages : undefined;
                  if ((yield* openCodeSnapshot(messages.slice(0, prefix.length))) !== snapshot)
                    return;
                  const extra = messages.slice(prefix.length);
                  if (extra.length > 0) {
                    const [request, summary] = extra;
                    if (
                      extra.length > 2 ||
                      request?.info.role !== "user" ||
                      request.parts.length !== 1 ||
                      request.parts[0]?.type !== "compaction" ||
                      request.parts[0].auto ||
                      (summary &&
                        (summary.info.role !== "assistant" ||
                          !summary.info.summary ||
                          summary.info.parentID !== request.info.id))
                    )
                      return;
                  }
                  return messages;
                });
                return Effect.gen(function* () {
                  // Allow one retry within the cleanup deadline before we give up on ownership.
                  const messages = yield* readAbandoned.pipe(
                    Effect.timeout("4 seconds"),
                    Effect.retry({ times: 1 }),
                  );
                  if (!messages) return;
                  // Cancelling the HTTP request leaves the native summary running. Stop only
                  // our unfinished compaction, then validate the final messages again.
                  const summary = messages[prefix.length + 1];
                  if (
                    messages.length > prefix.length &&
                    (!summary || !openCodeMessageComplete(summary))
                  ) {
                    copies.set(copy, {
                      state: "abort",
                      snapshot: yield* openCodeSnapshot(messages.slice(0, prefix.length + 1)),
                      summaryId: summary?.info.id,
                    });
                  } else {
                    copies.set(copy, {
                      state: "discard",
                      snapshot: yield* openCodeSnapshot(messages),
                    });
                  }
                  yield* discardPreparedCompaction(copy);
                }).pipe(
                  Effect.interruptible,
                  Effect.timeout("10 seconds"),
                  Effect.ignore({ log: true }),
                );
              },
            );
            yield* Effect.gen(function* () {
              // Without a following message the fork copies all; a step that began since overshoots.
              const fork = yield* readMessages(prepared.nativeThreadId);
              if (prepared.nativeThreadId === sourceId || !matchesCut(fork)) {
                return yield* backgroundCompactionError("OpenCode's copy does not match the cut");
              }
              forkSnapshot = yield* openCodeSnapshot(fork);
              const summarize = { sessionID: prepared.nativeThreadId, ...model, auto: false };
              yield* sdkCall("session.summarize", summarize, (signal) =>
                client.session.summarize(summarize, { signal }),
              );
              const compacted = yield* readMessages(prepared.nativeThreadId);
              if (
                openCodeCopySummary(compacted, cutIndex) === undefined ||
                encodeMessages(compacted.slice(0, fork.length)) !== encodeMessages(fork)
              ) {
                return yield* backgroundCompactionError("OpenCode did not compact the copy");
              }
              copies.set(prepared, {
                state: "ready",
                snapshot: yield* openCodeSnapshot(compacted),
              });
            }).pipe(Effect.timeout(OPENCODE_BACKGROUND_COMPACTION_TIMEOUT));
            return prepared;
          },
          (effect) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterProtocolError"
                  ? cause
                  : backgroundCompactionError(
                      "OpenCode could not compact a copy of the session",
                      cause,
                    ),
              ),
            ),
        );

        // A session close must stop the in-flight summarize before collecting its forks.
        const prepareCompaction = (input: Parameters<typeof prepareCopy>[0]) =>
          Effect.acquireUseRelease(
            Effect.forkIn(Effect.scoped(prepareCopy(input)), scope),
            Fiber.join,
            (fiber, exit) =>
              Effect.gen(function* () {
                if (Exit.isSuccess(exit)) return;
                yield* Fiber.interrupt(fiber);
                // The copy can finish just as its caller stops waiting for it.
                const result = yield* Fiber.await(fiber);
                if (Exit.isSuccess(result) && result.value !== null)
                  yield* discardPreparedCompaction(result.value);
              }),
          );

        const applyPreparedCompaction = Effect.fn("OpencodeAdapter.applyPreparedCompaction")(
          function* (applyInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread, prepared, modelSelection } = applyInput;
            const owned = copies.get(prepared);
            if (owned?.state !== "ready") return null;
            const sourceRef = providerThread.nativeThreadRef;
            const sourceId = sourceRef?.nativeId;
            const model = OpenCodeRuntime.parseOpenCodeModelSlug(modelSelection.model);
            const state = sourceId == null ? undefined : threads.get(sourceId);
            // Work landing in the source after the switch would be lost, so this runs again
            // right before it.
            const sourceBusy = () =>
              state?.activeTurn != null ||
              state?.wake != null ||
              [...busySessionIds, ...unstartedSessionIds].some(
                (sessionId) => rootSessionOf(sessionId) === sourceId,
              );
            if (
              sourceRef == null ||
              sourceId == null ||
              sourceId !== prepared.sourceNativeThreadId ||
              model === null ||
              // Turn start applies before it resumes the thread; unloaded, its work is invisible.
              state === undefined ||
              sourceBusy()
            ) {
              return null;
            }
            if ((yield* readSession(sourceId)).revert !== undefined) return null;
            const sourceMessages = yield* readMessages(sourceId);
            const original = yield* readOwnedCopy(prepared, owned);
            if (original === undefined) return null;
            const copyMessages = original.messages;
            // The fork contains the original prefix, the compaction request, and its summary.
            const cutIndex = copyMessages.length - 3;
            if (
              cutIndex < 0 ||
              (yield* openCodeSnapshot(sourceMessages.slice(0, cutIndex + 1))) !== prepared.cutPoint
            )
              return null;
            const summary = openCodeCopySummary(copyMessages, cutIndex);
            if (summary === undefined) return null;
            const tail = sourceMessages.slice(cutIndex + 1);
            if (
              tail.some(
                (message) =>
                  !openCodeMessageComplete(message) ||
                  isOpenCodeCompaction(message) ||
                  hasOpenCodeAttachment(message) ||
                  (message.info.role === "user" &&
                    (message.info.model.providerID !== model.providerID ||
                      message.info.model.modelID !== model.modelID)),
              )
            ) {
              return null;
            }
            // OpenCode keeps the turns from the compaction's tail_start_id on verbatim.
            const keptFrom = copyMessages[cutIndex + 1]?.parts.flatMap((part) =>
              part.type === "compaction" && part.tail_start_id !== undefined
                ? [part.tail_start_id]
                : [],
            )[0];
            const keptIndex = copyMessages.findIndex((message) => message.info.id === keptFrom);
            if (keptFrom !== undefined && (keptIndex < 0 || keptIndex > cutIndex)) return null;
            const kept = keptIndex < 0 ? [] : copyMessages.slice(keptIndex, cutIndex + 1);
            // The text estimate cannot account for media OpenCode keeps verbatim.
            if (kept.some(hasOpenCodeAttachment)) return null;
            const tailText = renderOpenCodeCompactionTail(tail);
            const text =
              tailText.length === 0
                ? "The conversation continued after the summary above with nothing new."
                : `The conversation continued after the summary above. What happened since, in order:\n\n${tailText}`;
            yield* Effect.all(
              [
                OpenCodeRuntime.readOpenCodeCatalogModel(client, model, undefined, variantCache),
                readCompactionConfig(),
              ],
              { concurrency: "unbounded" },
            );
            const threshold = autoCompactThresholdFor(modelSelection.model);
            // The tail is never cut short; one that does not fit, or an unknown compaction point,
            // leaves compaction to OpenCode.
            if (
              threshold === undefined ||
              summary.tokens.output +
                openCodeTokenEstimate(renderOpenCodeCompactionTail(kept)) +
                openCodeTokenEstimate(text) >=
                threshold
            ) {
              return null;
            }
            // Sent even with no tail: its metadata names the source, which rollback and fork need.
            const tailMessageId = yield* makeOpenCodeMessageId(messageIdClock);
            const source = {
              id: sourceId,
              count: sourceMessages.length,
              snapshot: yield* openCodeSnapshot(sourceMessages),
            };
            const tailLink = encodeMessages(source);
            {
              const agent = sourceMessages.findLast((message) => message.info.role === "user")?.info
                .agent;
              const payload = {
                sessionID: prepared.nativeThreadId,
                messageID: tailMessageId,
                model,
                ...(agent === undefined ? {} : { agent }),
                noReply: true,
                parts: [
                  {
                    type: "text" as const,
                    synthetic: true,
                    text,
                    metadata: { [OPENCODE_COMPACTED_FROM]: source },
                  },
                ],
              };
              yield* sdkCall("session.prompt", payload, (signal) =>
                client.session.prompt(payload, { signal }),
              );
            }
            const copy = yield* readOwnedCopy(prepared, owned, {
              id: tailMessageId,
              text,
              source: tailLink,
            });
            if (copy === undefined) return null;
            // Anything the source gained, changed or rewound since it was read would be lost or
            // undone by the switch.
            const [sourceSession, sourceNow] = yield* Effect.all(
              [readSession(sourceId), readMessages(sourceId)],
              { concurrency: "unbounded" },
            );
            if (
              sourceSession.revert !== undefined ||
              (yield* openCodeSnapshot(sourceNow)) !== source.snapshot
            ) {
              return null;
            }
            const moved = {
              ...providerThread,
              nativeThreadRef: { ...sourceRef, nativeId: prepared.nativeThreadId },
              updatedAt: yield* DateTime.now,
            } satisfies OrchestrationV2ProviderThread;
            if (sourceBusy() || threads.get(sourceId) !== state) return null;
            const copyState = registerThread(copy.session, moved, state.appThread);
            copies.delete(prepared);
            claimed.set(prepared, { snapshot: owned.snapshot, source: state });
            threads.delete(sourceId);
            // Its event may still be on the way; a known message starts no wake.
            if (!copyState.userMessageIds.includes(tailMessageId)) {
              copyState.userMessageIds.push(tailMessageId);
            }
            copyState.compactionModel = modelSelection.model;
            return moved;
          },
          (effect, applyInput) =>
            effect.pipe(
              Effect.timeout("10 seconds"),
              (apply) => copyLock.withLock(applyInput.prepared, apply),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: OPENCODE_PROVIDER,
                    detail: `Could not move OpenCode provider thread ${applyInput.providerThread.id} to its compacted copy`,
                    cause,
                  }),
              ),
            ),
        );

        const runtimeSession: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: options.instanceId,
          driver: OPENCODE_PROVIDER,
          providerSessionId: input.providerSessionId,
          providerSession: sessionEntity,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          hasPendingBackgroundWork: Effect.sync(
            () =>
              busySessionIds.size > 0 ||
              Array.from(threads.values()).some((state) => state.wake?.offered === true),
          ),
          ensureThread: Effect.fn("OpencodeAdapter.ensureThread")(
            function* (threadInput) {
              if (threadInput.existingProviderThread?.nativeThreadRef != null) {
                return yield* runtimeSession.resumeThread({
                  providerThread: threadInput.existingProviderThread,
                });
              }
              const disabledSkills =
                (yield* mcpSessions.read(threadInput.threadId))?.tools?.disabledSkills ?? [];
              const permission = openCodePermissionRules(threadInput.runtimePolicy, disabledSkills);
              // OpenCode generates a title only when session.create leaves it unset.
              const response = yield* sdkCall("session.create", { permission }, () =>
                client.session.create({ permission }),
              );
              const nativeSession = unwrapData("session.create", response);
              const createdAt = yield* DateTime.now;
              const created = makeProviderThread({
                idAllocator,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadInput.threadId,
                nativeSession,
                now: createdAt,
              });
              const existing = threadInput.existingProviderThread;
              const providerThread =
                existing === undefined
                  ? created
                  : {
                      ...existing,
                      providerSessionId: input.providerSessionId,
                      nativeThreadRef: created.nativeThreadRef,
                      nativeConversationHeadRef: created.nativeConversationHeadRef,
                      status: created.status,
                      updatedAt: created.updatedAt,
                    };
              registerThread(nativeSession, providerThread, null).permission = permission;
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: OPENCODE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("OpencodeAdapter.resumeThread")(
            function* (threadInput) {
              const sessionId = nativeThreadId(threadInput.providerThread);
              const response = yield* sdkCall("session.get", { sessionID: sessionId }, () =>
                client.session.get({ sessionID: sessionId }),
              );
              const nativeSession = unwrapData("session.get", response);
              // OpenCode 1.x runs a session, and publishes its events, in the directory it lives
              // in, so a session left behind by a worktree handoff must follow this client.
              if (nativeSession.directory !== cwd) {
                const paths = yield* sdkCall("path.get", {}, () => client.path.get());
                const directory = unwrapData("path.get", paths).directory;
                if (nativeSession.directory !== directory) {
                  const body = { sessionID: sessionId, destination: { directory } };
                  // SDK 1.15 has no binding for this route (later ones: experimental.controlPlane.moveSession).
                  yield* sdkCall("session.move", body, () =>
                    client["client"].post({
                      url: "/experimental/control-plane/move-session",
                      body,
                    }),
                  );
                }
              }
              const resumedAt = yield* DateTime.now;
              const providerThread = {
                ...threadInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                updatedAt: dateTimeFromEpoch(nativeSession.time.updated, resumedAt),
              };
              const state = registerThread(nativeSession, providerThread, null);
              if (threadInput.runtimePolicy !== undefined) {
                yield* applyPermissionRules(state, threadInput.runtimePolicy);
              }
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: OPENCODE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          compactThread: (turnInput) =>
            runtimeSession.startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          prepareCompaction,
          applyPreparedCompaction,
          discardPreparedCompaction,
          compactionThreshold,
          resumeTurn: (input) => runtimeSession.startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn: Effect.fn("OpencodeAdapter.startTurn")(
            function* (turnInput) {
              if (closing || nativeStreamFailure !== null) return yield* endedSessionError;
              const sessionId = nativeThreadId(turnInput.providerThread);
              const state = threads.get(sessionId);
              if (state === undefined) {
                return yield* protocolError(`OpenCode session ${sessionId} is not registered`);
              }
              if (state.activeTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: OPENCODE_PROVIDER,
                  detail: `OpenCode provider thread ${turnInput.providerThread.id} already has an active turn`,
                  reason: "previous_turn_active",
                });
              }
              const continuation =
                turnInput.message.createdBy === "agent" &&
                turnInput.message.creationSource === "provider";
              const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(
                turnInput.modelSelection.model,
              );
              if (parsedModel === null) {
                return yield* protocolError(
                  `OpenCode model '${turnInput.modelSelection.model}' must use provider/model format`,
                );
              }
              yield* applyPermissionRules(state, turnInput.runtimePolicy);
              state.compactionModel = turnInput.modelSelection.model;
              if (yield* backgroundCompactionEnabled) {
                // Cached here so the scheduler's compactionThreshold reads need no request.
                yield* Effect.all(
                  [
                    OpenCodeRuntime.readOpenCodeCatalogModel(
                      client,
                      parsedModel,
                      undefined,
                      variantCache,
                    ),
                    readCompactionConfig(),
                  ],
                  { concurrency: "unbounded" },
                );
              }
              // A continuation admits a wake OpenCode is already running, so it sends no prompt.
              const isCompaction =
                !continuation &&
                turnInput.message.text.trim() === "/compact" &&
                turnInput.message.attachments.length === 0;
              const parts =
                isCompaction || continuation ? [] : yield* resolvePromptParts(turnInput);
              const startedAt = yield* DateTime.now;
              const syntheticNativeTurnId = `${sessionId}:attempt:${turnInput.attemptId}`;
              const providerTurnId = idAllocator.derive.providerTurn({
                driver: OPENCODE_PROVIDER,
                nativeTurnId: syntheticNativeTurnId,
              });
              const providerTurn: OrchestrationV2ProviderTurn = {
                id: providerTurnId,
                providerThreadId: turnInput.providerThread.id,
                nodeId: turnInput.rootNodeId,
                runAttemptId: turnInput.attemptId,
                nativeTurnRef: providerRef(syntheticNativeTurnId, "weak"),
                ordinal: turnInput.providerTurnOrdinal,
                status: "running",
                startedAt,
                completedAt: null,
              };
              const admissionMessageId = continuation
                ? null
                : yield* makeOpenCodeMessageId(messageIdClock);
              const turn: ActiveOpenCodeTurn = {
                isRoot: true,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                rootNodeId: turnInput.rootNodeId,
                appThread: turnInput.appThread,
                modelSelection: turnInput.modelSelection,
                runtimePolicy: turnInput.runtimePolicy,
                ...(turnInput.turnInstructions === undefined
                  ? {}
                  : { turnInstructions: turnInput.turnInstructions }),
                agentFeedback: turnInput.agentFeedback ?? "off",
                providerTurnId,
                providerThreadId: turnInput.providerThread.id,
                runOrdinal: turnInput.runOrdinal,
                startedAt,
                itemOrdinals: new Map(),
                usage: makeOpenCodeTurnTokenUsageAccumulator(),
                parts: new Map(),
                partIdsByMessage: new Map(),
                toolNamesByCallId: new Map(),
                toolInputsByCallId: new Map(),
                providerTurn,
                lastRunningTextNode: null,
                nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
                nativeUserMessageId: null,
                unsentRootPromptId: isCompaction ? null : admissionMessageId,
                admissionMessageId,
                priorWakePromptIds: new Set(),
                priorWakeSettled: null,
                interrupted: false,
                stoppedByDecline: false,
                finalized: false,
                contextOverflow: null,
                retryStop: null,
                planId: null,
                admissionGeneration: state.nextAdmissionGeneration++,
                admissionReconciliationGeneration: null,
                admissionPending: !isCompaction && !continuation,
                admissionAccepted: isCompaction || continuation,
                admissionMessageObserved: false,
                idleDuringAdmission: false,
                admissionUncertain: false,
                admissionStatusSequence: 0,
                admissionSettled: Deferred.makeUnsafe<void>(),
                admissionAbortController: continuation
                  ? null
                  : // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Turn interruption owns prompt admission cancellation.
                    new AbortController(),
                retry: null,
              };
              if (turn.admissionMessageId !== null)
                turn.usage.promptMessageIds.add(turn.admissionMessageId);
              const admissionSettled = turn.admissionSettled;
              const admissionAbortController = turn.admissionAbortController;
              yield* state.lifecyclePermit.withPermit(
                Effect.gen(function* () {
                  const candidate = state.wake;
                  if (!continuation && candidate !== null && !candidate.offered) {
                    // A noReply prompt saves a user message and never runs; OpenCode queues a
                    // prompt behind a loop that did start, so the foreground submits either way.
                    const admission = yield* Deferred.await(candidate.admission).pipe(
                      Effect.timeoutOption("10 seconds"),
                    );
                    if (Option.isNone(admission) && state.wake === candidate) state.wake = null;
                  }
                  yield* eventPermit.withPermit(
                    Effect.gen(function* () {
                      // Do not yield before turn installation; EOF may otherwise finish scanning before registration.
                      if (closing || nativeStreamFailure !== null) return yield* endedSessionError;
                      if (state.activeTurn !== null) {
                        return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: OPENCODE_PROVIDER,
                          detail: `OpenCode provider thread ${turnInput.providerThread.id} already has an active turn`,
                          reason: "previous_turn_active",
                        });
                      }
                      const wake = state.wake;
                      if (!continuation) turn.priorWakeSettled = wake?.settled ?? null;
                      state.wake = null;
                      state.appThread = turnInput.appThread;
                      state.activeTurn = turn;
                      state.providerTurns.set(String(providerTurnId), providerTurn);
                      yield* emitProviderTurn(state, turn, "running", null);
                      yield* updateProviderThread(state, {
                        status: "active",
                        firstRunOrdinal:
                          state.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
                        lastRunOrdinal: turnInput.runOrdinal,
                      });
                      yield* updateProviderSession("running", null);
                      if (!continuation) {
                        for (const event of wake?.events ?? []) {
                          if (
                            event.type === "message.updated" &&
                            event.properties.sessionID === sessionId &&
                            event.properties.info.role === "user"
                          ) {
                            turn.priorWakePromptIds.add(event.properties.info.id);
                          }
                        }
                      }
                      // Work held after this turn settles is a later result; it starts its own wake.
                      yield* Effect.forEach(wake?.events ?? [], (event) =>
                        (state.activeTurn === turn
                          ? routeEvent(event, continuation ? undefined : sessionId)
                          : acceptEvent(event)
                        ).pipe(Effect.timeout("10 seconds")),
                      ).pipe(
                        Effect.onError(() =>
                          Effect.gen(function* () {
                            if (state.activeTurn !== turn) return;
                            nativeStreamFailure = makeProviderFailure({
                              message:
                                "OpenCode buffered replay failed; reconnect the provider session.",
                              class: "transport_error",
                            });
                            turn.admissionAbortController?.abort();
                            yield* Deferred.succeed(admissionSettled, undefined);
                            yield* updateProviderSession("error", nativeStreamFailure.message);
                            yield* cleanupSessionWork(state, abortRootSession(state)).pipe(
                              Effect.ignore({ log: true }),
                            );
                            yield* finalizeTurn(state, turn, "failed", {
                              failure: nativeStreamFailure,
                              threadDisposition: "broken",
                            });
                          }),
                        ),
                      );
                      // Stop or a newer turn took the wake first; nothing is left to run.
                      if (continuation && wake === null)
                        yield* finalizeTurn(state, turn, "completed");
                    }),
                  );
                }),
              );
              if (continuation) return;
              if (turn.priorWakeSettled !== null) {
                yield* Deferred.await(turn.priorWakeSettled);
                turn.priorWakeSettled = null;
                if (!turnIsLive(state, turn)) {
                  yield* Deferred.succeed(admissionSettled, undefined);
                  return;
                }
              }
              if (isCompaction) {
                yield* resolveOpenCodeServedModel(
                  client,
                  parsedModel,
                  servedModels,
                  admissionAbortController!.signal,
                ).pipe(
                  Effect.flatMap((model) =>
                    sdkCall(
                      "session.summarize",
                      { sessionID: sessionId, ...model, auto: false },
                      (signal) =>
                        client.session.summarize(
                          { sessionID: sessionId, ...model, auto: false },
                          { signal: AbortSignal.any([signal, admissionAbortController!.signal]) },
                        ),
                    ),
                  ),
                  Effect.tap(() =>
                    turn.interrupted ||
                    turn.finalized ||
                    turn.contextOverflow !== null ||
                    nativeStreamFailure !== null
                      ? Effect.void
                      : emitCompactionItem(state, turn),
                  ),
                  Effect.tap(() =>
                    finalizeTurn(state, turn, turn.interrupted ? "interrupted" : "completed"),
                  ),
                  Effect.tapError((cause) =>
                    finalizeTurn(state, turn, turn.interrupted ? "interrupted" : "failed", {
                      failure: makeProviderFailure({
                        cause,
                        class: "provider_error",
                        driver: OPENCODE_PROVIDER,
                      }),
                    }),
                  ),
                  Effect.ensuring(Deferred.succeed(admissionSettled, undefined)),
                );
                return;
              }
              yield* submitPrompt(
                state,
                turn,
                {
                  sessionID: sessionId,
                  messageID: turn.admissionMessageId!,
                  model: parsedModel,
                  ...turnPromptOptions(turn),
                  parts,
                },
                admissionAbortController!,
                turnInput.message.text,
                turnInput.resume ? undefined : turnInput.appContext,
                turnInput.onPromptOffer,
              ).pipe(
                Effect.tapError((cause) =>
                  admissionAbortController!.signal.aborted
                    ? Effect.void
                    : finalizeTurn(state, turn, "failed", {
                        failure: makeProviderFailure({
                          cause,
                          class: "provider_error",
                          driver: OPENCODE_PROVIDER,
                        }),
                      }),
                ),
                Effect.catch((cause) =>
                  admissionAbortController!.signal.aborted ? Effect.void : Effect.fail(cause),
                ),
                Effect.ensuring(
                  Effect.all([
                    Deferred.succeed(admissionSettled, undefined).pipe(Effect.ignore),
                    Effect.sync(() => {
                      if (turn.admissionAbortController === admissionAbortController) {
                        turn.admissionAbortController = null;
                      }
                    }),
                  ]).pipe(Effect.asVoid),
                ),
              );
              if (turnIsLive(state, turn)) {
                const admissionAction = advanceOpenCodePromptAdmission(turn, "accepted");
                if (admissionAction === "reconcile-idle") {
                  yield* reconcilePromptAdmission(state, turn);
                }
              }
            },
            (effect, turnInput) =>
              Effect.suspend(() => {
                const state = threads.get(nativeThreadId(turnInput.providerThread));
                const wake =
                  turnInput.message.createdBy === "agent" &&
                  turnInput.message.creationSource === "provider"
                    ? state?.wake
                    : null;
                return effect.pipe(
                  Effect.onError(() =>
                    state !== undefined && wake != null ? stopWake(state, wake) : Effect.void,
                  ),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: OPENCODE_PROVIDER,
                        threadId: turnInput.threadId,
                        providerThreadId: turnInput.providerThread.id,
                        runId: turnInput.runId,
                        cause,
                      }),
                  ),
                );
              }),
          ),
          steerTurn: Effect.fn("OpencodeAdapter.steerTurn")(
            function* (steerInput) {
              if (declineStoppedTurnIds.has(String(steerInput.providerTurnId))) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: OPENCODE_PROVIDER,
                  providerThreadId: steerInput.providerThread.id,
                  providerTurnId: steerInput.providerTurnId,
                });
              }
              const sessionId = nativeThreadId(steerInput.providerThread);
              const state = threads.get(sessionId);
              const turn = state?.activeTurn;
              if (
                state === undefined ||
                turn === undefined ||
                turn === null ||
                turn.providerTurnId !== steerInput.providerTurnId ||
                turn.interrupted
              ) {
                return yield* protocolError(
                  `OpenCode turn ${steerInput.providerTurnId} is not active`,
                );
              }
              const parsedModel = OpenCodeRuntime.parseOpenCodeModelSlug(turn.modelSelection.model);
              if (parsedModel === null) {
                return yield* protocolError(
                  `OpenCode model '${turn.modelSelection.model}' must use provider/model format`,
                );
              }
              const text = trimMessageText(
                yield* providerMessageTextWithAttachmentPaths({
                  text: steerInput.message.text,
                  attachments: steerInput.message.attachments,
                  resolveAttachmentPath: host.resolveAttachmentPath,
                  resolveExtractedTextPath: host.resolveExtractedTextPath,
                }),
              );
              if (state.activeTurn !== turn || turn.interrupted || turn.finalized) {
                return yield* protocolError(
                  `OpenCode turn ${steerInput.providerTurnId} is not active`,
                );
              }
              const files = yield* OpenCodeRuntime.toOpenCodeFileParts({
                attachments: steerInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                fileSystem,
              });
              if (text.length === 0 && files.length === 0) {
                return yield* protocolError("OpenCode steering requires text or an attachment");
              }
              const parts = [
                ...(text.length === 0 ? [] : [{ type: "text" as const, text }]),
                ...files,
              ];
              const admissionMessageId = yield* makeOpenCodeMessageId(messageIdClock);
              while (turn.admissionAbortController !== null) {
                const pendingAdmission = turn.admissionSettled;
                yield* Deferred.await(pendingAdmission);
                // Another waiting steer may have claimed admission first.
                if (turn.admissionSettled === pendingAdmission) break;
              }
              if (state.activeTurn !== turn || turn.finalized || turn.interrupted) {
                return yield* protocolError(
                  `OpenCode turn ${steerInput.providerTurnId} is not active`,
                );
              }
              // A retry of a steer whose earlier attempt may have reached OpenCode stays uncertain.
              if (!turn.admissionPending) turn.admissionUncertain = false;
              turn.admissionGeneration = state.nextAdmissionGeneration++;
              turn.admissionMessageId = admissionMessageId;
              turn.admissionPending = true;
              turn.admissionAccepted = false;
              turn.admissionMessageObserved = false;
              turn.idleDuringAdmission = false;
              turn.admissionSettled = Deferred.makeUnsafe<void>();
              // oxlint-disable-next-line effecttsgo/abort-controller-in-effect -- Steering replaces the admission request independently of this command fiber.
              turn.admissionAbortController = new AbortController();
              if (turn.admissionMessageId !== null)
                turn.usage.promptMessageIds.add(turn.admissionMessageId);
              const admissionSettled = turn.admissionSettled;
              const admissionAbortController = turn.admissionAbortController;
              const generation = turn.admissionGeneration;
              const acceptAdmission = Effect.suspend(() =>
                state.activeTurn === turn &&
                !turn.finalized &&
                !turn.interrupted &&
                advanceOpenCodePromptAdmission(turn, "accepted") === "reconcile-idle"
                  ? reconcilePromptAdmission(state, turn)
                  : Effect.void,
              );
              yield* submitPrompt(
                state,
                turn,
                {
                  sessionID: sessionId,
                  messageID: turn.admissionMessageId,
                  model: parsedModel,
                  ...turnPromptOptions(turn),
                  parts,
                },
                admissionAbortController!,
                steerInput.message.text,
                steerInput.appContext,
              ).pipe(
                Effect.tapError((error) => {
                  if (!promptAdmissionIsCurrent(state, turn, generation)) return Effect.void;
                  if (isOpenCodePromptRejected(error) && !turn.admissionUncertain) {
                    return reconcilePromptAdmission(state, turn);
                  }
                  // OpenCode may have taken this or an earlier attempt: wait for its output or Stop.
                  turn.admissionUncertain = true;
                  return acceptAdmission;
                }),
                Effect.ensuring(
                  Effect.all([
                    Deferred.succeed(admissionSettled, undefined).pipe(Effect.ignore),
                    Effect.sync(() => {
                      if (turn.admissionAbortController === admissionAbortController) {
                        turn.admissionAbortController = null;
                      }
                    }),
                  ]).pipe(Effect.asVoid),
                ),
              );
              yield* acceptAdmission;
            },
            (effect, steerInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerDeclinedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver: OPENCODE_PROVIDER,
                        providerThreadId: steerInput.providerThread.id,
                        providerTurnId: steerInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          interruptTurn: Effect.fn("OpencodeAdapter.interruptTurn")(
            function* (interruptInput) {
              const sessionId = nativeThreadId(interruptInput.providerThread);
              const state = threads.get(sessionId);
              if (state === undefined) {
                if (interruptInput.requestRuntimeRestart !== true)
                  return yield* protocolError(`OpenCode session ${sessionId} is not registered`);
                for (const controller of commandControllers.get(sessionId) ?? [])
                  controller.abort();
                const descendants = yield* abortDescendants(sessionId).pipe(Effect.result);
                yield* interruptLaunchedSubagents(sessionId);
                if (descendants._tag === "Failure") return yield* descendants.failure;
                return;
              }
              return yield* state.lifecyclePermit.withPermit(
                Effect.gen(function* () {
                  const turn = state.activeTurn;
                  if (
                    (turn === undefined || turn === null) &&
                    interruptInput.requestRuntimeRestart === true
                  ) {
                    for (const controller of commandControllers.get(sessionId) ?? [])
                      controller.abort();
                    const wake = state.wake;
                    if (wake !== null) yield* cancelWake(state, wake);
                    else yield* cleanupSessionWork(state, Effect.void);
                    return;
                  }
                  if (
                    turn === undefined ||
                    turn === null ||
                    turn.providerTurnId !== interruptInput.providerTurnId
                  ) {
                    return yield* protocolError(
                      `OpenCode turn ${interruptInput.providerTurnId} is not active`,
                    );
                  }
                  turn.interrupted = true;
                  for (const controller of commandControllers.get(sessionId) ?? [])
                    controller.abort();
                  const admissionWasPending = turn.admissionPending;
                  cancelOpenCodePromptAdmission(turn, state!.nextAdmissionGeneration++);
                  turn.admissionAbortController?.abort();
                  if (turn.priorWakeSettled !== null)
                    yield* Deferred.succeed(turn.priorWakeSettled, undefined);
                  if (admissionWasPending) {
                    // Local admission timeout must not block the server-side abort.
                    yield* Deferred.await(turn.admissionSettled).pipe(
                      Effect.timeout("10 seconds"),
                      Effect.ignore,
                    );
                  }
                  yield* cleanupSessionWork(
                    state,
                    sdkCall("session.abort", { sessionID: sessionId }, (signal) =>
                      client.session.abort({ sessionID: sessionId }, { signal }),
                    ).pipe(
                      Effect.timeoutOrElse({
                        duration: OPENCODE_STOP_CONFIRM_TIMEOUT_MS,
                        orElse: () =>
                          Effect.fail(
                            new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                              driver: OPENCODE_PROVIDER,
                              providerThreadId: interruptInput.providerThread.id,
                              providerTurnId: interruptInput.providerTurnId,
                              timeoutMs: OPENCODE_STOP_CONFIRM_TIMEOUT_MS,
                            }),
                          ),
                      }),
                      Effect.catch((cause) =>
                        turn.finalized
                          ? Effect.void
                          : Effect.suspend(() => {
                              turn.interrupted = false;
                              return Effect.fail(cause);
                            }),
                      ),
                    ),
                  );
                }),
              );
            },
            (effect, interruptInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver: OPENCODE_PROVIDER,
                        providerThreadId: interruptInput.providerThread.id,
                        providerTurnId: interruptInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: Effect.fn("OpencodeAdapter.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = pendingRequests.get(String(requestInput.requestId));
              if (pending === undefined) {
                return yield* protocolError(
                  `No pending OpenCode request ${requestInput.requestId}`,
                );
              }
              if (pending.question !== undefined) {
                if (requestInput.answers === undefined) {
                  return yield* protocolError(
                    `OpenCode question request ${requestInput.requestId} requires answers`,
                  );
                }
                const answers = OpenCodeRuntime.toOpenCodeQuestionAnswers(
                  pending.question,
                  requestInput.answers,
                );
                yield* sdkCall(
                  "question.reply",
                  { requestID: pending.nativeRequestId, answers },
                  (signal) =>
                    client.question.reply(
                      {
                        requestID: pending.nativeRequestId,
                        answers,
                      },
                      { signal },
                    ),
                ).pipe(Effect.timeout("10 seconds"));
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* protocolError(
                  `OpenCode approval request ${requestInput.requestId} requires a decision`,
                );
              }
              const reply = OpenCodeRuntime.toOpenCodePermissionReply(requestInput.decision);
              const stopsRun =
                reply === "reject" &&
                (requestInput.decision !== "decline" ||
                  pending.permission?.permission === "doom_loop");
              // With a message OpenCode fails only the tool call and the model keeps going.
              const message = stopsRun
                ? undefined
                : reply === "reject"
                  ? requestInput.feedback?.trim() || OPENCODE_DECLINED_MESSAGE
                  : undefined;
              // A redirect sent into a run that is stopping would be lost; it waits for the next run.
              if (stopsRun && pending.nativeSessionId === pending.state.nativeSessionId) {
                pending.turn.stoppedByDecline = true;
                if (declineStoppedTurnIds.size >= 256) declineStoppedTurnIds.clear();
                declineStoppedTurnIds.add(String(pending.turn.providerTurnId));
              }
              const body = {
                requestID: pending.nativeRequestId,
                reply,
                ...(message === undefined ? {} : { message }),
              };
              yield* sdkCall("permission.reply", body, (signal) =>
                client.permission.reply(body, { signal }),
              ).pipe(Effect.timeout("10 seconds"));
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                      driver: OPENCODE_PROVIDER,
                      requestId: requestInput.requestId,
                      cause,
                    }),
                ),
              ),
          ),
          readThreadSnapshot: (snapshotInput) =>
            readSnapshot(snapshotInput.providerThread).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver: OPENCODE_PROVIDER,
                    providerThreadId: snapshotInput.providerThread.id,
                    cause,
                  }),
              ),
            ),
          rollbackThread: Effect.fn("OpencodeAdapter.rollbackThread")(
            function* (rollbackInput) {
              const sessionId = nativeThreadId(rollbackInput.providerThread);
              const state = threads.get(sessionId);
              if (state?.activeTurn !== null && state?.activeTurn !== undefined) {
                return yield* protocolError(
                  `Cannot roll back OpenCode thread ${rollbackInput.providerThread.id} while a turn is active`,
                );
              }
              const messages = yield* readMessages(sessionId);
              let boundaryMessageId: string | undefined;
              if (rollbackInput.target.type === "provider_turn") {
                boundaryMessageId = openCodeBoundaryAfterProviderTurn(
                  rollbackInput.providerThreadTurns,
                  rollbackInput.target.providerTurn.id,
                );
              } else if (rollbackInput.providerThread.forkedFrom !== null) {
                // A native fork starts with inherited messages, before its first local turn.
                // Dropped prompts never reached OpenCode, so they cannot mark that point.
                const localTurns = rollbackInput.providerThreadTurns;
                const [first] = localTurns
                  .filter((turn) => !turn.promptDropped)
                  .toSorted((left, right) => left.ordinal - right.ordinal);
                boundaryMessageId = first?.nativeTurnRef?.nativeId ?? undefined;
                const nothingSent = first === undefined && localTurns.length > 0;
                if (boundaryMessageId === undefined && !nothingSent) {
                  return yield* protocolError(
                    "Cannot locate the first prompt in this OpenCode fork.",
                  );
                }
              } else {
                boundaryMessageId = messages.find(({ info }) => info.role === "user")?.info.id;
              }
              let retainedThread = rollbackInput.providerThread;
              if (boundaryMessageId !== undefined) {
                const fork = yield* forkAtBoundary(sessionId, boundaryMessageId, messages);
                // The fork replaces the session, so it needs the skill rules too.
                const appThreadId = rollbackInput.providerThread.appThreadId;
                const disabledSkills =
                  appThreadId === null
                    ? []
                    : ((yield* mcpSessions.read(appThreadId))?.tools?.disabledSkills ?? []);
                yield* sdkCall("session.update", { sessionID: fork.id }, () =>
                  client.session.update({
                    sessionID: fork.id,
                    permission: openCodePermissionRules(input.runtimePolicy, disabledSkills),
                  }),
                );
                retainedThread = {
                  ...rollbackInput.providerThread,
                  nativeThreadRef: providerRef(fork.id),
                };
                registerThread(fork, retainedThread, state?.appThread ?? null);
              }
              const snapshot = yield* readSnapshot(retainedThread);
              return {
                ...snapshot,
                providerThread: {
                  ...snapshot.providerThread,
                  nativeConversationHeadRef:
                    rollbackInput.target.type === "provider_turn"
                      ? rollbackInput.target.providerTurn.nativeTurnRef
                      : null,
                },
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver: OPENCODE_PROVIDER,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          ),
          forkThread: Effect.fn("OpencodeAdapter.forkThread")(
            function* (forkInput) {
              const sourceSessionId = nativeThreadId(forkInput.sourceProviderThread);
              const sourceState = threads.get(sourceSessionId);
              if (sourceState?.activeTurn !== null && sourceState?.activeTurn !== undefined) {
                return yield* protocolError(
                  `Cannot fork OpenCode thread ${forkInput.sourceProviderThread.id} while a turn is active`,
                );
              }
              let boundaryMessageId: string | undefined;
              if (forkInput.providerTurnId !== undefined) {
                const sourceTurns = forkInput.sourceProviderTurns ?? [];
                const selected = sourceTurns.find((turn) => turn.id === forkInput.providerTurnId);
                if (selected === undefined) {
                  return yield* protocolError(
                    `OpenCode fork boundary turn ${forkInput.providerTurnId} was not found`,
                  );
                }
                boundaryMessageId = openCodeBoundaryAfterProviderTurn(sourceTurns, selected.id);
              }
              const nativeSession = yield* forkAtBoundary(sourceSessionId, boundaryMessageId);
              const forkedAt = yield* DateTime.now;
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: options.instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: forkInput.targetThreadId,
                ...(forkInput.ownerNodeId === undefined
                  ? {}
                  : { ownerNodeId: forkInput.ownerNodeId }),
                nativeSession,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                now: forkedAt,
              });
              registerThread(nativeSession, providerThread, null);
              return providerThread;
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: OPENCODE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        return runtimeSession;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: OPENCODE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export type OpenCodeAdapterDriverEnv =
  | FileSystem.FileSystem
  | OpenCodeRuntime.OpenCodeRuntime
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const OpenCodeAdapterDriver: ProviderAdapterDriver<
  OpenCodeSettings,
  OpenCodeAdapterDriverEnv
> = {
  create: Effect.fn("OpenCodeAdapterDriver.create")(
    function* (input: ProviderAdapterDriverCreateInput<OpenCodeSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      return yield* makeOpenCodeAdapter({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        ...(providerEventLoggers.native === undefined
          ? {}
          : { nativeEventLogger: providerEventLoggers.native }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: OPENCODE_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create OpenCode v2 adapter.",
              cause,
            }),
        ),
      ),
  ),
};
