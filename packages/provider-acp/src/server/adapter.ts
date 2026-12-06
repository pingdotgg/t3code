// @effect-diagnostics nodeBuiltinImport:off

import {
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderThreadNativeMetadata,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2WebSearchResult,
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderDriverKind,
  type ProviderRequestKind,
  type ProviderThreadId,
  type ProviderUserInputAnswers,
  type RuntimeMode,
  mcpServerVariableRecord,
  type ResolvedMcpServer,
  type RuntimeRequestId,
  type ThreadTokenUsageSnapshot,
  type ThreadId,
  isRuntimeModeAbove,
  parseGoalCommand,
  type TurnTokenUsage,
} from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { AgentScope, AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HTML_RENDER_TOOL_NAME } from "@t3tools/shared/htmlRender";
import { modelSelectionsEqual, trimMessageText } from "@t3tools/shared/model";
import { looksLikeInterimNarration } from "@t3tools/shared/orchestrationV2Timeline";
import { type SelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  compactDynamicToolOutput,
  compactT3McpToolOutput,
  htmlRenderFromToolItem,
  mcpToolResultOutput,
  omitToolOutputImageData,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  formatReadToolLabel,
  formatSearchToolLabel,
  searchToolLabelParts,
} from "@t3tools/shared/toolActivity";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import {
  applyAcpAgentTerminalUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  acpContentBlockDisplayText,
  embeddedTerminalIdsFromSessionUpdate,
  extractMcpToolCallIdentity,
  findModelConfigOption,
  makeAcpUnreadToolCalls,
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionUpdateEvent,
  sessionUpdateIsReplay,
  toolCallVisibleOutputChanged,
  unreadToolCallUpdate,
  withTrackedChangedPaths,
  withUnknownChangedPaths,
  withTrackedPermissionToolCall,
  type AcpPlanUpdate,
  type AcpAgentTerminalState,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "./runtimeModel.ts";
import {
  acpClientExecuteDisposition,
  acpMcpToolApprovalElicitationDisposition,
  acpChangedPathsOfToolCall,
  acpPermissionDisposition,
  mergeAcpChangedPaths,
  type AcpPermissionDisposition,
  makeAcpClientPolicyGrants,
  unknownRecord,
} from "./clientPolicy.ts";
import {
  parseElicitationForm,
  withOptionalChoices,
  type ElicitationQuestionForm,
} from "./elicitationForm.ts";
import {
  makeAcpClientTerminals,
  resolveEmbeddedTerminalContent,
  type AcpClientTerminals,
} from "./clientTerminals.ts";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_LITERAL_EMPTY_OPTION_VALUE,
  acpChoiceId,
  ACP_SESSION_MODE_OPTION_ID,
  flattenSelectChoices,
} from "./sessionConfig.ts";
import * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  t3AcpPromptWithInstructions,
  type T3AcpInstructionState,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type BackgroundWork,
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
} from "@t3tools/provider-core/server/failure";
import { acpSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import {
  isProviderNativeImageAttachment,
  providerMessageTextWithAttachmentPaths,
} from "@t3tools/provider-core/server/attachmentPrompt";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const ACP_PROTOCOL = "acp.ndjson-jsonrpc" as const;

// Grok summaries can trail hydrated tools by over two seconds; shorter waits split the wake.
const ACP_DEFERRED_FINALIZE_DEBOUNCE: Duration.Input = "3000 millis";
// A model can stay silent this long before the first token of a reply the agent started itself.
const ACP_OPEN_REPLY_QUIET_LIMIT: Duration.Input = "2 minutes";
// An agent shutting down can answer its prompt `cancelled` just before its process exits.
const ACP_UNREQUESTED_CANCEL_EXIT_GRACE: Duration.Input = "3 seconds";
const ACP_BUSY_PROMPT_RETRY_INTERVAL: Duration.Input = "1 second";
// Agents such as omp advertise a loaded session's commands shortly after answering session/load.
const ACP_LOADED_COMMANDS_WAIT: Duration.Input = "2 seconds";
const ACP_PROMPT_INACTIVITY_SLICE_MILLIS = 60_000;
const ACP_HOST_SLEEP_TOLERANCE_MILLIS = 10_000;

// pi-agent-core agents (oh-my-pi) end a turn while background work runs and reject
// prompts until it finishes; the prompt is resent rather than failing the turn.
function isAgentBusyPromptError(error: EffectAcpErrors.AcpError): boolean {
  return (
    error._tag === "AcpRequestError" && error.errorMessage.startsWith("Agent is already processing")
  );
}

type AcpAppContextEntry = NonNullable<
  ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]
>[number];

function formatAcpAppContextEntry(entry: AcpAppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}

function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"],
  seen: ReadonlyMap<string, string> | undefined,
  isNativeSlashCommand: boolean,
): ReadonlyArray<AcpAppContextEntry> {
  if (isNativeSlashCommand || appContext === undefined || appContext.length === 0) return [];
  return appContext.filter((entry) => seen?.get(entry.key) !== entry.text);
}

function mergeAcpAppContext(
  base: ReadonlyMap<string, string> | undefined,
  entries: ReadonlyArray<AcpAppContextEntry>,
): ReadonlyMap<string, string> {
  const merged = new Map(base);
  for (const entry of entries) {
    merged.set(entry.key, entry.text);
  }
  return merged;
}

function sendPromptWhenIdle<A>(
  turn: { readonly interrupted: boolean; readonly finalized: boolean },
  prompt: () => Effect.Effect<A, EffectAcpErrors.AcpError>,
  superseded: () => boolean = () => false,
): Effect.Effect<A, EffectAcpErrors.AcpError> {
  // A Stop or a prompt-steer can land during the wait, so both are rechecked before each resend.
  const stopped = () => turn.interrupted || turn.finalized || superseded();
  return prompt().pipe(
    Effect.catchIf(
      (error) => isAgentBusyPromptError(error) && !stopped(),
      (error) =>
        Effect.sleep(ACP_BUSY_PROMPT_RETRY_INTERVAL).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              stopped() ? Effect.fail(error) : sendPromptWhenIdle(turn, prompt, superseded),
            ),
          ),
        ),
    ),
  );
}

/**
 * Emit first chunks and segment-close events immediately; coalesce later chunks into full-text snapshots.
 * This avoids quadratic output; scheduled flushes can run late under host load.
 */
const ACP_TEXT_FLUSH_INTERVAL: Duration.Input = "50 millis";
// Subagent messages are stored as finished, so they skip the server's paragraph
// throttle and every snapshot is persisted. Match that throttle's 400 ms cadence.
const ACP_SUBAGENT_TEXT_FLUSH_INTERVAL: Duration.Input = "400 millis";

// Output of the running prompt. Session metadata and unknown updates do not reset its timeout.
const ACP_PROMPT_ACTIVITY_UPDATES: ReadonlySet<string> = new Set([
  "agent_message",
  "agent_message_chunk",
  "agent_thought",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_output_chunk",
  "terminal_update",
  "plan",
  "plan_update",
  "plan_removed",
  "compaction_update",
  "compaction_summary_chunk",
]);

export interface AcpAdapterV2RuntimeInput {
  readonly cwd: string;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly extraRoots?: ReadonlyArray<string>;
  readonly mcpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpMcpServers?: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly resumeSessionId?: string;
  readonly interruptPromptOnCancel?: boolean;
  readonly sessionMeta?: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["sessionMeta"]>;
  readonly clientCapabilities: EffectAcpSchema.InitializeRequest["clientCapabilities"];
  readonly clientInfo: AcpSessionRuntime.AcpSessionRuntimeOptions["clientInfo"];
  readonly requestLogger?: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["requestLogger"]>;
  readonly protocolLogging: NonNullable<
    AcpSessionRuntime.AcpSessionRuntimeOptions["protocolLogging"]
  >;
  readonly onTermination: NonNullable<AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"]>;
  readonly onOutgoingResponseFailure?: AcpSessionRuntime.AcpSessionRuntimeOptions["onOutgoingResponseFailure"];
  readonly onOutgoingResponse?: AcpSessionRuntime.AcpSessionRuntimeOptions["onOutgoingResponse"];
  readonly onIncomingRequest?: AcpSessionRuntime.AcpSessionRuntimeOptions["onIncomingRequest"];
  readonly onUndecodableNotification?: AcpSessionRuntime.AcpSessionRuntimeOptions["onUndecodableNotification"];
}

export type AcpAdapterV2NativeLogging = Pick<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "requestLogger" | "protocolLogging"
>;

export interface AcpAdapterV2UserInputRequest {
  readonly nativeItemId: string;
  readonly nativeRequestId: string;
  readonly nativeSessionId?: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

export interface AcpAdapterV2ExtensionContext {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly reportProviderRetry: (input: {
    readonly sessionId: string;
    readonly failure: OrchestrationV2ProviderFailure;
  }) => Effect.Effect<void>;
  readonly finishSubagent: (notice: {
    readonly sessionId: string;
    readonly childSessionId: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly result: string | null;
  }) => Effect.Effect<void>;
  readonly applyBackgroundTaskMutation: (mutation: {
    readonly sessionId: string;
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly output?: string;
    readonly report?: BackgroundWork;
  }) => Effect.Effect<void>;
  /** For compactions reported outside ACP `compaction_update`. */
  readonly markSessionCompacted: (sessionId: string) => Effect.Effect<void>;
  /**
   * For agents that hold `session/prompt` past their foreground work on ACP v1. An idle settles
   * the run only after a `running` report during it, so an earlier prompt's idle cannot.
   */
  readonly reportForegroundWork: (notice: {
    readonly sessionId: string;
    readonly state: "running" | "idle";
  }) => Effect.Effect<void>;
  readonly requestUserInput: (
    input: AcpAdapterV2UserInputRequest,
    requestContext: EffectAcpProtocol.AcpRequestContext,
  ) => Effect.Effect<
    {
      readonly acknowledgeNativeResponse: Effect.Effect<void, EffectAcpErrors.AcpError>;
      readonly answers: ProviderUserInputAnswers | null;
    },
    EffectAcpErrors.AcpError
  >;
  readonly captureProposedPlan: (input: { readonly planMarkdown: string }) => Effect.Effect<void>;
  readonly lastProposedPlanMarkdown: Effect.Effect<string | undefined>;
}

/**
 * Raised when an agent does not accept the session's model selection: the
 * session's model option does not offer it, or the agent answers the write
 * with invalid params. `makeProviderFailure` shows its message to the user;
 * the agent's reply stays on `cause`.
 */
class AcpModelSelectionError extends Schema.TaggedError<AcpModelSelectionError>()(
  "AcpModelSelectionError",
  {
    model: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The agent did not accept the model "${this.model}". Choose another model for this provider, then retry.`;
  }
}

const isAcpModelSelectionError = Schema.is(AcpModelSelectionError);
const isProviderCompactionUnsupportedError = Schema.is(
  ProviderAdapter.ProviderCompactionUnsupportedError,
);

/**
 * Turn-start refusals that leave the session usable. Other start failures, such as a session that
 * cannot be reopened or a setup step that fails, can mean the agent lost the session, so the
 * server keeps its recovery for them.
 */
const refusedWithSessionIntact = (cause: unknown) =>
  isAcpModelSelectionError(cause) || isProviderCompactionUnsupportedError(cause);

/** A prompt-steered turn spans several prompts, each reporting its own usage. */
function addAcpUsage(
  total: EffectAcpSchema.Usage | undefined,
  usage: EffectAcpSchema.Usage | null | undefined,
): EffectAcpSchema.Usage | undefined {
  if (usage == null) return total;
  if (total === undefined) return usage;
  const optional = (left: number | null | undefined, right: number | null | undefined) =>
    left == null && right == null ? {} : { value: (left ?? 0) + (right ?? 0) };
  const thought = optional(total.thoughtTokens, usage.thoughtTokens);
  const cachedRead = optional(total.cachedReadTokens, usage.cachedReadTokens);
  const cachedWrite = optional(total.cachedWriteTokens, usage.cachedWriteTokens);
  return {
    totalTokens: total.totalTokens + usage.totalTokens,
    inputTokens: total.inputTokens + usage.inputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    ...("value" in thought ? { thoughtTokens: thought.value } : {}),
    ...("value" in cachedRead ? { cachedReadTokens: cachedRead.value } : {}),
    ...("value" in cachedWrite ? { cachedWriteTokens: cachedWrite.value } : {}),
  };
}

/**
 * Maps one per-turn usage sample (flavors with reportsPerTurnPromptUsage)
 * directly onto TurnTokenUsage: the response's counters already cover exactly
 * this prompt.
 */
export function acpPerTurnPromptUsage(
  usage: EffectAcpSchema.Usage | null | undefined,
  hasSubagents: boolean,
  terminalStatus: OrchestrationV2ProviderTurn["status"],
  geminiUsage = false,
): TurnTokenUsage {
  if (usage == null) {
    return { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents };
  }
  const inputTokens = geminiUsage
    ? usage.inputTokens + (usage.cachedReadTokens ?? 0)
    : usage.inputTokens;
  const outputTokens = usage.outputTokens;
  // TurnTokenUsage contract: input includes cache read + write and reasoning
  // is a subset of output, so clamp counters that exceed their parent and
  // drop the ones the agent left unset. Cache writes are capped at whatever
  // cache reads leave of input, so the pair cannot exceed it.
  const clampSubset = (value: number | null | undefined, parent: number) =>
    value == null ? undefined : Math.min(value, parent);
  const cachedInputTokens = clampSubset(usage.cachedReadTokens, inputTokens);
  const cacheCreationTokens = clampSubset(
    usage.cachedWriteTokens,
    inputTokens - (cachedInputTokens ?? 0),
  );
  const reasoningTokens = clampSubset(usage.thoughtTokens, outputTokens);
  return {
    usageScope: "main_agent",
    usageStatus: terminalStatus === "completed" ? "complete" : "partial",
    hasSubagents,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

interface AcpPromptOutcomeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  /** The native session can carry on: the turn resends this prompt once before failing. */
  readonly resumeWith?: string;
  /** Monotonic provider-log identity for the failing step when available. */
  readonly evidenceId?: number;
}

function sameAcpPromptOutcomeFailure(
  left: AcpPromptOutcomeFailure,
  right: AcpPromptOutcomeFailure,
): boolean {
  if (left.evidenceId !== undefined && right.evidenceId !== undefined) {
    return left.evidenceId === right.evidenceId;
  }
  return (
    left.threadDisposition === right.threadDisposition &&
    left.resumeWith === right.resumeWith &&
    left.failure.class === right.failure.class &&
    left.failure.message === right.failure.message &&
    left.failure.code === right.failure.code &&
    left.failure.retryable === right.failure.retryable &&
    (left.failure.resetAt === null) === (right.failure.resetAt === null) &&
    left.failure.verificationUrl === right.failure.verificationUrl
  );
}

type AcpPromptOutcomeCheck = ((
  result: EffectAcpSchema.PromptResponse,
  options?: {
    readonly retired?: boolean;
    readonly reportProgress?: boolean;
    readonly ignoreErrorAtOrBefore?: number;
    readonly ignoreTurnEvidenceAtOrBefore?: number;
    readonly stopBeforeUserInputAfter?: () => unknown;
    readonly requireUserInputUpperBound?: boolean;
    readonly requireUserInputBeforeComplete?: boolean;
    readonly boundErrorToOwnUserInput?: boolean;
    readonly userInputOffsetDelta?: number;
    readonly onStepBound?: (stepIndex: number) => void;
    readonly onOwnUserInputIndex?: (stepIndex: number) => void;
  },
) => Effect.Effect<AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined>) & {
  readonly baselineUnavailable?: boolean;
  readonly remainingUnanchoredPriorPromptCount?: number;
  readonly baseCheck?: AcpPromptOutcomeCheck;
  readonly minTurnStartIndex?: number;
  readonly errorOwnedAfterOwnUserInput?: boolean;
  readonly freshPostSettle?: boolean;
  readonly hasUserInputSinceBaseline?: () => Effect.Effect<boolean>;
  readonly ownUserInputIndex?: (userInputOffsetDelta?: number) => Effect.Effect<number | undefined>;
};

const unwrapOutcomeCheck = (
  check: AcpPromptOutcomeCheck | undefined,
): AcpPromptOutcomeCheck | undefined => check?.baseCheck ?? check;

const preferUsableOutcomeCheck = (
  current: AcpPromptOutcomeCheck | undefined,
  candidate: AcpPromptOutcomeCheck | undefined,
): AcpPromptOutcomeCheck | undefined => {
  if (candidate === undefined) return current;
  if (
    candidate.baselineUnavailable === true &&
    current !== undefined &&
    current.baselineUnavailable !== true
  ) {
    return current;
  }
  return candidate;
};

// Keeps the first usable turn-start watcher (replacing an unavailable initial one) while
// preserving any historical wake floor so later steers still exclude prior-turn evidence.
const sameOutcomeCheckIdentity = (
  left: AcpPromptOutcomeCheck | undefined,
  right: AcpPromptOutcomeCheck | undefined,
): boolean =>
  left !== undefined &&
  right !== undefined &&
  (left === right || (left.baseCheck ?? left) === (right.baseCheck ?? right));

const turnStartOutcomeCheck = (
  current: AcpPromptOutcomeCheck | undefined,
  candidate: AcpPromptOutcomeCheck | undefined,
): AcpPromptOutcomeCheck | undefined => {
  const unwrapped = unwrapOutcomeCheck(candidate);
  const preferred =
    current !== undefined && current.baselineUnavailable !== true
      ? current
      : preferUsableOutcomeCheck(current, unwrapped);
  if (preferred === undefined) return undefined;
  const minTurnStartIndex =
    candidate?.minTurnStartIndex === undefined
      ? current?.minTurnStartIndex
      : current?.minTurnStartIndex === undefined
        ? candidate.minTurnStartIndex
        : Math.max(current.minTurnStartIndex, candidate.minTurnStartIndex);
  if (minTurnStartIndex === undefined || preferred.minTurnStartIndex === minTurnStartIndex) {
    return preferred;
  }
  const baseCheck = preferred.baseCheck ?? preferred;
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) => preferred(result, checkOptions);
  return Object.assign(
    wrapped,
    { baseCheck, minTurnStartIndex },
    preferred.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    preferred.hasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: preferred.hasUserInputSinceBaseline },
    preferred.ownUserInputIndex === undefined
      ? {}
      : { ownUserInputIndex: preferred.ownUserInputIndex },
  );
};

const boundOutcomeCheck = (
  check: AcpPromptOutcomeCheck,
  ignoreErrorAtOrBefore: number,
  boundOptions?: { readonly excludePriorTurnEvidence?: boolean },
): AcpPromptOutcomeCheck => {
  const baseCheck = check.baseCheck ?? check;
  const excludePriorTurnEvidence = boundOptions?.excludePriorTurnEvidence === true;
  const minTurnStartIndex = excludePriorTurnEvidence
    ? check.minTurnStartIndex === undefined
      ? ignoreErrorAtOrBefore
      : Math.max(check.minTurnStartIndex, ignoreErrorAtOrBefore)
    : check.minTurnStartIndex;
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) => {
    const mergedIgnore =
      checkOptions?.ignoreErrorAtOrBefore === undefined
        ? ignoreErrorAtOrBefore
        : Math.max(ignoreErrorAtOrBefore, checkOptions.ignoreErrorAtOrBefore);
    const mergedTurnEvidenceIgnore = excludePriorTurnEvidence
      ? checkOptions?.ignoreTurnEvidenceAtOrBefore === undefined
        ? ignoreErrorAtOrBefore
        : Math.max(ignoreErrorAtOrBefore, checkOptions.ignoreTurnEvidenceAtOrBefore)
      : checkOptions?.ignoreTurnEvidenceAtOrBefore;
    return check(result, {
      ...checkOptions,
      ignoreErrorAtOrBefore: mergedIgnore,
      ...(mergedTurnEvidenceIgnore === undefined
        ? {}
        : { ignoreTurnEvidenceAtOrBefore: mergedTurnEvidenceIgnore }),
    });
  };
  return Object.assign(
    wrapped,
    { baseCheck },
    check.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    minTurnStartIndex === undefined ? {} : { minTurnStartIndex },
    check.errorOwnedAfterOwnUserInput === true
      ? { errorOwnedAfterOwnUserInput: true as const }
      : {},
    check.freshPostSettle === true ? { freshPostSettle: true as const } : {},
    check.hasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: check.hasUserInputSinceBaseline },
    check.ownUserInputIndex === undefined ? {} : { ownUserInputIndex: check.ownUserInputIndex },
  );
};

// Excludes prior-wake turn-progress evidence (e.g. a wake's PLANNER_RESPONSE) without ignoring errors.
const boundOutcomeCheckTurnEvidence = (
  check: AcpPromptOutcomeCheck,
  ignoreTurnEvidenceAtOrBefore: number,
): AcpPromptOutcomeCheck => {
  const baseCheck = check.baseCheck ?? check;
  const minTurnStartIndex =
    check.minTurnStartIndex === undefined
      ? ignoreTurnEvidenceAtOrBefore
      : Math.max(check.minTurnStartIndex, ignoreTurnEvidenceAtOrBefore);
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) => {
    const mergedTurnEvidenceIgnore =
      checkOptions?.ignoreTurnEvidenceAtOrBefore === undefined
        ? ignoreTurnEvidenceAtOrBefore
        : Math.max(ignoreTurnEvidenceAtOrBefore, checkOptions.ignoreTurnEvidenceAtOrBefore);
    return check(result, {
      ...checkOptions,
      ignoreTurnEvidenceAtOrBefore: mergedTurnEvidenceIgnore,
    });
  };
  return Object.assign(
    wrapped,
    { baseCheck, minTurnStartIndex },
    check.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    check.errorOwnedAfterOwnUserInput === true
      ? { errorOwnedAfterOwnUserInput: true as const }
      : {},
    check.freshPostSettle === true ? { freshPostSettle: true as const } : {},
    check.hasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: check.hasUserInputSinceBaseline },
    check.ownUserInputIndex === undefined ? {} : { ownUserInputIndex: check.ownUserInputIndex },
  );
};

// Marks a post-settle watcher captured after a turn's prompt so steer fallback does not shift its offset.
const markFreshPostSettleOutcomeCheck = (check: AcpPromptOutcomeCheck): AcpPromptOutcomeCheck => {
  if (check.freshPostSettle === true) return check;
  const baseCheck = check.baseCheck ?? check;
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) => check(result, checkOptions);
  return Object.assign(
    wrapped,
    { baseCheck, freshPostSettle: true as const },
    check.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    check.minTurnStartIndex === undefined ? {} : { minTurnStartIndex: check.minTurnStartIndex },
    check.errorOwnedAfterOwnUserInput === true
      ? { errorOwnedAfterOwnUserInput: true as const }
      : {},
    check.hasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: check.hasUserInputSinceBaseline },
    check.ownUserInputIndex === undefined ? {} : { ownUserInputIndex: check.ownUserInputIndex },
  );
};

// Persists replacement-prompt error ownership onto handed-off watchers so later detached wakes
// cannot rediscover a predecessor error written before the replacement prompt's own USER_INPUT.
const boundOutcomeCheckToOwnUserInput = (check: AcpPromptOutcomeCheck): AcpPromptOutcomeCheck => {
  const baseCheck = check.baseCheck ?? check;
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) =>
    check(result, {
      ...checkOptions,
      boundErrorToOwnUserInput: true,
    });
  return Object.assign(
    wrapped,
    { baseCheck, errorOwnedAfterOwnUserInput: true as const },
    check.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    check.minTurnStartIndex === undefined ? {} : { minTurnStartIndex: check.minTurnStartIndex },
    check.hasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: check.hasUserInputSinceBaseline },
    check.ownUserInputIndex === undefined ? {} : { ownUserInputIndex: check.ownUserInputIndex },
  );
};

// Reusing a prior prompt's watcher as a steer fallback must only report failures,
// never claim progress/completion from steps written by the earlier prompt.
const failureOnlyOutcomeCheck = (
  check: AcpPromptOutcomeCheck,
  ignoreErrorAtOrBefore?: number,
  fallbackOptions?: { readonly userInputOffsetDelta?: number },
): AcpPromptOutcomeCheck => {
  const baseCheck = check.baseCheck ?? check;
  const offsetDelta = fallbackOptions?.userInputOffsetDelta ?? 0;
  const wrappedOwnUserInputIndex =
    check.ownUserInputIndex === undefined
      ? undefined
      : (userInputOffsetDelta?: number) =>
          check.ownUserInputIndex!((userInputOffsetDelta ?? 0) + offsetDelta);
  const wrappedHasUserInputSinceBaseline =
    wrappedOwnUserInputIndex === undefined
      ? check.hasUserInputSinceBaseline
      : () => wrappedOwnUserInputIndex().pipe(Effect.map((stepIndex) => stepIndex !== undefined));
  const wrapped: AcpPromptOutcomeCheck = (result, checkOptions) => {
    const mergedIgnore =
      ignoreErrorAtOrBefore === undefined
        ? checkOptions?.ignoreErrorAtOrBefore
        : checkOptions?.ignoreErrorAtOrBefore === undefined
          ? ignoreErrorAtOrBefore
          : Math.max(ignoreErrorAtOrBefore, checkOptions.ignoreErrorAtOrBefore);
    const mergedOffsetDelta = (checkOptions?.userInputOffsetDelta ?? 0) + offsetDelta;
    const forwardedOptions =
      checkOptions?.retired === undefined &&
      mergedIgnore === undefined &&
      checkOptions?.ignoreTurnEvidenceAtOrBefore === undefined &&
      checkOptions?.stopBeforeUserInputAfter === undefined &&
      checkOptions?.requireUserInputUpperBound === undefined &&
      checkOptions?.requireUserInputBeforeComplete === undefined &&
      checkOptions?.boundErrorToOwnUserInput === undefined &&
      mergedOffsetDelta === 0 &&
      checkOptions?.onStepBound === undefined &&
      checkOptions?.onOwnUserInputIndex === undefined &&
      check.ownUserInputIndex === undefined
        ? undefined
        : {
            ...(checkOptions?.retired === undefined ? {} : { retired: checkOptions.retired }),
            ...(mergedIgnore === undefined ? {} : { ignoreErrorAtOrBefore: mergedIgnore }),
            ...(checkOptions?.ignoreTurnEvidenceAtOrBefore === undefined
              ? {}
              : { ignoreTurnEvidenceAtOrBefore: checkOptions.ignoreTurnEvidenceAtOrBefore }),
            ...(checkOptions?.stopBeforeUserInputAfter === undefined
              ? {}
              : { stopBeforeUserInputAfter: checkOptions.stopBeforeUserInputAfter }),
            ...(checkOptions?.requireUserInputUpperBound === undefined
              ? {}
              : { requireUserInputUpperBound: checkOptions.requireUserInputUpperBound }),
            ...(checkOptions?.requireUserInputBeforeComplete === undefined
              ? {}
              : { requireUserInputBeforeComplete: checkOptions.requireUserInputBeforeComplete }),
            ...(checkOptions?.boundErrorToOwnUserInput === true ||
            check.ownUserInputIndex !== undefined
              ? { boundErrorToOwnUserInput: true }
              : {}),
            ...(mergedOffsetDelta > 0 && check.ownUserInputIndex !== undefined
              ? { userInputOffsetDelta: mergedOffsetDelta }
              : {}),
            ...(checkOptions?.onStepBound === undefined
              ? {}
              : { onStepBound: checkOptions.onStepBound }),
            ...(checkOptions?.onOwnUserInputIndex === undefined
              ? {}
              : { onOwnUserInputIndex: checkOptions.onOwnUserInputIndex }),
          };
    return check(result, forwardedOptions).pipe(
      Effect.map((outcome) => (outcome === "completed" ? undefined : outcome)),
    );
  };
  return Object.assign(
    wrapped,
    { baseCheck },
    check.baselineUnavailable === true ? { baselineUnavailable: true as const } : {},
    check.minTurnStartIndex === undefined ? {} : { minTurnStartIndex: check.minTurnStartIndex },
    check.ownUserInputIndex !== undefined || check.errorOwnedAfterOwnUserInput === true
      ? { errorOwnedAfterOwnUserInput: true as const }
      : {},
    wrappedHasUserInputSinceBaseline === undefined
      ? {}
      : { hasUserInputSinceBaseline: wrappedHasUserInputSinceBaseline },
    wrappedOwnUserInputIndex === undefined ? {} : { ownUserInputIndex: wrappedOwnUserInputIndex },
  );
};

const stripOutcomeResumeWith = (failure: AcpPromptOutcomeFailure): AcpPromptOutcomeFailure => {
  if (failure.resumeWith === undefined) return failure;
  const { resumeWith: _droppedResumeWith, ...nonResumableFailure } = failure;
  return nonResumableFailure;
};

const unanchoredPromptTextNeedle = (text: string): string => text.trim().slice(0, 512);

export interface AcpAdapterV2Flavor {
  readonly buildAttachmentPrompt?: (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
  }) => Effect.Effect<ReadonlyArray<EffectAcpSchema.ContentBlock>, EffectAcpErrors.AcpError>;
  readonly promptFailure?: (cause: unknown) => OrchestrationV2ProviderFailure;
  /** The flavor's runtime refuses a version the policy rates broken when it starts. */
  readonly checksVersionAtHandshake?: boolean;
  /**
   * Runs before `session/prompt`; the check reports a failure hidden by a clean stop or a
   * retired (silent) prompt, or `completed` if the agent had finished. A failure restarts the
   * runtime; a `broken` thread starts a fresh session. A prompt-steer passes its turn's first
   * check as `turnStart`, so evidence from earlier in the turn still counts.
   */
  readonly watchPromptOutcome?: (
    sessionId: string,
    turnStart?: AcpPromptOutcomeCheck,
    watchOptions?: {
      readonly priorPromptCount?: number;
      readonly promptCountBaseline?: AcpPromptOutcomeCheck;
      readonly countFromSessionStart?: boolean;
      readonly unanchoredPriorPromptCount?: number;
      readonly unanchoredPriorPromptTexts?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<AcpPromptOutcomeCheck>;
  readonly requiresSignIn?: (cause: unknown) => boolean;
  /**
   * Runs before attachment paths, T3 instructions and native slash-command detection,
   * so a rewrite can turn the user's text into a native command.
   */
  readonly rewriteUserText?: (
    text: string,
    turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
  ) => Effect.Effect<string, never, ChildProcessSpawner.ChildProcessSpawner>;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly supportsNativeGoals?: Effect.Effect<boolean>;
  readonly clientCapabilitiesMeta?: NonNullable<
    EffectAcpSchema.InitializeRequest["clientCapabilities"]
  >["_meta"];
  readonly mcpOverHttp?: boolean;
  /**
   * The agent has no tool search of its own, so T3 lists optional tools on demand.
   * `"proxy"` keeps a fixed core set plus `tool_search` and `tool_call` for agents that freeze tools per turn.
   */
  readonly deferMcpTools?: boolean | "proxy";
  readonly normalizeSessionUpdate?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => EffectAcpSchema.SessionNotification;
  /** Extract provider-specific context usage while preserving the original session update. */
  readonly extractContextUsage?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => ThreadTokenUsageSnapshot | undefined;
  /**
   * Agent updates that belong to no turn (Kiro's own cloud-config fetch). They
   * are dropped before anything reads them, so they neither show in the turn
   * nor count as it starting.
   */
  readonly ignoreSessionUpdate?: (notification: EffectAcpSchema.SessionNotification) => boolean;
  readonly onAvailableCommandsUpdate?: (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
  ) => Effect.Effect<void>;
  readonly onSessionConfigurationUpdate?: (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    modeState: AcpSessionModeState | undefined,
    modelState: EffectAcpSchema.SessionModelState | null | undefined,
    options?: { readonly lastCatalogKey?: string | null },
  ) => Effect.Effect<string | null | void>;
  readonly onUrlElicitation?: (input: {
    readonly elicitationId: string;
    readonly url: string;
    readonly message: string;
  }) => Effect.Effect<boolean>;
  /**
   * The adapter applies the schema's `required` list to the returned form, so `respond` gets no
   * entry for a single choice the user skipped and leaves that field out of its content.
   */
  readonly extractElicitationForm?: (
    request: EffectAcpSchema.CreateElicitationRequest,
  ) => ElicitationQuestionForm | undefined;
  readonly withRuntimeStartup?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly makeRuntime: (
    input: AcpAdapterV2RuntimeInput,
  ) => Effect.Effect<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    EffectAcpErrors.AcpError,
    ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
  >;
  readonly customModels?: ReadonlyArray<string>;
  /** The agent may run another model than session/new reports, so the model is always written. */
  readonly alwaysSetModel?: boolean;
  /** Values the client shows for options a new session's selection leaves unset. */
  readonly unsetOptionDefaults?: Effect.Effect<NonNullable<ModelSelection["options"]>>;
  readonly resolveModelId?: (selection: ModelSelection) => string | undefined;
  /**
   * The agent advertises its model option only after `session/new` returns
   * (Kiro sends it in a `config_option_update`), so in-session model switching
   * is not inferred from the setup result.
   */
  readonly modelOptionArrivesLate?: boolean;
  /** Reopen a session with `session/resume` when the agent offers both it and `session/load`. */
  readonly preferResumeSession?: boolean;
  readonly getModelContextWindow?: (
    selection: ModelSelection,
    session: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  ) => number | undefined;
  readonly applyModelSelection?: (input: {
    readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
    readonly startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
  /**
   * Model-selection option ids `applyModelSelection` sets itself under a
   * native id, which the generic option loop then skips (Kiro's
   * `reasoningEffort` is its `effortLevel`).
   */
  readonly ownedModelOptionIds?: ReadonlyArray<string>;
  readonly lockSessionModeToPolicy?: true;
  readonly sessionModeForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => string | undefined;
  /**
   * Native select-option values to apply for a runtime policy (e.g. Kiro's
   * `autopilot`), set on every session configure. A value the session does
   * not advertise is skipped; an agent rejecting it fails the session.
   */
  readonly sessionConfigForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  ) => ReadonlyArray<{ readonly id: string; readonly value: string }>;
  /**
   * The runtime mode a native session mode grants, for flavors whose modes are permission levels.
   * A picked mode this does not place within the thread's runtime mode is not applied.
   */
  readonly runtimeModeForSessionMode?: (modeId: string) => RuntimeMode | undefined;
  readonly clientFileSystem?: {
    /** `extraRoots` are the folders the active policy grants besides `cwd`. */
    readonly readTextFile: (
      request: EffectAcpSchema.ReadTextFileRequest,
      cwd: string | null,
      extraRoots: ReadonlyArray<string>,
    ) => Effect.Effect<EffectAcpSchema.ReadTextFileResponse, EffectAcpErrors.AcpError>;
    readonly writeTextFile?: (
      request: EffectAcpSchema.WriteTextFileRequest,
      cwd: string | null,
    ) => Effect.Effect<EffectAcpSchema.WriteTextFileResponse, EffectAcpErrors.AcpError>;
  };
  readonly extractPermissionQuestion?: (request: EffectAcpSchema.RequestPermissionRequest) =>
    | {
        readonly question: OrchestrationV2UserInputQuestion;
        readonly respond: (
          answers: ProviderUserInputAnswers,
        ) => EffectAcpSchema.RequestPermissionResponse | undefined;
      }
    | undefined;
  /** Grok Auto asks only about classifier refusals; T3 policy must not auto-approve them. */
  readonly permissionDisposition?: (
    policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => AcpPermissionDisposition;
  readonly approvalOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<ProviderApprovalOption>;
  /** Options T3 may answer with; the rest (e.g. Devin's bypass-permissions plan exit) are never sent. */
  readonly answerablePermissionOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<EffectAcpSchema.PermissionOption>;
  readonly onSessionEvent?: (
    event: AcpSessionRuntime.AcpSessionRuntimeEvent,
    cwd: string,
  ) => Effect.Effect<void>;
  readonly subagentsIdleOnTurnCompletion?: boolean;
  /**
   * Subagents the agent goes on running after its prompt, with no update when one ends. Asked
   * when the prompt ends and whenever a reply ends, including mid-prompt and in a steered prompt
   * that stays open; the native task ids it returns hold the turn open and the rest become idle.
   */
  readonly subagentsOutlivingPrompt?: (input: {
    readonly sessionId: string;
    readonly nativeTaskIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, string>;
  }) => Effect.Effect<ReadonlyArray<string>>;
  /** Tool calls that can wake, park, or kill an outliving subagent (e.g. Antigravity swarm tools). */
  readonly toolMayChangeOutlivingSubagents?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Outliving subagents of the session the agent reports at work, keyed by launching tool call id.
   * Ones this adapter no longer tracks (a restart or failed run lost them) rejoin the current run.
   */
  readonly outlivingSubagentsAtWork?: (input: { readonly sessionId: string }) => Effect.Effect<
    ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
    }>
  >;
  /**
   * Reads projected timeline entries for a subagent whose provider writes child work to a local
   * transcript instead of streaming child ACP notifications. Called periodically while active and
   * once more with `finalize: true` before transitioning the subagent to a terminal or idle state.
   * `model` is the model the child reports it ran, when its transcript names one.
   */
  readonly readSubagentTranscript?: (input: {
    readonly sessionId: string;
    readonly nativeTaskId: string;
    readonly childSessionId: string | null;
    readonly launch: { readonly title: string | null; readonly prompt: string };
    readonly siblings: ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly title: string | null;
      readonly prompt: string;
    }>;
    readonly finalize: boolean;
  }) => Effect.Effect<{
    readonly entries: ReadonlyArray<AcpSubagentTranscriptEntry>;
    readonly model?: string | undefined;
  }>;
  readonly supportsCompaction?: boolean;
  /** Sends `/compact` as a prompt, only to sessions whose advertised commands include `compact`. */
  readonly compactViaAdvertisedCommand?: boolean;
  /**
   * Native steering: `send` queues a message into the running turn and returns the
   * agent's id for it, which `injectedSteerId` reads from the update that delivers it.
   * No id means the running turn reads the message once the agent accepts it.
   */
  readonly steering?: {
    readonly send: (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
      sessionId: string,
      text: string,
      images: ReadonlyArray<EffectAcpSchema.ContentBlock>,
    ) => Effect.Effect<string | undefined, EffectAcpErrors.AcpError>;
    readonly injectedSteerId?: (
      notification: EffectAcpSchema.SessionNotification,
    ) => string | undefined;
  };
  /**
   * Steers with another `session/prompt` while one runs: the agent answers the running prompt
   * `end_turn` and carries the turn on under the new one, leaving its tools and subagents alone.
   */
  readonly steersWithPrompt?: (
    initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
  ) => boolean;
  /**
   * `_meta` that marks a `steersWithPrompt` prompt as a steer while the turn's prompt is open.
   * An agent that refuses it with -32600 (its turn ended first) gets the steer as a plain prompt.
   */
  readonly steerPromptMeta?: NonNullable<EffectAcpSchema.PromptRequest["_meta"]>;
  /**
   * Optional per-turn boundary classifier for `steersWithPrompt` flavors whose agent can finish
   * an in-flight reply before starting a steered prompt.
   */
  readonly promptSteerBoundary?: () => AcpPromptSteerBoundary;
  /**
   * Native fork from an earlier turn. `nativeTurnId` reads the agent's id for a running
   * turn's prompt, which the turn keeps as its native ref; forking from that turn sends
   * `forkMeta(id)` as the `session/fork` `_meta`.
   */
  readonly forkFromTurn?: {
    readonly supported: (
      initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
    ) => boolean;
    readonly nativeTurnId: (
      notification: EffectAcpSchema.SessionNotification,
    ) => string | undefined;
    readonly forkMeta: (
      nativeTurnId: string,
    ) => NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]>;
  };
  /**
   * Compacts with the agent's own request, for agents that answer a `/compact` prompt as chat.
   * Compaction is refused when `supported` rejects the running agent's `initialize` result.
   */
  readonly compactSession?: {
    readonly supported: (
      initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
    ) => boolean;
    readonly compact: (
      runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
      sessionId: string,
    ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  };
  readonly runtimeHarness?: string;
  readonly registerExtensions?: (
    context: AcpAdapterV2ExtensionContext,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly extractSubagentSessionEvent?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => AcpSubagentSessionEvent | undefined;
  readonly extractSubagentUpdate?: (
    toolCall: AcpToolCallState,
  ) => AcpAdapterV2SubagentUpdate | undefined;
  readonly isProvisionalSubagentTool?: (toolCall: AcpToolCallState) => boolean;
  readonly normalizeToolCall?: (toolCall: AcpToolCallState) => AcpToolCallState;
  readonly isCancelledToolCall?: (payload: unknown) => boolean;
  readonly extractProposedPlanMarkdown?: (toolCall: AcpToolCallState) => string | undefined;
  readonly extractBackgroundTaskId?: (toolCall: AcpToolCallState) => string | undefined;
  /** Distinguishes commands from monitors when lifecycle notifications omit their kind. */
  readonly isBackgroundCommandTool?: (toolCall: AcpToolCallState) => boolean;
  readonly extractBackgroundToolMutation?: (text: string) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly extractSubagentEndNotice?: (text: string) =>
    | {
        readonly childSessionId: string;
        readonly status: "completed" | "failed";
      }
    | undefined;
  readonly extractBackgroundTaskCompletion?: (toolCall: AcpToolCallState) => ReadonlyArray<{
    readonly taskId: string;
    readonly status: "running" | "completed" | "failed";
    readonly appendOutput: string;
  }>;
  readonly isPersistentBackgroundTool?: (toolCall: AcpToolCallState) => boolean;
  /**
   * A tool the agent goes on running after its prompt ends, and reports on by itself when the
   * tool ends. With `deferFinalizeForBackgroundWork`, the turn stays open until then.
   */
  readonly toolOutlivesPrompt?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Finalize a settled turn held only by running commands once the session has been silent for
   * `timeout`, so a command that never reports back cannot leave the thread in Working forever.
   * Other holds (questions, schedules, subagents) keep the turn open as before.
   */
  readonly postSettleCommandHold?: {
    readonly timeout: Duration.Input;
    readonly isCommand: (toolCall: AcpToolCallState) => boolean;
  };
  readonly isProviderWakeNotification?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => boolean;
  readonly deferFinalizeForBackgroundWork?: AcpNegotiatedFlag;
  /**
   * Every model reply ends with `usage_update`, also the ones the agent starts with no prompt
   * open. A turn that ends on the deferred finalize waits for it instead of the short debounce.
   */
  readonly replyEndsWithUsageUpdate?: boolean;
  /**
   * True when the agent has a queued wake or in-flight reply that has not streamed yet (for
   * example, a second background task finished while the first wake's reply was running).
   * Checked before finalizing a settled prompt or its deferred debounce, so the turn waits
   * through `ACP_OPEN_REPLY_QUIET_LIMIT` instead of closing early.
   */
  readonly hasPendingReply?: (sessionId: string) => Effect.Effect<boolean>;
  /** The model the agent ran the session's latest reply on, when ACP does not report it. */
  readonly executedModel?: (sessionId: string) => Effect.Effect<string | undefined>;
  readonly assertComplete?: Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Interrupt the local prompt fiber before `session/cancel` (Grok wedged prompts). */
  readonly interruptPromptOnCancel?: boolean;
  /**
   * Hold `session/cancel` until an update after `session/prompt` matches `isStart`,
   * or `bound` has passed; skip it if the prompt settles first. Kiro 2.27.1 can
   * drop a cancel sent just after the prompt and run the turn to completion.
   */
  readonly cancelAfterPromptStarts?: {
    readonly isStart: (update: EffectAcpSchema.SessionUpdate) => boolean;
    readonly bound: Duration.Input;
  };
  /**
   * The agent's PromptResponse.usage counters read per-turn. The ACP spec
   * leaves usage semantics open, so this stays unset until proven live.
   */
  readonly reportsPerTurnPromptUsage?: boolean;
  /** Antigravity 1.5+ usage: inputTokens leaves out cachedReadTokens, while outputTokens already includes thoughtTokens. */
  readonly geminiPromptUsage?: boolean;
  /**
   * Fails a dispatched prompt after this long with no update for its session while no
   * agent request, tool or subagent is open, and replaces the agent before the next turn.
   */
  readonly promptInactivityTimeout?: Duration.Input;
  /** Grok can retain task_already_running until process exit. */
  readonly restartRuntimeAfterInterrupt?: boolean;
  /** Prompt failures after which the agent process keeps failing until replaced. */
  readonly restartRuntimeAfterPromptError?: (error: unknown) => boolean;
  readonly restartRuntimeOnEveryInterrupt?: boolean;
  readonly terminateRuntimeProcessGroupOnInterrupt?: boolean;
  readonly preserveRuntimeOnSettledInterrupt?: boolean;
  readonly enablePostSettleContinuation?: AcpNegotiatedFlag;
  /** A native request after prompt settlement starts a continuation before it is handled. */
  readonly wakeOnDetachedRequest?: boolean;
  /** Settle on native idle after the accepted user echo, only on negotiated ACP v2. */
  readonly followAgentWorkState?: boolean;
  /**
   * Grok CLI currently accepts and vision-processes image blocks while still
   * reporting the capability as false; without this override, screenshot turns
   * fail before `session/prompt`.
   */
  readonly supportsImagePrompts?: boolean;
  /**
   * True when this session's native system prompt carries T3's PR-linking instructions, so
   * turns omit them. Must use the same negotiated check that sent them on session setup.
   */
  readonly sessionCarriesPullRequestLinking?: (
    initializeResult: EffectAcpSchema.InitializeResponse,
  ) => boolean;
}

/**
 * A flavor flag that is either fixed, or read from the agent's `initialize` result for
 * agents identified only there, such as one launched through a wrapper command.
 */
type AcpNegotiatedFlag =
  | boolean
  | ((initializeResult: EffectAcpSchema.InitializeResponse) => boolean);

const readNegotiatedFlag = (
  flag: AcpNegotiatedFlag | undefined,
  initializeResult: EffectAcpSchema.InitializeResponse,
) => (typeof flag === "function" ? flag(initializeResult) : flag === true);

function acpSupportsImagePrompts(input: {
  readonly flavorSupportsImagePrompts?: boolean | undefined;
  readonly negotiatedImage?: boolean | undefined;
}): boolean {
  return input.flavorSupportsImagePrompts === true || input.negotiatedImage === true;
}

export function acpScopedNativeId(instanceId: ProviderInstanceId, nativeId: string): string {
  return `provider-instance:${encodeURIComponent(instanceId)}:${nativeId}`;
}

function acpProviderItemNativeId(input: {
  readonly instanceId: ProviderInstanceId;
  readonly itemIdentityVersion: 2 | undefined;
  readonly nativeId: string;
}): string {
  return input.itemIdentityVersion === 2
    ? acpScopedNativeId(input.instanceId, input.nativeId)
    : input.nativeId;
}

export type AcpSubagentSessionEvent =
  | {
      readonly type: "state";
      readonly childSessionId: string;
      readonly parentSessionId: string;
      readonly status: "running" | "completed" | "failed" | "cancelled";
      readonly result: string | null;
    }
  | {
      readonly type: "delegation";
      readonly childSessionId: string;
      readonly parentSessionId: string | null;
      readonly delegationId: string;
      readonly prompt: string;
    };

export interface AcpAdapterV2SubagentUpdate {
  readonly nativeTaskId: string;
  readonly prompt: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly status:
    | "pending"
    | "running"
    | "idle"
    | "completed"
    | "failed"
    | "interrupted"
    | "cancelled";
  readonly childSessionId: string | null;
  readonly result: string | null;
  readonly suppressNormalTool?: boolean;
}

export type AcpSubagentTranscriptEntry = (
  | {
      readonly kind: "reasoning";
      readonly itemId: string;
      readonly text: string;
      readonly status: "running" | "completed";
      readonly title?: string | null | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "tool";
      readonly itemId: string;
      readonly toolCall: AcpToolCallState;
      readonly projectedStatus?: "interrupted" | undefined;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "assistant_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "user_message";
      readonly itemId: string;
      readonly text: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
  | {
      readonly kind: "error";
      readonly itemId: string;
      readonly message: string;
      readonly createdAt?: DateTime.Utc | undefined;
    }
) & {
  /** Names the transcript an entry came from when one subagent call runs several children. */
  readonly childKey?: string | undefined;
};

export interface AcpAdapterV2Options {
  readonly instanceId: ProviderInstanceId;
  readonly flavor: AcpAdapterV2Flavor;
  readonly selfInvocation: SelfInvocation;
  readonly clientTerminals?: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly shellCommands?: boolean;
  };
  readonly nativeLogging?: (threadId: ThreadId) => AcpAdapterV2NativeLogging;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly testHooks?: {
    readonly onDeferredFinalizeScheduled?: (debounce: Duration.Input) => Effect.Effect<void>;
    /** `cancelAfterPromptStarts`: Stop is holding `session/cancel` until the prompt starts. */
    readonly onCancelHeld?: () => Effect.Effect<void>;
    readonly afterPromptWireSettled?: () => Effect.Effect<void>;
    readonly afterPromptSettledWithBackgroundWork?: () => Effect.Effect<void>;
    readonly afterPromptCallback?: () => Effect.Effect<void>;
    readonly beforeOutcomeRetry?: () => Effect.Effect<void>;
    readonly onAwaitWakeReplay?: () => Effect.Effect<void>;
    readonly onInterruptBeforeAmbiguousDrain?: () => Effect.Effect<void>;
    readonly beforeCommitHiddenOutcomeFailure?: () => Effect.Effect<void>;
    readonly beforePermissionAdmissionPermit?: () => Effect.Effect<void>;
    readonly onNativeResponseLifecycle?: (event: {
      readonly generation?: number;
      readonly requestId?: string;
      readonly type:
        | "admission_rejected"
        | "failed"
        | "late_noop"
        | "registered"
        | "removed"
        | "timer_exited"
        | "timer_started"
        | "watcher_exited"
        | "watcher_started";
    }) => Effect.Effect<void>;
  };
}

export const AcpProviderCapabilitiesV2 = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: false,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: true,
    canForkThread: false,
    canForkFromTurn: false,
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
    supportsSteeringByInterruptRestart: true,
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
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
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
    // ACP lacks truncation; rollback starts a fresh agent session and turn start replays the kept history.
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: true,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "weak",
    nativeItemIds: "weak",
    nativeRequestIds: "weak",
  },
  runtimePolicy: {
    enforcement: "client-boundary",
  },
} satisfies OrchestrationV2ProviderCapabilities;

function canSwitchModelInSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  return findModelConfigOption(configOptions) !== undefined || models != null;
}

const STEER_DELIVERY_BOUND = "2 seconds";

/**
 * `session/fork` `_meta` for a fork from `providerTurnId`: none for the session head,
 * the flavor's meta for a turn the agent named, or `null` when the agent can't fork there.
 */
function forkFromTurnMetaFor(input: {
  readonly driver: ProviderDriverKind;
  readonly flavor: Pick<AcpAdapterV2Flavor, "forkFromTurn">;
  readonly canForkFromTurn: boolean;
  readonly forkInput: ProviderAdapter.ProviderAdapterV2ForkThreadInput;
}): NonNullable<EffectAcpSchema.ForkSessionRequest["_meta"]> | undefined | null {
  const { forkInput } = input;
  if (forkInput.providerTurnId === undefined) return undefined;
  const turns = (forkInput.sourceProviderTurns ?? []).filter(
    (turn) => turn.providerThreadId === forkInput.sourceProviderThread.id,
  );
  const target = turns.find((turn) => turn.id === forkInput.providerTurnId);
  if (target === undefined) return null;
  if (turns.every((turn) => turn.ordinal <= target.ordinal)) return undefined;
  const ref = target.nativeTurnRef;
  if (
    input.flavor.forkFromTurn === undefined ||
    !input.canForkFromTurn ||
    ref === null ||
    ref.driver !== input.driver ||
    ref.strength !== "strong" ||
    ref.nativeId === null
  ) {
    return null;
  }
  return input.flavor.forkFromTurn.forkMeta(ref.nativeId);
}

function isCompactionMessage(message: ProviderAdapter.ProviderAdapterV2TurnMessage): boolean {
  return message.text.trim() === "/compact" && message.attachments.length === 0;
}

/** `/compact`, optionally followed by preservation instructions that some agents accept. */
function isCompactCommand(message: ProviderAdapter.ProviderAdapterV2TurnMessage): boolean {
  return /^\/compact(?:\s|$)/.test(message.text.trim()) && message.attachments.length === 0;
}

function negotiatedCapabilities(
  base: OrchestrationV2ProviderCapabilities,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  modelOptionArrivesLate: boolean,
  forksFromTurn: boolean,
  steersWithPrompt: boolean,
): OrchestrationV2ProviderCapabilities {
  const agent = started.initializeResult.agentCapabilities ?? {};
  const session = agent.sessionCapabilities;
  const setup = started.sessionSetupResult;
  const canSwitchModel =
    modelOptionArrivesLate || canSwitchModelInSession(setup.configOptions, setup.models);
  const canLoad = agent.loadSession === true;
  const canFork = session?.fork != null;
  return {
    ...base,
    sessions: {
      ...base.sessions,
      supportsModelSwitchInSession: canSwitchModel,
    },
    threads: {
      ...base.threads,
      canReadThreadSnapshot: canLoad,
      canForkThread: canFork,
      canForkFromTurn: canFork && forksFromTurn,
    },
    turns: {
      ...base.turns,
      supportsActiveSteering: base.turns.supportsActiveSteering || steersWithPrompt,
    },
    tools: {
      ...base.tools,
      supportsMcpTools: true,
    },
    checkpointing: {
      ...base.checkpointing,
      providerCanReadConversationSnapshot: canLoad,
    },
  };
}

interface AcpMcpContext {
  readonly servers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly acpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly httpServers: ReadonlyArray<EffectAcpSchema.McpServer>;
  readonly processEnvironment?: NodeJS.ProcessEnv;
  readonly endpoint?: string;
  readonly authorization?: string;
  /** Only proxy mode reaches the stdio and MCP-over-ACP bridges; Copilot lists every tool there. */
  readonly bridgeToolExposure?: McpProviderSession.McpToolExposureMode;
}

function mcpToolExposureMode(
  deferMcpTools: boolean | "proxy" | undefined,
): McpProviderSession.McpToolExposureMode | undefined {
  if (deferMcpTools === "proxy") return "deferred-proxy";
  return deferMcpTools === true ? "deferred" : undefined;
}

// A GUI-subsystem executable (packaged Windows desktop) does not hold the console, so PowerShell
// neither waits for it nor captures its output or exit code; cmd.exe running a batch file does.
// cmd.exe decodes batch files with the console code page, so paths come from the (UTF-16) environment.
const ACP_MCP_CALL_LAUNCHER = [
  "@echo off",
  "setlocal EnableExtensions DisableDelayedExpansion",
  'set "ELECTRON_RUN_AS_NODE=1"',
  "if not defined T3_ACP_MCP_ENTRYPOINT goto packaged",
  '"%T3_ACP_MCP_NODE%" "%T3_ACP_MCP_ENTRYPOINT%" acp-mcp-call %*',
  "exit /b %errorlevel%",
  ":packaged",
  '"%T3_ACP_MCP_NODE%" acp-mcp-call %*',
  "",
].join("\r\n");

const writeAcpMcpCallLauncher = Effect.fn("AcpAdapterV2.writeAcpMcpCallLauncher")(function* (
  stateDir: string,
) {
  if (!(yield* HostProcess.isWindows)) return undefined;
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = `${stateDir}\\acp`;
  const launcherPath = `${dir}\\acp-mcp-call.cmd`;
  return yield* fileSystem.makeDirectory(dir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFileString(launcherPath, ACP_MCP_CALL_LAUNCHER)),
    Effect.as(launcherPath),
    Effect.catch((error) =>
      Effect.logWarning("Could not write the ACP terminal tool launcher.", error).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});
/**
 * The user's MCP servers as ACP entries. ACP wants an absolute command, so a bare name
 * like `npx` is looked up on the agent's PATH (sent as typed if not found). Http entries
 * are dropped later for agents that don't advertise http.
 */
function acpUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
  resolveCommand: (server: string, command: string) => string,
): ReadonlyArray<EffectAcpSchema.McpServer> {
  return servers.map((server) =>
    server.transport.type === "stdio"
      ? {
          // Untyped like T3's own entry: the shape every ACP version accepts.
          name: server.name,
          command: resolveCommand(server.name, server.transport.command),
          args: [...server.transport.args],
          env: Object.entries(mcpServerVariableRecord(server.transport.env)).map(
            ([name, value]) => ({ name, value }),
          ),
        }
      : {
          type: "http" as const,
          name: server.name,
          url: server.transport.url,
          headers: Object.entries(mcpServerVariableRecord(server.transport.headers)).map(
            ([name, value]) => ({ name, value }),
          ),
        },
  );
}

export function acpMcpContext(
  session: McpProviderSession.McpProviderSessionConfig | undefined,
  self: SelfInvocation,
  mcpOverHttp: boolean | undefined,
  deferMcpTools: boolean | "proxy" | undefined,
  callLauncher: string | undefined,
  resolveCommand: (server: string, command: string) => string = (_server, command) => command,
): AcpMcpContext {
  if (session === undefined) {
    return { servers: [], acpServers: [], httpServers: [] };
  }
  const exposure = mcpToolExposureMode(deferMcpTools);
  const bridgeToolExposure = exposure === "deferred-proxy" ? exposure : undefined;
  // Both lists carry them: an agent that takes T3's server over ACP or HTTP
  // gets only that list, so the user's servers would otherwise be lost.
  const userServers = acpUserMcpServers(session.tools?.servers ?? [], resolveCommand);
  // The MCP gateway serves servers T3 signed in to at `<endpoint>/up/<name>`, with the session's
  // own bearer. Agents without HTTP MCP drop those, so they reach them through the stdio bridge.
  const gatewayPrefix = `${session.endpoint}/up/`;
  const sourceServers = session.tools?.servers ?? [];
  const isRouted = (server: ResolvedMcpServer) =>
    server.transport.type === "http" && server.transport.url.startsWith(gatewayPrefix);
  const bridgedUserServers: ReadonlyArray<EffectAcpSchema.McpServer> = [
    ...acpUserMcpServers(
      sourceServers.filter((server) => !isRouted(server)),
      resolveCommand,
    ),
    ...sourceServers.filter(isRouted).map((server) => ({
      name: server.name,
      command: self.command,
      args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
      env: [
        { name: "ELECTRON_RUN_AS_NODE", value: "1" },
        {
          name: "T3_ACP_MCP_ENDPOINT",
          value: server.transport.type === "http" ? server.transport.url : "",
        },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader },
      ],
    })),
  ];
  // codex-acp 1.2.0 and pi-acp drop injected HTTP servers, so HTTP is opt-in per flavor.
  return {
    servers: [
      {
        name: "t3-code",
        command: self.command,
        args: [...selfInvocationArgs(self, ["acp-mcp-bridge"])],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_ENDPOINT", value: session.endpoint },
          { name: "T3_ACP_MCP_AUTHORIZATION", value: session.authorizationHeader },
          ...(bridgeToolExposure === undefined
            ? []
            : [{ name: "T3_ACP_MCP_TOOL_EXPOSURE", value: bridgeToolExposure }]),
        ],
      },
      ...bridgedUserServers,
    ],
    acpServers: [{ type: "acp", name: "t3-code", serverId: "t3-code" }, ...bridgedUserServers],
    httpServers:
      mcpOverHttp === true
        ? [
            {
              type: "http",
              name: "t3-code",
              url: session.endpoint,
              headers: [
                { name: "Authorization", value: session.authorizationHeader },
                ...(exposure === undefined
                  ? []
                  : [{ name: McpProviderSession.MCP_TOOL_EXPOSURE_HEADER, value: exposure }]),
              ],
            },
            ...userServers,
          ]
        : [],
    endpoint: session.endpoint,
    authorization: session.authorizationHeader,
    ...(bridgeToolExposure === undefined ? {} : { bridgeToolExposure }),
    processEnvironment: {
      // The thread id every process the agent starts inherits, so a tool run
      // from its shell can find its T3 thread. Claude and Codex sessions set
      // the same variable (PortScanner.AGENT_THREAD_ENV; a string literal here
      // because this package cannot reach apps/server).
      T3CODE_THREAD_ID: session.threadId,
      T3_ACP_MCP_ENDPOINT: session.endpoint,
      T3_ACP_MCP_AUTHORIZATION: session.authorizationHeader,
      T3_ACP_MCP_NODE: self.command,
      ...(self.entrypoint === undefined ? {} : { T3_ACP_MCP_ENTRYPOINT: self.entrypoint }),
      ...(callLauncher === undefined ? {} : { T3_ACP_MCP_CALL: callLauncher }),
    },
  };
}

function acpMcpActivation(context: AcpMcpContext) {
  return {
    mcpServers: context.servers,
    acpMcpServers: context.acpServers,
    httpMcpServers: context.httpServers,
  };
}

function nativeThreadId(
  driver: ProviderDriverKind,
  thread: OrchestrationV2ProviderThread,
): Effect.Effect<string, ProviderAdapter.ProviderAdapterProtocolError> {
  const id = thread.nativeThreadRef?.nativeId;
  if (id === null || id === undefined || id.trim().length === 0) {
    return Effect.fail(
      new ProviderAdapter.ProviderAdapterProtocolError({
        driver,
        detail: `Provider thread ${thread.id} is missing its ACP session id`,
      }),
    );
  }
  return Effect.succeed(id);
}

function makeProviderThread(input: {
  readonly driver: ProviderDriverKind;
  readonly providerInstanceId: ProviderInstanceId;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly forkedFrom?: OrchestrationV2ProviderThread["forkedFrom"];
  readonly itemIdentityVersion?: 2;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: input.driver,
      providerInstanceId: input.providerInstanceId,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: input.driver,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: input.driver,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    contextUsage: null,
    nativeMetadata:
      input.itemIdentityVersion === undefined
        ? null
        : { itemIdentityVersion: input.itemIdentityVersion },
    createdAt: input.now,
    updatedAt: input.now,
  };
}

/** Stop reasons where the agent ended without finishing. ACP asks clients to show refusals. */
export function acpUnfinishedStopMessage(
  stopReason: EffectAcpSchema.StopReason | null | undefined,
): string | undefined {
  switch (stopReason) {
    case "refusal":
      return "The agent refused this request. The agent's next turn won't include this message or its reply.";
    case "max_tokens":
      return "The agent stopped because its reply reached the output token limit.";
    case "max_turn_requests":
      return "The agent stopped because it reached its request limit for this turn.";
    default:
      return undefined;
  }
}

function appendToolContentText(content: unknown, text: string): unknown[] {
  const next: unknown[] = Array.isArray(content) ? [...content] : [];
  const last = unknownRecord(next.at(-1));
  const lastContent = unknownRecord(last?.content);
  if (
    last?.type === "content" &&
    lastContent?.type === "text" &&
    typeof lastContent.text === "string"
  ) {
    next[next.length - 1] = {
      ...last,
      content: { ...lastContent, text: `${lastContent.text}${text}` },
    };
  } else {
    next.push({ type: "content", content: { type: "text", text } });
  }
  return next;
}

// Claims live until the turn ends; past this, recovered screenshots keep their details only.
const MAX_RECOVERED_IMAGE_CHARS_PER_TURN = 32 * 1024 * 1024;

function withinRecoveredImageBudget(
  context: Pick<ActiveAcpTurn, "recoveredImageChars">,
  output: unknown,
): unknown {
  const chars = toolOutputImages(output).reduce(
    (total, image) => total + (image.data?.length ?? 0),
    0,
  );
  if (chars === 0) return output;
  if (context.recoveredImageChars + chars > MAX_RECOVERED_IMAGE_CHARS_PER_TURN) {
    return omitToolOutputImageData(output);
  }
  context.recoveredImageChars += chars;
  return output;
}

function acpMcpToolCallOutput(rawOutput: unknown): unknown {
  const record = unknownRecord(rawOutput);
  if (record === undefined) return rawOutput;
  if (!("result" in record) && !("error" in record)) return rawOutput;
  const result = unknownRecord(record.result);
  const resultOutput = result === undefined ? undefined : mcpToolResultOutput(result);
  const errorMessage = unknownRecord(record.error)?.message;
  if (typeof errorMessage !== "string") {
    return resultOutput ?? rawOutput;
  }
  return resultOutput === undefined
    ? { error: errorMessage }
    : { error: errorMessage, result: resultOutput };
}

function nonEmptyText(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback;
}

function decodeByteText(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every((entry) => typeof entry === "number" && Number.isInteger(entry))) {
    return undefined;
  }
  try {
    const text = new TextDecoder().decode(Uint8Array.from(value as number[]));
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

function textFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  const fromBytes = decodeByteText(value);
  if (fromBytes !== undefined) {
    return fromBytes;
  }
  if (Array.isArray(value)) {
    const parts = value.flatMap((entry) => {
      const text = textFromUnknown(entry);
      return text === undefined || text.length === 0 ? [] : [text];
    });
    return parts.length === 0 ? undefined : parts.join("\n");
  }
  const record = unknownRecord(value);
  if (record === undefined) {
    return undefined;
  }
  for (const key of [
    "output_for_prompt",
    "stdout",
    "stderr",
    "output",
    "combinedOutput",
    "combined_output",
    "content",
    "text",
    "message",
  ]) {
    const direct = record[key];
    if (typeof direct === "string" && direct.length > 0) {
      return direct;
    }
    const decoded = decodeByteText(direct);
    if (decoded !== undefined) {
      return decoded;
    }
    const text = textFromUnknown(direct);
    if (text !== undefined && text.length > 0) {
      return text;
    }
  }
  const result = unknownRecord(record.Result) ?? unknownRecord(record.result);
  if (result !== undefined) {
    return textFromUnknown(result);
  }
  return undefined;
}

function commandExitCode(value: unknown): number | undefined {
  const record = unknownRecord(value);
  for (const key of ["exitCode", "exit_code", "code"]) {
    const candidate = record?.[key];
    if (typeof candidate === "number" && Number.isInteger(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Mid-stream Grok Bash re-reports carry exit_code 0 while still in progress;
 * interrupted tools must not retain that stale success code.
 */
function acpProjectedCommandExitCode(
  status: "pending" | "running" | "waiting" | "completed" | "failed" | "interrupted",
  rawOutput: unknown,
): number | undefined {
  if (status !== "completed" && status !== "failed") {
    return undefined;
  }
  return commandExitCode(rawOutput);
}

function structuredFileChanges(toolCall: AcpToolCallState) {
  const content = toolCall.data.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    if (diff?.type !== "diff" || !Array.isArray(diff.changes)) return [];
    return diff.changes.flatMap((candidate) => {
      const change = unknownRecord(candidate);
      const operation = typeof change?.operation === "string" ? change.operation.trim() : "";
      const path = typeof change?.path === "string" ? change.path.trim() : "";
      if (operation.length === 0 || path.length === 0) return [];
      const oldPath = typeof change?.oldPath === "string" ? change.oldPath.trim() : "";
      const fileType = typeof change?.fileType === "string" ? change.fileType.trim() : "";
      const mimeType = typeof change?.mimeType === "string" ? change.mimeType.trim() : "";
      return [
        {
          operation,
          path,
          ...(oldPath.length === 0 ? {} : { oldPath }),
          ...(fileType.length === 0 ? {} : { fileType }),
          ...(mimeType.length === 0 ? {} : { mimeType }),
        },
      ];
    });
  });
}

// Bound diff search to protect the event loop; empty-sided diffs need no search.
const ACP_V1_DIFF_MAX_EDITS = 1_000;

/**
 * A `snippet` patch has no known location. Keep its recorded text, so no view numbers it
 * from line 1.
 */
function acpToolCallSnippetEdit(content: unknown) {
  if (!Array.isArray(content)) return undefined;
  const diffs = content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
  const diff = diffs.length === 1 ? diffs[0] : undefined;
  if (diff === undefined || unknownRecord(diff.patch)?.format !== "snippet") return undefined;
  return typeof diff.oldText === "string" && typeof diff.newText === "string"
    ? { oldStr: diff.oldText, newStr: diff.newText }
    : undefined;
}

/**
 * No preview when a flavor marked a diff `omitted` (too large) or `snippet` (line unknown);
 * the checkpoint diff shows it.
 */
function acpToolCallDiffUnpreviewable(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((entry) => {
      const format = unknownRecord(unknownRecord(entry)?.patch)?.format;
      return format === "omitted" || format === "snippet";
    })
  );
}

export function acpToolCallDiffPatch(content: unknown): string | undefined {
  if (!Array.isArray(content) || acpToolCallDiffUnpreviewable(content)) {
    return undefined;
  }
  const diffs = content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
  const patches = diffs.flatMap((diff): ReadonlyArray<{ text: string; path?: string }> => {
    const patch = unknownRecord(diff.patch);
    if (typeof patch?.text === "string") {
      const change =
        Array.isArray(diff.changes) && diff.changes.length === 1
          ? unknownRecord(diff.changes[0])
          : undefined;
      if (
        patch.format === "git_patch" &&
        patch.text.trimStart().startsWith("@@ ") &&
        typeof change?.path === "string"
      ) {
        const oldPath = typeof change.oldPath === "string" ? change.oldPath : change.path;
        const before = change.operation === "add" ? "/dev/null" : JSON.stringify(`a/${oldPath}`);
        const after =
          change.operation === "delete" ? "/dev/null" : JSON.stringify(`b/${change.path}`);
        return [
          {
            text: `diff --git ${JSON.stringify(`a/${oldPath}`)} ${JSON.stringify(`b/${change.path}`)}\n--- ${before}\n+++ ${after}\n${patch.text.trimStart()}`,
          },
        ];
      }
      return [{ text: patch.text }];
    }
    if (typeof diff.path !== "string" || typeof diff.newText !== "string") return [];
    const oldText = typeof diff.oldText === "string" ? diff.oldText : undefined;
    const structured = structuredPatch(
      oldText === undefined ? "/dev/null" : diff.path,
      diff.path,
      oldText ?? "",
      diff.newText,
      undefined,
      undefined,
      {
        context: 3,
        maxEditLength: oldText && diff.newText ? ACP_V1_DIFF_MAX_EDITS : Number.POSITIVE_INFINITY,
      },
    );
    return structured === undefined || structured.hunks.length === 0
      ? []
      : [{ text: formatPatch(structured, FILE_HEADERS_ONLY), path: diff.path }];
  });
  // Diff parsers split at Git headers once one exists, so every section then needs its own.
  const hasGitHeader = patches.some(({ text }) => /^diff --git /m.test(text));
  return patches.length === 0
    ? undefined
    : patches
        .map(({ text, path }) =>
          hasGitHeader && path !== undefined
            ? `diff --git ${JSON.stringify(`a/${path}`)} ${JSON.stringify(`b/${path}`)}\n${text}`
            : text,
        )
        .join("\n");
}

function resolvedPathInfo(
  toolCall: AcpToolCallState,
): { readonly path: string; readonly fromQuery: boolean } | undefined {
  const locations = toolCall.data.locations;
  if (Array.isArray(locations)) {
    for (const location of locations) {
      const path = unknownRecord(location)?.path;
      if (typeof path === "string" && path.trim().length > 0) {
        return { path, fromQuery: false };
      }
    }
  }
  const rawInput = unknownRecord(toolCall.data.rawInput);
  for (const key of ["path", "filePath", "file_path", "url"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate, fromQuery: false };
    }
  }
  for (const key of ["query", "pattern"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return { path: candidate.trim(), fromQuery: true };
    }
  }
  return undefined;
}

function pathFromToolCall(toolCall: AcpToolCallState): string | undefined {
  return resolvedPathInfo(toolCall)?.path.trim();
}

function acpBackendWebSearch(
  rawInput: Record<string, unknown> | undefined,
  rawOutput: unknown,
  title?: string | null,
):
  | { readonly query: string | undefined; readonly results: OrchestrationV2WebSearchResult[] }
  | undefined {
  const variant = typeof rawInput?.variant === "string" ? rawInput.variant.toLowerCase() : "";
  const rawOutputRecord = unknownRecord(rawOutput);
  const action = unknownRecord(rawOutputRecord?.action);
  const isWebSearchTitle =
    /^\s*(?:web search|search the web|(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$)/iu.test(
      title ?? "",
    );
  const isWebSearchVariant = [
    "xsearch",
    "websearch",
    "web_search",
    "search_web",
    "web-search",
  ].includes(variant);
  if (!isWebSearchVariant && action?.type !== "search" && !isWebSearchTitle) {
    return undefined;
  }
  let args: Record<string, unknown> | undefined;
  if (typeof rawOutputRecord?.input === "string") {
    try {
      args = unknownRecord(JSON.parse(rawOutputRecord.input));
    } catch {
      args = undefined;
    }
  }
  const argsText = Object.entries(args ?? {})
    .filter(([, value]) => typeof value === "string" || typeof value === "number")
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
  const query = [
    action?.query,
    args?.query,
    rawInput?.query,
    rawInput?.search_query,
    rawInput?.q,
    argsText,
  ]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)
    ?.trim();
  const urls = new Set<string>();
  for (const source of Array.isArray(action?.sources) ? action.sources : []) {
    const url = unknownRecord(source)?.url;
    if (typeof url === "string" && url.trim().length > 0) urls.add(url.trim());
  }
  if (urls.size === 0) {
    for (const match of textFromUnknown(rawOutput)?.matchAll(/https?:\/\/[^\s<>"]+/gu) ?? []) {
      urls.add(trimCitationUrl(match[0]));
    }
  }
  return { query, results: [...urls].map((url) => ({ url })) };
}

// Prose citations end in punctuation or a closing bracket that is not part of the URL.
function trimCitationUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const trimmed = url.replace(/[.,;:]+$/u, "");
    const close = trimmed.at(-1);
    const open = close === ")" ? "(" : close === "]" ? "[" : undefined;
    if (open && close && trimmed.split(open).length < trimmed.split(close).length) {
      url = trimmed.slice(0, -1);
    } else if (trimmed === url) {
      return url;
    } else {
      url = trimmed;
    }
  }
}

function providerRequestKind(kind: string | "unknown"): ProviderRequestKind {
  switch (kind) {
    case "execute":
      return "command";
    case "read":
    case "search":
    case "fetch":
      return "file-read";
    case "edit":
    case "delete":
    case "move":
      return "file-change";
    default:
      return "command";
  }
}

function toolStatus(
  status: AcpToolCallState["status"],
): "pending" | "running" | "waiting" | "completed" | "failed" {
  switch (status) {
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
      return "pending";
    case "requiresAction":
      return "waiting";
    default:
      return "running";
  }
}

type ProjectedToolStatus = ReturnType<typeof toolStatus> | "interrupted";

/**
 * Some agents answer Stop's `session/cancel` by failing the tools and subagents
 * that were running (Kiro: "Tool execution was cancelled by the user."). After
 * Stop, a failure is shown as the interruption it was.
 */
function stoppedToolStatus(
  turn: Pick<ActiveAcpTurn, "interrupted">,
  tool: AcpToolCallState,
): "interrupted" | undefined {
  return turn.interrupted && tool.status === "failed" ? "interrupted" : undefined;
}

function nodeStatus(status: ProjectedToolStatus): OrchestrationV2ExecutionNode["status"] {
  return status === "pending" ? "running" : status;
}

function completedAtForStatus(status: ProjectedToolStatus, now: DateTime.Utc): DateTime.Utc | null {
  return status === "completed" || status === "failed" || status === "interrupted" ? now : null;
}

// Copilot advertises URL ids such as `https://agentclientprotocol.com/protocol/session-modes#plan`.
function isAcpPlanModeId(id: string): boolean {
  const name = id.slice(id.lastIndexOf("#") + 1);
  return name === "plan" || name === "architect";
}

function selectPermissionOptionId(
  request: EffectAcpSchema.RequestPermissionRequest,
  decision: Exclude<ProviderApprovalDecision, "cancel">,
): string | undefined {
  const optionIdOfKind = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.find((option) => option.kind === kind)?.optionId;
  if (decision === "acceptForSession") {
    // Agents may offer only allow_once, and answering "cancelled" would stop the turn the user approved.
    return optionIdOfKind("allow_always") ?? optionIdOfKind("allow_once");
  }
  return optionIdOfKind(decision === "accept" ? "allow_once" : "reject_once");
}

// Prefer allow-once; allow-always can persist beyond the session.
function selectAutoApprovedPermissionOption(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  return (
    selectPermissionOptionId(request, "accept") ??
    selectPermissionOptionId(request, "acceptForSession")
  );
}

const ACP_FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const ACP_FENCE_CLOSE_RE = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/;

/**
 * Returns true when unnamed streaming ACP text ends inside an unclosed code fence or inline code
 * span, where splitting the message before a new tool call would break the Markdown.
 */
export function acpUnnamedTextEndsInsideCode(text: string): boolean {
  let fenceChar: "`" | "~" | null = null;
  let fenceLength = 0;
  let inlineCodeTicks = 0;

  for (const line of text.split(/\r?\n/)) {
    if (fenceChar !== null) {
      const closeMatch = ACP_FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch !== null &&
        closeMatch[1]![0] === fenceChar &&
        closeMatch[1]!.length >= fenceLength
      ) {
        fenceChar = null;
        fenceLength = 0;
        inlineCodeTicks = 0;
      }
      continue;
    }

    const openMatch = ACP_FENCE_OPEN_RE.exec(line);
    if (openMatch !== null) {
      const marker = openMatch[1]!;
      const info = openMatch[2] ?? "";
      if (marker[0] === "~" || !info.includes("`")) {
        fenceChar = marker[0] as "`" | "~";
        fenceLength = marker.length;
        inlineCodeTicks = 0;
        continue;
      }
    }

    if (line.trim().length === 0) {
      inlineCodeTicks = 0;
      continue;
    }

    for (let index = 0; index < line.length;) {
      const ch = line[index]!;
      if (inlineCodeTicks === 0 && ch === "\\") {
        index += 2;
        continue;
      }
      if (ch !== "`") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < line.length && line[end] === "`") end += 1;
      const runLength = end - index;
      if (inlineCodeTicks === 0) inlineCodeTicks = runLength;
      else if (runLength === inlineCodeTicks) inlineCodeTicks = 0;
      index = end;
    }
  }

  return fenceChar !== null || inlineCodeTicks > 0;
}

interface ActiveTextSegment {
  readonly nativeItemId: string;
  readonly startedAt: DateTime.Utc;
  sourceMessageId: string | null;
  text: string;
  // The running node and first text have been emitted.
  emitted: boolean;
  // Text changed since the last emission; a delayed flush is scheduled.
  dirty: boolean;
  finalAnswer?: boolean;
}

interface ActiveTextStream {
  current: ActiveTextSegment | null;
  nextSegment: number;
  readonly closedNamedSegments: Map<string, ActiveTextSegment>;
}

interface AcpNativeBuildConfiguration {
  readonly modeId?: string;
  readonly configOptions: ReadonlyArray<{ readonly id: string; readonly value: string }>;
}

export interface AcpPromptSteerBoundary {
  /**
   * Called synchronously under the runtime lock when a user prompt-steer is queued on an active
   * turn, before the follow-up `session/prompt` is dispatched.
   */
  readonly onSteerQueued: (input: {
    readonly previousPromptSettled: boolean;
    readonly hasPendingSteers: boolean;
    readonly hasAssistantReply: boolean;
  }) => "finalize_prior_reply" | "defer" | "none";
  /** Called for each root-session update before projection. */
  readonly onSessionUpdate: (input: {
    readonly notification: EffectAcpSchema.SessionNotification;
    readonly ingestsOutput: boolean;
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
    readonly isKnownToolCall: boolean;
  }) => "mark_reply_complete" | "release_deferred" | "none";
  /** Called for a root-session `session/request_permission` before emitting its question or approval item. */
  readonly onPermissionRequest?: (input: {
    readonly request: EffectAcpSchema.RequestPermissionRequest;
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
    readonly isKnownToolCall: boolean;
  }) => "release_deferred" | "none";
  /** Called before emitting a non-permission user-input request (e.g. `elicitation/create`). */
  readonly onUserInputRequest?: (input: {
    readonly hasPendingSteers: boolean;
    readonly hasCompletedPreSteerReply: boolean;
  }) => "release_deferred" | "none";
  /** Called when the adapter learns another provider reply is pending or resuming. */
  readonly onReplyResumed?: () => void;
  readonly onReplyClosed?: () => void;
}

interface PendingPromptSteer {
  readonly messageId: MessageId;
  /** Completes once any attempt of this steer has been dispatched onto the wire. */
  readonly dispatched: Deferred.Deferred<void, never>;
  /** Dispatch signal for the current attempt; cleared when an attempt errors. */
  attemptDispatched: Deferred.Deferred<void, never> | null;
  pendingEmitted: boolean;
  released: boolean;
}

interface ActiveAcpTurn {
  readonly input: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly isContinuationTurn: boolean;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeThreadId: string;
  readonly nativeTurnId: string;
  readonly startedAt: DateTime.Utc;
  readonly completed: Deferred.Deferred<void, never>;
  readonly itemOrdinals: Map<string, number>;
  readonly outgoingPrompt?: ReadonlyArray<EffectAcpSchema.ContentBlock> | undefined;
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  readonly appContextCommittedSequence: Map<string, number>;
  appContextSequence: number;
  consumedPromptMessageId?: string;
  readonly user: ActiveTextStream;
  readonly assistant: ActiveTextStream;
  readonly reasoning: ActiveTextStream;
  /** Assistant segments closed since the last tool call: the replies that end the turn. */
  readonly closingAssistantSegments: Array<ActiveTextSegment>;
  providerRetry?:
    | {
        readonly failure: OrchestrationV2ProviderFailure;
        readonly retry: OrchestrationV2ProviderRetry;
        readonly startedAt: DateTime.Utc;
        readonly itemOrdinal: number;
        readonly confirmOnOutcome?: boolean;
      }
    | undefined;
  contextUsage: ThreadTokenUsageSnapshot | null;
  nativeMetadata: OrchestrationV2ProviderThreadNativeMetadata | null;
  readonly tools: Map<string, AcpToolCallState & { readonly backgroundCommandTaskId?: string }>;
  /** Confirmed T3 MCP tool outputs keyed by `${toolCallId}\0${tool}\0${inputHash}`. */
  readonly claimedToolResults: Map<string, unknown>;
  /** Image characters recovered into `claimedToolResults` this turn. */
  recoveredImageChars: number;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that already drained a recorded MCP result. */
  readonly drainedToolResultKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys that reached terminal failure and must never do input-only recovery. */
  readonly blockedInputRecoveryKeys: Set<string>;
  /** `${toolCallId}\0${tool}\0${inputHash}` keys already tried for input-only recovery. */
  readonly attemptedInputRecoveryKeys: Set<string>;
  /** Tools the agent failed after Stop; later updates keep them interrupted. */
  readonly stoppedToolCallIds: Set<string>;
  readonly toolUpdatesSkipped: Map<string, number>;
  readonly toolStartedAt: Map<string, DateTime.Utc>;
  readonly subagents: Map<string, ActiveAcpSubagent>;
  readonly subagentsBySessionId: Map<string, ActiveAcpSubagent>;
  readonly pendingSubagentNotifications: Map<string, Array<EffectAcpSchema.SessionNotification>>;
  readonly toolCallIdsByBackgroundTaskId: Map<string, string>;
  /** Command ACKs register null; terminal results wait here for prompt settlement. */
  readonly backgroundCommands: Map<
    string,
    { readonly status: "completed" | "failed"; readonly output?: string } | null
  >;
  readonly persistentBackgroundTaskIds: Set<string>;
  readonly unawaitedToolCallIds: Set<string>;
  /** Monitor end notices lack output; wait for hydration or the safety timeout. */
  readonly awaitingBackgroundHydration: Set<string>;
  readonly pendingInjectedReport: Set<string>;
  /** Reports can precede monitor end notices; consume their completion marker without re-arming. */
  earlyInjectedReportObserved: boolean;
  readonly plans: Map<
    string,
    {
      readonly id: OrchestrationV2PlanArtifact["id"];
      readonly startedAt: DateTime.Utc;
      /** The turn that first reported the plan; later turns update its rows. */
      readonly origin: {
        readonly runId: ActiveAcpTurn["input"]["runId"];
        readonly rootNodeId: ActiveAcpTurn["input"]["rootNodeId"];
        readonly providerThreadId: ActiveAcpTurn["input"]["providerThread"]["id"];
        readonly providerTurnId: ActiveAcpTurn["providerTurnId"];
        readonly nativeItemId: string;
        readonly ordinal: number;
      };
      latest: OrchestrationV2PlanArtifact | null;
    }
  >;
  interrupted: boolean;
  finalized: boolean;
  finalizedStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  promptSettled: boolean;
  promptSettledStatus: "completed" | "interrupted" | "failed" | "cancelled" | null;
  workAccepted: boolean;
  /** Settles with the turn's latest prompt; a prompt-steer replaces a settled one. */
  promptWireSettled: Deferred.Deferred<void, never>;
  /** Opens on the first dispatch of the current unsettled prompt or its replacement. */
  promptDispatched: Deferred.Deferred<void, never>;
  /** Frees the runtime for the next prompt while the agent still holds this one's response. */
  foregroundIdle: Deferred.Deferred<void>;
  /** Counts the turn's prompts; only the latest one settles the turn. */
  promptSequence: number;
  /** The turn already resent a prompt after a resumable outcome failure. */
  outcomeResumed: boolean;
  /** Prompt sequence whose automatic outcome retry is waiting for steer admission. */
  outcomeRetryPendingSequence: number | null;
  /** Forked automatic outcome retry fiber, interrupted if the turn finalizes first. */
  outcomeRetryFiber: Fiber.Fiber<void> | undefined;
  /** Clock millis just before `session/prompt` was handed to the runtime. */
  promptSentAt: number | null;
  /** Completed when an update after dispatch matches `cancelAfterPromptStarts.isStart`. */
  readonly promptStarted: Deferred.Deferred<void, never>;
  promptUsage: EffectAcpSchema.Usage | undefined;
  backgroundFinalizeGeneration: number;
  /** `replyEndsWithUsageUpdate`: output arrived and its closing `usage_update` has not. */
  replyOpen: boolean;
  /** The agent's own id for this turn's prompt, from `forkFromTurn.nativeTurnId`. */
  nativePromptId: string | undefined;
  /** Clock millis of the prompt's last progress, for `promptInactivityTimeout`. */
  lastProgressAt: number;
  inactivityWatchdog: Fiber.Fiber<void> | undefined;
  inactivityOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** The outcome check of the turn's first prompt, which later prompt-steers build on. */
  turnOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** Per-turn steer boundary classifier supplied by `flavor.promptSteerBoundary`. */
  readonly steerBoundary: AcpPromptSteerBoundary | undefined;
  /** Prompt-steers deferred until the agent finishes its prior reply and starts answering them. */
  readonly pendingPromptSteers: Array<PendingPromptSteer>;
  /** Assistant reply anchored by `steerBoundary` while deferred steers are pending. */
  completedPreSteerReply: ActiveTextSegment | null;
  /** The outcome check of the turn's latest prompt or continuation, checked before deferred completion. */
  latestOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** Wake failure captured before a continuation attached; fallback if the live check finds none. */
  capturedWakeFailure: AcpPromptOutcomeFailure | undefined;
  /** True when `capturedWakeFailure` raced soft-interrupt precheck and clears on newer log steps. */
  capturedWakeFailureTentative: boolean;
  /** Replacement-prompt watcher whose `ownUserInputIndex` can supersede an unowned `capturedWakeFailure`. */
  capturedWakeFailureOwnershipCheck: AcpPromptOutcomeCheck | undefined;
  /** Unsettled or open failed reply whose trailing error chunks end at wire settlement or usage_update. */
  failedPreSteerPrompt: {
    readonly sequence: number;
    readonly wireSettled: Deferred.Deferred<void, never> | null;
    readonly tentative?: boolean;
  } | null;
  /** True when a tentative failed-reply guard closed text streams; cleared if a later reply opens. */
  tentativeFailedReplyClosed: boolean;
  /** Wire-settlement deferred for the latest prompt started on this turn (even if superseded). */
  currentPromptWireSettled: Deferred.Deferred<void, never> | null;
  /** Latest hidden failure observed for `latestOutcomeCheck` before deferred settlement commits. */
  lastCheckedOutcomeFailure:
    | {
        readonly check: AcpPromptOutcomeCheck;
        readonly promptSequence: number;
        readonly failure: AcpPromptOutcomeFailure;
      }
    | undefined;
  /** In-flight deferred outcome checks (`usage_update` and `finalizeSettledTurn`) for `latestOutcomeCheck`. */
  readonly pendingUsageOutcomeChecks: Set<{
    readonly check: AcpPromptOutcomeCheck;
    readonly source: "usage" | "finalize";
    readonly promptSequence?: number;
    readonly outcome: Deferred.Deferred<
      AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
      never
    >;
    preserveForContinuation?: boolean;
    attachedTo?: ActiveAcpTurn["pendingUsageOutcomeChecks"] | null;
    attachedTurn?: ActiveAcpTurn | null;
    attachedPromptSequence?: number | null;
    observedOwnUserInputIndex?: number | undefined;
    retired?: boolean;
  }>;
  /** True when a closed reply's `usage_update` arrived before a continuation marked `promptSettled`. */
  usageUpdateBeforeSettle: boolean;
  /** Number of user-initiated steers preparing to commit against this turn. */
  pendingUserSteers: number;
  /** Resolved when `pendingUserSteers` drops back to zero so a waiting automatic retry can resume. */
  pendingUserSteersDrained: Deferred.Deferred<void, never> | null;
  /** Monotonic count of root `usage_update` notifications observed on this turn. */
  usageUpdateCount: number;
  /** False for non-continuation turns until prompt dispatch setup finishes, keeping queued wakes out. */
  promptAcceptingOutput: boolean;
  /** True on `replyEndsWithUsageUpdate` while a pre-attach wake reply is still streaming to `usage_update`. */
  preAttachWakeReplyOpen: boolean;
  /** Assistant reply messageId of an open pre-attach wake (`undefined` = none seen, `null` = unnamed). */
  preAttachWakeAssistantMessageId: string | null | undefined;
  /** Thought reply messageId of an open pre-attach wake (`undefined` = none seen, `null` = unnamed). */
  preAttachWakeThoughtMessageId: string | null | undefined;
  /** Previous post-settle watcher preserved so a closing pre-attach wake `usage_update` can still check it. */
  preAttachWakeOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** `bufferedWakeState.generation` observed at turn attach to fence stale late-wake writes. */
  preAttachWakeGeneration: number;
  /** True when this non-continuation turn observed or inherited a pre-attach wake. */
  hadPreAttachWake: boolean;
  /** Highest SQLite step index of a confirmed pre-attach wake failure observed after baseline capture. */
  lateWakeErrorBoundary: number | undefined;
  /** Highest SQLite step index of any pre-attach wake step observed after baseline capture. */
  lateWakeTurnEvidenceBoundary: number | undefined;
  /** Ambiguous root notifications held until SQLite USER_INPUT or turn settlement decides ownership. */
  readonly pendingAmbiguousPreAttachWake: Array<EffectAcpSchema.SessionNotification>;
  ambiguousPreAttachWakeRecheckFiber: Fiber.Fiber<void, never> | undefined;
  /** True on a continuation turn until buffered wake output + inferred closure finish replaying. */
  awaitingWakeReplay: boolean;
  /** Resolved once continuation replay completes (or immediately on non-continuation / finalized turns). */
  readonly wakeReplayCompleted: Deferred.Deferred<void, never>;
  /** Live root notifications and resumed-request markers queued while continuation replay runs. */
  readonly queuedContinuationEvents: Array<
    | { readonly _tag: "notification"; readonly notification: EffectAcpSchema.SessionNotification }
    | { readonly _tag: "requestResumed" }
    | { readonly _tag: "inferredClose" }
  >;
  /** True once a user prompt steer has been committed on this turn (including a continuation). */
  hasSteeredPrompt: boolean;
  /** True once any replacement prompt (user steer or automatic retry) has been committed on this turn. */
  hasReplacementPrompt: boolean;
  /** Usable baseline from which `sentPromptCount` counts prompts on this turn. */
  promptCountBaseline: AcpPromptOutcomeCheck | undefined;
  /** True when `sentPromptCount` counts from session start (`idx > -1`) after a locked fresh start. */
  countFromSessionStart: boolean;
  /** Prompts dispatched since `promptCountBaseline` (or session start) so replacement watchers track uncommitted inputs. */
  sentPromptCount: number;
  /** Trimmed prompt texts dispatched before any usable baseline or fresh-session anchor existed. */
  readonly unanchoredPromptTexts: Array<string>;
  /** Pending wake tools adopted onto this continuation that remain owned until genuine terminal evidence. */
  readonly adoptedPendingWakeToolIds: Set<string>;
}

const PROMPT_OUTCOME_CHECK_TIMEOUT = Duration.seconds(5);
const WATCH_BASELINE_BUDGET_RESERVE_MS = 1_500;
const SOFT_INTERRUPT_OUTCOME_BUDGET_MS = 3_000;

type AcpRuntimeTeardownState =
  | { readonly _tag: "Idle" }
  | {
      readonly _tag: "InProgress";
      readonly completed: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
    }
  | { readonly _tag: "Failed"; readonly error: ProviderAdapter.ProviderAdapterProtocolError };

function acpRootSessionUpdateTextReplyKind(
  notification: EffectAcpSchema.SessionNotification,
): "assistant" | "thought" | undefined {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return (acpContentBlockDisplayText(update.content)?.length ?? 0) > 0
        ? "assistant"
        : undefined;
    case "agent_thought_chunk":
      return (acpContentBlockDisplayText(update.content)?.length ?? 0) > 0 ? "thought" : undefined;
    case "agent_message":
      return (update.content ?? []).some(
        (content) => (acpContentBlockDisplayText(content)?.length ?? 0) > 0,
      )
        ? "assistant"
        : undefined;
    case "agent_thought":
      return (update.content ?? []).some(
        (content) => (acpContentBlockDisplayText(content)?.length ?? 0) > 0,
      )
        ? "thought"
        : undefined;
    default:
      return undefined;
  }
}

function acpSessionUpdateMessageId(
  notification: EffectAcpSchema.SessionNotification,
): string | null {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
    case "agent_message":
    case "agent_thought":
      return typeof update.messageId === "string" && update.messageId.length > 0
        ? update.messageId
        : null;
    default:
      return null;
  }
}

function unclosedWakeTextReplyState(
  notifications: ReadonlyArray<EffectAcpSchema.SessionNotification>,
  sessionId: string,
): {
  readonly open: boolean;
  readonly assistantMessageId: string | null | undefined;
  readonly thoughtMessageId: string | null | undefined;
} {
  let open = false;
  let assistantMessageId: string | null | undefined = undefined;
  let thoughtMessageId: string | null | undefined = undefined;
  for (const notification of notifications) {
    if (notification.sessionId !== sessionId) continue;
    if (notification.update.sessionUpdate === "usage_update") {
      open = false;
      assistantMessageId = undefined;
      thoughtMessageId = undefined;
      continue;
    }
    const kind = acpRootSessionUpdateTextReplyKind(notification);
    if (kind === undefined) continue;
    open = true;
    const messageId = acpSessionUpdateMessageId(notification);
    if (kind === "assistant") {
      assistantMessageId =
        messageId ?? (assistantMessageId === undefined ? null : assistantMessageId);
    } else {
      thoughtMessageId = messageId ?? (thoughtMessageId === undefined ? null : thoughtMessageId);
    }
  }
  return { open, assistantMessageId, thoughtMessageId };
}

function acpRootSessionUpdateIngestsOutput(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const update = notification.update;
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk":
      return (acpContentBlockDisplayText(update.content)?.length ?? 0) > 0;
    case "agent_message":
    case "agent_thought":
      return (update.content ?? []).some(
        (content) => (acpContentBlockDisplayText(content)?.length ?? 0) > 0,
      );
    case "tool_call":
    case "tool_call_update":
    case "plan":
    case "plan_update":
    case "plan_removed":
    case "compaction_update":
    case "compaction_summary_chunk":
      return parseSessionUpdateEvent(notification).events.some(
        (event) => event._tag === "ToolCallUpdated" || event._tag === "PlanUpdated",
      );
    default:
      return false;
  }
}

/** Monitor wakes arrive as their own chunk led by a tagged `<monitor-event task_id=…>`; bare mentions are content. */
const acpIsMonitorChatter = (text: string) =>
  /^\s*(?:<monitor-event\s|Monitor\s+["']?[0-9a-f-]{8,}["']?\s+ended)/i.test(text);

export function acpPostSettleWakeEvidence(
  notification: EffectAcpSchema.SessionNotification,
  flavor: Pick<AcpAdapterV2Flavor, "extractBackgroundToolMutation"> = {},
): boolean {
  if (!acpRootSessionUpdateIngestsOutput(notification)) return false;
  const update = notification.update;
  if (
    (update.sessionUpdate === "user_message_chunk" ||
      update.sessionUpdate === "agent_message_chunk") &&
    update.content.type === "text"
  ) {
    const text = update.content.text;
    if ((flavor.extractBackgroundToolMutation?.(text) ?? []).length > 0) return false;
    if (update.sessionUpdate === "agent_message_chunk" && text.trim().length === 0) return false;
    if (acpIsMonitorChatter(text)) return false;
  }
  return true;
}

/** Still-running tool updates can outlast the quiet window; they must not offer completion wakes. */
function acpPostSettleContinuationOfferEvidence(
  notification: EffectAcpSchema.SessionNotification,
  flavor: Pick<AcpAdapterV2Flavor, "extractBackgroundToolMutation" | "normalizeToolCall"> = {},
): boolean {
  if (!acpPostSettleWakeEvidence(notification, flavor)) {
    return false;
  }
  const update = notification.update;
  if (update.sessionUpdate === "agent_message_chunk") {
    return (acpContentBlockDisplayText(update.content)?.trim().length ?? 0) > 0;
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    return parseSessionUpdateEvent(notification).events.some((event) => {
      if (event._tag !== "ToolCallUpdated") return false;
      // Grok monitor start ACKs say completed while the task is still running.
      const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
      return toolCall.status === "completed" || toolCall.status === "failed";
    });
  }
  return false;
}

function acpPostSettleWakeShouldBuffer(
  notification: EffectAcpSchema.SessionNotification,
  backgroundWorkRunning: boolean,
): boolean {
  if (!backgroundWorkRunning) return true;
  const update = notification.update;
  return (
    update.sessionUpdate !== "agent_message_chunk" && update.sessionUpdate !== "agent_thought_chunk"
  );
}

/**
 * An app-owned wake (a delegated child finishing) is injected by the
 * orchestrator, not typed by the user. It reports on a sibling child and says
 * nothing about this session's own pending wake frames, so it must not discard
 * them the way a real user turn does.
 */
function acpIsAppOwnedWakeTurn(message: {
  readonly createdBy: string;
  readonly creationSource: string;
}): boolean {
  return message.createdBy === "agent" && message.creationSource === "server";
}

function acpIsProviderContinuationMessage(message: {
  readonly createdBy: string;
  readonly creationSource: string;
}): boolean {
  return message.createdBy === "agent" && message.creationSource === "provider";
}

function acpCarryoverTerminalShouldClearContinuation(input: {
  readonly continuationOffered: boolean;
  readonly wakeBufferLength: number;
  readonly hasPreservedFailureOrCheck?: boolean;
}): boolean {
  return (
    !input.continuationOffered &&
    input.wakeBufferLength === 0 &&
    input.hasPreservedFailureOrCheck !== true
  );
}

function acpTurnStartShouldPreserveContinuation(input: {
  readonly continuationRequested: boolean;
  readonly isContinuationTurn: boolean;
  readonly wakeBufferLength: number;
  readonly hasPreservedFailureOrCheck?: boolean;
}): boolean {
  return (
    !input.isContinuationTurn &&
    input.continuationRequested &&
    (input.wakeBufferLength > 0 || input.hasPreservedFailureOrCheck === true)
  );
}

function acpPostSettleMonitorPromptShouldSuppress(
  mutation:
    | {
        readonly taskId: string;
        readonly status: "running" | "completed" | "failed";
      }
    | undefined,
): boolean {
  return mutation?.status === "running";
}

function acpCompletedTurnShouldTerminalizeTool(
  tool: AcpToolCallState & { readonly backgroundCommandTaskId?: string },
  flavor: Pick<AcpAdapterV2Flavor, "extractBackgroundTaskId" | "extractSubagentUpdate">,
): boolean {
  const status = toolStatus(tool.status);
  if (status !== "pending" && status !== "running") return false;
  // Progress output replaces the start ACK, so the registered task id outlives it.
  if (tool.backgroundCommandTaskId !== undefined) return false;
  if (flavor.extractBackgroundTaskId?.(tool) !== undefined) return false;
  return flavor.extractSubagentUpdate?.(tool) === undefined;
}

interface ActiveAcpSubagent {
  task: OrchestrationV2Subagent;
  readonly rootSessionId: string;
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  turnItemOrdinal: number;
  providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly parentProviderThreadId: ProviderThreadId;
  childSessionId: string | null;
  assistantText: string;
  readonly assistantMessages: Map<string, string>;
  // Messages whose latest text waits for a delayed flush.
  readonly pendingAssistantMessages: Set<string>;
  readonly childItemOrdinals: Map<string, number>;
  nextChildOrdinal: number;
  terminalStatusProjected: boolean;
  readonly toolState: Pick<ActiveAcpTurn, "tools" | "toolUpdatesSkipped" | "toolStartedAt">;
  // ACP has no interrupted tool status; keep forced interruption across late updates.
  readonly interruptedToolIds: Set<string>;
  readonly toolSessionIds: Map<string, string>;
  readonly transcriptEntryFingerprints: Map<string, string>;
  readonly transcriptStartedAt: Map<string, DateTime.Utc>;
  readonly transcriptOpenEntries: Map<string, AcpSubagentTranscriptEntry>;
  readonly lastTranscriptEntryKinds: Map<string, AcpSubagentTranscriptEntry["kind"]>;
  readonly transcriptExecutionEntryIds: Set<string>;
  readonly transcriptDrainPermit: Semaphore.Semaphore;
  transcriptFollowerStop: Deferred.Deferred<void> | undefined;
  transcriptFollowerStarted: boolean;
  transcriptTrailingDrainStop: Deferred.Deferred<void> | undefined;
  transcriptTrailingDrainStarted: boolean;
  lifecycleEpoch: number;
}

interface AcpNativeChildSession {
  parentSessionId: string | null;
  status: "running" | "completed" | "failed" | "cancelled";
  result: string | null;
  delegationId: string | null;
  prompt: string;
  subagent: ActiveAcpSubagent | undefined;
  owner: ActiveAcpTurn | undefined;
  readonly pending: Array<EffectAcpSchema.SessionNotification>;
}

function acpSubagentTranscriptEntryFingerprint(entry: AcpSubagentTranscriptEntry): string {
  switch (entry.kind) {
    case "reasoning":
      return JSON.stringify([entry.kind, entry.status, entry.title ?? null, entry.text]);
    case "assistant_message":
    case "user_message":
      return JSON.stringify([entry.kind, entry.text]);
    case "error":
      return JSON.stringify([entry.kind, entry.message]);
    case "tool":
      return JSON.stringify([
        entry.kind,
        entry.projectedStatus ?? null,
        entry.toolCall.status ?? null,
        entry.toolCall.kind ?? null,
        entry.toolCall.title ?? null,
        entry.toolCall.command ?? null,
        entry.toolCall.data,
      ]);
  }
}

const ACP_SUBAGENT_TRANSCRIPT_POLL_MS = [1_000, 2_000, 5_000] as const;
// A subagent can report idle to its parent before its transcript records the closing reply.
const ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS = [
  500, 1_000, 1_500, 2_000, 2_000, 3_000, 4_000, 5_000, 5_000, 6_000,
] as const;

function buildAcpStandardToolTurnItem(input: {
  readonly base: {
    readonly id: OrchestrationV2TurnItem["id"];
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2TurnItem["runId"];
    readonly nodeId: OrchestrationV2TurnItem["nodeId"];
    readonly providerThreadId: ProviderThreadId | null;
    readonly providerTurnId: OrchestrationV2TurnItem["providerTurnId"];
    readonly nativeItemRef: OrchestrationV2TurnItem["nativeItemRef"];
    readonly parentItemId: null;
    readonly ordinal: number;
    readonly status: ProjectedToolStatus;
    readonly title: string | null;
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc | null;
    readonly updatedAt: DateTime.Utc;
  };
  readonly toolCall: AcpToolCallState;
  readonly status: ProjectedToolStatus;
  readonly title: string | null;
  readonly rawInput: unknown;
  readonly rawInputRecord: Record<string, unknown> | undefined;
  readonly rawOutput: unknown;
  readonly changes: ReturnType<typeof structuredFileChanges>;
  readonly path: string | undefined;
  readonly diffText: string | undefined;
  readonly monitorCommand: string | undefined;
  readonly projectAsCommandExecution: boolean;
  readonly inputVariant: string;
}): OrchestrationV2TurnItem {
  const {
    base,
    toolCall,
    status,
    title,
    rawInput,
    rawInputRecord,
    rawOutput,
    changes,
    path,
    diffText,
    monitorCommand,
    projectAsCommandExecution,
    inputVariant,
  } = input;
  if (changes.length > 0) {
    return {
      ...base,
      type: "file_change",
      fileName: changes[0]!.path,
      changes,
      ...(diffText === undefined ? {} : { diffStr: diffText }),
    };
  }
  switch (toolCall.kind) {
    case "read": {
      const readPath = resolvedPathInfo(toolCall)?.path;
      const viewedImagePath = viewedImagePreviewPath(path);
      return {
        ...base,
        title: path ? formatReadToolLabel(path) : (title ?? "Read file"),
        type: "dynamic_tool",
        toolName: "Read",
        ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
        input:
          readPath === undefined ||
          ["path", "filePath", "file_path"].some((key) => rawInputRecord?.[key] === readPath)
            ? (rawInputRecord ?? {})
            : { ...rawInputRecord, path: readPath },
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
    }
    case "search": {
      const backendSearch = acpBackendWebSearch(
        rawInputRecord,
        rawOutput,
        typeof toolCall.data.title === "string" ? toolCall.data.title : title,
      );
      if (backendSearch !== undefined) {
        const label = nonEmptyText(toolCall.data.title, title ?? "Web search")
          .replace(/:\s*$/u, "")
          // Antigravity titles the call "Running search_web".
          .replace(/^\s*(?:run(?:ning)?\s+)?(?:web_search|search_web)\s*$/iu, "Web search");
        return {
          ...base,
          title: backendSearch.query === undefined ? label : `${label}: ${backendSearch.query}`,
          type: "web_search",
          ...(backendSearch.query === undefined ? {} : { patterns: [backendSearch.query] }),
          ...(backendSearch.results.length === 0 ? {} : { results: backendSearch.results }),
        };
      }
      const pathIsQuery = resolvedPathInfo(toolCall)?.fromQuery === true;
      const searchOutput = textFromUnknown(rawOutput);
      const grepResults =
        path === undefined || searchOutput === undefined
          ? undefined
          : parseGrepOutput(searchOutput, path);
      const pattern = searchToolLabelParts({ input: rawInputRecord }).query ?? path;
      return {
        ...base,
        title:
          formatSearchToolLabel({
            rawInput: rawInputRecord,
            input: rawInputRecord,
            ...(path === undefined ? {} : { pattern: path }),
          }) ?? title,
        type: "file_search",
        ...(pattern === undefined ? {} : { pattern }),
        ...(path === undefined || (pathIsQuery && searchOutput === undefined)
          ? {}
          : {
              results: grepResults
                ? [...grepResults]
                : [
                    {
                      fileName: path,
                      ...(searchOutput === undefined ? {} : { preview: searchOutput }),
                    },
                  ],
            }),
      };
    }
    case "execute": {
      const exitCode = acpProjectedCommandExitCode(status, rawOutput);
      return {
        ...base,
        type: "command_execution",
        input: toolCall.command ?? monitorCommand ?? "",
        ...(textFromUnknown(rawOutput) === undefined ? {} : { output: textFromUnknown(rawOutput) }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "edit":
    case "delete":
    case "move": {
      const snippet = acpToolCallSnippetEdit(toolCall.data.content);
      const unpreviewable = acpToolCallDiffUnpreviewable(toolCall.data.content);
      return {
        ...base,
        type: "file_change",
        fileName: path ?? toolCall.title ?? "File change",
        ...(snippet ?? (unpreviewable || diffText === undefined ? {} : { diffStr: diffText })),
      };
    }
    case "fetch": {
      // Grok rawOutput.Content is unreadable by textFromUnknown; bounded content blocks duplicate it.
      const snippet = textFromUnknown(toolCall.data.content) ?? textFromUnknown(rawOutput);
      return {
        ...base,
        type: "web_search",
        ...(path === undefined ? {} : { patterns: [path] }),
        ...(path === undefined
          ? {}
          : {
              results: [
                {
                  url: path,
                  ...(snippet === undefined ? {} : { snippet }),
                },
              ],
            }),
      };
    }
    default:
      if (projectAsCommandExecution) {
        const exitCode = acpProjectedCommandExitCode(status, rawOutput);
        return {
          ...base,
          type: "command_execution",
          input: toolCall.command ?? monitorCommand ?? "",
          ...(textFromUnknown(rawOutput) === undefined
            ? {}
            : { output: textFromUnknown(rawOutput) }),
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(inputVariant === "monitor" ? { monitor: true } : {}),
        };
      }
      return {
        ...base,
        type: "dynamic_tool",
        toolName: toolCall.title ?? toolCall.kind ?? null,
        input: rawInput ?? {},
        ...(rawOutput === undefined ? {} : { output: rawOutput }),
      };
  }
}

// Every child's transcript ends in a reply, so no closing reply is still to come.
function subagentTranscriptRepliesSettled(subagent: ActiveAcpSubagent): boolean {
  const kinds = [...subagent.lastTranscriptEntryKinds.values()];
  return kinds.length > 0 && kinds.every((kind) => kind === "assistant_message");
}

function acpSubagentStatusIsTerminal(status: OrchestrationV2Subagent["status"]): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "interrupted" ||
    status === "cancelled" ||
    status === "idle"
  );
}

function acpSubagentStatusBlocksTurnSettlement(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "running" || status === "pending";
}

function acpSubagentHasPendingBackgroundWork(subagent: ActiveAcpSubagent): boolean {
  return (
    acpSubagentStatusBlocksTurnSettlement(subagent.task.status) || !subagent.terminalStatusProjected
  );
}

type AcpCarryoverSubagents = {
  readonly sessionId: string;
  /** The root's subscriber keeps ingesting, so late child output and terminals can still project. */
  readonly projectsLateUpdates: boolean;
  readonly subagents: ReadonlyArray<ActiveAcpSubagent>;
};

type PendingRuntimeRequest = {
  readonly generation: number;
  readonly nativeResponseAcknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
  readonly transportRequestId: string;
  readonly requestId: RuntimeRequestId;
  readonly runtimeRequest: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly turnItem: OrchestrationV2TurnItem;
} & (
  | {
      readonly type: "approval";
      readonly decision: Deferred.Deferred<ProviderApprovalDecision>;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers | null>;
    }
);

/** Writers update `order` and `messages` in place; readers copy them out. */
interface SnapshotMessageState {
  readonly order: Array<string>;
  readonly messages: Map<string, OrchestrationV2ConversationMessage>;
  /** Messages loaded from thought chunks; `messages` stores them as assistant text. */
  readonly reasoningIds: ReadonlySet<OrchestrationV2ConversationMessage["id"]>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  loadingRole: null,
  loadingMessageId: null,
  loadingIndex: 0,
});

/** How long a Stop waits for the agent to confirm before the user is offered Force stop. */
const ACP_STOP_CONFIRM_TIMEOUT_MS = 10_000;
const TOOL_UPDATE_PERSIST_EVERY = 10;

// Agents can resend whole calls while streaming arguments.
function shouldPersistToolUpdate(
  context: Pick<ActiveAcpTurn, "toolUpdatesSkipped">,
  key: string,
  previous: AcpToolCallState | undefined,
  next: AcpToolCallState,
  reportedStatus: AcpToolCallState["status"],
): boolean {
  const skipped = context.toolUpdatesSkipped.get(key) ?? 0;
  const persist =
    reportedStatus === "completed" ||
    reportedStatus === "failed" ||
    previous === undefined ||
    previous.status !== next.status ||
    previous.title !== next.title ||
    toolCallVisibleOutputChanged(previous, next) ||
    skipped + 1 >= TOOL_UPDATE_PERSIST_EVERY;
  context.toolUpdatesSkipped.set(key, persist ? 0 : skipped + 1);
  return persist;
}

export const makeAcpAdapterV2 = Effect.fn("makeAcpAdapterV2")(function* (
  options: AcpAdapterV2Options,
) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const agentScope = yield* AgentScope;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const host = yield* ProviderHost.ProviderHost;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  yield* mcpSessions.recoversToolResultImages(options.instanceId);
  const { flavor, selfInvocation: self } = options;
  const callLauncher = yield* writeAcpMcpCallLauncher(host.paths.stateDir);
  const resolveExecutable = yield* SpawnExecutableResolution;
  const hostPlatform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  // Absolute paths for the user's stdio servers; one not found is sent as typed.
  // Each server's own env (a PATH of its own, say) applies to finding its command.
  const resolveCommands = (session: McpProviderSession.McpProviderSessionConfig | undefined) =>
    Effect.forEach(
      (session?.tools?.servers ?? []).flatMap((server) =>
        server.transport.type === "stdio" ? [{ name: server.name, ...server.transport }] : [],
      ),
      ({ name, command, env }) =>
        Effect.promise(async () => {
          try {
            const environment = { ...hostEnvironment, ...mcpServerVariableRecord(env) };
            return [
              name,
              (await resolveExecutable(command, hostPlatform, environment)) ?? command,
            ] as const;
          } catch {
            return [name, command] as const;
          }
        }),
    ).pipe(Effect.map((pairs) => new Map(pairs)));
  const readMcpContext = (threadId: ThreadId | null) =>
    threadId === null
      ? Effect.succeed(
          acpMcpContext(undefined, self, flavor.mcpOverHttp, flavor.deferMcpTools, callLauncher),
        )
      : Effect.gen(function* () {
          const session = yield* mcpSessions.read(threadId);
          const commands = yield* resolveCommands(session);
          return acpMcpContext(
            session,
            self,
            flavor.mcpOverHttp,
            flavor.deferMcpTools,
            callLauncher,
            (server, command) => commands.get(server) ?? command,
          );
        });
  const driver = flavor.driver;
  const continuationRequests = options.continuationRequests;

  const readCapabilities = Effect.gen(function* () {
    if (flavor.supportsNativeGoals === undefined) return flavor.capabilities;
    return {
      ...flavor.capabilities,
      turns: {
        ...flavor.capabilities.turns,
        supportsNativeGoals: yield* flavor.supportsNativeGoals,
      },
    };
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapterV2.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) {
        const sessionScope = yield* Effect.scope;
        let itemIdentityVersion: 2 | undefined =
          input.initialProviderItemIdentityVersion ??
          (input.initialNativeThreadId === undefined ? 2 : undefined);
        const providerNativeId = (nativeId: string) =>
          acpProviderItemNativeId({
            instanceId: options.instanceId,
            itemIdentityVersion,
            nativeId,
          });
        const providerNodeId = (nativeItemId: string) =>
          idAllocator.derive.nodeFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerMessageId = (nativeItemId: string) =>
          idAllocator.derive.messageFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const providerTurnItemId = (nativeItemId: string) =>
          idAllocator.derive.turnItemFromProviderItem({
            driver,
            nativeItemId: providerNativeId(nativeItemId),
          });
        const deriveProviderTurnId = (nativeTurnId: string) =>
          idAllocator.derive.providerTurn({
            driver,
            nativeTurnId: providerNativeId(nativeTurnId),
          });
        const useProviderThreadIdentity = (thread: OrchestrationV2ProviderThread): void => {
          itemIdentityVersion = thread.nativeMetadata?.itemIdentityVersion;
        };
        const terminalEnvironmentBySessionId = new Map<string, NodeJS.ProcessEnv>();
        interface PendingTerminalEnvironment {
          readonly environment: NodeJS.ProcessEnv | undefined;
          readonly claimUnknownSession: boolean;
          readonly sessionId: string | null;
        }
        let pendingTerminalEnvironment: PendingTerminalEnvironment | null = {
          environment: (yield* readMcpContext(input.threadId)).processEnvironment,
          claimUnknownSession: input.initialNativeThreadId === undefined,
          sessionId: input.initialNativeThreadId ?? null,
        };
        const prepareTerminalEnvironment = (
          mcpContext: AcpMcpContext,
          sessionId?: string,
        ): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: false,
            sessionId: sessionId ?? null,
          };
        };
        const prepareClaimableTerminalEnvironment = (mcpContext: AcpMcpContext): void => {
          pendingTerminalEnvironment = {
            environment: mcpContext.processEnvironment,
            claimUnknownSession: true,
            sessionId: null,
          };
        };
        const rememberTerminalEnvironment = (
          sessionId: string,
          mcpContext: AcpMcpContext,
        ): void => {
          const environment = mcpContext.processEnvironment;
          pendingTerminalEnvironment = null;
          if (environment === undefined) {
            terminalEnvironmentBySessionId.delete(sessionId);
          } else {
            terminalEnvironmentBySessionId.set(sessionId, environment);
          }
        };
        const clientTerminals: AcpClientTerminals | undefined =
          options.clientTerminals === undefined
            ? undefined
            : yield* makeAcpClientTerminals({
                defaultCwd: input.runtimePolicy.cwd ?? process.cwd(),
                environment: options.clientTerminals.environment,
                shellCommands: options.clientTerminals.shellCommands,
                environmentForSession: (sessionId) => {
                  const remembered = terminalEnvironmentBySessionId.get(sessionId);
                  if (remembered !== undefined) return remembered;
                  if (pendingTerminalEnvironment === null) return undefined;
                  if (
                    pendingTerminalEnvironment.sessionId === null &&
                    pendingTerminalEnvironment.claimUnknownSession
                  ) {
                    pendingTerminalEnvironment = {
                      ...pendingTerminalEnvironment,
                      sessionId,
                    };
                  }
                  return pendingTerminalEnvironment.sessionId === sessionId
                    ? pendingTerminalEnvironment.environment
                    : undefined;
                },
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              );
        if (clientTerminals !== undefined) {
          yield* Scope.addFinalizer(sessionScope, clientTerminals.disposeAll);
        }
        const sessionScopedId = (sessionId: string, nativeId: string): string =>
          JSON.stringify([sessionId, nativeId]);
        const embeddedTerminalsByToolCallId = new Map<
          string,
          {
            readonly sessionId: string;
            readonly terminalIds: ReadonlyArray<string>;
            readonly toolCallId: string;
          }
        >();
        const toolCallIdsByAgentTerminalId = new Map<string, Set<string>>();
        const agentTerminalsById = new Map<string, AcpAgentTerminalState>();
        const rememberEmbeddedTerminals = (input: {
          readonly sessionId: string;
          readonly toolCallId: string;
          readonly terminalIds: ReadonlyArray<string>;
        }): void => {
          const toolCallKey = sessionScopedId(input.sessionId, input.toolCallId);
          for (const terminalId of embeddedTerminalsByToolCallId.get(toolCallKey)?.terminalIds ??
            []) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
            toolCallIds?.delete(input.toolCallId);
            if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
          }
          embeddedTerminalsByToolCallId.delete(toolCallKey);
          embeddedTerminalsByToolCallId.set(toolCallKey, {
            sessionId: input.sessionId,
            terminalIds: input.terminalIds,
            toolCallId: input.toolCallId,
          });
          for (const terminalId of input.terminalIds) {
            const terminalKey = sessionScopedId(input.sessionId, terminalId);
            const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey) ?? new Set<string>();
            toolCallIds.add(input.toolCallId);
            toolCallIdsByAgentTerminalId.set(terminalKey, toolCallIds);
          }
          for (const oldest of embeddedTerminalsByToolCallId.keys()) {
            if (embeddedTerminalsByToolCallId.size <= 256) break;
            const remembered = embeddedTerminalsByToolCallId.get(oldest);
            if (remembered === undefined) continue;
            for (const terminalId of remembered.terminalIds) {
              const terminalKey = sessionScopedId(remembered.sessionId, terminalId);
              const toolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
              toolCallIds?.delete(remembered.toolCallId);
              if (toolCallIds?.size === 0) toolCallIdsByAgentTerminalId.delete(terminalKey);
            }
            embeddedTerminalsByToolCallId.delete(oldest);
          }
        };
        const embeddedTerminalCommands = (
          sessionId: string,
          toolCallId: string,
        ): ReadonlyArray<string> =>
          (
            embeddedTerminalsByToolCallId.get(sessionScopedId(sessionId, toolCallId))
              ?.terminalIds ?? []
          ).flatMap((terminalId) => {
            const command =
              clientTerminals?.readCommandLine(terminalId) ??
              agentTerminalsById.get(sessionScopedId(sessionId, terminalId))?.command;
            return command === undefined ? [] : [command];
          });
        // Client terminals run with server privileges; apply turn policy and prior user approvals.
        const clientPolicyGrants = makeAcpClientPolicyGrants();
        let latestRuntimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy =
          input.runtimePolicy;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        // Keyed by the agent's steer id; an injection can arrive before its send returns.
        const steerInjections = new Map<string, Deferred.Deferred<void>>();
        const steerInjection = (steerId: string) => {
          const existing = steerInjections.get(steerId);
          if (existing !== undefined) return existing;
          const created = Deferred.makeUnsafe<void>();
          steerInjections.set(steerId, created);
          return created;
        };
        let pendingStopCloseTurn: ActiveAcpTurn | null = null;
        let followsAgentWorkState = false;
        let postSettleContinuationEnabled = false;
        let defersFinalizeForBackgroundWork = false;
        let agentWork: Extract<
          EffectAcpSchema.SessionUpdate,
          { sessionUpdate: "state_update" }
        > | null = null;
        // The root's last reportForegroundWork state; undefined until the agent reports one.
        let rootForegroundWork: "running" | "idle" | undefined;
        const agentRequests = new Set<object>();
        const nativeChildren = new Map<string, AcpNativeChildSession>();
        const extractSubagentUpdate = (tool: AcpToolCallState) =>
          flavor.extractSubagentSessionEvent !== undefined && !followsAgentWorkState
            ? undefined
            : flavor.extractSubagentUpdate?.(tool);
        let turnAttached = yield* Deferred.make<boolean>();
        const activeSessionId = yield* Ref.make<string | null>(null);
        // Reported through hasPendingBackgroundWorkForThread so the run keeps ingesting their replies.
        const trailingTranscriptDrains = new Set<ActiveAcpSubagent>();
        // Outliving subagents (e.g. swarm workers) that parked at idle and may wake in a later turn.
        const idleOutlivingSubagents = new Map<string, Map<string, ActiveAcpSubagent>>();
        let reconcileOutlivingSubagents: (
          context: ActiveAcpTurn,
          options?: {
            readonly allowIdle?: boolean;
            readonly rearmOnClear?: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) => Effect.Effect<void> = () => Effect.void;
        const unreadToolCalls = makeAcpUnreadToolCalls();
        // session/load replays history before activeSessionId names the loaded session.
        const loadingSessionId = yield* Ref.make<string | null>(null);
        const contextUsageBySessionId = yield* Ref.make(
          new Map<string, ThreadTokenUsageSnapshot | null>(),
        );
        const nativeMetadataBySessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThreadNativeMetadata>(),
        );
        const providerThreadByNativeSessionId = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        const nativeBuildConfigurationBySessionId = new Map<string, AcpNativeBuildConfiguration>();
        const plansBySessionId = new Map<string, ActiveAcpTurn["plans"]>();
        const initialSessionActivationFailure = yield* Ref.make<{
          readonly sessionId: string;
          readonly error: EffectAcpErrors.AcpError;
        } | null>(null);
        const activeSessionSetup =
          yield* Ref.make<AcpSessionRuntime.AcpSessionRuntimeStartResult | null>(null);
        const lastPublishedCatalogKey = yield* Ref.make<{
          readonly epoch: number;
          readonly key: string | null;
        }>({ epoch: 0, key: null });
        const sessionConfigurationPublishPermit = yield* Semaphore.make(1);
        const resetPublishedCatalogKey = Ref.update(lastPublishedCatalogKey, (current) => ({
          epoch: current.epoch + 1,
          key: null,
        }));
        // Per-update session config publication shares the enclosing session update/config span.
        const publishSessionConfiguration = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
        ) {
          const onSessionConfigurationUpdate = flavor.onSessionConfigurationUpdate;
          if (onSessionConfigurationUpdate === undefined) return;
          yield* sessionConfigurationPublishPermit.withPermit(
            Effect.gen(function* () {
              const { epoch, key } = yield* Ref.get(lastPublishedCatalogKey);
              const configOptions = yield* targetRuntime.getConfigOptions;
              const modeState = yield* targetRuntime.getModeState;
              const modelState = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
              const nextKey = yield* onSessionConfigurationUpdate(
                configOptions,
                modeState,
                modelState,
                { lastCatalogKey: key },
              );
              if (nextKey === null || typeof nextKey === "string") {
                yield* Ref.update(lastPublishedCatalogKey, (current) =>
                  current.epoch === epoch ? { epoch, key: nextKey } : current,
                );
              }
            }),
          );
        });
        const setActiveSessionSetup = Effect.fnUntraced(function* (
          setup: AcpSessionRuntime.AcpSessionRuntimeStartResult,
        ) {
          followsAgentWorkState =
            flavor.followAgentWorkState === true &&
            continuationRequests !== undefined &&
            setup.initializeResult.protocolVersion === 2;
          postSettleContinuationEnabled =
            continuationRequests !== undefined &&
            readNegotiatedFlag(flavor.enablePostSettleContinuation, setup.initializeResult);
          defersFinalizeForBackgroundWork = readNegotiatedFlag(
            flavor.deferFinalizeForBackgroundWork,
            setup.initializeResult,
          );
          agentWork = null;
          rootForegroundWork = undefined;
          agentRequests.clear();
          nativeChildren.clear();
          yield* Ref.set(activeSessionSetup, setup);
          yield* resetPublishedCatalogKey;
        });
        const activeSelection = yield* Ref.make<ModelSelection | null>(null);
        const activeInteractionMode = yield* Ref.make<ProviderInteractionMode | null>(null);
        // Mode values configureSession left the agent in; a later difference is the agent's own change.
        const configuredModes = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
        const readModes = Effect.gen(function* () {
          const modes = new Map<string, string>();
          let hasNativeSessionModeOption = false;
          for (const option of yield* runtime.getConfigOptions) {
            if (
              option.type === "select" &&
              (option.category === "mode" || option.category === "collaboration_mode")
            ) {
              if (option.id === ACP_SESSION_MODE_OPTION_ID) hasNativeSessionModeOption = true;
              const value = acpChoiceId(option.currentValue);
              if (value !== undefined) modes.set(option.id, value);
            }
          }
          const currentModeId = (yield* runtime.getModeState)?.currentModeId;
          const modeId = currentModeId === undefined ? undefined : acpChoiceId(currentModeId);
          if (modeId !== undefined && !hasNativeSessionModeOption) {
            modes.set(ACP_SESSION_MODE_OPTION_ID, modeId);
          }
          return modes;
        });
        const configuredRuntimeMode = yield* Ref.make<
          ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] | null
        >(null);
        const promptInstructionStates = yield* Ref.make(new Map<string, T3AcpInstructionState>());
        const promptRuntimeInstructions = yield* Ref.make(new Map<string, string>());
        const deliveredAppContext = yield* Ref.make(new Map<string, ReadonlyMap<string, string>>());
        // Unique markers keep delayed prompt completions from clearing later compactions.
        const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
        // ACP may patch a completed compaction again; each compaction id marks its session once.
        const completedCompactionIds = yield* Ref.make(new Set<string>());
        const compactionUsageInvalidatedIds = yield* Ref.make(new Set<string>());
        const invalidateCompactionContextUsageOnce = Effect.fnUntraced(function* (
          sessionId: string,
          compactionId: string | undefined,
          liveContext: ActiveAcpTurn | null,
          publish: boolean,
        ) {
          if (compactionId !== undefined) {
            const key = `${sessionId}\u0000${compactionId}`;
            const alreadyInvalidated = yield* Ref.modify(
              compactionUsageInvalidatedIds,
              (current): [boolean, Set<string>] =>
                current.has(key) ? [true, current] : [false, new Set(current).add(key)],
            );
            if (alreadyInvalidated) return;
          }
          yield* Ref.update(contextUsageBySessionId, (current) =>
            new Map(current).set(sessionId, null),
          );
          if (liveContext !== null) {
            liveContext.contextUsage = null;
          }
          if (publish) {
            yield* publishProviderThreadState(sessionId, liveContext);
          }
        });
        // The next prompt in a compacted session resends T3's instructions and runtime notes.
        // Only root sessions get prompts, so a marker on a child session is never read.
        const markSessionCompacted = Effect.fn("AcpAdapterV2.markSessionCompacted")(function* (
          sessionId: string,
          compactionId?: string,
        ) {
          if (compactionId !== undefined) {
            const key = `${sessionId}\u0000${compactionId}`;
            const alreadyMarked = yield* Ref.modify(
              completedCompactionIds,
              (current): [boolean, Set<string>] =>
                current.has(key) ? [true, current] : [false, new Set(current).add(key)],
            );
            if (alreadyMarked) return;
          }
          yield* Ref.update(compactionMarkers, (current) =>
            new Map(current).set(sessionId, Symbol()),
          );
          yield* Ref.update(deliveredAppContext, (current) => {
            if (!current.has(sessionId)) return current;
            const updated = new Map(current);
            updated.delete(sessionId);
            return updated;
          });
          const currentTurn = yield* Ref.get(activeTurn);
          if (currentTurn !== null && currentTurn.nativeThreadId === sessionId) {
            currentTurn.appContextOffered = undefined;
            currentTurn.appContextCommittedSequence.clear();
          }
        });
        const advertisedCommandNames = yield* SubscriptionRef.make(
          new Map<string, ReadonlySet<string>>(),
        );
        const compactsContext =
          flavor.supportsCompaction === true ||
          flavor.compactSession !== undefined ||
          flavor.compactViaAdvertisedCommand === true;
        const runtimeRestartRequired = yield* Ref.make(false);
        const runtimeTeardownState = yield* Ref.make<AcpRuntimeTeardownState>({ _tag: "Idle" });
        const runtimeCallbackGeneration = yield* Ref.make(0);
        const runtimeCallbackGenerationCounter = yield* Ref.make(0);
        const allocateRuntimeCallbackGeneration = Ref.updateAndGet(
          runtimeCallbackGenerationCounter,
          (generation) => generation + 1,
        );
        const advanceRuntimeCallbackGeneration = allocateRuntimeCallbackGeneration.pipe(
          Effect.tap((generation) => Ref.set(runtimeCallbackGeneration, generation)),
        );
        const runtimeCallbackPermit = yield* Semaphore.make(1);
        const runtimeTransitionPermit = yield* Semaphore.make(1);
        const nativeResponseAcknowledgements = yield* Ref.make(
          new Map<
            string,
            {
              readonly acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>;
              readonly generation: number;
            }
          >(),
        );
        const pendingRuntimeRequests = yield* Ref.make(new Map<string, PendingRuntimeRequest>());
        const emitNativeResponseLifecycle =
          options.testHooks?.onNativeResponseLifecycle ?? (() => Effect.void);
        const nextElicitationOrdinal = yield* Ref.make(0);
        const snapshot = yield* Ref.make(emptySnapshotState());

        const awaitRuntimeTeardown = Effect.fnUntraced(function* () {
          const state = yield* Ref.get(runtimeTeardownState);
          if (state._tag === "InProgress") {
            yield* Deferred.await(state.completed);
          } else if (state._tag === "Failed") {
            return yield* state.error;
          }
        });
        const runRuntimeCallbackAtGeneration = <A, E, R>(
          generation: number,
          effect: Effect.Effect<A, E, R>,
        ) =>
          runtimeCallbackPermit.withPermit(
            Effect.gen(function* () {
              if ((yield* Ref.get(runtimeTeardownState))._tag !== "Idle") {
                return Option.none<A>();
              }
              if ((yield* Ref.get(runtimeCallbackGeneration)) !== generation) {
                return Option.none<A>();
              }
              return Option.some(yield* effect);
            }),
          );
        const registerNativeResponseAcknowledgement =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            generation: number,
            transportRequestId: string,
            acknowledgement: Deferred.Deferred<void, EffectAcpErrors.AcpError>,
          ) {
            yield* Ref.update(nativeResponseAcknowledgements, (current) => {
              const updated = new Map(current);
              updated.set(transportRequestId, { acknowledgement, generation });
              return updated;
            });
            yield* emitNativeResponseLifecycle({
              type: "registered",
              generation,
              requestId: transportRequestId,
            });
            if (!(yield* Deferred.isDone(acknowledgement))) return;
            yield* Ref.update(nativeResponseAcknowledgements, (current) => {
              if (current.get(transportRequestId)?.acknowledgement !== acknowledgement) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(transportRequestId);
              return updated;
            });
          });
        const acknowledgeNativeResponse = (generation: number, transportRequestId: string) =>
          runRuntimeCallbackAtGeneration(generation, Effect.void).pipe(
            Effect.flatMap((registered) =>
              Option.isSome(registered)
                ? Effect.void
                : emitNativeResponseLifecycle({
                    type: "admission_rejected",
                    generation,
                    requestId: transportRequestId,
                  }).pipe(
                    Effect.andThen(
                      new EffectAcpErrors.AcpTransportError({
                        detail: "The ACP runtime closed before its response could be admitted",
                        cause: "Native response registration rejected during teardown",
                      }),
                    ),
                  ),
            ),
          );
        const awaitNativeResponseAcknowledgements = Effect.fnUntraced(function* (
          acknowledgements: ReadonlyArray<
            readonly [string | undefined, Deferred.Deferred<void, EffectAcpErrors.AcpError>]
          >,
        ) {
          if (acknowledgements.length === 0) return true;
          const completed = yield* Deferred.make<"settled" | "timeout">();
          yield* emitNativeResponseLifecycle({ type: "watcher_started" });
          const acknowledgementFiber = yield* Effect.forEach(
            acknowledgements,
            ([, acknowledgement]) => Deferred.await(acknowledgement).pipe(Effect.exit),
            { concurrency: "unbounded", discard: true },
          ).pipe(
            Effect.andThen(Deferred.succeed(completed, "settled")),
            Effect.interruptible,
            Effect.ensuring(emitNativeResponseLifecycle({ type: "watcher_exited" })),
            Effect.forkDetach,
          );
          yield* emitNativeResponseLifecycle({ type: "timer_started" });
          const timerFiber = yield* Effect.sleep("2 seconds").pipe(
            Effect.andThen(Deferred.succeed(completed, "timeout")),
            Effect.interruptible,
            Effect.ensuring(emitNativeResponseLifecycle({ type: "timer_exited" })),
            Effect.forkDetach,
          );
          const outcome = yield* Deferred.await(completed);
          yield* Fiber.interrupt(acknowledgementFiber);
          yield* Fiber.interrupt(timerFiber);
          if (outcome === "settled") return true;

          yield* Ref.update(nativeResponseAcknowledgements, (current) => {
            const updated = new Map(current);
            for (const [requestId, acknowledgement] of acknowledgements) {
              if (
                requestId !== undefined &&
                updated.get(requestId)?.acknowledgement === acknowledgement
              ) {
                updated.delete(requestId);
              }
            }
            return updated;
          });
          yield* Effect.forEach(
            acknowledgements,
            ([requestId]) =>
              emitNativeResponseLifecycle({
                type: "removed",
                ...(requestId === undefined ? {} : { requestId }),
              }),
            { concurrency: "unbounded", discard: true },
          );
          const timeoutError = new EffectAcpErrors.AcpTransportError({
            detail: "Timed out waiting for an admitted ACP response to reach the transport queue",
            cause: "Native response acknowledgement timed out",
          });
          yield* Effect.forEach(
            acknowledgements,
            ([requestId, acknowledgement]) =>
              Deferred.fail(acknowledgement, timeoutError).pipe(
                Effect.andThen(
                  emitNativeResponseLifecycle({
                    type: "failed",
                    ...(requestId === undefined ? {} : { requestId }),
                  }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          );
          return false;
        });
        const awaitAdmittedNativeResponses = Ref.get(nativeResponseAcknowledgements).pipe(
          Effect.flatMap((current) =>
            awaitNativeResponseAcknowledgements(
              [...current.entries()].map(
                ([requestId, entry]) => [requestId, entry.acknowledgement] as const,
              ),
            ),
          ),
        );
        const quarantineNativeTransportAtGeneration = Effect.fnUntraced(function* (
          generation: number,
        ) {
          const quarantined = yield* Ref.modify(nativeResponseAcknowledgements, (current) => {
            const updated = new Map(current);
            const acknowledgements: Array<Deferred.Deferred<void, EffectAcpErrors.AcpError>> = [];
            for (const [requestId, entry] of updated) {
              if (entry.generation !== generation) continue;
              updated.delete(requestId);
              acknowledgements.push(entry.acknowledgement);
            }
            return [acknowledgements, updated] as const;
          });
          const error = new EffectAcpErrors.AcpTransportError({
            detail: "The ACP runtime was replaced before its response reached the transport queue",
            cause: "ACP runtime transport was quarantined during teardown",
          });
          yield* Effect.forEach(
            quarantined,
            (acknowledgement) => Deferred.fail(acknowledgement, error),
            { concurrency: "unbounded", discard: true },
          );
        });
        const closeNativeTransport = runtimeCallbackPermit.withPermit(
          Effect.gen(function* () {
            yield* advanceRuntimeCallbackGeneration;
            const acknowledgements = yield* Ref.getAndSet(
              nativeResponseAcknowledgements,
              new Map(),
            );
            const error = new EffectAcpErrors.AcpTransportError({
              detail: "The ACP session closed before its admitted response reached the transport",
              cause: "ACP session transport closed",
            });
            yield* Effect.forEach(
              acknowledgements,
              ([requestId, entry]) =>
                Deferred.fail(entry.acknowledgement, error).pipe(
                  Effect.andThen(
                    emitNativeResponseLifecycle({
                      type: "removed",
                      generation: entry.generation,
                      requestId,
                    }),
                  ),
                  Effect.andThen(
                    emitNativeResponseLifecycle({
                      type: "failed",
                      generation: entry.generation,
                      requestId,
                    }),
                  ),
                ),
              { concurrency: "unbounded", discard: true },
            );
            return acknowledgements.size > 0;
          }),
        );
        const lastTurnRoute = yield* Ref.make<{
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
        } | null>(null);
        const wakeBuffer = yield* Ref.make<Array<EffectAcpSchema.SessionNotification>>([]);
        // Tracks wakeBuffer length when an inferred boundary closed an open wake without usage_update.
        const inferredWakeClosed = yield* Ref.make<{
          readonly sessionId: string;
          readonly bufferLength: number;
        } | null>(null);
        const noWakeReports = {
          reports: new Map<string, BackgroundWorkReport>(),
          offered: new Set<string>(),
        };
        const wakeReports = yield* Ref.make<{
          readonly reports: ReadonlyMap<string, BackgroundWorkReport>;
          readonly offered: ReadonlySet<string>;
        }>(noWakeReports);
        const recordWakeReport = Effect.fnUntraced(function* (
          key: string,
          report: BackgroundWorkReport,
        ) {
          const context = yield* Ref.get(activeTurn);
          if (context !== null && !context.promptSettled && !context.finalized) return;
          yield* Ref.update(wakeReports, ({ reports, offered }) => ({
            reports: new Map(reports).set(key, report),
            offered,
          }));
        });
        const continuationRequested = yield* Ref.make(false);
        const continuationGeneration = yield* Ref.make(0);
        const continuationPermit = yield* Semaphore.make(1);
        const continuationClosed = yield* Ref.make(false);
        // Quarantine stopped-run events so they cannot wake or attach to later runs.
        const stoppedRunQuarantine = yield* Ref.make(false);
        // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
        const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
        const postSettleOutcomeCheck = yield* Ref.make<{
          readonly sessionId: string;
          readonly check: AcpPromptOutcomeCheck;
        } | null>(null);
        type AcpPromptCountAnchor = {
          readonly sessionId: string;
          readonly baseline: AcpPromptOutcomeCheck | undefined;
          readonly countFromSessionStart: boolean;
          readonly sentPromptCount: number;
          readonly unanchoredPromptTexts: ReadonlyArray<string>;
        };
        const postSettlePromptCountAnchor = yield* Ref.make<AcpPromptCountAnchor | null>(null);
        const freshUnstartedSessionId = yield* Ref.make<string | null>(null);
        // In-flight inter-turn usage_update checks handed off to the continuation turn on attach.
        const pendingPostSettleOutcomeChecks = new Set<{
          readonly sessionId: string;
          readonly check: AcpPromptOutcomeCheck;
          readonly source: "usage";
          readonly outcome: Deferred.Deferred<
            AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
            never
          >;
          attachedTo: ActiveAcpTurn["pendingUsageOutcomeChecks"] | null;
          attachedTurn: ActiveAcpTurn | null;
          attachedPromptSequence: number | null;
          preserveForContinuation: boolean;
          upperBoundCheck: AcpPromptOutcomeCheck | undefined;
          stepBound: number | undefined;
          observedOwnUserInputIndex: number | undefined;
          wakeGeneration: number;
          retired: boolean;
        }>();
        // Live continuation events preserved across interrupted continuation startup so retry
        // replays them with live semantics (preserving requestResumed, metadata, and idle state).
        const pendingContinuationLiveEvents = yield* Ref.make<
          ReadonlyArray<{
            readonly sessionId: string;
            readonly event: ActiveAcpTurn["queuedContinuationEvents"][number];
            readonly publishedMetadata?: boolean;
          }>
        >([]);
        // Tool states seeded across interrupted continuation replay when remaining chunks/updates
        // still reference a tool call already replayed on the interrupted continuation.
        const pendingContinuationToolSeeds = new Map<string, Map<string, AcpToolCallState>>();
        // Pending/in-progress wake tools whose wake buffer was discarded by an ordinary user turn;
        // retained for ownership so delayed updates/chunks stay off the user turn and its watchdog.
        const pendingWakeTools = new Map<string, Map<string, AcpToolCallState>>();
        const adoptPendingWakeTool = (context: ActiveAcpTurn, toolCallId: string) => {
          if (!context.isContinuationTurn || context.tools.has(toolCallId)) return;
          const sessionPending = pendingWakeTools.get(context.nativeThreadId);
          const pendingTool = sessionPending?.get(toolCallId);
          if (pendingTool === undefined) return;
          sessionPending!.delete(toolCallId);
          if (sessionPending!.size === 0) {
            pendingWakeTools.delete(context.nativeThreadId);
          }
          context.tools.set(toolCallId, { ...pendingTool });
          if (pendingTool.status !== "completed" && pendingTool.status !== "failed") {
            context.adoptedPendingWakeToolIds.add(toolCallId);
          }
        };
        const hasPreservedContinuationWork = Effect.fnUntraced(function* (sessionId: string) {
          const bufferedFailure = (yield* Ref.get(bufferedWakeState)).failure;
          if (bufferedFailure !== null && bufferedFailure.sessionId === sessionId) {
            return true;
          }
          return Array.from(pendingPostSettleOutcomeChecks).some(
            (entry) =>
              !entry.retired && entry.preserveForContinuation && entry.sessionId === sessionId,
          );
        });
        const compactionIdOfNotification = (
          notification: EffectAcpSchema.SessionNotification,
        ): string | undefined => {
          const update = notification.update;
          return update.sessionUpdate === "compaction_update" ||
            update.sessionUpdate === "compaction_summary_chunk"
            ? update.compactionId
            : undefined;
        };
        const isSessionConfigNotification = (update: EffectAcpSchema.SessionUpdate): boolean =>
          update.sessionUpdate === "available_commands_update" ||
          update.sessionUpdate === "config_option_update" ||
          update.sessionUpdate === "current_mode_update";
        const unavailableUpperBoundCheck: AcpPromptOutcomeCheck = Object.assign(
          () => Effect.succeed("inconclusive" as const),
          { baselineUnavailable: true as const },
        );
        const applyToolContentChunkToState = (
          stored: AcpToolCallState,
          update: Extract<
            EffectAcpSchema.SessionUpdate,
            { sessionUpdate: "tool_call_content_chunk" }
          >,
        ): AcpToolCallState => {
          const text =
            update.content.type === "content"
              ? acpContentBlockDisplayText(update.content.content)
              : update.content.type === "diff"
                ? "changes" in update.content
                  ? update.content.patch?.text
                  : update.content.newText
                : undefined;
          const chunkPaths = acpChangedPathsOfToolCall({ content: [update.content] });
          const namesPaths = chunkPaths === "unknown" || chunkPaths.length > 0;
          if (text === undefined && !namesPaths) return stored;
          const previous = namesPaths
            ? {
                ...stored,
                changedPaths: mergeAcpChangedPaths(stored.changedPaths, chunkPaths),
              }
            : stored;
          if (text === undefined) return previous;
          return update.content.type === "content" && previous.data.rawOutput === undefined
            ? {
                ...previous,
                data: {
                  ...previous.data,
                  content: appendToolContentText(previous.data.content, text),
                },
              }
            : previous.data.rawOutput === undefined
              ? setToolOutputText(
                  previous,
                  `${textFromUnknown(previous.data.content) ?? ""}${text}`,
                )
              : appendToolOutputText(previous, text);
        };
        const bufferedWakeCount = Effect.gen(function* () {
          return (
            (yield* Ref.get(wakeBuffer)).length +
            (yield* Ref.get(pendingContinuationLiveEvents)).length
          );
        });
        const isNonCompactionWakeEvidence = (
          notification: EffectAcpSchema.SessionNotification,
        ): boolean =>
          compactionIdOfNotification(notification) === undefined &&
          (acpPostSettleWakeEvidence(notification, flavor) ||
            notification.update.sessionUpdate === "tool_call_content_chunk");
        const hasBufferedWakeReplyEvidence = Effect.fnUntraced(function* (sessionId: string) {
          if (
            (yield* Ref.get(wakeBuffer)).some(
              (notification) =>
                notification.sessionId === sessionId && isNonCompactionWakeEvidence(notification),
            )
          ) {
            return true;
          }
          return (yield* Ref.get(pendingContinuationLiveEvents)).some(
            (item) =>
              item.sessionId === sessionId &&
              item.event._tag === "notification" &&
              isNonCompactionWakeEvidence(item.event.notification),
          );
        });
        const hasPreservedLiveEventsForSession = (sessionId: string) =>
          Effect.map(Ref.get(pendingContinuationLiveEvents), (entries) =>
            entries.some((item) => item.sessionId === sessionId),
          );
        const appendWakeNotification = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (yield* hasPreservedLiveEventsForSession(notification.sessionId)) {
            yield* Ref.update(pendingContinuationLiveEvents, (current) => [
              ...current,
              {
                sessionId: notification.sessionId,
                event: { _tag: "notification" as const, notification },
                publishedMetadata: true,
              },
            ]);
            return;
          }
          yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
        });
        const bufferedWakeSliceForSession = Effect.fnUntraced(function* (sessionId: string) {
          const buffered = yield* Ref.get(wakeBuffer);
          const closedWake = yield* Ref.get(inferredWakeClosed);
          const wakeSlice =
            closedWake !== null && closedWake.sessionId === sessionId
              ? buffered.slice(closedWake.bufferLength)
              : buffered;
          const liveForSession = (yield* Ref.get(pendingContinuationLiveEvents)).filter(
            (item) => item.sessionId === sessionId,
          );
          if (liveForSession.length === 0) return wakeSlice;
          let lastInferredCloseIndex = -1;
          for (let i = liveForSession.length - 1; i >= 0; i -= 1) {
            if (liveForSession[i]!.event._tag === "inferredClose") {
              lastInferredCloseIndex = i;
              break;
            }
          }
          const liveTailNotifications = liveForSession
            .slice(lastInferredCloseIndex + 1)
            .flatMap((item) =>
              item.event._tag === "notification" ? [item.event.notification] : [],
            );
          return lastInferredCloseIndex >= 0
            ? liveTailNotifications
            : [...wakeSlice, ...liveTailNotifications];
        });
        // Preserved wake failure + highest inspected SQLite step bound, versioned by monotonic
        // generation so stale async reads cannot resurrect state after continuation attach or reset.
        const bufferedWakeState = yield* Ref.make<{
          readonly generation: number;
          readonly failure: {
            readonly sessionId: string;
            readonly failure: AcpPromptOutcomeFailure;
            readonly tentative?: boolean;
            readonly ownUserInputCheck?: AcpPromptOutcomeCheck;
          } | null;
          readonly stepBound: {
            readonly sessionId: string;
            readonly stepIndex: number;
          } | null;
        }>({
          generation: 0,
          failure: null,
          stepBound: null,
        });
        const retirePendingPostSettleOutcomeChecks = Effect.sync(() => {
          const hadEntries = pendingPostSettleOutcomeChecks.size > 0;
          for (const entry of pendingPostSettleOutcomeChecks) {
            entry.retired = true;
            entry.preserveForContinuation = false;
          }
          pendingPostSettleOutcomeChecks.clear();
          return hadEntries;
        });
        const resetBufferedWakeState = Ref.set(pendingContinuationLiveEvents, []).pipe(
          Effect.andThen(
            Effect.sync(() => {
              pendingContinuationToolSeeds.clear();
              pendingWakeTools.clear();
            }),
          ),
          Effect.andThen(retirePendingPostSettleOutcomeChecks),
          Effect.andThen(
            Ref.update(bufferedWakeState, (current) => ({
              generation: current.generation + 1,
              failure: null,
              stepBound: null,
            })),
          ),
        );
        const consumeBufferedWakeFailure = Ref.modify(bufferedWakeState, (current) => [
          { generation: current.generation, failure: current.failure },
          {
            generation: current.generation + 1,
            failure: null,
            stepBound: null,
          },
        ]);
        const recordBufferedWakeStepBound = (
          sessionId: string,
          stepIndex: number,
          expectedGeneration?: number,
        ) =>
          Ref.update(bufferedWakeState, (current) => {
            if (expectedGeneration !== undefined && current.generation !== expectedGeneration) {
              return current;
            }
            const latest = current.stepBound;
            if (
              latest !== null &&
              latest.sessionId === sessionId &&
              stepIndex <= latest.stepIndex
            ) {
              return current;
            }
            return {
              ...current,
              stepBound: { sessionId, stepIndex },
            };
          });
        const recordBufferedWakeFailure = (
          sessionId: string,
          failure: AcpPromptOutcomeFailure,
          recordOptions?: {
            readonly expectedGeneration?: number;
            readonly tentative?: boolean;
            readonly ownUserInputCheck?: AcpPromptOutcomeCheck;
          },
        ) =>
          Ref.modify(bufferedWakeState, (current) => {
            if (
              recordOptions?.expectedGeneration !== undefined &&
              current.generation !== recordOptions.expectedGeneration
            ) {
              return [undefined, current] as const;
            }
            const existing = current.failure;
            const shouldReplace =
              existing === null ||
              existing.sessionId !== sessionId ||
              existing.tentative === true ||
              (recordOptions?.tentative !== true &&
                failure.evidenceId !== undefined &&
                (existing.failure.evidenceId === undefined ||
                  failure.evidenceId > existing.failure.evidenceId));
            if (!shouldReplace) {
              return [undefined, current] as const;
            }
            return [
              failure,
              {
                ...current,
                failure: {
                  sessionId,
                  failure,
                  ...(recordOptions?.tentative === true ? { tentative: true } : {}),
                  ...(recordOptions?.ownUserInputCheck === undefined
                    ? {}
                    : { ownUserInputCheck: recordOptions.ownUserInputCheck }),
                },
              },
            ] as const;
          });
        const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(
          new Set(),
        );
        const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
        const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
        const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Background command task id → the completed turn that owns its row. Ended commands stay,
        // bounded, so a later authoritative terminal still corrects the row on its run.
        const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Released outliving tool calls without a background task id → the completed turn that owns their row.
        const detachedUnawaitedTools = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        const endedDetachedBackgroundCommandLimit = 16;
        const detachedBackgroundCommandTurn = (taskId: string) =>
          Ref.get(detachedBackgroundCommands).pipe(Effect.map((turns) => turns.get(taskId)));
        /** The turn a background task's terminal belongs to: its detached turn, else the live one. */
        const backgroundCommandTurn = Effect.fnUntraced(function* (taskId: string) {
          const detached = yield* detachedBackgroundCommandTurn(taskId);
          if (detached !== undefined) return detached;
          const active = yield* Ref.get(activeTurn);
          return active?.finalized === false ? active : undefined;
        });
        const detachBackgroundCommands = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          detachOptions?: { readonly includeUnawaitedTools?: boolean },
        ) {
          yield* Ref.update(detachedBackgroundCommands, (current) => {
            const next = new Map(current);
            for (const taskId of context.backgroundCommands.keys()) next.set(taskId, context);
            const ended = [...next].filter(([taskId, turn]) => {
              const toolCallId = turn.toolCallIdsByBackgroundTaskId.get(taskId);
              const tool = toolCallId === undefined ? undefined : turn.tools.get(toolCallId);
              const status = tool === undefined ? "completed" : toolStatus(tool.status);
              return status !== "pending" && status !== "running";
            });
            for (const [taskId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
              next.delete(taskId);
            }
            return next;
          });
          if (
            detachOptions?.includeUnawaitedTools !== false &&
            context.unawaitedToolCallIds.size > 0
          ) {
            yield* Ref.update(detachedUnawaitedTools, (current) => {
              const next = new Map(current);
              for (const toolCallId of context.unawaitedToolCallIds) {
                if (context.tools.has(toolCallId)) next.set(toolCallId, context);
              }
              const ended = [...next].filter(([toolCallId, turn]) => {
                const tool = turn.tools.get(toolCallId);
                const status = tool === undefined ? "completed" : toolStatus(tool.status);
                return status !== "pending" && status !== "running";
              });
              for (const [toolCallId] of ended.slice(0, -endedDetachedBackgroundCommandLimit)) {
                next.delete(toolCallId);
              }
              return next;
            });
          }
        });
        // Tombstones prevent mid-stream exit_code 0 and stale monitor events from resurrecting ended tasks.
        const endedBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const endedBackgroundTaskIdLimit = 128;

        const setBackgroundTaskRunning =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (taskId: string, running: boolean) {
            if (running && (yield* Ref.get(endedBackgroundTaskIds)).has(taskId)) {
              return;
            }
            yield* Ref.update(runningBackgroundTaskIds, (current) => {
              if (current.has(taskId) === running) return current;
              const next = new Set(current);
              if (running) {
                next.add(taskId);
              } else {
                next.delete(taskId);
              }
              return next;
            });
          });

        const markBackgroundTaskEnded = (taskId: string) =>
          Ref.update(endedBackgroundTaskIds, (current) => {
            if (current.has(taskId)) return current;
            const next = new Set(current).add(taskId);
            for (const oldest of next) {
              if (next.size <= endedBackgroundTaskIdLimit) break;
              next.delete(oldest);
            }
            return next;
          }).pipe(Effect.andThen(setBackgroundTaskRunning(taskId, false)));

        const applyBackgroundTaskMutationRunning = (mutation: {
          readonly taskId: string;
          readonly status: "running" | "completed" | "failed";
        }) =>
          mutation.status === "running"
            ? setBackgroundTaskRunning(mutation.taskId, true)
            : markBackgroundTaskEnded(mutation.taskId);

        const trackRunningBackgroundTools =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            notification: EffectAcpSchema.SessionNotification,
          ): Effect.fn.Return<void> {
            if (flavor.extractBackgroundTaskId === undefined) return;
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const taskId = flavor.extractBackgroundTaskId(toolCall);
              if (taskId === undefined) continue;
              const status = toolStatus(toolCall.status);
              yield* setBackgroundTaskRunning(taskId, status === "pending" || status === "running");
            }
          });

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          Queue.offer(events, event).pipe(Effect.asVoid);
        const withModelContextWindow = Effect.fnUntraced(function* (
          sessionId: string,
          usage: ThreadTokenUsageSnapshot,
        ) {
          if (sessionId !== (yield* Ref.get(activeSessionId))) return usage;
          const selection = yield* Ref.get(activeSelection);
          const setup = yield* Ref.get(activeSessionSetup);
          if (selection === null || setup === null) return usage;
          const maxTokens = flavor.getModelContextWindow?.(selection, setup);
          return maxTokens === undefined ? usage : { ...usage, maxTokens };
        });
        const publishProviderThreadState = Effect.fnUntraced(function* (
          sessionId: string,
          context: ActiveAcpTurn | null,
        ) {
          const knownProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(
            sessionId,
          );
          if (knownProviderThread === undefined) return;
          const hasLiveTurn =
            context !== null && !context.finalized && context.nativeThreadId === sessionId;
          const now = yield* DateTime.now;
          const trackedContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(sessionId);
          const providerThread: OrchestrationV2ProviderThread = {
            ...knownProviderThread,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(!hasLiveTurn && knownProviderThread.status === "active"
              ? { status: "idle" as const }
              : {}),
            contextUsage:
              trackedContextUsage !== undefined
                ? trackedContextUsage
                : (knownProviderThread.contextUsage ?? null),
            nativeMetadata:
              (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
              knownProviderThread.nativeMetadata ??
              null,
            updatedAt: now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, providerThread),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread,
            // Agents like Kimi report usage after the prompt settles, when no run receives it.
            ...(!hasLiveTurn ? { sessionScoped: true } : {}),
          });
        });
        // Replayed history only records the snapshot; `ensureThread` publishes it.
        const projectExtractedContextUsage = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          live: boolean,
        ) {
          if (notification.update.sessionUpdate === "usage_update") return;
          const reportedUsage = flavor.extractContextUsage?.(notification);
          if (reportedUsage === undefined) return;
          const previous =
            (yield* Ref.get(contextUsageBySessionId)).get(notification.sessionId) ?? undefined;
          const usage = yield* withModelContextWindow(notification.sessionId, {
            ...previous,
            ...reportedUsage,
          });
          if (previous !== undefined && Equal.equals(previous, usage)) return;
          yield* Ref.update(contextUsageBySessionId, (current) =>
            new Map(current).set(notification.sessionId, usage),
          );
          const context = yield* Ref.get(activeTurn);
          if (context?.nativeThreadId === notification.sessionId) context.contextUsage = usage;
          if (live) yield* publishProviderThreadState(notification.sessionId, context);
        });
        let scheduleDeferredFinalize: (context: ActiveAcpTurn) => Effect.Effect<void> = () =>
          Effect.void;
        let finalizeSettledTurn: (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
          stillCurrent?: () => boolean,
          finalizeOptions?: {
            readonly holdsRuntimeCallbackPermit?: boolean;
            readonly checkPendingReplyBeforeComplete?: boolean;
            readonly budgetDeadline?: number;
          },
        ) => Effect.Effect<"finalized" | "resumed" | "failed" | "stale"> = () =>
          Effect.succeed("stale");
        let refreshModelSwitchCapability: Effect.Effect<void> = Effect.void;
        let reportStartupPhase: (phase: string | undefined) => Effect.Effect<void> = () =>
          Effect.void;
        let reportRuntimeGone: Effect.Effect<void> = Effect.void;
        const requireRuntimeRestart = Effect.gen(function* () {
          yield* Ref.set(runtimeRestartRequired, true);
          yield* reportRuntimeGone;
        });
        // openSession configures the session itself; a late setup that lands
        // first waits here and is adopted once that configuration is in place.
        const lateSessionSetup: {
          openSessionConfigured: boolean;
          pending: Effect.Effect<void> | null;
        } = { openSessionConfigured: false, pending: null };

        const nativeLogging = options.nativeLogging?.(input.threadId);
        const promptInactivityTimeoutMillis =
          flavor.promptInactivityTimeout === undefined
            ? undefined
            : Duration.toMillis(flavor.promptInactivityTimeout);
        // Each runtime owns its unanswered agent requests, so a dead process's leftovers
        // and late callbacks never reach its replacement.
        let openAgentRequests = new Set<string>();
        const notePromptProgress =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (notification?: EffectAcpSchema.SessionNotification) {
            if (
              promptInactivityTimeoutMillis === undefined &&
              flavor.postSettleCommandHold === undefined
            ) {
              return;
            }
            if (
              notification !== undefined &&
              !ACP_PROMPT_ACTIVITY_UPDATES.has(notification.update.sessionUpdate)
            ) {
              return;
            }
            const context = yield* Ref.get(activeTurn);
            if (
              context === null ||
              (notification !== undefined &&
                notification.sessionId !== context.nativeThreadId &&
                !context.subagentsBySessionId.has(notification.sessionId))
            ) {
              return;
            }
            context.lastProgressAt = yield* Clock.currentTimeMillis;
          });
        const closeAgentRequest = (agentRequests: Set<string>, requestId: string) =>
          Effect.suspend(() =>
            agentRequests.delete(requestId) && agentRequests === openAgentRequests
              ? notePromptProgress()
              : Effect.void,
          );
        // Released commands die with their agent; nothing else ends their rows.
        const endReleasedTools = Effect.fnUntraced(function* (
          terminalStatus: "failed" | "interrupted",
        ) {
          const active = yield* Ref.get(activeTurn);
          const owners = new Map(yield* Ref.getAndSet(detachedUnawaitedTools, new Map()));
          if (active !== null) {
            for (const toolCallId of active.unawaitedToolCallIds) owners.set(toolCallId, active);
          }
          for (const [taskId, owner] of yield* Ref.getAndSet(
            detachedBackgroundCommands,
            new Map(),
          )) {
            const toolCallId = owner.toolCallIdsByBackgroundTaskId.get(taskId);
            if (toolCallId !== undefined) owners.set(toolCallId, owner);
          }
          for (const [toolCallId, owner] of owners) {
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            if (tool !== undefined && (status === "pending" || status === "running"))
              yield* emitTool(owner, tool, terminalStatus);
          }
        });
        const clearTerminatedBackgroundWork = Effect.fnUntraced(function* () {
          yield* endReleasedTools("failed");
          agentRequests.clear();
          yield* cancelPendingRuntimeRequests();
          const previousCarryover = yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.update(continuationGeneration, (value) => value + 1);
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(inferredWakeClosed, null);
              yield* resetBufferedWakeState;
              for (const entry of pendingPostSettleOutcomeChecks) {
                entry.preserveForContinuation = false;
              }
              pendingPostSettleOutcomeChecks.clear();
              yield* Ref.set(wakeReports, noWakeReports);
              yield* Ref.set(continuationRequested, false);
              yield* Ref.set(runningBackgroundTaskIds, new Set());
              yield* Ref.set(detachedBackgroundCommands, new Map());
              yield* Ref.set(detachedUnawaitedTools, new Map());
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
              yield* Ref.set(postSettleOutcomeCheck, null);
              yield* Ref.set(postSettlePromptCountAnchor, null);
              if (carryover !== null) {
                yield* Effect.forEach(carryover.subagents, stopSubagentTranscriptFollower, {
                  discard: true,
                });
              }
              yield* stopIdleOutlivingSubagents();
              yield* Ref.set(lastTurnRoute, null);
              return carryover;
            }),
          );
          yield* terminalizeCarryoverSubagents(previousCarryover, "failed");
        });
        const handleRuntimeTerminationAtGeneration = (runtimeGeneration: number) =>
          runRuntimeCallbackAtGeneration(
            runtimeGeneration,
            Effect.gen(function* () {
              yield* requireRuntimeRestart;
              if (!followsAgentWorkState) {
                // An open prompt fails with its transport. A turn that still depends on the
                // runtime after prompt settlement (background work, pending request, continuation,
                // or pending outcome retry) has no open prompt to fail it.
                const held = yield* Ref.get(activeTurn);
                const wireSettled =
                  held !== null && (yield* Deferred.isDone(held.promptWireSettled));
                const wireSettledDependsOnRuntime =
                  held !== null &&
                  wireSettled &&
                  defersFinalizeForBackgroundWork &&
                  (hasDeferredBackgroundWork(held) ||
                    (yield* Ref.get(pendingRuntimeRequests)).size > 0 ||
                    (yield* Ref.get(runningBackgroundTaskIds)).size > 0);
                const failHeldTurn =
                  held !== null &&
                  !held.finalized &&
                  (held.promptSettled ||
                    wireSettledDependsOnRuntime ||
                    (acpIsProviderContinuationMessage(held.input.message) &&
                      held.promptSequence === 0) ||
                    held.outcomeRetryPendingSequence === held.promptSequence);
                if (failHeldTurn) {
                  // Releasing the request hold below would let a sleeping deferred finalize
                  // complete this turn before it is failed, so stale that timer first.
                  held.backgroundFinalizeGeneration += 1;
                }
                yield* clearTerminatedBackgroundWork();
                if (!failHeldTurn) return;
                yield* failHeldTurnOnRuntimeExit(held);
                return;
              }
              agentWork = { sessionUpdate: "state_update", state: "idle", stopReason: "error" };
              for (const child of nativeChildren.values()) {
                if (child.status !== "running") continue;
                child.status = "failed";
                child.result = null;
              }
              for (const child of nativeChildren.values()) {
                if (
                  child.subagent === undefined ||
                  acpSubagentStatusIsTerminal(child.subagent.task.status)
                )
                  continue;
                child.result = null;
                yield* publishNativeChildStatus(child, "failed");
              }
              yield* clearTerminatedBackgroundWork();
              const context = yield* Ref.get(activeTurn);
              if (context !== null) {
                if (!context.finalized && !context.interrupted) {
                  yield* terminalizeOpenForegroundTools(context, "failed");
                  yield* terminalizeOpenSubagents(context, "failed");
                }
                yield* finalizeTurn(
                  context,
                  "failed",
                  makeProviderFailure({ class: "transport_error" }),
                );
              }
            }),
          ).pipe(Effect.asVoid);
        // A tool-call notification that was dropped may have named a path, so the calls it
        // could describe are recorded before the next message is read.
        const noteUndecodableNotification = Effect.fn("AcpAdapterV2.noteUndecodableNotification")(
          function* (method: string, payload: unknown) {
            const unread = unreadToolCallUpdate(method, payload);
            if (unread === undefined) return;
            const fromRootSession =
              unread.sessionId === undefined ||
              unread.sessionId === (yield* Ref.get(activeSessionId));
            unreadToolCalls.add(
              unread,
              fromRootSession ? ((yield* Ref.get(activeTurn))?.tools.keys() ?? []) : [],
            );
          },
        );
        const makeRuntimeInput = (
          runtimeGeneration: number,
          agentRequests: Set<string>,
          mcpContext: AcpMcpContext,
          resumeSessionId?: string,
          onTermination: AcpAdapterV2RuntimeInput["onTermination"] = () =>
            handleRuntimeTerminationAtGeneration(runtimeGeneration),
        ): AcpAdapterV2RuntimeInput => {
          return {
            cwd: input.runtimePolicy.cwd ?? process.cwd(),
            runtimePolicy: input.runtimePolicy,
            ...(input.runtimePolicy.workspace === undefined
              ? {}
              : { extraRoots: input.runtimePolicy.workspace.extraRoots }),
            mcpServers: mcpContext.servers,
            acpMcpServers: mcpContext.acpServers,
            httpMcpServers: mcpContext.httpServers,
            ...(mcpContext.processEnvironment === undefined
              ? {}
              : { processEnvironment: mcpContext.processEnvironment }),
            ...(resumeSessionId === undefined ? {} : { resumeSessionId }),
            interruptPromptOnCancel: flavor.interruptPromptOnCancel ?? false,
            clientCapabilities: {
              fs: {
                readTextFile: flavor.clientFileSystem !== undefined,
                writeTextFile: flavor.clientFileSystem?.writeTextFile !== undefined,
              },
              terminal: clientTerminals !== undefined,
              elicitation: { form: {}, ...(flavor.onUrlElicitation ? { url: {} } : {}) },
              ...(flavor.clientCapabilitiesMeta ? { _meta: flavor.clientCapabilitiesMeta } : {}),
            },
            clientInfo: { name: "t3-code", version: "0.0.0" },
            onTermination: (error) =>
              Effect.sync(() => agentRequests.clear()).pipe(Effect.andThen(onTermination(error))),
            ...(promptInactivityTimeoutMillis === undefined
              ? {}
              : {
                  onIncomingRequest: (requestId: string) =>
                    Effect.sync(() => {
                      agentRequests.add(requestId);
                    }),
                }),
            onUndecodableNotification: noteUndecodableNotification,
            onOutgoingResponseFailure: (requestId, error) =>
              Ref.modify(nativeResponseAcknowledgements, (current) => {
                const entry = current.get(requestId);
                if (entry === undefined || entry.generation !== runtimeGeneration) {
                  return [
                    emitNativeResponseLifecycle({
                      type: "late_noop",
                      generation: runtimeGeneration,
                      requestId,
                    }),
                    current,
                  ] as const;
                }
                const updated = new Map(current);
                updated.delete(requestId);
                return [
                  Deferred.fail(entry.acknowledgement, error).pipe(
                    Effect.andThen(
                      emitNativeResponseLifecycle({
                        type: "removed",
                        generation: runtimeGeneration,
                        requestId,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                  updated,
                ] as const;
              }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
            onOutgoingResponse: (requestId) =>
              Ref.modify(nativeResponseAcknowledgements, (current) => {
                const entry = current.get(requestId);
                if (entry === undefined || entry.generation !== runtimeGeneration) {
                  return [
                    emitNativeResponseLifecycle({
                      type: "late_noop",
                      generation: runtimeGeneration,
                      requestId,
                    }),
                    current,
                  ] as const;
                }
                const updated = new Map(current);
                updated.delete(requestId);
                return [
                  Deferred.succeed(entry.acknowledgement, undefined).pipe(
                    Effect.andThen(
                      emitNativeResponseLifecycle({
                        type: "removed",
                        generation: runtimeGeneration,
                        requestId,
                      }),
                    ),
                    Effect.asVoid,
                  ),
                  updated,
                ] as const;
              }).pipe(Effect.flatten, Effect.andThen(closeAgentRequest(agentRequests, requestId))),
            ...(nativeLogging?.requestLogger === undefined
              ? {}
              : { requestLogger: nativeLogging.requestLogger }),
            protocolLogging: nativeLogging?.protocolLogging ?? {
              logIncoming: false,
              logOutgoing: false,
              logger: () => Effect.void,
            },
          };
        };
        let runtimeScope: Scope.Closeable | undefined;
        let runtime!: AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
        yield* Effect.addFinalizer(() =>
          runtimeScope === undefined
            ? Effect.void
            : Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore),
        );

        const resolveItemOrdinal = (context: ActiveAcpTurn, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) return existing;
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const resolveSubagentChildOrdinal = (subagent: ActiveAcpSubagent, nativeItemId: string) => {
          const existing = subagent.childItemOrdinals.get(nativeItemId);
          if (existing !== undefined) return existing;
          const ordinal = subagent.nextChildOrdinal++;
          subagent.childItemOrdinals.set(nativeItemId, ordinal);
          return ordinal;
        };

        const emitProviderRetry = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "running" | "completed" | "interrupted" | "cancelled",
        ) {
          const state = context.providerRetry;
          if (state === undefined) return;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: makeProviderRetryTurnItem({
              driver,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              ...state,
              status,
              updatedAt: yield* DateTime.now,
            }),
          });
          if (status !== "running") context.providerRetry = undefined;
        });

        const reportProviderRetry = Effect.fnUntraced(function* (notice: {
          readonly sessionId: string;
          readonly failure: OrchestrationV2ProviderFailure;
          readonly confirmOnOutcome?: boolean;
        }) {
          const context = yield* Ref.get(activeTurn);
          if (
            context === null ||
            context.finalized ||
            context.interrupted ||
            context.nativeThreadId !== notice.sessionId ||
            (yield* Ref.get(stoppedRunQuarantine))
          )
            return;
          const previous = context.providerRetry;
          context.providerRetry = {
            failure: notice.failure,
            retry: {
              attempt: (previous?.retry.attempt ?? 0) + 1,
              maxAttempts: null,
              retryDelayMs: null,
            },
            startedAt: previous?.startedAt ?? (yield* DateTime.now),
            itemOrdinal:
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`)),
            ...(notice.confirmOnOutcome === true ? { confirmOnOutcome: true } : {}),
          };
          yield* emitProviderRetry(context, "running");
        });

        const lastCapturedProposedPlan = yield* Ref.make<{
          readonly nativeTurnId: string;
          readonly markdown: string;
          readonly planId: OrchestrationV2PlanArtifact["id"];
        } | null>(null);
        const captureProposedPlan = Effect.fnUntraced(function* (input: {
          readonly planMarkdown: string;
        }) {
          const context = yield* Ref.get(activeTurn);
          if (context === null) return;
          const markdown = input.planMarkdown.trim();
          if (markdown.length === 0) return;
          const previous = yield* Ref.get(lastCapturedProposedPlan);
          if (
            previous !== null &&
            previous.nativeTurnId === context.nativeTurnId &&
            previous.markdown === markdown
          ) {
            return;
          }
          const nativeItemId = `${context.nativeTurnId}:proposed-plan`;
          const planId =
            previous !== null && previous.nativeTurnId === context.nativeTurnId
              ? previous.planId
              : yield* idAllocator.allocate
                  .plan({
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    driver,
                  })
                  .pipe(Effect.orDie);
          yield* Ref.set(lastCapturedProposedPlan, {
            nativeTurnId: context.nativeTurnId,
            markdown,
            planId,
          });
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId });
          const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
          const nativeItemRef = { driver, nativeId: nativeItemId, strength: "weak" as const };
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              parentNodeId: context.input.rootNodeId,
              rootNodeId: context.input.rootNodeId,
              kind: "plan",
              status: "completed",
              countsForRun: false,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: context.startedAt,
              completedAt: now,
            },
          });
          yield* emitProviderEvent({
            type: "plan.updated",
            driver,
            plan: {
              id: planId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              kind: "proposed_plan",
              status: "completed",
              markdown,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status: "completed",
              title: null,
              startedAt: context.startedAt,
              completedAt: now,
              updatedAt: now,
              type: "proposed_plan",
              planId,
              markdown,
              streaming: false,
            },
          });
        });
        const lastProposedPlanMarkdown = Effect.gen(function* () {
          const context = yield* Ref.get(activeTurn);
          const previous = yield* Ref.get(lastCapturedProposedPlan);
          return context !== null && previous?.nativeTurnId === context.nativeTurnId
            ? previous.markdown
            : undefined;
        });

        const rememberSnapshotMessage = (message: OrchestrationV2ConversationMessage) =>
          Ref.update(snapshot, (current) => {
            const key = String(message.id);
            if (!current.messages.has(key)) current.order.push(key);
            current.messages.set(key, message);
            return current;
          });

        const textStreamFor = (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ): ActiveTextStream =>
          kind === "user"
            ? context.user
            : kind === "assistant"
              ? context.assistant
              : context.reasoning;

        const textEmissionPermit = yield* Semaphore.make(1);
        /**
         * Emits the stream's current segment. A `flushOf` call is a delayed
         * flush: it emits only while that segment is still current and has
         * unsent text. The permit keeps a flush from landing after the
         * segment's completed snapshot.
         */
        const emitTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          completed: boolean,
          flushOf?: ActiveTextSegment,
        ) {
          const segment = textStreamFor(context, kind).current;
          if (segment === null) return;
          if (flushOf !== undefined && (segment !== flushOf || !segment.dirty)) return;
          yield* writeTextSegment(context, kind, segment, completed);
        }, textEmissionPermit.withPermit);

        const writeTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          segment: ActiveTextSegment,
          completed: boolean,
        ) {
          // The node carries no text, so it changes only when the segment
          // opens and when it completes.
          const emitsNode = completed || !segment.emitted;
          segment.emitted = true;
          segment.dirty = false;
          // Read the text in the same step that clears `dirty`. Chunks keep
          // appending while this emission yields; each one marks the segment
          // dirty again and reaches the next flush or the close.
          const text = segment.text;
          const now = yield* DateTime.now;
          const ordinal = yield* resolveItemOrdinal(context, segment.nativeItemId);
          const nodeId = providerNodeId(segment.nativeItemId);
          const turnItemId = providerTurnItemId(segment.nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: segment.nativeItemId,
            strength: "weak" as const,
          };
          if (kind !== "user" && emitsNode) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver,
              node: {
                id: nodeId,
                threadId: context.input.threadId,
                runId: context.input.runId,
                parentNodeId: context.input.rootNodeId,
                rootNodeId: context.input.rootNodeId,
                kind: kind === "assistant" ? "assistant_message" : "reasoning",
                status: completed ? "completed" : "running",
                countsForRun: false,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: segment.startedAt,
                completedAt: completed ? now : null,
              },
            });
          }
          if (kind !== "reasoning") {
            const messageId = providerMessageId(segment.nativeItemId);
            const messageNodeId = kind === "user" ? context.input.rootNodeId : nodeId;
            const message: OrchestrationV2ConversationMessage = {
              createdBy: kind === "user" ? "user" : "agent",
              creationSource: "provider",
              id: messageId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: messageNodeId,
              role: kind,
              text,
              attachments: [],
              streaming: !completed,
              createdAt: segment.startedAt,
              updatedAt: now,
            };
            yield* emitProviderEvent({ type: "message.updated", driver, message });
            yield* emitProviderEvent(
              kind === "user"
                ? {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      createdBy: "user",
                      creationSource: "provider",
                      id: turnItemId,
                      threadId: context.input.threadId,
                      runId: context.input.runId,
                      nodeId: messageNodeId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      nativeItemRef,
                      parentItemId: null,
                      ordinal,
                      status: completed ? "completed" : "running",
                      title: null,
                      startedAt: segment.startedAt,
                      completedAt: completed ? now : null,
                      updatedAt: now,
                      type: "user_message",
                      messageId,
                      inputIntent: "turn_start",
                      text,
                      attachments: [],
                    },
                  }
                : {
                    type: "turn_item.updated",
                    driver,
                    turnItem: {
                      id: turnItemId,
                      threadId: context.input.threadId,
                      runId: context.input.runId,
                      nodeId,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      nativeItemRef,
                      parentItemId: null,
                      ordinal,
                      status: completed ? "completed" : "running",
                      title: null,
                      startedAt: segment.startedAt,
                      completedAt: completed ? now : null,
                      updatedAt: now,
                      type: "assistant_message",
                      ...(segment.finalAnswer === true ? { phase: "final_answer" as const } : {}),
                      messageId,
                      text,
                      streaming: !completed,
                    },
                  },
            );
            if (completed) yield* rememberSnapshotMessage(message);
            return;
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: segment.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              type: "reasoning",
              text,
              streaming: !completed,
            },
          });
        });

        /**
         * Publishes a text change. A segment's first text emits at once so
         * live output starts immediately; later changes coalesce into one
         * snapshot per ACP_TEXT_FLUSH_INTERVAL. Closing the segment emits its
         * final text and makes a pending flush a no-op.
         */
        const publishTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ) {
          const segment = textStreamFor(context, kind).current;
          if (segment === null) return;
          if (!segment.emitted) return yield* emitTextSegment(context, kind, false);
          if (segment.dirty) return;
          segment.dirty = true;
          yield* emitTextSegment(context, kind, false, segment).pipe(
            Effect.delay(ACP_TEXT_FLUSH_INTERVAL),
            Effect.forkIn(sessionScope),
          );
        });

        const closeTextStream = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
        ) {
          const stream = textStreamFor(context, kind);
          const segment = stream.current;
          if (segment === null) return;
          yield* emitTextSegment(context, kind, true);
          if (segment.sourceMessageId !== null) {
            stream.closedNamedSegments.set(segment.sourceMessageId, segment);
          }
          if (kind === "assistant") {
            const closing = context.closingAssistantSegments;
            const reopened = closing.findIndex(
              (closed) => closed.nativeItemId === segment.nativeItemId,
            );
            if (reopened !== -1) closing.splice(reopened, 1);
            closing.push(segment);
          }
          stream.current = null;
        });

        const markAssistantSegmentFinal = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          segment: ActiveTextSegment,
        ) {
          if (segment.finalAnswer === true) return;
          segment.finalAnswer = true;
          yield* textEmissionPermit.withPermit(
            writeTextSegment(context, "assistant", segment, true),
          );
        });

        const lastAssistantReply = (context: ActiveAcpTurn): ActiveTextSegment | null =>
          context.assistant.current ?? context.closingAssistantSegments.at(-1) ?? null;

        const closeTextStreams = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          yield* closeTextStream(context, "user");
          yield* closeTextStream(context, "reasoning");
          yield* closeTextStream(context, "assistant");
        });

        const finalizePreSteerReply = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          segment: ActiveTextSegment,
        ) {
          const hasText = segment.text.trim().length > 0;
          if (hasText && context.assistant.current === segment) {
            segment.finalAnswer = true;
          }
          yield* closeTextStreams(context);
          if (hasText) {
            yield* markAssistantSegmentFinal(context, segment);
          }
        });

        const emitSteerStatus = (
          context: ActiveAcpTurn,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        const emitPendingSteer = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          steer: PendingPromptSteer,
        ) {
          if (steer.pendingEmitted) return;
          steer.pendingEmitted = true;
          yield* emitSteerStatus(context, steer.messageId, "pending");
        });

        const settlePendingPromptSteers = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          settledStatus: "completed" | "interrupted" | "failed" | "cancelled",
        ) {
          context.completedPreSteerReply = null;
          for (const steer of context.pendingPromptSteers.splice(0)) {
            const everDispatched = yield* Deferred.isDone(steer.dispatched);
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            if (settledStatus === "completed" && inFlight) {
              if (steer.pendingEmitted) {
                yield* emitSteerStatus(context, steer.messageId, "completed");
              }
              continue;
            }
            // Interrupted, failed, cancelled, or unaccepted: leave pending so orchestration
            // either reports delivery unconfirmed on Stop or requeues the unread steer.
            if (everDispatched) yield* emitPendingSteer(context, steer);
          }
        });

        const releaseDeferredPromptSteers = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const preSteerReply = context.completedPreSteerReply;
          if (preSteerReply === null) return;
          context.completedPreSteerReply = null;
          const ready: Array<PendingPromptSteer> = [];
          const remaining: Array<PendingPromptSteer> = [];
          for (const steer of context.pendingPromptSteers) {
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            (inFlight ? ready : remaining).push(steer);
          }
          if (ready.length === 0) return;
          context.pendingPromptSteers.splice(0, context.pendingPromptSteers.length, ...remaining);
          yield* finalizePreSteerReply(context, preSteerReply);
          for (const steer of ready) {
            yield* emitPendingSteer(context, steer);
            steer.released = true;
            yield* emitSteerStatus(context, steer.messageId, "completed", true);
          }
        });

        const clearFailedPreSteerPrompt = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const guard = context.failedPreSteerPrompt;
          if (guard === null) return;
          context.failedPreSteerPrompt = null;
          yield* closeTextStreams(context);
          if (guard.tentative === true) {
            if (context.closingAssistantSegments.length > 0) {
              context.tentativeFailedReplyClosed = true;
            }
            return;
          }
          context.tentativeFailedReplyClosed = false;
          context.closingAssistantSegments.length = 0;
          context.completedPreSteerReply = null;
        });

        const applySteerBoundaryUpdate = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const boundary = context.steerBoundary;
          if (boundary === undefined) return;
          const update = notification.update;
          const isKnownToolCall =
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            context.tools.has(update.toolCallId);
          const action = boundary.onSessionUpdate({
            notification,
            ingestsOutput: acpRootSessionUpdateIngestsOutput(notification),
            hasPendingSteers: context.pendingPromptSteers.length > 0,
            hasCompletedPreSteerReply: context.completedPreSteerReply !== null,
            isKnownToolCall,
          });
          if (action === "mark_reply_complete") {
            if (context.failedPreSteerPrompt !== null) {
              yield* clearFailedPreSteerPrompt(context);
            } else if (!context.tentativeFailedReplyClosed) {
              const reply = lastAssistantReply(context);
              if (reply !== null && reply.text.trim().length > 0) {
                context.completedPreSteerReply = reply;
              }
            }
          } else if (action === "release_deferred") {
            yield* releaseDeferredPromptSteers(context);
          }
        });

        const applySteerBoundaryPermissionRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          request: EffectAcpSchema.RequestPermissionRequest,
        ) {
          const boundary = context.steerBoundary;
          if (boundary?.onPermissionRequest === undefined) return;
          if (context.finalized || request.sessionId !== context.nativeThreadId) return;
          const action = boundary.onPermissionRequest({
            request,
            hasPendingSteers: context.pendingPromptSteers.length > 0,
            hasCompletedPreSteerReply: context.completedPreSteerReply !== null,
            isKnownToolCall: context.tools.has(request.toolCall.toolCallId),
          });
          if (action === "release_deferred") {
            yield* releaseDeferredPromptSteers(context);
          }
        });

        const applySteerBoundaryUserInputRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ) {
          const boundary = context.steerBoundary;
          if (boundary?.onUserInputRequest === undefined || context.finalized) return;
          const action = boundary.onUserInputRequest({
            hasPendingSteers: context.pendingPromptSteers.length > 0,
            hasCompletedPreSteerReply: context.completedPreSteerReply !== null,
          });
          if (action === "release_deferred") {
            yield* releaseDeferredPromptSteers(context);
          }
        });

        // A reply the agent continues past without a tool call (e.g. after a Stop hook) is
        // still an answer, except short pre-reasoning narration superseded by a full final reply.
        const markClosingAssistantSegments = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const lastTextLength = context.closingAssistantSegments.at(-1)?.text.trim().length ?? 0;
          for (const segment of context.closingAssistantSegments.slice(0, -1)) {
            if (segment.finalAnswer === true) continue;
            const trimmed = segment.text.trim();
            if (trimmed.length === 0) continue;
            if (
              trimmed.length < 180 &&
              lastTextLength > trimmed.length * 2 &&
              looksLikeInterimNarration(trimmed)
            ) {
              continue;
            }
            yield* markAssistantSegmentFinal(context, segment);
          }
        });

        const closeTextStreamsForNewTool = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          for (const kind of ["assistant", "reasoning"] as const) {
            const segment = textStreamFor(context, kind).current;
            if (
              segment?.sourceMessageId == null &&
              !acpUnnamedTextEndsInsideCode(segment?.text ?? "")
            ) {
              yield* closeTextStream(context, kind);
            }
          }
          yield* closeTextStream(context, "user");
          context.closingAssistantSegments.length = 0;
        });

        const openTextSegment = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          sourceMessageId: string | null,
        ) {
          if (kind === "assistant" && context.tentativeFailedReplyClosed) {
            context.tentativeFailedReplyClosed = false;
            context.closingAssistantSegments.length = 0;
            context.completedPreSteerReply = null;
          }
          const stream = textStreamFor(context, kind);
          const closed =
            sourceMessageId === null ? undefined : stream.closedNamedSegments.get(sourceMessageId);
          // A new object, so a flush scheduled before the close stays a no-op.
          const segment: ActiveTextSegment =
            closed === undefined
              ? {
                  nativeItemId:
                    sourceMessageId === null
                      ? `${context.nativeTurnId}:${kind}:${stream.nextSegment}`
                      : `${context.nativeTurnId}:${kind}:message:${sourceMessageId}`,
                  startedAt: yield* DateTime.now,
                  sourceMessageId,
                  text: "",
                  emitted: false,
                  dirty: false,
                }
              : { ...closed, emitted: false, dirty: false };
          if (closed === undefined) stream.nextSegment += 1;
          stream.current = segment;
          return segment;
        });

        const appendText = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          text: string,
          messageId?: string | null,
        ) {
          if (text.length === 0) return;
          for (const other of ["user", "reasoning", "assistant"] as const) {
            if (other !== kind) yield* closeTextStream(context, other);
          }
          const stream = textStreamFor(context, kind);
          const sourceMessageId = messageId || null;
          if (
            stream.current !== null &&
            sourceMessageId !== null &&
            stream.current.sourceMessageId !== null &&
            stream.current.sourceMessageId !== sourceMessageId
          ) {
            yield* closeTextStream(context, kind);
          }
          let segment = stream.current;
          if (segment === null) {
            segment = yield* openTextSegment(context, kind, sourceMessageId);
          } else if (segment.sourceMessageId === null && sourceMessageId !== null) {
            // Agents may omit the first messageId; retain projected identity until the first later id.
            segment.sourceMessageId = sourceMessageId;
          }
          segment.text += text;
          yield* publishTextSegment(context, kind);
        });

        const replaceText = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          kind: "user" | "assistant" | "reasoning",
          text: string,
          messageId: string,
        ) {
          for (const other of ["user", "reasoning", "assistant"] as const) {
            if (other !== kind) yield* closeTextStream(context, other);
          }
          let segment = textStreamFor(context, kind).current;
          if (segment?.sourceMessageId !== messageId) {
            yield* closeTextStream(context, kind);
            segment = yield* openTextSegment(context, kind, messageId);
          }
          segment.text = text;
          yield* publishTextSegment(context, kind);
        });

        const emitSubagentAssistant = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          text: string,
          mode: "append" | "replace" = "append",
          messageId?: string | null,
        ) {
          if (text.length === 0 && mode === "append") return;
          const nativeItemId = `${subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id}:message:${messageId ?? "result"}`;
          const previous = subagent.assistantMessages.get(nativeItemId);
          const messageText = mode === "replace" ? text : `${previous ?? ""}${text}`;
          subagent.assistantMessages.set(nativeItemId, messageText);
          subagent.assistantText = messageText;
          if (mode === "append" && previous !== undefined) {
            if (subagent.pendingAssistantMessages.has(nativeItemId)) return;
            subagent.pendingAssistantMessages.add(nativeItemId);
            yield* writeSubagentAssistant(subagent, nativeItemId, true).pipe(
              Effect.delay(ACP_SUBAGENT_TEXT_FLUSH_INTERVAL),
              Effect.forkIn(sessionScope),
            );
            return;
          }
          subagent.pendingAssistantMessages.delete(nativeItemId);
          yield* writeSubagentAssistant(subagent, nativeItemId, false);
        });

        // Reads the pending set under the permit, so it also waits for a write in progress.
        const flushPendingSubagentAssistant = (subagent: ActiveAcpSubagent) =>
          Effect.suspend(() =>
            Effect.forEach(
              [...subagent.pendingAssistantMessages],
              (nativeItemId) => writeSubagentAssistantUnlocked(subagent, nativeItemId, true),
              { discard: true },
            ),
          );

        const flushSubagentAssistant = (subagent: ActiveAcpSubagent) =>
          textEmissionPermit.withPermit(flushPendingSubagentAssistant(subagent));

        const writeSubagentAssistant = (
          subagent: ActiveAcpSubagent,
          nativeItemId: string,
          onlyIfPending: boolean,
        ) =>
          textEmissionPermit.withPermit(
            writeSubagentAssistantUnlocked(subagent, nativeItemId, onlyIfPending),
          );

        const writeSubagentAssistantUnlocked = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          nativeItemId: string,
          onlyIfPending: boolean,
        ) {
          if (onlyIfPending && !subagent.pendingAssistantMessages.delete(nativeItemId)) return;
          const text = subagent.assistantMessages.get(nativeItemId);
          if (text === undefined) return;
          const now = yield* DateTime.now;
          const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
          const artifacts = makeSubagentConversationArtifacts({
            messageId: providerMessageId(nativeItemId),
            turnItemId: providerTurnItemId(nativeItemId),
            threadId: subagent.childThreadId,
            rootNodeId: subagent.childRootNodeId,
            providerThreadId: subagent.task.providerThreadId,
            providerTurnId: null,
            nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
            role: "assistant",
            text,
            ordinal,
            now,
          });
          yield* emitProviderEvent({ type: "message.updated", driver, message: artifacts.message });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: artifacts.turnItem,
          });
        });

        const projectSubagentNotification = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          notification: EffectAcpSchema.SessionNotification,
          owner?: ActiveAcpTurn,
        ) {
          const update = notification.update;
          if (update.sessionUpdate === "agent_message_chunk") {
            const text = acpContentBlockDisplayText(update.content);
            if (text !== undefined) {
              yield* emitSubagentAssistant(subagent, text, "append", update.messageId);
            }
          } else if (update.sessionUpdate === "tool_call_content_chunk") {
            yield* projectSubagentTool(subagent, notification.sessionId, update, undefined, owner);
          } else if (update.sessionUpdate === "agent_message") {
            if (update.content === undefined) return;
            const text = (update.content ?? [])
              .flatMap((content) => {
                const display = acpContentBlockDisplayText(content);
                return display === undefined ? [] : [display];
              })
              .join("\n");
            yield* emitSubagentAssistant(subagent, text, "replace", update.messageId);
          }
        });

        const projectSubagentTool = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          sessionId: string,
          toolCall:
            | AcpToolCallState
            | Extract<EffectAcpSchema.SessionUpdate, { sessionUpdate: "tool_call_content_chunk" }>,
          projectedStatus?: ProjectedToolStatus,
          owner?: ActiveAcpTurn,
        ) {
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const key =
            sessionId === subagent.childSessionId
              ? `${nativeTaskId}:tool:${toolCall.toolCallId}`
              : `${nativeTaskId}:session:${sessionId}:tool:${toolCall.toolCallId}`;
          const context = subagent.toolState;
          const rootSessionId = yield* Ref.get(activeSessionId);
          subagent.toolSessionIds.set(key, sessionId);
          const previous = context.tools.get(key);
          if ("sessionUpdate" in toolCall) {
            if (toolCall.content.type !== "content") return;
            const text = acpContentBlockDisplayText(toolCall.content.content);
            if (text === undefined || text.length === 0) return;
            toolCall = {
              toolCallId: toolCall.toolCallId,
              data: { content: appendToolContentText(previous?.data.content, text) },
            };
          }
          const merged = mergeToolCallState(previous, toolCall);
          projectedStatus ??= owner === undefined ? undefined : stoppedToolStatus(owner, merged);
          if (merged.status !== "failed") subagent.interruptedToolIds.delete(key);
          if (projectedStatus === "interrupted") subagent.interruptedToolIds.add(key);
          if (merged.status === "failed" && subagent.interruptedToolIds.has(key))
            projectedStatus = "interrupted";
          context.tools.set(key, merged);
          if (
            projectedStatus === undefined &&
            !shouldPersistToolUpdate(context, key, previous, merged, merged.status)
          )
            return;
          const mcpIdentity = extractMcpToolCallIdentity(merged, {
            embeddedTerminalCommands: [
              ...embeddedTerminalCommands(sessionId, toolCall.toolCallId),
              ...(rootSessionId === null
                ? []
                : embeddedTerminalCommands(rootSessionId, toolCall.toolCallId)),
            ],
          });
          const now = yield* DateTime.now;
          const status = projectedStatus ?? toolStatus(merged.status);
          const startedAt = context.toolStartedAt.get(key) ?? now;
          context.toolStartedAt.set(key, startedAt);
          const ordinal = resolveSubagentChildOrdinal(subagent, key);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: providerTurnItemId(key),
              threadId: subagent.childThreadId,
              runId: null,
              nodeId: subagent.childRootNodeId,
              providerThreadId: subagent.task.providerThreadId,
              providerTurnId: null,
              nativeItemRef: { driver, nativeId: key, strength: "strong" },
              parentItemId: null,
              ordinal,
              status,
              title: merged.title ?? merged.kind ?? "Tool",
              startedAt,
              completedAt: completedAtForStatus(status, now),
              updatedAt: now,
              type: "dynamic_tool",
              ...(mcpIdentity === undefined
                ? {}
                : mcpToolPresentation({
                    serverName: mcpIdentity.server,
                    toolName: mcpIdentity.tool,
                    source: unknownRecord(
                      (
                        unknownRecord(unknownRecord(merged.data.rawOutput)?.result) ??
                        unknownRecord(merged.data.rawOutput)
                      )?._meta,
                    )?.source,
                  })),
              toolName:
                mcpIdentity === undefined
                  ? (merged.title ?? merged.kind ?? "Tool")
                  : `${mcpIdentity.server}.${mcpIdentity.tool}`,
              input: merged.data.rawInput ?? null,
              output: merged.data.rawOutput ?? merged.data.content ?? null,
            },
          });
        });

        const terminalizeSubagentTools = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
          for (const [key, tool] of subagent.toolState.tools) {
            if (
              toolStatus(tool.status) !== "running" &&
              toolStatus(tool.status) !== "pending" &&
              toolStatus(tool.status) !== "waiting"
            )
              continue;
            const sessionId = subagent.toolSessionIds.get(key);
            if (sessionId !== undefined)
              yield* projectSubagentTool(
                subagent,
                sessionId,
                { ...tool, status: "failed" },
                "interrupted",
              );
          }
        });

        const projectSubagentTranscriptEntry = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          entry: AcpSubagentTranscriptEntry,
        ) {
          const fingerprint = acpSubagentTranscriptEntryFingerprint(entry);
          if (subagent.transcriptEntryFingerprints.get(entry.itemId) === fingerprint) {
            return false;
          }
          subagent.transcriptEntryFingerprints.set(entry.itemId, fingerprint);
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const nativeItemId = `${subagent.rootSessionId}:${nativeTaskId}:transcript:${entry.itemId}`;
          const now = yield* DateTime.now;
          const startedAt =
            subagent.transcriptStartedAt.get(entry.itemId) ?? entry.createdAt ?? now;
          subagent.transcriptStartedAt.set(entry.itemId, startedAt);
          const ordinal = resolveSubagentChildOrdinal(subagent, nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: nativeItemId,
            strength: "strong" as const,
          };

          switch (entry.kind) {
            case "reasoning": {
              if (entry.status === "running") {
                subagent.transcriptOpenEntries.set(entry.itemId, entry);
              } else {
                subagent.transcriptOpenEntries.delete(entry.itemId);
              }
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  runId: null,
                  nodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef,
                  parentItemId: null,
                  ordinal,
                  status: entry.status,
                  title: entry.title ?? "Thinking",
                  startedAt,
                  completedAt: entry.status === "completed" ? now : null,
                  updatedAt: now,
                  type: "reasoning",
                  text: entry.text,
                  streaming: entry.status === "running",
                },
              });
              return true;
            }
            case "assistant_message": {
              const artifacts = makeSubagentConversationArtifacts({
                messageId: providerMessageId(nativeItemId),
                turnItemId: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                rootNodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                role: "assistant",
                text: entry.text,
                ordinal,
                now: entry.createdAt ?? now,
              });
              subagent.assistantMessages.set(nativeItemId, entry.text);
              subagent.assistantText = entry.text;
              yield* emitProviderEvent({
                type: "message.updated",
                driver,
                message: artifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: artifacts.turnItem,
              });
              return true;
            }
            case "user_message": {
              const artifacts = makeSubagentConversationArtifacts({
                senderThreadId: subagent.task.threadId,
                messageId: providerMessageId(nativeItemId),
                turnItemId: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                rootNodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                role: "user",
                text: entry.text,
                ordinal,
                now: entry.createdAt ?? now,
              });
              yield* emitProviderEvent({
                type: "message.updated",
                driver,
                message: artifacts.message,
              });
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: artifacts.turnItem,
              });
              return true;
            }
            case "error": {
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  runId: null,
                  nodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef,
                  parentItemId: null,
                  ordinal,
                  status: "failed",
                  title: null,
                  startedAt,
                  completedAt: now,
                  updatedAt: now,
                  type: "error",
                  failure: makeProviderFailure({
                    class: "provider_error",
                    message: entry.message,
                  }),
                },
              });
              return true;
            }
            case "tool": {
              const toolCall = entry.toolCall;
              const status = entry.projectedStatus ?? toolStatus(toolCall.status);
              if (status === "running" || status === "pending" || status === "waiting") {
                subagent.transcriptOpenEntries.set(entry.itemId, entry);
              } else {
                subagent.transcriptOpenEntries.delete(entry.itemId);
              }
              const completedAt = completedAtForStatus(status, now);
              const title = toolCall.title ?? null;
              const base = {
                id: providerTurnItemId(nativeItemId),
                threadId: subagent.childThreadId,
                runId: null,
                nodeId: subagent.childRootNodeId,
                providerThreadId: subagent.task.providerThreadId,
                providerTurnId: null,
                nativeItemRef,
                parentItemId: null,
                ordinal,
                status,
                title,
                startedAt,
                completedAt,
                updatedAt: now,
              } as const;
              const rawInput = toolCall.data.rawInput;
              const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
              const changes = structuredFileChanges(toolCall);
              const path = changes[0]?.path ?? pathFromToolCall(toolCall);
              const diffText =
                acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
              const rawInputRecord = unknownRecord(rawInput);
              const inputVariant =
                typeof rawInputRecord?.variant === "string"
                  ? rawInputRecord.variant.trim().toLowerCase()
                  : "";
              const rawOutputRecord = unknownRecord(rawOutput);
              const outputCommand =
                typeof rawOutputRecord?.command === "string" &&
                rawOutputRecord.command.trim().length > 0
                  ? rawOutputRecord.command.trim()
                  : undefined;
              const monitorCommand =
                (typeof rawInputRecord?.command === "string" &&
                rawInputRecord.command.trim().length > 0
                  ? rawInputRecord.command.trim()
                  : undefined) ?? outputCommand;
              const outputIsBashResult =
                typeof rawOutputRecord?.type === "string" &&
                rawOutputRecord.type.trim().toLowerCase() === "bash" &&
                commandExitCode(rawOutput) !== undefined;
              const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
              const mcpIdentity = extractMcpToolCallIdentity(toolCall);
              const turnItem: OrchestrationV2TurnItem =
                mcpIdentity !== undefined
                  ? {
                      ...base,
                      ...mcpToolPresentation({
                        serverName: mcpIdentity.server,
                        toolName: mcpIdentity.tool,
                        source: unknownRecord(
                          (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                        )?.source,
                      }),
                      type: "dynamic_tool",
                      toolName: `${mcpIdentity.server}.${mcpIdentity.tool}`,
                      input:
                        mcpIdentity.input ??
                        unknownRecord(rawInputRecord?.arguments) ??
                        rawInputRecord ??
                        {},
                      ...(rawOutput === undefined
                        ? {}
                        : { output: acpMcpToolCallOutput(rawOutput) }),
                    }
                  : buildAcpStandardToolTurnItem({
                      base,
                      toolCall,
                      status,
                      title,
                      rawInput,
                      rawInputRecord,
                      rawOutput,
                      changes,
                      path,
                      diffText,
                      monitorCommand,
                      projectAsCommandExecution,
                      inputVariant,
                    });
              yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
              return true;
            }
          }
        });

        const subagentSiblings = Effect.fnUntraced(function* (subagent: ActiveAcpSubagent) {
          const selfNativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          const active = yield* Ref.get(activeTurn);
          const carryover = yield* Ref.get(carryoverSubagents);
          const pool = [
            ...(active?.subagents.values() ?? []),
            ...(carryover?.subagents ?? []),
            ...(idleOutlivingSubagents.get(subagent.rootSessionId)?.values() ?? []),
          ];
          const seen = new Set<string>([selfNativeId]);
          const siblings: Array<{
            readonly nativeTaskId: string;
            readonly title: string | null;
            readonly prompt: string;
          }> = [];
          for (const candidate of pool) {
            if (candidate.rootSessionId !== subagent.rootSessionId) continue;
            const nativeTaskId =
              candidate.task.nativeTaskRef?.nativeId ?? String(candidate.task.id);
            if (seen.has(nativeTaskId)) continue;
            seen.add(nativeTaskId);
            siblings.push({
              nativeTaskId,
              title: candidate.task.title,
              prompt: candidate.task.prompt,
            });
          }
          return siblings;
        });

        const settleOpenSubagentTranscriptEntries = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          seenIds?: ReadonlySet<string>,
          stop?: Deferred.Deferred<void>,
        ) {
          if (subagent.transcriptOpenEntries.size === 0) return false;
          let changed = false;
          for (const [itemId, openEntry] of Array.from(subagent.transcriptOpenEntries)) {
            if (stop !== undefined && (yield* Deferred.isDone(stop))) return changed;
            if (seenIds?.has(itemId) === true) continue;
            const settled: AcpSubagentTranscriptEntry =
              openEntry.kind === "reasoning"
                ? { ...openEntry, status: "completed" }
                : openEntry.kind === "tool"
                  ? {
                      ...openEntry,
                      toolCall: { ...openEntry.toolCall, status: "failed" },
                      projectedStatus: "interrupted",
                    }
                  : openEntry;
            if (yield* projectSubagentTranscriptEntry(subagent, settled)) {
              changed = true;
            }
            subagent.transcriptOpenEntries.delete(itemId);
          }
          return changed;
        });

        const drainSubagentTranscript = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          finalize: boolean,
          stop?: Deferred.Deferred<void>,
          remainingBudget?: Effect.Effect<Duration.Duration | undefined>,
        ) {
          const readTranscript = flavor.readSubagentTranscript;
          if (readTranscript === undefined) return false;
          const runDrain = Effect.gen(function* () {
            if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
            const readTimeout =
              remainingBudget === undefined ? PROMPT_OUTCOME_CHECK_TIMEOUT : yield* remainingBudget;
            if (readTimeout === undefined) {
              return finalize
                ? yield* settleOpenSubagentTranscriptEntries(subagent, undefined, stop)
                : false;
            }
            const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            const siblings = yield* subagentSiblings(subagent);
            const { entries, model } = yield* Effect.interruptible(
              readTranscript({
                sessionId: subagent.rootSessionId,
                nativeTaskId,
                childSessionId: subagent.childSessionId,
                launch: { title: subagent.task.title, prompt: subagent.task.prompt },
                siblings,
                finalize,
              }).pipe(Effect.timeout(readTimeout)),
            ).pipe(Effect.catchCause(() => Effect.succeed({ entries: [], model: undefined })));
            if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
            if (model !== undefined && model !== subagent.task.model) {
              subagent.task = { ...subagent.task, model, updatedAt: yield* DateTime.now };
              yield* emitProviderEvent({
                type: "subagent.updated",
                driver,
                subagent: subagent.task,
              });
            }
            let changed = false;
            const seenIds = new Set<string>();
            for (const entry of entries) {
              if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
              seenIds.add(entry.itemId);
              if (yield* projectSubagentTranscriptEntry(subagent, entry)) {
                changed = true;
                subagent.transcriptExecutionEntryIds.add(entry.itemId);
              }
              if (subagent.transcriptExecutionEntryIds.has(entry.itemId)) {
                subagent.lastTranscriptEntryKinds.set(entry.childKey ?? "", entry.kind);
              }
            }
            if (finalize && (yield* settleOpenSubagentTranscriptEntries(subagent, seenIds, stop))) {
              changed = true;
            }
            return changed;
          });
          if (remainingBudget === undefined) {
            return yield* subagent.transcriptDrainPermit.withPermit(runDrain);
          }
          return yield* Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              const permitBudget = yield* remainingBudget;
              if (permitBudget === undefined) {
                return finalize
                  ? yield* settleOpenSubagentTranscriptEntries(subagent, undefined, stop)
                  : false;
              }
              const acquired = Option.isSome(
                yield* restore(subagent.transcriptDrainPermit.take(1)).pipe(
                  Effect.timeoutOption(permitBudget),
                ),
              );
              if (!acquired) {
                return finalize
                  ? yield* settleOpenSubagentTranscriptEntries(subagent, undefined, stop)
                  : false;
              }
              return yield* restore(runDrain).pipe(
                Effect.ensuring(subagent.transcriptDrainPermit.release(1)),
              );
            }),
          );
        });

        const stopSubagentTranscriptFollowerWithBudget = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          remainingBudget?: Effect.Effect<Duration.Duration | undefined>,
        ) {
          const stop = subagent.transcriptFollowerStop;
          subagent.transcriptFollowerStop = undefined;
          subagent.transcriptFollowerStarted = false;
          if (stop !== undefined) {
            yield* Deferred.succeed(stop, undefined).pipe(Effect.ignore);
          }
          const trailingStop = subagent.transcriptTrailingDrainStop;
          subagent.transcriptTrailingDrainStop = undefined;
          subagent.transcriptTrailingDrainStarted = false;
          trailingTranscriptDrains.delete(subagent);
          if (trailingStop !== undefined) {
            yield* Deferred.succeed(trailingStop, undefined).pipe(Effect.ignore);
          }
          if (stop !== undefined || trailingStop !== undefined) {
            if (remainingBudget === undefined) {
              yield* subagent.transcriptDrainPermit.withPermit(Effect.void);
            } else {
              const waitBudget = yield* remainingBudget;
              if (waitBudget !== undefined) {
                yield* subagent.transcriptDrainPermit
                  .withPermit(Effect.void)
                  .pipe(Effect.timeoutOption(waitBudget), Effect.asVoid);
              }
            }
          }
        });

        const stopSubagentTranscriptFollower = (subagent: ActiveAcpSubagent) =>
          stopSubagentTranscriptFollowerWithBudget(subagent);

        const stopIdleOutlivingSubagents = Effect.fnUntraced(function* (
          remainingBudget?: Effect.Effect<Duration.Duration | undefined>,
        ) {
          const subagents = new Set<ActiveAcpSubagent>([
            ...[...idleOutlivingSubagents.values()].flatMap((entries) => [...entries.values()]),
            ...trailingTranscriptDrains,
          ]);
          idleOutlivingSubagents.clear();
          yield* Effect.forEach(
            subagents,
            (subagent) => stopSubagentTranscriptFollowerWithBudget(subagent, remainingBudget),
            { discard: true },
          );
        });

        // Starts before the terminal status is emitted, so the run never sees it without this drain pending.
        const startSubagentTrailingTranscriptDrain = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
        ) {
          if (
            flavor.readSubagentTranscript === undefined ||
            subagent.transcriptTrailingDrainStarted ||
            (status !== "idle" && status !== "completed") ||
            subagentTranscriptRepliesSettled(subagent)
          ) {
            return;
          }
          subagent.transcriptTrailingDrainStarted = true;
          trailingTranscriptDrains.add(subagent);
          const stop = yield* Deferred.make<void>();
          subagent.transcriptTrailingDrainStop = stop;
          yield* Effect.gen(function* () {
            for (const pollMs of ACP_SUBAGENT_TRAILING_DRAIN_POLL_MS) {
              const stopped = yield* Deferred.await(stop).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: Duration.millis(pollMs),
                  orElse: () => Effect.succeed(false),
                }),
              );
              if (stopped) break;
              if (subagent.task.status !== "idle" && subagent.task.status !== "completed") break;
              const changed = yield* drainSubagentTranscript(subagent, true, stop);
              if (yield* Deferred.isDone(stop)) break;
              if (changed && subagent.task.result === null && subagent.assistantText.length > 0) {
                const now = yield* DateTime.now;
                subagent.task = {
                  ...subagent.task,
                  result: subagent.assistantText,
                  updatedAt: now,
                };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }
              if (subagentTranscriptRepliesSettled(subagent)) break;
            }
          }).pipe(
            Effect.ignoreCause,
            // Re-emitting the settled subagent makes the run re-check its pending work.
            Effect.ensuring(
              Effect.suspend(() => {
                if (subagent.transcriptTrailingDrainStop !== stop) return Effect.void;
                subagent.transcriptTrailingDrainStop = undefined;
                subagent.transcriptTrailingDrainStarted = false;
                trailingTranscriptDrains.delete(subagent);
                return emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }).pipe(Effect.ignoreCause),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const startSubagentTranscriptFollower = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
        ) {
          if (flavor.readSubagentTranscript === undefined || subagent.transcriptFollowerStarted) {
            return;
          }
          subagent.transcriptFollowerStarted = true;
          const stop = yield* Deferred.make<void>();
          subagent.transcriptFollowerStop = stop;
          yield* Effect.gen(function* () {
            let idleStep = 0;
            while (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
              const changed = yield* drainSubagentTranscript(subagent, false, stop);
              if (yield* Deferred.isDone(stop)) break;
              if (flavor.subagentsOutlivingPrompt !== undefined) {
                const active = yield* Ref.get(activeTurn);
                if (
                  changed ||
                  (active !== null &&
                    active.promptSettled &&
                    !active.finalized &&
                    !active.interrupted &&
                    active.nativeThreadId === subagent.rootSessionId)
                ) {
                  yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      if (
                        (yield* Deferred.isDone(stop)) ||
                        (yield* Ref.get(stoppedRunQuarantine))
                      ) {
                        return;
                      }
                      const current = yield* Ref.get(activeTurn);
                      if (
                        current === null ||
                        current.finalized ||
                        current.interrupted ||
                        current.nativeThreadId !== subagent.rootSessionId
                      ) {
                        return;
                      }
                      yield* reconcileOutlivingSubagents(current, { rearmOnClear: true });
                    }),
                  );
                }
              }
              idleStep = changed
                ? 0
                : Math.min(idleStep + 1, ACP_SUBAGENT_TRANSCRIPT_POLL_MS.length - 1);
              if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) break;
              const pollMs = ACP_SUBAGENT_TRANSCRIPT_POLL_MS[idleStep] ?? 5_000;
              const stopped = yield* Deferred.await(stop).pipe(
                Effect.as(true),
                Effect.timeoutOrElse({
                  duration: Duration.millis(pollMs),
                  orElse: () => Effect.succeed(false),
                }),
              );
              if (stopped) break;
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (subagent.transcriptFollowerStop === stop) {
                  subagent.transcriptFollowerStop = undefined;
                  subagent.transcriptFollowerStarted = false;
                }
              }),
            ),
            Effect.ignoreCause,
            Effect.forkIn(sessionScope),
          );
        });

        const emitSubagent = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          reported: AcpAdapterV2SubagentUpdate,
          emitOptions?: { readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined> },
        ) {
          // Providers with cancellation detection already classify their subagent failures.
          const update: AcpAdapterV2SubagentUpdate =
            flavor.isCancelledToolCall === undefined &&
            context.interrupted &&
            reported.status === "failed"
              ? { ...reported, status: "interrupted" }
              : reported;
          // Hydration uses a new toolCallId but references the original child by subagent_id or task id.
          const existing =
            context.subagents.get(update.nativeTaskId) ??
            (update.childSessionId !== null
              ? context.subagentsBySessionId.get(update.childSessionId)
              : undefined);
          const updateIsTerminal = acpSubagentStatusIsTerminal(update.status);
          if (
            existing !== undefined &&
            acpSubagentStatusIsTerminal(existing.task.status) &&
            !updateIsTerminal
          ) {
            return;
          }
          if (
            existing !== undefined &&
            existing.task.status === update.status &&
            updateIsTerminal &&
            existing.terminalStatusProjected
          ) {
            return;
          }
          // Empty-prompt hydration must match existing lineage; only spawn ACKs can create it.
          if (existing === undefined) {
            const isHydrationOnly = update.prompt === "" && update.title === null;
            if (isHydrationOnly || update.suppressNormalTool === false) {
              return;
            }
          }
          const now = yield* DateTime.now;
          const nativeTaskId = existing?.task.nativeTaskRef?.nativeId ?? update.nativeTaskId;
          const nativeItemRef = {
            driver,
            nativeId: nativeTaskId,
            strength: "strong" as const,
          };
          const nodeId = existing?.task.id ?? providerNodeId(nativeTaskId);
          const childThreadId =
            existing?.childThreadId ??
            idAllocator.derive.subagentThread({
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              nativeThreadId: `${context.nativeThreadId}:task:${nativeTaskId}`,
            });
          const childRootNodeId =
            existing?.childRootNodeId ?? providerNodeId(`${nativeTaskId}:child-root`);
          const turnItemId = existing?.turnItemId ?? providerTurnItemId(nativeTaskId);
          const turnItemOrdinal =
            existing?.turnItemOrdinal ?? (yield* resolveItemOrdinal(context, nativeTaskId));
          const taskStatus = update.status;
          const task: OrchestrationV2Subagent = {
            ...(existing?.task ?? {
              id: nodeId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              parentNodeId: context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: nativeItemRef,
              prompt: update.prompt,
              title: update.title,
              result: null,
              startedAt: now,
            }),
            model: update.model?.trim() || existing?.task.model || null,
            status: taskStatus,
            result: update.result ?? existing?.task.result ?? null,
            completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
            updatedAt: now,
          };
          const previousStatus = existing?.task.status;
          const subagent: ActiveAcpSubagent = existing ?? {
            task,
            rootSessionId: context.nativeThreadId,
            childThreadId,
            childRootNodeId,
            turnItemId,
            turnItemOrdinal,
            providerTurnId: context.providerTurnId,
            parentProviderThreadId: context.input.providerThread.id,
            childSessionId: null,
            assistantText: "",
            assistantMessages: new Map(),
            pendingAssistantMessages: new Set(),
            childItemOrdinals: new Map(),
            nextChildOrdinal: 101,
            terminalStatusProjected: false,
            toolState: {
              tools: new Map(),
              toolUpdatesSkipped: new Map(),
              toolStartedAt: new Map(),
            },
            interruptedToolIds: new Set(),
            toolSessionIds: new Map(),
            transcriptEntryFingerprints: new Map(),
            transcriptStartedAt: new Map(),
            transcriptOpenEntries: new Map(),
            lastTranscriptEntryKinds: new Map(),
            transcriptExecutionEntryIds: new Set(),
            transcriptDrainPermit: yield* Semaphore.make(1),
            transcriptFollowerStop: undefined,
            transcriptFollowerStarted: false,
            transcriptTrailingDrainStop: undefined,
            transcriptTrailingDrainStarted: false,
            lifecycleEpoch: 0,
          };
          subagent.task = task;
          if (previousStatus !== undefined && previousStatus !== taskStatus) {
            subagent.lifecycleEpoch += 1;
          }
          context.subagents.set(nativeTaskId, subagent);

          if (existing === undefined) {
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver,
              appThread: makeSubagentChildThread({
                parentThread: context.input.appThread,
                childThreadId,
                parentNodeId: nodeId,
                activeProviderThreadId: null,
                providerInstanceId: context.input.modelSelection.instanceId,
                modelSelection: {
                  ...context.input.modelSelection,
                  model: task.model ?? context.input.modelSelection.model,
                },
                title: subagentThreadTitle({
                  parentTitle: context.input.appThread.title,
                  title: update.title,
                  prompt: update.prompt,
                  ordinal: context.subagents.size,
                }),
                now,
                createdBy: "agent",
                creationSource: "provider",
              }),
            });
            const promptNativeItemId = `${nativeTaskId}:prompt`;
            const promptArtifacts = makeSubagentConversationArtifacts({
              senderThreadId: context.input.threadId,
              messageId: providerMessageId(promptNativeItemId),
              turnItemId: providerTurnItemId(promptNativeItemId),
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: { driver, nativeId: promptNativeItemId, strength: "weak" },
              role: "user",
              text: update.prompt,
              ordinal: 100,
              now,
            });
            yield* emitProviderEvent({
              type: "message.updated",
              driver,
              message: promptArtifacts.message,
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver,
              turnItem: promptArtifacts.turnItem,
            });
          }

          const childSessionId = update.childSessionId;
          if (childSessionId !== null && subagent.childSessionId === null) {
            subagent.childSessionId = childSessionId;
            context.subagentsBySessionId.set(childSessionId, subagent);
            const providerThread = makeProviderThread({
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              idAllocator,
              appThreadId: childThreadId,
              providerSessionId: input.providerSessionId,
              nativeThreadId: childSessionId,
              ...(itemIdentityVersion === undefined ? {} : { itemIdentityVersion }),
              forkedFrom: {
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
              },
              now,
            });
            subagent.task = { ...subagent.task, providerThreadId: providerThread.id };
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(childSessionId, providerThread),
            );
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver,
              providerThread: { ...providerThread, status: "idle" },
            });
            const buffered = context.pendingSubagentNotifications.get(childSessionId) ?? [];
            context.pendingSubagentNotifications.delete(childSessionId);
            yield* Effect.forEach(
              buffered,
              (notification) => projectSubagentNotification(subagent, notification, context),
              { concurrency: 1, discard: true },
            );
          }

          if (acpSubagentStatusIsTerminal(taskStatus)) {
            yield* stopSubagentTranscriptFollowerWithBudget(subagent, emitOptions?.remainingBudget);
            yield* drainSubagentTranscript(subagent, true, undefined, emitOptions?.remainingBudget);
            if (taskStatus === "failed" || taskStatus === "interrupted") {
              yield* settleOpenSubagentTranscriptEntries(subagent);
            }
            yield* startSubagentTrailingTranscriptDrain(subagent, taskStatus);
          }

          yield* flushSubagentAssistant(subagent);
          // A failed child's result explains the failure; it is not the child's reply.
          if (
            taskStatus !== "running" &&
            reported.status !== "failed" &&
            subagent.assistantText.length === 0 &&
            update.result !== null
          ) {
            yield* emitSubagentAssistant(subagent, update.result);
          }
          const result = update.result ?? subagent.task.result ?? (subagent.assistantText || null);
          subagent.task = {
            ...subagent.task,
            status: taskStatus,
            result,
            completedAt: acpSubagentStatusIsTerminal(taskStatus) ? now : null,
            updatedAt: now,
          };
          const providerThreadId = subagent.task.providerThreadId;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: subagent.task.runId,
              parentNodeId: subagent.task.parentNodeId,
              rootNodeId: subagent.task.parentNodeId,
              kind: "subagent",
              status: taskStatus,
              countsForRun: false,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
            },
          });
          yield* emitProviderEvent({ type: "subagent.updated", driver, subagent: subagent.task });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: childRootNodeId,
              threadId: childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: childRootNodeId,
              kind: "root_turn",
              status: taskStatus,
              countsForRun: false,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: subagent.task.runId,
              nodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: turnItemOrdinal,
              status: taskStatus,
              title: subagent.task.title,
              startedAt: subagent.task.startedAt,
              completedAt: subagent.task.completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: subagent.task.id,
              origin: "provider_native",
              driver,
              providerInstanceId: context.input.modelSelection.instanceId,
              childThreadId,
              prompt: subagent.task.prompt,
              result,
            },
          });
          if (flavor.subagentsOutlivingPrompt !== undefined) {
            const sessionIdle = idleOutlivingSubagents.get(subagent.rootSessionId);
            if (taskStatus === "idle") {
              if (sessionIdle === undefined) {
                idleOutlivingSubagents.set(
                  subagent.rootSessionId,
                  new Map([[nativeTaskId, subagent]]),
                );
              } else {
                sessionIdle.set(nativeTaskId, subagent);
              }
            } else {
              sessionIdle?.delete(nativeTaskId);
            }
          }
          if (acpSubagentStatusIsTerminal(taskStatus)) {
            subagent.terminalStatusProjected = true;
          } else {
            yield* startSubagentTranscriptFollower(subagent);
          }
        });

        // Without an owner the parent turn has settled; only the subagent's own thread is written.
        const projectSubagentSessionUpdate = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          notification: EffectAcpSchema.SessionNotification,
          owner?: ActiveAcpTurn,
        ) {
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            yield* projectSubagentNotification(subagent, notification, owner);
            return;
          }
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag !== "ToolCallUpdated") continue;
            const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
            const subagentUpdate = extractSubagentUpdate(toolCall);
            if (subagentUpdate === undefined) {
              yield* projectSubagentTool(
                subagent,
                notification.sessionId,
                toolCall,
                undefined,
                owner,
              );
            } else if (
              owner !== undefined &&
              (subagentUpdate.nativeTaskId === nativeTaskId ||
                subagentUpdate.childSessionId === notification.sessionId)
            ) {
              yield* emitSubagent(owner, subagentUpdate);
            }
          }
        });

        const nativeChild = (sessionId: string) => {
          let child = nativeChildren.get(sessionId);
          if (child === undefined) {
            child = {
              parentSessionId: null,
              status: "running",
              result: null,
              delegationId: null,
              prompt: "",
              subagent: undefined,
              owner: undefined,
              pending: [],
            };
            nativeChildren.set(sessionId, child);
          }
          return child;
        };

        const setNativeChildState = Effect.fnUntraced(function* (
          child: AcpNativeChildSession,
          status: AcpNativeChildSession["status"],
          result: string | null,
        ) {
          if (child.status !== "running" && status === "running" && child.subagent !== undefined) {
            yield* flushSubagentAssistant(child.subagent);
            // A new execution replaces its result; live ownership transfers keep their progress.
            child.subagent.task = { ...child.subagent.task, result: null };
            child.subagent.assistantText = "";
            child.subagent.assistantMessages.clear();
            child.subagent.pendingAssistantMessages.clear();
          }
          child.status = status;
          child.result = result;
        });

        const nativeChildOwner = (sessionId: string): AcpNativeChildSession | undefined => {
          const visited = new Set<string>();
          let child = nativeChildren.get(sessionId);
          while (child !== undefined && !visited.has(sessionId)) {
            if (child.subagent !== undefined) return child;
            visited.add(sessionId);
            if (child.parentSessionId === null) return;
            sessionId = child.parentSessionId;
            child = nativeChildren.get(sessionId);
          }
        };

        const hasWorkingDescendant = (sessionId: string) => {
          for (const [id, child] of nativeChildren) {
            if (id === sessionId || child.status !== "running") continue;
            const visited = new Set<string>();
            let parent = child.parentSessionId;
            while (parent !== null && !visited.has(parent)) {
              if (parent === sessionId) return true;
              visited.add(parent);
              parent = nativeChildren.get(parent)?.parentSessionId ?? null;
            }
          }
          return false;
        };

        const publishNativeChildStatus = Effect.fnUntraced(function* (
          child: AcpNativeChildSession,
          status: AcpAdapterV2SubagentUpdate["status"],
        ) {
          const { subagent, owner } = child;
          if (subagent === undefined || owner === undefined) return;
          if (acpSubagentStatusIsTerminal(status)) yield* terminalizeSubagentTools(subagent);
          yield* emitSubagent(owner, {
            nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
            childSessionId: subagent.childSessionId,
            prompt: subagent.task.prompt,
            title: subagent.task.title,
            model: subagent.task.model,
            status,
            result: child.result,
          });
        });

        const syncNativeChildren = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ): Effect.fn.Return<void> {
          const rootSessionId = yield* Ref.get(activeSessionId);
          for (const [sessionId, child] of nativeChildren) {
            if (child.parentSessionId !== rootSessionId) continue;
            if (child.subagent === undefined && child.delegationId !== null) {
              const subagent = context.subagents.get(child.delegationId);
              if (subagent !== undefined) {
                child.subagent = subagent;
                child.owner = context;
                yield* emitSubagent(context, {
                  nativeTaskId: child.delegationId,
                  childSessionId: sessionId,
                  prompt: subagent.task.prompt,
                  title: subagent.task.title,
                  model: subagent.task.model,
                  status: "running",
                  result: child.result,
                });
              }
            }
            const subagent = child.subagent;
            if (subagent === undefined) continue;
            const newDelegation =
              child.delegationId !== null &&
              child.delegationId !== subagent.task.nativeTaskRef?.nativeId &&
              !subagent.childItemOrdinals.has(`${sessionId}:prompt:${child.delegationId}`);
            if (newDelegation && child.status !== "running")
              yield* setNativeChildState(child, "running", null);
            const hasNativeWork = child.status === "running" || hasWorkingDescendant(sessionId);
            if (
              (hasNativeWork && acpSubagentStatusIsTerminal(subagent.task.status)) ||
              (child.owner !== context &&
                (child.owner?.finalizedStatus !== "completed" || newDelegation) &&
                (hasNativeWork || child.pending.length > 0))
            ) {
              // The ownership event precedes child tools so the old run can detach first.
              child.owner = context;
              if (subagent.task.status !== "running") {
                subagent.lifecycleEpoch += 1;
              }
              subagent.task = {
                ...subagent.task,
                runId: context.input.runId,
                parentNodeId: context.input.rootNodeId,
                status: "running",
                completedAt: null,
              };
              subagent.providerTurnId = context.providerTurnId;
              subagent.turnItemOrdinal = yield* resolveItemOrdinal(
                context,
                subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
              );
              subagent.terminalStatusProjected = false;
              context.subagents.set(
                subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                subagent,
              );
              context.subagentsBySessionId.set(sessionId, subagent);
              yield* publishNativeChildStatus(child, "running");
              for (const [key, tool] of subagent.toolState.tools) {
                const toolSessionId = subagent.toolSessionIds.get(key);
                if (
                  toolSessionId === undefined ||
                  (toolStatus(tool.status) !== "running" && toolStatus(tool.status) !== "pending")
                )
                  continue;
                subagent.toolState.toolUpdatesSkipped.delete(key);
                yield* projectSubagentTool(
                  subagent,
                  toolSessionId,
                  tool,
                  toolStatus(tool.status),
                  context,
                );
              }
            }
            if (
              child.delegationId !== null &&
              child.delegationId !== subagent.task.nativeTaskRef?.nativeId
            ) {
              const nativeItemId = `${sessionId}:prompt:${child.delegationId}`;
              if (!subagent.childItemOrdinals.has(nativeItemId)) {
                const now = yield* DateTime.now;
                const artifacts = makeSubagentConversationArtifacts({
                  senderThreadId: subagent.task.threadId,
                  messageId: providerMessageId(nativeItemId),
                  turnItemId: providerTurnItemId(nativeItemId),
                  threadId: subagent.childThreadId,
                  rootNodeId: subagent.childRootNodeId,
                  providerThreadId: subagent.task.providerThreadId,
                  providerTurnId: null,
                  nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                  role: "user",
                  text: child.prompt,
                  ordinal: resolveSubagentChildOrdinal(subagent, nativeItemId),
                  now,
                });
                yield* emitProviderEvent({
                  type: "message.updated",
                  driver,
                  message: artifacts.message,
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver,
                  turnItem: artifacts.turnItem,
                });
              }
            }
          }
          for (const [sessionId, child] of nativeChildren) {
            const owner = nativeChildOwner(sessionId);
            if (owner?.owner !== context && owner?.owner?.finalizedStatus !== "completed") continue;
            for (const notification of child.pending.splice(0))
              yield* projectNativeChildFrame(notification);
            if (
              child.subagent?.childSessionId != null &&
              child.status !== "running" &&
              !hasWorkingDescendant(child.subagent.childSessionId)
            ) {
              yield* publishNativeChildStatus(child, child.status);
            }
          }
        });

        const projectNativeChildFrame = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ): Effect.fn.Return<void> {
          const child = nativeChild(notification.sessionId);
          const owner = nativeChildOwner(notification.sessionId);
          const subagent = owner?.subagent;
          if (
            subagent === undefined ||
            owner?.owner === undefined ||
            (owner.owner.finalized && owner.owner.finalizedStatus !== "completed") ||
            (acpSubagentStatusIsTerminal(subagent.task.status) && child.status === "running")
          ) {
            if (child.pending.length < 256) child.pending.push(notification);
            if (subagent !== undefined) {
              const root = yield* Ref.get(activeSessionId);
              if (root !== null) yield* offerContinuationRun(root);
            }
            return;
          }
          const update = notification.update;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag === "ToolCallUpdated") {
                const tool = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
                yield* projectSubagentTool(
                  subagent,
                  notification.sessionId,
                  tool,
                  undefined,
                  owner.owner,
                );
              }
            }
          } else {
            yield* projectSubagentNotification(subagent, notification, owner.owner);
          }
        });

        const followNativeChild = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          context: ActiveAcpTurn | null,
        ): Effect.fn.Return<boolean> {
          if (!followsAgentWorkState || flavor.extractSubagentSessionEvent === undefined)
            return false;
          const root = yield* Ref.get(activeSessionId);
          const event = flavor.extractSubagentSessionEvent(notification);
          if (event !== undefined) {
            if (yield* Ref.get(stoppedRunQuarantine)) return true;
            const child = nativeChild(event.childSessionId);
            child.parentSessionId = event.parentSessionId ?? child.parentSessionId;
            if (event.type === "state") {
              yield* setNativeChildState(child, event.status, event.result);
            } else {
              child.delegationId = event.delegationId;
              child.prompt = event.prompt;
            }
            if (context !== null) yield* syncNativeChildren(context);
            const owner = nativeChildOwner(event.childSessionId);
            if (owner?.subagent !== undefined && owner.owner !== undefined) {
              const sessionId = owner.subagent.childSessionId;
              if (
                owner.status !== "running" &&
                sessionId !== null &&
                !hasWorkingDescendant(sessionId)
              ) {
                yield* publishNativeChildStatus(owner, owner.status);
              } else if (acpSubagentStatusIsTerminal(owner.subagent.task.status)) {
                if (context !== null) yield* syncNativeChildren(context);
                else if (root !== null) yield* offerContinuationRun(root);
              }
            }
            return true;
          }
          if (
            notification.sessionId === root ||
            notification.sessionId === (yield* Ref.get(loadingSessionId))
          )
            return false;
          if (yield* Ref.get(stoppedRunQuarantine)) return true;
          const update = notification.update;
          if (update.sessionUpdate === "state_update") {
            const child = nativeChild(notification.sessionId);
            const unfinishedMessage =
              update.state === "idle" ? acpUnfinishedStopMessage(update.stopReason) : undefined;
            yield* setNativeChildState(
              child,
              update.state !== "idle"
                ? "running"
                : update.stopReason === "error" || unfinishedMessage !== undefined
                  ? "failed"
                  : update.stopReason === "cancelled"
                    ? "cancelled"
                    : "completed",
              update.state === "idle" ? (update.error?.message ?? unfinishedMessage ?? null) : null,
            );
          }
          if (context !== null) yield* syncNativeChildren(context);
          yield* projectNativeChildFrame(notification);
          const owner = nativeChildOwner(notification.sessionId);
          if (
            owner?.subagent?.childSessionId != null &&
            owner.status !== "running" &&
            !hasWorkingDescendant(owner.subagent.childSessionId)
          ) {
            yield* publishNativeChildStatus(owner, owner.status);
          }
          return true;
        });

        const toolOutputText = (toolCall: AcpToolCallState): string => {
          if (typeof toolCall.data.rawOutput === "string") {
            return toolCall.data.rawOutput;
          }
          if (
            typeof (toolCall.data.rawOutput as { text?: unknown } | undefined)?.text === "string"
          ) {
            return String((toolCall.data.rawOutput as { text: string }).text);
          }
          return textFromUnknown(toolCall.data.rawOutput) ?? "";
        };

        const setToolOutputText = (toolCall: AcpToolCallState, text: string): AcpToolCallState => ({
          ...toolCall,
          data: {
            ...toolCall.data,
            rawOutput: {
              type: "Text",
              text,
            },
          },
        });

        const appendToolOutputText = (
          toolCall: AcpToolCallState,
          appendOutput: string,
        ): AcpToolCallState => {
          if (appendOutput.length === 0) return toolCall;
          return setToolOutputText(toolCall, `${toolOutputText(toolCall)}${appendOutput}`);
        };

        const isMonitorEndNoticeText = (text: string): boolean =>
          /Monitor\s+["']?[0-9a-f-]{8,}/i.test(text) && /ended/i.test(text);

        const hasDeferredBackgroundWork = (
          context: ActiveAcpTurn,
          ignoreTool?: (tool: AcpToolCallState) => boolean,
        ): boolean => {
          if (flavor.wakeOnDetachedRequest && agentRequests.size > 0) return true;
          if (flavor.toolOutlivesPrompt !== undefined) {
            // A tool that never started has nothing to report later.
            for (const tool of context.tools.values()) {
              if (ignoreTool?.(tool) === true) continue;
              if (
                toolStatus(tool.status) === "running" &&
                !context.unawaitedToolCallIds.has(tool.toolCallId) &&
                flavor.toolOutlivesPrompt(tool)
              )
                return true;
            }
          }
          if (context.awaitingBackgroundHydration.size > 0) return true;
          if (context.pendingInjectedReport.size > 0) return true;
          for (const [taskId, toolCallId] of context.toolCallIdsByBackgroundTaskId) {
            if (context.persistentBackgroundTaskIds.has(taskId)) continue;
            // Commands are as often a dev server as a wait; only their wake follows up.
            if (context.backgroundCommands.has(taskId)) continue;
            const tool = context.tools.get(toolCallId);
            if (tool === undefined) continue;
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running") return true;
          }
          // finalizeTurn idles these subagents, so waiting on them would never settle.
          if (
            flavor.subagentsIdleOnTurnCompletion === true &&
            flavor.subagentsOutlivingPrompt === undefined
          )
            return false;
          for (const subagent of context.subagents.values()) {
            if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) {
              return true;
            }
          }
          return false;
        };

        const rearmDeferredFinalize =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn) {
            if (!defersFinalizeForBackgroundWork) return;
            if (!context.promptSettled || context.finalized) return;
            if (hasDeferredBackgroundWork(context)) return;
            yield* scheduleDeferredFinalize(context);
          });

        reconcileOutlivingSubagents = Effect.fn("AcpAdapterV2.reconcileOutlivingSubagents")(
          function* (
            context: ActiveAcpTurn,
            reconcileOptions?: {
              readonly allowIdle?: boolean;
              readonly rearmOnClear?: boolean;
              readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
            },
          ) {
            if (flavor.subagentsOutlivingPrompt === undefined) return;
            const isTurnActive = Effect.map(
              Ref.get(activeTurn),
              (current) => !context.finalized && !context.interrupted && current === context,
            );
            if (!(yield* isTurnActive)) return;
            const allowIdle = reconcileOptions?.allowIdle !== false;
            const defaultDeadline =
              reconcileOptions?.remainingBudget === undefined
                ? (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT)
                : undefined;
            const effectiveBudget: Effect.Effect<Duration.Duration | undefined> =
              reconcileOptions?.remainingBudget ??
              Effect.map(Clock.currentTimeMillis, (now) => {
                const remaining = defaultDeadline! - now;
                return remaining > 0 ? Duration.millis(remaining) : undefined;
              });
            const hadDeferredWork =
              reconcileOptions?.rearmOnClear === true && hasDeferredBackgroundWork(context);
            const nativeTaskId = (subagent: ActiveAcpSubagent) =>
              subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            const canIdleSubagent = (taskId: string, subagent: ActiveAcpSubagent) => {
              if (!allowIdle || subagent.task.status !== "running") return false;
              const launchTool = context.tools.get(taskId);
              return (
                launchTool === undefined ||
                launchTool.status === "completed" ||
                launchTool.status === "failed"
              );
            };
            if (flavor.outlivingSubagentsAtWork !== undefined) {
              const carryover = yield* Ref.get(carryoverSubagents);
              const tracked = new Set([
                ...context.subagents.keys(),
                ...(idleOutlivingSubagents.get(context.nativeThreadId)?.keys() ?? []),
                ...(carryover?.sessionId === context.nativeThreadId
                  ? carryover.subagents.map(nativeTaskId)
                  : []),
              ]);
              const atWorkBudget = yield* effectiveBudget;
              const atWork =
                atWorkBudget === undefined
                  ? []
                  : yield* Effect.interruptible(
                      flavor
                        .outlivingSubagentsAtWork({
                          sessionId: context.nativeThreadId,
                        })
                        .pipe(Effect.timeout(atWorkBudget)),
                    ).pipe(
                      Effect.catchCause((cause) =>
                        Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed([]),
                      ),
                    );
              for (const child of atWork) {
                if (
                  tracked.has(child.nativeTaskId) ||
                  context.subagentsBySessionId.has(child.childSessionId)
                ) {
                  continue;
                }
                if (!(yield* isTurnActive)) return;
                yield* emitSubagent(
                  context,
                  {
                    ...child,
                    model: null,
                    status: "running",
                    result: null,
                  },
                  { remainingBudget: effectiveBudget },
                );
              }
            }
            const candidates = new Map<
              string,
              {
                readonly subagent: ActiveAcpSubagent;
                readonly status: OrchestrationV2Subagent["status"];
                readonly epoch: number;
              }
            >();
            for (const subagent of context.subagents.values()) {
              const taskId = nativeTaskId(subagent);
              if (canIdleSubagent(taskId, subagent) || subagent.task.status === "idle") {
                candidates.set(taskId, {
                  subagent,
                  status: subagent.task.status,
                  epoch: subagent.lifecycleEpoch,
                });
              }
            }
            for (const [taskId, subagent] of idleOutlivingSubagents.get(context.nativeThreadId) ??
              []) {
              if (!candidates.has(taskId) && subagent.task.status === "idle") {
                candidates.set(taskId, {
                  subagent,
                  status: subagent.task.status,
                  epoch: subagent.lifecycleEpoch,
                });
              }
            }
            if (candidates.size === 0) return;
            const childSessionIds = new Map<string, string>();
            for (const [taskId, { subagent }] of candidates) {
              if (subagent.childSessionId !== null) {
                childSessionIds.set(taskId, subagent.childSessionId);
              }
            }
            const outlivingBudget = yield* effectiveBudget;
            if (outlivingBudget === undefined) {
              return;
            }
            const outlivingResult = yield* Effect.interruptible(
              flavor
                .subagentsOutlivingPrompt({
                  sessionId: context.nativeThreadId,
                  nativeTaskIds: [...candidates.keys()],
                  ...(childSessionIds.size === 0 ? {} : { childSessionIds }),
                })
                .pipe(Effect.timeoutOption(outlivingBudget)),
            ).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeedNone,
              ),
            );
            if (Option.isNone(outlivingResult)) return;
            const atWork = new Set(outlivingResult.value);
            for (const [taskId, candidate] of candidates) {
              if (!(yield* isTurnActive)) return;
              const { subagent } = candidate;
              if (
                subagent.task.status !== candidate.status ||
                subagent.lifecycleEpoch !== candidate.epoch
              ) {
                continue;
              }
              if (canIdleSubagent(taskId, subagent)) {
                if (atWork.has(taskId)) continue;
                yield* emitSubagent(
                  context,
                  {
                    nativeTaskId: taskId,
                    prompt: subagent.task.prompt,
                    title: subagent.task.title,
                    model: subagent.task.model,
                    status: "idle",
                    childSessionId: subagent.childSessionId,
                    result: null,
                  },
                  { remainingBudget: effectiveBudget },
                );
                continue;
              }
              if (subagent.task.status === "idle" && atWork.has(taskId)) {
                yield* stopSubagentTranscriptFollowerWithBudget(subagent, effectiveBudget);
                if (!(yield* isTurnActive)) return;
                if (
                  subagent.task.status !== candidate.status ||
                  subagent.lifecycleEpoch !== candidate.epoch
                ) {
                  continue;
                }
                idleOutlivingSubagents.get(subagent.rootSessionId)?.delete(taskId);
                if (subagent.task.runId !== context.input.runId) {
                  subagent.task = {
                    ...subagent.task,
                    runId: context.input.runId,
                    parentNodeId: context.input.rootNodeId,
                  };
                  subagent.providerTurnId = context.providerTurnId;
                  subagent.turnItemOrdinal = yield* resolveItemOrdinal(context, taskId);
                }
                subagent.lifecycleEpoch += 1;
                subagent.task = {
                  ...subagent.task,
                  status: "running",
                  result: null,
                  completedAt: null,
                };
                subagent.terminalStatusProjected = false;
                subagent.assistantText = "";
                subagent.lastTranscriptEntryKinds.clear();
                subagent.transcriptExecutionEntryIds.clear();
                context.subagents.set(taskId, subagent);
                if (subagent.childSessionId !== null) {
                  context.subagentsBySessionId.set(subagent.childSessionId, subagent);
                }
                yield* emitSubagent(
                  context,
                  {
                    nativeTaskId: taskId,
                    prompt: subagent.task.prompt,
                    title: subagent.task.title,
                    model: subagent.task.model,
                    status: "running",
                    childSessionId: subagent.childSessionId,
                    result: null,
                  },
                  reconcileOptions?.remainingBudget === undefined
                    ? undefined
                    : { remainingBudget: reconcileOptions.remainingBudget },
                );
              }
            }
            if (hadDeferredWork && (yield* isTurnActive) && !hasDeferredBackgroundWork(context)) {
              yield* rearmDeferredFinalize(context);
            }
          },
        );

        const hasSurvivingBackgroundWork = (context: ActiveAcpTurn): boolean =>
          [...context.toolCallIdsByBackgroundTaskId.values()].some((toolCallId) => {
            const tool = context.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            return status === "pending" || status === "running";
          }) ||
          [...context.subagents.values()].some((subagent) =>
            acpSubagentStatusBlocksTurnSettlement(subagent.task.status),
          );

        // let breaks circular inference from monitor hydration re-entry.
        let emitTool: (
          context: ActiveAcpTurn,
          incoming: AcpToolCallState,
          projectedStatus?: ProjectedToolStatus,
          rawPayload?: unknown,
          emitOptions?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
            readonly suppressLiveUsageInvalidation?: boolean;
          },
        ) => Effect.Effect<void> = () => Effect.void;

        const markAwaitingBackgroundHydration =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
            if (context.awaitingBackgroundHydration.has(taskId)) return;
            context.awaitingBackgroundHydration.add(taskId);
            yield* Effect.gen(function* () {
              yield* Effect.sleep("60000 millis");
              if (context.finalized || !context.awaitingBackgroundHydration.has(taskId)) return;
              context.awaitingBackgroundHydration.delete(taskId);
              const toolCallId = context.toolCallIdsByBackgroundTaskId.get(taskId);
              const tool = toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
              if (tool !== undefined) {
                const status = toolStatus(tool.status);
                if (status === "pending" || status === "running") {
                  yield* emitTool(context, { ...tool, status: "completed" });
                }
              }
              yield* rearmDeferredFinalize(context);
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          });

        const markPendingInjectedReport =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (context: ActiveAcpTurn, taskId: string) {
            if (!context.promptSettled) return;
            if (context.pendingInjectedReport.has(taskId)) return;
            context.pendingInjectedReport.add(taskId);
            yield* Effect.gen(function* () {
              yield* Effect.sleep("25000 millis");
              if (context.finalized || !context.pendingInjectedReport.has(taskId)) return;
              context.pendingInjectedReport.delete(taskId);
              yield* rearmDeferredFinalize(context);
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          });

        const clearMidTurnUnreportedTaskIds = (taskIds: ReadonlyArray<string>) =>
          Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
            let next: Set<string> | null = null;
            for (const taskId of taskIds) {
              if (!current.has(taskId)) continue;
              if (next === null) next = new Set(current);
              next.delete(taskId);
            }
            return next ?? current;
          });

        emitTool = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          incoming: AcpToolCallState,
          projectedStatus?: ProjectedToolStatus,
          rawPayload?: unknown,
          emitOptions?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
            readonly suppressLiveUsageInvalidation?: boolean;
          },
        ) {
          const previous = context.tools.get(incoming.toolCallId);
          const merged = mergeToolCallState(previous, incoming);
          const normalized = flavor.normalizeToolCall?.(merged) ?? merged;
          const backgroundTaskId = flavor.extractBackgroundTaskId?.(normalized);
          const backgroundCommandTaskId =
            flavor.isBackgroundCommandTool?.(normalized) === true
              ? backgroundTaskId
              : previous?.backgroundCommandTaskId;
          if (
            backgroundCommandTaskId !== undefined &&
            !context.backgroundCommands.has(backgroundCommandTaskId)
          ) {
            context.backgroundCommands.set(backgroundCommandTaskId, null);
          }
          const completion =
            (context.promptSettled || context.finalized) && backgroundCommandTaskId !== undefined
              ? (context.backgroundCommands.get(backgroundCommandTaskId) ?? undefined)
              : undefined;
          // Preserve hydrated output; only a replayed start ACK needs its output restored.
          const toolCall =
            completion === undefined
              ? normalized
              : {
                  ...(backgroundTaskId === undefined || completion.output === undefined
                    ? normalized
                    : setToolOutputText(normalized, completion.output)),
                  status: completion.status,
                };
          context.tools.set(
            toolCall.toolCallId,
            backgroundCommandTaskId === undefined
              ? toolCall
              : { ...toolCall, backgroundCommandTaskId },
          );
          if (
            projectedStatus === undefined &&
            (toolCall.status === "completed" || toolCall.status === "failed")
          ) {
            context.adoptedPendingWakeToolIds.delete(toolCall.toolCallId);
            const sessionPending = pendingWakeTools.get(context.nativeThreadId);
            if (sessionPending?.delete(toolCall.toolCallId) === true && sessionPending.size === 0) {
              pendingWakeTools.delete(context.nativeThreadId);
            }
          }
          // A failure racing Stop needs the provider's cancellation signal before relabeling it.
          const previousStatus = previous === undefined ? undefined : toolStatus(previous.status);
          if (
            context.interrupted &&
            toolCall.status === "failed" &&
            flavor.isCancelledToolCall?.(rawPayload) === true &&
            (previousStatus === undefined ||
              previousStatus === "pending" ||
              previousStatus === "running" ||
              previousStatus === "waiting")
          ) {
            context.stoppedToolCallIds.add(toolCall.toolCallId);
          }
          const stoppedStatus =
            projectedStatus ??
            (toolCall.status === "failed" && context.stoppedToolCallIds.has(toolCall.toolCallId)
              ? "interrupted"
              : undefined);
          if (
            followsAgentWorkState &&
            projectedStatus === undefined &&
            flavor.isProvisionalSubagentTool?.(toolCall)
          ) {
            yield* rearmDeferredFinalize(context);
            return;
          }
          if (backgroundTaskId !== undefined) {
            context.toolCallIdsByBackgroundTaskId.set(backgroundTaskId, toolCall.toolCallId);
            if (flavor.isPersistentBackgroundTool?.(toolCall) === true) {
              context.persistentBackgroundTaskIds.add(backgroundTaskId);
            }
            const backgroundStatus = projectedStatus ?? toolStatus(toolCall.status);
            yield* setBackgroundTaskRunning(
              backgroundTaskId,
              backgroundStatus === "pending" || backgroundStatus === "running",
            );
            if (
              !context.promptSettled &&
              !context.finalized &&
              backgroundStatus !== "pending" &&
              backgroundStatus !== "running"
            ) {
              yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
                new Set(current).add(backgroundTaskId),
              );
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
                if (!current.has(backgroundTaskId)) return current;
                const next = new Set(current);
                next.delete(backgroundTaskId);
                return next;
              });
            }
          }

          const backgroundCompletions =
            projectedStatus === undefined
              ? (flavor.extractBackgroundTaskCompletion?.(toolCall) ?? [])
              : [];
          let hydratedRegisteredMonitor = false;
          for (const backgroundCompletion of backgroundCompletions) {
            yield* applyBackgroundTaskMutationRunning(backgroundCompletion);
            if (backgroundCompletion.status !== "running") {
              yield* Ref.update(handledBackgroundTaskIdsInActiveTurn, (current) =>
                new Set(current).add(backgroundCompletion.taskId),
              );
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) => {
                if (!current.has(backgroundCompletion.taskId)) return current;
                const next = new Set(current);
                next.delete(backgroundCompletion.taskId);
                return next;
              });
            }
            if (backgroundCompletion.status !== "running") {
              context.awaitingBackgroundHydration.delete(backgroundCompletion.taskId);
            }
            const owner = context.toolCallIdsByBackgroundTaskId.has(backgroundCompletion.taskId)
              ? context
              : ((yield* detachedBackgroundCommandTurn(backgroundCompletion.taskId)) ?? context);
            const targetToolCallId = owner.toolCallIdsByBackgroundTaskId.get(
              backgroundCompletion.taskId,
            );
            if (targetToolCallId !== undefined) {
              hydratedRegisteredMonitor = true;
            }
            const target =
              targetToolCallId !== undefined ? owner.tools.get(targetToolCallId) : undefined;
            if (target !== undefined && target.toolCallId !== toolCall.toolCallId) {
              const nextStatus =
                backgroundCompletion.status === "running"
                  ? ("inProgress" as const)
                  : backgroundCompletion.status === "failed"
                    ? ("failed" as const)
                    : ("completed" as const);
              const hydrated =
                backgroundCompletion.appendOutput.length > 0
                  ? isMonitorEndNoticeText(toolOutputText(target)) ||
                    toolOutputText(target).trim().length === 0
                    ? setToolOutputText(
                        { ...target, status: nextStatus },
                        backgroundCompletion.appendOutput,
                      )
                    : appendToolOutputText(
                        { ...target, status: nextStatus },
                        backgroundCompletion.appendOutput,
                      )
                  : { ...target, status: nextStatus };
              // BackgroundTaskStarted normalization can reopen this row, so keep the
              // completion for settlement when no task_completed recorded one.
              if (
                backgroundCompletion.status !== "running" &&
                owner.backgroundCommands.get(backgroundCompletion.taskId) === null
              ) {
                owner.backgroundCommands.set(backgroundCompletion.taskId, {
                  status: backgroundCompletion.status,
                  output: toolOutputText(hydrated),
                });
              }
              yield* emitTool(owner, hydrated);
            }
          }

          // Monitor TaskOutput resembles subagent hydration; do not invent a subagent.
          const subagentUpdate = hydratedRegisteredMonitor
            ? undefined
            : extractSubagentUpdate(toolCall);
          if (subagentUpdate !== undefined) {
            const existingSubagent =
              context.subagents.get(subagentUpdate.nativeTaskId) ??
              (subagentUpdate.childSessionId !== null
                ? context.subagentsBySessionId.get(subagentUpdate.childSessionId)
                : undefined);
            if (
              existingSubagent === undefined &&
              !(subagentUpdate.prompt === "" && subagentUpdate.title === null) &&
              subagentUpdate.suppressNormalTool !== false
            ) {
              yield* closeTextStreamsForNewTool(context);
            }
            yield* emitSubagent(
              context,
              stoppedStatus === "interrupted" && subagentUpdate.status === "failed"
                ? { ...subagentUpdate, status: "interrupted" }
                : subagentUpdate,
              emitOptions?.remainingBudget === undefined
                ? undefined
                : { remainingBudget: emitOptions.remainingBudget },
            );
            if (followsAgentWorkState) yield* syncNativeChildren(context);
            if (subagentUpdate.suppressNormalTool !== false) {
              yield* rearmDeferredFinalize(context);
              return;
            }
          }
          if (
            projectedStatus === undefined &&
            context.isContinuationTurn &&
            !context.hasSteeredPrompt &&
            backgroundCommandTaskId === undefined &&
            context.tools.get(toolCall.toolCallId)?.backgroundCommandTaskId === undefined &&
            !context.unawaitedToolCallIds.has(toolCall.toolCallId) &&
            !toolCall.toolCallId.startsWith("acp-compaction:") &&
            toolCall.status !== "completed" &&
            toolCall.status !== "failed"
          ) {
            context.adoptedPendingWakeToolIds.add(toolCall.toolCallId);
          }
          if (
            stoppedStatus === undefined &&
            !shouldPersistToolUpdate(
              context,
              toolCall.toolCallId,
              previous,
              toolCall,
              merged.status,
            )
          ) {
            yield* rearmDeferredFinalize(context);
            return;
          }
          const status =
            stoppedStatus ??
            (flavor.isCancelledToolCall === undefined
              ? stoppedToolStatus(context, toolCall)
              : undefined) ??
            toolStatus(toolCall.status);
          const now = yield* DateTime.now;
          const nativeItemId = `${context.nativeThreadId}:tool:${toolCall.toolCallId}`;
          if (!context.itemOrdinals.has(nativeItemId)) {
            yield* closeTextStreamsForNewTool(context);
          }
          const ordinal = yield* resolveItemOrdinal(context, nativeItemId);
          const nodeId = providerNodeId(nativeItemId);
          const turnItemId = providerTurnItemId(nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: toolCall.toolCallId,
            strength: "strong" as const,
          };
          const startedAt = context.toolStartedAt.get(toolCall.toolCallId) ?? now;
          context.toolStartedAt.set(toolCall.toolCallId, startedAt);
          const completedAt = completedAtForStatus(status, now);
          const title = toolCall.title ?? null;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: context.input.runId,
              parentNodeId: context.input.rootNodeId,
              rootNodeId: context.input.rootNodeId,
              kind: "tool_call",
              status: nodeStatus(status),
              countsForRun: true,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            },
          });

          const base = {
            id: turnItemId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status,
            title,
            startedAt,
            completedAt,
            updatedAt: now,
          } as const;
          const rawInput = toolCall.data.rawInput;
          const rawOutput = toolCall.data.rawOutput ?? toolCall.data.content;
          const changes = structuredFileChanges(toolCall);
          const path = changes[0]?.path ?? pathFromToolCall(toolCall);
          const diffText =
            acpToolCallDiffPatch(toolCall.data.content) ?? textFromUnknown(rawOutput);
          const rawInputRecord = unknownRecord(rawInput);
          const inputVariant =
            typeof rawInputRecord?.variant === "string"
              ? rawInputRecord.variant.trim().toLowerCase()
              : "";
          const rawOutputRecord = unknownRecord(rawOutput);
          const outputCommand =
            typeof rawOutputRecord?.command === "string" &&
            rawOutputRecord.command.trim().length > 0
              ? rawOutputRecord.command.trim()
              : undefined;
          const monitorCommand =
            (typeof rawInputRecord?.command === "string" && rawInputRecord.command.trim().length > 0
              ? rawInputRecord.command.trim()
              : undefined) ?? outputCommand;
          const outputIsBashResult =
            typeof rawOutputRecord?.type === "string" &&
            rawOutputRecord.type.trim().toLowerCase() === "bash" &&
            commandExitCode(rawOutput) !== undefined;
          const projectAsCommandExecution = inputVariant === "monitor" || outputIsBashResult;
          const mcpIdentity = extractMcpToolCallIdentity(toolCall, {
            embeddedTerminalCommands: embeddedTerminalCommands(
              context.nativeThreadId,
              toolCall.toolCallId,
            ),
          });
          let turnItem: OrchestrationV2TurnItem;
          if (toolCall.toolCallId.startsWith("acp-compaction:")) {
            const summary =
              (status === "failed" ? textFromUnknown(toolCall.data.compactionError) : undefined) ||
              textFromUnknown(rawOutput);
            const suppressLiveUsageInvalidation =
              emitOptions?.suppressLiveUsageInvalidation === true;
            turnItem = {
              ...base,
              type: "compaction",
              driver,
              ...(summary === undefined ? {} : { summary }),
              ...(suppressLiveUsageInvalidation || context.contextUsage?.usedTokens === undefined
                ? {}
                : { beforeTokenCount: context.contextUsage.usedTokens }),
            };
            if (status === "completed") {
              const compactionId =
                projectedStatus === undefined
                  ? toolCall.toolCallId.slice("acp-compaction:".length)
                  : undefined;
              if (!suppressLiveUsageInvalidation) {
                yield* invalidateCompactionContextUsageOnce(
                  context.nativeThreadId,
                  compactionId,
                  context,
                  false,
                );
              }
              // A completion projected at turn end must not swallow the agent's later real one.
              yield* markSessionCompacted(context.nativeThreadId, compactionId);
            }
          } else if (mcpIdentity !== undefined) {
            const toolName = `${mcpIdentity.server}.${mcpIdentity.tool}`;
            const input =
              mcpIdentity.input ?? unknownRecord(rawInputRecord?.arguments) ?? rawInputRecord ?? {};
            let output = rawOutput === undefined ? undefined : acpMcpToolCallOutput(rawOutput);
            const resolvedT3Tool = resolveT3McpToolId(toolName);
            const isHtmlRender = resolvedT3Tool === HTML_RENDER_TOOL_NAME;
            const isError =
              compactDynamicToolOutput(output)?.isError === true ||
              compactDynamicToolOutput(rawOutputRecord?.result)?.isError === true;
            const callInputKey =
              resolvedT3Tool !== null && !isHtmlRender
                ? `${toolCall.toolCallId}\0${resolvedT3Tool}\0${McpProviderSessions.hashToolInput(input)}`
                : undefined;
            if (
              status === "completed" &&
              resolvedT3Tool !== null &&
              callInputKey !== undefined &&
              isError
            ) {
              // Unwrapping `{ result: { isError: true, content/structuredContent } }` drops the
              // error flag (and diagnostic content when structuredContent is also present);
              // preserve the diagnostic error envelope and remember it across summary replays.
              const rawResult = unknownRecord(rawOutputRecord?.result);
              if (compactDynamicToolOutput(output)?.isError !== true) {
                output =
                  rawResult !== undefined && compactDynamicToolOutput(rawResult)?.isError === true
                    ? rawResult
                    : output === undefined
                      ? { isError: true }
                      : Array.isArray(output)
                        ? { isError: true, content: output }
                        : typeof output === "object" && output !== null
                          ? { ...(output as Record<string, unknown>), isError: true }
                          : { isError: true, content: [{ type: "text", text: String(output) }] };
              }
              context.blockedInputRecoveryKeys.add(callInputKey);
              context.claimedToolResults.set(callInputKey, output);
            }
            if (
              resolvedT3Tool !== null &&
              (status === "failed" || (status === "completed" && isError))
            ) {
              // A failed call may have completed on T3's MCP server before the provider lost its result.
              if (isHtmlRender) {
                if (previous?.status !== "failed" && previous?.status !== "completed") {
                  yield* mcpSessions.takeHtmlRender(
                    context.input.threadId,
                    input,
                    htmlRenderFromToolItem({ toolName, output }),
                  );
                }
              } else if (callInputKey !== undefined) {
                const reportedError = compactT3McpToolOutput(resolvedT3Tool, output);
                context.blockedInputRecoveryKeys.add(callInputKey);
                // Only drain when the failed call reported an explicit output to match;
                // a bare failure without output must not consume a sibling's cached record.
                if (
                  !context.drainedToolResultKeys.has(callInputKey) &&
                  reportedError !== undefined
                ) {
                  const drained = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedT3Tool,
                    input,
                    reportedError,
                  );
                  if (drained !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                  }
                }
              }
            }
            if (status === "completed" && isHtmlRender && !isError) {
              const reportedPage = htmlRenderFromToolItem({ toolName, output });
              // Antigravity replaces MCP results with summaries, including on repeated completions.
              const previousPage = htmlRenderFromToolItem({
                toolName,
                output: acpMcpToolCallOutput(previous?.data.rawOutput ?? previous?.data.content),
              });
              const page = reportedPage
                ? yield* mcpSessions.takeHtmlRender(context.input.threadId, input, reportedPage)
                : (previousPage ??
                  (yield* mcpSessions.takeHtmlRender(context.input.threadId, input)));
              if (reportedPage === undefined && page !== undefined) {
                output = { htmlRender: page };
                context.tools.set(toolCall.toolCallId, {
                  ...toolCall,
                  data: { ...toolCall.data, rawOutput: output },
                });
              }
            }
            if (
              status === "completed" &&
              resolvedT3Tool !== null &&
              callInputKey !== undefined &&
              !isError
            ) {
              const reportedOutput = compactT3McpToolOutput(resolvedT3Tool, output);
              // ACP runtimes may omit or summarize MCP results, including across repeated or
              // interleaved in_progress updates. Claims are keyed by (callId, tool, inputHash).
              const claimedOutput = context.claimedToolResults.get(callInputKey);
              if (reportedOutput !== undefined) {
                context.claimedToolResults.set(callInputKey, reportedOutput);
                if (!context.drainedToolResultKeys.has(callInputKey)) {
                  const drained = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedT3Tool,
                    input,
                    reportedOutput,
                  );
                  if (drained !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                  }
                }
              } else {
                let recoveredOutput = claimedOutput;
                if (
                  recoveredOutput === undefined &&
                  projectedStatus === undefined &&
                  !context.blockedInputRecoveryKeys.has(callInputKey) &&
                  !context.attemptedInputRecoveryKeys.has(callInputKey)
                ) {
                  context.attemptedInputRecoveryKeys.add(callInputKey);
                  recoveredOutput = yield* mcpSessions.takeToolResult(
                    context.input.threadId,
                    resolvedT3Tool,
                    input,
                    undefined,
                  );
                  if (recoveredOutput !== undefined) {
                    context.drainedToolResultKeys.add(callInputKey);
                    recoveredOutput = withinRecoveredImageBudget(context, recoveredOutput);
                  }
                }
                if (recoveredOutput !== undefined) {
                  context.claimedToolResults.set(callInputKey, recoveredOutput);
                  output = recoveredOutput;
                }
              }
            }
            turnItem = {
              ...base,
              title: null,
              ...mcpToolPresentation({
                serverName: mcpIdentity.server,
                toolName: mcpIdentity.tool,
                source: unknownRecord(
                  (unknownRecord(rawOutputRecord?.result) ?? rawOutputRecord)?._meta,
                )?.source,
              }),
              type: "dynamic_tool",
              toolName,
              input,
              ...(output === undefined ? {} : { output }),
            };
            yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
            yield* rearmDeferredFinalize(context);
            return;
          } else {
            turnItem = buildAcpStandardToolTurnItem({
              base,
              toolCall,
              status,
              title,
              rawInput,
              rawInputRecord,
              rawOutput,
              changes,
              path,
              diffText,
              monitorCommand,
              projectAsCommandExecution,
              inputVariant,
            });
          }
          yield* emitProviderEvent({ type: "turn_item.updated", driver, turnItem });
          if (
            projectedStatus === undefined &&
            flavor.subagentsOutlivingPrompt !== undefined &&
            flavor.toolMayChangeOutlivingSubagents?.(toolCall) === true &&
            ((previousStatus !== "running" && status === "running") ||
              (previous?.status !== "completed" && toolCall.status === "completed"))
          ) {
            yield* reconcileOutlivingSubagents(
              context,
              emitOptions?.remainingBudget === undefined
                ? undefined
                : { remainingBudget: emitOptions.remainingBudget },
            );
          }
          yield* rearmDeferredFinalize(context);
        });

        /**
         * Notices have no id; each is its own item, numbered by the turn's item count.
         * A notice is not conversation content, so an open message keeps streaming across it.
         */
        const emitNotice = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notice: {
            readonly severity: string;
            readonly title: string;
            readonly description?: string;
          },
        ) {
          const nativeItemId = `${context.nativeTurnId}:notice:${context.itemOrdinals.size}`;
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: providerTurnItemId(nativeItemId),
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              type: "system_notice",
              status: "completed",
              // Severity is an open set; an unknown value gets the plain presentation.
              level:
                notice.severity === "warning" || notice.severity === "error"
                  ? notice.severity
                  : "info",
              title: notice.title,
              message:
                notice.description === undefined
                  ? notice.title
                  : `${notice.title}\n\n${notice.description}`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });

        const emitPlan = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          update: AcpPlanUpdate,
          sessionScoped: boolean,
        ) {
          yield* closeTextStreams(context);
          let plans = sessionScoped ? plansBySessionId.get(context.nativeThreadId) : context.plans;
          if (plans === undefined) {
            plans = new Map();
            plansBySessionId.set(context.nativeThreadId, plans);
          }
          const existing = plans.get(update.nativePlanId);
          if (update.kind === "removed" && existing === undefined) return;
          const now = yield* DateTime.now;
          let planState = existing;
          if (planState === undefined) {
            const nativeItemId = `${context.nativeTurnId}:plan:${encodeURIComponent(update.nativePlanId)}`;
            planState = {
              id: yield* idAllocator.allocate.plan({
                threadId: context.input.threadId,
                runId: context.input.runId,
                driver,
              }),
              startedAt: now,
              origin: {
                runId: context.input.runId,
                rootNodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemId,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
              },
              latest: null,
            };
          }
          const { origin } = planState;
          const nodeId = providerNodeId(origin.nativeItemId);
          const turnItemId = providerTurnItemId(origin.nativeItemId);
          const planId = planState.id;
          const nativeItemRef = {
            driver,
            nativeId: origin.nativeItemId,
            strength: "weak" as const,
          };
          const base = {
            id: planId,
            threadId: context.input.threadId,
            runId: origin.runId,
            nodeId,
          } as const;
          let plan: OrchestrationV2PlanArtifact;
          if (update.kind === "removed") {
            if (planState.latest === null) return;
            plan = { ...planState.latest, status: "superseded" };
          } else if (update.kind === "items") {
            // A cancelled entry is not outstanding work, and plan steps have no
            // cancelled status, so drop it rather than show it as pending.
            const steps: ReadonlyArray<OrchestrationV2PlanStep> = update.plan.flatMap(
              (step, index) =>
                step.status === "cancelled"
                  ? []
                  : [
                      {
                        id: `acp-step-${index + 1}`,
                        text: nonEmptyText(step.step, `Step ${index + 1}`),
                        status:
                          step.status === "inProgress"
                            ? "running"
                            : step.status === "completed"
                              ? "completed"
                              : "pending",
                      },
                    ],
            );
            const completed =
              update.plan.length > 0 && steps.every((step) => step.status === "completed");
            plan = {
              ...base,
              status: completed ? "completed" : "active",
              kind: "todo_list",
              steps,
              ...(update.explanation == null ? {} : { explanation: update.explanation }),
            };
          } else {
            const markdown =
              update.kind === "markdown"
                ? update.markdown
                : update.kind === "file"
                  ? `Plan file: ${update.uri}`
                  : `[Unsupported ACP plan content: ${update.contentType}]`;
            plan = {
              ...base,
              status: "active",
              kind: "proposed_plan",
              markdown,
            };
          }
          planState.latest = plan;
          plans.set(update.nativePlanId, planState);
          const completed = plan.status === "completed" || plan.status === "superseded";
          const nodeKind = plan.kind === "todo_list" ? "todo_list" : "plan";
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: nodeId,
              threadId: context.input.threadId,
              runId: origin.runId,
              parentNodeId: origin.rootNodeId,
              rootNodeId: origin.rootNodeId,
              kind: nodeKind,
              status: completed ? "completed" : "running",
              countsForRun: false,
              providerThreadId: origin.providerThreadId,
              providerTurnId: origin.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: planState.startedAt,
              completedAt: completed ? now : null,
            },
          });
          yield* emitProviderEvent({ type: "plan.updated", driver, plan });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: turnItemId,
              threadId: context.input.threadId,
              runId: origin.runId,
              nodeId,
              providerThreadId: origin.providerThreadId,
              providerTurnId: origin.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: origin.ordinal,
              status: completed ? "completed" : "running",
              title: null,
              startedAt: planState.startedAt,
              completedAt: completed ? now : null,
              updatedAt: now,
              ...(plan.kind === "todo_list"
                ? {
                    type: "todo_list" as const,
                    planId,
                    steps: plan.steps,
                    ...(plan.explanation === undefined ? {} : { explanation: plan.explanation }),
                  }
                : {
                    type: "proposed_plan" as const,
                    planId,
                    markdown: plan.markdown,
                    streaming: !completed,
                  }),
            },
          });
        });

        const appendLoadedHistory =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            notification: EffectAcpSchema.SessionNotification,
            role: "user" | "assistant" | "thought",
            text: string,
            replace = false,
          ) {
            if (text.length === 0 && !replace) return;
            const now = yield* DateTime.now;
            yield* Ref.update(snapshot, (current) => {
              const update = notification.update;
              const sourceMessageId =
                (update.sessionUpdate === "user_message_chunk" ||
                  update.sessionUpdate === "agent_message_chunk" ||
                  update.sessionUpdate === "agent_thought_chunk" ||
                  update.sessionUpdate === "user_message" ||
                  update.sessionUpdate === "agent_message" ||
                  update.sessionUpdate === "agent_thought") &&
                update.messageId
                  ? update.messageId
                  : null;
              const startsNew =
                current.loadingRole !== role ||
                (sourceMessageId !== null && current.loadingMessageId !== sourceMessageId);
              const loadingIndex = startsNew ? current.loadingIndex + 1 : current.loadingIndex;
              const nativeItemId =
                sourceMessageId === null
                  ? `${notification.sessionId}:history:${role}:${loadingIndex}`
                  : `${notification.sessionId}:history:${role}:message:${sourceMessageId}`;
              const messageId = providerMessageId(nativeItemId);
              const key = String(messageId);
              const previous = current.messages.get(key);
              if (previous === undefined) current.order.push(key);
              current.messages.set(key, {
                createdBy: previous?.createdBy ?? (role === "user" ? "user" : "agent"),
                creationSource: previous?.creationSource ?? "provider",
                id: messageId,
                threadId: input.threadId,
                runId: null,
                nodeId: null,
                role: role === "user" ? "user" : "assistant",
                text: replace ? text : `${previous?.text ?? ""}${text}`,
                attachments: [],
                streaming: false,
                createdAt: previous?.createdAt ?? now,
                updatedAt: now,
              });
              return {
                ...current,
                reasoningIds:
                  role === "thought" && !current.reasoningIds.has(messageId)
                    ? new Set(current.reasoningIds).add(messageId)
                    : current.reasoningIds,
                loadingRole: role,
                loadingMessageId: sourceMessageId ?? (startsNew ? null : current.loadingMessageId),
                loadingIndex,
              };
            });
          });

        const offerContinuationRun = Effect.fnUntraced(function* (_sessionId: string) {
          if (continuationRequests === undefined) {
            return false;
          }
          const pending = yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              if (yield* Ref.get(continuationClosed)) return Option.none();
              if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
              if (yield* Ref.get(runtimeRestartRequired)) return Option.none();
              if (yield* Ref.get(continuationRequested)) return Option.none();
              const route = yield* Ref.get(lastTurnRoute);
              if (route === null) return Option.none();
              yield* Ref.set(continuationRequested, true);
              const generation = yield* Ref.updateAndGet(
                continuationGeneration,
                (value) => value + 1,
              );
              const reports = yield* Ref.modify(wakeReports, ({ reports }) => [
                reports,
                { reports, offered: new Set(reports.keys()) },
              ]);
              return Option.some({ route, generation, reports });
            }),
          );
          if (Option.isNone(pending)) return false;
          const { route, generation, reports } = pending.value;
          const notification = backgroundWorkNotification([...reports.values()]);
          yield* Effect.logInfo("orchestration-v2.acp-wake-turn-detected", {
            driver,
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver,
            detail: null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent: () =>
              continuationPermit.withPermit(
                Effect.gen(function* () {
                  if ((yield* Ref.get(continuationGeneration)) === generation) {
                    yield* Ref.set(continuationRequested, false);
                  }
                }),
              ),
            dispatchIfCurrent: (effect) =>
              continuationPermit.withPermit(
                Effect.gen(function* () {
                  const clearIfOwner = Effect.gen(function* () {
                    if ((yield* Ref.get(continuationGeneration)) === generation) {
                      yield* Ref.set(continuationRequested, false);
                    }
                  });
                  if (
                    (yield* Ref.get(stoppedRunQuarantine)) ||
                    (yield* Ref.get(runtimeRestartRequired)) ||
                    (yield* Ref.get(continuationClosed))
                  ) {
                    yield* clearIfOwner;
                    return Option.none();
                  }
                  if ((yield* Ref.get(continuationGeneration)) !== generation) {
                    return Option.none();
                  }
                  if (!(yield* Ref.get(continuationRequested))) return Option.none();
                  // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
                  const exit = yield* Effect.exit(effect);
                  if (Exit.isFailure(exit)) {
                    yield* clearIfOwner;
                    return yield* Effect.failCause(exit.cause);
                  }
                  return Option.some(exit.value);
                }),
              ),
          });
          return true;
        });

        const applyLateBackgroundMutation = Effect.fnUntraced(function* (
          sessionId: string,
          mutation: {
            readonly taskId: string;
            readonly status: "running" | "completed" | "failed";
          },
        ) {
          const taskAlreadyEnded = (yield* Ref.get(endedBackgroundTaskIds)).has(mutation.taskId);
          yield* applyBackgroundTaskMutationRunning(mutation);
          if (mutation.status === "running") {
            if (taskAlreadyEnded && acpPostSettleMonitorPromptShouldSuppress(mutation)) {
              yield* Ref.set(suppressPostSettleMonitorPrompt, true);
            }
            return;
          }
          // Only a new terminal may un-suppress output; re-delivery must not revive monitor ACK chatter.
          if (!taskAlreadyEnded) {
            yield* Ref.set(suppressPostSettleMonitorPrompt, false);
          }
          const activeContext = yield* Ref.get(activeTurn);
          if (activeContext !== null && !activeContext.finalized) {
            const handled = yield* Ref.get(handledBackgroundTaskIdsInActiveTurn);
            if (
              !activeContext.promptSettled &&
              !handled.has(mutation.taskId) &&
              activeContext.toolCallIdsByBackgroundTaskId.has(mutation.taskId)
            ) {
              yield* Ref.update(midTurnUnreportedCompletedTaskIds, (current) =>
                new Set(current).add(mutation.taskId),
              );
            }
            return;
          }
          if (
            postSettleContinuationEnabled &&
            (yield* Ref.get(activeSessionId)) === sessionId &&
            (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
            (yield* hasBufferedContinuationOffer(sessionId))
          ) {
            yield* offerContinuationRun(sessionId);
          }
        });

        // Structured task ends are authoritative, but emitting before prompt
        // settlement marks the result handled and suppresses its continuation.
        const finishRegisteredBackgroundTool = Effect.fnUntraced(function* (mutation: {
          readonly taskId: string;
          readonly status: "completed" | "failed";
          readonly output?: string;
        }) {
          const context = yield* backgroundCommandTurn(mutation.taskId);
          if (context === undefined || (!context.promptSettled && !context.finalized)) return;
          const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
          const tool = toolCallId === undefined ? undefined : context.tools.get(toolCallId);
          if (tool === undefined) return;
          const status = toolStatus(tool.status);
          if (
            status !== "pending" &&
            status !== "running" &&
            !context.backgroundCommands.has(mutation.taskId)
          ) {
            return;
          }
          context.awaitingBackgroundHydration.delete(mutation.taskId);
          const finished = { ...tool, status: mutation.status };
          yield* emitTool(
            context,
            mutation.output === undefined ? finished : setToolOutputText(finished, mutation.output),
            mutation.status,
          );
          yield* rearmDeferredFinalize(context);
        });

        // Output and replays for a detached command land on its row, not in the wake buffer.
        const projectDetachedBackgroundCommand = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          active: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (
            update.sessionUpdate !== "tool_call" &&
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "tool_call_content_chunk"
          ) {
            return false;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
          const owner = [...(yield* Ref.get(detachedBackgroundCommands)).values()].find(
            (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
          );
          if (owner === undefined) return false;
          if (update.sessionUpdate === "tool_call_content_chunk") {
            const existing = owner.tools.get(update.toolCallId);
            if (existing === undefined) return false;
            if (existing.status === "completed" || existing.status === "failed") return true;
            const updated = applyToolContentChunkToState(existing, update);
            if (updated !== existing) yield* emitTool(owner, updated);
            return true;
          }
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag === "ToolCallUpdated") yield* emitTool(owner, event.toolCall);
          }
          return true;
        });

        // A released outliving tool keeps its original row updated when its real completion arrives.
        const projectDetachedUnawaitedTool = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          active: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (
            update.sessionUpdate !== "tool_call" &&
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "tool_call_content_chunk"
          ) {
            return false;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
          if (yield* Ref.get(stoppedRunQuarantine)) return false;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
          const owner =
            (active?.finalized === true &&
            active.finalizedStatus === "completed" &&
            active.unawaitedToolCallIds.has(update.toolCallId) &&
            active.tools.has(update.toolCallId)
              ? active
              : undefined) ?? (yield* Ref.get(detachedUnawaitedTools)).get(update.toolCallId);
          if (owner === undefined) return false;
          if (update.sessionUpdate === "tool_call_content_chunk") {
            const existing = owner.tools.get(update.toolCallId);
            if (existing === undefined) return false;
            if (existing.status === "completed" || existing.status === "failed") return true;
            const updated = applyToolContentChunkToState(existing, update);
            if (updated !== existing) yield* emitTool(owner, updated);
            return true;
          }
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag === "ToolCallUpdated") yield* emitTool(owner, event.toolCall);
          }
          return true;
        });

        const isDetachedToolNotification = Effect.fnUntraced(function* (
          liveContext: ActiveAcpTurn | null,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (
            liveContext === null ||
            liveContext.finalized ||
            notification.sessionId !== liveContext.nativeThreadId ||
            notification.sessionId !== (yield* Ref.get(activeSessionId))
          ) {
            return false;
          }
          const update = notification.update;
          if (
            update.sessionUpdate !== "tool_call" &&
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "tool_call_content_chunk"
          ) {
            return false;
          }
          if (liveContext.tools.has(update.toolCallId)) return false;
          if (
            [...(yield* Ref.get(detachedBackgroundCommands)).values()].some(
              (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
            )
          ) {
            return true;
          }
          return (
            !(yield* Ref.get(stoppedRunQuarantine)) &&
            (yield* Ref.get(detachedUnawaitedTools)).has(update.toolCallId)
          );
        });

        const notificationOffersContinuation = (
          notification: EffectAcpSchema.SessionNotification,
        ): boolean =>
          followsAgentWorkState
            ? acpRootSessionUpdateIngestsOutput(notification) ||
              notification.update.sessionUpdate === "user_message" ||
              notification.update.sessionUpdate === "user_message_chunk" ||
              (notification.update.sessionUpdate === "state_update" &&
                notification.update.state === "running")
            : acpPostSettleContinuationOfferEvidence(notification, flavor);

        const bufferedNotificationOffersContinuation = (
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          if (
            notificationOffersContinuation(notification) ||
            notification.update.sessionUpdate === "tool_call_content_chunk"
          ) {
            return true;
          }
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call_update") return false;
          const seed = pendingContinuationToolSeeds
            .get(notification.sessionId)
            ?.get(update.toolCallId);
          if (seed === undefined) return false;
          return parseSessionUpdateEvent(notification).events.some((event) => {
            if (event._tag !== "ToolCallUpdated") return false;
            const merged = mergeToolCallState(seed, event.toolCall);
            const toolCall = flavor.normalizeToolCall?.(merged) ?? merged;
            return toolCall.status === "completed" || toolCall.status === "failed";
          });
        };

        const hasBufferedContinuationOffer = Effect.fnUntraced(function* (sessionId: string) {
          if (
            (yield* Ref.get(wakeBuffer)).some(
              (notification) =>
                notification.sessionId === sessionId &&
                bufferedNotificationOffersContinuation(notification),
            )
          ) {
            return true;
          }
          return (yield* Ref.get(pendingContinuationLiveEvents)).some(
            (item) =>
              item.sessionId === sessionId &&
              (item.event._tag === "requestResumed" ||
                (item.event._tag === "notification" &&
                  bufferedNotificationOffersContinuation(item.event.notification))),
          );
        });

        const wakeBufferOwnsToolCall = Effect.fnUntraced(function* (
          sessionId: string,
          toolCallId: string,
        ) {
          if (
            pendingContinuationToolSeeds.get(sessionId)?.has(toolCallId) === true ||
            pendingWakeTools.get(sessionId)?.has(toolCallId) === true
          ) {
            return true;
          }
          const matches = (bufferedNotification: EffectAcpSchema.SessionNotification) =>
            bufferedNotification.sessionId === sessionId &&
            (bufferedNotification.update.sessionUpdate === "tool_call" ||
              bufferedNotification.update.sessionUpdate === "tool_call_update" ||
              bufferedNotification.update.sessionUpdate === "tool_call_content_chunk") &&
            bufferedNotification.update.toolCallId === toolCallId;
          if ((yield* Ref.get(wakeBuffer)).some(matches)) return true;
          return (yield* Ref.get(pendingContinuationLiveEvents)).some(
            (item) =>
              item.sessionId === sessionId &&
              item.event._tag === "notification" &&
              matches(item.event.notification),
          );
        });

        const isBufferedWakeOwnedToolNotification = Effect.fnUntraced(function* (
          liveContext: ActiveAcpTurn | null,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (
            liveContext === null ||
            liveContext.finalized ||
            liveContext.isContinuationTurn ||
            notification.sessionId !== liveContext.nativeThreadId
          ) {
            return false;
          }
          const update = notification.update;
          if (
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "tool_call_content_chunk"
          ) {
            return false;
          }
          if (liveContext.tools.has(update.toolCallId)) return false;
          if (notificationTargetsCarriedOverSubagent(liveContext, notification)) return false;
          return yield* wakeBufferOwnsToolCall(notification.sessionId, update.toolCallId);
        });

        const bufferPostSettleWake = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (!postSettleContinuationEnabled || continuationRequests === undefined) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: false,
            };
          }
          if (yield* Ref.get(stoppedRunQuarantine)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (rootSessionId === null || notification.sessionId !== rootSessionId) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: false,
            };
          }
          const projectedDetachedUnawaitedTool = yield* projectDetachedUnawaitedTool(
            notification,
            null,
          );
          if (yield* Ref.get(runtimeRestartRequired)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          if (!acpPostSettleWakeEvidence(notification, flavor)) {
            if (
              !projectedDetachedUnawaitedTool &&
              notification.update.sessionUpdate === "tool_call_content_chunk"
            ) {
              const sessionPending = pendingWakeTools.get(notification.sessionId);
              const pendingTool = sessionPending?.get(notification.update.toolCallId);
              if (pendingTool !== undefined) {
                sessionPending!.set(
                  notification.update.toolCallId,
                  applyToolContentChunkToState(pendingTool, notification.update),
                );
                return {
                  buffered: false,
                  offerContinuation: false,
                  stopProcessing: true,
                };
              }
              if (
                yield* wakeBufferOwnsToolCall(
                  notification.sessionId,
                  notification.update.toolCallId,
                )
              ) {
                yield* appendWakeNotification(notification);
                return {
                  buffered: true,
                  offerContinuation: false,
                  stopProcessing: true,
                };
              }
            }
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: projectedDetachedUnawaitedTool,
            };
          }
          const update = notification.update;
          let alreadyHandledToolUpdate = false;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            yield* trackRunningBackgroundTools(notification);
            // Long-timeout get_command_or_subagent_output consumption ends with TaskOutput alone.
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const proposedPlanMarkdown = flavor.extractProposedPlanMarkdown?.(toolCall);
              if (proposedPlanMarkdown !== undefined && proposedPlanMarkdown.length > 0) {
                yield* captureProposedPlan({ planMarkdown: proposedPlanMarkdown });
              }
              const toolTaskId = flavor.extractBackgroundTaskId?.(toolCall);
              if (
                toolTaskId !== undefined &&
                (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(toolTaskId)
              ) {
                alreadyHandledToolUpdate = true;
              }
              if (flavor.extractBackgroundTaskCompletion !== undefined) {
                for (const completion of flavor.extractBackgroundTaskCompletion(toolCall)) {
                  alreadyHandledToolUpdate =
                    alreadyHandledToolUpdate ||
                    (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(completion.taskId);
                  yield* applyBackgroundTaskMutationRunning(completion);
                }
              }
            }
            const sessionPending = pendingWakeTools.get(notification.sessionId);
            const pendingTool = sessionPending?.get(update.toolCallId);
            if (pendingTool !== undefined && !projectedDetachedUnawaitedTool) {
              let mergedPending = pendingTool;
              for (const event of parseSessionUpdateEvent(notification).events) {
                if (event._tag !== "ToolCallUpdated") continue;
                const merged = mergeToolCallState(mergedPending, event.toolCall);
                mergedPending = flavor.normalizeToolCall?.(merged) ?? merged;
              }
              const becameTerminal =
                mergedPending.status === "completed" || mergedPending.status === "failed";
              if (!becameTerminal) {
                sessionPending!.set(update.toolCallId, mergedPending);
                return {
                  buffered: false,
                  offerContinuation: false,
                  stopProcessing: true,
                };
              }
              sessionPending!.delete(update.toolCallId);
              if (sessionPending!.size === 0) {
                pendingWakeTools.delete(notification.sessionId);
              }
              if (!alreadyHandledToolUpdate) {
                const seeds = pendingContinuationToolSeeds.get(notification.sessionId) ?? new Map();
                seeds.set(update.toolCallId, { ...pendingTool });
                pendingContinuationToolSeeds.set(notification.sessionId, seeds);
              }
            }
          }
          const backgroundWorkRunning = (yield* Ref.get(runningBackgroundTaskIds)).size > 0;
          const handledInTurnCount = (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size;
          // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
          const isInTurnHandledAgentChatter =
            handledInTurnCount > 0 &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk");
          const isTerminalCompactionUpdate = (
            candidate: EffectAcpSchema.SessionUpdate,
          ): candidate is Extract<
            EffectAcpSchema.SessionUpdate,
            { readonly sessionUpdate: "compaction_update" }
          > =>
            candidate.sessionUpdate === "compaction_update" &&
            (candidate.status === "completed" ||
              candidate.status === "failed" ||
              candidate.status === "cancelled");
          let consumeCompletedCompaction = false;
          if (
            !followsAgentWorkState &&
            isTerminalCompactionUpdate(update) &&
            !(yield* Ref.get(continuationRequested)) &&
            !(yield* hasBufferedContinuationOffer(notification.sessionId)) &&
            !(yield* hasPreservedContinuationWork(notification.sessionId))
          ) {
            consumeCompletedCompaction = true;
            const finishedCompactionId = update.compactionId;
            const matchesFinishedCompaction = (candidate: EffectAcpSchema.SessionNotification) =>
              candidate.sessionId === notification.sessionId &&
              compactionIdOfNotification(candidate) === finishedCompactionId;
            const previousWake = yield* Ref.get(wakeBuffer);
            const filteredWake = previousWake.filter((item) => !matchesFinishedCompaction(item));
            const previousLive = yield* Ref.get(pendingContinuationLiveEvents);
            const filteredLive = previousLive.filter(
              (item) =>
                item.sessionId !== notification.sessionId ||
                item.event._tag !== "notification" ||
                !matchesFinishedCompaction(item.event.notification),
            );
            const isInertDetachedMetadata = (candidate: EffectAcpSchema.SessionNotification) =>
              !acpPostSettleWakeEvidence(candidate, flavor) &&
              candidate.update.sessionUpdate !== "tool_call_content_chunk";
            const remainingSessionWake = filteredWake.filter(
              (item) => item.sessionId === notification.sessionId,
            );
            const remainingSessionLive = filteredLive.filter(
              (item) => item.sessionId === notification.sessionId,
            );
            const onlyInertMetadataRemains =
              remainingSessionWake.every(isInertDetachedMetadata) &&
              remainingSessionLive.every(
                (item) =>
                  item.event._tag === "inferredClose" ||
                  (item.event._tag === "notification" &&
                    isInertDetachedMetadata(item.event.notification)),
              );
            const nextWake = onlyInertMetadataRemains
              ? filteredWake.filter((item) => item.sessionId !== notification.sessionId)
              : filteredWake;
            const nextLive = onlyInertMetadataRemains
              ? filteredLive.filter((item) => item.sessionId !== notification.sessionId)
              : filteredLive;
            if (nextWake.length !== previousWake.length) {
              yield* Ref.set(wakeBuffer, nextWake);
              const stillHasSessionWake = nextWake.some(
                (item) => item.sessionId === notification.sessionId,
              );
              if (!stillHasSessionWake) {
                yield* Ref.update(inferredWakeClosed, (current) =>
                  current?.sessionId === notification.sessionId ? null : current,
                );
              }
            }
            if (nextLive.length !== previousLive.length) {
              yield* Ref.set(pendingContinuationLiveEvents, nextLive);
            }
          }
          // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
          let buffered = false;
          if (
            !alreadyHandledToolUpdate &&
            !projectedDetachedUnawaitedTool &&
            !isInTurnHandledAgentChatter &&
            !consumeCompletedCompaction &&
            acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
          ) {
            yield* appendWakeNotification(notification);
            buffered = true;
          }
          if (!bufferedNotificationOffersContinuation(notification)) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          if (backgroundWorkRunning) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          if (alreadyHandledToolUpdate) {
            if (!(yield* Ref.get(continuationRequested))) {
              const keptPendingWakeTools = new Map(pendingWakeTools);
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(inferredWakeClosed, null);
              yield* resetBufferedWakeState;
              for (const [sid, tools] of keptPendingWakeTools) {
                pendingWakeTools.set(sid, tools);
              }
            }
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          // Preserve wake frames for other tasks until their completion offers.
          if (isInTurnHandledAgentChatter) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
            };
          }
          return {
            buffered,
            offerContinuation: true,
            stopProcessing: true,
          };
        });

        let applyFinalizedActiveTurnSubagentTerminal: (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) => Effect.Effect<boolean> = () => Effect.succeed(false);

        const projectAgentTerminalUpdate = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          context: ActiveAcpTurn | null,
        ) {
          const update = notification.update;
          if (
            update.sessionUpdate !== "terminal_update" &&
            update.sessionUpdate !== "terminal_output_chunk"
          ) {
            return false;
          }
          const terminalKey = sessionScopedId(notification.sessionId, update.terminalId);
          const next = applyAcpAgentTerminalUpdate(agentTerminalsById.get(terminalKey), update);
          agentTerminalsById.set(terminalKey, next);
          if (context === null || notification.sessionId !== context.nativeThreadId) return true;
          const status =
            next.exitStatus === undefined
              ? ("inProgress" as const)
              : next.exitStatus.exitCode === 0
                ? ("completed" as const)
                : ("failed" as const);
          const embeddedToolCallIds = toolCallIdsByAgentTerminalId.get(terminalKey);
          const linked = embeddedToolCallIds !== undefined && embeddedToolCallIds.size > 0;
          const projectedToolCallIds = linked
            ? [...embeddedToolCallIds]
            : [`acp-agent-terminal:${update.terminalId}`];
          const output = next.output.slice(-MAX_AGENT_TERMINAL_OUTPUT_CHARS);
          for (const toolCallId of projectedToolCallIds) {
            const existing = context.tools.get(toolCallId);
            const seeded: AcpToolCallState =
              existing ??
              ({
                toolCallId,
                kind: "execute",
                title: next.command ?? "Terminal",
                status,
                ...(next.command === undefined ? {} : { command: next.command }),
                data: { toolCallId },
              } satisfies AcpToolCallState);
            yield* emitTool(
              context,
              setToolOutputText(
                {
                  ...seeded,
                  // An agent-reported tool owns its status; terminal state only drives the synthetic one.
                  status: (linked ? existing?.status : undefined) ?? status,
                  ...(next.command === undefined ? {} : { command: next.command }),
                },
                output,
              ),
            );
          }
          return true;
        });

        const idleErrorFailure = (error: EffectAcpSchema.PromptResponse["error"]) =>
          flavor.promptFailure?.(
            new EffectAcpErrors.AcpRequestError({
              code: error?.code ?? -32603,
              errorMessage: error?.message ?? "Provider turn failed.",
              ...(error?.data === undefined ? {} : { data: error.data }),
            }),
          ) ??
          makeProviderFailure({
            message: error?.message,
            code: error == null ? null : String(error.code),
            class: "provider_error",
          });

        const stopReasonFailure = (
          stopReason: EffectAcpSchema.StopReason | null | undefined,
          error: EffectAcpSchema.PromptResponse["error"],
        ) => {
          if (stopReason === "error") return idleErrorFailure(error);
          const message = acpUnfinishedStopMessage(stopReason);
          return message === undefined
            ? undefined
            : makeProviderFailure({ message, code: stopReason, class: "provider_error" });
        };

        const settleIdleWork = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ): Effect.fn.Return<void> {
          if (
            !followsAgentWorkState ||
            context.finalized ||
            (!context.workAccepted && !context.interrupted) ||
            agentWork?.state !== "idle" ||
            agentRequests.size > 0
          )
            return;
          const work = agentWork;
          // Native close sends cancelled idle before acknowledging the user's Stop.
          if (work.stopReason === "cancelled" && pendingStopCloseTurn === context) {
            context.interrupted = true;
          }
          const failure = context.interrupted
            ? undefined
            : stopReasonFailure(work.stopReason, work.error);
          if (failure !== undefined) yield* terminalizeOpenForegroundTools(context, "failed");
          yield* finalizeTurn(
            context,
            failure !== undefined
              ? "failed"
              : work.stopReason === "cancelled"
                ? "cancelled"
                : "completed",
            failure,
          );
        });

        const awaitRequestTurn = Effect.fnUntraced(function* (generation: number) {
          if (
            !followsAgentWorkState &&
            !(postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
          )
            return true;
          while (true) {
            const waiting = yield* runRuntimeCallbackAtGeneration(
              generation,
              Effect.gen(function* () {
                if (
                  (yield* Ref.get(stoppedRunQuarantine)) ||
                  (yield* Ref.get(runtimeRestartRequired))
                ) {
                  return { _tag: "cancel" as const };
                }
                const current = yield* Ref.get(activeTurn);
                if (current !== null && !current.finalized) {
                  if (current.awaitingWakeReplay) {
                    return {
                      _tag: "awaitWakeReplay" as const,
                      completed: current.wakeReplayCompleted,
                    };
                  }
                  return { _tag: "ready" as const };
                }
                if (current !== null) {
                  return { _tag: "awaitFinalize" as const, completed: current.completed };
                }
                const sessionId = yield* Ref.get(activeSessionId);
                if (sessionId !== null) yield* offerContinuationRun(sessionId);
                return { _tag: "awaitTurn" as const, attached: turnAttached };
              }),
            );
            if (Option.isNone(waiting)) return yield* Effect.never;
            if (waiting.value._tag === "cancel") return false;
            if (waiting.value._tag === "ready") return true;
            if (waiting.value._tag === "awaitWakeReplay") {
              yield* options.testHooks?.onAwaitWakeReplay?.() ?? Effect.void;
              yield* Deferred.await(waiting.value.completed);
              continue;
            }
            if (waiting.value._tag === "awaitFinalize") {
              yield* Deferred.await(waiting.value.completed);
              continue;
            }
            if (!(yield* Deferred.await(waiting.value.attached))) return false;
          }
        });

        const holdingAgentRequest =
          (generation: number) =>
          <A, E, R>(effect: Effect.Effect<A, E, R>) =>
            Effect.suspend(() =>
              !followsAgentWorkState &&
              !(postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
                ? effect
                : Effect.acquireUseRelease(
                    (options.testHooks?.beforePermissionAdmissionPermit?.() ?? Effect.void).pipe(
                      Effect.andThen(
                        runRuntimeCallbackAtGeneration(
                          generation,
                          Effect.sync(() => {
                            const token = {};
                            agentRequests.add(token);
                            return token;
                          }),
                        ),
                      ),
                    ),
                    (token) => (Option.isNone(token) ? Effect.never : effect),
                    (token) =>
                      runRuntimeCallbackAtGeneration(
                        generation,
                        Effect.gen(function* () {
                          if (Option.isSome(token)) agentRequests.delete(token.value);
                          const context = yield* Ref.get(activeTurn);
                          if (context !== null) yield* settleIdleWork(context);
                          if (context !== null && flavor.wakeOnDetachedRequest) {
                            if (context.awaitingWakeReplay) {
                              context.queuedContinuationEvents.push({ _tag: "requestResumed" });
                            } else {
                              // The agent goes on with its reply once the request is answered.
                              if (flavor.replyEndsWithUsageUpdate === true)
                                context.replyOpen = true;
                              context.steerBoundary?.onReplyResumed?.();
                              yield* rearmDeferredFinalize(context);
                            }
                          }
                        }),
                      ).pipe(Effect.asVoid),
                  ),
            );

        const recordLoadedHistory = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          live: boolean,
        ) {
          const update = notification.update;
          if (
            notification.sessionId !==
            ((yield* Ref.get(loadingSessionId)) ?? (yield* Ref.get(activeSessionId)))
          )
            return;
          if (
            update.sessionUpdate === "user_message_chunk" ||
            update.sessionUpdate === "agent_message_chunk" ||
            update.sessionUpdate === "agent_thought_chunk"
          ) {
            const text = acpContentBlockDisplayText(update.content);
            if (text === undefined) return;
            const lateBackgroundMutations =
              update.content.type === "text"
                ? (flavor.extractBackgroundToolMutation?.(text) ?? [])
                : [];
            if (live) {
              for (const lateBackgroundMutation of lateBackgroundMutations) {
                yield* applyLateBackgroundMutation(notification.sessionId, lateBackgroundMutation);
              }
            }
            if (lateBackgroundMutations.length === 0 && !acpIsMonitorChatter(text)) {
              yield* appendLoadedHistory(
                notification,
                update.sessionUpdate === "user_message_chunk"
                  ? "user"
                  : update.sessionUpdate === "agent_thought_chunk"
                    ? "thought"
                    : "assistant",
                text,
              );
            }
          } else if (
            update.sessionUpdate === "user_message" ||
            update.sessionUpdate === "agent_message" ||
            update.sessionUpdate === "agent_thought"
          ) {
            if (update.content === undefined) return;
            const text = (update.content ?? [])
              .flatMap((content) => {
                const display = acpContentBlockDisplayText(content);
                return display === undefined ? [] : [display];
              })
              .join("\n");
            yield* appendLoadedHistory(
              notification,
              update.sessionUpdate === "user_message"
                ? "user"
                : update.sessionUpdate === "agent_thought"
                  ? "thought"
                  : "assistant",
              text,
              true,
            );
          } else if (
            update.sessionUpdate === "tool_call" ||
            update.sessionUpdate === "tool_call_update" ||
            update.sessionUpdate === "plan" ||
            update.sessionUpdate === "plan_update" ||
            update.sessionUpdate === "plan_removed"
          ) {
            yield* Ref.update(snapshot, (current) => ({
              ...current,
              loadingRole: null,
              loadingMessageId: null,
            }));
          }
        });

        const matchesActiveOutcomeCheck = (
          context: ActiveAcpTurn,
          check: AcpPromptOutcomeCheck | undefined,
          promptSequence: number | null | undefined,
          targetCheck: AcpPromptOutcomeCheck | undefined = context.latestOutcomeCheck,
          targetPromptSequence: number = context.promptSequence,
        ): boolean =>
          sameOutcomeCheckIdentity(check, targetCheck) &&
          (promptSequence == null || promptSequence === targetPromptSequence);

        const hasPendingUsageOutcomeCheck = (
          context: ActiveAcpTurn,
          exclude?: { readonly check: AcpPromptOutcomeCheck },
        ): boolean => {
          const check = context.latestOutcomeCheck;
          for (const entry of context.pendingUsageOutcomeChecks) {
            if (entry === exclude) continue;
            if (
              matchesActiveOutcomeCheck(
                context,
                entry.check,
                entry.promptSequence ?? entry.attachedPromptSequence,
                check,
              ) ||
              (entry.preserveForContinuation === true &&
                (entry.attachedPromptSequence == null ||
                  entry.attachedPromptSequence === context.promptSequence))
            ) {
              return true;
            }
          }
          return false;
        };

        const triggerDeferredUsageOutcomeCheck = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ) {
          const checkOutcome = context.latestOutcomeCheck;
          if (
            !context.promptSettled ||
            context.finalized ||
            (context.capturedWakeFailure !== undefined && !context.capturedWakeFailureTentative) ||
            checkOutcome === undefined
          ) {
            return;
          }
          const checkPromptSequence = context.promptSequence;
          const checkGeneration = yield* Ref.get(runtimeCallbackGeneration);
          const checkDeadline =
            (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
          const remainingCheckBudget = Effect.map(Clock.currentTimeMillis, (now) => {
            const remaining = checkDeadline - now;
            return remaining > 0 ? Duration.millis(remaining) : undefined;
          });
          const checkEntry = {
            check: checkOutcome,
            source: "usage" as const,
            promptSequence: checkPromptSequence,
            outcome: yield* Deferred.make<
              AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
              never
            >(),
          };
          let observedOwnUserInputIndex: number | undefined = undefined;
          context.pendingUsageOutcomeChecks.add(checkEntry);
          yield* checkTurnOutcomeFiltered(
            context,
            checkOutcome,
            {
              reportProgress: true,
              onOwnUserInputIndex: (stepIndex) => {
                observedOwnUserInputIndex = stepIndex;
              },
            },
            remainingCheckBudget,
          ).pipe(
            Effect.tap((outcome) => Deferred.succeed(checkEntry.outcome, outcome)),
            Effect.flatMap((outcome) => {
              if (outcome === "inconclusive" || outcome === undefined) return Effect.void;
              return runRuntimeCallbackAtGeneration(
                checkGeneration,
                Effect.gen(function* () {
                  if (
                    context.finalized ||
                    !matchesActiveOutcomeCheck(context, checkOutcome, checkPromptSequence)
                  ) {
                    return;
                  }
                  if (outcome !== "completed") {
                    const preReplacementOwnership =
                      (context.hasReplacementPrompt ||
                        checkOutcome.errorOwnedAfterOwnUserInput === true) &&
                      checkOutcome.ownUserInputIndex !== undefined &&
                      observedOwnUserInputIndex === undefined &&
                      outcome.evidenceId !== undefined;
                    if (preReplacementOwnership) {
                      if (
                        context.capturedWakeFailure === undefined ||
                        context.capturedWakeFailureTentative
                      ) {
                        context.capturedWakeFailure = outcome;
                        context.capturedWakeFailureTentative = true;
                        context.capturedWakeFailureOwnershipCheck = checkOutcome;
                      }
                      return;
                    }
                    context.capturedWakeFailure = outcome;
                    context.capturedWakeFailureTentative = false;
                    context.capturedWakeFailureOwnershipCheck = undefined;
                    context.lastCheckedOutcomeFailure = {
                      check: checkOutcome,
                      promptSequence: checkPromptSequence,
                      failure: outcome,
                    };
                    return;
                  }
                  if (context.capturedWakeFailureTentative) {
                    context.capturedWakeFailure = undefined;
                    context.capturedWakeFailureTentative = false;
                    context.capturedWakeFailureOwnershipCheck = undefined;
                  }
                  if (
                    context.providerRetry?.confirmOnOutcome !== true ||
                    context.capturedWakeFailure !== undefined ||
                    hasPendingUsageOutcomeCheck(context, checkEntry)
                  ) {
                    return;
                  }
                  yield* emitProviderRetry(context, "completed");
                }),
              ).pipe(Effect.asVoid);
            }),
            Effect.ensuring(
              Deferred.succeed(checkEntry.outcome, "inconclusive").pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    context.pendingUsageOutcomeChecks.delete(checkEntry);
                  }),
                ),
                Effect.ignore,
              ),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const applyLateWakeTurnEvidenceBoundaryToActiveTurn = (
          turn: ActiveAcpTurn | null,
          sessionId: string,
          stepIndex: number | undefined,
        ) => {
          if (
            turn === null ||
            turn.finalized ||
            turn.isContinuationTurn ||
            turn.nativeThreadId !== sessionId ||
            stepIndex === undefined
          ) {
            return;
          }
          if (
            turn.lateWakeTurnEvidenceBoundary !== undefined &&
            stepIndex <= turn.lateWakeTurnEvidenceBoundary
          ) {
            return;
          }
          turn.lateWakeTurnEvidenceBoundary = stepIndex;
          if (turn.turnOutcomeCheck !== undefined) {
            turn.turnOutcomeCheck = boundOutcomeCheckTurnEvidence(turn.turnOutcomeCheck, stepIndex);
          }
          if (turn.latestOutcomeCheck !== undefined) {
            turn.latestOutcomeCheck = boundOutcomeCheckTurnEvidence(
              turn.latestOutcomeCheck,
              stepIndex,
            );
          }
          if (turn.inactivityOutcomeCheck !== undefined) {
            turn.inactivityOutcomeCheck = boundOutcomeCheckTurnEvidence(
              turn.inactivityOutcomeCheck,
              stepIndex,
            );
          }
        };

        const applyLateWakeBoundaryToActiveTurn = (
          turn: ActiveAcpTurn | null,
          sessionId: string,
          failure: AcpPromptOutcomeFailure,
        ) => {
          if (
            turn === null ||
            turn.finalized ||
            turn.isContinuationTurn ||
            turn.nativeThreadId !== sessionId ||
            failure.evidenceId === undefined
          ) {
            return;
          }
          const evidenceId = failure.evidenceId;
          turn.lateWakeErrorBoundary =
            turn.lateWakeErrorBoundary === undefined
              ? evidenceId
              : Math.max(turn.lateWakeErrorBoundary, evidenceId);
          turn.lateWakeTurnEvidenceBoundary =
            turn.lateWakeTurnEvidenceBoundary === undefined
              ? evidenceId
              : Math.max(turn.lateWakeTurnEvidenceBoundary, evidenceId);
          if (turn.turnOutcomeCheck !== undefined) {
            turn.turnOutcomeCheck = boundOutcomeCheck(turn.turnOutcomeCheck, evidenceId, {
              excludePriorTurnEvidence: true,
            });
          }
          if (turn.latestOutcomeCheck !== undefined) {
            turn.latestOutcomeCheck = boundOutcomeCheck(turn.latestOutcomeCheck, evidenceId, {
              excludePriorTurnEvidence: true,
            });
          }
          if (turn.inactivityOutcomeCheck !== undefined) {
            turn.inactivityOutcomeCheck = boundOutcomeCheck(
              turn.inactivityOutcomeCheck,
              evidenceId,
              {
                excludePriorTurnEvidence: true,
              },
            );
          }
        };

        const launchPostSettleWakeOutcomeCheck = Effect.fnUntraced(function* (checkInput: {
          readonly sessionId: string;
          readonly wakeOutcomeCheck: AcpPromptOutcomeCheck;
          readonly preserveForContinuation: boolean;
          readonly upperBoundCheck: AcpPromptOutcomeCheck | undefined;
        }) {
          const existingState = yield* Ref.get(bufferedWakeState);
          const existingBuffered = existingState.failure;
          if (
            !checkInput.preserveForContinuation &&
            existingBuffered !== null &&
            existingBuffered.sessionId === checkInput.sessionId &&
            existingBuffered.tentative !== true
          ) {
            return;
          }
          const checkGeneration = yield* Ref.get(runtimeCallbackGeneration);
          const pendingEntry: {
            readonly sessionId: string;
            readonly check: AcpPromptOutcomeCheck;
            readonly source: "usage";
            readonly outcome: Deferred.Deferred<
              AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
              never
            >;
            attachedTo: ActiveAcpTurn["pendingUsageOutcomeChecks"] | null;
            attachedTurn: ActiveAcpTurn | null;
            attachedPromptSequence: number | null;
            preserveForContinuation: boolean;
            upperBoundCheck: AcpPromptOutcomeCheck | undefined;
            stepBound: number | undefined;
            observedOwnUserInputIndex: number | undefined;
            wakeGeneration: number;
            retired: boolean;
          } = {
            sessionId: checkInput.sessionId,
            check: checkInput.wakeOutcomeCheck,
            source: "usage",
            outcome: yield* Deferred.make<
              AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
              never
            >(),
            attachedTo: null,
            attachedTurn: null,
            attachedPromptSequence: null,
            preserveForContinuation: checkInput.preserveForContinuation,
            upperBoundCheck: checkInput.upperBoundCheck,
            stepBound: undefined,
            observedOwnUserInputIndex: undefined,
            wakeGeneration: existingState.generation,
            retired: false,
          };
          pendingPostSettleOutcomeChecks.add(pendingEntry);
          yield* checkInput
            .wakeOutcomeCheck(
              { stopReason: "end_turn" },
              {
                stopBeforeUserInputAfter: () => pendingEntry.upperBoundCheck,
                onStepBound: (stepIndex) => {
                  pendingEntry.stepBound =
                    pendingEntry.stepBound === undefined
                      ? stepIndex
                      : Math.max(pendingEntry.stepBound, stepIndex);
                },
                onOwnUserInputIndex: (stepIndex) => {
                  pendingEntry.observedOwnUserInputIndex = stepIndex;
                },
              },
            )
            .pipe(
              Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
              Effect.catchCause(() => Effect.succeed("inconclusive" as const)),
              Effect.tap((outcome) => Deferred.succeed(pendingEntry.outcome, outcome)),
              Effect.flatMap((outcome) => {
                const isFailure =
                  outcome !== undefined && outcome !== "completed" && outcome !== "inconclusive";
                const observedStepBound = pendingEntry.stepBound;
                if (!isFailure && observedStepBound === undefined) {
                  return Effect.void;
                }
                return runRuntimeCallbackAtGeneration(
                  checkGeneration,
                  Effect.gen(function* () {
                    if (
                      pendingEntry.retired ||
                      (yield* Ref.get(runtimeRestartRequired)) ||
                      (yield* Ref.get(stoppedRunQuarantine)) ||
                      (yield* Ref.get(continuationClosed))
                    ) {
                      return;
                    }
                    const currentTurn = yield* Ref.get(activeTurn);
                    const ownsWakeStepBound =
                      pendingEntry.preserveForContinuation ||
                      (yield* Ref.get(postSettleOutcomeCheck))?.check ===
                        checkInput.wakeOutcomeCheck;
                    if (observedStepBound !== undefined && ownsWakeStepBound) {
                      yield* recordBufferedWakeStepBound(
                        checkInput.sessionId,
                        observedStepBound,
                        pendingEntry.wakeGeneration,
                      );
                      applyLateWakeTurnEvidenceBoundaryToActiveTurn(
                        currentTurn,
                        checkInput.sessionId,
                        observedStepBound,
                      );
                    }
                    if (!isFailure) {
                      return;
                    }
                    const recordedFailure = pendingEntry.preserveForContinuation
                      ? stripOutcomeResumeWith(outcome)
                      : outcome;
                    const preReplacementOwnership =
                      checkInput.wakeOutcomeCheck.errorOwnedAfterOwnUserInput === true &&
                      checkInput.wakeOutcomeCheck.ownUserInputIndex !== undefined &&
                      pendingEntry.observedOwnUserInputIndex === undefined &&
                      recordedFailure.evidenceId !== undefined;
                    if (pendingEntry.attachedTurn !== null) {
                      const targetTurn = pendingEntry.attachedTurn;
                      if (
                        !targetTurn.finalized &&
                        (pendingEntry.attachedPromptSequence === null ||
                          targetTurn.promptSequence === pendingEntry.attachedPromptSequence) &&
                        (targetTurn.capturedWakeFailure === undefined ||
                          targetTurn.capturedWakeFailureTentative)
                      ) {
                        targetTurn.capturedWakeFailure = recordedFailure;
                        targetTurn.capturedWakeFailureTentative = preReplacementOwnership;
                        targetTurn.capturedWakeFailureOwnershipCheck = preReplacementOwnership
                          ? checkInput.wakeOutcomeCheck
                          : undefined;
                        if (
                          !preReplacementOwnership &&
                          matchesActiveOutcomeCheck(
                            targetTurn,
                            checkInput.wakeOutcomeCheck,
                            pendingEntry.attachedPromptSequence,
                          )
                        ) {
                          targetTurn.lastCheckedOutcomeFailure = {
                            check: checkInput.wakeOutcomeCheck,
                            promptSequence: targetTurn.promptSequence,
                            failure: recordedFailure,
                          };
                        }
                      }
                      return;
                    }
                    if (
                      currentTurn !== null &&
                      !currentTurn.finalized &&
                      currentTurn.isContinuationTurn &&
                      currentTurn.promptSequence === 0 &&
                      sameOutcomeCheckIdentity(
                        currentTurn.latestOutcomeCheck,
                        checkInput.wakeOutcomeCheck,
                      ) &&
                      (currentTurn.capturedWakeFailure === undefined ||
                        currentTurn.capturedWakeFailureTentative)
                    ) {
                      currentTurn.capturedWakeFailure = recordedFailure;
                      currentTurn.capturedWakeFailureTentative = preReplacementOwnership;
                      currentTurn.capturedWakeFailureOwnershipCheck = preReplacementOwnership
                        ? checkInput.wakeOutcomeCheck
                        : undefined;
                      if (!preReplacementOwnership) {
                        currentTurn.lastCheckedOutcomeFailure = {
                          check: checkInput.wakeOutcomeCheck,
                          promptSequence: currentTurn.promptSequence,
                          failure: recordedFailure,
                        };
                      }
                      return;
                    }
                    if (
                      (yield* Ref.get(postSettleOutcomeCheck))?.check !==
                        checkInput.wakeOutcomeCheck &&
                      !pendingEntry.preserveForContinuation
                    ) {
                      return;
                    }
                    yield* recordBufferedWakeFailure(checkInput.sessionId, recordedFailure, {
                      expectedGeneration: pendingEntry.wakeGeneration,
                      ...(preReplacementOwnership
                        ? { tentative: true, ownUserInputCheck: checkInput.wakeOutcomeCheck }
                        : {}),
                    });
                    if (!preReplacementOwnership) {
                      applyLateWakeBoundaryToActiveTurn(
                        currentTurn,
                        checkInput.sessionId,
                        recordedFailure,
                      );
                    }
                  }),
                ).pipe(Effect.asVoid);
              }),
              Effect.ensuring(
                Deferred.succeed(pendingEntry.outcome, "inconclusive").pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      pendingPostSettleOutcomeChecks.delete(pendingEntry);
                      pendingEntry.attachedTo?.delete(pendingEntry);
                    }),
                  ),
                  Effect.ignore,
                ),
              ),
              Effect.forkIn(sessionScope),
            );
        });

        const notificationTargetsCarriedOverSubagent = (
          liveContext: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          const update = notification.update;
          if (
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            liveContext.subagents.has(update.toolCallId)
          ) {
            return true;
          }
          if (
            update.sessionUpdate === "user_message_chunk" &&
            update.content.type === "text" &&
            flavor.extractSubagentEndNotice !== undefined
          ) {
            const notice = flavor.extractSubagentEndNotice(update.content.text);
            return (
              notice !== undefined && liveContext.subagentsBySessionId.has(notice.childSessionId)
            );
          }
          return false;
        };

        const isPreAttachWakeBoundary = (
          liveContext: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          const update = notification.update;
          if (flavor.isProviderWakeNotification?.(notification) === true) {
            return false;
          }
          if (update.sessionUpdate === "user_message") {
            return true;
          }
          if (update.sessionUpdate === "user_message_chunk") {
            const text = acpContentBlockDisplayText(update.content);
            if (text === undefined || acpIsMonitorChatter(text)) return false;
            if (
              update.content.type === "text" &&
              ((flavor.extractBackgroundToolMutation?.(text)?.length ?? 0) > 0 ||
                flavor.extractSubagentEndNotice?.(text) !== undefined)
            ) {
              return false;
            }
            return true;
          }
          const replyKind = acpRootSessionUpdateTextReplyKind(notification);
          if (replyKind !== undefined) {
            const incomingMessageId = acpSessionUpdateMessageId(notification);
            if (incomingMessageId === null) {
              return false;
            }
            const sameKindId =
              replyKind === "assistant"
                ? liveContext.preAttachWakeAssistantMessageId
                : liveContext.preAttachWakeThoughtMessageId;
            if (typeof sameKindId === "string") {
              return sameKindId !== incomingMessageId;
            }
          }
          return false;
        };

        const isPreAttachWakeForActiveUserTurn = (
          liveContext: ActiveAcpTurn | null,
          notification: EffectAcpSchema.SessionNotification,
          updateOptions?: { readonly arrivedBeforeActiveTurn?: boolean },
        ): boolean => {
          if (
            liveContext === null ||
            liveContext.finalized ||
            liveContext.isContinuationTurn ||
            notification.sessionId !== liveContext.nativeThreadId
          ) {
            return false;
          }
          if (notificationTargetsCarriedOverSubagent(liveContext, notification)) {
            return false;
          }
          if (
            updateOptions?.arrivedBeforeActiveTurn === true ||
            !liveContext.promptAcceptingOutput
          ) {
            return true;
          }
          if (!liveContext.preAttachWakeReplyOpen) {
            return false;
          }
          return !isPreAttachWakeBoundary(liveContext, notification);
        };

        const matchesKnownPreAttachWakeMessageId = (
          liveContext: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          const replyKind = acpRootSessionUpdateTextReplyKind(notification);
          if (replyKind === undefined) return false;
          const incomingMessageId = acpSessionUpdateMessageId(notification);
          if (incomingMessageId === null) return false;
          const sameKindId =
            replyKind === "assistant"
              ? liveContext.preAttachWakeAssistantMessageId
              : liveContext.preAttachWakeThoughtMessageId;
          return typeof sameKindId === "string" && sameKindId === incomingMessageId;
        };

        const shouldQueueDuringContinuationReplay = (
          liveContext: ActiveAcpTurn | null,
          notification: EffectAcpSchema.SessionNotification,
          updateOptions?: {
            readonly replayingBufferedWake?: boolean;
            readonly drainingQueuedContinuation?: boolean;
          },
        ): boolean =>
          updateOptions?.replayingBufferedWake !== true &&
          updateOptions?.drainingQueuedContinuation !== true &&
          !isSessionConfigNotification(notification.update) &&
          liveContext !== null &&
          !liveContext.finalized &&
          liveContext.awaitingWakeReplay &&
          notification.sessionId === liveContext.nativeThreadId &&
          !notificationTargetsCarriedOverSubagent(liveContext, notification);

        const acpNotificationCanClosePreAttachWake = (
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          const update = notification.update;
          if (update.sessionUpdate === "user_message") {
            return true;
          }
          if (update.sessionUpdate === "user_message_chunk") {
            const text = acpContentBlockDisplayText(update.content);
            if (text === undefined || acpIsMonitorChatter(text)) return false;
            if (
              update.content.type === "text" &&
              ((flavor.extractBackgroundToolMutation?.(text)?.length ?? 0) > 0 ||
                flavor.extractSubagentEndNotice?.(text) !== undefined)
            ) {
              return false;
            }
            return true;
          }
          return acpRootSessionUpdateIngestsOutput(notification);
        };

        const matchesPendingAmbiguousToolCall = (
          liveContext: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ): boolean => {
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call_content_chunk") return false;
          return liveContext.pendingAmbiguousPreAttachWake.some(
            (queued) =>
              (queued.update.sessionUpdate === "tool_call" ||
                queued.update.sessionUpdate === "tool_call_update") &&
              queued.update.toolCallId === update.toolCallId,
          );
        };

        // Only the flavor's own start marker counts: agents also send late
        // updates for the previous prompt (Kiro's context usage) and echoes
        // that arrive before they would honor a cancel.
        const markPromptStarted = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const promptStarts = flavor.cancelAfterPromptStarts?.isStart;
          if (promptStarts === undefined) return;
          const context = yield* Ref.get(activeTurn);
          if (context === null || context.nativeThreadId !== notification.sessionId) return;
          if (!(yield* Deferred.isDone(context.promptDispatched))) return;
          if (!promptStarts(notification.update)) return;
          yield* Deferred.succeed(context.promptStarted, undefined);
        });

        const recordConfirmedTurnNotificationActivity = Effect.fnUntraced(function* (
          context: ActiveAcpTurn | null,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (context !== null && context.finalized) return;
          yield* notePromptProgress(notification);
          const nativePromptId = flavor.forkFromTurn?.nativeTurnId(notification);
          if (nativePromptId !== undefined) {
            if (context !== null && context.nativeThreadId === notification.sessionId) {
              context.nativePromptId ??= nativePromptId;
            }
          }
          const injectedSteerId = flavor.steering?.injectedSteerId?.(notification);
          if (injectedSteerId !== undefined) {
            yield* Deferred.succeed(steerInjection(injectedSteerId), undefined);
          }
          yield* markPromptStarted(notification);
        });

        const checkPreAttachWakeUserInput = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          timeout: Duration.Input = Duration.millis(250),
        ) {
          const hasUserInput = context.turnOutcomeCheck?.hasUserInputSinceBaseline;
          if (hasUserInput === undefined) return false;
          return yield* Effect.interruptible(hasUserInput().pipe(Effect.timeout(timeout))).pipe(
            Effect.catchCause(() => Effect.succeed(false)),
          );
        });

        let handleSessionUpdate: (
          notification: EffectAcpSchema.SessionNotification,
          updateOptions?: {
            readonly arrivedBeforeActiveTurn?: boolean;
            readonly replayingBufferedWake?: boolean;
            readonly drainingQueuedContinuation?: boolean;
            readonly metadataAlreadyPublished?: boolean;
            readonly resolvingAmbiguousWake?: "wake" | "turn";
            readonly allowFinalizingTurn?: boolean;
            readonly activityRecorded?: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) => Effect.Effect<void, IdAllocator.IdAllocatorV2AllocationError> = () => Effect.void;

        const flushPendingAmbiguousPreAttachWake = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          resolution: "wake" | "turn",
          flushOptions?: {
            readonly allowFinalizingTurn?: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          while (context.pendingAmbiguousPreAttachWake.length > 0) {
            const queued = context.pendingAmbiguousPreAttachWake[0]!;
            let consumed = false;
            yield* handleSessionUpdate(queued, {
              resolvingAmbiguousWake: resolution,
              ...(flushOptions?.allowFinalizingTurn === true ? { allowFinalizingTurn: true } : {}),
              ...(flushOptions?.remainingBudget === undefined
                ? {}
                : { remainingBudget: flushOptions.remainingBudget }),
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  consumed = true;
                }),
              ),
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.interrupt;
                }
                consumed = true;
                return Effect.logError("failed to replay ambiguous ACP session update", {
                  driver,
                  cause,
                });
              }),
            );
            if (consumed && context.pendingAmbiguousPreAttachWake[0] === queued) {
              context.pendingAmbiguousPreAttachWake.shift();
            }
          }
        });

        const resolvePendingAmbiguousPreAttachWake = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          timeout: Duration.Input = Duration.millis(250),
          resolveOptions?: {
            readonly allowFinalizingTurn?: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
            readonly retryDelays?: ReadonlyArray<Duration.Input>;
          },
        ) {
          if (context.pendingAmbiguousPreAttachWake.length === 0) return;
          const boundedCheckTimeout = Effect.gen(function* () {
            const requestedMs = Duration.toMillis(timeout);
            if (resolveOptions?.remainingBudget === undefined) {
              return Duration.millis(requestedMs);
            }
            const remaining = yield* resolveOptions.remainingBudget;
            if (remaining === undefined) return undefined;
            const boundedMs = Math.min(requestedMs, Duration.toMillis(remaining));
            return boundedMs > 0 ? Duration.millis(boundedMs) : undefined;
          });
          const firstTimeout = yield* boundedCheckTimeout;
          let userInputStarted =
            firstTimeout === undefined
              ? false
              : yield* checkPreAttachWakeUserInput(context, firstTimeout);
          if (
            !userInputStarted &&
            resolveOptions?.retryDelays !== undefined &&
            context.turnOutcomeCheck?.hasUserInputSinceBaseline !== undefined
          ) {
            for (const delay of resolveOptions.retryDelays) {
              if (
                context.pendingAmbiguousPreAttachWake.length === 0 ||
                context.interrupted ||
                (context.finalized && resolveOptions.allowFinalizingTurn !== true)
              ) {
                break;
              }
              const sleepMs =
                resolveOptions.remainingBudget === undefined
                  ? Duration.toMillis(delay)
                  : yield* resolveOptions.remainingBudget.pipe(
                      Effect.map((remaining) =>
                        remaining === undefined
                          ? 0
                          : Math.min(Duration.toMillis(delay), Duration.toMillis(remaining)),
                      ),
                    );
              if (sleepMs <= 0) break;
              yield* Effect.sleep(Duration.millis(sleepMs));
              if (
                context.pendingAmbiguousPreAttachWake.length === 0 ||
                context.interrupted ||
                (context.finalized && resolveOptions.allowFinalizingTurn !== true)
              ) {
                break;
              }
              const retryTimeout = yield* boundedCheckTimeout;
              if (retryTimeout === undefined) break;
              userInputStarted = yield* checkPreAttachWakeUserInput(context, retryTimeout);
              if (userInputStarted) break;
            }
          }
          if (context.pendingAmbiguousPreAttachWake.length === 0) return;
          if (context.finalized && resolveOptions?.allowFinalizingTurn !== true) {
            if (!userInputStarted) {
              yield* flushPendingAmbiguousPreAttachWake(
                context,
                "wake",
                resolveOptions?.remainingBudget === undefined
                  ? undefined
                  : { remainingBudget: resolveOptions.remainingBudget },
              );
            } else {
              context.pendingAmbiguousPreAttachWake.length = 0;
            }
            return;
          }
          yield* flushPendingAmbiguousPreAttachWake(
            context,
            userInputStarted ? "turn" : "wake",
            resolveOptions,
          );
        });

        const scheduleAmbiguousPreAttachWakeRecheck = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          generation: number,
        ) {
          if (context.ambiguousPreAttachWakeRecheckFiber !== undefined) return;
          let recheckFiber: Fiber.Fiber<void, never> | undefined = undefined;
          recheckFiber = yield* Effect.gen(function* () {
            for (const delay of ["50 millis", "100 millis", "200 millis"] as const) {
              yield* Effect.sleep(delay);
              const done = yield* runRuntimeCallbackAtGeneration(
                generation,
                Effect.gen(function* () {
                  if (
                    context.finalized ||
                    context.interrupted ||
                    (yield* Ref.get(activeTurn)) !== context ||
                    context.pendingAmbiguousPreAttachWake.length === 0
                  ) {
                    return true;
                  }
                  const recheckDeadline = (yield* Clock.currentTimeMillis) + 1_000;
                  const remainingRecheckBudget = Effect.map(Clock.currentTimeMillis, (now) => {
                    const remaining = recheckDeadline - now;
                    return remaining > 0 ? Duration.millis(remaining) : undefined;
                  });
                  const userInputStarted = yield* checkPreAttachWakeUserInput(context);
                  if (
                    context.finalized ||
                    context.interrupted ||
                    (yield* Ref.get(activeTurn)) !== context ||
                    context.pendingAmbiguousPreAttachWake.length === 0
                  ) {
                    return true;
                  }
                  if (!userInputStarted) return false;
                  yield* flushPendingAmbiguousPreAttachWake(context, "turn", {
                    remainingBudget: remainingRecheckBudget,
                  });
                  return true;
                }),
              );
              if (Option.isNone(done) || done.value) return;
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (
                  recheckFiber !== undefined &&
                  context.ambiguousPreAttachWakeRecheckFiber === recheckFiber
                ) {
                  context.ambiguousPreAttachWakeRecheckFiber = undefined;
                }
              }),
            ),
            Effect.forkIn(sessionScope),
          );
          context.ambiguousPreAttachWakeRecheckFiber = recheckFiber;
        });

        handleSessionUpdate = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
          updateOptions?: {
            readonly arrivedBeforeActiveTurn?: boolean;
            readonly replayingBufferedWake?: boolean;
            readonly drainingQueuedContinuation?: boolean;
            readonly metadataAlreadyPublished?: boolean;
            readonly resolvingAmbiguousWake?: "wake" | "turn";
            readonly allowFinalizingTurn?: boolean;
            readonly activityRecorded?: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          const liveContext = yield* Ref.get(activeTurn);
          const update = notification.update;
          const resolvingAmbiguousWake = updateOptions?.resolvingAmbiguousWake;
          const allowFinalizingTurn = updateOptions?.allowFinalizingTurn === true;
          if (
            followsAgentWorkState &&
            flavor.extractSubagentSessionEvent !== undefined &&
            notification.sessionId !== (yield* Ref.get(activeSessionId)) &&
            (yield* Ref.get(stoppedRunQuarantine))
          )
            return;
          const queueForContinuationReplay = shouldQueueDuringContinuationReplay(
            liveContext,
            notification,
            updateOptions,
          );
          if (
            updateOptions?.replayingBufferedWake !== true &&
            updateOptions?.metadataAlreadyPublished !== true &&
            resolvingAmbiguousWake === undefined &&
            !queueForContinuationReplay
          ) {
            yield* projectExtractedContextUsage(notification, true);
          }
          if (resolvingAmbiguousWake === undefined) {
            if (yield* projectAgentTerminalUpdate(notification, liveContext)) return;
            if (yield* projectDetachedBackgroundCommand(notification, liveContext)) return;
            if (
              liveContext !== null &&
              (yield* projectDetachedUnawaitedTool(notification, liveContext))
            ) {
              // Mid-finalize, bufferPostSettleWake cannot see this completion; offer its wake here.
              if (
                liveContext.finalized &&
                liveContext.finalizedStatus === "completed" &&
                postSettleContinuationEnabled &&
                (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
                acpPostSettleContinuationOfferEvidence(notification, flavor)
              ) {
                yield* offerContinuationRun(notification.sessionId);
              }
              return;
            }
          }
          if (queueForContinuationReplay && liveContext !== null) {
            liveContext.queuedContinuationEvents.push({ _tag: "notification", notification });
            return;
          }
          const canClosePreAttachWake = acpNotificationCanClosePreAttachWake(notification);
          const bufferedWakeOwnedTool =
            resolvingAmbiguousWake === undefined &&
            (yield* isBufferedWakeOwnedToolNotification(liveContext, notification));
          if (
            resolvingAmbiguousWake === undefined &&
            !bufferedWakeOwnedTool &&
            liveContext !== null &&
            !liveContext.finalized &&
            !liveContext.isContinuationTurn &&
            liveContext.pendingAmbiguousPreAttachWake.length > 0 &&
            notification.sessionId === liveContext.nativeThreadId &&
            !notificationTargetsCarriedOverSubagent(liveContext, notification)
          ) {
            const matchesPendingToolChunk = matchesPendingAmbiguousToolCall(
              liveContext,
              notification,
            );
            const liveDrainDeadline =
              updateOptions?.remainingBudget === undefined
                ? (yield* Clock.currentTimeMillis) + 1_000
                : undefined;
            const liveDrainBudget =
              updateOptions?.remainingBudget ??
              Effect.map(Clock.currentTimeMillis, (now) => {
                const remaining = liveDrainDeadline! - now;
                return remaining > 0 ? Duration.millis(remaining) : undefined;
              });
            if (
              !canClosePreAttachWake &&
              update.sessionUpdate !== "usage_update" &&
              !matchesPendingToolChunk
            ) {
              // Session metadata/config updates do not resolve ambiguous pre-attach wake chunks.
            } else if (
              updateOptions?.arrivedBeforeActiveTurn === true ||
              flavor.isProviderWakeNotification?.(notification) === true ||
              matchesKnownPreAttachWakeMessageId(liveContext, notification)
            ) {
              const userInputStarted = yield* checkPreAttachWakeUserInput(liveContext);
              if (!userInputStarted && !liveContext.finalized) {
                yield* flushPendingAmbiguousPreAttachWake(liveContext, "wake", {
                  remainingBudget: liveDrainBudget,
                });
              }
            } else if (isPreAttachWakeBoundary(liveContext, notification)) {
              const isUserEcho =
                update.sessionUpdate === "user_message" ||
                update.sessionUpdate === "user_message_chunk";
              const userInputStarted = isUserEcho
                ? false
                : yield* checkPreAttachWakeUserInput(liveContext);
              if (!liveContext.finalized) {
                yield* flushPendingAmbiguousPreAttachWake(
                  liveContext,
                  userInputStarted ? "turn" : "wake",
                  { remainingBudget: liveDrainBudget },
                );
              } else if (!userInputStarted) {
                yield* flushPendingAmbiguousPreAttachWake(liveContext, "wake", {
                  remainingBudget: liveDrainBudget,
                });
              }
            } else {
              const userInputStarted = yield* checkPreAttachWakeUserInput(liveContext);
              if (liveContext.finalized) {
                if (!userInputStarted) {
                  yield* flushPendingAmbiguousPreAttachWake(liveContext, "wake", {
                    remainingBudget: liveDrainBudget,
                  });
                }
              } else if (userInputStarted) {
                yield* flushPendingAmbiguousPreAttachWake(liveContext, "turn", {
                  remainingBudget: liveDrainBudget,
                });
              } else if (!liveContext.interrupted) {
                liveContext.pendingAmbiguousPreAttachWake.push(notification);
                yield* scheduleAmbiguousPreAttachWakeRecheck(
                  liveContext,
                  yield* Ref.get(runtimeCallbackGeneration),
                );
                return;
              }
            }
          }
          // Preserve arrival ownership across turn attach: root wakes queued before a new
          // non-continuation user turn attached stay in wakeBuffer instead of leaking into it,
          // while child-session output and carried-over subagent tool/end notices still route to their owner.
          let preAttachWake =
            resolvingAmbiguousWake === "wake"
              ? true
              : resolvingAmbiguousWake === "turn"
                ? false
                : bufferedWakeOwnedTool ||
                  isPreAttachWakeForActiveUserTurn(liveContext, notification, updateOptions);
          if (
            resolvingAmbiguousWake === undefined &&
            !bufferedWakeOwnedTool &&
            preAttachWake &&
            canClosePreAttachWake &&
            liveContext !== null &&
            !liveContext.interrupted &&
            liveContext.promptAcceptingOutput &&
            liveContext.preAttachWakeReplyOpen &&
            updateOptions?.arrivedBeforeActiveTurn !== true &&
            flavor.isProviderWakeNotification?.(notification) !== true &&
            !matchesKnownPreAttachWakeMessageId(liveContext, notification) &&
            liveContext.turnOutcomeCheck?.hasUserInputSinceBaseline !== undefined
          ) {
            const userInputStarted = yield* checkPreAttachWakeUserInput(liveContext);
            if (userInputStarted) {
              preAttachWake = false;
            } else if (!liveContext.finalized && !liveContext.interrupted) {
              liveContext.pendingAmbiguousPreAttachWake.push(notification);
              yield* scheduleAmbiguousPreAttachWakeRecheck(
                liveContext,
                yield* Ref.get(runtimeCallbackGeneration),
              );
              return;
            }
          }
          if (
            !preAttachWake &&
            liveContext !== null &&
            !liveContext.finalized &&
            updateOptions?.replayingBufferedWake !== true &&
            updateOptions?.activityRecorded !== true
          ) {
            yield* recordConfirmedTurnNotificationActivity(liveContext, notification);
          }
          if (
            preAttachWake &&
            liveContext !== null &&
            (canClosePreAttachWake || update.sessionUpdate === "usage_update")
          ) {
            liveContext.hadPreAttachWake = true;
          }
          let inferredPreAttachWakeClosed = false;
          if (liveContext !== null && flavor.replyEndsWithUsageUpdate === true) {
            if (preAttachWake) {
              if (update.sessionUpdate === "usage_update") {
                liveContext.preAttachWakeReplyOpen = false;
                liveContext.preAttachWakeAssistantMessageId = undefined;
                liveContext.preAttachWakeThoughtMessageId = undefined;
              } else {
                const replyKind = acpRootSessionUpdateTextReplyKind(notification);
                if (replyKind !== undefined) {
                  liveContext.preAttachWakeReplyOpen = true;
                  const messageId = acpSessionUpdateMessageId(notification);
                  if (replyKind === "assistant") {
                    liveContext.preAttachWakeAssistantMessageId =
                      messageId ??
                      (liveContext.preAttachWakeAssistantMessageId === undefined
                        ? null
                        : liveContext.preAttachWakeAssistantMessageId);
                  } else {
                    liveContext.preAttachWakeThoughtMessageId =
                      messageId ??
                      (liveContext.preAttachWakeThoughtMessageId === undefined
                        ? null
                        : liveContext.preAttachWakeThoughtMessageId);
                  }
                }
              }
            } else if (
              liveContext.preAttachWakeReplyOpen &&
              canClosePreAttachWake &&
              notification.sessionId === liveContext.nativeThreadId &&
              !notificationTargetsCarriedOverSubagent(liveContext, notification)
            ) {
              liveContext.preAttachWakeReplyOpen = false;
              liveContext.preAttachWakeAssistantMessageId = undefined;
              liveContext.preAttachWakeThoughtMessageId = undefined;
              inferredPreAttachWakeClosed = true;
            }
          }
          if (
            inferredPreAttachWakeClosed &&
            liveContext !== null &&
            !(yield* Ref.get(stoppedRunQuarantine)) &&
            !(yield* Ref.get(runtimeRestartRequired))
          ) {
            const currentWakeBufferLength = (yield* Ref.get(wakeBuffer)).length;
            const hasPreservedLive = yield* hasPreservedLiveEventsForSession(
              notification.sessionId,
            );
            if (hasPreservedLive) {
              yield* Ref.update(pendingContinuationLiveEvents, (current) => [
                ...current,
                { sessionId: notification.sessionId, event: { _tag: "inferredClose" as const } },
              ]);
            } else if (currentWakeBufferLength > 0) {
              yield* Ref.set(inferredWakeClosed, {
                sessionId: notification.sessionId,
                bufferLength: currentWakeBufferLength,
              });
            }
            if (
              (hasPreservedLive || currentWakeBufferLength > 0) &&
              liveContext.preAttachWakeOutcomeCheck !== undefined
            ) {
              yield* launchPostSettleWakeOutcomeCheck({
                sessionId: notification.sessionId,
                wakeOutcomeCheck: liveContext.preAttachWakeOutcomeCheck,
                preserveForContinuation: true,
                upperBoundCheck: liveContext.turnOutcomeCheck ?? unavailableUpperBoundCheck,
              });
            }
          }
          const context = preAttachWake ? null : liveContext;
          if (flavor.replyEndsWithUsageUpdate === true) {
            if (
              context === null ||
              (context.finalized &&
                (context.finalizedStatus === "completed" ||
                  context.finalizedStatus === "interrupted"))
            ) {
              // A reply can end before its continuation run starts; replay its end with its output.
              if (
                update.sessionUpdate === "usage_update" &&
                !(yield* Ref.get(stoppedRunQuarantine)) &&
                !(yield* Ref.get(runtimeRestartRequired)) &&
                (yield* hasBufferedWakeReplyEvidence(notification.sessionId))
              ) {
                yield* appendWakeNotification(notification);
                const postSettle = yield* Ref.get(postSettleOutcomeCheck);
                const hasLivePostSettle =
                  postSettle !== null && postSettle.sessionId === notification.sessionId;
                const wakeOutcomeCheck = hasLivePostSettle
                  ? postSettle.check
                  : preAttachWake &&
                      liveContext !== null &&
                      liveContext.nativeThreadId === notification.sessionId
                    ? liveContext.preAttachWakeOutcomeCheck
                    : undefined;
                if (wakeOutcomeCheck !== undefined) {
                  yield* launchPostSettleWakeOutcomeCheck({
                    sessionId: notification.sessionId,
                    wakeOutcomeCheck,
                    preserveForContinuation: !hasLivePostSettle,
                    upperBoundCheck:
                      preAttachWake &&
                      liveContext !== null &&
                      !liveContext.finalized &&
                      !liveContext.isContinuationTurn &&
                      liveContext.nativeThreadId === notification.sessionId
                        ? (liveContext.turnOutcomeCheck ?? unavailableUpperBoundCheck)
                        : undefined,
                  });
                }
              }
            } else if (context.nativeThreadId === notification.sessionId) {
              if (update.sessionUpdate === "usage_update") {
                const wasReplyOpen = context.replyOpen;
                context.replyOpen = false;
                context.usageUpdateCount += 1;
                if (context.failedPreSteerPrompt !== null) {
                  yield* clearFailedPreSteerPrompt(context);
                }
                yield* reconcileOutlivingSubagents(
                  context,
                  updateOptions?.remainingBudget === undefined
                    ? undefined
                    : { remainingBudget: updateOptions.remainingBudget },
                );
                yield* rearmDeferredFinalize(context);
                // Check deferred reply outcome on every settled usage_update so a failure is not
                // masked by a later reply or tool step and retry recovery reports promptly.
                if (wasReplyOpen) {
                  if (context.promptSettled) {
                    yield* triggerDeferredUsageOutcomeCheck(context);
                  } else {
                    context.usageUpdateBeforeSettle = true;
                  }
                }
              } else if (acpRootSessionUpdateIngestsOutput(notification)) {
                context.replyOpen = true;
              }
            }
          }
          if (
            update.sessionUpdate === "usage_update" ||
            update.sessionUpdate === "session_info_update"
          ) {
            if (
              context !== null &&
              (!context.finalized || allowFinalizingTurn) &&
              context.nativeThreadId === notification.sessionId
            ) {
              yield* applySteerBoundaryUpdate(context, notification);
            }
            if (
              updateOptions?.replayingBufferedWake === true ||
              updateOptions?.metadataAlreadyPublished === true
            ) {
              return;
            }
            const stateEvent = parseSessionUpdateEvent(notification).events.find(
              (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
            );
            if (stateEvent === undefined) return;
            const liveSessionContext =
              liveContext !== null &&
              (!liveContext.finalized || allowFinalizingTurn) &&
              liveContext.nativeThreadId === notification.sessionId
                ? liveContext
                : null;
            if (stateEvent._tag === "UsageUpdated") {
              yield* Ref.update(contextUsageBySessionId, (current) =>
                new Map(current).set(notification.sessionId, stateEvent.usage),
              );
              if (liveSessionContext !== null) {
                liveSessionContext.contextUsage = stateEvent.usage;
              }
            } else {
              const metadata = yield* Ref.modify(nativeMetadataBySessionId, (current) => {
                const merged = {
                  ...current.get(notification.sessionId),
                  ...stateEvent.metadata,
                };
                return [merged, new Map(current).set(notification.sessionId, merged)] as const;
              });
              if (liveSessionContext !== null) {
                liveSessionContext.nativeMetadata = metadata;
              }
            }
            yield* publishProviderThreadState(notification.sessionId, liveSessionContext);
            return;
          }
          if (
            update.sessionUpdate === "compaction_update" &&
            update.status === "completed" &&
            updateOptions?.replayingBufferedWake !== true &&
            updateOptions?.metadataAlreadyPublished !== true &&
            (context === null || context.finalized)
          ) {
            const liveSessionContext =
              liveContext !== null &&
              (!liveContext.finalized || allowFinalizingTurn) &&
              liveContext.nativeThreadId === notification.sessionId
                ? liveContext
                : null;
            yield* invalidateCompactionContextUsageOnce(
              notification.sessionId,
              update.compactionId,
              liveSessionContext,
              true,
            );
          }
          if (yield* followNativeChild(notification, liveContext)) return;
          if (
            followsAgentWorkState &&
            !(yield* Ref.get(stoppedRunQuarantine)) &&
            notification.sessionId === (yield* Ref.get(activeSessionId))
          ) {
            const skipLiveWorkMutation =
              updateOptions?.replayingBufferedWake === true ||
              updateOptions?.metadataAlreadyPublished === true;
            if (!skipLiveWorkMutation) {
              if (update.sessionUpdate === "state_update") agentWork = update;
              if (
                update.sessionUpdate === "user_message" ||
                update.sessionUpdate === "user_message_chunk"
              ) {
                agentWork = { sessionUpdate: "state_update", state: "running" };
              }
            }
            if (
              update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk"
            ) {
              if (context !== null) {
                context.workAccepted = true;
                if (!context.finalized) return;
              }
            }
            if (
              !skipLiveWorkMutation &&
              updateOptions?.drainingQueuedContinuation !== true &&
              context !== null &&
              update.sessionUpdate === "state_update" &&
              update.state === "idle"
            ) {
              yield* settleIdleWork(context);
            } else if (
              context === null &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              !(yield* Ref.get(runtimeRestartRequired)) &&
              (acpRootSessionUpdateIngestsOutput(notification) ||
                update.sessionUpdate === "user_message" ||
                update.sessionUpdate === "user_message_chunk" ||
                (update.sessionUpdate === "state_update" && update.state === "running"))
            ) {
              yield* appendWakeNotification(notification);
              yield* offerContinuationRun(notification.sessionId);
              return;
            } else if (
              context === null &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              !(yield* Ref.get(runtimeRestartRequired)) &&
              update.sessionUpdate === "state_update" &&
              (yield* hasPreservedLiveEventsForSession(notification.sessionId))
            ) {
              yield* appendWakeNotification(notification);
              return;
            } else if (
              context === null &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              !(yield* Ref.get(runtimeRestartRequired)) &&
              update.sessionUpdate === "tool_call_content_chunk" &&
              (yield* wakeBufferOwnsToolCall(notification.sessionId, update.toolCallId))
            ) {
              yield* appendWakeNotification(notification);
              return;
            }
          }
          if (
            context?.finalized === true &&
            (yield* applyFinalizedActiveTurnSubagentTerminal(context, notification))
          ) {
            return;
          }
          if (
            context !== null &&
            context.finalized &&
            (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size > 0 &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk")
          ) {
            yield* Ref.set(suppressPostSettleMonitorPrompt, true);
            return;
          }
          if (
            context !== null &&
            (yield* Ref.get(suppressPostSettleMonitorPrompt)) &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk")
          ) {
            return;
          }
          if (
            context?.finalized === true &&
            update.sessionUpdate === "user_message_chunk" &&
            update.content.type === "text"
          ) {
            const mutations = flavor.extractBackgroundToolMutation?.(update.content.text) ?? [];
            for (const mutation of mutations) {
              yield* applyLateBackgroundMutation(notification.sessionId, mutation);
            }
            return;
          }
          if (context === null) {
            if (yield* Ref.get(stoppedRunQuarantine)) {
              return;
            }
            const bufferOutcome = yield* bufferPostSettleWake(notification);
            // Completed roots retain subscribers and can project terminals now; interrupted roots may lack runId ownership.
            const carryover = yield* Ref.get(carryoverSubagents);
            const rootTerminalCanStillProject =
              carryover !== null &&
              carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
              carryover.projectsLateUpdates;
            const projectCarryover = rootTerminalCanStillProject;
            let carryoverTerminalized = false;
            if (
              flavor.extractSubagentUpdate !== undefined &&
              (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
            ) {
              for (const event of parseSessionUpdateEvent(notification).events) {
                if (event._tag !== "ToolCallUpdated") continue;
                const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
                const subagentUpdate = extractSubagentUpdate(toolCall);
                if (subagentUpdate === undefined) continue;
                if (!acpSubagentStatusIsTerminal(subagentUpdate.status)) {
                  continue;
                }
                if (
                  yield* updateCarryoverSubagentStatus(
                    subagentUpdate.nativeTaskId,
                    subagentUpdate.status,
                    subagentUpdate.result,
                    { project: projectCarryover },
                  )
                ) {
                  carryoverTerminalized = true;
                }
                if (
                  subagentUpdate.childSessionId !== null &&
                  (yield* updateCarryoverSubagentStatus(
                    subagentUpdate.childSessionId,
                    subagentUpdate.status,
                    subagentUpdate.result,
                    { project: projectCarryover },
                  ))
                ) {
                  carryoverTerminalized = true;
                }
              }
            }
            if (
              update.sessionUpdate === "user_message_chunk" &&
              update.content.type === "text" &&
              flavor.extractSubagentEndNotice !== undefined
            ) {
              const notice = flavor.extractSubagentEndNotice(update.content.text);
              if (
                notice !== undefined &&
                (yield* updateCarryoverSubagentStatus(
                  notice.childSessionId,
                  notice.status,
                  undefined,
                  {
                    project: projectCarryover,
                  },
                ))
              ) {
                carryoverTerminalized = true;
              }
            }
            const continuationOffered = bufferOutcome.offerContinuation
              ? yield* offerContinuationRun(notification.sessionId)
              : false;
            const wakeOutcome = { ...bufferOutcome, continuationOffered };
            if (carryoverTerminalized && !wakeOutcome.buffered) {
              if (
                acpCarryoverTerminalShouldClearContinuation({
                  continuationOffered: wakeOutcome.continuationOffered,
                  wakeBufferLength: yield* bufferedWakeCount,
                  hasPreservedFailureOrCheck: yield* hasPreservedContinuationWork(
                    notification.sessionId,
                  ),
                })
              ) {
                yield* Ref.set(continuationRequested, false);
              }
              return;
            }
            if (wakeOutcome.stopProcessing) {
              return;
            }
            // A background subagent keeps working after its root's turn settled.
            const lateSubagent = projectCarryover
              ? carryover.subagents.find(
                  (subagent) => subagent.childSessionId === notification.sessionId,
                )
              : undefined;
            if (lateSubagent !== undefined) {
              yield* projectSubagentSessionUpdate(lateSubagent, notification);
              return;
            }
            yield* recordLoadedHistory(notification, true);
            return;
          }
          if (context.finalized && !allowFinalizingTurn) {
            if (
              (context.finalizedStatus === "completed" ||
                context.finalizedStatus === "interrupted") &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              !(yield* Ref.get(runtimeRestartRequired))
            ) {
              yield* bufferPostSettleWake(notification);
            }
            return;
          }
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (notification.sessionId !== rootSessionId) {
            if (context.finalized && !allowFinalizingTurn) return;
            if (flavor.extractSubagentUpdate === undefined) return;
            const subagent = context.subagentsBySessionId.get(notification.sessionId);
            if (subagent !== undefined) {
              yield* projectSubagentSessionUpdate(subagent, notification, context);
              return;
            }
            const isDisplayableAssistantUpdate =
              (update.sessionUpdate === "agent_message_chunk" &&
                acpContentBlockDisplayText(update.content) !== undefined) ||
              (update.sessionUpdate === "agent_message" && update.content !== undefined);
            if (!isDisplayableAssistantUpdate) {
              return;
            }
            const buffered = context.pendingSubagentNotifications.get(notification.sessionId) ?? [];
            buffered.push(notification);
            context.pendingSubagentNotifications.set(notification.sessionId, buffered);
            return;
          }
          // The activeSessionId yield may let idle/prompt settlement finalize this context.
          if (context.finalized && !allowFinalizingTurn) return;
          while (
            !context.finalized &&
            context.promptSettled &&
            context.outcomeRetryPendingSequence !== context.promptSequence &&
            !acpIsProviderContinuationMessage(context.input.message) &&
            flavor.isProviderWakeNotification?.(notification) === true
          ) {
            if (context.interrupted) return;
            if (hasDeferredBackgroundWork(context)) {
              yield* appendWakeNotification(notification);
              return;
            }
            const settled = yield* finalizeSettledTurn(
              context,
              context.promptSettledStatus ?? "completed",
              () =>
                !context.finalized &&
                !context.interrupted &&
                context.promptSettled &&
                !hasDeferredBackgroundWork(context),
              { holdsRuntimeCallbackPermit: true },
            );
            if (settled === "finalized") {
              const wake = yield* bufferPostSettleWake(notification);
              if (wake.offerContinuation) {
                yield* offerContinuationRun(notification.sessionId);
              }
              return;
            }
            if (settled === "failed") return;
            if (settled === "stale" && context.finalized) {
              if (context.finalizedStatus === "completed") {
                const wake = yield* bufferPostSettleWake(notification);
                if (wake.offerContinuation && (yield* Ref.get(activeTurn)) !== context) {
                  yield* offerContinuationRun(notification.sessionId);
                }
              }
              return;
            }
            if (context.interrupted) return;
          }
          if (context.finalized && !allowFinalizingTurn) return;
          const confirmsRetryRecovery =
            context.providerRetry?.confirmOnOutcome === true
              ? context.capturedWakeFailure === undefined &&
                !hasPendingUsageOutcomeCheck(context) &&
                ((update.sessionUpdate === "tool_call" && !context.tools.has(update.toolCallId)) ||
                  update.sessionUpdate === "agent_thought_chunk" ||
                  update.sessionUpdate === "agent_thought")
              : update.sessionUpdate !== "tool_call_update" &&
                update.sessionUpdate !== "plan" &&
                update.sessionUpdate !== "plan_update" &&
                update.sessionUpdate !== "plan_removed";
          if (confirmsRetryRecovery && acpRootSessionUpdateIngestsOutput(notification)) {
            yield* emitProviderRetry(context, "completed");
          }
          if (
            context.failedPreSteerPrompt !== null &&
            ((update.sessionUpdate === "tool_call" && !context.tools.has(update.toolCallId)) ||
              update.sessionUpdate === "agent_thought_chunk" ||
              update.sessionUpdate === "agent_thought" ||
              update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk")
          ) {
            yield* clearFailedPreSteerPrompt(context);
          }
          yield* applySteerBoundaryUpdate(context, notification);
          if (
            context.outgoingPrompt !== undefined &&
            (update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk")
          ) {
            // ACP v2 prompt acknowledgments lack a messageId; correlate one full echo by content.
            if (
              context.consumedPromptMessageId === undefined &&
              update.sessionUpdate === "user_message" &&
              Equal.equals(update.content, context.outgoingPrompt)
            ) {
              context.consumedPromptMessageId = update.messageId;
            }
            if (
              context.consumedPromptMessageId !== undefined &&
              context.consumedPromptMessageId === update.messageId
            )
              return;
          }
          switch (update.sessionUpdate) {
            case "state_update": {
              const toolCallId = `${context.nativeTurnId}:requires-action`;
              const existing = context.tools.get(toolCallId);
              if (update.state === "requires_action") {
                yield* emitTool(context, {
                  toolCallId,
                  kind: "other",
                  title: "Action required",
                  status: "requiresAction",
                  data: { state: "requires_action" },
                });
              } else if (existing?.status === "requiresAction") {
                yield* emitTool(context, {
                  ...existing,
                  status: "completed",
                  data: { ...existing.data, state: update.state },
                });
              }
              break;
            }
            case "agent_message_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                const startsNewAssistantSegment = context.assistant.current === null;
                if (context.pendingInjectedReport.size > 0) {
                  const reportedTaskIds = [...context.pendingInjectedReport];
                  context.pendingInjectedReport.clear();
                  yield* clearMidTurnUnreportedTaskIds(reportedTaskIds);
                } else if (
                  startsNewAssistantSegment &&
                  context.promptSettled &&
                  (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0
                ) {
                  context.earlyInjectedReportObserved = true;
                }
                if (
                  context.failedPreSteerPrompt !== null &&
                  ((context.failedPreSteerPrompt.wireSettled !== null &&
                    (yield* Deferred.isDone(context.failedPreSteerPrompt.wireSettled))) ||
                    (context.assistant.current !== null &&
                      context.assistant.current.sourceMessageId !== null &&
                      update.messageId != null &&
                      context.assistant.current.sourceMessageId !== update.messageId))
                ) {
                  yield* clearFailedPreSteerPrompt(context);
                }
                yield* appendText(context, "assistant", text, update.messageId);
              }
              break;
            }
            case "agent_thought_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                yield* appendText(context, "reasoning", text, update.messageId);
              }
              break;
            }
            case "user_message":
            case "agent_message":
            case "agent_thought": {
              if (update.content === undefined) break;
              const text = (update.content ?? [])
                .flatMap((content) => {
                  const display = acpContentBlockDisplayText(content);
                  return display === undefined ? [] : [display];
                })
                .join("\n");
              if (
                update.sessionUpdate === "agent_message" &&
                context.failedPreSteerPrompt !== null &&
                ((context.failedPreSteerPrompt.wireSettled !== null &&
                  (yield* Deferred.isDone(context.failedPreSteerPrompt.wireSettled))) ||
                  (context.assistant.current !== null &&
                    context.assistant.current.sourceMessageId !== null &&
                    update.messageId != null &&
                    context.assistant.current.sourceMessageId !== update.messageId))
              ) {
                yield* clearFailedPreSteerPrompt(context);
              }
              yield* replaceText(
                context,
                update.sessionUpdate === "user_message"
                  ? "user"
                  : update.sessionUpdate === "agent_message"
                    ? "assistant"
                    : "reasoning",
                text,
                update.messageId,
              );
              break;
            }
            case "tool_call_content_chunk": {
              adoptPendingWakeTool(context, update.toolCallId);
              const stored: AcpToolCallState = context.tools.get(update.toolCallId) ?? {
                toolCallId: update.toolCallId,
                status: "inProgress" as const,
                data: { toolCallId: update.toolCallId },
              };
              const updated = applyToolContentChunkToState(stored, update);
              if (updated !== stored) {
                yield* emitTool(
                  context,
                  updated,
                  undefined,
                  undefined,
                  updateOptions?.remainingBudget === undefined
                    ? undefined
                    : { remainingBudget: updateOptions.remainingBudget },
                );
              }
              break;
            }
            case "compaction_summary_chunk": {
              const text = acpContentBlockDisplayText(update.content);
              if (text !== undefined) {
                const toolCallId = `acp-compaction:${update.compactionId}`;
                const previous = context.tools.get(toolCallId) ?? {
                  toolCallId,
                  kind: "think",
                  title: "Compact context",
                  status: "inProgress" as const,
                  data: { toolCallId },
                };
                yield* emitTool(
                  context,
                  appendToolOutputText(previous, text),
                  undefined,
                  undefined,
                  updateOptions?.remainingBudget === undefined
                    ? undefined
                    : { remainingBudget: updateOptions.remainingBudget },
                );
              }
              break;
            }
            case "user_message_chunk": {
              if (update.content.type === "text" && flavor.extractBackgroundToolMutation) {
                const mutations = flavor.extractBackgroundToolMutation(update.content.text);
                const terminalTaskIds = mutations
                  .filter((mutation) => mutation.status !== "running")
                  .map((mutation) => mutation.taskId);
                const reportArrivedBeforeNotice =
                  context.earlyInjectedReportObserved && terminalTaskIds.length > 0;
                if (reportArrivedBeforeNotice) {
                  context.earlyInjectedReportObserved = false;
                  yield* clearMidTurnUnreportedTaskIds(terminalTaskIds);
                }
                for (const mutation of mutations) {
                  const toolCallId = context.toolCallIdsByBackgroundTaskId.get(mutation.taskId);
                  const previous =
                    toolCallId !== undefined ? context.tools.get(toolCallId) : undefined;
                  if (previous !== undefined) {
                    let nextStatus =
                      mutation.status === "running"
                        ? ("inProgress" as const)
                        : mutation.status === "failed"
                          ? ("failed" as const)
                          : ("completed" as const);
                    if (nextStatus !== "inProgress") {
                      yield* markAwaitingBackgroundHydration(context, mutation.taskId);
                      nextStatus = "inProgress";
                    }
                    yield* emitTool(
                      context,
                      appendToolOutputText(
                        { ...previous, status: nextStatus },
                        mutation.appendOutput,
                      ),
                      undefined,
                      undefined,
                      updateOptions?.remainingBudget === undefined
                        ? undefined
                        : { remainingBudget: updateOptions.remainingBudget },
                    );
                  }
                  yield* applyBackgroundTaskMutationRunning(mutation);
                  if (mutation.status !== "running" && !reportArrivedBeforeNotice) {
                    yield* markPendingInjectedReport(context, mutation.taskId);
                  }
                }
              }
              if (update.content.type === "text" && flavor.extractSubagentEndNotice) {
                const notice = flavor.extractSubagentEndNotice(update.content.text);
                const subagent =
                  notice !== undefined
                    ? context.subagentsBySessionId.get(notice.childSessionId)
                    : undefined;
                if (
                  notice !== undefined &&
                  subagent !== undefined &&
                  (subagent.task.status === "running" || subagent.task.status === "pending")
                ) {
                  // Agents may answer without hydrating output; finish the subagent so deferred finalize can close.
                  yield* emitSubagent(
                    context,
                    {
                      nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
                      prompt: subagent.task.prompt,
                      title: subagent.task.title,
                      model: subagent.task.model,
                      status: notice.status,
                      childSessionId: notice.childSessionId,
                      result: null,
                      suppressNormalTool: true,
                    },
                    updateOptions?.remainingBudget === undefined
                      ? undefined
                      : { remainingBudget: updateOptions.remainingBudget },
                  );
                }
              }
              break;
            }
            default: {
              const parsed = parseSessionUpdateEvent(notification);
              const suppressLiveUsageInvalidation =
                updateOptions?.replayingBufferedWake === true ||
                updateOptions?.metadataAlreadyPublished === true;
              for (const event of parsed.events) {
                if (event._tag === "ToolCallUpdated") {
                  adoptPendingWakeTool(context, event.toolCall.toolCallId);
                  yield* emitTool(
                    context,
                    event.toolCall,
                    undefined,
                    event.rawPayload,
                    updateOptions?.remainingBudget === undefined && !suppressLiveUsageInvalidation
                      ? undefined
                      : {
                          ...(updateOptions?.remainingBudget === undefined
                            ? {}
                            : { remainingBudget: updateOptions.remainingBudget }),
                          ...(suppressLiveUsageInvalidation
                            ? { suppressLiveUsageInvalidation: true }
                            : {}),
                        },
                  );
                } else if (event._tag === "PlanUpdated") {
                  yield* emitPlan(context, event.payload, update.sessionUpdate !== "plan");
                } else if (event._tag === "NoticeReceived") {
                  yield* emitNotice(context, event);
                } else if (event._tag === "UnknownUpdate") {
                  yield* emitTool(
                    context,
                    {
                      toolCallId: `${context.nativeTurnId}:unsupported:${event.updateType}`,
                      kind: "other",
                      title: `Unsupported ACP update: ${event.updateType}`,
                      status: "completed",
                      data: { updateType: event.updateType },
                    },
                    undefined,
                    undefined,
                    updateOptions?.remainingBudget === undefined
                      ? undefined
                      : { remainingBudget: updateOptions.remainingBudget },
                  );
                }
              }
            }
          }
          yield* rearmDeferredFinalize(context);
        });

        const activeContext = Effect.gen(function* () {
          const context = yield* Ref.get(activeTurn);
          if (context === null || context.finalized) {
            return yield* new EffectAcpErrors.AcpTransportError({
              detail: "ACP agent requested input without an active turn",
              cause: "No active ACP turn",
            });
          }
          return context;
        });

        const beginApprovalRequest = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          params: EffectAcpSchema.RequestPermissionRequest,
          generation: number,
          transportRequestId: string,
        ) {
          yield* closeTextStreams(context);
          const parsed = parsePermissionRequest(params);
          const approvalOptions = flavor.approvalOptions?.(params);
          const nativeRequestId = params.toolCall.toolCallId;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver,
            providerTurnId: context.providerTurnId,
            nativeRequestId,
          });
          const decision = yield* Deferred.make<ProviderApprovalDecision>();
          const nativeResponseAcknowledgement = yield* Deferred.make<
            void,
            EffectAcpErrors.AcpError
          >();
          yield* registerNativeResponseAcknowledgement(
            generation,
            transportRequestId,
            nativeResponseAcknowledgement,
          );
          const now = yield* DateTime.now;
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const requestKind = providerRequestKind(parsed.kind);
          const nativeItemRef = { driver, nativeId: nativeRequestId, strength: "weak" as const };
          const ordinal = yield* resolveItemOrdinal(
            context,
            `${context.nativeTurnId}:approval:${nativeRequestId}`,
          );
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: context.providerTurnId,
            nativeRequestRef: nativeItemRef,
            kind: requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: now,
            resolvedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            parentNodeId: context.input.rootNodeId,
            rootNodeId: context.input.rootNodeId,
            kind: "approval_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "approval_request",
            requestId,
            requestKind,
            ...(parsed.detail === undefined ? {} : { prompt: parsed.detail }),
            ...(approvalOptions === undefined ? {} : { options: approvalOptions }),
          };
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(requestId), {
              type: "approval",
              generation,
              nativeResponseAcknowledgement,
              requestId,
              transportRequestId,
              decision,
              runtimeRequest,
              node,
              turnItem,
            });
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: context.input.threadId,
            runtimeRequest,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem,
          });
          return {
            context,
            decision,
            nativeResponseAcknowledgement,
            requestId,
            transportRequestId,
          } as const;
        });

        const beginUserInputRequest = Effect.fnUntraced(function* (
          makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterV2UserInputRequest>,
          generation: number,
          transportRequestId: string,
          requestSessionId?: string,
        ) {
          const context = yield* activeContext;
          const matchesRootSession =
            requestSessionId === undefined ||
            (requestSessionId === (yield* Ref.get(activeSessionId)) &&
              context.nativeThreadId === requestSessionId);
          if (
            matchesRootSession &&
            context.providerRetry?.confirmOnOutcome === true &&
            context.capturedWakeFailure === undefined &&
            !hasPendingUsageOutcomeCheck(context)
          ) {
            yield* emitProviderRetry(context, "completed");
          }
          if (matchesRootSession && context.failedPreSteerPrompt !== null) {
            yield* clearFailedPreSteerPrompt(context);
          }
          const request = yield* makeRequest(context);
          yield* closeTextStreams(context);
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver,
            providerTurnId: context.providerTurnId,
            nativeRequestId: request.nativeRequestId,
          });
          const answers = yield* Deferred.make<ProviderUserInputAnswers | null>();
          const nativeResponseAcknowledgement = yield* Deferred.make<
            void,
            EffectAcpErrors.AcpError
          >();
          yield* registerNativeResponseAcknowledgement(
            generation,
            transportRequestId,
            nativeResponseAcknowledgement,
          );
          const now = yield* DateTime.now;
          const nodeId = providerNodeId(request.nativeItemId);
          const turnItemId = providerTurnItemId(request.nativeItemId);
          const nativeItemRef = {
            driver,
            nativeId: request.nativeItemId,
            strength: "weak" as const,
          };
          const ordinal = yield* resolveItemOrdinal(context, request.nativeItemId);
          const runtimeRequest: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId: context.providerTurnId,
            nativeRequestRef: {
              driver,
              nativeId: request.nativeRequestId,
              strength: "weak",
            },
            kind: "user_input",
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId: input.providerSessionId,
            },
            createdAt: now,
            resolvedAt: null,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            parentNodeId: context.input.rootNodeId,
            rootNodeId: context.input.rootNodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: turnItemId,
            threadId: context.input.threadId,
            runId: context.input.runId,
            nodeId,
            providerThreadId: context.input.providerThread.id,
            providerTurnId: context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            questions: [...request.questions],
          };
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(requestId), {
              type: "user_input",
              generation,
              nativeResponseAcknowledgement,
              requestId,
              transportRequestId,
              answers,
              runtimeRequest,
              node,
              turnItem,
            });
            return updated;
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node,
          });
          yield* emitProviderEvent({
            type: "runtime_request.updated",
            driver,
            threadId: context.input.threadId,
            runtimeRequest,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem,
          });
          return {
            answers,
            context,
            nativeResponseAcknowledgement,
            requestId,
            transportRequestId,
          } as const;
        });

        const requestUserInputWithAdmission = Effect.fn(
          "AcpAdapterV2.requestUserInputWithAdmission",
        )(
          function* (
            generation: number,
            makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterV2UserInputRequest>,
            transportRequestId: string,
            requestSessionId?: string,
          ) {
            if (!(yield* awaitRequestTurn(generation))) {
              return { answers: null, acknowledgeNativeResponse: Effect.void };
            }
            return yield* runRuntimeCallbackAtGeneration(
              generation,
              beginUserInputRequest(makeRequest, generation, transportRequestId, requestSessionId),
            ).pipe(
              Effect.flatMap((pending) => {
                if (Option.isNone(pending)) return Effect.never;
                const { answers, requestId, transportRequestId } = pending.value;
                return Deferred.await(answers).pipe(
                  Effect.flatMap((result) =>
                    runRuntimeCallbackAtGeneration(generation, Effect.succeed(result)).pipe(
                      Effect.flatMap((checked) =>
                        Option.isSome(checked)
                          ? Effect.succeed({
                              acknowledgeNativeResponse: acknowledgeNativeResponse(
                                generation,
                                transportRequestId,
                              ),
                              answers: checked.value,
                            })
                          : Effect.never,
                      ),
                    ),
                  ),
                  Effect.ensuring(
                    runRuntimeCallbackAtGeneration(
                      generation,
                      Ref.update(pendingRuntimeRequests, (current) => {
                        const updated = new Map(current);
                        updated.delete(String(requestId));
                        return updated;
                      }),
                    ).pipe(Effect.asVoid),
                  ),
                );
              }),
            );
          },
          Effect.mapError(
            (cause) =>
              new EffectAcpErrors.AcpTransportError({
                detail: "Failed to handle ACP user input request",
                cause,
              }),
          ),
        );

        const cancelPendingRuntimeRequests = Effect.fnUntraced(function* (
          options: { readonly stopMcpCalls: boolean } = { stopMcpCalls: true },
        ) {
          const waiting = turnAttached;
          turnAttached = yield* Deferred.make<boolean>();
          yield* Deferred.succeed(waiting, false);
          // session/cancel does not end the agent's MCP calls; T3 runs them, so it stops them.
          if (options.stopMcpCalls && runtimeMcpBridge !== undefined) {
            yield* runtimeMcpBridge.stopCalls;
          }
          const requests = yield* Ref.modify(pendingRuntimeRequests, (current) => [
            [...current.values()],
            new Map<string, PendingRuntimeRequest>(),
          ]);
          if (requests.length === 0) return;

          const now = yield* DateTime.now;
          yield* Effect.forEach(
            requests,
            (request) =>
              Effect.gen(function* () {
                const cancelled = yield* request.type === "approval"
                  ? Deferred.succeed(request.decision, "cancel")
                  : Deferred.succeed(request.answers, null);
                if (!cancelled) return;

                yield* emitProviderEvent({
                  type: "runtime_request.updated",
                  driver,
                  threadId: request.node.threadId,
                  runtimeRequest: {
                    ...request.runtimeRequest,
                    status: "cancelled",
                    resolvedAt: now,
                  },
                });
                yield* emitProviderEvent({
                  type: "node.updated",
                  driver,
                  node: {
                    ...request.node,
                    status: "cancelled",
                    completedAt: now,
                  },
                });
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    ...request.turnItem,
                    status: "cancelled",
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }),
            { concurrency: 1, discard: true },
          );
        });

        const mutateCarryoverSubagentStatus = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          resultOverride?: string | null,
        ) {
          const now = yield* DateTime.now;
          const result =
            resultOverride !== undefined && resultOverride !== null && resultOverride.length > 0
              ? resultOverride
              : (subagent.task.result ?? (subagent.assistantText || null));
          const completedAt = acpSubagentStatusIsTerminal(status) ? now : null;
          if (subagent.task.status !== status) {
            subagent.lifecycleEpoch += 1;
          }
          subagent.task = {
            ...subagent.task,
            status,
            result,
            completedAt,
            updatedAt: now,
          };
        });

        const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          resultOverride?: string | null,
          options?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          if (acpSubagentStatusIsTerminal(status)) {
            yield* stopSubagentTranscriptFollowerWithBudget(subagent, options?.remainingBudget);
            yield* drainSubagentTranscript(subagent, true, undefined, options?.remainingBudget);
            yield* startSubagentTrailingTranscriptDrain(subagent, status);
            yield* terminalizeSubagentTools(subagent);
          }
          yield* flushSubagentAssistant(subagent);
          yield* mutateCarryoverSubagentStatus(subagent, status, resultOverride);
          const now = subagent.task.updatedAt;
          const nativeTaskId = subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id;
          const nativeItemRef = {
            driver,
            nativeId: nativeTaskId,
            strength: "strong" as const,
          };
          const parentProviderThreadId = subagent.parentProviderThreadId;
          const result = subagent.task.result;
          const completedAt = subagent.task.completedAt;
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: subagent.task.id,
              threadId: subagent.task.threadId,
              runId: subagent.task.runId,
              parentNodeId: subagent.task.parentNodeId,
              rootNodeId: subagent.task.parentNodeId,
              kind: "subagent",
              status,
              countsForRun: false,
              providerThreadId: parentProviderThreadId,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "node.updated",
            driver,
            node: {
              id: subagent.childRootNodeId,
              threadId: subagent.childThreadId,
              runId: null,
              parentNodeId: null,
              rootNodeId: subagent.childRootNodeId,
              kind: "root_turn",
              status,
              countsForRun: false,
              providerThreadId: subagent.task.providerThreadId,
              providerTurnId: null,
              nativeItemRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: subagent.task.startedAt,
              completedAt,
            },
          });
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver,
            turnItem: {
              id: subagent.turnItemId,
              threadId: subagent.task.threadId,
              runId: subagent.task.runId,
              nodeId: subagent.task.id,
              providerThreadId: parentProviderThreadId,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status,
              title: subagent.task.title,
              startedAt: subagent.task.startedAt,
              completedAt,
              updatedAt: now,
              type: "subagent",
              subagentId: subagent.task.id,
              origin: "provider_native",
              driver,
              providerInstanceId: subagent.task.providerInstanceId,
              childThreadId: subagent.childThreadId,
              prompt: subagent.task.prompt,
              result,
            },
          });
          if (acpSubagentStatusIsTerminal(status)) {
            subagent.terminalStatusProjected = true;
          }
        });

        const updateCarryoverSubagentStatus = Effect.fnUntraced(function* (
          nativeIdOrChildSessionId: string,
          status: OrchestrationV2Subagent["status"],
          result?: string | null,
          options?: { readonly project?: boolean },
        ) {
          const carryover = yield* Ref.get(carryoverSubagents);
          if (carryover === null) return false;
          const match = carryover.subagents.find((subagent) => {
            const nativeId = subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            return (
              nativeId === nativeIdOrChildSessionId ||
              subagent.childSessionId === nativeIdOrChildSessionId
            );
          });
          if (match === undefined) return false;
          const shouldProject = options?.project !== false;
          if (match.task.status === status) {
            if (!shouldProject || match.terminalStatusProjected) {
              return true;
            }
            yield* projectCarryoverSubagentStatus(match, status, result);
            return true;
          }
          if (match.task.status !== "running" && match.task.status !== "pending") {
            return false;
          }
          if (!shouldProject) {
            yield* mutateCarryoverSubagentStatus(match, status, result);
          } else {
            yield* projectCarryoverSubagentStatus(match, status, result);
          }
          return true;
        });

        const finishSubagentFromNotice = Effect.fnUntraced(function* (notice: {
          readonly childSessionId: string;
          readonly status: "completed" | "failed" | "cancelled";
          readonly result: string | null;
        }) {
          const context = yield* Ref.get(activeTurn);
          const subagent =
            context === null ? undefined : context.subagentsBySessionId.get(notice.childSessionId);
          const known =
            subagent ??
            (yield* Ref.get(carryoverSubagents))?.subagents.find(
              (candidate) =>
                candidate.childSessionId === notice.childSessionId ||
                candidate.task.nativeTaskRef?.nativeId === notice.childSessionId,
            );
          if (known !== undefined && acpSubagentStatusBlocksTurnSettlement(known.task.status)) {
            yield* recordWakeReport(notice.childSessionId, {
              kind: "subagent",
              label: known.task.title ?? known.task.prompt,
              outcome: notice.status,
              childThreadId: known.childThreadId,
            });
          }
          if (context !== null && subagent !== undefined && !context.finalized) {
            if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return;
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status: notice.status,
              childSessionId: notice.childSessionId,
              result: notice.result,
              suppressNormalTool: true,
            });
            yield* rearmDeferredFinalize(context);
            return;
          }
          const carryover = yield* Ref.get(carryoverSubagents);
          yield* updateCarryoverSubagentStatus(
            notice.childSessionId,
            notice.status,
            notice.result,
            {
              project:
                carryover !== null &&
                carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
                carryover.projectsLateUpdates,
            },
          );
        });

        applyFinalizedActiveTurnSubagentTerminal = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (flavor.extractSubagentUpdate === undefined) return false;

          const applyTerminal = Effect.fnUntraced(function* (
            subagent: ActiveAcpSubagent,
            update: AcpAdapterV2SubagentUpdate,
          ) {
            if (!acpSubagentStatusIsTerminal(update.status)) return false;
            if (acpSubagentStatusIsTerminal(subagent.task.status)) {
              if (subagent.terminalStatusProjected || context.finalizedStatus !== "completed") {
                return true;
              }
            }
            if (context.finalizedStatus === "completed") {
              yield* emitSubagent(context, update);
            } else {
              yield* mutateCarryoverSubagentStatus(subagent, update.status, update.result);
            }
            return true;
          });

          const sessionUpdate = notification.update;
          if (
            sessionUpdate.sessionUpdate === "tool_call" ||
            sessionUpdate.sessionUpdate === "tool_call_update"
          ) {
            for (const event of parseSessionUpdateEvent(notification).events) {
              if (event._tag !== "ToolCallUpdated") continue;
              const toolCall = flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall;
              const subagentUpdate = extractSubagentUpdate(toolCall);
              if (
                subagentUpdate === undefined ||
                !acpSubagentStatusIsTerminal(subagentUpdate.status)
              ) {
                continue;
              }
              const subagent =
                context.subagents.get(subagentUpdate.nativeTaskId) ??
                (subagentUpdate.childSessionId === null
                  ? undefined
                  : context.subagentsBySessionId.get(subagentUpdate.childSessionId)) ??
                context.subagentsBySessionId.get(notification.sessionId);
              if (subagent === undefined) continue;
              const nativeTaskId =
                subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
              if (
                subagentUpdate.nativeTaskId !== nativeTaskId &&
                (subagentUpdate.childSessionId === null ||
                  (subagentUpdate.childSessionId !== subagent.childSessionId &&
                    subagentUpdate.childSessionId !== notification.sessionId))
              ) {
                continue;
              }
              if (yield* applyTerminal(subagent, subagentUpdate)) return true;
            }
          }

          if (
            sessionUpdate.sessionUpdate === "user_message_chunk" &&
            sessionUpdate.content.type === "text" &&
            flavor.extractSubagentEndNotice !== undefined
          ) {
            const notice = flavor.extractSubagentEndNotice(sessionUpdate.content.text);
            const subagent =
              notice === undefined
                ? undefined
                : context.subagentsBySessionId.get(notice.childSessionId);
            if (notice !== undefined && subagent !== undefined) {
              return yield* applyTerminal(subagent, {
                nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: notice.status,
                childSessionId: notice.childSessionId,
                result: null,
                suppressNormalTool: true,
              });
            }
          }

          return false;
        });

        const projectDeferredCarryoverTerminals = Effect.fnUntraced(function* (
          subagents: ReadonlyArray<ActiveAcpSubagent>,
          options?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          for (const subagent of subagents) {
            if (
              subagent.task.status === "running" ||
              subagent.task.status === "pending" ||
              subagent.terminalStatusProjected
            ) {
              continue;
            }
            yield* projectCarryoverSubagentStatus(
              subagent,
              subagent.task.status,
              subagent.task.result,
              options,
            );
          }
        });

        const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
          carryover: AcpCarryoverSubagents | null,
          status: "interrupted" | "failed" = "interrupted",
          options?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          if (carryover === null) return;
          const defaultDeadline =
            options?.remainingBudget === undefined
              ? (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT)
              : undefined;
          const effectiveBudget =
            options?.remainingBudget ??
            Effect.map(Clock.currentTimeMillis, (now) => {
              const remaining = defaultDeadline! - now;
              return remaining > 0 ? Duration.millis(remaining) : undefined;
            });
          for (const subagent of carryover.subagents) {
            yield* terminalizeSubagentTools(subagent);
            if (acpSubagentStatusIsTerminal(subagent.task.status)) {
              if (!subagent.terminalStatusProjected) {
                yield* projectCarryoverSubagentStatus(
                  subagent,
                  subagent.task.status,
                  subagent.task.result,
                  { remainingBudget: effectiveBudget },
                );
              }
              continue;
            }
            yield* projectCarryoverSubagentStatus(subagent, status, undefined, {
              remainingBudget: effectiveBudget,
            });
          }
        });

        const projectAcpRuntimeSessionUpdateEffect =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(
            function* (
              rawNotification: EffectAcpSchema.SessionNotification,
              updateOptions?: { readonly arrivedBeforeActiveTurn?: boolean },
            ) {
              if (flavor.ignoreSessionUpdate?.(rawNotification) === true) return;
              // Replayed history feeds snapshots only; it must not drive live turn or wake state.
              if (sessionUpdateIsReplay(rawNotification)) {
                const normalized =
                  flavor.normalizeSessionUpdate?.(rawNotification) ?? rawNotification;
                yield* projectExtractedContextUsage(normalized, false);
                yield* recordLoadedHistory(normalized, false);
                return;
              }
              const liveContext = yield* Ref.get(activeTurn);
              const preAttachWakeForUserTurn =
                isPreAttachWakeForActiveUserTurn(liveContext, rawNotification, updateOptions) ||
                (yield* isBufferedWakeOwnedToolNotification(liveContext, rawNotification)) ||
                (yield* isDetachedToolNotification(liveContext, rawNotification));
              const activityRecorded = !preAttachWakeForUserTurn;
              if (activityRecorded) {
                yield* recordConfirmedTurnNotificationActivity(liveContext, rawNotification);
              }
              const embedded = embeddedTerminalIdsFromSessionUpdate(rawNotification);
              if (embedded !== undefined) {
                rememberEmbeddedTerminals({
                  ...embedded,
                  sessionId: rawNotification.sessionId,
                });
              }
              const notification =
                clientTerminals === undefined
                  ? rawNotification
                  : resolveEmbeddedTerminalContent(
                      rawNotification,
                      clientTerminals.readOutputSnapshot,
                    );
              if (notification.update.sessionUpdate === "available_commands_update") {
                const sessionId = rawNotification.sessionId;
                const advertisedCommands = notification.update.availableCommands;
                yield* SubscriptionRef.update(advertisedCommandNames, (current) => {
                  const updated = new Map(current);
                  updated.set(
                    sessionId,
                    new Set(advertisedCommands.map((command) => command.name.trim().toLowerCase())),
                  );
                  return updated;
                });
                yield* flavor.onAvailableCommandsUpdate?.(advertisedCommands) ?? Effect.void;
              }
              if (
                notification.update.sessionUpdate === "config_option_update" ||
                notification.update.sessionUpdate === "current_mode_update"
              ) {
                yield* publishSessionConfiguration(runtime);
              }
              const normalized = flavor.normalizeSessionUpdate?.(notification) ?? notification;
              // Turn projection misses compactions that finish while idle or after settlement.
              if (
                normalized.update.sessionUpdate === "compaction_update" &&
                normalized.update.status === "completed"
              ) {
                yield* markSessionCompacted(normalized.sessionId, normalized.update.compactionId);
              }
              yield* handleSessionUpdate(normalized, {
                ...updateOptions,
                activityRecorded,
              });
            },
            Effect.mapError(
              (cause) =>
                new EffectAcpErrors.AcpTransportError({
                  detail: "Failed to project an ACP session update",
                  cause,
                }),
            ),
          );
        const projectAcpRuntimeSessionUpdate = (
          handlerGeneration: number,
          rawNotification: EffectAcpSchema.SessionNotification,
        ) =>
          Ref.get(activeTurn).pipe(
            Effect.flatMap((turnAtArrival) =>
              runRuntimeCallbackAtGeneration(
                handlerGeneration,
                projectAcpRuntimeSessionUpdateEffect(rawNotification, {
                  arrivedBeforeActiveTurn: turnAtArrival === null || turnAtArrival.finalized,
                }),
              ),
            ),
            Effect.asVoid,
          );

        // Post-settle background work retains the latest turn policy.
        const clientPolicyContext = Effect.map(Ref.get(activeTurn), (context) => ({
          policy: context?.input.runtimePolicy ?? latestRuntimePolicy,
          turnKey: context === null ? null : String(context.providerTurnId),
        }));

        const denyClientRequest = (operation: string, disposition: "ask" | "deny") =>
          Effect.logWarning("ACP client policy denied a client-mediated operation", {
            operation,
            disposition,
          }).pipe(
            Effect.andThen(
              Effect.fail(
                EffectAcpErrors.AcpRequestError.internalError(
                  disposition === "ask"
                    ? `The active T3 runtime policy requires approval for ${operation}. Request permission with session/request_permission before retrying.`
                    : `The active T3 runtime policy does not allow ${operation}.`,
                ),
              ),
            ),
          );

        const guardClientTerminalCreate = clientPolicyContext.pipe(
          Effect.flatMap(({ policy, turnKey }) => {
            const disposition = acpClientExecuteDisposition(policy);
            if (
              disposition === "allow" ||
              (disposition === "ask" && clientPolicyGrants.allowsExecute(turnKey))
            ) {
              return Effect.void;
            }
            return denyClientRequest("terminal/create", disposition);
          }),
        );

        const wireAcpRuntimeTerminalHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
        ) {
          if (clientTerminals === undefined) return;
          yield* targetRuntime.handleCreateTerminal((request) =>
            guardClientTerminalCreate.pipe(Effect.andThen(clientTerminals.create(request))),
          );
          yield* targetRuntime.handleTerminalOutput(clientTerminals.output);
          yield* targetRuntime.handleTerminalWaitForExit(clientTerminals.waitForExit);
          yield* targetRuntime.handleTerminalKill(clientTerminals.kill);
          yield* targetRuntime.handleTerminalRelease(clientTerminals.release);
        });

        const wireAcpRuntimeMcpHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          mcpBridge: AcpMcpOverAcpBridge | undefined,
        ) {
          if (mcpBridge === undefined) return;
          const mapMcpBridgeError = Effect.mapError(
            (error: Error) =>
              new EffectAcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: error.message,
                cause: error,
              }),
          );
          yield* targetRuntime.handleMcpConnect((request) =>
            mcpBridge.connect(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpMessage((request) =>
            mcpBridge.message(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpNotification((request) =>
            mcpBridge.notification(request).pipe(mapMcpBridgeError),
          );
          yield* targetRuntime.handleMcpDisconnect((request) =>
            mcpBridge.disconnect(request).pipe(mapMcpBridgeError),
          );
        });

        // The adopted response never passes through the raw session-update
        // handler, so this is its one catalog publication.
        const adoptLateSessionSetup = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          result: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          provisionalBuildSnapshot: AcpNativeBuildConfiguration | undefined,
        ) {
          const current = yield* Ref.get(activeSessionSetup);
          if (current === null || current.sessionId !== result.sessionId) {
            return;
          }
          yield* Ref.set(activeSessionSetup, result);
          yield* resetPublishedCatalogKey;
          // The selection was configured against the provisional setup's
          // options, so the next turn re-applies it against the real ones.
          yield* Ref.set(activeSelection, null);
          yield* Ref.set(activeInteractionMode, null);
          // A build snapshot saved before the adoption was seen holds the
          // provisional state; one saved by a deferred openSession
          // configuration already read the adopted options and stays.
          if (
            provisionalBuildSnapshot !== undefined &&
            nativeBuildConfigurationBySessionId.get(result.sessionId) === provisionalBuildSnapshot
          ) {
            nativeBuildConfigurationBySessionId.delete(result.sessionId);
          }
          yield* refreshModelSwitchCapability;
          yield* publishSessionConfiguration(targetRuntime);
        });

        const wireAcpRuntimeHandlers = Effect.fnUntraced(function* (
          targetRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"],
          handlerGeneration: number,
          handlerOptions: {
            readonly sessionUpdates?: boolean;
            readonly terminals?: boolean;
            readonly mcp?: boolean;
            readonly scope?: Scope.Scope;
          } = {},
        ) {
          yield* targetRuntime.getEvents().pipe(
            Stream.runForEach((event) => {
              if (event._tag === "EventStreamBarrier") {
                return Deferred.succeed(event.acknowledge, undefined).pipe(Effect.asVoid);
              }
              return runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.andThen(
                  event._tag === "ConfigOptionsUpdated"
                    ? refreshModelSwitchCapability
                    : event._tag === "SessionSetupAdopted"
                      ? Effect.suspend(() => {
                          const adopt = adoptLateSessionSetup(
                            targetRuntime,
                            event.result,
                            nativeBuildConfigurationBySessionId.get(event.result.sessionId),
                          );
                          if (lateSessionSetup.openSessionConfigured) return adopt;
                          lateSessionSetup.pending = adopt;
                          return Effect.void;
                        })
                      : Effect.void,
                  flavor.onSessionEvent?.(event, input.runtimePolicy.cwd ?? process.cwd()) ??
                    Effect.void,
                ),
              ).pipe(Effect.asVoid);
            }),
            Effect.forkIn(handlerOptions.scope ?? runtimeScope ?? sessionScope),
          );
          const requestUserInput = (
            request: AcpAdapterV2UserInputRequest,
            requestContext: EffectAcpProtocol.AcpRequestContext,
          ) =>
            requestUserInputWithAdmission(
              handlerGeneration,
              () => Effect.succeed(request),
              requestContext.requestId,
              request.nativeSessionId,
            );
          const clientFileSystem = flavor.clientFileSystem;
          if (clientFileSystem !== undefined) {
            yield* targetRuntime.handleReadTextFile((request) =>
              clientPolicyContext.pipe(
                Effect.flatMap(({ policy }) =>
                  clientFileSystem.readTextFile(
                    request,
                    policy.cwd,
                    policy.workspace?.extraRoots ?? [],
                  ),
                ),
              ),
            );
            const writeTextFile = clientFileSystem.writeTextFile;
            if (writeTextFile !== undefined) {
              yield* targetRuntime.handleWriteTextFile((request) =>
                clientPolicyContext.pipe(
                  Effect.flatMap(({ policy }) => writeTextFile(request, policy.cwd)),
                ),
              );
            }
          }
          if (handlerOptions.mcp !== false) {
            yield* wireAcpRuntimeMcpHandlers(targetRuntime, runtimeMcpBridge);
          }
          if (handlerOptions.terminals !== false) {
            yield* wireAcpRuntimeTerminalHandlers(targetRuntime);
          }
          if (handlerOptions.sessionUpdates !== false) {
            yield* targetRuntime.handleSessionUpdate((rawNotification) =>
              projectAcpRuntimeSessionUpdate(handlerGeneration, rawNotification),
            );
          }
          yield* targetRuntime.handleRequestPermission((nativeParams, requestContext) =>
            Effect.gen(function* () {
              if (
                postSettleContinuationEnabled &&
                flavor.wakeOnDetachedRequest &&
                nativeParams.sessionId !== (yield* Ref.get(activeSessionId))
              ) {
                return { outcome: { outcome: "cancelled" } } as const;
              }
              const trackedTurn = yield* Ref.get(activeTurn);
              const params =
                trackedTurn !== null && nativeParams.sessionId === (yield* Ref.get(activeSessionId))
                  ? withTrackedPermissionToolCall(
                      nativeParams,
                      trackedTurn.tools.get(nativeParams.toolCall.toolCallId),
                    )
                  : nativeParams;
              const transportRequestId = requestContext.requestId;
              const permissionQuestion = flavor.extractPermissionQuestion?.(params);
              if (permissionQuestion !== undefined) {
                const userInput = yield* requestUserInputWithAdmission(
                  handlerGeneration,
                  (context) =>
                    applySteerBoundaryPermissionRequest(context, params).pipe(
                      Effect.as({
                        nativeItemId: `${params.sessionId}:question:${params.toolCall.toolCallId}`,
                        nativeMethod: "session/request_permission",
                        nativeRequestId: params.toolCall.toolCallId,
                        nativeSessionId: params.sessionId,
                        questions: [permissionQuestion.question],
                      }),
                    ),
                  transportRequestId,
                  params.sessionId,
                );
                const response =
                  userInput.answers === null
                    ? undefined
                    : permissionQuestion.respond(userInput.answers);
                yield* userInput.acknowledgeNativeResponse;
                return response ?? ({ outcome: { outcome: "cancelled" } } as const);
              }
              const answerableParams =
                flavor.answerablePermissionOptions === undefined
                  ? params
                  : { ...params, options: flavor.answerablePermissionOptions(params) };
              const dispositionFor = (
                policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
                request: EffectAcpSchema.RequestPermissionRequest,
              ) => (flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request);
              // Kiro leaves the kind off the permission request for a `tool_call` it already
              // sent, so policy takes it and the call's changed paths from that tool. Tool ids
              // are only unique within a session and these are the root session's tools, so
              // callers pass no tool for another session's request.
              const policyRequest = (knownTool: AcpToolCallState | undefined) =>
                withTrackedChangedPaths(
                  params.toolCall.kind == null && knownTool?.kind !== undefined
                    ? { ...params, toolCall: { ...params.toolCall, kind: knownTool.kind } }
                    : params,
                  unreadToolCalls.has(params.sessionId, params.toolCall.toolCallId)
                    ? withUnknownChangedPaths(knownTool, params.toolCall.toolCallId)
                    : knownTool,
                );
              const arrivalTool =
                trackedTurn !== null && params.sessionId === (yield* Ref.get(activeSessionId))
                  ? trackedTurn.tools.get(params.toolCall.toolCallId)
                  : undefined;
              if (
                (followsAgentWorkState &&
                  dispositionFor(latestRuntimePolicy, policyRequest(arrivalTool)) === "ask") ||
                (postSettleContinuationEnabled && flavor.wakeOnDetachedRequest)
              ) {
                if (!(yield* awaitRequestTurn(handlerGeneration)))
                  return { outcome: { outcome: "cancelled" } } as const;
              }
              const admitted = yield* runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.gen(function* () {
                  const context = followsAgentWorkState
                    ? yield* Ref.get(activeTurn)
                    : yield* activeContext;
                  const isRootSession = params.sessionId === (yield* Ref.get(activeSessionId));
                  if (
                    isRootSession &&
                    context !== null &&
                    !context.finalized &&
                    context.nativeThreadId === params.sessionId &&
                    context.failedPreSteerPrompt !== null &&
                    !context.tools.has(params.toolCall.toolCallId)
                  ) {
                    yield* clearFailedPreSteerPrompt(context);
                  }
                  const disposition = dispositionFor(
                    context?.input.runtimePolicy ?? latestRuntimePolicy,
                    policyRequest(
                      isRootSession ? context?.tools.get(params.toolCall.toolCallId) : undefined,
                    ),
                  );
                  if (disposition === "allow") {
                    const optionId = selectAutoApprovedPermissionOption(answerableParams);
                    return {
                      _tag: "Immediate" as const,
                      response:
                        optionId === undefined
                          ? ({ outcome: { outcome: "cancelled" } } as const)
                          : ({ outcome: { outcome: "selected", optionId } } as const),
                    };
                  }
                  if (disposition === "deny") {
                    const optionId = selectPermissionOptionId(answerableParams, "decline");
                    return {
                      _tag: "Immediate" as const,
                      response:
                        optionId === undefined
                          ? ({ outcome: { outcome: "cancelled" } } as const)
                          : ({ outcome: { outcome: "selected", optionId } } as const),
                    };
                  }
                  const approvalContext = yield* activeContext;
                  if (approvalContext !== null) {
                    const matchesRootApprovalSession =
                      isRootSession && approvalContext.nativeThreadId === params.sessionId;
                    if (
                      matchesRootApprovalSession &&
                      approvalContext.providerRetry?.confirmOnOutcome === true &&
                      approvalContext.capturedWakeFailure === undefined &&
                      !hasPendingUsageOutcomeCheck(approvalContext) &&
                      !approvalContext.tools.has(params.toolCall.toolCallId)
                    ) {
                      yield* emitProviderRetry(approvalContext, "completed");
                    }
                    if (
                      matchesRootApprovalSession &&
                      approvalContext.failedPreSteerPrompt !== null &&
                      !approvalContext.tools.has(params.toolCall.toolCallId)
                    ) {
                      yield* clearFailedPreSteerPrompt(approvalContext);
                    }
                    yield* applySteerBoundaryPermissionRequest(approvalContext, params);
                  }
                  return {
                    _tag: "Pending" as const,
                    pending: yield* beginApprovalRequest(
                      approvalContext,
                      params,
                      handlerGeneration,
                      transportRequestId,
                    ),
                  };
                }),
              );
              if (Option.isNone(admitted)) {
                return yield* Effect.never;
              }
              if (admitted.value._tag === "Immediate") {
                const response = admitted.value.response;
                const checked = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    return response;
                  }),
                );
                return Option.isSome(checked) ? checked.value : yield* Effect.never;
              }
              const {
                context,
                decision: pendingDecision,
                requestId,
                transportRequestId: pendingTransportRequestId,
              } = admitted.value.pending;
              const parsedPermission = parsePermissionRequest(params);
              const answered = yield* Deferred.await(pendingDecision).pipe(
                Effect.ensuring(
                  runRuntimeCallbackAtGeneration(
                    handlerGeneration,
                    Ref.update(pendingRuntimeRequests, (current) => {
                      const updated = new Map(current);
                      updated.delete(String(requestId));
                      return updated;
                    }),
                  ).pipe(Effect.asVoid),
                ),
              );
              // A card that never offered "this session" (Kiro's, whose
              // allow_always saves a workspace rule) cannot be answered with
              // it by a stale client or a hand-made respond call.
              const offeredOptions = flavor.approvalOptions?.(params);
              const decision =
                answered === "acceptForSession" &&
                offeredOptions !== undefined &&
                !offeredOptions.some((option) => option.decision === "acceptForSession")
                  ? "accept"
                  : answered;
              if (decision === "accept" || decision === "acceptForSession") {
                clientPolicyGrants.recordApproval({
                  toolKind: parsedPermission.kind,
                  scope: decision === "acceptForSession" ? "session" : "turn",
                  turnKey: String(context.providerTurnId),
                });
              }
              const response = (() => {
                if (decision === "cancel") {
                  return { outcome: { outcome: "cancelled" } } as const;
                }
                const optionId = selectPermissionOptionId(answerableParams, decision);
                return optionId === undefined
                  ? ({ outcome: { outcome: "cancelled" } } as const)
                  : ({ outcome: { outcome: "selected", optionId } } as const);
              })();
              const checked = yield* runRuntimeCallbackAtGeneration(
                handlerGeneration,
                Effect.succeed(response),
              );
              if (Option.isNone(checked)) return yield* Effect.never;
              yield* acknowledgeNativeResponse(handlerGeneration, pendingTransportRequestId);
              return checked.value;
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new EffectAcpErrors.AcpTransportError({
                    detail: "Failed to handle an ACP permission request",
                    cause,
                  }),
              ),
              holdingAgentRequest(handlerGeneration),
            ),
          );
          yield* targetRuntime.handleElicitation((params, requestContext) =>
            Effect.gen(function* () {
              const transportRequestId = requestContext.requestId;
              const requestSessionId =
                "sessionId" in params && typeof params.sessionId === "string"
                  ? params.sessionId
                  : undefined;
              if (
                params.mode === "form" &&
                (unknownRecord(params._meta)?.codex_approval_kind === "mcp_tool_call" ||
                  transportRequestId.startsWith("mcp_tool_call_approval_"))
              ) {
                const mcpApprovalDisposition = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const context = yield* activeContext;
                    const disposition = acpMcpToolApprovalElicitationDisposition(
                      context.input.runtimePolicy,
                      params,
                      transportRequestId,
                    );
                    if (disposition === undefined || disposition === "ask") {
                      return disposition;
                    }
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    return disposition;
                  }),
                );
                if (Option.isNone(mcpApprovalDisposition)) return yield* Effect.never;
                if (mcpApprovalDisposition.value === "allow") {
                  return { action: "accept", content: {} } as const;
                }
              }
              if (
                params.mode === "url" &&
                "url" in params &&
                typeof params.url === "string" &&
                "elicitationId" in params &&
                typeof params.elicitationId === "string"
              ) {
                const { elicitationId, url } = params;
                const admitted = yield* runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    const nativeResponseAcknowledgement = yield* Deferred.make<
                      void,
                      EffectAcpErrors.AcpError
                    >();
                    yield* registerNativeResponseAcknowledgement(
                      handlerGeneration,
                      transportRequestId,
                      nativeResponseAcknowledgement,
                    );
                    const currentContext = yield* Ref.get(activeTurn);
                    const matchesRootSession =
                      requestSessionId === undefined ||
                      (requestSessionId === (yield* Ref.get(activeSessionId)) &&
                        currentContext?.nativeThreadId === requestSessionId);
                    if (
                      matchesRootSession &&
                      currentContext !== null &&
                      !currentContext.finalized &&
                      currentContext.providerRetry?.confirmOnOutcome === true &&
                      currentContext.capturedWakeFailure === undefined &&
                      !hasPendingUsageOutcomeCheck(currentContext)
                    ) {
                      yield* emitProviderRetry(currentContext, "completed");
                    }
                    if (
                      matchesRootSession &&
                      currentContext !== null &&
                      !currentContext.finalized &&
                      currentContext.failedPreSteerPrompt !== null
                    ) {
                      yield* clearFailedPreSteerPrompt(currentContext);
                    }
                    const accepted = yield* (
                      flavor.onUrlElicitation?.({
                        elicitationId,
                        url,
                        message: params.message,
                      }) ?? Effect.succeed(false)
                    );
                    return accepted
                      ? ({ action: "accept" } as const)
                      : ({ action: "decline" } as const);
                  }),
                );
                if (Option.isNone(admitted)) return yield* Effect.never;
                return admitted.value;
              }
              if (params.mode !== "form" || !("requestedSchema" in params)) {
                return { action: "decline" } as const;
              }
              const nativeForm = flavor.extractElicitationForm?.(params);
              const parsedForm =
                nativeForm === undefined
                  ? parseElicitationForm(params.requestedSchema, params.message, {
                      allowOther: unknownRecord(params._meta)?.["cognition.ai/allowOther"] === true,
                    })
                  : undefined;
              const form: ElicitationQuestionForm | undefined =
                nativeForm !== undefined
                  ? withOptionalChoices(nativeForm, params.requestedSchema)
                  : parsedForm === undefined
                    ? undefined
                    : {
                        questions: parsedForm.questions,
                        respond: (answers) => {
                          const content = parsedForm.content(answers);
                          return content === undefined
                            ? { action: "cancel" }
                            : { action: "accept", content };
                        },
                      };
              if (form === undefined) return { action: "decline" } as const;

              const userInput = yield* requestUserInputWithAdmission(
                handlerGeneration,
                (context) =>
                  Effect.gen(function* () {
                    yield* applySteerBoundaryUserInputRequest(context);
                    const ordinal = yield* Ref.getAndUpdate(
                      nextElicitationOrdinal,
                      (current) => current + 1,
                    );
                    // An ACP session survives a restart, but this counter starts over.
                    const nativeRequestId = `${context.nativeTurnId}:elicitation:${ordinal}`;
                    return {
                      nativeItemId: nativeRequestId,
                      nativeRequestId,
                      questions: form.questions,
                    };
                  }),
                transportRequestId,
                requestSessionId,
              );
              const response =
                userInput.answers === null
                  ? ({ action: "cancel" } as const)
                  : form.respond(userInput.answers);
              yield* userInput.acknowledgeNativeResponse;
              return response;
            }).pipe(holdingAgentRequest(handlerGeneration)),
          );
          if (flavor.registerExtensions !== undefined) {
            yield* flavor.registerExtensions({
              runtime: targetRuntime,
              reportProviderRetry: (notice) =>
                runRuntimeCallbackAtGeneration(handlerGeneration, reportProviderRetry(notice)).pipe(
                  Effect.asVoid,
                ),
              requestUserInput,
              captureProposedPlan,
              lastProposedPlanMarkdown,
              finishSubagent: (notice) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) !== notice.sessionId) return;
                    yield* finishSubagentFromNotice(notice);
                  }),
                ).pipe(Effect.asVoid),
              markSessionCompacted: (sessionId) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  markSessionCompacted(sessionId),
                ).pipe(Effect.asVoid),
              reportForegroundWork: (notice) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) === notice.sessionId) {
                      rootForegroundWork = notice.state;
                    }
                    const context = yield* Ref.get(activeTurn);
                    if (
                      context === null ||
                      context.finalized ||
                      context.interrupted ||
                      context.nativeThreadId !== notice.sessionId
                    )
                      return;
                    if (notice.state === "running") {
                      context.workAccepted = true;
                    } else if (context.workAccepted) {
                      yield* Deferred.succeed(context.foregroundIdle, undefined);
                      yield* finalizeTurn(context, "completed");
                    }
                  }),
                ).pipe(Effect.asVoid),
              applyBackgroundTaskMutation: (incoming) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) !== incoming.sessionId) return;
                    const context = yield* backgroundCommandTurn(incoming.taskId);
                    let mutation = incoming;
                    if (
                      incoming.status !== "running" &&
                      context !== undefined &&
                      (incoming.report?.kind === "command" ||
                        context.backgroundCommands.has(incoming.taskId))
                    ) {
                      const previous = context.backgroundCommands.get(incoming.taskId);
                      const toolCallId = context.toolCallIdsByBackgroundTaskId.get(incoming.taskId);
                      const tool =
                        toolCallId === undefined ? undefined : context.tools.get(toolCallId);
                      const output =
                        incoming.output ??
                        previous?.output ??
                        (tool === undefined ? undefined : toolOutputText(tool));
                      // Missing exit codes decode as success; they cannot undo a known failure.
                      const completion = {
                        status: previous?.status === "failed" ? "failed" : incoming.status,
                        ...(output === undefined ? {} : { output }),
                      };
                      context.backgroundCommands.set(incoming.taskId, completion);
                      mutation = { ...incoming, ...completion };
                    }
                    if (
                      mutation.status !== "running" &&
                      mutation.report !== undefined &&
                      !(yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).has(mutation.taskId)
                    ) {
                      yield* recordWakeReport(mutation.taskId, {
                        ...mutation.report,
                        outcome: mutation.status,
                      });
                    }
                    yield* applyLateBackgroundMutation(mutation.sessionId, mutation);
                    if (mutation.status !== "running") {
                      yield* finishRegisteredBackgroundTool({
                        taskId: mutation.taskId,
                        status: mutation.status,
                        ...(mutation.output === undefined ? {} : { output: mutation.output }),
                      });
                    }
                  }),
                ).pipe(Effect.asVoid),
            });
          }
        });

        const makeRuntimeMcpBridge = Effect.fnUntraced(function* (
          mcpContext: AcpMcpContext,
          scope: Scope.Scope,
        ) {
          if (mcpContext.endpoint === undefined || mcpContext.authorization === undefined) {
            return undefined;
          }
          const mcpBridge = yield* makeAcpMcpOverAcpBridge({
            endpoint: mcpContext.endpoint,
            authorization: mcpContext.authorization,
            toolExposure: mcpContext.bridgeToolExposure,
            allocateConnectionId: random.uuidV4(),
          });
          yield* Scope.addFinalizer(scope, mcpBridge.dispose);
          return mcpBridge;
        });

        const spawnAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          if (runtimeScope !== undefined) {
            yield* Scope.close(runtimeScope, Exit.void);
            yield* endReleasedTools("failed");
          }
          runtimeScope = yield* Scope.make();
          const mcpContext = yield* readMcpContext(threadId);
          runtimeMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, runtimeScope);
          const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
          openAgentRequests = new Set();
          runtime = yield* flavor
            .makeRuntime(
              makeRuntimeInput(runtimeGeneration, openAgentRequests, mcpContext, resumeSessionId),
            )
            .pipe(
              Effect.provideService(Scope.Scope, runtimeScope),
              Effect.provideService(SecureRandom.SecureRandom, random),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Effect.provideService(AgentScope, agentScope),
              Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
            );
        });

        const startAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          resumeSessionId?: string,
        ) {
          if (resumeSessionId !== undefined) yield* Ref.set(loadingSessionId, resumeSessionId);
          const startup = Effect.gen(function* () {
            yield* spawnAcpRuntime(threadId, resumeSessionId);
            yield* wireAcpRuntimeHandlers(runtime, yield* Ref.get(runtimeCallbackGeneration));
            return yield* runtime.start();
          });
          return yield* (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
            Effect.onError(() => Ref.set(loadingSessionId, null)),
          );
        });

        const restartAcpRuntime = Effect.fnUntraced(function* (threadId: ThreadId | null) {
          yield* spawnAcpRuntime(threadId);
          yield* wireAcpRuntimeHandlers(runtime, yield* Ref.get(runtimeCallbackGeneration));
        });

        const startReplacementAcpRuntime = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
          commitSessionState: (
            replacement: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          ) => Effect.Effect<void>,
        ) {
          const previousScope = runtimeScope;
          const previousGeneration = yield* Ref.get(runtimeCallbackGeneration);
          yield* runtimeCallbackPermit.withPermit(awaitAdmittedNativeResponses);

          // Keep live callbacks active until replacement startup succeeds.
          const replacementGeneration = yield* allocateRuntimeCallbackGeneration;
          const replacementScope = yield* Scope.make();
          const replacementAgentRequests = new Set<string>();
          type CandidateLifecycle =
            | { readonly _tag: "Starting" }
            | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
            | { readonly _tag: "Committed" };
          const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
          const handleCandidateTermination: AcpAdapterV2RuntimeInput["onTermination"] = (error) =>
            Ref.modify(
              candidateLifecycle,
              (current): readonly [Effect.Effect<void>, CandidateLifecycle] => {
                if (current._tag === "Committed") {
                  return [handleRuntimeTerminationAtGeneration(replacementGeneration), current];
                }
                return [
                  Effect.void,
                  current._tag === "Terminated"
                    ? current
                    : ({ _tag: "Terminated", error } as const),
                ];
              },
            ).pipe(Effect.flatten);
          const stagedSessionUpdates: Array<EffectAcpSchema.SessionNotification> = [];
          let handleCandidateSessionUpdate: (
            notification: EffectAcpSchema.SessionNotification,
          ) => Effect.Effect<void, EffectAcpErrors.AcpError> = (notification) =>
            Effect.sync(() => {
              stagedSessionUpdates.push(notification);
            });
          let replacementMcpBridge: AcpMcpOverAcpBridge | undefined;
          const startup = Effect.gen(function* () {
            const mcpContext = yield* readMcpContext(threadId);
            replacementMcpBridge = yield* makeRuntimeMcpBridge(mcpContext, replacementScope);
            const replacementRuntime = yield* flavor
              .makeRuntime(
                makeRuntimeInput(
                  replacementGeneration,
                  replacementAgentRequests,
                  mcpContext,
                  undefined,
                  handleCandidateTermination,
                ),
              )
              .pipe(
                Effect.provideService(Scope.Scope, replacementScope),
                Effect.provideService(SecureRandom.SecureRandom, random),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
                Effect.provideService(AgentScope, agentScope),
                Effect.provideService(AgentScopeThreadId, threadId ?? undefined),
              );
            yield* replacementRuntime.handleSessionUpdate((notification) =>
              Effect.suspend(() => handleCandidateSessionUpdate(notification)),
            );
            yield* wireAcpRuntimeMcpHandlers(replacementRuntime, replacementMcpBridge);
            const started = yield* replacementRuntime.start();
            return { replacementRuntime, started };
          });
          const replacementExit = yield* Effect.exit(
            (flavor.withRuntimeStartup?.(startup) ?? startup).pipe(
              Effect.onInterrupt(() =>
                Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
              ),
            ),
          );
          if (Exit.isFailure(replacementExit)) {
            yield* runtimeCallbackPermit.withPermit(
              quarantineNativeTransportAtGeneration(replacementGeneration),
            );
            yield* Scope.close(replacementScope, Exit.void).pipe(Effect.ignore);
            return yield* Effect.failCause(replacementExit.cause);
          }

          yield* runtimeCallbackPermit
            .withPermit(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  yield* awaitAdmittedNativeResponses;
                  yield* wireAcpRuntimeHandlers(
                    replacementExit.value.replacementRuntime,
                    replacementGeneration,
                    {
                      sessionUpdates: false,
                      terminals: false,
                      mcp: false,
                      scope: replacementScope,
                    },
                  );
                  const lifecycle = yield* Ref.modify(
                    candidateLifecycle,
                    (current): readonly [CandidateLifecycle, CandidateLifecycle] =>
                      current._tag === "Terminated"
                        ? [current, current]
                        : [{ _tag: "Committed" }, { _tag: "Committed" }],
                  );
                  if (lifecycle._tag === "Terminated") {
                    return yield* lifecycle.error;
                  }
                  yield* quarantineNativeTransportAtGeneration(previousGeneration);
                  runtime = replacementExit.value.replacementRuntime;
                  runtimeScope = replacementScope;
                  runtimeMcpBridge = replacementMcpBridge;
                  openAgentRequests = replacementAgentRequests;
                  yield* Ref.set(runtimeCallbackGeneration, replacementGeneration);
                  prepareTerminalEnvironment(
                    yield* readMcpContext(threadId),
                    replacementExit.value.started.sessionId,
                  );
                  yield* wireAcpRuntimeTerminalHandlers(replacementExit.value.replacementRuntime);
                  yield* commitSessionState(replacementExit.value.started);
                  while (true) {
                    const buffered = stagedSessionUpdates.splice(0, stagedSessionUpdates.length);
                    if (buffered.length === 0) {
                      handleCandidateSessionUpdate = (notification) =>
                        projectAcpRuntimeSessionUpdate(replacementGeneration, notification);
                      break;
                    }
                    yield* Effect.forEach(
                      buffered,
                      (notification) =>
                        projectAcpRuntimeSessionUpdateEffect(notification).pipe(
                          Effect.catchCause((cause) =>
                            Effect.logError("failed to replay staged ACP session update", {
                              driver,
                              cause,
                            }),
                          ),
                        ),
                      { discard: true },
                    );
                  }
                  yield* cancelPendingRuntimeRequests();
                  if (previousScope !== undefined) {
                    yield* Scope.close(previousScope, Exit.void).pipe(
                      Effect.catchCause((cause) =>
                        Effect.logError("failed to close replaced ACP runtime scope", {
                          driver,
                          cause,
                        }),
                      ),
                    );
                  }
                }),
              ),
            )
            .pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit)
                  ? Ref.get(candidateLifecycle).pipe(
                      Effect.flatMap((lifecycle) =>
                        lifecycle._tag === "Committed"
                          ? Effect.void
                          : Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
                      ),
                    )
                  : Effect.void,
              ),
            );
          return replacementExit.value.started;
        });

        const commitReplacementSession = Effect.fn("AcpAdapterV2.commitReplacementSession")(
          function* (
            threadId: ThreadId | null,
            candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          ) {
            rememberTerminalEnvironment(candidate.sessionId, yield* readMcpContext(threadId));
            yield* Ref.set(runtimeRestartRequired, false);
            yield* reportStartupPhase(undefined);
            yield* Ref.set(activeSessionId, candidate.sessionId);
            yield* setActiveSessionSetup(candidate);
            yield* Ref.set(activeSelection, null);
            yield* Ref.set(activeInteractionMode, null);
            yield* Ref.set(promptInstructionStates, new Map());
            yield* Ref.set(promptRuntimeInstructions, new Map());
            yield* Ref.set(deliveredAppContext, new Map());
            yield* Ref.set(compactionMarkers, new Map());
            yield* Ref.set(completedCompactionIds, new Set());
            yield* Ref.set(compactionUsageInvalidatedIds, new Set());
            yield* Ref.set(snapshot, emptySnapshotState());
            yield* endReleasedTools("failed");
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                yield* Ref.set(stoppedRunQuarantine, false);
                yield* Ref.set(wakeBuffer, []);
                yield* Ref.set(inferredWakeClosed, null);
                yield* resetBufferedWakeState;
                yield* Ref.set(wakeReports, noWakeReports);
                yield* Ref.set(continuationRequested, false);
                yield* Ref.set(runningBackgroundTaskIds, new Set());
                yield* Ref.set(detachedBackgroundCommands, new Map());
                yield* Ref.set(detachedUnawaitedTools, new Map());
                yield* Ref.set(endedBackgroundTaskIds, new Set());
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
                yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
                const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                yield* Ref.set(postSettleOutcomeCheck, null);
                yield* Ref.set(postSettlePromptCountAnchor, null);
                yield* Ref.set(freshUnstartedSessionId, candidate.sessionId);
                if (previousCarryover !== null) {
                  yield* Effect.forEach(
                    previousCarryover.subagents,
                    stopSubagentTranscriptFollower,
                    { discard: true },
                  );
                }
                yield* stopIdleOutlivingSubagents();
                yield* Ref.set(suppressPostSettleMonitorPrompt, false);
                yield* Ref.set(lastTurnRoute, null);
              }),
            );
          },
        );

        // Read before the session exists: its own config updates replace what the client showed.
        const unsetOptionDefaults = yield* flavor.unsetOptionDefaults ?? Effect.succeed([]);
        const initialStart = yield* Effect.result(
          startAcpRuntime(input.threadId, input.initialNativeThreadId),
        );
        const started = Result.isSuccess(initialStart)
          ? initialStart.success
          : yield* Effect.gen(function* () {
              const failedMethod =
                "method" in initialStart.failure ? initialStart.failure.method : undefined;
              if (
                input.initialNativeThreadId === undefined ||
                (failedMethod !== "session/load" && failedMethod !== "session/resume")
              ) {
                return yield* initialStart.failure;
              }
              yield* Ref.set(initialSessionActivationFailure, {
                sessionId: input.initialNativeThreadId,
                error: initialStart.failure,
              });
              itemIdentityVersion = 2;
              yield* Ref.set(runtimeRestartRequired, false);
              prepareClaimableTerminalEnvironment(yield* readMcpContext(input.threadId));
              return yield* startAcpRuntime(input.threadId);
            });
        const initialSessionWasFresh =
          input.initialNativeThreadId === undefined || !Result.isSuccess(initialStart);
        yield* Ref.set(activeSessionId, started.sessionId);
        yield* Ref.set(freshUnstartedSessionId, initialSessionWasFresh ? started.sessionId : null);
        yield* Ref.set(loadingSessionId, null);
        yield* setActiveSessionSetup(started);
        rememberTerminalEnvironment(started.sessionId, yield* readMcpContext(input.threadId));
        yield* runtime.drainEvents;
        const steersWithPrompt = flavor.steersWithPrompt?.(started.initializeResult) === true;
        const capabilities = negotiatedCapabilities(
          yield* readCapabilities,
          started,
          flavor.modelOptionArrivesLate === true,
          flavor.forkFromTurn?.supported(started.initializeResult) === true,
          steersWithPrompt,
        );
        const canLoadSession = started.initializeResult.agentCapabilities?.loadSession === true;
        const canResumeSession =
          started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null;
        const supportsImagePrompts = acpSupportsImagePrompts({
          flavorSupportsImagePrompts: flavor.supportsImagePrompts,
          negotiatedImage:
            started.initializeResult.agentCapabilities?.promptCapabilities?.image === true,
        });

        const activateSession = Effect.fnUntraced(function* (
          sessionId: string,
          threadId: ThreadId | null,
        ) {
          const initialFailure = yield* Ref.modify(initialSessionActivationFailure, (failure) =>
            failure?.sessionId === sessionId ? [failure.error, null] : [undefined, failure],
          );
          if (initialFailure !== undefined) {
            return yield* initialFailure;
          }
          const mcpContext = yield* readMcpContext(threadId);
          const activationOptions = acpMcpActivation(mcpContext);
          prepareTerminalEnvironment(mcpContext, sessionId);
          yield* Ref.set(loadingSessionId, sessionId);
          const activated = yield* Effect.gen(function* () {
            if (!canLoadSession && !canResumeSession) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP driver cannot load or resume session ${sessionId}`,
              });
            }
            yield* reportStartupPhase("resume");
            return canResumeSession && (flavor.preferResumeSession === true || !canLoadSession)
              ? yield* runtime.resumeSession(sessionId, activationOptions)
              : yield* runtime.loadSession(sessionId, activationOptions);
          }).pipe(
            Effect.onError(() => Ref.set(loadingSessionId, null)),
            Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))),
          );
          rememberTerminalEnvironment(activated.sessionId, yield* readMcpContext(threadId));
          yield* Ref.set(freshUnstartedSessionId, null);
          yield* Ref.set(postSettlePromptCountAnchor, null);
          return activated;
        });

        const validateModelSelection = Effect.fn("AcpAdapterV2.validateModelSelection")(function* (
          modelSelection: ModelSelection,
        ) {
          const model = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
          if (
            flavor.applyModelSelection !== undefined ||
            model.length === 0 ||
            model === "default" ||
            model === "auto" ||
            flavor.customModels?.includes(model) === true
          )
            return;
          const option = findModelConfigOption(yield* runtime.getConfigOptions);
          const models = (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models;
          const available =
            option?.type === "select"
              ? flattenSelectChoices(option.options).some((choice) => choice.value === model)
              : models?.availableModels.some((choice) => choice.modelId === model);
          if (available === false) {
            return yield* new AcpModelSelectionError({
              model: modelSelection.model,
              cause: EffectAcpErrors.AcpRequestError.invalidParams(
                "The requested model is not available in this session.",
              ),
            });
          }
        });

        const configureSession = Effect.fnUntraced(function* (
          startResult: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          modelSelection: ModelSelection,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          unsetOptionDefaults: NonNullable<ModelSelection["options"]> = [],
        ) {
          yield* Ref.set(activeSelection, null);
          const requestedModel = flavor.resolveModelId?.(modelSelection) ?? modelSelection.model;
          // Invalid params is the agent refusing the value, and the runtime
          // raises the same code when the session's model option does not offer
          // it. Other failures, such as sign-in or a lost connection, keep their
          // own error.
          const rejectedModel = (error: EffectAcpErrors.AcpError) =>
            error._tag === "AcpRequestError" && error.code === -32602
              ? new AcpModelSelectionError({ model: modelSelection.model, cause: error })
              : error;
          const recordAppliedModel = (applied: string) =>
            Ref.update(activeSessionSetup, (setup) => {
              const models = setup?.sessionSetupResult.models;
              if (setup === null || models == null || models.currentModelId === applied) {
                return setup;
              }
              return {
                ...setup,
                sessionSetupResult: {
                  ...setup.sessionSetupResult,
                  models: { ...models, currentModelId: applied },
                },
              };
            });
          // Returns false when the live catalog does not offer the model yet.
          const applyCatalogModel = Effect.fnUntraced(function* () {
            // Stored catalog choices can expire; explicitly configured custom IDs
            // are validated by the agent instead.
            const isCustomModel = flavor.customModels?.includes(requestedModel) === true;
            const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
            const modelState = startResult.sessionSetupResult.models;
            if (modelOption?.type === "select") {
              if (
                !isCustomModel &&
                !flattenSelectChoices(modelOption.options).some(
                  (choice) => choice.value === requestedModel,
                )
              ) {
                return false;
              }
              yield* runtime
                .setConfigOption(modelOption.id, requestedModel, {
                  resendCurrentValue: flavor.alwaysSetModel === true,
                })
                .pipe(Effect.mapError(rejectedModel));
            } else if (
              modelState != null &&
              (isCustomModel ||
                modelState.availableModels.some((model) => model.modelId === requestedModel))
            ) {
              if (modelState.currentModelId !== requestedModel) {
                yield* runtime.setSessionModel(requestedModel).pipe(Effect.mapError(rejectedModel));
              }
            } else {
              return false;
            }
            yield* recordAppliedModel(requestedModel);
            return true;
          });
          let modelPending = false;
          if (flavor.applyModelSelection !== undefined) {
            const applied = yield* flavor
              .applyModelSelection({
                runtime,
                startResult,
                modelSelection,
              })
              .pipe(Effect.mapError(rejectedModel));
            if (applied !== undefined) yield* recordAppliedModel(applied);
          } else if (requestedModel.length > 0 && !(yield* applyCatalogModel())) {
            // The catalog can follow another picked option (a provider switch), so retry the
            // model after those apply. Without one, reject before changing the agent's settings.
            const liveOptions = yield* runtime.getConfigOptions;
            modelPending = (modelSelection.options ?? []).some((selection) =>
              liveOptions.some(
                (option) =>
                  option.id === selection.id &&
                  option.category !== "mode" &&
                  option.category !== "collaboration_mode",
              ),
            );
            if (!modelPending) yield* validateModelSelection(modelSelection);
          }
          const configOptions = yield* runtime.getConfigOptions;
          // A picked mode applies only when the flavor places it within the bound; an unknown mode
          // could be the agent's own skip-approval mode. Modes known to be permission levels are
          // also bounded by the thread's runtime mode, so model options cannot widen it.
          const ceiling =
            flavor.runtimeModeForSessionMode === undefined ||
            (runtimePolicy.maxRuntimeMode !== undefined &&
              isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode))
              ? runtimePolicy.maxRuntimeMode
              : runtimePolicy.runtimeMode;
          const isModeChoice = (id: string) =>
            id === ACP_SESSION_MODE_OPTION_ID ||
            configOptions.some(
              (option) =>
                option.id === id &&
                (option.category === "mode" || option.category === "collaboration_mode"),
            );
          const withinCeiling = (selection: { readonly id: string; readonly value: unknown }) => {
            if (ceiling === undefined || ceiling === "full-access" || !isModeChoice(selection.id)) {
              return true;
            }
            const granted =
              typeof selection.value === "string"
                ? flavor.runtimeModeForSessionMode?.(selection.value)
                : undefined;
            return granted !== undefined && !isRuntimeModeAbove(granted, ceiling);
          };
          const explicitSelections = modelSelection.options ?? [];
          const implicitSelections = unsetOptionDefaults.filter(
            (implicit) => !explicitSelections.some((selection) => selection.id === implicit.id),
          );
          const optionSelections = [...explicitSelections, ...implicitSelections].flatMap(
            (selection) => {
              if (flavor.ownedModelOptionIds?.includes(selection.id) === true) return [];
              if (!withinCeiling(selection)) return [];
              return [
                selection.value === ACP_EMPTY_OPTION_VALUE
                  ? { ...selection, value: "" }
                  : selection.value === ACP_LITERAL_EMPTY_OPTION_VALUE
                    ? { ...selection, value: ACP_EMPTY_OPTION_VALUE }
                    : selection,
              ];
            },
          );
          const availableConfigIds = new Set(configOptions.map((option) => option.id));
          const hasNativeConfigWithSyntheticModeId = availableConfigIds.has(
            ACP_SESSION_MODE_OPTION_ID,
          );
          const modeSelection = hasNativeConfigWithSyntheticModeId
            ? undefined
            : optionSelections.find((selection) => selection.id === ACP_SESSION_MODE_OPTION_ID);
          const configSelections = hasNativeConfigWithSyntheticModeId
            ? optionSelections
            : optionSelections.filter((selection) => selection.id !== ACP_SESSION_MODE_OPTION_ID);
          // Probe descriptors union models; skip options absent from the live session and use agent defaults.
          const unsupportedConfigIds = configSelections
            .map((selection) => selection.id)
            .filter((id) => !availableConfigIds.has(id));
          if (unsupportedConfigIds.length > 0) {
            yield* Effect.logWarning(
              "ACP session does not expose requested configuration option(s)",
              {
                driver,
                sessionId: startResult.sessionId,
                optionIds: unsupportedConfigIds,
              },
            );
          }
          for (const selection of configSelections) {
            if (!availableConfigIds.has(selection.id)) continue;
            // Advertised values union models; skip per-model rejections instead of failing session open.
            const option = configOptions.find((candidate) => candidate.id === selection.id);
            if (
              option !== undefined &&
              option.type === "select" &&
              typeof selection.value === "string"
            ) {
              const advertisedValues = option.options.flatMap((entry) =>
                "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
              );
              if (!advertisedValues.includes(selection.value)) continue;
            }
            yield* runtime.setConfigOption(selection.id, selection.value).pipe(
              Effect.catchTags({
                AcpRequestError: (error) =>
                  error.code === -32602
                    ? Effect.logWarning("ACP session rejected a configuration option value", {
                        optionId: selection.id,
                        value: selection.value,
                        detail: error.message,
                      })
                    : Effect.fail(error),
              }),
            );
          }
          // An option such as a provider switch can change which models the agent offers.
          if (modelPending && !(yield* applyCatalogModel())) {
            yield* validateModelSelection(modelSelection);
          }
          for (const selection of flavor.sessionConfigForPolicy?.(runtimePolicy) ?? []) {
            const option = (yield* runtime.getConfigOptions).find(
              (candidate) => candidate.id === selection.id,
            );
            if (option?.type !== "select" || option.currentValue === selection.value) continue;
            const advertisedValues = option.options.flatMap((entry) =>
              "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
            );
            if (!advertisedValues.includes(selection.value)) continue;
            yield* runtime.setConfigOption(selection.id, selection.value);
          }
          const policyMode = flavor.sessionModeForPolicy?.(runtimePolicy);
          const modeLocked = flavor.lockSessionModeToPolicy && policyMode !== undefined;
          if (policyMode !== undefined) {
            yield* runtime.setMode(policyMode);
          }
          const modeState = yield* runtime.getModeState;
          if (
            !modeLocked &&
            modeSelection !== undefined &&
            typeof modeSelection.value === "string" &&
            modeState?.availableModes.some((mode) => mode.id === modeSelection.value) === true &&
            modeState.currentModeId !== modeSelection.value
          ) {
            yield* runtime.setMode(modeSelection.value);
          }
          const effectiveModeState = yield* runtime.getModeState;
          const effectiveConfigOptions = yield* runtime.getConfigOptions;
          const planSensitiveOptions = effectiveConfigOptions.filter(
            (
              option,
            ): option is Extract<
              EffectAcpSchema.SessionConfigOption,
              { readonly type: "select" }
            > =>
              option.type === "select" &&
              (option.category === "mode" || option.category === "collaboration_mode"),
          );
          if (runtimePolicy.interactionMode === "plan") {
            if (!nativeBuildConfigurationBySessionId.has(startResult.sessionId)) {
              nativeBuildConfigurationBySessionId.set(startResult.sessionId, {
                ...(effectiveModeState === undefined
                  ? {}
                  : { modeId: effectiveModeState.currentModeId }),
                configOptions: planSensitiveOptions.map((option) => ({
                  id: option.id,
                  value: option.currentValue,
                })),
              });
            }
            const planMode = effectiveModeState?.availableModes.find((mode) =>
              isAcpPlanModeId(mode.id),
            );
            if (planMode !== undefined && effectiveModeState?.currentModeId !== planMode.id) {
              yield* runtime.setMode(planMode.id);
            }
            for (const option of planSensitiveOptions) {
              const choices = option.options.flatMap((entry) =>
                "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
              );
              const requested = choices.find(isAcpPlanModeId);
              if (requested !== undefined && option.currentValue !== requested) {
                yield* runtime.setConfigOption(option.id, requested);
              }
            }
          } else {
            const nativeBuild = nativeBuildConfigurationBySessionId.get(startResult.sessionId);
            if (nativeBuild !== undefined) {
              if (
                policyMode === undefined &&
                nativeBuild.modeId !== undefined &&
                effectiveModeState?.currentModeId !== nativeBuild.modeId &&
                effectiveModeState?.availableModes.some(
                  (mode) => mode.id === nativeBuild.modeId,
                ) === true
              ) {
                yield* runtime.setMode(nativeBuild.modeId);
              }
              for (const saved of nativeBuild.configOptions) {
                const option = effectiveConfigOptions.find(
                  (candidate) => candidate.type === "select" && candidate.id === saved.id,
                );
                if (
                  option === undefined ||
                  option.type !== "select" ||
                  (policyMode !== undefined && option.category === "mode")
                )
                  continue;
                const choices = option.options.flatMap((entry) =>
                  "value" in entry ? [entry.value] : entry.options.map((choice) => choice.value),
                );
                if (option.currentValue !== saved.value && choices.includes(saved.value)) {
                  yield* runtime.setConfigOption(option.id, saved.value);
                }
              }
              nativeBuildConfigurationBySessionId.delete(startResult.sessionId);
            }
          }
          yield* validateModelSelection(modelSelection);
          yield* Ref.set(configuredModes, yield* readModes);
          yield* Ref.set(configuredRuntimeMode, runtimePolicy.runtimeMode);
          yield* publishSessionConfiguration(runtime);
        });

        yield* configureSession(
          started,
          input.modelSelection,
          input.runtimePolicy,
          started.sessionId !== input.initialNativeThreadId ? unsetOptionDefaults : [],
        );
        yield* Ref.set(activeSelection, input.modelSelection);
        yield* Ref.set(activeInteractionMode, input.runtimePolicy.interactionMode);
        const createdAt = yield* DateTime.now;
        let providerSession: OrchestrationV2ProviderSession = {
          id: input.providerSessionId,
          driver,
          providerInstanceId: options.instanceId,
          status: "ready",
          cwd: input.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: {
            ...capabilities,
            sessions: {
              ...capabilities.sessions,
              supportsModelSwitchInSession:
                capabilities.sessions.supportsModelSwitchInSession ||
                canSwitchModelInSession(
                  yield* runtime.getConfigOptions,
                  (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
                ),
            },
          },
          createdAt,
          updatedAt: createdAt,
          lastError: null,
        };
        // Config options can first offer a model after setup, e.g. when a
        // session/load response arrives after replay idle. Upgrade-only: a
        // later partial config update must not revoke the switch mid-session.
        refreshModelSwitchCapability = Effect.gen(function* () {
          if (providerSession.capabilities.sessions.supportsModelSwitchInSession) {
            return;
          }
          const supportsModelSwitchInSession = canSwitchModelInSession(
            yield* runtime.getConfigOptions,
            (yield* Ref.get(activeSessionSetup))?.sessionSetupResult.models,
          );
          if (!supportsModelSwitchInSession) {
            return;
          }
          const updatedAt = yield* DateTime.now;
          const { capabilities } = providerSession;
          providerSession = {
            ...providerSession,
            capabilities: {
              ...capabilities,
              sessions: { ...capabilities.sessions, supportsModelSwitchInSession },
            },
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportStartupPhase = Effect.fn("AcpAdapterV2.reportStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const updatedAt = yield* DateTime.now;
          // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
          const phase =
            requested ??
            (Ref.getUnsafe(runtimeRestartRequired) && Ref.getUnsafe(activeTurn) === null
              ? "launch"
              : undefined);
          if (providerSession.startupPhase === phase) return;
          const { startupPhase: _reported, ...reported } = providerSession;
          providerSession = {
            ...reported,
            ...(phase === undefined ? {} : { startupPhase: phase }),
            updatedAt,
          };
          yield* emitProviderEvent({ type: "provider_session.updated", driver, providerSession });
        });
        reportRuntimeGone = Effect.suspend(() =>
          providerSession.startupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
        );
        // An agent that exited while the session opened found these reports unset.
        yield* reportRuntimeGone;
        lateSessionSetup.openSessionConfigured = true;
        const pendingLateSessionSetup = lateSessionSetup.pending;
        lateSessionSetup.pending = null;
        if (pendingLateSessionSetup !== null) {
          yield* pendingLateSessionSetup;
        }

        const providerTurnPayload = (
          context: ActiveAcpTurn,
          status: OrchestrationV2ProviderTurn["status"],
          completedAt: DateTime.Utc | null,
        ): OrchestrationV2ProviderTurn => ({
          id: context.providerTurnId,
          providerThreadId: context.input.providerThread.id,
          nodeId: context.input.rootNodeId,
          runAttemptId: context.input.attemptId,
          nativeTurnRef:
            context.nativePromptId === undefined
              ? { driver, nativeId: context.nativeTurnId, strength: "weak" }
              : { driver, nativeId: context.nativePromptId, strength: "strong" },
          ordinal: context.input.providerTurnOrdinal,
          status,
          startedAt: context.startedAt,
          completedAt,
          ...(status === "running" || status === "pending"
            ? {}
            : {
                // The prompt tap only captures usage for flavors that declared
                // per-turn counters, so undeclared agents stay unavailable here.
                turnTokenUsage: acpPerTurnPromptUsage(
                  context.promptUsage,
                  context.subagents.size > 0,
                  status,
                  flavor.geminiPromptUsage,
                ),
              }),
        });

        const terminalizeOpenSubagents = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "interrupted" | "failed",
          terminalizeOptions?: {
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          for (const subagent of context.subagents.values()) {
            yield* terminalizeSubagentTools(subagent);
            if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
              continue;
            }
            yield* emitSubagent(
              context,
              {
                nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status,
                childSessionId: subagent.childSessionId,
                result: subagent.task.result,
                suppressNormalTool: true,
              },
              terminalizeOptions,
            );
          }
        });

        const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          options: {
            readonly terminalizeSubagents: boolean;
            readonly remainingBudget?: Effect.Effect<Duration.Duration | undefined>;
          },
        ) {
          for (const tool of context.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              yield* emitTool(context, tool, "interrupted");
            }
          }
          if (!options.terminalizeSubagents) return;
          yield* terminalizeOpenSubagents(
            context,
            "interrupted",
            options.remainingBudget === undefined
              ? undefined
              : { remainingBudget: options.remainingBudget },
          );
        });

        const terminalizeOpenForegroundTools = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "failed" = "completed",
          options?: { readonly unstartedOnly?: boolean },
        ) {
          for (const tool of context.tools.values()) {
            if (status === "completed" && context.unawaitedToolCallIds.has(tool.toolCallId)) {
              continue;
            }
            if (!acpCompletedTurnShouldTerminalizeTool(tool, { ...flavor, extractSubagentUpdate }))
              continue;
            if (options?.unstartedOnly === true && tool.status !== "pending") continue;
            yield* emitTool(context, tool, status);
          }
        });

        /**
         * `cancelAfterPromptStarts`: waits until the agent started the prompt or the
         * bound passed since `session/prompt` (since Stop, if none was sent). False
         * when the prompt settled first, so there is nothing to cancel.
         */
        const promptStillRunsAfterHold = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const hold = flavor.cancelAfterPromptStarts;
          if (hold === undefined) return true;
          if (yield* Deferred.isDone(context.promptStarted)) return true;
          yield* options.testHooks?.onCancelHeld?.() ?? Effect.void;
          const boundPassed = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const elapsed = now - (context.promptSentAt ?? now);
            yield* Effect.sleep(
              Duration.millis(Math.max(0, Duration.toMillis(hold.bound) - elapsed)),
            );
          });
          return yield* Effect.raceFirst(
            Effect.raceFirst(Deferred.await(context.promptStarted), boundPassed).pipe(
              Effect.as(true),
            ),
            Deferred.await(context.completed).pipe(Effect.as(false)),
          );
        });
        const quarantineStoppedRun = Effect.fnUntraced(function* () {
          yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.update(continuationGeneration, (value) => value + 1);
              yield* Ref.set(stoppedRunQuarantine, true);
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(inferredWakeClosed, null);
              yield* resetBufferedWakeState;
              for (const entry of pendingPostSettleOutcomeChecks) {
                entry.preserveForContinuation = false;
              }
              pendingPostSettleOutcomeChecks.clear();
              yield* Ref.set(wakeReports, noWakeReports);
              yield* Ref.set(continuationRequested, false);
              yield* Ref.set(runningBackgroundTaskIds, new Set());
              yield* Ref.set(detachedBackgroundCommands, new Map());
              yield* Ref.set(detachedUnawaitedTools, new Map());
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
              yield* Ref.set(postSettleOutcomeCheck, null);
              yield* Ref.set(postSettlePromptCountAnchor, null);
              if (previousCarryover !== null) {
                yield* Effect.forEach(previousCarryover.subagents, stopSubagentTranscriptFollower, {
                  discard: true,
                });
              }
              yield* stopIdleOutlivingSubagents();
              yield* Ref.set(lastTurnRoute, null);
            }),
          );
        });

        // Re-applying the thread's mode would undo a deliberate exit, such as leaving plan mode once
        // the plan was approved. Report it instead, so picking the old mode again is a real change.
        const reportAgentModeChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
          const selection = yield* Ref.get(activeSelection);
          if (selection === null || selection.options === undefined) return;
          const configured = yield* Ref.get(configuredModes);
          const live = yield* readModes;
          const changes: Array<{ id: string; from: string; to: string }> = [];
          const options = selection.options.map((option) => {
            const value = live.get(option.id);
            if (
              value === undefined ||
              typeof option.value !== "string" ||
              value === configured.get(option.id) ||
              value === option.value
            ) {
              return option;
            }
            changes.push({ id: option.id, from: option.value, to: value });
            return { ...option, value };
          });
          if (changes.length === 0) return;
          yield* Ref.set(activeSelection, { ...selection, options });
          yield* Ref.set(configuredModes, live);
          yield* emitProviderEvent({
            type: "thread_model_selection.updated",
            driver,
            threadId,
            instanceId: selection.instanceId,
            changes,
          });
        });

        const effectiveLateWakeTurnEvidenceBoundary = (
          context: ActiveAcpTurn,
        ): number | undefined =>
          context.lateWakeErrorBoundary === undefined
            ? context.lateWakeTurnEvidenceBoundary
            : context.lateWakeTurnEvidenceBoundary === undefined
              ? context.lateWakeErrorBoundary
              : Math.max(context.lateWakeErrorBoundary, context.lateWakeTurnEvidenceBoundary);

        const checkTurnOutcomeRaw = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          checkOutcome: AcpPromptOutcomeCheck,
          checkOptions?: {
            readonly retired?: boolean;
            readonly reportProgress?: boolean;
            readonly ignoreErrorAtOrBefore?: number;
            readonly onStepBound?: (stepIndex: number) => void;
            readonly onOwnUserInputIndex?: (stepIndex: number) => void;
            readonly result?: EffectAcpSchema.PromptResponse;
            readonly timeout?: Duration.Input;
          },
        ): Effect.fn.Return<AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined> {
          const lateWakeBoundary = context.lateWakeErrorBoundary;
          const lateWakeTurnEvidenceBoundary = effectiveLateWakeTurnEvidenceBoundary(context);
          const mergedIgnoreErrorAtOrBefore =
            lateWakeBoundary === undefined
              ? checkOptions?.ignoreErrorAtOrBefore
              : checkOptions?.ignoreErrorAtOrBefore === undefined
                ? lateWakeBoundary
                : Math.max(lateWakeBoundary, checkOptions.ignoreErrorAtOrBefore);
          const requireUserInputBeforeComplete =
            ((!context.isContinuationTurn && context.hadPreAttachWake) ||
              context.hasReplacementPrompt) &&
            (checkOptions?.retired === true || checkOptions?.reportProgress === true);
          const boundErrorToOwnUserInput = context.hasReplacementPrompt;
          const outcomeOptions =
            checkOptions?.retired !== undefined ||
            checkOptions?.reportProgress !== undefined ||
            mergedIgnoreErrorAtOrBefore !== undefined ||
            lateWakeTurnEvidenceBoundary !== undefined ||
            requireUserInputBeforeComplete ||
            boundErrorToOwnUserInput ||
            checkOptions?.onStepBound !== undefined ||
            checkOptions?.onOwnUserInputIndex !== undefined
              ? {
                  ...(checkOptions?.retired === undefined ? {} : { retired: checkOptions.retired }),
                  ...(checkOptions?.reportProgress === undefined
                    ? {}
                    : { reportProgress: checkOptions.reportProgress }),
                  ...(mergedIgnoreErrorAtOrBefore === undefined
                    ? {}
                    : { ignoreErrorAtOrBefore: mergedIgnoreErrorAtOrBefore }),
                  ...(lateWakeTurnEvidenceBoundary === undefined
                    ? {}
                    : { ignoreTurnEvidenceAtOrBefore: lateWakeTurnEvidenceBoundary }),
                  ...(requireUserInputBeforeComplete
                    ? { requireUserInputBeforeComplete: true }
                    : {}),
                  ...(boundErrorToOwnUserInput ? { boundErrorToOwnUserInput: true } : {}),
                  ...(checkOptions?.onStepBound === undefined
                    ? {}
                    : { onStepBound: checkOptions.onStepBound }),
                  ...(checkOptions?.onOwnUserInputIndex === undefined
                    ? {}
                    : { onOwnUserInputIndex: checkOptions.onOwnUserInputIndex }),
                }
              : undefined;
          return yield* Effect.interruptible(
            checkOutcome(checkOptions?.result ?? { stopReason: "end_turn" }, outcomeOptions).pipe(
              Effect.timeout(checkOptions?.timeout ?? PROMPT_OUTCOME_CHECK_TIMEOUT),
            ),
          ).pipe(
            Effect.catchCause((cause) => {
              const failure = Cause.findErrorOption(cause);
              const reason = Option.isSome(failure)
                ? Cause.isTimeoutError(failure.value)
                  ? "timeout"
                  : "failure"
                : Cause.hasInterruptsOnly(cause)
                  ? "interrupted"
                  : "defect";
              return Effect.logError("failed to check settled ACP turn outcome", {
                driver,
                threadId: context.input.threadId,
                sessionId: context.nativeThreadId,
                reason,
              }).pipe(Effect.as("inconclusive" as const));
            }),
          );
        });

        // If a non-continuation turn's outcome check observes an error step that belongs to a
        // confirmed or still-settling preserved pre-attach wake, attribute that step to the wake
        // and re-check the active turn past it instead of falsely failing the user turn.
        const filterLateWakeFailure = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          checkOutcome: AcpPromptOutcomeCheck,
          outcome: AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
          checkOptions: {
            readonly retired?: boolean;
            readonly reportProgress?: boolean;
            readonly onOwnUserInputIndex?: (stepIndex: number) => void;
            readonly result?: EffectAcpSchema.PromptResponse;
          },
          remainingBudget: Effect.Effect<Duration.Duration | undefined>,
          turnEvidenceBoundaryBeforeCheck: number | undefined,
        ): Effect.fn.Return<AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined> {
          const canPublishLateWakeState = Effect.gen(function* () {
            return (
              !context.finalized &&
              (yield* Ref.get(activeTurn)) === context &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              !(yield* Ref.get(runtimeRestartRequired)) &&
              !(yield* Ref.get(continuationClosed)) &&
              ((yield* Ref.get(wakeBuffer)).length > 0 ||
                (yield* Ref.get(pendingContinuationLiveEvents)).length > 0 ||
                (yield* Ref.get(continuationRequested)))
            );
          });
          const verifyPositiveCompletionOwnership = Effect.fnUntraced(
            function* (): Effect.fn.Return<
              AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined
            > {
              const needsUserPromptOwnership =
                (!context.isContinuationTurn && context.hadPreAttachWake) ||
                context.hasReplacementPrompt;
              if (!needsUserPromptOwnership) return "completed";
              const userInputCheck = context.hasReplacementPrompt
                ? checkOutcome.hasUserInputSinceBaseline
                : (checkOutcome.hasUserInputSinceBaseline ??
                  context.turnOutcomeCheck?.hasUserInputSinceBaseline);
              if (userInputCheck === undefined) return "completed";
              const userInputBudget = yield* remainingBudget;
              if (userInputBudget === undefined) return undefined;
              const hasUserInput = yield* Effect.interruptible(
                userInputCheck().pipe(Effect.timeout(userInputBudget)),
              ).pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (context.finalized || !hasUserInput) return undefined;
              if (checkOptions.reportProgress !== true) return "completed";
              if (
                !context.hasReplacementPrompt &&
                context.preAttachWakeOutcomeCheck !== undefined &&
                context.turnOutcomeCheck?.hasUserInputSinceBaseline !== undefined &&
                (yield* Ref.get(activeTurn)) === context
              ) {
                const rereadBudget = yield* remainingBudget;
                if (rereadBudget === undefined) return undefined;
                let rereadStepBound: number | undefined = undefined;
                const wakeCheck = context.preAttachWakeOutcomeCheck;
                const upperBound = context.turnOutcomeCheck;
                yield* Effect.interruptible(
                  wakeCheck(
                    { stopReason: "end_turn" },
                    {
                      stopBeforeUserInputAfter: () => upperBound,
                      requireUserInputUpperBound: true,
                      onStepBound: (stepIndex) => {
                        rereadStepBound =
                          rereadStepBound === undefined
                            ? stepIndex
                            : Math.max(rereadStepBound, stepIndex);
                      },
                    },
                  ).pipe(Effect.timeout(rereadBudget)),
                ).pipe(Effect.catchCause(() => Effect.succeed("inconclusive" as const)));
                if (context.finalized) return undefined;
                if (rereadStepBound !== undefined) {
                  if (yield* canPublishLateWakeState) {
                    yield* recordBufferedWakeStepBound(
                      context.nativeThreadId,
                      rereadStepBound,
                      context.preAttachWakeGeneration,
                    );
                  }
                  applyLateWakeTurnEvidenceBoundaryToActiveTurn(
                    context,
                    context.nativeThreadId,
                    rereadStepBound,
                  );
                }
              }
              const currentTurnEvidenceBoundary = effectiveLateWakeTurnEvidenceBoundary(context);
              if (
                currentTurnEvidenceBoundary === undefined ||
                (turnEvidenceBoundaryBeforeCheck !== undefined &&
                  currentTurnEvidenceBoundary <= turnEvidenceBoundaryBeforeCheck)
              ) {
                return "completed";
              }
              const recheckBudget = yield* remainingBudget;
              if (recheckBudget === undefined) return undefined;
              return yield* checkTurnOutcomeRaw(context, checkOutcome, {
                ...checkOptions,
                timeout: recheckBudget,
              });
            },
          );
          if (context.finalized || outcome === undefined) {
            return outcome;
          }
          if (outcome === "completed") {
            return yield* verifyPositiveCompletionOwnership();
          }
          if (
            context.isContinuationTurn ||
            outcome === "inconclusive" ||
            outcome.evidenceId === undefined
          ) {
            return outcome;
          }
          const observedEvidenceId = outcome.evidenceId;
          const bufferedState = yield* Ref.get(bufferedWakeState);
          const sameWakeGeneration = bufferedState.generation === context.preAttachWakeGeneration;
          const bufferedStepBound = sameWakeGeneration ? bufferedState.stepBound : null;
          if (
            bufferedStepBound !== null &&
            bufferedStepBound.sessionId === context.nativeThreadId
          ) {
            applyLateWakeTurnEvidenceBoundaryToActiveTurn(
              context,
              context.nativeThreadId,
              bufferedStepBound.stepIndex,
            );
          }
          const buffered = sameWakeGeneration ? bufferedState.failure : null;
          if (
            buffered !== null &&
            buffered.sessionId === context.nativeThreadId &&
            buffered.tentative !== true &&
            buffered.failure.evidenceId !== undefined &&
            buffered.failure.evidenceId >= observedEvidenceId
          ) {
            applyLateWakeBoundaryToActiveTurn(context, context.nativeThreadId, buffered.failure);
          } else if (sameWakeGeneration) {
            for (const entry of Array.from(pendingPostSettleOutcomeChecks)) {
              if (
                entry.sessionId !== context.nativeThreadId ||
                entry.preserveForContinuation !== true ||
                entry.wakeGeneration !== context.preAttachWakeGeneration
              ) {
                continue;
              }
              if (context.finalized) return outcome;
              const waitBudget = yield* remainingBudget;
              if (waitBudget === undefined) break;
              const resolved = yield* Deferred.await(entry.outcome).pipe(
                Effect.timeoutOption(waitBudget),
                Effect.map(Option.getOrUndefined),
              );
              if (context.finalized) return outcome;
              if (entry.stepBound !== undefined) {
                if (yield* canPublishLateWakeState) {
                  yield* recordBufferedWakeStepBound(
                    context.nativeThreadId,
                    entry.stepBound,
                    context.preAttachWakeGeneration,
                  );
                }
                applyLateWakeTurnEvidenceBoundaryToActiveTurn(
                  context,
                  context.nativeThreadId,
                  entry.stepBound,
                );
              }
              if (
                resolved !== undefined &&
                resolved !== "completed" &&
                resolved !== "inconclusive"
              ) {
                const nonResumable = stripOutcomeResumeWith(resolved);
                if (yield* canPublishLateWakeState) {
                  yield* recordBufferedWakeFailure(context.nativeThreadId, nonResumable, {
                    expectedGeneration: context.preAttachWakeGeneration,
                  });
                }
                applyLateWakeBoundaryToActiveTurn(context, context.nativeThreadId, nonResumable);
              }
            }
          }
          if (context.finalized) return outcome;
          // If a wake's initial check ran before SQLite committed the wake's late error or planner
          // step, repeat one USER_INPUT-bounded read of the preserved wake watcher before failing.
          const needsBoundedWakeReread =
            context.hadPreAttachWake &&
            context.preAttachWakeOutcomeCheck !== undefined &&
            context.turnOutcomeCheck?.hasUserInputSinceBaseline !== undefined &&
            (context.lateWakeErrorBoundary === undefined ||
              context.lateWakeErrorBoundary < observedEvidenceId ||
              (outcome.resumeWith !== undefined &&
                (effectiveLateWakeTurnEvidenceBoundary(context) === undefined ||
                  effectiveLateWakeTurnEvidenceBoundary(context)! < observedEvidenceId)));
          if (needsBoundedWakeReread && (yield* Ref.get(activeTurn)) === context) {
            const rereadBudget = yield* remainingBudget;
            if (rereadBudget !== undefined) {
              let rereadStepBound: number | undefined = undefined;
              const wakeCheck = context.preAttachWakeOutcomeCheck!;
              const upperBound = context.turnOutcomeCheck;
              const rereadOutcome = yield* Effect.interruptible(
                wakeCheck(
                  { stopReason: "end_turn" },
                  {
                    stopBeforeUserInputAfter: () => upperBound,
                    requireUserInputUpperBound: true,
                    onStepBound: (stepIndex) => {
                      rereadStepBound =
                        rereadStepBound === undefined
                          ? stepIndex
                          : Math.max(rereadStepBound, stepIndex);
                    },
                  },
                ).pipe(Effect.timeout(rereadBudget)),
              ).pipe(Effect.catchCause(() => Effect.succeed("inconclusive" as const)));
              if (context.finalized) return outcome;
              if (rereadStepBound !== undefined) {
                const recordedStepBound = rereadStepBound;
                if (yield* canPublishLateWakeState) {
                  yield* recordBufferedWakeStepBound(
                    context.nativeThreadId,
                    recordedStepBound,
                    context.preAttachWakeGeneration,
                  );
                }
                applyLateWakeTurnEvidenceBoundaryToActiveTurn(
                  context,
                  context.nativeThreadId,
                  recordedStepBound,
                );
              }
              if (
                rereadOutcome !== undefined &&
                rereadOutcome !== "completed" &&
                rereadOutcome !== "inconclusive"
              ) {
                const nonResumable = stripOutcomeResumeWith(rereadOutcome);
                if (yield* canPublishLateWakeState) {
                  yield* recordBufferedWakeFailure(context.nativeThreadId, nonResumable, {
                    expectedGeneration: context.preAttachWakeGeneration,
                  });
                }
                applyLateWakeBoundaryToActiveTurn(context, context.nativeThreadId, nonResumable);
              }
            }
          }
          if (context.finalized) return outcome;
          const errorBoundaryCoversObserved =
            context.lateWakeErrorBoundary !== undefined &&
            context.lateWakeErrorBoundary >= observedEvidenceId;
          const currentTurnEvidenceBoundary = effectiveLateWakeTurnEvidenceBoundary(context);
          const turnEvidenceBoundaryAdvanced =
            outcome.resumeWith !== undefined &&
            currentTurnEvidenceBoundary !== undefined &&
            (turnEvidenceBoundaryBeforeCheck === undefined ||
              currentTurnEvidenceBoundary > turnEvidenceBoundaryBeforeCheck);
          if (!errorBoundaryCoversObserved && !turnEvidenceBoundaryAdvanced) {
            return outcome;
          }
          const fallbackNonRetryable = (
            failure: AcpPromptOutcomeFailure,
          ): AcpPromptOutcomeFailure => {
            const nonResumable = stripOutcomeResumeWith(failure);
            return nonResumable.failure.code === "NOT_FOUND" || failure.resumeWith !== undefined
              ? {
                  ...nonResumable,
                  failure: {
                    ...nonResumable.failure,
                    retryable: false,
                  },
                }
              : nonResumable;
          };
          const recheckBudget = yield* remainingBudget;
          if (recheckBudget === undefined) {
            return errorBoundaryCoversObserved ? undefined : fallbackNonRetryable(outcome);
          }
          const rechecked = yield* checkTurnOutcomeRaw(context, checkOutcome, {
            ...checkOptions,
            timeout: recheckBudget,
          });
          if (
            !errorBoundaryCoversObserved &&
            (rechecked === "inconclusive" || rechecked === undefined || rechecked === "completed")
          ) {
            return fallbackNonRetryable(outcome);
          }
          if (rechecked === "completed") {
            return yield* verifyPositiveCompletionOwnership();
          }
          return rechecked;
        });

        const checkTurnOutcomeFiltered = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          checkOutcome: AcpPromptOutcomeCheck,
          checkOptions: {
            readonly retired?: boolean;
            readonly reportProgress?: boolean;
            readonly onOwnUserInputIndex?: (stepIndex: number) => void;
            readonly result?: EffectAcpSchema.PromptResponse;
            readonly timeout?: Duration.Input;
          },
          remainingBudget: Effect.Effect<Duration.Duration | undefined>,
        ): Effect.fn.Return<AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined> {
          const turnEvidenceBoundaryBeforeCheck = effectiveLateWakeTurnEvidenceBoundary(context);
          const initialOutcome = yield* checkTurnOutcomeRaw(context, checkOutcome, checkOptions);
          return yield* filterLateWakeFailure(
            context,
            checkOutcome,
            initialOutcome,
            checkOptions,
            remainingBudget,
            turnEvidenceBoundaryBeforeCheck,
          );
        });

        const probeBudgetWithReserve = (
          remainingMs: number,
          reserveOutcomeCheck: boolean,
        ): Duration.Duration | undefined => {
          if (remainingMs <= 0) return undefined;
          if (!reserveOutcomeCheck) return Duration.millis(remainingMs);
          const probeMs =
            remainingMs > WATCH_BASELINE_BUDGET_RESERVE_MS
              ? remainingMs - WATCH_BASELINE_BUDGET_RESERVE_MS
              : Math.floor(remainingMs / 2);
          return probeMs > 0 ? Duration.millis(probeMs) : undefined;
        };

        const checkPendingReplyStatus = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          timeout: Duration.Input = PROMPT_OUTCOME_CHECK_TIMEOUT,
        ): Effect.fn.Return<"pending" | "idle" | "timed_out"> {
          const probe = flavor.hasPendingReply;
          if (probe === undefined) return "idle";
          return yield* Effect.interruptible(
            probe(context.nativeThreadId).pipe(
              Effect.map((pending) => (pending ? ("pending" as const) : ("idle" as const))),
              Effect.timeout(timeout),
            ),
          ).pipe(
            Effect.catchCause((cause) => {
              if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
              const failure = Cause.findErrorOption(cause);
              const timedOut = Option.isSome(failure) && Cause.isTimeoutError(failure.value);
              return Effect.logError("failed to probe pending ACP reply", {
                driver,
                threadId: context.input.threadId,
                sessionId: context.nativeThreadId,
                cause,
              }).pipe(Effect.as(timedOut ? ("timed_out" as const) : ("idle" as const)));
            }),
          );
        });

        const watchPromptOutcomeBounded = Effect.fnUntraced(function* (
          sessionId: string,
          turnStart?: AcpPromptOutcomeCheck,
          timeout: Duration.Input = PROMPT_OUTCOME_CHECK_TIMEOUT,
          watchOptions?: {
            readonly priorPromptCount?: number;
            readonly promptCountBaseline?: AcpPromptOutcomeCheck;
            readonly countFromSessionStart?: boolean;
            readonly unanchoredPriorPromptCount?: number;
            readonly unanchoredPriorPromptTexts?: ReadonlyArray<string>;
          },
        ): Effect.fn.Return<AcpPromptOutcomeCheck | undefined> {
          const watch = flavor.watchPromptOutcome;
          if (watch === undefined) return undefined;
          const hasAnchoredPrior =
            watchOptions !== undefined &&
            watchOptions.priorPromptCount !== undefined &&
            watchOptions.priorPromptCount > 0 &&
            (watchOptions.promptCountBaseline !== undefined ||
              watchOptions.countFromSessionStart === true);
          const hasUnanchoredPrior =
            watchOptions !== undefined &&
            watchOptions.unanchoredPriorPromptCount !== undefined &&
            watchOptions.unanchoredPriorPromptCount > 0;
          const hasUnanchoredTexts =
            hasUnanchoredPrior &&
            watchOptions?.unanchoredPriorPromptTexts !== undefined &&
            watchOptions.unanchoredPriorPromptTexts.length > 0;
          const forwardedWatchOptions =
            hasAnchoredPrior || hasUnanchoredPrior
              ? {
                  ...(hasAnchoredPrior
                    ? {
                        priorPromptCount: watchOptions!.priorPromptCount!,
                        ...(watchOptions!.promptCountBaseline === undefined
                          ? {}
                          : { promptCountBaseline: watchOptions!.promptCountBaseline }),
                        ...(watchOptions!.countFromSessionStart === true
                          ? { countFromSessionStart: true as const }
                          : {}),
                      }
                    : {}),
                  ...(hasUnanchoredPrior
                    ? {
                        unanchoredPriorPromptCount: watchOptions!.unanchoredPriorPromptCount!,
                        ...(hasUnanchoredTexts
                          ? {
                              unanchoredPriorPromptTexts: watchOptions!.unanchoredPriorPromptTexts!,
                            }
                          : {}),
                      }
                    : {}),
                }
              : undefined;
          return yield* Effect.interruptible(
            watch(
              sessionId,
              turnStartOutcomeCheck(undefined, turnStart),
              forwardedWatchOptions,
            ).pipe(Effect.timeout(timeout)),
          ).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logError("failed to watch ACP turn outcome", {
                    driver,
                    sessionId,
                    cause,
                  }).pipe(Effect.as(undefined)),
            ),
          );
        });

        const checkTurnOutcomeResult = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          checkOutcome: AcpPromptOutcomeCheck,
          checkOptions?: {
            readonly retired?: boolean;
            readonly reportProgress?: boolean;
            readonly ignoreErrorAtOrBefore?: number;
            readonly onStepBound?: (stepIndex: number) => void;
            readonly onOwnUserInputIndex?: (stepIndex: number) => void;
            readonly result?: EffectAcpSchema.PromptResponse;
            readonly timeout?: Duration.Input;
          },
        ): Effect.fn.Return<AcpPromptOutcomeFailure | "completed" | undefined> {
          const outcome = yield* checkTurnOutcomeRaw(context, checkOutcome, checkOptions);
          return outcome === "inconclusive" ? undefined : outcome;
        });

        const checkTurnOutcome = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          checkOutcome: AcpPromptOutcomeCheck,
          timeout?: Duration.Input,
        ): Effect.fn.Return<AcpPromptOutcomeFailure | undefined> {
          const outcome = yield* checkTurnOutcomeResult(
            context,
            checkOutcome,
            timeout === undefined ? undefined : { timeout },
          );
          return outcome === "completed" ? undefined : outcome;
        });

        const finalizeTurn = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
          failure?: OrchestrationV2ProviderFailure,
          options?: {
            readonly childTurnsContinue?: boolean;
            readonly threadDisposition?: "reusable" | "broken";
            readonly providerRetryUnconfirmed?: boolean;
            readonly budgetDeadline?: number;
          },
        ): Effect.fn.Return<void> {
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              if (context.finalized) return;
              const settledStatus = context.interrupted ? "interrupted" : status;
              const threadDisposition = options?.threadDisposition ?? "reusable";
              context.finalizedStatus = settledStatus;
              context.finalized = true;
              yield* Deferred.succeed(context.wakeReplayCompleted, undefined);
              if (threadDisposition === "broken") {
                yield* requireRuntimeRestart;
              }
              const watchdog = context.inactivityWatchdog;
              context.inactivityWatchdog = undefined;
              if (watchdog !== undefined) {
                yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
              }
              const retryFiber = context.outcomeRetryFiber;
              context.outcomeRetryFiber = undefined;
              if (retryFiber !== undefined) {
                yield* Fiber.interrupt(retryFiber).pipe(Effect.forkDetach, Effect.asVoid);
              }
              const ambiguousWakeRecheckFiber = context.ambiguousPreAttachWakeRecheckFiber;
              context.ambiguousPreAttachWakeRecheckFiber = undefined;
              if (ambiguousWakeRecheckFiber !== undefined) {
                yield* Fiber.interrupt(ambiguousWakeRecheckFiber).pipe(
                  Effect.forkDetach,
                  Effect.asVoid,
                );
              }
              const directStopQuarantine = yield* Ref.get(stoppedRunQuarantine);
              const runtimeWillRestartAtStart = yield* Ref.get(runtimeRestartRequired);
              const sessionClosingAtStart = yield* Ref.get(continuationClosed);
              const shouldCapturePostSettleCheck =
                postSettleContinuationEnabled &&
                !directStopQuarantine &&
                threadDisposition !== "broken" &&
                !runtimeWillRestartAtStart &&
                !sessionClosingAtStart;
              // Bound all finalize outcome/model reads to one shared deadline so stalled SQLite
              // reads cannot starve Stop or exceed the caller's interrupt timeout.
              const nowAtFinalizeStart = yield* Clock.currentTimeMillis;
              const finalizeDeadline =
                settledStatus === "interrupted" && shouldCapturePostSettleCheck
                  ? Math.min(
                      nowAtFinalizeStart + SOFT_INTERRUPT_OUTCOME_BUDGET_MS,
                      options?.budgetDeadline ?? Number.POSITIVE_INFINITY,
                    )
                  : (options?.budgetDeadline ??
                    nowAtFinalizeStart + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT));
              const remainingSoftInterruptBudget = Effect.gen(function* () {
                const remainingMs = finalizeDeadline - (yield* Clock.currentTimeMillis);
                return remainingMs > 0 ? Duration.millis(remainingMs) : undefined;
              });
              if (context.pendingAmbiguousPreAttachWake.length > 0) {
                if (directStopQuarantine || runtimeWillRestartAtStart || sessionClosingAtStart) {
                  context.pendingAmbiguousPreAttachWake.length = 0;
                } else {
                  const budget = yield* remainingSoftInterruptBudget;
                  const boundedTimeout =
                    budget === undefined
                      ? undefined
                      : Duration.millis(Math.min(250, Duration.toMillis(budget)));
                  if (boundedTimeout !== undefined) {
                    yield* resolvePendingAmbiguousPreAttachWake(context, boundedTimeout, {
                      allowFinalizingTurn: true,
                      remainingBudget: remainingSoftInterruptBudget,
                    });
                  } else {
                    yield* flushPendingAmbiguousPreAttachWake(context, "wake", {
                      remainingBudget: remainingSoftInterruptBudget,
                    });
                  }
                }
              }
              const wakeCountAtFinalizeStart = yield* bufferedWakeCount;
              // Capture the soft-interrupt baseline before executedModel and other async finalize
              // work so wakes arriving during finalize fall after nextPostSettleOutcomeCheck.
              const knownTurnFailure =
                context.lastCheckedOutcomeFailure !== undefined &&
                matchesActiveOutcomeCheck(
                  context,
                  context.lastCheckedOutcomeFailure.check,
                  context.lastCheckedOutcomeFailure.promptSequence,
                )
                  ? context.lastCheckedOutcomeFailure.failure
                  : context.capturedWakeFailure !== undefined &&
                      !context.capturedWakeFailureTentative
                    ? context.capturedWakeFailure
                    : undefined;
              let preCheckFailure: AcpPromptOutcomeFailure | undefined = undefined;
              let preInterruptFailure: AcpPromptOutcomeFailure | undefined = undefined;
              let preCheckAmbiguous = wakeCountAtFinalizeStart > 0;
              if (
                settledStatus === "interrupted" &&
                shouldCapturePostSettleCheck &&
                flavor.watchPromptOutcome !== undefined &&
                context.latestOutcomeCheck !== undefined &&
                wakeCountAtFinalizeStart === 0
              ) {
                const budget = yield* remainingSoftInterruptBudget;
                if (budget !== undefined) {
                  const candidate = yield* checkTurnOutcome(
                    context,
                    context.latestOutcomeCheck,
                    budget,
                  );
                  preCheckFailure = candidate;
                  if ((yield* bufferedWakeCount) === 0) {
                    preInterruptFailure = candidate;
                  } else {
                    preCheckAmbiguous = true;
                  }
                }
              }
              // Sample a fresh post-settle baseline before turn.terminal so wakes after a
              // non-completed reusable turn (e.g. soft interrupt) exclude this turn's own steps,
              // and completed turns whose initial baseline was unavailable recover wake detection.
              const needsFreshCompletedPostSettleCheck =
                shouldCapturePostSettleCheck &&
                settledStatus === "completed" &&
                flavor.watchPromptOutcome !== undefined &&
                (context.latestOutcomeCheck === undefined ||
                  context.latestOutcomeCheck.baselineUnavailable === true);
              const watchBudget =
                shouldCapturePostSettleCheck &&
                flavor.watchPromptOutcome !== undefined &&
                (settledStatus !== "completed" || needsFreshCompletedPostSettleCheck)
                  ? yield* remainingSoftInterruptBudget
                  : undefined;
              const freshPostSettleOutcomeCheck: {
                readonly sessionId: string;
                readonly check: AcpPromptOutcomeCheck;
              } | null = !shouldCapturePostSettleCheck
                ? null
                : settledStatus === "completed" && !needsFreshCompletedPostSettleCheck
                  ? context.latestOutcomeCheck === undefined
                    ? null
                    : { sessionId: context.nativeThreadId, check: context.latestOutcomeCheck }
                  : flavor.watchPromptOutcome === undefined || watchBudget === undefined
                    ? null
                    : yield* Effect.interruptible(
                        flavor
                          .watchPromptOutcome(
                            context.nativeThreadId,
                            needsFreshCompletedPostSettleCheck
                              ? undefined
                              : turnStartOutcomeCheck(undefined, context.turnOutcomeCheck),
                          )
                          .pipe(Effect.timeout(watchBudget)),
                      ).pipe(
                        Effect.map((check) =>
                          check.baselineUnavailable === true
                            ? null
                            : {
                                sessionId: context.nativeThreadId,
                                check: markFreshPostSettleOutcomeCheck(check),
                              },
                        ),
                        Effect.catchCause((cause) =>
                          Effect.logError("failed to watch post-settle ACP turn outcome", {
                            driver,
                            threadId: context.input.threadId,
                            sessionId: context.nativeThreadId,
                            cause,
                          }).pipe(Effect.as(null)),
                        ),
                      );
              const priorErrorBoundary =
                knownTurnFailure?.evidenceId !== undefined &&
                preInterruptFailure?.evidenceId !== undefined
                  ? Math.max(knownTurnFailure.evidenceId, preInterruptFailure.evidenceId)
                  : (knownTurnFailure?.evidenceId ?? preInterruptFailure?.evidenceId);
              // When fresh baseline capture times out or fails on a soft interrupt, keep the
              // previous watcher bounded by any known pre-interrupt error so subsequent wakes
              // that record a failure before continuation attach are not missed.
              const fallbackSoftInterruptCheck: AcpPromptOutcomeCheck | undefined =
                settledStatus === "interrupted" &&
                shouldCapturePostSettleCheck &&
                freshPostSettleOutcomeCheck === null &&
                context.latestOutcomeCheck !== undefined
                  ? priorErrorBoundary === undefined
                    ? context.latestOutcomeCheck
                    : boundOutcomeCheck(context.latestOutcomeCheck, priorErrorBoundary)
                  : undefined;
              const nextPostSettleOutcomeCheck: {
                readonly sessionId: string;
                readonly check: AcpPromptOutcomeCheck;
              } | null =
                freshPostSettleOutcomeCheck ??
                (fallbackSoftInterruptCheck === undefined
                  ? null
                  : { sessionId: context.nativeThreadId, check: fallbackSoftInterruptCheck });
              let wakeCountCheckedAfterBaseline = wakeCountAtFinalizeStart;
              if (
                settledStatus === "interrupted" &&
                shouldCapturePostSettleCheck &&
                context.latestOutcomeCheck !== undefined &&
                (freshPostSettleOutcomeCheck !== null || preCheckFailure !== undefined)
              ) {
                const currentWakeCount = yield* bufferedWakeCount;
                wakeCountCheckedAfterBaseline = currentWakeCount;
                const existingBufferedFailure = (yield* Ref.get(bufferedWakeState)).failure;
                if (
                  existingBufferedFailure === null ||
                  existingBufferedFailure.sessionId !== context.nativeThreadId
                ) {
                  const postBudget =
                    freshPostSettleOutcomeCheck === null
                      ? undefined
                      : yield* remainingSoftInterruptBudget;
                  const postBaselineOutcome =
                    postBudget === undefined
                      ? ("inconclusive" as const)
                      : yield* checkTurnOutcomeRaw(context, context.latestOutcomeCheck, {
                          reportProgress: true,
                          timeout: postBudget,
                          ...(priorErrorBoundary === undefined
                            ? {}
                            : { ignoreErrorAtOrBefore: priorErrorBoundary }),
                        });
                  const wakeFailure =
                    postBaselineOutcome === "completed"
                      ? undefined
                      : postBaselineOutcome === "inconclusive" || postBaselineOutcome === undefined
                        ? preCheckFailure
                        : postBaselineOutcome;
                  const matchesKnownTurnFailure =
                    wakeFailure !== undefined &&
                    knownTurnFailure !== undefined &&
                    sameAcpPromptOutcomeFailure(wakeFailure, knownTurnFailure);
                  if (
                    wakeFailure !== undefined &&
                    !matchesKnownTurnFailure &&
                    !(yield* Ref.get(runtimeRestartRequired)) &&
                    !(yield* Ref.get(stoppedRunQuarantine)) &&
                    !(yield* Ref.get(continuationClosed))
                  ) {
                    const matchesPreInterrupt =
                      preInterruptFailure !== undefined &&
                      sameAcpPromptOutcomeFailure(wakeFailure, preInterruptFailure);
                    const tentative =
                      freshPostSettleOutcomeCheck === null ||
                      preCheckAmbiguous ||
                      currentWakeCount === 0 ||
                      matchesPreInterrupt;
                    yield* recordBufferedWakeFailure(
                      context.nativeThreadId,
                      wakeFailure,
                      tentative ? { tentative: true } : undefined,
                    );
                  }
                }
              }
              if (flavor.subagentsIdleOnTurnCompletion === true) {
                for (const subagent of context.subagents.values()) {
                  if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
                  yield* emitSubagent(
                    context,
                    {
                      nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                      prompt: subagent.task.prompt,
                      title: subagent.task.title,
                      model: subagent.task.model,
                      status: settledStatus === "completed" ? "idle" : settledStatus,
                      childSessionId: subagent.childSessionId,
                      result: null,
                    },
                    { remainingBudget: remainingSoftInterruptBudget },
                  );
                }
              }
              if (
                context.adoptedPendingWakeToolIds.size > 0 &&
                !directStopQuarantine &&
                !(yield* Ref.get(stoppedRunQuarantine)) &&
                !(yield* Ref.get(runtimeRestartRequired)) &&
                !(yield* Ref.get(continuationClosed))
              ) {
                const sessionPending =
                  pendingWakeTools.get(context.nativeThreadId) ??
                  new Map<string, AcpToolCallState>();
                const sessionSeeds = pendingContinuationToolSeeds.get(context.nativeThreadId);
                const detachedUnawaited = yield* Ref.get(detachedUnawaitedTools);
                const detachedCommands = yield* Ref.get(detachedBackgroundCommands);
                for (const toolCallId of context.adoptedPendingWakeToolIds) {
                  if (
                    sessionSeeds?.has(toolCallId) === true ||
                    context.unawaitedToolCallIds.has(toolCallId) ||
                    detachedUnawaited.has(toolCallId)
                  ) {
                    continue;
                  }
                  const adopted = context.tools.get(toolCallId);
                  if (
                    adopted !== undefined &&
                    adopted.status !== "completed" &&
                    adopted.status !== "failed" &&
                    adopted.backgroundCommandTaskId === undefined &&
                    ![...detachedCommands.values()].some(
                      (turn) => turn.tools.get(toolCallId)?.backgroundCommandTaskId !== undefined,
                    )
                  ) {
                    sessionPending.set(toolCallId, { ...adopted });
                  }
                }
                if (sessionPending.size > 0) {
                  pendingWakeTools.set(context.nativeThreadId, sessionPending);
                }
                context.adoptedPendingWakeToolIds.clear();
              }
              if (settledStatus === "completed") {
                yield* terminalizeOpenForegroundTools(context);
              } else if (settledStatus === "interrupted" || settledStatus === "cancelled") {
                // Nothing owns a cancelled turn's open tools afterwards, not even the agent's exit.
                yield* terminalizeOpenRunOwnedItems(context, {
                  terminalizeSubagents: directStopQuarantine,
                  remainingBudget: remainingSoftInterruptBudget,
                });
              } else if (threadDisposition === "broken") {
                yield* terminalizeOpenSubagents(context, "failed", {
                  remainingBudget: remainingSoftInterruptBudget,
                });
              }
              if (directStopQuarantine) {
                yield* Effect.forEach(
                  context.subagents.values(),
                  (subagent) =>
                    stopSubagentTranscriptFollowerWithBudget(
                      subagent,
                      remainingSoftInterruptBudget,
                    ),
                  {
                    discard: true,
                  },
                );
              }
              yield* mcpSessions.clearToolResults(context.input.threadId);
              yield* settlePendingPromptSteers(context, settledStatus);
              yield* closeTextStreams(context);
              if (settledStatus === "completed") yield* markClosingAssistantSegments(context);
              // Ingestion may stop at turn.terminal, before a delayed flush would run.
              yield* textEmissionPermit.withPermit(
                Effect.forEach(context.subagents.values(), flushPendingSubagentAssistant, {
                  discard: true,
                }),
              );
              if (settledStatus !== "failed") {
                yield* emitProviderRetry(
                  context,
                  settledStatus === "completed" && options?.providerRetryUnconfirmed === true
                    ? "cancelled"
                    : settledStatus,
                );
              }
              if (
                compactsContext &&
                isCompactCommand(context.input.message) &&
                settledStatus === "completed"
              ) {
                yield* markSessionCompacted(context.nativeThreadId);
              }
              const now = yield* DateTime.now;
              if (
                compactsContext &&
                isCompactionMessage(context.input.message) &&
                settledStatus === "completed" &&
                !context.tools.keys().some((id) => id.startsWith("acp-compaction:"))
              ) {
                context.contextUsage = null;
                yield* Ref.update(contextUsageBySessionId, (current) =>
                  new Map(current).set(context.nativeThreadId, null),
                );
                const nativeItemId = `${context.nativeTurnId}:compaction`;
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: { driver, nativeId: nativeItemId, strength: "weak" },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "compaction",
                    driver,
                    status: "completed",
                    title: "Context compacted",
                    startedAt: context.startedAt,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
              yield* reportAgentModeChanges(context.input.threadId);
              const executedModelBudget =
                flavor.executedModel === undefined
                  ? undefined
                  : yield* remainingSoftInterruptBudget;
              const executedModel =
                flavor.executedModel === undefined || executedModelBudget === undefined
                  ? undefined
                  : yield* Effect.interruptible(
                      flavor
                        .executedModel(context.nativeThreadId)
                        .pipe(Effect.timeout(executedModelBudget)),
                    ).pipe(Effect.catchCause(() => Effect.undefined));
              const settledTurn = providerTurnPayload(context, settledStatus, now);
              const turn: OrchestrationV2ProviderTurn =
                executedModel === undefined
                  ? settledTurn
                  : {
                      ...settledTurn,
                      model: executedModel,
                      ...(settledTurn.turnTokenUsage === undefined
                        ? {}
                        : {
                            turnTokenUsage: {
                              ...settledTurn.turnTokenUsage,
                              models: [executedModel],
                            },
                          }),
                    };
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver,
                threadId: context.input.threadId,
                providerTurn: turn,
              });
              // A native /goal ends with the prompt that set it.
              const goalEnded =
                context.input.providerThread.goal != null ||
                (yield* Ref.get(providerThreadByNativeSessionId)).get(context.nativeThreadId)
                  ?.goal != null;
              // Refresh session-level usage/metadata written while async finalize reads ran.
              const latestContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
                context.nativeThreadId,
              );
              if (latestContextUsage !== undefined) {
                context.contextUsage = latestContextUsage;
              }
              const latestNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
                context.nativeThreadId,
              );
              if (latestNativeMetadata !== undefined) {
                context.nativeMetadata = latestNativeMetadata;
              }
              const updatedProviderThread: OrchestrationV2ProviderThread = {
                ...context.input.providerThread,
                providerSessionId: input.providerSessionId,
                status: threadDisposition === "broken" ? "error" : "active",
                lastRunOrdinal: context.input.runOrdinal,
                firstRunOrdinal:
                  context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
                contextUsage: context.contextUsage,
                nativeMetadata: context.nativeMetadata,
                ...(goalEnded ? { goal: null } : {}),
                updatedAt: now,
              };
              yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                new Map(current).set(context.nativeThreadId, updatedProviderThread),
              );
              yield* emitProviderEvent({
                type: "provider_thread.updated",
                driver,
                providerThread: updatedProviderThread,
              });
              const rootSessionId = yield* Ref.get(activeSessionId);
              const childTurnsContinue =
                settledStatus === "failed" &&
                (options?.childTurnsContinue === true ||
                  (followsAgentWorkState &&
                    rootSessionId !== null &&
                    hasWorkingDescendant(rootSessionId)));
              yield* emitProviderEvent(
                settledStatus === "failed"
                  ? {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      runOrdinal: context.input.runOrdinal,
                      failureItemOrdinal: yield* resolveItemOrdinal(
                        context,
                        `terminal-failure:${context.providerTurnId}`,
                      ),
                      status: settledStatus,
                      ...(childTurnsContinue ? { childTurnsContinue: true } : {}),
                      failure: failure ?? makeProviderFailure({ class: "provider_error" }),
                      ...(context.providerRetry === undefined
                        ? {}
                        : {
                            retry: context.providerRetry.retry,
                            retryStartedAt: context.providerRetry.startedAt,
                          }),
                      threadDisposition,
                    }
                  : {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: context.input.providerThread.id,
                      providerTurnId: context.providerTurnId,
                      runOrdinal: context.input.runOrdinal,
                      status: settledStatus,
                      failure: null,
                      threadDisposition,
                    },
              );
              const subagentsRequiringCarryover = [...context.subagents.values()].filter(
                acpSubagentHasPendingBackgroundWork,
              );
              if (
                subagentsRequiringCarryover.length > 0 &&
                !directStopQuarantine &&
                threadDisposition !== "broken"
              ) {
                const sessionId = yield* Ref.get(activeSessionId);
                if (sessionId !== null) {
                  yield* Ref.set(carryoverSubagents, {
                    sessionId,
                    projectsLateUpdates: settledStatus === "completed" || childTurnsContinue,
                    subagents: subagentsRequiringCarryover,
                  });
                }
              }
              const runtimeWillRestart = yield* Ref.get(runtimeRestartRequired);
              const sessionClosing = yield* Ref.get(continuationClosed);
              const stoppedQuarantine = yield* Ref.get(stoppedRunQuarantine);
              yield* Ref.set(
                postSettleOutcomeCheck,
                stoppedQuarantine || runtimeWillRestart || sessionClosing
                  ? null
                  : nextPostSettleOutcomeCheck,
              );
              const preservePromptCountAnchor =
                shouldCapturePostSettleCheck &&
                !stoppedQuarantine &&
                !runtimeWillRestart &&
                !sessionClosing &&
                (settledStatus === "completed" ||
                  (settledStatus === "interrupted" &&
                    context.isContinuationTurn &&
                    !context.hasReplacementPrompt)) &&
                (context.promptCountBaseline !== undefined ||
                  context.countFromSessionStart ||
                  context.unanchoredPromptTexts.length > 0);
              yield* Ref.set(
                postSettlePromptCountAnchor,
                preservePromptCountAnchor
                  ? {
                      sessionId: context.nativeThreadId,
                      baseline: context.promptCountBaseline,
                      countFromSessionStart: context.countFromSessionStart,
                      sentPromptCount: context.sentPromptCount,
                      unanchoredPromptTexts: [...context.unanchoredPromptTexts],
                    }
                  : null,
              );
              yield* Ref.set(activeTurn, null);
              yield* reportRuntimeGone;
              if (
                settledStatus === "interrupted" &&
                !directStopQuarantine &&
                !stoppedQuarantine &&
                !runtimeWillRestart &&
                !sessionClosing &&
                nextPostSettleOutcomeCheck !== null
              ) {
                const currentWakeCount = yield* bufferedWakeCount;
                if (currentWakeCount > wakeCountCheckedAfterBaseline) {
                  const existingBufferedFailure = (yield* Ref.get(bufferedWakeState)).failure;
                  if (
                    existingBufferedFailure === null ||
                    existingBufferedFailure.sessionId !== context.nativeThreadId
                  ) {
                    const postActiveBudget = yield* remainingSoftInterruptBudget;
                    const wakeFailure =
                      postActiveBudget === undefined
                        ? undefined
                        : yield* checkTurnOutcome(
                            context,
                            nextPostSettleOutcomeCheck.check,
                            postActiveBudget,
                          );
                    if (
                      wakeFailure !== undefined &&
                      !(yield* Ref.get(runtimeRestartRequired)) &&
                      !(yield* Ref.get(stoppedRunQuarantine)) &&
                      !(yield* Ref.get(continuationClosed))
                    ) {
                      yield* recordBufferedWakeFailure(context.nativeThreadId, wakeFailure);
                    }
                  }
                }
              }
              const finalRuntimeWillRestart =
                runtimeWillRestart || (yield* Ref.get(runtimeRestartRequired));
              const finalStoppedQuarantine =
                directStopQuarantine || stoppedQuarantine || (yield* Ref.get(stoppedRunQuarantine));
              if (finalRuntimeWillRestart) {
                const brokenCarryover = yield* continuationPermit.withPermit(
                  Effect.gen(function* () {
                    yield* Ref.update(continuationGeneration, (value) => value + 1);
                    yield* Ref.set(wakeBuffer, []);
                    yield* Ref.set(inferredWakeClosed, null);
                    yield* resetBufferedWakeState;
                    for (const entry of pendingPostSettleOutcomeChecks) {
                      entry.preserveForContinuation = false;
                    }
                    pendingPostSettleOutcomeChecks.clear();
                    yield* Ref.set(wakeReports, noWakeReports);
                    yield* Ref.set(continuationRequested, false);
                    if (threadDisposition !== "broken") return null;
                    yield* Ref.set(runningBackgroundTaskIds, new Set());
                    yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
                    const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
                    if (carryover !== null) {
                      yield* Effect.forEach(
                        carryover.subagents,
                        (subagent) =>
                          stopSubagentTranscriptFollowerWithBudget(
                            subagent,
                            remainingSoftInterruptBudget,
                          ),
                        {
                          discard: true,
                        },
                      );
                    }
                    yield* stopIdleOutlivingSubagents(remainingSoftInterruptBudget);
                    return carryover;
                  }),
                );
                yield* terminalizeCarryoverSubagents(brokenCarryover, "failed", {
                  remainingBudget: remainingSoftInterruptBudget,
                });
              }
              if (
                (settledStatus === "completed" || childTurnsContinue) &&
                !finalStoppedQuarantine
              ) {
                yield* detachBackgroundCommands(context, {
                  includeUnawaitedTools: settledStatus === "completed",
                });
              }
              steerInjections.clear();
              if (
                (postSettleContinuationEnabled || followsAgentWorkState) &&
                (settledStatus === "completed" || settledStatus === "interrupted") &&
                !finalStoppedQuarantine &&
                !finalRuntimeWillRestart &&
                (followsAgentWorkState || (yield* Ref.get(runningBackgroundTaskIds)).size === 0)
              ) {
                const sessionId = yield* Ref.get(activeSessionId);
                if (sessionId !== null) {
                  if (yield* hasBufferedContinuationOffer(sessionId)) {
                    yield* offerContinuationRun(sessionId);
                  }
                }
              }
              if (settledStatus !== "completed") {
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              }
              yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
            }),
          );
        });

        const failHeldTurnOnRuntimeExit = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const exitDeadline =
            (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
          const remainingExitBudget = Effect.map(Clock.currentTimeMillis, (now) => {
            const remaining = exitDeadline - now;
            return remaining > 0 ? Duration.millis(remaining) : undefined;
          });
          yield* resolvePendingAmbiguousPreAttachWake(context, Duration.millis(250), {
            remainingBudget: remainingExitBudget,
          });
          for (const tool of context.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              yield* emitTool(context, tool, "failed", undefined, {
                remainingBudget: remainingExitBudget,
              });
            }
          }
          yield* terminalizeOpenSubagents(context, "failed", {
            remainingBudget: remainingExitBudget,
          });
          yield* finalizeTurn(
            context,
            "failed",
            makeProviderFailure({ class: "transport_error" }),
            { budgetDeadline: exitDeadline },
          );
        });

        const settleHiddenOutcomeFailure = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          hiddenFailure: AcpPromptOutcomeFailure,
          generation: number,
          budgetDeadline?: number,
        ): Effect.fn.Return<"resumed" | "failed"> {
          if (context.finalized) return "failed";
          if (context.interrupted) {
            yield* requireRuntimeRestart;
            yield* finalizeTurn(context, "interrupted", undefined, {
              threadDisposition: hiddenFailure.threadDisposition,
              ...(budgetDeadline === undefined ? {} : { budgetDeadline }),
            });
            return "failed";
          }
          const resumeWith = hiddenFailure.resumeWith;
          if (
            resumeWith !== undefined &&
            steersWithPrompt &&
            !context.outcomeResumed &&
            !(yield* Ref.get(runtimeRestartRequired))
          ) {
            const expectedPromptSequence = context.promptSequence;
            context.outcomeRetryPendingSequence = expectedPromptSequence;
            context.backgroundFinalizeGeneration += 1;
            // Separate failed error text immediately so a winning user steer or deferred steer cannot reuse it.
            yield* closeTextStreams(context);
            context.closingAssistantSegments.length = 0;
            context.completedPreSteerReply = null;
            let retryFiber: Fiber.Fiber<void> | undefined;
            const clearPendingRetry = Effect.sync(() => {
              if (context.outcomeRetryPendingSequence === expectedPromptSequence) {
                context.outcomeRetryPendingSequence = null;
              }
              if (retryFiber !== undefined && context.outcomeRetryFiber === retryFiber) {
                context.outcomeRetryFiber = undefined;
              }
            });
            const awaitCompetingUserSteers = Effect.gen(function* () {
              while (
                !context.finalized &&
                !context.interrupted &&
                context.promptSequence === expectedPromptSequence &&
                context.pendingUserSteers > 0
              ) {
                const drained = context.pendingUserSteersDrained;
                if (drained === null) break;
                yield* Deferred.await(drained);
              }
            });
            retryFiber = yield* (options.testHooks?.beforeOutcomeRetry?.() ?? Effect.void).pipe(
              Effect.andThen(
                Effect.gen(function* () {
                  while (
                    !context.finalized &&
                    !context.interrupted &&
                    context.promptSequence === expectedPromptSequence
                  ) {
                    yield* awaitCompetingUserSteers;
                    if (
                      context.finalized ||
                      context.interrupted ||
                      context.promptSequence !== expectedPromptSequence
                    ) {
                      return;
                    }
                    yield* steerWithPrompt(
                      {
                        threadId: context.input.threadId,
                        runId: context.input.runId,
                        providerThread: context.input.providerThread,
                        providerTurnId: context.providerTurnId,
                        message: { ...context.input.message, text: resumeWith, attachments: [] },
                      },
                      false,
                      {
                        expectedPromptSequence,
                        priorFailed: true,
                        ...(hiddenFailure.evidenceId === undefined
                          ? {}
                          : { priorFailureEvidenceId: hiddenFailure.evidenceId }),
                        onAdmitted: Effect.gen(function* () {
                          if (context.outcomeRetryPendingSequence === expectedPromptSequence) {
                            context.outcomeRetryPendingSequence = null;
                          }
                          context.outcomeResumed = true;
                          yield* closeTextStreams(context);
                          context.closingAssistantSegments.length = 0;
                          context.completedPreSteerReply = null;
                          yield* reportProviderRetry({
                            sessionId: context.nativeThreadId,
                            failure: hiddenFailure.failure,
                            confirmOnOutcome: true,
                          });
                        }),
                      },
                    );
                    if (
                      !context.finalized &&
                      !context.interrupted &&
                      context.promptSequence === expectedPromptSequence &&
                      context.pendingUserSteers > 0
                    ) {
                      // A competing user steer started while this retry prepared; keep retry
                      // ownership until the user steer either commits or releases without commit.
                      continue;
                    }
                    return;
                  }
                }),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : runRuntimeCallbackAtGeneration(
                      generation,
                      Effect.gen(function* () {
                        yield* clearPendingRetry;
                        if (
                          context.finalized ||
                          context.promptSequence !== expectedPromptSequence
                        ) {
                          return;
                        }
                        if (context.interrupted) {
                          yield* requireRuntimeRestart;
                          yield* finalizeTurn(context, "interrupted", undefined, {
                            threadDisposition: hiddenFailure.threadDisposition,
                          });
                          return;
                        }
                        yield* requireRuntimeRestart;
                        if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) {
                          yield* cancelPendingRuntimeRequests({ stopMcpCalls: false });
                        }
                        yield* terminalizeOpenForegroundTools(context, "failed");
                        yield* finalizeTurn(context, "failed", hiddenFailure.failure, {
                          childTurnsContinue:
                            hiddenFailure.threadDisposition === "broken"
                              ? false
                              : hasSurvivingBackgroundWork(context),
                          threadDisposition: hiddenFailure.threadDisposition,
                        });
                      }),
                    ),
              ),
              Effect.ensuring(clearPendingRetry),
              Effect.forkIn(sessionScope),
            );
            context.outcomeRetryFiber = retryFiber;
            return "resumed";
          }
          yield* requireRuntimeRestart;
          if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) {
            yield* cancelPendingRuntimeRequests({ stopMcpCalls: false });
          }
          if (defersFinalizeForBackgroundWork && !context.interrupted && !context.promptSettled) {
            context.promptSettled = true;
            context.promptSettledStatus = "failed";
            for (const [taskId, completion] of context.backgroundCommands) {
              if (completion === null) continue;
              yield* finishRegisteredBackgroundTool({ taskId, ...completion });
            }
          }
          yield* terminalizeOpenForegroundTools(context, "failed");
          yield* finalizeTurn(context, "failed", hiddenFailure.failure, {
            childTurnsContinue:
              hiddenFailure.threadDisposition === "broken"
                ? false
                : hasSurvivingBackgroundWork(context),
            threadDisposition: hiddenFailure.threadDisposition,
            ...(budgetDeadline === undefined ? {} : { budgetDeadline }),
          });
          return "failed";
        });

        finalizeSettledTurn = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
          stillCurrent: () => boolean = () =>
            !context.finalized && !context.interrupted && context.promptSettled,
          finalizeOptions?: {
            readonly holdsRuntimeCallbackPermit?: boolean;
            readonly checkPendingReplyBeforeComplete?: boolean;
            readonly budgetDeadline?: number;
          },
        ): Effect.fn.Return<"finalized" | "resumed" | "failed" | "stale"> {
          if (context.outcomeRetryPendingSequence === context.promptSequence || !stillCurrent()) {
            return "stale";
          }
          const generation = yield* Ref.get(runtimeCallbackGeneration);
          const claim = ++context.backgroundFinalizeGeneration;
          const checkPromptSequence = context.promptSequence;
          const checkOutcome = context.latestOutcomeCheck;
          const shouldTrackFinalizeOutcome =
            status === "completed" && !context.interrupted && checkOutcome !== undefined;
          const entriesToDrain =
            status === "completed" && !context.interrupted
              ? Array.from(context.pendingUsageOutcomeChecks).filter(
                  (entry) =>
                    matchesActiveOutcomeCheck(
                      context,
                      entry.check,
                      entry.promptSequence ?? entry.attachedPromptSequence,
                      checkOutcome,
                      checkPromptSequence,
                    ) ||
                    (entry.preserveForContinuation === true &&
                      (entry.attachedPromptSequence == null ||
                        entry.attachedPromptSequence === checkPromptSequence)),
                )
              : [];
          const finalizeEntry = shouldTrackFinalizeOutcome
            ? {
                check: checkOutcome,
                source: "finalize" as const,
                promptSequence: checkPromptSequence,
                outcome: yield* Deferred.make<
                  AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
                  never
                >(),
              }
            : undefined;
          if (finalizeEntry !== undefined) {
            context.pendingUsageOutcomeChecks.add(finalizeEntry);
          }
          const finalizeDeadline =
            finalizeOptions?.budgetDeadline ??
            (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
          const remainingFinalizeBudget = Effect.map(Clock.currentTimeMillis, (now) => {
            const remaining = finalizeDeadline - now;
            return remaining > 0 ? Duration.millis(remaining) : undefined;
          });
          const trackOwnUserInput = context.hasReplacementPrompt;
          const ownershipCheck = trackOwnUserInput
            ? checkOutcome
            : checkOutcome?.errorOwnedAfterOwnUserInput === true
              ? checkOutcome
              : undefined;
          const capturedOwnershipCheck = context.capturedWakeFailureOwnershipCheck;
          const capturedSharesOwnershipCheck =
            capturedOwnershipCheck !== undefined &&
            ownershipCheck !== undefined &&
            sameOutcomeCheckIdentity(capturedOwnershipCheck, ownershipCheck);
          const recordLiveOwnUserInput =
            ownershipCheck !== undefined &&
            checkOutcome !== undefined &&
            sameOutcomeCheckIdentity(checkOutcome, ownershipCheck);
          let inFlightUsageFailure: AcpPromptOutcomeFailure | undefined = undefined;
          let inFlightUsageFailureOwnershipCheck: AcpPromptOutcomeCheck | undefined = undefined;
          let inFlightUsageFailureObservedOwnInput: number | undefined = undefined;
          let inFlightUsageConfirmedProgress = false;
          let observedOwnUserInputIndex: number | undefined = undefined;
          let observedCapturedOwnUserInputIndex: number | undefined = undefined;
          let capturedReplacementFailure: AcpPromptOutcomeFailure | undefined = undefined;
          let capturedRechecked = false;
          const supersededByOwnUserInput = (
            failure: AcpPromptOutcomeFailure | undefined,
            sourceOwnedAfterUserInput = false,
          ): boolean =>
            (trackOwnUserInput || sourceOwnedAfterUserInput) &&
            observedOwnUserInputIndex !== undefined &&
            failure?.evidenceId !== undefined &&
            failure.evidenceId <= observedOwnUserInputIndex;
          const capturedSupersededByOwnUserInput = (
            failure: AcpPromptOutcomeFailure | undefined,
            failureOwnershipCheck: AcpPromptOutcomeCheck | undefined = capturedOwnershipCheck,
          ): boolean => {
            if (failure?.evidenceId === undefined) return false;
            if (
              trackOwnUserInput &&
              observedOwnUserInputIndex !== undefined &&
              failure.evidenceId <= observedOwnUserInputIndex
            ) {
              return true;
            }
            const sharesMain =
              failureOwnershipCheck !== undefined &&
              ownershipCheck !== undefined &&
              sameOutcomeCheckIdentity(failureOwnershipCheck, ownershipCheck);
            const capturedIdx = sharesMain
              ? observedOwnUserInputIndex
              : sameOutcomeCheckIdentity(failureOwnershipCheck, capturedOwnershipCheck)
                ? observedCapturedOwnUserInputIndex
                : undefined;
            return (
              failureOwnershipCheck !== undefined &&
              capturedIdx !== undefined &&
              failure.evidenceId <= capturedIdx
            );
          };
          let liveOutcome: AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined =
            undefined;
          let confirmedProgress = false;
          let concreteHiddenFailure: AcpPromptOutcomeFailure | undefined = undefined;
          let concreteHiddenFailureOwnershipCheck: AcpPromptOutcomeCheck | undefined = undefined;
          let concreteHiddenFailureObservedOwnInput: number | undefined = undefined;
          let hiddenFailure: AcpPromptOutcomeFailure | undefined = undefined;
          const readPhase = yield* Effect.gen(function* () {
            const ensureOwnUserInputObserved = Effect.fnUntraced(function* () {
              if (
                observedOwnUserInputIndex !== undefined ||
                ownershipCheck?.ownUserInputIndex === undefined
              ) {
                return;
              }
              const ownInputBudget = yield* remainingFinalizeBudget;
              if (ownInputBudget !== undefined) {
                observedOwnUserInputIndex = yield* Effect.interruptible(
                  ownershipCheck.ownUserInputIndex().pipe(Effect.timeout(ownInputBudget)),
                ).pipe(Effect.catchCause(() => Effect.undefined));
              }
            });
            const ensureCapturedOwnUserInputObserved = Effect.fnUntraced(function* () {
              if (
                capturedSharesOwnershipCheck ||
                capturedOwnershipCheck?.ownUserInputIndex === undefined ||
                context.capturedWakeFailure?.evidenceId === undefined
              ) {
                return;
              }
              if (observedCapturedOwnUserInputIndex === undefined) {
                const ownInputBudget = yield* remainingFinalizeBudget;
                if (ownInputBudget !== undefined) {
                  observedCapturedOwnUserInputIndex = yield* Effect.interruptible(
                    capturedOwnershipCheck.ownUserInputIndex().pipe(Effect.timeout(ownInputBudget)),
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                }
              }
              if (
                !capturedRechecked &&
                observedCapturedOwnUserInputIndex !== undefined &&
                context.capturedWakeFailure.evidenceId <= observedCapturedOwnUserInputIndex
              ) {
                capturedRechecked = true;
                const recheckBudget = yield* remainingFinalizeBudget;
                if (recheckBudget !== undefined) {
                  const rechecked = yield* checkTurnOutcomeFiltered(
                    context,
                    capturedOwnershipCheck,
                    {
                      reportProgress: true,
                      timeout: recheckBudget,
                      onOwnUserInputIndex: (stepIndex: number) => {
                        observedCapturedOwnUserInputIndex = stepIndex;
                      },
                    },
                    remainingFinalizeBudget,
                  );
                  if (
                    rechecked !== undefined &&
                    rechecked !== "completed" &&
                    rechecked !== "inconclusive" &&
                    (rechecked.evidenceId === undefined ||
                      rechecked.evidenceId > observedCapturedOwnUserInputIndex)
                  ) {
                    capturedReplacementFailure = stripOutcomeResumeWith(rechecked);
                  }
                }
              }
            });
            const recheckLiveOutcome = Effect.fnUntraced(function* () {
              if (checkOutcome === undefined) return;
              const recheckBudget = yield* remainingFinalizeBudget;
              liveOutcome =
                recheckBudget === undefined
                  ? ("inconclusive" as const)
                  : yield* checkTurnOutcomeFiltered(
                      context,
                      checkOutcome,
                      {
                        reportProgress: true,
                        timeout: recheckBudget,
                        ...(recordLiveOwnUserInput
                          ? {
                              onOwnUserInputIndex: (stepIndex: number) => {
                                observedOwnUserInputIndex = stepIndex;
                              },
                            }
                          : {}),
                      },
                      remainingFinalizeBudget,
                    );
            });
            const recheckIfLiveSuperseded = Effect.fnUntraced(function* () {
              if (
                checkOutcome === undefined ||
                liveOutcome === undefined ||
                liveOutcome === "completed" ||
                liveOutcome === "inconclusive" ||
                !supersededByOwnUserInput(
                  liveOutcome,
                  checkOutcome.errorOwnedAfterOwnUserInput === true,
                )
              ) {
                return false;
              }
              yield* recheckLiveOutcome();
              return true;
            });
            const initialBudget = shouldTrackFinalizeOutcome
              ? yield* remainingFinalizeBudget
              : undefined;
            liveOutcome =
              shouldTrackFinalizeOutcome && initialBudget !== undefined
                ? yield* checkTurnOutcomeFiltered(
                    context,
                    checkOutcome,
                    {
                      reportProgress: true,
                      timeout: initialBudget,
                      ...(recordLiveOwnUserInput
                        ? {
                            onOwnUserInputIndex: (stepIndex: number) => {
                              observedOwnUserInputIndex = stepIndex;
                            },
                          }
                        : {}),
                    },
                    remainingFinalizeBudget,
                  )
                : shouldTrackFinalizeOutcome
                  ? "inconclusive"
                  : undefined;
            yield* ensureOwnUserInputObserved();
            yield* ensureCapturedOwnUserInputObserved();
            yield* recheckIfLiveSuperseded();
            for (const entry of entriesToDrain) {
              const entryBudget = yield* remainingFinalizeBudget;
              if (entryBudget === undefined) break;
              const awaited = yield* Deferred.await(entry.outcome).pipe(
                Effect.timeoutOption(entryBudget),
                Effect.map(Option.getOrUndefined),
              );
              if (awaited === "completed") {
                if (
                  matchesActiveOutcomeCheck(
                    context,
                    entry.check,
                    entry.promptSequence ?? entry.attachedPromptSequence,
                    checkOutcome,
                    checkPromptSequence,
                  ) &&
                  entry.preserveForContinuation !== true
                ) {
                  inFlightUsageConfirmedProgress = true;
                }
              } else if (awaited !== undefined && awaited !== "inconclusive") {
                const candidateFailure =
                  entry.preserveForContinuation === true
                    ? stripOutcomeResumeWith(awaited)
                    : awaited;
                const entrySharesOwnership =
                  entry.check.errorOwnedAfterOwnUserInput === true &&
                  entry.observedOwnUserInputIndex === undefined &&
                  sameOutcomeCheckIdentity(entry.check, ownershipCheck);
                const entryIndependentOwnership =
                  entry.check.errorOwnedAfterOwnUserInput === true &&
                  entry.observedOwnUserInputIndex === undefined &&
                  !entrySharesOwnership;
                if (!supersededByOwnUserInput(candidateFailure, entrySharesOwnership)) {
                  inFlightUsageFailure = candidateFailure;
                  inFlightUsageFailureOwnershipCheck = entryIndependentOwnership
                    ? entry.check
                    : trackOwnUserInput || entrySharesOwnership
                      ? ownershipCheck
                      : undefined;
                  inFlightUsageFailureObservedOwnInput = entry.observedOwnUserInputIndex;
                }
              }
            }
            if (entriesToDrain.length > 0) {
              const hasUnownedLiveFailure =
                liveOutcome !== undefined &&
                liveOutcome !== "completed" &&
                liveOutcome !== "inconclusive" &&
                (trackOwnUserInput || checkOutcome?.errorOwnedAfterOwnUserInput === true);
              const inFlightUsesMainOwnership =
                inFlightUsageFailure !== undefined &&
                (trackOwnUserInput ||
                  sameOutcomeCheckIdentity(inFlightUsageFailureOwnershipCheck, ownershipCheck));
              const hasUnownedCapturedOnMainOwnership =
                context.capturedWakeFailure?.evidenceId !== undefined &&
                (trackOwnUserInput || capturedSharesOwnershipCheck);
              if (
                observedOwnUserInputIndex === undefined &&
                (hasUnownedLiveFailure ||
                  inFlightUsesMainOwnership ||
                  hasUnownedCapturedOnMainOwnership)
              ) {
                yield* ensureOwnUserInputObserved();
                let liveWasRechecked = yield* recheckIfLiveSuperseded();
                if (
                  inFlightUsesMainOwnership &&
                  supersededByOwnUserInput(
                    inFlightUsageFailure,
                    sameOutcomeCheckIdentity(inFlightUsageFailureOwnershipCheck, ownershipCheck),
                  )
                ) {
                  inFlightUsageFailure = undefined;
                  inFlightUsageFailureOwnershipCheck = undefined;
                  inFlightUsageFailureObservedOwnInput = undefined;
                  if (!liveWasRechecked && shouldTrackFinalizeOutcome) {
                    yield* recheckLiveOutcome();
                    liveWasRechecked = true;
                  }
                }
                if (
                  !liveWasRechecked &&
                  shouldTrackFinalizeOutcome &&
                  hasUnownedCapturedOnMainOwnership &&
                  capturedSupersededByOwnUserInput(
                    context.capturedWakeFailure,
                    context.capturedWakeFailureOwnershipCheck,
                  )
                ) {
                  yield* recheckLiveOutcome();
                }
              }
              if (
                inFlightUsageFailure?.evidenceId !== undefined &&
                inFlightUsageFailureOwnershipCheck?.ownUserInputIndex !== undefined &&
                !sameOutcomeCheckIdentity(inFlightUsageFailureOwnershipCheck, ownershipCheck) &&
                inFlightUsageFailureObservedOwnInput === undefined
              ) {
                const entryOwnInputBudget = yield* remainingFinalizeBudget;
                if (entryOwnInputBudget !== undefined) {
                  inFlightUsageFailureObservedOwnInput = yield* Effect.interruptible(
                    inFlightUsageFailureOwnershipCheck
                      .ownUserInputIndex()
                      .pipe(Effect.timeout(entryOwnInputBudget)),
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                }
                if (
                  inFlightUsageFailureObservedOwnInput !== undefined &&
                  inFlightUsageFailure.evidenceId <= inFlightUsageFailureObservedOwnInput
                ) {
                  const recheckCheck = inFlightUsageFailureOwnershipCheck;
                  const ownIdx = inFlightUsageFailureObservedOwnInput;
                  inFlightUsageFailure = undefined;
                  inFlightUsageFailureOwnershipCheck = undefined;
                  const entryRecheckBudget = yield* remainingFinalizeBudget;
                  if (entryRecheckBudget !== undefined) {
                    const rechecked = yield* checkTurnOutcomeFiltered(
                      context,
                      recheckCheck,
                      {
                        reportProgress: true,
                        timeout: entryRecheckBudget,
                        onOwnUserInputIndex: (stepIndex: number) => {
                          inFlightUsageFailureObservedOwnInput = stepIndex;
                        },
                      },
                      remainingFinalizeBudget,
                    );
                    if (
                      rechecked !== undefined &&
                      rechecked !== "completed" &&
                      rechecked !== "inconclusive" &&
                      (rechecked.evidenceId === undefined || rechecked.evidenceId > ownIdx)
                    ) {
                      inFlightUsageFailure = stripOutcomeResumeWith(rechecked);
                    }
                  }
                }
              }
              if (
                !capturedSharesOwnershipCheck &&
                capturedOwnershipCheck !== undefined &&
                observedCapturedOwnUserInputIndex === undefined &&
                context.capturedWakeFailure?.evidenceId !== undefined
              ) {
                yield* ensureCapturedOwnUserInputObserved();
              }
            }
            const computeHiddenFailures = () => {
              const liveHiddenFailure =
                liveOutcome === "completed" ||
                liveOutcome === "inconclusive" ||
                supersededByOwnUserInput(
                  liveOutcome,
                  checkOutcome?.errorOwnedAfterOwnUserInput === true,
                )
                  ? undefined
                  : liveOutcome;
              const effectiveCapturedWakeFailure = capturedSupersededByOwnUserInput(
                context.capturedWakeFailure,
              )
                ? capturedReplacementFailure
                : context.capturedWakeFailure;
              const effectiveCapturedWakeFailureTentative =
                effectiveCapturedWakeFailure !== undefined &&
                effectiveCapturedWakeFailure === context.capturedWakeFailure &&
                context.capturedWakeFailureTentative;
              const recordedOutcomeFailure =
                context.lastCheckedOutcomeFailure !== undefined &&
                matchesActiveOutcomeCheck(
                  context,
                  context.lastCheckedOutcomeFailure.check,
                  context.lastCheckedOutcomeFailure.promptSequence,
                  checkOutcome,
                  checkPromptSequence,
                ) &&
                !supersededByOwnUserInput(context.lastCheckedOutcomeFailure.failure)
                  ? context.lastCheckedOutcomeFailure.failure
                  : undefined;
              concreteHiddenFailure =
                status === "completed" && !context.interrupted
                  ? (liveHiddenFailure ??
                    inFlightUsageFailure ??
                    (!effectiveCapturedWakeFailureTentative
                      ? effectiveCapturedWakeFailure
                      : undefined) ??
                    recordedOutcomeFailure)
                  : undefined;
              concreteHiddenFailureOwnershipCheck =
                concreteHiddenFailure === undefined
                  ? undefined
                  : liveHiddenFailure !== undefined
                    ? trackOwnUserInput || checkOutcome?.errorOwnedAfterOwnUserInput === true
                      ? ownershipCheck
                      : undefined
                    : inFlightUsageFailure !== undefined
                      ? inFlightUsageFailureOwnershipCheck
                      : trackOwnUserInput
                        ? ownershipCheck
                        : undefined;
              concreteHiddenFailureObservedOwnInput =
                concreteHiddenFailureOwnershipCheck === undefined
                  ? undefined
                  : sameOutcomeCheckIdentity(concreteHiddenFailureOwnershipCheck, ownershipCheck)
                    ? observedOwnUserInputIndex
                    : inFlightUsageFailureObservedOwnInput;
              hiddenFailure =
                status === "completed" && !context.interrupted
                  ? (concreteHiddenFailure ??
                    (confirmedProgress && effectiveCapturedWakeFailureTentative
                      ? undefined
                      : effectiveCapturedWakeFailure))
                  : undefined;
            };
            confirmedProgress = liveOutcome === "completed" || inFlightUsageConfirmedProgress;
            computeHiddenFailures();
            if (
              hiddenFailure === undefined &&
              status === "completed" &&
              finalizeOptions?.checkPendingReplyBeforeComplete === true &&
              flavor.hasPendingReply !== undefined
            ) {
              if (
                context.backgroundFinalizeGeneration !== claim ||
                context.outcomeRetryPendingSequence === context.promptSequence ||
                !stillCurrent()
              ) {
                return "stale" as const;
              }
              const remainingBeforeProbe = finalizeDeadline - (yield* Clock.currentTimeMillis);
              const probeBudget = probeBudgetWithReserve(
                remainingBeforeProbe,
                checkOutcome !== undefined && !context.interrupted,
              );
              const pendingReply =
                probeBudget === undefined
                  ? false
                  : (yield* checkPendingReplyStatus(context, probeBudget)) === "pending";
              if (pendingReply) {
                return "rearmPendingReply" as const;
              }
              // Re-check outcome after hasPendingReply returns false so a failure written while
              // probing for pending replies cannot be masked by the earlier clean check.
              const postProbeBudget =
                checkOutcome !== undefined && !context.interrupted
                  ? yield* remainingFinalizeBudget
                  : undefined;
              if (
                checkOutcome !== undefined &&
                !context.interrupted &&
                postProbeBudget !== undefined
              ) {
                liveOutcome = yield* checkTurnOutcomeFiltered(
                  context,
                  checkOutcome,
                  {
                    reportProgress: true,
                    timeout: postProbeBudget,
                    ...(recordLiveOwnUserInput
                      ? {
                          onOwnUserInputIndex: (stepIndex: number) => {
                            observedOwnUserInputIndex = stepIndex;
                          },
                        }
                      : {}),
                  },
                  remainingFinalizeBudget,
                );
                yield* ensureOwnUserInputObserved();
                yield* ensureCapturedOwnUserInputObserved();
                yield* recheckIfLiveSuperseded();
                if (
                  supersededByOwnUserInput(
                    inFlightUsageFailure,
                    sameOutcomeCheckIdentity(inFlightUsageFailureOwnershipCheck, ownershipCheck),
                  )
                ) {
                  inFlightUsageFailure = undefined;
                  inFlightUsageFailureOwnershipCheck = undefined;
                  inFlightUsageFailureObservedOwnInput = undefined;
                }
                confirmedProgress = confirmedProgress || liveOutcome === "completed";
                computeHiddenFailures();
              }
            }
            return "ready" as const;
          }).pipe(
            Effect.ensuring(
              finalizeEntry === undefined
                ? Effect.void
                : Effect.suspend(() =>
                    Deferred.succeed(
                      finalizeEntry.outcome,
                      concreteHiddenFailure ?? (confirmedProgress ? "completed" : "inconclusive"),
                    ).pipe(
                      Effect.andThen(
                        Effect.sync(() => {
                          context.pendingUsageOutcomeChecks.delete(finalizeEntry);
                        }),
                      ),
                      Effect.ignore,
                    ),
                  ),
            ),
          );
          if (readPhase === "stale") {
            return "stale";
          }
          if (readPhase === "rearmPendingReply") {
            const rearm = Effect.gen(function* () {
              if (
                (yield* Ref.get(activeTurn)) !== context ||
                context.backgroundFinalizeGeneration !== claim ||
                context.outcomeRetryPendingSequence === context.promptSequence ||
                !stillCurrent()
              ) {
                return;
              }
              context.replyOpen = true;
              context.steerBoundary?.onReplyResumed?.();
              yield* scheduleDeferredFinalize(context);
            });
            if (finalizeOptions?.holdsRuntimeCallbackPermit === true) {
              yield* rearm;
            } else {
              yield* runRuntimeCallbackAtGeneration(generation, rearm);
            }
            return "stale";
          }
          const commit = Effect.gen(function* () {
            const preReplacementOwnership =
              concreteHiddenFailureOwnershipCheck?.ownUserInputIndex !== undefined &&
              concreteHiddenFailureObservedOwnInput === undefined &&
              concreteHiddenFailure?.evidenceId !== undefined;
            if (
              concreteHiddenFailure !== undefined &&
              checkOutcome !== undefined &&
              !context.finalized &&
              matchesActiveOutcomeCheck(context, checkOutcome, checkPromptSequence)
            ) {
              if (preReplacementOwnership) {
                if (
                  context.capturedWakeFailure === undefined ||
                  context.capturedWakeFailureTentative
                ) {
                  context.capturedWakeFailure = concreteHiddenFailure;
                  context.capturedWakeFailureTentative = true;
                  context.capturedWakeFailureOwnershipCheck = concreteHiddenFailureOwnershipCheck;
                }
              } else {
                context.lastCheckedOutcomeFailure = {
                  check: checkOutcome,
                  promptSequence: checkPromptSequence,
                  failure: concreteHiddenFailure,
                };
                if (
                  context.capturedWakeFailure === undefined ||
                  context.capturedWakeFailureTentative
                ) {
                  context.capturedWakeFailure = concreteHiddenFailure;
                  context.capturedWakeFailureTentative = false;
                  context.capturedWakeFailureOwnershipCheck = undefined;
                }
              }
            }
            if (
              (yield* Ref.get(activeTurn)) !== context ||
              context.backgroundFinalizeGeneration !== claim ||
              context.outcomeRetryPendingSequence === context.promptSequence ||
              !stillCurrent()
            ) {
              return "stale" as const;
            }
            if (context.pendingAmbiguousPreAttachWake.length > 0) {
              const resolveBudget = yield* remainingFinalizeBudget;
              if (resolveBudget !== undefined) {
                yield* resolvePendingAmbiguousPreAttachWake(
                  context,
                  Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                  { remainingBudget: remainingFinalizeBudget },
                );
              } else {
                yield* flushPendingAmbiguousPreAttachWake(context, "wake", {
                  remainingBudget: remainingFinalizeBudget,
                });
              }
              if (
                (yield* Ref.get(activeTurn)) !== context ||
                context.finalized ||
                context.backgroundFinalizeGeneration !== claim ||
                context.outcomeRetryPendingSequence === context.promptSequence ||
                !stillCurrent()
              ) {
                return "stale" as const;
              }
            }
            if (
              capturedSupersededByOwnUserInput(
                context.capturedWakeFailure,
                context.capturedWakeFailureOwnershipCheck,
              )
            ) {
              context.capturedWakeFailure = capturedReplacementFailure;
              context.capturedWakeFailureTentative = false;
              context.capturedWakeFailureOwnershipCheck = undefined;
            }
            if (
              context.lastCheckedOutcomeFailure !== undefined &&
              matchesActiveOutcomeCheck(
                context,
                context.lastCheckedOutcomeFailure.check,
                context.lastCheckedOutcomeFailure.promptSequence,
                checkOutcome,
                checkPromptSequence,
              ) &&
              supersededByOwnUserInput(context.lastCheckedOutcomeFailure.failure)
            ) {
              context.lastCheckedOutcomeFailure = undefined;
            }
            const finalHiddenFailure =
              status === "completed" && !context.interrupted
                ? (hiddenFailure ??
                  (!context.capturedWakeFailureTentative
                    ? context.capturedWakeFailure
                    : undefined) ??
                  (context.lastCheckedOutcomeFailure !== undefined &&
                  matchesActiveOutcomeCheck(
                    context,
                    context.lastCheckedOutcomeFailure.check,
                    context.lastCheckedOutcomeFailure.promptSequence,
                    checkOutcome,
                    checkPromptSequence,
                  )
                    ? context.lastCheckedOutcomeFailure.failure
                    : undefined))
                : undefined;
            if (finalHiddenFailure !== undefined) {
              yield* options.testHooks?.beforeCommitHiddenOutcomeFailure?.() ?? Effect.void;
              return yield* settleHiddenOutcomeFailure(
                context,
                finalHiddenFailure,
                generation,
                finalizeDeadline,
              );
            }
            yield* finalizeTurn(context, status, undefined, {
              budgetDeadline: finalizeDeadline,
              ...(context.providerRetry?.confirmOnOutcome === true && !confirmedProgress
                ? { providerRetryUnconfirmed: true }
                : {}),
            });
            return "finalized" as const;
          });
          if (finalizeOptions?.holdsRuntimeCallbackPermit === true) {
            return yield* commit;
          }
          const committed = yield* runRuntimeCallbackAtGeneration(generation, commit);
          return Option.getOrElse(committed, () => "stale" as const);
        });

        scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(function* (context) {
          if (!defersFinalizeForBackgroundWork) return;
          if (
            !context.promptSettled ||
            context.finalized ||
            context.interrupted ||
            context.outcomeRetryPendingSequence === context.promptSequence
          ) {
            return;
          }
          if (hasDeferredBackgroundWork(context)) return;
          context.backgroundFinalizeGeneration += 1;
          const generation = context.backgroundFinalizeGeneration;
          const replyOpen = context.replyOpen;
          const debounce = replyOpen ? ACP_OPEN_REPLY_QUIET_LIMIT : ACP_DEFERRED_FINALIZE_DEBOUNCE;
          yield* Effect.gen(function* () {
            yield* Effect.sleep(debounce);
            const stillCurrent = () =>
              !context.finalized &&
              !context.interrupted &&
              context.promptSettled &&
              context.backgroundFinalizeGeneration === generation &&
              context.outcomeRetryPendingSequence !== context.promptSequence &&
              !hasDeferredBackgroundWork(context);
            if (!stillCurrent()) return;
            const finalizeDeadline =
              (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
            const initialProbeRemainingMs = finalizeDeadline - (yield* Clock.currentTimeMillis);
            const initialProbeBudget = probeBudgetWithReserve(
              initialProbeRemainingMs,
              context.latestOutcomeCheck !== undefined && !context.interrupted,
            );
            const initialProbeStatus =
              !replyOpen && initialProbeBudget !== undefined
                ? yield* checkPendingReplyStatus(context, initialProbeBudget)
                : ("idle" as const);
            if (!stillCurrent()) return;
            if (initialProbeStatus === "pending") {
              context.replyOpen = true;
              context.steerBoundary?.onReplyResumed?.();
              yield* scheduleDeferredFinalize(context);
              return;
            }
            const status = context.promptSettledStatus ?? "completed";
            yield* finalizeSettledTurn(
              context,
              status,
              () =>
                !context.finalized &&
                !context.interrupted &&
                context.promptSettled &&
                !hasDeferredBackgroundWork(context),
              {
                checkPendingReplyBeforeComplete: !replyOpen && initialProbeStatus !== "timed_out",
                budgetDeadline: finalizeDeadline,
              },
            );
          }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          yield* options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
        });

        const schedulePostSettleHoldExpiry = Effect.fn("AcpAdapterV2.schedulePostSettleHoldExpiry")(
          function* (context: ActiveAcpTurn) {
            const hold = flavor.postSettleCommandHold;
            if (hold === undefined) return;
            if (
              !context.promptSettled ||
              context.finalized ||
              context.outcomeRetryPendingSequence === context.promptSequence
            ) {
              return;
            }
            const timeoutMillis = Duration.toMillis(hold.timeout);
            const isRunningCommand = (tool: AcpToolCallState) =>
              toolStatus(tool.status) === "running" && hold.isCommand(tool);
            let quietSince = yield* Clock.currentTimeMillis;
            // Armed even without a command yet: a pending reply can still start one.
            yield* Effect.gen(function* () {
              while (
                !context.finalized &&
                context.promptSettled &&
                context.outcomeRetryPendingSequence !== context.promptSequence
              ) {
                quietSince = Math.max(quietSince, context.lastProgressAt);
                const now = yield* Clock.currentTimeMillis;
                const remaining = quietSince + timeoutMillis - now;
                if (remaining > 0) {
                  yield* Effect.sleep(Duration.millis(remaining));
                  continue;
                }
                if (
                  context.tools.values().some(isRunningCommand) &&
                  !hasDeferredBackgroundWork(context, isRunningCommand)
                ) {
                  const expiredQuietSince = quietSince;
                  const settled = yield* finalizeSettledTurn(
                    context,
                    context.promptSettledStatus ?? "completed",
                    () =>
                      !context.finalized &&
                      !context.interrupted &&
                      context.promptSettled &&
                      context.lastProgressAt <= expiredQuietSince &&
                      context.tools.values().some(isRunningCommand) &&
                      !hasDeferredBackgroundWork(context, isRunningCommand),
                  );
                  if (
                    settled !== "stale" ||
                    !context.promptSettled ||
                    context.interrupted ||
                    context.outcomeRetryPendingSequence === context.promptSequence
                  ) {
                    return;
                  }
                  if (context.lastProgressAt <= expiredQuietSince) {
                    quietSince = yield* Clock.currentTimeMillis;
                  }
                  continue;
                }
                // Something else still holds the turn; count silence again once it clears.
                quietSince = now;
              }
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          },
        );

        const promptInactivityPaused = Effect.fn("AcpAdapterV2.promptInactivityPaused")(function* (
          context: ActiveAcpTurn,
        ) {
          if (openAgentRequests.size > 0) return true;
          if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return true;
          for (const tool of context.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") return true;
          }
          for (const subagent of context.subagents.values()) {
            if (acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) return true;
          }
          return false;
        });

        /**
         * Holds the transition permit from the deadline check through process teardown,
         * so Stop and the next turn see either a running prompt or a replaced runtime.
         */
        const retireInactivePrompt = Effect.fn("AcpAdapterV2.retireInactivePrompt")(function* (
          context: ActiveAcpTurn,
          generation: number,
          timeoutMillis: number,
          dispatched: Deferred.Deferred<void, never>,
        ) {
          const retired = yield* runRuntimeCallbackAtGeneration(
            generation,
            Effect.gen(function* () {
              if (
                context.finalized ||
                context.interrupted ||
                context.promptDispatched !== dispatched
              )
                return "done" as const;
              if ((yield* Ref.get(activeTurn)) !== context) return "done" as const;
              if (yield* Deferred.isDone(context.promptWireSettled)) return "done" as const;
              // Bounded: it runs under the transition permit that Stop and the next turn wait on.
              const retireDeadline =
                (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
              const remainingRetireBudget = Effect.map(Clock.currentTimeMillis, (current) => {
                const remaining = retireDeadline - current;
                return remaining > 0 ? Duration.millis(remaining) : undefined;
              });
              if (context.pendingAmbiguousPreAttachWake.length > 0) {
                const retireReplayCutoffDeadline =
                  context.inactivityOutcomeCheck !== undefined
                    ? retireDeadline - WATCH_BASELINE_BUDGET_RESERVE_MS
                    : retireDeadline;
                const remainingRetireResolveBudget = Effect.map(
                  Clock.currentTimeMillis,
                  (current) => {
                    const remaining = retireReplayCutoffDeadline - current;
                    return remaining > 0 ? Duration.millis(remaining) : undefined;
                  },
                );
                const resolveBudget = yield* remainingRetireResolveBudget;
                if (resolveBudget !== undefined) {
                  yield* resolvePendingAmbiguousPreAttachWake(
                    context,
                    Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                    { remainingBudget: remainingRetireResolveBudget },
                  );
                }
                if (
                  context.finalized ||
                  context.interrupted ||
                  context.promptDispatched !== dispatched ||
                  (yield* Ref.get(activeTurn)) !== context ||
                  (yield* Deferred.isDone(context.promptWireSettled))
                ) {
                  return "done" as const;
                }
              }
              const now = yield* Clock.currentTimeMillis;
              if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
              if (yield* promptInactivityPaused(context)) {
                context.lastProgressAt = now;
                return "rearm" as const;
              }
              context.inactivityWatchdog = undefined;
              openAgentRequests.clear();
              yield* quarantineNativeTransportAtGeneration(generation);
              yield* advanceRuntimeCallbackGeneration;
              yield* requireRuntimeRestart;
              yield* cancelPendingRuntimeRequests();
              yield* terminalizeOpenForegroundTools(context, "failed");
              const checkPromptOutcome = context.inactivityOutcomeCheck;
              const initialRetireBudget =
                checkPromptOutcome === undefined ? undefined : yield* remainingRetireBudget;
              const recorded =
                checkPromptOutcome === undefined || initialRetireBudget === undefined
                  ? undefined
                  : yield* checkTurnOutcomeFiltered(
                      context,
                      checkPromptOutcome,
                      { retired: true, timeout: initialRetireBudget },
                      remainingRetireBudget,
                    );
              if (recorded === "completed") {
                yield* finalizeTurn(context, "completed", undefined, {
                  budgetDeadline: retireDeadline,
                });
                return "retired" as const;
              }
              const recordedFailure = recorded === "inconclusive" ? undefined : recorded;
              const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
              yield* finalizeTurn(
                context,
                "failed",
                recordedFailure?.failure ??
                  makeProviderFailure({
                    class: "provider_error",
                    message: `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`,
                  }),
                {
                  budgetDeadline: retireDeadline,
                  ...(recordedFailure === undefined
                    ? {}
                    : { threadDisposition: recordedFailure.threadDisposition }),
                },
              );
              return "retired" as const;
            }),
          );
          if (Option.isNone(retired) || retired.value !== "retired") {
            return Option.getOrElse(retired, () => "done" as const);
          }
          yield* Effect.logWarning("orchestration-v2.acp-prompt-inactive", {
            driver,
            providerSessionId: input.providerSessionId,
            providerTurnId: context.providerTurnId,
            timeoutMillis,
          });
          if (runtimeScope !== undefined) {
            yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
          }
          return "retired" as const;
        });

        const watchPromptInactivity = Effect.fn("AcpAdapterV2.watchPromptInactivity")(function* (
          context: ActiveAcpTurn,
          generation: number,
          timeoutMillis: number,
          dispatched: Deferred.Deferred<void, never>,
        ) {
          yield* Deferred.await(dispatched);
          const dispatchedAt = yield* Clock.currentTimeMillis;
          if (context.promptDispatched !== dispatched) return;
          context.lastProgressAt = dispatchedAt;
          while (context.promptDispatched === dispatched) {
            const sliceStartedAt = yield* Clock.currentTimeMillis;
            const remaining = context.lastProgressAt + timeoutMillis - sliceStartedAt;
            if (remaining > 0) {
              const slice = Math.min(remaining, ACP_PROMPT_INACTIVITY_SLICE_MILLIS);
              yield* Effect.sleep(Duration.millis(slice));
              // Host sleep is not agent silence. Timers either fire late on wake (macOS, Windows)
              // or pause while the wall clock jumps (Linux); both overrun a short slice.
              const now = yield* Clock.currentTimeMillis;
              if (
                context.promptDispatched === dispatched &&
                now - sliceStartedAt > slice + ACP_HOST_SLEEP_TOLERANCE_MILLIS
              ) {
                context.lastProgressAt = now;
              }
              continue;
            }
            const outcome = yield* runtimeTransitionPermit.withPermit(
              retireInactivePrompt(context, generation, timeoutMillis, dispatched),
            );
            if (outcome !== "rearm") return;
          }
        });

        const imageAttachmentBlocks = Effect.fnUntraced(function* (
          attachments: ReadonlyArray<ChatAttachment>,
        ) {
          const blocks: Array<EffectAcpSchema.ContentBlock> = [];
          for (const attachment of attachments.filter(isProviderNativeImageAttachment)) {
            const path = host.resolveAttachmentPath(attachment as ChatAttachment);
            if (path === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `Invalid attachment id '${attachment.id}'`,
              });
            }
            const bytes = yield* fileSystem.readFile(path).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Failed to read attachment '${attachment.id}'`,
                    reason: "attachment_unreadable",
                    payload: cause,
                  }),
              ),
            );
            blocks.push({
              type: "image",
              data: Buffer.from(bytes).toString("base64"),
              mimeType: imageMimeTypeFromBytes(bytes) ?? attachment.mimeType,
            });
          }
          return blocks;
        });

        const promptAttachmentBlocks = Effect.fnUntraced(function* (
          messageText: string,
          attachments: ReadonlyArray<ChatAttachment>,
        ) {
          // Without image prompts the saved path already in the message text is how the agent
          // reaches the image; a flavor's own builder checks the capabilities it is handed.
          if (!flavor.buildAttachmentPrompt) {
            return supportsImagePrompts ? yield* imageAttachmentBlocks(attachments) : [];
          }
          const setup = yield* Ref.get(activeSessionSetup);
          return yield* flavor
            .buildAttachmentPrompt({
              text: messageText,
              attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              promptCapabilities: setup?.initializeResult.agentCapabilities?.promptCapabilities,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: "Failed to build ACP attachment prompt",
                    payload: cause,
                  }),
              ),
            );
        });

        const resolvePromptParts = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
          sessionId: string,
        ) {
          const mcpSession = yield* mcpSessions.read(turnInput.threadId);
          const toolExposure = mcpToolExposureMode(flavor.deferMcpTools);
          const instructionState = {
            interactionMode: turnInput.runtimePolicy.interactionMode,
            hasT3Mcp: mcpSession !== undefined,
            hasDeviceTools: mcpSession?.capabilities?.has("device") === true,
            ...(toolExposure === undefined ? {} : { toolExposure }),
          } satisfies T3AcpInstructionState;
          const userText =
            flavor.rewriteUserText === undefined
              ? turnInput.message.text
              : yield* flavor
                  .rewriteUserText(turnInput.message.text, turnInput)
                  .pipe(
                    Effect.provideService(
                      ChildProcessSpawner.ChildProcessSpawner,
                      childProcessSpawner,
                    ),
                  );
          const messageText = yield* providerMessageTextWithAttachmentPaths({
            text: userText,
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const isNativeSlashCommand = userText.trimStart().startsWith("/");
          const attachmentBlocks = yield* promptAttachmentBlocks(
            messageText,
            turnInput.message.attachments,
          );
          // Read delivery state after the awaits above, so a compaction that lands
          // while the prompt is prepared still resends the notes in this prompt.
          const previousInstructionState = (yield* Ref.get(promptInstructionStates)).get(sessionId);
          const compactionMarker = (yield* Ref.get(compactionMarkers)).get(sessionId);
          const deliveredContext = (yield* Ref.get(deliveredAppContext)).get(sessionId);
          const appContextEntries = unsentAcpAppContext(
            turnInput.appContext,
            deliveredContext,
            isNativeSlashCommand,
          );
          const text = t3AcpPromptWithInstructions({
            prompt: messageText,
            state: instructionState,
            ...(previousInstructionState === undefined || compactionMarker !== undefined
              ? {}
              : { previousState: previousInstructionState }),
          });
          const sessionSetup = yield* Ref.get(activeSessionSetup);
          const runtimeInstructions = buildRuntimeInstructions({
            agentFeedback: instructionState.hasT3Mcp ? (turnInput.agentFeedback ?? "off") : "off",
            harness: flavor.runtimeHarness ?? driver,
            model: turnInput.modelSelection.model,
            runtimePolicy: turnInput.runtimePolicy,
            pullRequestLinking:
              sessionSetup === null ||
              flavor.sessionCarriesPullRequestLinking?.(sessionSetup.initializeResult) !== true,
          });
          // The agent keeps its own history, so resend only after compaction or when the text changes.
          const sendRuntimeInstructions =
            !isNativeSlashCommand &&
            (compactionMarker !== undefined ||
              (yield* Ref.get(promptRuntimeInstructions)).get(sessionId) !== runtimeInstructions);
          const promptText = flavor.buildAttachmentPrompt ? trimMessageText(text) : text;
          const prompt: Array<EffectAcpSchema.ContentBlock> =
            promptText.length > 0 ? [{ type: "text", text: promptText }] : [];
          prompt.push(...attachmentBlocks);
          if (prompt.length === 0) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: "ACP turn requires non-empty text or attachments",
            });
          }
          if (appContextEntries.length > 0) {
            prompt.unshift(
              ...appContextEntries.map((entry) => ({
                type: "text" as const,
                text: formatAcpAppContextEntry(entry),
              })),
            );
          }
          if (sendRuntimeInstructions) {
            prompt.push({ type: "text", text: runtimeInstructions });
          }
          return {
            prompt,
            instructionState: text === messageText ? undefined : instructionState,
            runtimeInstructions: sendRuntimeInstructions ? runtimeInstructions : undefined,
            appContextEntries,
            compactionMarker,
          };
        });

        const restartRuntimeAfterTeardownIfRequired = Effect.fnUntraced(function* (
          threadId: ThreadId | null,
        ) {
          const restartRequired = yield* Ref.get(runtimeRestartRequired);
          if (!restartRequired) return false;
          yield* reportStartupPhase("launch");
          yield* restartAcpRuntime(threadId).pipe(
            Effect.onError(() => reportStartupPhase(undefined)),
          );
          yield* Ref.set(runtimeRestartRequired, false);
          yield* Ref.set(activeSessionId, null);
          yield* Ref.set(activeSessionSetup, null);
          yield* resetPublishedCatalogKey;
          yield* Ref.set(activeSelection, null);
          yield* Ref.set(activeInteractionMode, null);
          // A failed prompt may have been dropped, so the fresh runtime sends T3's notes again.
          yield* Ref.set(promptInstructionStates, new Map());
          yield* Ref.set(promptRuntimeInstructions, new Map());
          yield* Ref.set(deliveredAppContext, new Map());
          yield* Ref.set(compactionMarkers, new Map());
          yield* Ref.set(completedCompactionIds, new Set());
          yield* Ref.set(compactionUsageInvalidatedIds, new Set());
          yield* Ref.set(snapshot, emptySnapshotState());
          return true;
        });

        const commitAcpAppContext = Effect.fnUntraced(function* (input: {
          readonly context: ActiveAcpTurn;
          readonly entries: ReadonlyArray<AcpAppContextEntry>;
          readonly compactionMarker: symbol | undefined;
          readonly sequence: number;
        }) {
          if (input.entries.length === 0) return;
          if (
            (yield* Ref.get(compactionMarkers)).get(input.context.nativeThreadId) !==
            input.compactionMarker
          ) {
            return;
          }
          const freshEntries = input.entries.filter(
            (entry) =>
              (input.context.appContextCommittedSequence.get(entry.key) ?? 0) < input.sequence,
          );
          if (freshEntries.length === 0) return;
          for (const entry of freshEntries) {
            input.context.appContextCommittedSequence.set(entry.key, input.sequence);
          }
          yield* Ref.update(deliveredAppContext, (current) => {
            const updated = new Map(current);
            updated.set(
              input.context.nativeThreadId,
              mergeAcpAppContext(current.get(input.context.nativeThreadId), freshEntries),
            );
            return updated;
          });
        });

        /** Follows a turn's `session/prompt`; a prompt-steer's prompt supersedes the one before. */
        const followPrompt = (
          context: ActiveAcpTurn,
          prompt: (
            superseded: () => boolean,
          ) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>,
          settle: {
            readonly generation: number;
            readonly checkPromptOutcome: AcpPromptOutcomeCheck | undefined;
            readonly promptParts: Effect.Success<ReturnType<typeof resolvePromptParts>> | null;
            readonly appContext?:
              | {
                  readonly entries: ReadonlyArray<AcpAppContextEntry>;
                  readonly offered: ReadonlyMap<string, string> | undefined;
                  readonly before: ReadonlyMap<string, string> | undefined;
                  readonly compactionMarker: symbol | undefined;
                  readonly sequence: number;
                }
              | undefined;
            readonly compactSession: AcpAdapterV2Flavor["compactSession"];
            readonly ownWireSettled: Deferred.Deferred<void, never>;
          },
        ): Effect.Effect<void> => {
          const sequence = ++context.promptSequence;
          context.currentPromptWireSettled = settle.ownWireSettled;
          const superseded = () => context.promptSequence !== sequence;
          const rollbackOfferedAppContext = () => {
            if (
              settle.appContext?.offered !== undefined &&
              context.appContextOffered === settle.appContext.offered
            ) {
              context.appContextOffered = settle.appContext.before;
            }
          };
          return prompt(superseded).pipe(
            // Settle the wire before the completion callback's permit so a settled-soft
            // Stop sees the native return. Capture usage only before finalize: a late
            // response must not flip a settled turn.
            Effect.tap((result) =>
              Effect.suspend(() => {
                if (flavor.reportsPerTurnPromptUsage === true && !context.finalized) {
                  context.promptUsage = addAcpUsage(context.promptUsage, result.usage);
                }
                return Deferred.succeed(settle.ownWireSettled, undefined).pipe(
                  Effect.andThen(
                    superseded()
                      ? Effect.void
                      : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid),
                  ),
                );
              }),
            ),
            Effect.tap(() => options.testHooks?.afterPromptWireSettled?.() ?? Effect.void),
            Effect.flatMap((result) =>
              runRuntimeCallbackAtGeneration(
                settle.generation,
                Effect.gen(function* () {
                  // Record delivery only for this runtime: a replacement can reuse the session id.
                  // Grok cancels locally, refusals discard the prompt, and errors need a retry.
                  // Native compaction sends no prompt, and the compacted session needs the notes.
                  if (settle.compactSession !== undefined) {
                    yield* markSessionCompacted(context.nativeThreadId);
                  } else if (
                    result.stopReason !== "cancelled" &&
                    result.stopReason !== "refusal" &&
                    result.stopReason !== "error"
                  ) {
                    const promptParts = settle.promptParts;
                    yield* Ref.update(promptInstructionStates, (current) => {
                      if (promptParts?.instructionState === undefined) return current;
                      const updated = new Map(current);
                      updated.set(context.nativeThreadId, promptParts.instructionState);
                      return updated;
                    });
                    yield* Ref.update(promptRuntimeInstructions, (current) => {
                      if (promptParts?.runtimeInstructions === undefined) return current;
                      const updated = new Map(current);
                      updated.set(context.nativeThreadId, promptParts.runtimeInstructions);
                      return updated;
                    });
                    if (
                      !context.interrupted &&
                      !(context.finalized && context.finalizedStatus !== "completed")
                    ) {
                      if (settle.appContext !== undefined) {
                        yield* commitAcpAppContext({
                          context,
                          entries: settle.appContext.entries,
                          compactionMarker: settle.appContext.compactionMarker,
                          sequence: settle.appContext.sequence,
                        });
                      }
                    } else {
                      rollbackOfferedAppContext();
                    }
                    yield* Ref.update(compactionMarkers, (current) => {
                      if (promptParts?.instructionState === undefined) return current;
                      const observedMarker = promptParts.compactionMarker;
                      if (
                        observedMarker === undefined ||
                        current.get(context.nativeThreadId) !== observedMarker
                      )
                        return current;
                      const updated = new Map(current);
                      updated.delete(context.nativeThreadId);
                      return updated;
                    });
                  } else {
                    rollbackOfferedAppContext();
                  }
                  if (
                    !context.finalized &&
                    context.failedPreSteerPrompt?.sequence === sequence &&
                    context.failedPreSteerPrompt.wireSettled !== null
                  ) {
                    yield* clearFailedPreSteerPrompt(context);
                  }
                  if (context.finalized || followsAgentWorkState || superseded()) return;
                  const settleDeadline =
                    (yield* Clock.currentTimeMillis) +
                    Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
                  const remainingSettleBudget = Effect.map(Clock.currentTimeMillis, (now) => {
                    const remaining = settleDeadline - now;
                    return remaining > 0 ? Duration.millis(remaining) : undefined;
                  });
                  const needsPrimaryOutcomeCheck =
                    settle.checkPromptOutcome !== undefined &&
                    !context.interrupted &&
                    result.stopReason !== "error" &&
                    result.stopReason !== "cancelled";
                  if (context.pendingAmbiguousPreAttachWake.length > 0) {
                    const replayCutoffDeadline = needsPrimaryOutcomeCheck
                      ? settleDeadline - WATCH_BASELINE_BUDGET_RESERVE_MS
                      : settleDeadline;
                    const remainingAmbiguousResolveBudget = Effect.map(
                      Clock.currentTimeMillis,
                      (now) => {
                        const remaining = replayCutoffDeadline - now;
                        return remaining > 0 ? Duration.millis(remaining) : undefined;
                      },
                    );
                    const resolveBudget = yield* remainingAmbiguousResolveBudget;
                    if (resolveBudget !== undefined) {
                      yield* resolvePendingAmbiguousPreAttachWake(
                        context,
                        Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                        {
                          remainingBudget: remainingAmbiguousResolveBudget,
                          ...(!context.interrupted && result.stopReason !== "cancelled"
                            ? { retryDelays: ["25 millis", "50 millis", "100 millis"] as const }
                            : {}),
                        },
                      );
                    }
                    if (context.finalized || superseded()) return;
                  }
                  // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
                  const initialOutcomeBudget =
                    settle.checkPromptOutcome === undefined ||
                    context.interrupted ||
                    result.stopReason === "error" ||
                    result.stopReason === "cancelled"
                      ? undefined
                      : yield* remainingSettleBudget;
                  let observedSettleOwnUserInputIndex: number | undefined = undefined;
                  const settleTracksOwnUserInput = context.hasReplacementPrompt;
                  const outcome =
                    initialOutcomeBudget === undefined
                      ? undefined
                      : yield* checkTurnOutcomeFiltered(
                          context,
                          settle.checkPromptOutcome!,
                          {
                            result,
                            timeout: initialOutcomeBudget,
                            ...(settleTracksOwnUserInput
                              ? {
                                  onOwnUserInputIndex: (stepIndex: number) => {
                                    observedSettleOwnUserInputIndex = stepIndex;
                                  },
                                }
                              : {}),
                            ...(context.providerRetry?.confirmOnOutcome === true
                              ? { reportProgress: true }
                              : {}),
                          },
                          remainingSettleBudget,
                        );
                  if (context.finalized || superseded()) return;
                  let confirmedProgress = outcome === "completed";
                  let hiddenFailure =
                    outcome === "completed" || outcome === "inconclusive" ? undefined : outcome;
                  const revalidateSettleOutcomeFailure = Effect.fnUntraced(function* (
                    candidateFailure: AcpPromptOutcomeFailure | undefined,
                  ): Effect.fn.Return<
                    | { readonly _tag: "aborted" }
                    | {
                        readonly _tag: "done";
                        readonly failure: AcpPromptOutcomeFailure | undefined;
                      }
                  > {
                    let currentFailure = candidateFailure;
                    if (
                      !settleTracksOwnUserInput ||
                      settle.checkPromptOutcome === undefined ||
                      currentFailure?.evidenceId === undefined
                    ) {
                      return { _tag: "done", failure: currentFailure };
                    }
                    if (
                      observedSettleOwnUserInputIndex === undefined &&
                      settle.checkPromptOutcome.ownUserInputIndex !== undefined
                    ) {
                      const ownInputBudget = yield* remainingSettleBudget;
                      if (ownInputBudget !== undefined) {
                        observedSettleOwnUserInputIndex = yield* Effect.interruptible(
                          settle.checkPromptOutcome
                            .ownUserInputIndex()
                            .pipe(Effect.timeout(ownInputBudget)),
                        ).pipe(Effect.catchCause(() => Effect.undefined));
                      }
                      if (context.finalized || superseded()) return { _tag: "aborted" };
                    }
                    if (
                      observedSettleOwnUserInputIndex !== undefined &&
                      currentFailure.evidenceId <= observedSettleOwnUserInputIndex
                    ) {
                      const followUpBudget = yield* remainingSettleBudget;
                      if (followUpBudget !== undefined) {
                        const followUp = yield* checkTurnOutcomeFiltered(
                          context,
                          settle.checkPromptOutcome,
                          {
                            result,
                            timeout: followUpBudget,
                            onOwnUserInputIndex: (stepIndex) => {
                              observedSettleOwnUserInputIndex = stepIndex;
                            },
                            ...(context.providerRetry?.confirmOnOutcome === true
                              ? { reportProgress: true }
                              : {}),
                          },
                          remainingSettleBudget,
                        );
                        if (context.finalized || superseded()) return { _tag: "aborted" };
                        confirmedProgress = confirmedProgress || followUp === "completed";
                        currentFailure =
                          followUp === "completed" ||
                          followUp === "inconclusive" ||
                          (followUp?.evidenceId !== undefined &&
                            followUp.evidenceId <= observedSettleOwnUserInputIndex)
                            ? undefined
                            : followUp;
                      } else {
                        currentFailure = undefined;
                      }
                    }
                    return { _tag: "done", failure: currentFailure };
                  });
                  const preReplacementCandidate =
                    hiddenFailure !== undefined &&
                    hiddenFailure.evidenceId !== undefined &&
                    result.stopReason === "end_turn" &&
                    settleTracksOwnUserInput &&
                    settle.checkPromptOutcome?.ownUserInputIndex !== undefined &&
                    observedSettleOwnUserInputIndex === undefined &&
                    defersFinalizeForBackgroundWork &&
                    !context.interrupted;
                  let preReplacementPendingReply = false;
                  let preReplacementProbeReturnedIdle = false;
                  if (
                    preReplacementCandidate &&
                    !hasDeferredBackgroundWork(context) &&
                    flavor.hasPendingReply !== undefined
                  ) {
                    const preReplacementProbeBudget = probeBudgetWithReserve(
                      settleDeadline - (yield* Clock.currentTimeMillis),
                      true,
                    );
                    if (preReplacementProbeBudget !== undefined) {
                      preReplacementPendingReply =
                        (yield* checkPendingReplyStatus(context, preReplacementProbeBudget)) ===
                        "pending";
                    }
                    if (context.finalized || superseded()) return;
                    if (!preReplacementPendingReply) {
                      preReplacementProbeReturnedIdle = true;
                      const recheckBudget = yield* remainingSettleBudget;
                      if (recheckBudget !== undefined && settle.checkPromptOutcome !== undefined) {
                        const rechecked = yield* checkTurnOutcomeFiltered(
                          context,
                          settle.checkPromptOutcome,
                          {
                            result,
                            timeout: recheckBudget,
                            onOwnUserInputIndex: (stepIndex) => {
                              observedSettleOwnUserInputIndex = stepIndex;
                            },
                            ...(context.providerRetry?.confirmOnOutcome === true
                              ? { reportProgress: true }
                              : {}),
                          },
                          remainingSettleBudget,
                        );
                        if (context.finalized || superseded()) return;
                        confirmedProgress = confirmedProgress || rechecked === "completed";
                        if (rechecked === "completed" || rechecked === undefined) {
                          hiddenFailure = undefined;
                        } else if (rechecked !== "inconclusive") {
                          hiddenFailure = rechecked;
                        }
                        const revalidated = yield* revalidateSettleOutcomeFailure(hiddenFailure);
                        if (revalidated._tag === "aborted") return;
                        hiddenFailure = revalidated.failure;
                      }
                    }
                  } else if (
                    preReplacementCandidate &&
                    !hasDeferredBackgroundWork(context) &&
                    flavor.hasPendingReply === undefined
                  ) {
                    const revalidated = yield* revalidateSettleOutcomeFailure(hiddenFailure);
                    if (revalidated._tag === "aborted") return;
                    hiddenFailure = revalidated.failure;
                  }
                  const preReplacementHeldOpenFailure =
                    preReplacementCandidate &&
                    hiddenFailure !== undefined &&
                    (hasDeferredBackgroundWork(context) || preReplacementPendingReply);
                  if (hiddenFailure !== undefined && !preReplacementHeldOpenFailure) {
                    if (
                      settle.checkPromptOutcome !== undefined &&
                      matchesActiveOutcomeCheck(context, settle.checkPromptOutcome, sequence)
                    ) {
                      context.lastCheckedOutcomeFailure = {
                        check: settle.checkPromptOutcome,
                        promptSequence: sequence,
                        failure: hiddenFailure,
                      };
                    }
                    yield* settleHiddenOutcomeFailure(
                      context,
                      hiddenFailure,
                      settle.generation,
                      settleDeadline,
                    );
                    return;
                  }
                  if (preReplacementHeldOpenFailure && hiddenFailure !== undefined) {
                    if (
                      context.capturedWakeFailure === undefined ||
                      context.capturedWakeFailureTentative
                    ) {
                      context.capturedWakeFailure = hiddenFailure;
                      context.capturedWakeFailureTentative = true;
                      context.capturedWakeFailureOwnershipCheck = settle.checkPromptOutcome;
                    }
                  }
                  const failure = context.interrupted
                    ? undefined
                    : stopReasonFailure(result.stopReason, result.error);
                  const status =
                    failure !== undefined
                      ? "failed"
                      : result.stopReason === "cancelled"
                        ? context.interrupted
                          ? "interrupted"
                          : "cancelled"
                        : "completed";
                  if (defersFinalizeForBackgroundWork && !context.interrupted) {
                    context.promptSettled = true;
                    context.promptSettledStatus = status;
                    for (const [taskId, completion] of context.backgroundCommands) {
                      if (completion === null) continue;
                      yield* finishRegisteredBackgroundTool({ taskId, ...completion });
                    }
                  }
                  if (failure !== undefined) {
                    yield* terminalizeOpenForegroundTools(context, "failed");
                    // Unlike an RPC failure, the agent survives an idle error, so its
                    // background tools and subagents keep reporting to this run.
                    yield* finalizeTurn(context, "failed", failure, {
                      childTurnsContinue: hasSurvivingBackgroundWork(context),
                      budgetDeadline: settleDeadline,
                    });
                    return;
                  }
                  yield* reconcileOutlivingSubagents(context, {
                    remainingBudget: remainingSettleBudget,
                  });
                  if (context.finalized) return;
                  const deferredBackgroundWork =
                    defersFinalizeForBackgroundWork &&
                    !context.interrupted &&
                    hasDeferredBackgroundWork(context);
                  const shouldProbePendingReply =
                    !preReplacementPendingReply &&
                    !preReplacementProbeReturnedIdle &&
                    !deferredBackgroundWork &&
                    defersFinalizeForBackgroundWork &&
                    status === "completed" &&
                    !context.interrupted &&
                    flavor.hasPendingReply !== undefined;
                  const reservePostProbeOutcome =
                    settle.checkPromptOutcome !== undefined && !context.interrupted;
                  const pendingReplyBudget = shouldProbePendingReply
                    ? probeBudgetWithReserve(
                        settleDeadline - (yield* Clock.currentTimeMillis),
                        reservePostProbeOutcome,
                      )
                    : undefined;
                  const pendingReply =
                    preReplacementPendingReply ||
                    (pendingReplyBudget === undefined
                      ? false
                      : (yield* checkPendingReplyStatus(context, pendingReplyBudget)) ===
                        "pending");
                  const shouldProbePendingSteerReply =
                    !pendingReply &&
                    deferredBackgroundWork &&
                    status === "completed" &&
                    !context.interrupted &&
                    (context.pendingPromptSteers.length > 0 ||
                      context.providerRetry?.confirmOnOutcome === true) &&
                    flavor.hasPendingReply !== undefined;
                  const pendingSteerReplyBudget = shouldProbePendingSteerReply
                    ? probeBudgetWithReserve(
                        settleDeadline - (yield* Clock.currentTimeMillis),
                        reservePostProbeOutcome &&
                          context.providerRetry?.confirmOnOutcome === true &&
                          confirmedProgress,
                      )
                    : undefined;
                  const pendingSteerReply =
                    pendingSteerReplyBudget === undefined
                      ? false
                      : (yield* checkPendingReplyStatus(context, pendingSteerReplyBudget)) ===
                        "pending";
                  if (context.finalized || superseded()) return;
                  if (
                    settle.checkPromptOutcome !== undefined &&
                    !context.interrupted &&
                    ((shouldProbePendingReply && !pendingReply) ||
                      (shouldProbePendingSteerReply &&
                        !pendingSteerReply &&
                        context.providerRetry?.confirmOnOutcome === true &&
                        confirmedProgress))
                  ) {
                    const postProbeBudget = yield* remainingSettleBudget;
                    const postProbeOutcome =
                      postProbeBudget === undefined
                        ? undefined
                        : yield* checkTurnOutcomeFiltered(
                            context,
                            settle.checkPromptOutcome,
                            {
                              result,
                              timeout: postProbeBudget,
                              ...(settleTracksOwnUserInput
                                ? {
                                    onOwnUserInputIndex: (stepIndex: number) => {
                                      observedSettleOwnUserInputIndex = stepIndex;
                                    },
                                  }
                                : {}),
                              ...(context.providerRetry?.confirmOnOutcome === true
                                ? { reportProgress: true }
                                : {}),
                            },
                            remainingSettleBudget,
                          );
                    if (context.finalized || superseded()) return;
                    confirmedProgress = confirmedProgress || postProbeOutcome === "completed";
                    const rawPostProbeFailure =
                      postProbeOutcome === "completed" || postProbeOutcome === "inconclusive"
                        ? undefined
                        : postProbeOutcome;
                    const revalidatedPostProbe =
                      yield* revalidateSettleOutcomeFailure(rawPostProbeFailure);
                    if (revalidatedPostProbe._tag === "aborted") return;
                    const postProbeFailure = revalidatedPostProbe.failure;
                    const postProbePreReplacementHeldOpen =
                      postProbeFailure !== undefined &&
                      postProbeFailure.evidenceId !== undefined &&
                      result.stopReason === "end_turn" &&
                      settleTracksOwnUserInput &&
                      settle.checkPromptOutcome.ownUserInputIndex !== undefined &&
                      observedSettleOwnUserInputIndex === undefined &&
                      deferredBackgroundWork;
                    if (postProbeFailure !== undefined && !postProbePreReplacementHeldOpen) {
                      if (matchesActiveOutcomeCheck(context, settle.checkPromptOutcome, sequence)) {
                        context.lastCheckedOutcomeFailure = {
                          check: settle.checkPromptOutcome,
                          promptSequence: sequence,
                          failure: postProbeFailure,
                        };
                      }
                      yield* settleHiddenOutcomeFailure(
                        context,
                        postProbeFailure,
                        settle.generation,
                        settleDeadline,
                      );
                      return;
                    }
                    if (postProbePreReplacementHeldOpen && postProbeFailure !== undefined) {
                      if (
                        context.capturedWakeFailure === undefined ||
                        context.capturedWakeFailureTentative
                      ) {
                        context.capturedWakeFailure = postProbeFailure;
                        context.capturedWakeFailureTentative = true;
                        context.capturedWakeFailureOwnershipCheck = settle.checkPromptOutcome;
                      }
                    }
                  }
                  if (deferredBackgroundWork || pendingReply) {
                    if (yield* Ref.get(runtimeRestartRequired)) {
                      yield* failHeldTurnOnRuntimeExit(context);
                      return;
                    }
                    if (
                      status === "completed" &&
                      !pendingReply &&
                      !pendingSteerReply &&
                      (context.providerRetry?.confirmOnOutcome !== true || confirmedProgress)
                    ) {
                      context.tentativeFailedReplyClosed = false;
                    }
                    if (
                      status === "completed" &&
                      deferredBackgroundWork &&
                      !pendingSteerReply &&
                      (context.providerRetry?.confirmOnOutcome !== true || confirmedProgress)
                    ) {
                      yield* emitProviderRetry(context, "completed");
                    }
                    if (!pendingReply && !pendingSteerReply) {
                      yield* settlePendingPromptSteers(context, status);
                    }
                    yield* closeTextStreams(context);
                    yield* schedulePostSettleHoldExpiry(context);
                    if (pendingReply || pendingSteerReply) {
                      context.replyOpen = true;
                      context.steerBoundary?.onReplyResumed?.();
                      if (pendingReply) yield* scheduleDeferredFinalize(context);
                    }
                    yield* (
                      options.testHooks?.afterPromptSettledWithBackgroundWork?.() ?? Effect.void
                    );
                    return;
                  }
                  if (status === "cancelled") {
                    // Nobody stopped this turn; if the agent exits now, its exit fails the turn.
                    context.promptSettled = true;
                    context.promptSettledStatus = status;
                    const generation = context.backgroundFinalizeGeneration;
                    yield* Effect.sleep(ACP_UNREQUESTED_CANCEL_EXIT_GRACE).pipe(
                      Effect.andThen(
                        Effect.suspend(() =>
                          context.finalized || context.backgroundFinalizeGeneration !== generation
                            ? Effect.void
                            : finalizeTurn(context, status),
                        ),
                      ),
                      Effect.forkIn(sessionScope),
                      Effect.asVoid,
                    );
                    return;
                  }
                  yield* finalizeTurn(context, status, undefined, {
                    budgetDeadline: settleDeadline,
                    ...(context.providerRetry?.confirmOnOutcome === true && !confirmedProgress
                      ? { providerRetryUnconfirmed: true }
                      : {}),
                  });
                }),
              ).pipe(
                Effect.andThen(() => options.testHooks?.afterPromptCallback?.() ?? Effect.void),
                Effect.asVoid,
              ),
            ),
            Effect.catchCause((cause) =>
              Deferred.succeed(settle.ownWireSettled, undefined).pipe(
                Effect.andThen(
                  runRuntimeCallbackAtGeneration(
                    settle.generation,
                    Effect.gen(function* () {
                      rollbackOfferedAppContext();
                      if (
                        !context.finalized &&
                        context.failedPreSteerPrompt?.sequence === sequence &&
                        context.failedPreSteerPrompt.wireSettled !== null
                      ) {
                        yield* clearFailedPreSteerPrompt(context);
                      }
                      if (context.finalized || superseded()) return;
                      const failSettleDeadline =
                        (yield* Clock.currentTimeMillis) +
                        Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
                      const remainingFailSettleBudget = Effect.map(
                        Clock.currentTimeMillis,
                        (now) => {
                          const remaining = failSettleDeadline - now;
                          return remaining > 0 ? Duration.millis(remaining) : undefined;
                        },
                      );
                      if (context.pendingAmbiguousPreAttachWake.length > 0) {
                        const resolveBudget = yield* remainingFailSettleBudget;
                        if (resolveBudget !== undefined) {
                          yield* resolvePendingAmbiguousPreAttachWake(
                            context,
                            Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                            { remainingBudget: remainingFailSettleBudget },
                          );
                        }
                        if (context.finalized || superseded()) return;
                      }
                      const error = Cause.findError(cause);
                      // Native close rejects prompts cancelled before insertion with -32800.
                      const interrupted =
                        context.interrupted ||
                        (pendingStopCloseTurn === context &&
                          Result.isSuccess(error) &&
                          error.success._tag === "AcpRequestError" &&
                          error.success.code === -32800);
                      const failure = Cause.squash(cause);
                      // A resumed prompt stands in for an outcome failure, which always restarts.
                      if (
                        !interrupted &&
                        (context.outcomeResumed ||
                          flavor.restartRuntimeAfterPromptError?.(failure) === true)
                      ) {
                        yield* requireRuntimeRestart;
                      }
                      // An agent that answered with an error may still finish tools it started,
                      // never pending ones; any other failure means its process or pipe is gone.
                      const agentAnswered =
                        Result.isSuccess(error) && error.success._tag === "AcpRequestError";
                      if (!interrupted) {
                        yield* terminalizeOpenForegroundTools(context, "failed", {
                          unstartedOnly: agentAnswered,
                        });
                        if (!agentAnswered) {
                          yield* terminalizeOpenSubagents(context, "failed", {
                            remainingBudget: remainingFailSettleBudget,
                          });
                          yield* clearTerminatedBackgroundWork();
                        }
                      }
                      yield* finalizeTurn(
                        context,
                        interrupted ? "interrupted" : "failed",
                        flavor.promptFailure?.(failure) ??
                          makeProviderFailure({
                            cause: failure,
                            class: "provider_error",
                          }),
                        { budgetDeadline: failSettleDeadline },
                      ).pipe(
                        Effect.andThen(
                          Effect.logWarning("orchestration-v2.acp-prompt-failed", {
                            driver,
                            providerSessionId: input.providerSessionId,
                            providerThreadId: context.input.providerThread.id,
                            providerTurnId: context.providerTurnId,
                            cause,
                          }),
                        ),
                      );
                    }),
                  ),
                ),
                Effect.asVoid,
              ),
            ),
          );
        };

        const startTurnUnlocked = Effect.fn("AcpAdapterV2.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterV2TurnInput) {
            yield* awaitRuntimeTeardown();
            const existing = yield* Ref.get(activeTurn);
            if (existing !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP provider turn ${existing.providerTurnId} is still active`,
                reason: "previous_turn_active",
              });
            }
            useProviderThreadIdentity(turnInput.providerThread);
            // load/resume can invoke client methods; install the incoming policy before activation.
            latestRuntimePolicy = turnInput.runtimePolicy;
            const requestedSessionId = yield* nativeThreadId(driver, turnInput.providerThread);
            // Continuations consume existing wake traffic without re-prompting ACP.
            const isContinuationTurn =
              (postSettleContinuationEnabled || followsAgentWorkState) &&
              acpIsProviderContinuationMessage(turnInput.message);
            const turnAttachedAtStart = turnAttached;
            let turnAttachedSignaled = false;
            let turnContext: ActiveAcpTurn | null = null;
            let tookWakeBuffer = false;
            let continuationReplayCompleted = false;
            let activeReplayQueue: "beforeClose" | "afterClose" | "queuedLive" | null = null;
            const remainingBeforeClose: Array<EffectAcpSchema.SessionNotification> = [];
            const remainingAfterClose: Array<EffectAcpSchema.SessionNotification> = [];
            let remainingInferredClosed = false;
            const remainingQueuedLive: Array<{
              readonly event: ActiveAcpTurn["queuedContinuationEvents"][number];
              readonly publishedMetadata: boolean;
            }> = [];
            const adoptedPostSettleEntries: Array<
              typeof pendingPostSettleOutcomeChecks extends Set<infer Entry> ? Entry : never
            > = [];
            const applyDetachedMetadataNotification = Effect.fnUntraced(function* (
              notification: EffectAcpSchema.SessionNotification,
            ) {
              const update = notification.update;
              if (
                followsAgentWorkState &&
                notification.sessionId === (yield* Ref.get(activeSessionId))
              ) {
                if (update.sessionUpdate === "state_update") {
                  agentWork = update;
                  yield* projectExtractedContextUsage(notification, true);
                  return;
                }
                if (
                  update.sessionUpdate === "user_message" ||
                  update.sessionUpdate === "user_message_chunk"
                ) {
                  agentWork = { sessionUpdate: "state_update", state: "running" };
                  yield* projectExtractedContextUsage(notification, true);
                  return;
                }
              }
              if (update.sessionUpdate === "compaction_update" && update.status === "completed") {
                yield* invalidateCompactionContextUsageOnce(
                  notification.sessionId,
                  update.compactionId,
                  null,
                  true,
                );
                yield* projectExtractedContextUsage(notification, true);
                return;
              }
              if (
                update.sessionUpdate !== "usage_update" &&
                update.sessionUpdate !== "session_info_update"
              ) {
                return;
              }
              yield* projectExtractedContextUsage(notification, true);
              const stateEvent = parseSessionUpdateEvent(notification).events.find(
                (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
              );
              if (stateEvent === undefined) return;
              if (stateEvent._tag === "UsageUpdated") {
                yield* Ref.update(contextUsageBySessionId, (current) =>
                  new Map(current).set(notification.sessionId, stateEvent.usage),
                );
              } else {
                yield* Ref.update(nativeMetadataBySessionId, (current) =>
                  new Map(current).set(notification.sessionId, {
                    ...current.get(notification.sessionId),
                    ...stateEvent.metadata,
                  }),
                );
              }
              yield* publishProviderThreadState(notification.sessionId, null);
            });
            yield* Effect.gen(function* () {
              const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
                turnInput.threadId,
              );
              const needsSessionActivation =
                (yield* Ref.get(activeSessionId)) !== requestedSessionId || restartAfterInterrupt;
              if (needsSessionActivation) {
                const activated = yield* activateSession(requestedSessionId, turnInput.threadId);
                yield* Ref.set(activeSessionId, activated.sessionId);
                yield* Ref.set(loadingSessionId, null);
                yield* setActiveSessionSetup(activated);
                // An activation reply can lack a usable model list. After a failed configure, the
                // next send activates again instead of reusing that list.
                yield* configureSession(
                  activated,
                  turnInput.modelSelection,
                  turnInput.runtimePolicy,
                ).pipe(Effect.onError(() => Ref.set(activeSessionId, null)));
                yield* Ref.set(activeSelection, turnInput.modelSelection);
                yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
              } else {
                const configuredSelection = yield* Ref.get(activeSelection);
                const configuredInteractionMode = yield* Ref.get(activeInteractionMode);
                if (
                  configuredSelection === null ||
                  !modelSelectionsEqual(configuredSelection, turnInput.modelSelection) ||
                  configuredInteractionMode !== turnInput.runtimePolicy.interactionMode ||
                  (yield* Ref.get(configuredRuntimeMode)) !== turnInput.runtimePolicy.runtimeMode
                ) {
                  const currentSessionSetup = yield* Ref.get(activeSessionSetup);
                  if (currentSessionSetup === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `ACP session ${requestedSessionId} has no active setup metadata`,
                    });
                  }
                  yield* configureSession(
                    currentSessionSetup,
                    turnInput.modelSelection,
                    turnInput.runtimePolicy,
                  );
                  yield* Ref.set(activeSelection, turnInput.modelSelection);
                  yield* Ref.set(activeInteractionMode, turnInput.runtimePolicy.interactionMode);
                }
              }
              // Checked after activation: a loaded session advertises its own commands.
              const compactionSetup = yield* Ref.get(activeSessionSetup);
              const sessionCommandNames =
                flavor.compactViaAdvertisedCommand === true &&
                isCompactionMessage(turnInput.message)
                  ? yield* SubscriptionRef.changes(advertisedCommandNames).pipe(
                      Stream.map((names) => names.get(requestedSessionId)),
                      Stream.filter((names) => names !== undefined),
                      Stream.runHead,
                      Effect.timeoutOption(ACP_LOADED_COMMANDS_WAIT),
                      Effect.map(Option.flatten),
                    )
                  : Option.none<ReadonlySet<string>>();
              if (
                isCompactionMessage(turnInput.message) &&
                ((flavor.compactViaAdvertisedCommand === true &&
                  !Option.exists(sessionCommandNames, (names) => names.has("compact"))) ||
                  (flavor.compactSession !== undefined &&
                    (compactionSetup === null ||
                      !flavor.compactSession.supported(compactionSetup.initializeResult))))
              ) {
                return yield* new ProviderAdapter.ProviderCompactionUnsupportedError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                });
              }
              yield* validateModelSelection(turnInput.modelSelection);
              yield* Ref.set(lastTurnRoute, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              yield* Ref.set(suppressPostSettleMonitorPrompt, false);
              yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
              const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
              if (!isAppOwnedWakeTurn) {
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              }
              const { continuationWasRequested, preserveBufferedContinuation, hadDiscardedWake } =
                yield* continuationPermit.withPermit(
                  Effect.gen(function* () {
                    const wasRequested = yield* Ref.get(continuationRequested);
                    const bufferedLength =
                      (yield* Ref.get(wakeBuffer)).length +
                      (yield* Ref.get(pendingContinuationLiveEvents)).length;
                    const hasPreservedFailureOrCheck =
                      yield* hasPreservedContinuationWork(requestedSessionId);
                    const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
                      continuationRequested: wasRequested,
                      isContinuationTurn,
                      wakeBufferLength: bufferedLength,
                      hasPreservedFailureOrCheck,
                    });
                    let hadDiscardedWake = false;
                    if (
                      !isContinuationTurn &&
                      !isAppOwnedWakeTurn &&
                      !preserveBufferedContinuation
                    ) {
                      const discardedWake = yield* Ref.get(wakeBuffer);
                      const discardedLive = yield* Ref.get(pendingContinuationLiveEvents);
                      // Preserve ownership of any pending wake tools so delayed updates/chunks
                      // stay off this user turn even when the wake never offered a continuation.
                      const preservedPendingTools = new Map<string, AcpToolCallState>(
                        pendingWakeTools.get(requestedSessionId) ?? [],
                      );
                      const existingSeeds = pendingContinuationToolSeeds.get(requestedSessionId);
                      if (existingSeeds !== undefined) {
                        for (const [toolCallId, seed] of existingSeeds) {
                          preservedPendingTools.set(toolCallId, { ...seed });
                        }
                      }
                      const recordDiscardedWakeTool = (
                        notification: EffectAcpSchema.SessionNotification,
                      ) => {
                        if (notification.sessionId !== requestedSessionId) return;
                        const update = notification.update;
                        if (
                          update.sessionUpdate === "tool_call" ||
                          update.sessionUpdate === "tool_call_update"
                        ) {
                          for (const event of parseSessionUpdateEvent(notification).events) {
                            if (event._tag !== "ToolCallUpdated") continue;
                            const merged = mergeToolCallState(
                              preservedPendingTools.get(event.toolCall.toolCallId),
                              event.toolCall,
                            );
                            const normalized = flavor.normalizeToolCall?.(merged) ?? merged;
                            preservedPendingTools.set(normalized.toolCallId, normalized);
                          }
                        } else if (update.sessionUpdate === "tool_call_content_chunk") {
                          const existingTool = preservedPendingTools.get(update.toolCallId);
                          if (existingTool !== undefined) {
                            preservedPendingTools.set(
                              update.toolCallId,
                              applyToolContentChunkToState(existingTool, update),
                            );
                          }
                        }
                      };
                      for (const notification of discardedWake) {
                        recordDiscardedWakeTool(notification);
                      }
                      for (const item of discardedLive) {
                        if (item.event._tag === "notification") {
                          recordDiscardedWakeTool(item.event.notification);
                        }
                      }
                      for (const [toolCallId, tool] of preservedPendingTools) {
                        if (tool.status === "completed" || tool.status === "failed") {
                          preservedPendingTools.delete(toolCallId);
                        }
                      }
                      hadDiscardedWake =
                        bufferedLength > 0 || pendingPostSettleOutcomeChecks.size > 0;
                      yield* Ref.set(wakeBuffer, []);
                      yield* Ref.set(inferredWakeClosed, null);
                      yield* Ref.set(wakeReports, noWakeReports);
                      yield* resetBufferedWakeState;
                      if (preservedPendingTools.size > 0) {
                        pendingWakeTools.set(requestedSessionId, preservedPendingTools);
                      }
                    }
                    if (preserveBufferedContinuation) {
                      return {
                        continuationWasRequested: wasRequested,
                        preserveBufferedContinuation,
                        hadDiscardedWake,
                      };
                    }
                    yield* Ref.update(continuationGeneration, (value) => value + 1);
                    yield* Ref.set(continuationRequested, false);
                    return {
                      continuationWasRequested: wasRequested,
                      preserveBufferedContinuation,
                      hadDiscardedWake,
                    };
                  }),
                );
              const promptParts = isContinuationTurn
                ? null
                : yield* resolvePromptParts(turnInput, requestedSessionId);
              const startedAt = yield* DateTime.now;
              const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
              const providerTurnId = deriveProviderTurnId(nativeTurnId);
              const completed = yield* Deferred.make<void, never>();
              const promptWireSettled = yield* Deferred.make<void, never>();
              const promptDispatched = yield* Deferred.make<void, never>();
              const promptStarted = yield* Deferred.make<void, never>();
              const wakeReplayCompleted = yield* Deferred.make<void, never>();
              if (!isContinuationTurn) {
                yield* Deferred.succeed(wakeReplayCompleted, undefined);
              }
              const rememberedContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
                requestedSessionId,
              );
              const rememberedNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
                requestedSessionId,
              );
              const initialNativeMetadata =
                rememberedNativeMetadata === undefined
                  ? (turnInput.providerThread.nativeMetadata ?? null)
                  : {
                      ...turnInput.providerThread.nativeMetadata,
                      ...rememberedNativeMetadata,
                    };
              if (initialNativeMetadata !== null) {
                yield* Ref.update(nativeMetadataBySessionId, (current) =>
                  new Map(current).set(requestedSessionId, initialNativeMetadata),
                );
              }
              const context: ActiveAcpTurn = {
                input: turnInput,
                isContinuationTurn,
                providerTurnId,
                nativeThreadId: requestedSessionId,
                nativeTurnId,
                startedAt,
                completed,
                itemOrdinals: new Map(),
                outgoingPrompt:
                  (yield* Ref.get(activeSessionSetup))?.initializeResult.protocolVersion === 2
                    ? promptParts?.prompt
                    : undefined,
                appContextOffered:
                  promptParts !== null &&
                  promptParts.appContextEntries.length > 0 &&
                  (yield* Ref.get(compactionMarkers)).get(requestedSessionId) ===
                    promptParts.compactionMarker
                    ? mergeAcpAppContext(
                        (yield* Ref.get(deliveredAppContext)).get(requestedSessionId),
                        promptParts.appContextEntries,
                      )
                    : undefined,
                appContextCommittedSequence: new Map(),
                appContextSequence: 0,
                user: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
                assistant: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
                reasoning: { current: null, nextSegment: 0, closedNamedSegments: new Map() },
                closingAssistantSegments: [],
                contextUsage:
                  rememberedContextUsage !== undefined
                    ? rememberedContextUsage
                    : (turnInput.providerThread.contextUsage ?? null),
                nativeMetadata: initialNativeMetadata,
                tools: new Map(),
                claimedToolResults: new Map(),
                recoveredImageChars: 0,
                drainedToolResultKeys: new Set(),
                blockedInputRecoveryKeys: new Set(),
                attemptedInputRecoveryKeys: new Set(),
                stoppedToolCallIds: new Set(),
                toolUpdatesSkipped: new Map(),
                toolStartedAt: new Map(),
                subagents: new Map(),
                subagentsBySessionId: new Map(),
                pendingSubagentNotifications: new Map(),
                toolCallIdsByBackgroundTaskId: new Map(),
                backgroundCommands: new Map(),
                persistentBackgroundTaskIds: new Set(),
                unawaitedToolCallIds: new Set(),
                awaitingBackgroundHydration: new Set(),
                pendingInjectedReport: new Set(),
                earlyInjectedReportObserved: false,
                plans: new Map(),
                interrupted: false,
                finalized: false,
                finalizedStatus: null,
                promptSettled: false,
                promptSettledStatus: null,
                workAccepted: false,
                promptWireSettled,
                promptDispatched,
                foregroundIdle: yield* Deferred.make<void>(),
                promptSequence: 0,
                outcomeResumed: false,
                outcomeRetryPendingSequence: null,
                outcomeRetryFiber: undefined,
                promptSentAt: null,
                promptStarted,
                promptUsage: undefined,
                backgroundFinalizeGeneration: 0,
                replyOpen: false,
                nativePromptId: undefined,
                lastProgressAt: 0,
                inactivityWatchdog: undefined,
                inactivityOutcomeCheck: undefined,
                turnOutcomeCheck: undefined,
                steerBoundary: flavor.promptSteerBoundary?.(),
                pendingPromptSteers: [],
                completedPreSteerReply: null,
                latestOutcomeCheck: undefined,
                capturedWakeFailure: undefined,
                capturedWakeFailureTentative: false,
                capturedWakeFailureOwnershipCheck: undefined,
                failedPreSteerPrompt: null,
                tentativeFailedReplyClosed: false,
                currentPromptWireSettled: null,
                lastCheckedOutcomeFailure: undefined,
                pendingUsageOutcomeChecks: new Set(),
                usageUpdateBeforeSettle: false,
                pendingUserSteers: 0,
                pendingUserSteersDrained: null,
                usageUpdateCount: 0,
                promptAcceptingOutput: isContinuationTurn,
                preAttachWakeReplyOpen: false,
                preAttachWakeAssistantMessageId: undefined,
                preAttachWakeThoughtMessageId: undefined,
                preAttachWakeOutcomeCheck: undefined,
                preAttachWakeGeneration: (yield* Ref.get(bufferedWakeState)).generation,
                hadPreAttachWake: false,
                lateWakeErrorBoundary: undefined,
                lateWakeTurnEvidenceBoundary: undefined,
                pendingAmbiguousPreAttachWake: [],
                ambiguousPreAttachWakeRecheckFiber: undefined,
                awaitingWakeReplay: isContinuationTurn,
                wakeReplayCompleted,
                queuedContinuationEvents: [],
                hasSteeredPrompt: false,
                hasReplacementPrompt: false,
                promptCountBaseline: undefined,
                countFromSessionStart: false,
                sentPromptCount: 0,
                unanchoredPromptTexts: [],
                adoptedPendingWakeToolIds: new Set(),
              };
              turnContext = context;
              const previousOutcomeCheck = yield* Ref.get(postSettleOutcomeCheck);
              let checkPromptOutcome: AcpPromptOutcomeCheck | undefined = undefined;
              const awaitedPostSettleEntries = new Set<{
                readonly check: AcpPromptOutcomeCheck;
                readonly outcome: Deferred.Deferred<
                  AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
                  never
                >;
              }>();
              const snapshotBufferedWakeFailure = Effect.fnUntraced(function* (
                remainingBudget?: Effect.Effect<Duration.Duration | undefined>,
                snapshotOptions?: {
                  readonly skipPendingDrain?: boolean;
                  readonly reservedForWatch?: () => boolean;
                },
              ): Effect.fn.Return<AcpPromptOutcomeFailure | undefined> {
                let newlyRecordedFailure: AcpPromptOutcomeFailure | undefined = undefined;
                const isReservedForWatch = () => snapshotOptions?.reservedForWatch?.() === true;
                const snapshotGeneration = (yield* Ref.get(bufferedWakeState)).generation;
                if (
                  snapshotOptions?.skipPendingDrain !== true &&
                  previousOutcomeCheck !== null &&
                  previousOutcomeCheck.sessionId === requestedSessionId
                ) {
                  for (const entry of Array.from(pendingPostSettleOutcomeChecks)) {
                    if (
                      entry.retired ||
                      entry.wakeGeneration !== snapshotGeneration ||
                      entry.check !== previousOutcomeCheck.check ||
                      awaitedPostSettleEntries.has(entry)
                    ) {
                      continue;
                    }
                    const reservedForWatch = isReservedForWatch();
                    const entryBudget =
                      remainingBudget === undefined ? undefined : yield* remainingBudget;
                    if (remainingBudget !== undefined && entryBudget === undefined) {
                      break;
                    }
                    const awaitedOption =
                      entryBudget === undefined
                        ? Option.some(yield* Deferred.await(entry.outcome))
                        : yield* Deferred.await(entry.outcome).pipe(
                            Effect.timeoutOption(entryBudget),
                          );
                    if (Option.isSome(awaitedOption) || !reservedForWatch) {
                      awaitedPostSettleEntries.add(entry);
                    }
                    const awaited = Option.getOrUndefined(awaitedOption);
                    if (
                      awaited !== undefined &&
                      awaited !== "completed" &&
                      awaited !== "inconclusive"
                    ) {
                      const nonResumable = stripOutcomeResumeWith(awaited);
                      const entryPreReplacementOwnership =
                        entry.check.errorOwnedAfterOwnUserInput === true &&
                        entry.check.ownUserInputIndex !== undefined &&
                        entry.observedOwnUserInputIndex === undefined &&
                        nonResumable.evidenceId !== undefined;
                      const recorded = yield* recordBufferedWakeFailure(
                        requestedSessionId,
                        nonResumable,
                        {
                          expectedGeneration: snapshotGeneration,
                          ...(entryPreReplacementOwnership
                            ? { tentative: true, ownUserInputCheck: entry.check }
                            : {}),
                        },
                      );
                      if (recorded !== undefined) {
                        newlyRecordedFailure = recorded;
                      }
                    }
                  }
                }
                const existingBufferedFailure = (yield* Ref.get(bufferedWakeState)).failure;
                if (
                  existingBufferedFailure !== null &&
                  existingBufferedFailure.sessionId === requestedSessionId &&
                  existingBufferedFailure.tentative !== true
                ) {
                  if (existingBufferedFailure.failure.resumeWith !== undefined) {
                    yield* Ref.update(bufferedWakeState, (current) =>
                      current.failure === existingBufferedFailure
                        ? {
                            ...current,
                            failure: {
                              sessionId: existingBufferedFailure.sessionId,
                              failure: stripOutcomeResumeWith(existingBufferedFailure.failure),
                            },
                          }
                        : current,
                    );
                  }
                  return newlyRecordedFailure;
                }
                const revalidateBufferedFailureOwnership = Effect.fnUntraced(function* (
                  bufferedEntry: NonNullable<typeof existingBufferedFailure>,
                  observedFromPrimaryCheck?: number,
                  primaryCheck?: AcpPromptOutcomeCheck,
                ) {
                  if (
                    bufferedEntry.tentative !== true ||
                    bufferedEntry.ownUserInputCheck?.ownUserInputIndex === undefined ||
                    bufferedEntry.failure.evidenceId === undefined
                  ) {
                    return false;
                  }
                  const sameAsPrimary = sameOutcomeCheckIdentity(
                    bufferedEntry.ownUserInputCheck,
                    primaryCheck,
                  );
                  let ownUserInputIdx = sameAsPrimary ? observedFromPrimaryCheck : undefined;
                  if (ownUserInputIdx === undefined) {
                    const ownBudget =
                      remainingBudget === undefined ? undefined : yield* remainingBudget;
                    if (remainingBudget !== undefined && ownBudget === undefined) {
                      return false;
                    }
                    const ownEffect = bufferedEntry.ownUserInputCheck.ownUserInputIndex();
                    ownUserInputIdx = yield* Effect.interruptible(
                      ownBudget === undefined
                        ? ownEffect
                        : ownEffect.pipe(Effect.timeout(ownBudget)),
                    ).pipe(Effect.catchCause(() => Effect.undefined));
                  }
                  if (
                    ownUserInputIdx === undefined ||
                    bufferedEntry.failure.evidenceId > ownUserInputIdx
                  ) {
                    return false;
                  }
                  let replacementFailure: AcpPromptOutcomeFailure | undefined = undefined;
                  if (!sameAsPrimary) {
                    const recheckBudget =
                      remainingBudget === undefined ? undefined : yield* remainingBudget;
                    if (remainingBudget === undefined || recheckBudget !== undefined) {
                      const rechecked = yield* checkTurnOutcomeResult(
                        context,
                        bufferedEntry.ownUserInputCheck,
                        {
                          reportProgress: true,
                          ...(recheckBudget === undefined ? {} : { timeout: recheckBudget }),
                        },
                      );
                      if (
                        rechecked !== undefined &&
                        rechecked !== "completed" &&
                        (rechecked.evidenceId === undefined ||
                          rechecked.evidenceId > ownUserInputIdx)
                      ) {
                        replacementFailure = stripOutcomeResumeWith(rechecked);
                      }
                    }
                  }
                  yield* Ref.update(bufferedWakeState, (current) =>
                    current.generation === snapshotGeneration && current.failure === bufferedEntry
                      ? {
                          ...current,
                          failure:
                            replacementFailure === undefined
                              ? null
                              : {
                                  sessionId: bufferedEntry.sessionId,
                                  failure: replacementFailure,
                                },
                        }
                      : current,
                  );
                  if (replacementFailure !== undefined) {
                    newlyRecordedFailure = replacementFailure;
                  }
                  return true;
                });
                if (
                  previousOutcomeCheck === null ||
                  previousOutcomeCheck.sessionId !== requestedSessionId
                ) {
                  if (
                    existingBufferedFailure !== null &&
                    existingBufferedFailure.sessionId === requestedSessionId
                  ) {
                    const revalidated =
                      yield* revalidateBufferedFailureOwnership(existingBufferedFailure);
                    if (!revalidated && existingBufferedFailure.failure.resumeWith !== undefined) {
                      yield* Ref.update(bufferedWakeState, (current) =>
                        current.failure === existingBufferedFailure
                          ? {
                              ...current,
                              failure: {
                                ...existingBufferedFailure,
                                failure: stripOutcomeResumeWith(existingBufferedFailure.failure),
                              },
                            }
                          : current,
                      );
                    }
                  }
                  return newlyRecordedFailure;
                }
                const reservedForWatch = isReservedForWatch();
                const checkBudget =
                  remainingBudget === undefined ? undefined : yield* remainingBudget;
                if (remainingBudget !== undefined && checkBudget === undefined) {
                  if (
                    !reservedForWatch &&
                    existingBufferedFailure?.tentative === true &&
                    existingBufferedFailure.ownUserInputCheck === undefined
                  ) {
                    yield* Ref.update(bufferedWakeState, (current) =>
                      current.failure === existingBufferedFailure
                        ? {
                            ...current,
                            failure: {
                              sessionId: existingBufferedFailure.sessionId,
                              failure: stripOutcomeResumeWith(existingBufferedFailure.failure),
                            },
                          }
                        : current,
                    );
                  }
                  return newlyRecordedFailure;
                }
                let snapshotStepBound: number | undefined = undefined;
                let snapshotOwnUserInputIndex: number | undefined = undefined;
                const outcome = yield* checkTurnOutcomeResult(context, previousOutcomeCheck.check, {
                  reportProgress: true,
                  onStepBound: (stepIndex) => {
                    snapshotStepBound =
                      snapshotStepBound === undefined
                        ? stepIndex
                        : Math.max(snapshotStepBound, stepIndex);
                  },
                  onOwnUserInputIndex: (stepIndex) => {
                    snapshotOwnUserInputIndex = stepIndex;
                  },
                  ...(checkBudget === undefined ? {} : { timeout: checkBudget }),
                });
                if (snapshotStepBound !== undefined) {
                  yield* recordBufferedWakeStepBound(
                    requestedSessionId,
                    snapshotStepBound,
                    snapshotGeneration,
                  );
                }
                if (outcome === "completed") {
                  if (existingBufferedFailure?.tentative === true) {
                    yield* Ref.update(bufferedWakeState, (current) =>
                      current.generation === snapshotGeneration &&
                      current.failure === existingBufferedFailure
                        ? { ...current, failure: null }
                        : current,
                    );
                  }
                  return newlyRecordedFailure;
                }
                if (outcome !== undefined) {
                  const nonResumable = stripOutcomeResumeWith(outcome);
                  const snapshotPreReplacementOwnership =
                    previousOutcomeCheck.check.errorOwnedAfterOwnUserInput === true &&
                    previousOutcomeCheck.check.ownUserInputIndex !== undefined &&
                    snapshotOwnUserInputIndex === undefined &&
                    nonResumable.evidenceId !== undefined;
                  // Historical wake failure predates this turn; do not auto-steer "continue" against it.
                  return yield* Ref.modify(bufferedWakeState, (state) => {
                    if (state.generation !== snapshotGeneration) {
                      return [undefined, state] as const;
                    }
                    const current = state.failure;
                    const shouldReplace =
                      current === null ||
                      current.sessionId !== requestedSessionId ||
                      current.tentative === true ||
                      (!snapshotPreReplacementOwnership &&
                        nonResumable.evidenceId !== undefined &&
                        (current.failure.evidenceId === undefined ||
                          nonResumable.evidenceId > current.failure.evidenceId));
                    if (shouldReplace) {
                      return [
                        nonResumable,
                        {
                          ...state,
                          failure: {
                            sessionId: requestedSessionId,
                            failure: nonResumable,
                            ...(snapshotPreReplacementOwnership
                              ? { tentative: true, ownUserInputCheck: previousOutcomeCheck.check }
                              : {}),
                          },
                        },
                      ] as const;
                    }
                    const strippedCurrent = stripOutcomeResumeWith(current.failure);
                    return [
                      strippedCurrent,
                      strippedCurrent === current.failure
                        ? state
                        : {
                            ...state,
                            failure: {
                              ...current,
                              failure: strippedCurrent,
                            },
                          },
                    ] as const;
                  });
                }
                if (
                  existingBufferedFailure !== null &&
                  existingBufferedFailure.sessionId === requestedSessionId &&
                  existingBufferedFailure.tentative === true &&
                  existingBufferedFailure.ownUserInputCheck !== undefined
                ) {
                  yield* revalidateBufferedFailureOwnership(
                    existingBufferedFailure,
                    snapshotOwnUserInputIndex,
                    previousOutcomeCheck.check,
                  );
                } else if (
                  !reservedForWatch &&
                  existingBufferedFailure?.tentative === true &&
                  existingBufferedFailure.ownUserInputCheck === undefined
                ) {
                  yield* Ref.update(bufferedWakeState, (current) =>
                    current.generation === snapshotGeneration &&
                    current.failure === existingBufferedFailure
                      ? {
                          ...current,
                          failure: {
                            sessionId: existingBufferedFailure.sessionId,
                            failure: stripOutcomeResumeWith(existingBufferedFailure.failure),
                          },
                        }
                      : current,
                  );
                }
                return newlyRecordedFailure;
              });
              const preserveUnsettledPostSettleChecks = Effect.fnUntraced(function* (
                upperBoundCheck: AcpPromptOutcomeCheck | undefined,
              ) {
                yield* Ref.set(postSettleOutcomeCheck, null);
                const currentWakeGeneration = (yield* Ref.get(bufferedWakeState)).generation;
                for (const entry of Array.from(pendingPostSettleOutcomeChecks)) {
                  if (
                    !entry.retired &&
                    entry.wakeGeneration === currentWakeGeneration &&
                    entry.sessionId === requestedSessionId &&
                    ((previousOutcomeCheck !== null &&
                      entry.check === previousOutcomeCheck.check) ||
                      entry.preserveForContinuation)
                  ) {
                    if (entry.stepBound !== undefined) {
                      yield* recordBufferedWakeStepBound(
                        requestedSessionId,
                        entry.stepBound,
                        currentWakeGeneration,
                      );
                    }
                    const polled = yield* Deferred.poll(entry.outcome);
                    if (Option.isSome(polled)) {
                      const resolved = yield* polled.value;
                      if (
                        resolved !== undefined &&
                        resolved !== "completed" &&
                        resolved !== "inconclusive"
                      ) {
                        const nonResumable = stripOutcomeResumeWith(resolved);
                        const entryPreReplacementOwnership =
                          entry.check.errorOwnedAfterOwnUserInput === true &&
                          entry.check.ownUserInputIndex !== undefined &&
                          entry.observedOwnUserInputIndex === undefined &&
                          nonResumable.evidenceId !== undefined;
                        yield* recordBufferedWakeFailure(requestedSessionId, nonResumable, {
                          expectedGeneration: currentWakeGeneration,
                          ...(entryPreReplacementOwnership
                            ? { tentative: true, ownUserInputCheck: entry.check }
                            : {}),
                        });
                      }
                      pendingPostSettleOutcomeChecks.delete(entry);
                    } else {
                      // Keep still-running wake checks owned by the queued continuation even if
                      // this turn's admission budget expired before they finished.
                      entry.preserveForContinuation = true;
                      entry.upperBoundCheck ??= upperBoundCheck;
                    }
                    continue;
                  }
                  entry.retired = true;
                  entry.preserveForContinuation = false;
                  pendingPostSettleOutcomeChecks.delete(entry);
                }
                yield* Ref.update(bufferedWakeState, (state) => {
                  if (state.failure === null || state.failure.sessionId !== requestedSessionId) {
                    return state;
                  }
                  const strippedFailure = stripOutcomeResumeWith(state.failure.failure);
                  if (
                    strippedFailure === state.failure.failure &&
                    state.failure.ownUserInputCheck === undefined
                  ) {
                    return state;
                  }
                  const { ownUserInputCheck: _droppedOwnUserInputCheck, ...remainingFailure } =
                    state.failure;
                  return {
                    ...state,
                    failure: {
                      ...remainingFailure,
                      failure: strippedFailure,
                    },
                  };
                });
              });
              // Transfer carryover ownership inside runtimeCallbackPermit alongside activeTurn so
              // subagent completions arriving during async baseline capture never lose their owner.
              const attachContextWithCarryover = Effect.gen(function* () {
                const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
                let matchedCarryover: ReadonlyArray<ActiveAcpSubagent> = [];
                let staleCarryover: ReadonlyArray<ActiveAcpSubagent> = [];
                if (carryover !== null && carryover.sessionId === requestedSessionId) {
                  matchedCarryover = carryover.subagents;
                  for (const subagent of carryover.subagents) {
                    const nativeId = subagent.task.nativeTaskRef?.nativeId ?? null;
                    if (nativeId !== null) {
                      context.subagents.set(nativeId, subagent);
                    }
                    if (subagent.childSessionId !== null) {
                      context.subagentsBySessionId.set(subagent.childSessionId, subagent);
                    }
                  }
                } else if (carryover !== null) {
                  staleCarryover = carryover.subagents;
                }
                const latestContextUsage = (yield* Ref.get(contextUsageBySessionId)).get(
                  requestedSessionId,
                );
                if (latestContextUsage !== undefined) {
                  context.contextUsage = latestContextUsage;
                }
                const latestNativeMetadata = (yield* Ref.get(nativeMetadataBySessionId)).get(
                  requestedSessionId,
                );
                if (latestNativeMetadata !== undefined) {
                  context.nativeMetadata = latestNativeMetadata;
                }
                if (!isContinuationTurn) {
                  const previousPromptCountAnchor = yield* Ref.getAndSet(
                    postSettlePromptCountAnchor,
                    null,
                  );
                  const wasFreshUnstartedSession = yield* Ref.modify(
                    freshUnstartedSessionId,
                    (current) =>
                      [
                        current === requestedSessionId,
                        current === requestedSessionId ? null : current,
                      ] as const,
                  );
                  if (flavor.watchPromptOutcome !== undefined) {
                    if (
                      context.turnOutcomeCheck !== undefined &&
                      context.turnOutcomeCheck.baselineUnavailable !== true
                    ) {
                      context.promptCountBaseline = unwrapOutcomeCheck(context.turnOutcomeCheck);
                      context.countFromSessionStart = false;
                      context.sentPromptCount = 1;
                    } else if (wasFreshUnstartedSession) {
                      context.promptCountBaseline = undefined;
                      context.countFromSessionStart = true;
                      context.sentPromptCount = 1;
                    } else if (
                      previousPromptCountAnchor !== null &&
                      previousPromptCountAnchor.sessionId === requestedSessionId &&
                      (previousPromptCountAnchor.baseline !== undefined ||
                        previousPromptCountAnchor.countFromSessionStart)
                    ) {
                      context.promptCountBaseline = previousPromptCountAnchor.baseline;
                      context.countFromSessionStart =
                        previousPromptCountAnchor.countFromSessionStart;
                      context.sentPromptCount = previousPromptCountAnchor.sentPromptCount + 1;
                      context.unanchoredPromptTexts.push(
                        ...previousPromptCountAnchor.unanchoredPromptTexts,
                      );
                    } else if (
                      previousOutcomeCheck !== null &&
                      previousOutcomeCheck.sessionId === requestedSessionId &&
                      previousOutcomeCheck.check.baselineUnavailable !== true &&
                      previousOutcomeCheck.check.freshPostSettle === true
                    ) {
                      context.promptCountBaseline = unwrapOutcomeCheck(previousOutcomeCheck.check);
                      context.countFromSessionStart = false;
                      context.sentPromptCount = 1;
                    } else {
                      context.unanchoredPromptTexts.push(
                        unanchoredPromptTextNeedle(turnInput.message.text),
                      );
                    }
                  }
                }
                yield* Ref.set(activeTurn, context);
                yield* Ref.set(stoppedRunQuarantine, false);
                return { matchedCarryover, staleCarryover } as const;
              });
              let carryoverTransfer: {
                readonly matchedCarryover: ReadonlyArray<ActiveAcpSubagent>;
                readonly staleCarryover: ReadonlyArray<ActiveAcpSubagent>;
              } = { matchedCarryover: [], staleCarryover: [] };
              // Capture the new turn's baseline before exposing activeTurn so wakes arriving mid-read
              // stay in wakeBuffer and are covered by previousOutcomeCheck instead of leaking into this turn.
              if (isContinuationTurn) {
                const usablePreviousCheck =
                  previousOutcomeCheck !== null &&
                  previousOutcomeCheck.sessionId === requestedSessionId &&
                  previousOutcomeCheck.check.baselineUnavailable !== true
                    ? previousOutcomeCheck.check
                    : undefined;
                const freshContinuationWatch =
                  usablePreviousCheck !== undefined
                    ? undefined
                    : yield* watchPromptOutcomeBounded(requestedSessionId);
                const liveContinuationOutcomeCheck =
                  usablePreviousCheck ??
                  preferUsableOutcomeCheck(
                    previousOutcomeCheck !== null &&
                      previousOutcomeCheck.sessionId === requestedSessionId
                      ? previousOutcomeCheck.check
                      : undefined,
                    freshContinuationWatch !== undefined &&
                      freshContinuationWatch.baselineUnavailable !== true
                      ? markFreshPostSettleOutcomeCheck(freshContinuationWatch)
                      : freshContinuationWatch,
                  );
                context.turnOutcomeCheck = turnStartOutcomeCheck(
                  undefined,
                  liveContinuationOutcomeCheck,
                );
                context.latestOutcomeCheck = liveContinuationOutcomeCheck;
                carryoverTransfer = yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    yield* Ref.set(postSettleOutcomeCheck, null);
                    const previousPromptCountAnchor = yield* Ref.getAndSet(
                      postSettlePromptCountAnchor,
                      null,
                    );
                    if (
                      previousPromptCountAnchor !== null &&
                      previousPromptCountAnchor.sessionId === requestedSessionId
                    ) {
                      context.promptCountBaseline = previousPromptCountAnchor.baseline;
                      context.countFromSessionStart =
                        previousPromptCountAnchor.countFromSessionStart;
                      context.sentPromptCount = previousPromptCountAnchor.sentPromptCount;
                      context.unanchoredPromptTexts.push(
                        ...previousPromptCountAnchor.unanchoredPromptTexts,
                      );
                    }
                    const { generation: consumedGeneration, failure: capturedWakeFailure } =
                      yield* consumeBufferedWakeFailure;
                    if (
                      capturedWakeFailure !== null &&
                      capturedWakeFailure.sessionId === requestedSessionId
                    ) {
                      context.capturedWakeFailure = capturedWakeFailure.failure;
                      context.capturedWakeFailureTentative = capturedWakeFailure.tentative === true;
                      context.capturedWakeFailureOwnershipCheck =
                        capturedWakeFailure.ownUserInputCheck;
                    }
                    for (const entry of Array.from(pendingPostSettleOutcomeChecks)) {
                      if (
                        !entry.retired &&
                        entry.wakeGeneration === consumedGeneration &&
                        (sameOutcomeCheckIdentity(entry.check, context.latestOutcomeCheck) ||
                          (entry.preserveForContinuation && entry.sessionId === requestedSessionId))
                      ) {
                        const polled = yield* Deferred.poll(entry.outcome);
                        if (Option.isSome(polled)) {
                          const resolved = yield* polled.value;
                          if (
                            resolved !== undefined &&
                            resolved !== "completed" &&
                            resolved !== "inconclusive" &&
                            (context.capturedWakeFailure === undefined ||
                              context.capturedWakeFailureTentative)
                          ) {
                            const recordedFailure = entry.preserveForContinuation
                              ? stripOutcomeResumeWith(resolved)
                              : resolved;
                            const entryPreReplacementOwnership =
                              entry.check.errorOwnedAfterOwnUserInput === true &&
                              entry.check.ownUserInputIndex !== undefined &&
                              entry.observedOwnUserInputIndex === undefined &&
                              recordedFailure.evidenceId !== undefined;
                            context.capturedWakeFailure = recordedFailure;
                            context.capturedWakeFailureTentative = entryPreReplacementOwnership;
                            context.capturedWakeFailureOwnershipCheck = entryPreReplacementOwnership
                              ? entry.check
                              : undefined;
                          }
                        } else {
                          entry.attachedTo = context.pendingUsageOutcomeChecks;
                          entry.attachedTurn = context;
                          entry.attachedPromptSequence = context.promptSequence;
                          context.pendingUsageOutcomeChecks.add(entry);
                          adoptedPostSettleEntries.push(entry);
                        }
                      } else {
                        entry.retired = true;
                        entry.preserveForContinuation = false;
                      }
                      pendingPostSettleOutcomeChecks.delete(entry);
                    }
                    const seededTools = pendingContinuationToolSeeds.get(requestedSessionId);
                    if (seededTools !== undefined) {
                      pendingContinuationToolSeeds.delete(requestedSessionId);
                      const sessionPending = pendingWakeTools.get(requestedSessionId);
                      for (const [toolCallId, seed] of seededTools) {
                        context.tools.set(toolCallId, { ...seed });
                        sessionPending?.delete(toolCallId);
                        if (seed.status !== "completed" && seed.status !== "failed") {
                          context.adoptedPendingWakeToolIds.add(toolCallId);
                        }
                      }
                      if (sessionPending !== undefined && sessionPending.size === 0) {
                        pendingWakeTools.delete(requestedSessionId);
                      }
                    }
                    return yield* attachContextWithCarryover;
                  }),
                );
              } else {
                if (
                  previousOutcomeCheck !== null &&
                  previousOutcomeCheck.sessionId === requestedSessionId
                ) {
                  context.preAttachWakeOutcomeCheck = previousOutcomeCheck.check;
                }
                const maxOptimisticAttachAttempts = 3;
                const handoffDeadline =
                  (yield* Clock.currentTimeMillis) +
                  Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
                const remainingHandoffBudget = Effect.map(Clock.currentTimeMillis, (now) => {
                  const remaining = handoffDeadline - now;
                  return remaining > 0 ? Duration.millis(remaining) : undefined;
                });
                const needsHandoffWatchReserve = () =>
                  flavor.watchPromptOutcome !== undefined &&
                  (checkPromptOutcome === undefined ||
                    checkPromptOutcome.baselineUnavailable === true);
                const remainingPreWatchHandoffBudget = Effect.map(
                  Clock.currentTimeMillis,
                  (now) => {
                    const reserve = needsHandoffWatchReserve()
                      ? WATCH_BASELINE_BUDGET_RESERVE_MS
                      : 0;
                    const remaining = handoffDeadline - reserve - now;
                    return remaining > 0 ? Duration.millis(remaining) : undefined;
                  },
                );
                let lastReconciledWakeFailure: AcpPromptOutcomeFailure | undefined = undefined;
                const readBufferedSessionFailure = Effect.map(
                  Ref.get(bufferedWakeState),
                  ({ failure: buffered }) =>
                    buffered !== null && buffered.sessionId === requestedSessionId
                      ? buffered.failure
                      : undefined,
                );
                const applyWakeEvidenceBound = (failure: AcpPromptOutcomeFailure | undefined) => {
                  if (checkPromptOutcome !== undefined && failure?.evidenceId !== undefined) {
                    checkPromptOutcome = boundOutcomeCheck(checkPromptOutcome, failure.evidenceId, {
                      excludePriorTurnEvidence: true,
                    });
                  }
                };
                const reconcileWakeFailureAfterBaseline = Effect.fnUntraced(
                  function* (reconcileOptions?: { readonly skipPendingDrain?: boolean }) {
                    const newWakeFailure = yield* snapshotBufferedWakeFailure(
                      remainingHandoffBudget,
                      reconcileOptions,
                    );
                    const publishedWakeFailure = yield* readBufferedSessionFailure;
                    const unreconciledFailure =
                      newWakeFailure ??
                      (publishedWakeFailure !== undefined &&
                      publishedWakeFailure !== lastReconciledWakeFailure
                        ? publishedWakeFailure
                        : undefined);
                    if (unreconciledFailure === undefined) return;
                    const refreshBudget = yield* remainingHandoffBudget;
                    if (refreshBudget !== undefined) {
                      const refreshed = yield* watchPromptOutcomeBounded(
                        requestedSessionId,
                        undefined,
                        refreshBudget,
                      );
                      checkPromptOutcome = preferUsableOutcomeCheck(checkPromptOutcome, refreshed);
                    }
                    applyWakeEvidenceBound(unreconciledFailure);
                    lastReconciledWakeFailure = unreconciledFailure;
                  },
                );
                let attached = false;
                for (let attempt = 0; attempt < maxOptimisticAttachAttempts; attempt += 1) {
                  const wakeStateBefore = yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      const currentGeneration = (yield* Ref.get(bufferedWakeState)).generation;
                      const bufferedCount = yield* bufferedWakeCount;
                      const hasUnawaitedChecks = Array.from(pendingPostSettleOutcomeChecks).some(
                        (entry) =>
                          !entry.retired &&
                          entry.wakeGeneration === currentGeneration &&
                          previousOutcomeCheck !== null &&
                          entry.check === previousOutcomeCheck.check &&
                          !awaitedPostSettleEntries.has(entry),
                      );
                      return { bufferedCount, hasUnawaitedChecks };
                    }),
                  );
                  const hasBufferedWake =
                    preserveBufferedContinuation ||
                    wakeStateBefore.bufferedCount > 0 ||
                    wakeStateBefore.hasUnawaitedChecks;
                  if (hasBufferedWake || (yield* Ref.get(bufferedWakeState)).failure !== null) {
                    yield* snapshotBufferedWakeFailure(remainingPreWatchHandoffBudget, {
                      reservedForWatch: needsHandoffWatchReserve,
                    });
                  }
                  const bufferedBeforeWatch = yield* readBufferedSessionFailure;
                  const watchBudget = yield* remainingHandoffBudget;
                  if (watchBudget !== undefined) {
                    const candidateCheck = yield* watchPromptOutcomeBounded(
                      requestedSessionId,
                      undefined,
                      watchBudget,
                    );
                    checkPromptOutcome = preferUsableOutcomeCheck(
                      checkPromptOutcome,
                      candidateCheck,
                    );
                  }
                  if (
                    bufferedBeforeWatch !== undefined &&
                    bufferedBeforeWatch !== lastReconciledWakeFailure
                  ) {
                    applyWakeEvidenceBound(bufferedBeforeWatch);
                    lastReconciledWakeFailure = bufferedBeforeWatch;
                  }
                  const bufferedAfterWatch = (yield* Ref.get(bufferedWakeState)).failure;
                  if (
                    hasBufferedWake ||
                    bufferedAfterWatch?.tentative === true ||
                    (bufferedAfterWatch !== null &&
                      bufferedAfterWatch.sessionId === requestedSessionId &&
                      bufferedAfterWatch.failure !== lastReconciledWakeFailure)
                  ) {
                    yield* reconcileWakeFailureAfterBaseline();
                  }
                  context.turnOutcomeCheck = turnStartOutcomeCheck(undefined, checkPromptOutcome);
                  context.latestOutcomeCheck = checkPromptOutcome;
                  const budgetRemaining = (yield* remainingHandoffBudget) !== undefined;
                  const commitResult = yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      const currentGeneration = (yield* Ref.get(bufferedWakeState)).generation;
                      const bufferedCount = yield* bufferedWakeCount;
                      const hasNewUnawaitedChecks = Array.from(pendingPostSettleOutcomeChecks).some(
                        (entry) =>
                          !entry.retired &&
                          entry.wakeGeneration === currentGeneration &&
                          previousOutcomeCheck !== null &&
                          entry.check === previousOutcomeCheck.check &&
                          !awaitedPostSettleEntries.has(entry),
                      );
                      const bufferedAtCommit = yield* readBufferedSessionFailure;
                      const hasUnreconciledFailure =
                        bufferedAtCommit !== undefined &&
                        bufferedAtCommit !== lastReconciledWakeFailure;
                      if (
                        budgetRemaining &&
                        (bufferedCount > wakeStateBefore.bufferedCount ||
                          hasNewUnawaitedChecks ||
                          hasUnreconciledFailure)
                      ) {
                        return null;
                      }
                      yield* preserveUnsettledPostSettleChecks(
                        turnStartOutcomeCheck(undefined, checkPromptOutcome) ??
                          unavailableUpperBoundCheck,
                      );
                      const bufferedStateAtCommit = yield* Ref.get(bufferedWakeState);
                      context.preAttachWakeGeneration = bufferedStateAtCommit.generation;
                      const finalBufferedFailure =
                        bufferedStateAtCommit.failure !== null &&
                        bufferedStateAtCommit.failure.sessionId === requestedSessionId
                          ? bufferedStateAtCommit.failure.failure
                          : undefined;
                      const finalBufferedStepBound = bufferedStateAtCommit.stepBound;
                      if (finalBufferedFailure !== undefined) {
                        applyWakeEvidenceBound(finalBufferedFailure);
                      }
                      if (
                        finalBufferedStepBound !== null &&
                        finalBufferedStepBound.sessionId === requestedSessionId
                      ) {
                        context.lateWakeTurnEvidenceBoundary =
                          context.lateWakeTurnEvidenceBoundary === undefined
                            ? finalBufferedStepBound.stepIndex
                            : Math.max(
                                context.lateWakeTurnEvidenceBoundary,
                                finalBufferedStepBound.stepIndex,
                              );
                        if (checkPromptOutcome !== undefined) {
                          checkPromptOutcome = boundOutcomeCheckTurnEvidence(
                            checkPromptOutcome,
                            finalBufferedStepBound.stepIndex,
                          );
                        }
                      }
                      if (
                        finalBufferedFailure !== undefined ||
                        (finalBufferedStepBound !== null &&
                          finalBufferedStepBound.sessionId === requestedSessionId)
                      ) {
                        context.turnOutcomeCheck = turnStartOutcomeCheck(
                          undefined,
                          checkPromptOutcome,
                        );
                        context.latestOutcomeCheck = checkPromptOutcome;
                      }
                      const bufferedWakeTotal = yield* bufferedWakeCount;
                      if (
                        hadDiscardedWake ||
                        preserveBufferedContinuation ||
                        bufferedWakeTotal > 0 ||
                        finalBufferedFailure !== undefined ||
                        (finalBufferedStepBound !== null &&
                          finalBufferedStepBound.sessionId === requestedSessionId)
                      ) {
                        context.hadPreAttachWake = true;
                      }
                      if (flavor.replyEndsWithUsageUpdate === true) {
                        const wakeSlice = yield* bufferedWakeSliceForSession(requestedSessionId);
                        const openWake = unclosedWakeTextReplyState(wakeSlice, requestedSessionId);
                        context.preAttachWakeReplyOpen = openWake.open;
                        context.preAttachWakeAssistantMessageId = openWake.assistantMessageId;
                        context.preAttachWakeThoughtMessageId = openWake.thoughtMessageId;
                      }
                      return yield* attachContextWithCarryover;
                    }),
                  );
                  if (commitResult !== null) {
                    carryoverTransfer = commitResult;
                    attached = true;
                    break;
                  }
                }
                if (!attached) {
                  // Continuous wake traffic exhausted optimistic retries; finish handoff serialized
                  // under runtimeCallbackPermit so admission and Stop make bounded progress.
                  yield* snapshotBufferedWakeFailure(remainingPreWatchHandoffBudget, {
                    reservedForWatch: needsHandoffWatchReserve,
                  });
                  carryoverTransfer = yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      const hasBufferedWake =
                        preserveBufferedContinuation || (yield* bufferedWakeCount) > 0;
                      if (hasBufferedWake || (yield* Ref.get(bufferedWakeState)).failure !== null) {
                        yield* snapshotBufferedWakeFailure(remainingPreWatchHandoffBudget, {
                          skipPendingDrain: true,
                          reservedForWatch: needsHandoffWatchReserve,
                        });
                      }
                      const finalWatchBudget = yield* remainingHandoffBudget;
                      if (finalWatchBudget !== undefined) {
                        const finalCheck = yield* watchPromptOutcomeBounded(
                          requestedSessionId,
                          undefined,
                          finalWatchBudget,
                        );
                        checkPromptOutcome = preferUsableOutcomeCheck(
                          checkPromptOutcome,
                          finalCheck,
                        );
                      }
                      const bufferedAfterFinalWatch = (yield* Ref.get(bufferedWakeState)).failure;
                      if (
                        hasBufferedWake ||
                        bufferedAfterFinalWatch?.tentative === true ||
                        (bufferedAfterFinalWatch !== null &&
                          bufferedAfterFinalWatch.sessionId === requestedSessionId &&
                          bufferedAfterFinalWatch.failure !== lastReconciledWakeFailure)
                      ) {
                        yield* reconcileWakeFailureAfterBaseline({ skipPendingDrain: true });
                      }
                      yield* preserveUnsettledPostSettleChecks(
                        turnStartOutcomeCheck(undefined, checkPromptOutcome) ??
                          unavailableUpperBoundCheck,
                      );
                      const bufferedStateAtFallbackCommit = yield* Ref.get(bufferedWakeState);
                      context.preAttachWakeGeneration = bufferedStateAtFallbackCommit.generation;
                      const finalBufferedFallbackFailure =
                        bufferedStateAtFallbackCommit.failure !== null &&
                        bufferedStateAtFallbackCommit.failure.sessionId === requestedSessionId
                          ? bufferedStateAtFallbackCommit.failure.failure
                          : undefined;
                      applyWakeEvidenceBound(finalBufferedFallbackFailure);
                      const finalBufferedStepBound = bufferedStateAtFallbackCommit.stepBound;
                      if (
                        finalBufferedStepBound !== null &&
                        finalBufferedStepBound.sessionId === requestedSessionId
                      ) {
                        context.lateWakeTurnEvidenceBoundary =
                          context.lateWakeTurnEvidenceBoundary === undefined
                            ? finalBufferedStepBound.stepIndex
                            : Math.max(
                                context.lateWakeTurnEvidenceBoundary,
                                finalBufferedStepBound.stepIndex,
                              );
                        if (checkPromptOutcome !== undefined) {
                          checkPromptOutcome = boundOutcomeCheckTurnEvidence(
                            checkPromptOutcome,
                            finalBufferedStepBound.stepIndex,
                          );
                        }
                      }
                      context.turnOutcomeCheck = turnStartOutcomeCheck(
                        undefined,
                        checkPromptOutcome,
                      );
                      context.latestOutcomeCheck = checkPromptOutcome;
                      const bufferedWakeTotalAtFallback = yield* bufferedWakeCount;
                      if (
                        hadDiscardedWake ||
                        preserveBufferedContinuation ||
                        bufferedWakeTotalAtFallback > 0 ||
                        finalBufferedFallbackFailure !== undefined ||
                        (finalBufferedStepBound !== null &&
                          finalBufferedStepBound.sessionId === requestedSessionId)
                      ) {
                        context.hadPreAttachWake = true;
                      }
                      if (flavor.replyEndsWithUsageUpdate === true) {
                        const wakeSlice = yield* bufferedWakeSliceForSession(requestedSessionId);
                        const openWake = unclosedWakeTextReplyState(wakeSlice, requestedSessionId);
                        context.preAttachWakeReplyOpen = openWake.open;
                        context.preAttachWakeAssistantMessageId = openWake.assistantMessageId;
                        context.preAttachWakeThoughtMessageId = openWake.thoughtMessageId;
                      }
                      return yield* attachContextWithCarryover;
                    }),
                  );
                }
              }
              const startupReconcileDeadline =
                (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
              const remainingStartupBudget = Effect.map(Clock.currentTimeMillis, (now) => {
                const remaining = startupReconcileDeadline - now;
                return remaining > 0 ? Duration.millis(remaining) : undefined;
              });
              const rehydratedCarryoverSubagents = carryoverTransfer.matchedCarryover;
              if (carryoverTransfer.staleCarryover.length > 0) {
                yield* Effect.forEach(
                  carryoverTransfer.staleCarryover,
                  (subagent) =>
                    stopSubagentTranscriptFollowerWithBudget(subagent, remainingStartupBudget),
                  { discard: true },
                );
              }
              const runningTurn = providerTurnPayload(context, "running", null);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver,
                threadId: turnInput.threadId,
                providerTurn: runningTurn,
              });
              // ACP reports no goal state: a native /goal runs for as long as the prompt that set it.
              const goalCommand =
                (yield* readCapabilities).turns.supportsNativeGoals === true
                  ? parseGoalCommand(turnInput.message)
                  : null;
              const activeProviderThread: OrchestrationV2ProviderThread = {
                ...turnInput.providerThread,
                providerSessionId: input.providerSessionId,
                status: "active",
                contextUsage: context.contextUsage,
                nativeMetadata: context.nativeMetadata,
                ...(goalCommand?.type === "set"
                  ? { goal: { objective: goalCommand.objective, status: "active" as const } }
                  : turnInput.providerThread.goal == null
                    ? {}
                    : { goal: null }),
                updatedAt: startedAt,
              };
              yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                new Map(current).set(requestedSessionId, activeProviderThread),
              );
              yield* emitProviderEvent({
                type: "provider_thread.updated",
                driver,
                providerThread: activeProviderThread,
              });
              yield* rememberSnapshotMessage({
                createdBy: turnInput.message.createdBy,
                creationSource: turnInput.message.creationSource,
                ...(turnInput.message.scheduledTaskId === undefined
                  ? {}
                  : { scheduledTaskId: turnInput.message.scheduledTaskId }),
                ...(turnInput.message.senderThreadId === undefined
                  ? {}
                  : { senderThreadId: turnInput.message.senderThreadId }),
                id: turnInput.message.messageId,
                threadId: turnInput.threadId,
                runId: turnInput.runId,
                nodeId: turnInput.rootNodeId,
                role: "user",
                text: turnInput.message.text,
                attachments: [...turnInput.message.attachments],
                streaming: false,
                createdAt: startedAt,
                updatedAt: startedAt,
              });
              if (followsAgentWorkState)
                yield* runtimeCallbackPermit.withPermit(syncNativeChildren(context));
              if (
                flavor.subagentsOutlivingPrompt !== undefined &&
                (idleOutlivingSubagents.get(requestedSessionId)?.size ?? 0) > 0
              ) {
                yield* runtimeCallbackPermit.withPermit(
                  reconcileOutlivingSubagents(context, {
                    allowIdle: false,
                    remainingBudget: remainingStartupBudget,
                  }),
                );
              }
              const attached = turnAttached;
              turnAttached = yield* Deferred.make<boolean>();
              turnAttachedSignaled = true;
              yield* Deferred.succeed(attached, true);
              // Every attach ends the deferred-terminal contract, but only the
              // queued provider continuation owns wake traffic. A user turn may
              // start before that continuation and must leave its buffer intact.
              yield* projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents, {
                remainingBudget: remainingStartupBudget,
              });
              // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
              if (isContinuationTurn) {
                yield* Ref.set(continuationRequested, false);
                yield* Ref.update(wakeReports, ({ reports, offered }) => ({
                  reports: new Map([...reports].filter(([key]) => !offered.has(key))),
                  offered: noWakeReports.offered,
                }));
                const takeWakeBuffer = Effect.gen(function* () {
                  const current = yield* Ref.getAndSet(wakeBuffer, []);
                  const closed = yield* Ref.getAndSet(inferredWakeClosed, null);
                  const savedLive = yield* Ref.modify(pendingContinuationLiveEvents, (entries) => {
                    const matched: Array<{
                      readonly event: ActiveAcpTurn["queuedContinuationEvents"][number];
                      readonly publishedMetadata: boolean;
                    }> = [];
                    const kept: Array<{
                      readonly sessionId: string;
                      readonly event: ActiveAcpTurn["queuedContinuationEvents"][number];
                      readonly publishedMetadata?: boolean;
                    }> = [];
                    for (const entry of entries) {
                      if (entry.sessionId === requestedSessionId) {
                        matched.push({
                          event: entry.event,
                          publishedMetadata: entry.publishedMetadata === true,
                        });
                      } else {
                        kept.push(entry);
                      }
                    }
                    return [matched, kept] as const;
                  });
                  remainingQueuedLive.push(...savedLive);
                  tookWakeBuffer = true;
                  const splitIndex =
                    closed !== null &&
                    closed.sessionId === requestedSessionId &&
                    closed.bufferLength > 0 &&
                    closed.bufferLength <= current.length
                      ? closed.bufferLength
                      : null;
                  if (splitIndex !== null) {
                    const beforeClose = current
                      .slice(0, splitIndex)
                      .filter((notification) => notification.sessionId === requestedSessionId);
                    const afterClose = current
                      .slice(splitIndex)
                      .filter((notification) => notification.sessionId === requestedSessionId);
                    remainingBeforeClose.push(...beforeClose);
                    remainingAfterClose.push(...afterClose);
                    remainingInferredClosed = true;
                    return {
                      beforeCloseLength: beforeClose.length,
                      afterCloseLength: afterClose.length,
                      savedLiveLength: savedLive.length,
                      inferredClosed: true,
                    } as const;
                  }
                  const drained = current.filter(
                    (notification) => notification.sessionId === requestedSessionId,
                  );
                  remainingBeforeClose.push(...drained);
                  remainingInferredClosed = false;
                  return {
                    beforeCloseLength: drained.length,
                    afterCloseLength: 0,
                    savedLiveLength: savedLive.length,
                    inferredClosed: false,
                  } as const;
                });
                if (followsAgentWorkState) {
                  yield* runtimeCallbackPermit.withPermit(
                    Effect.gen(function* () {
                      yield* takeWakeBuffer;
                      while (remainingBeforeClose.length > 0) {
                        const notification = remainingBeforeClose[0]!;
                        activeReplayQueue = "beforeClose";
                        yield* handleSessionUpdate(notification, {
                          replayingBufferedWake: true,
                          remainingBudget: remainingStartupBudget,
                        });
                        remainingBeforeClose.shift();
                        activeReplayQueue = null;
                      }
                      remainingInferredClosed = false;
                      while (remainingAfterClose.length > 0) {
                        const notification = remainingAfterClose[0]!;
                        activeReplayQueue = "afterClose";
                        yield* handleSessionUpdate(notification, {
                          replayingBufferedWake: true,
                          remainingBudget: remainingStartupBudget,
                        });
                        remainingAfterClose.shift();
                        activeReplayQueue = null;
                      }
                      remainingQueuedLive.push(
                        ...context.queuedContinuationEvents.splice(0).map((event) => ({
                          event,
                          publishedMetadata: false,
                        })),
                      );
                      while (remainingQueuedLive.length > 0) {
                        const queued = remainingQueuedLive[0]!;
                        const event = queued.event;
                        activeReplayQueue = "queuedLive";
                        if (event._tag === "notification") {
                          yield* handleSessionUpdate(event.notification, {
                            drainingQueuedContinuation: true,
                            metadataAlreadyPublished: queued.publishedMetadata,
                            remainingBudget: remainingStartupBudget,
                          });
                        } else if (event._tag === "requestResumed" && !context.finalized) {
                          if (flavor.replyEndsWithUsageUpdate === true) {
                            context.replyOpen = true;
                          }
                          context.steerBoundary?.onReplyResumed?.();
                          yield* rearmDeferredFinalize(context);
                        }
                        remainingQueuedLive.shift();
                        activeReplayQueue = null;
                      }
                      continuationReplayCompleted = true;
                      context.awaitingWakeReplay = false;
                      yield* Deferred.succeed(context.wakeReplayCompleted, undefined);
                      context.workAccepted = true;
                      yield* settleIdleWork(context);
                    }),
                  );
                  return;
                }
                const drainedWakeCount = yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    const { beforeCloseLength, afterCloseLength, savedLiveLength, inferredClosed } =
                      yield* takeWakeBuffer;
                    while (remainingBeforeClose.length > 0) {
                      const notification = remainingBeforeClose[0]!;
                      activeReplayQueue = "beforeClose";
                      yield* handleSessionUpdate(notification, {
                        replayingBufferedWake: true,
                        remainingBudget: remainingStartupBudget,
                      });
                      remainingBeforeClose.shift();
                      activeReplayQueue = null;
                    }
                    if (inferredClosed && flavor.replyEndsWithUsageUpdate === true) {
                      yield* closeTextStreams(context);
                      context.replyOpen = false;
                      if (context.steerBoundary?.onReplyClosed !== undefined) {
                        context.steerBoundary.onReplyClosed();
                      } else {
                        yield* applySteerBoundaryUpdate(context, {
                          sessionId: requestedSessionId,
                          update: { sessionUpdate: "usage_update", size: 0, used: 0 },
                        });
                      }
                    }
                    remainingInferredClosed = false;
                    while (remainingAfterClose.length > 0) {
                      const notification = remainingAfterClose[0]!;
                      activeReplayQueue = "afterClose";
                      yield* handleSessionUpdate(notification, {
                        replayingBufferedWake: true,
                        remainingBudget: remainingStartupBudget,
                      });
                      remainingAfterClose.shift();
                      activeReplayQueue = null;
                    }
                    const newlyQueuedLiveCount = context.queuedContinuationEvents.length;
                    remainingQueuedLive.push(
                      ...context.queuedContinuationEvents.splice(0).map((event) => ({
                        event,
                        publishedMetadata: false,
                      })),
                    );
                    while (remainingQueuedLive.length > 0) {
                      const queued = remainingQueuedLive[0]!;
                      const event = queued.event;
                      activeReplayQueue = "queuedLive";
                      if (event._tag === "notification") {
                        yield* handleSessionUpdate(event.notification, {
                          drainingQueuedContinuation: true,
                          metadataAlreadyPublished: queued.publishedMetadata,
                          remainingBudget: remainingStartupBudget,
                        });
                      } else if (event._tag === "inferredClose") {
                        if (flavor.replyEndsWithUsageUpdate === true && !context.finalized) {
                          yield* closeTextStreams(context);
                          context.replyOpen = false;
                          if (context.steerBoundary?.onReplyClosed !== undefined) {
                            context.steerBoundary.onReplyClosed();
                          } else {
                            yield* applySteerBoundaryUpdate(context, {
                              sessionId: requestedSessionId,
                              update: { sessionUpdate: "usage_update", size: 0, used: 0 },
                            });
                          }
                        }
                      } else if (!context.finalized) {
                        if (flavor.replyEndsWithUsageUpdate === true) {
                          context.replyOpen = true;
                        }
                        context.steerBoundary?.onReplyResumed?.();
                        yield* rearmDeferredFinalize(context);
                      }
                      remainingQueuedLive.shift();
                      activeReplayQueue = null;
                    }
                    continuationReplayCompleted = true;
                    context.awaitingWakeReplay = false;
                    yield* Deferred.succeed(context.wakeReplayCompleted, undefined);
                    return (
                      beforeCloseLength + afterCloseLength + savedLiveLength + newlyQueuedLiveCount
                    );
                  }),
                );
                // A root woken after foreground idle ends on its next idle report.
                if (drainedWakeCount > 0 && rootForegroundWork !== undefined) {
                  yield* runtimeCallbackPermit.withPermit(
                    Effect.suspend(() => {
                      if (rootForegroundWork === "idle") return finalizeTurn(context, "completed");
                      context.workAccepted = true;
                      return Effect.void;
                    }),
                  );
                  return;
                }
                yield* Deferred.succeed(context.promptWireSettled, undefined);
                context.promptSettled = true;
                context.promptSettledStatus = "completed";
                // The replayed reply ended before the prompt counted as settled.
                const runtimeDead = yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    yield* reconcileOutlivingSubagents(context, {
                      remainingBudget: remainingStartupBudget,
                    });
                    if (context.finalized) return false;
                    if (context.usageUpdateBeforeSettle) {
                      context.usageUpdateBeforeSettle = false;
                      yield* triggerDeferredUsageOutcomeCheck(context);
                    }
                    if (!(yield* Ref.get(runtimeRestartRequired))) return false;
                    yield* failHeldTurnOnRuntimeExit(context);
                    return true;
                  }),
                );
                if (runtimeDead) return;
                if (drainedWakeCount === 0) {
                  if (continuationWasRequested && defersFinalizeForBackgroundWork) {
                    if (hasDeferredBackgroundWork(context)) {
                      yield* rearmDeferredFinalize(context);
                    } else {
                      yield* scheduleDeferredFinalize(context);
                    }
                  } else {
                    yield* finalizeSettledTurn(context, "completed");
                  }
                  return;
                }
                if (!context.finalized) {
                  yield* schedulePostSettleHoldExpiry(context);
                  if (hasDeferredBackgroundWork(context)) {
                    yield* rearmDeferredFinalize(context);
                  } else {
                    yield* scheduleDeferredFinalize(context);
                  }
                }
                return;
              }
              const promptGeneration = yield* Ref.get(runtimeCallbackGeneration);
              const promptOptions = {
                dispatched: context.promptDispatched,
                released: context.foregroundIdle,
              };
              context.promptSentAt = yield* Clock.currentTimeMillis;
              if (promptInactivityTimeoutMillis !== undefined) {
                context.inactivityOutcomeCheck = checkPromptOutcome;
                context.inactivityWatchdog = yield* watchPromptInactivity(
                  context,
                  promptGeneration,
                  promptInactivityTimeoutMillis,
                  promptDispatched,
                ).pipe(Effect.forkIn(sessionScope));
              }
              const compactSession = isCompactionMessage(turnInput.message)
                ? flavor.compactSession
                : undefined;
              const initialAppContext =
                promptParts !== null && promptParts.appContextEntries.length > 0
                  ? {
                      entries: promptParts.appContextEntries,
                      offered: context.appContextOffered,
                      before: undefined,
                      compactionMarker: promptParts.compactionMarker,
                      sequence: ++context.appContextSequence,
                    }
                  : undefined;
              const initialOwnWireSettled = yield* Deferred.make<void, never>();
              yield* runtimeCallbackPermit.withPermit(
                Effect.sync(() => {
                  context.promptAcceptingOutput = true;
                }),
              );
              yield* followPrompt(
                context,
                (superseded) =>
                  compactSession === undefined
                    ? sendPromptWhenIdle(
                        context,
                        () => runtime.prompt({ prompt: promptParts!.prompt }, promptOptions),
                        superseded,
                      )
                    : Deferred.succeed(context.promptDispatched, undefined).pipe(
                        Effect.andThen(compactSession.compact(runtime, requestedSessionId)),
                        Effect.as({
                          stopReason: "end_turn",
                        } satisfies EffectAcpSchema.PromptResponse),
                      ),
                {
                  generation: promptGeneration,
                  checkPromptOutcome,
                  promptParts,
                  appContext: initialAppContext,
                  compactSession,
                  ownWireSettled: initialOwnWireSettled,
                },
              ).pipe(Effect.forkIn(sessionScope));
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isSuccess(exit)
                  ? Effect.void
                  : runtimeCallbackPermit
                      .withPermit(
                        Effect.gen(function* () {
                          const isInterrupted = Cause.hasInterruptsOnly(exit.cause);
                          const wasAttached =
                            turnContext !== null && (yield* Ref.get(activeTurn)) === turnContext;
                          const canPreserveContinuation =
                            isContinuationTurn &&
                            !(yield* Ref.get(stoppedRunQuarantine)) &&
                            !(yield* Ref.get(runtimeRestartRequired)) &&
                            !(yield* Ref.get(continuationClosed));
                          if (canPreserveContinuation) {
                            if (!isInterrupted && activeReplayQueue !== null) {
                              if (activeReplayQueue === "beforeClose") {
                                remainingBeforeClose.shift();
                              } else if (activeReplayQueue === "afterClose") {
                                remainingAfterClose.shift();
                              } else {
                                remainingQueuedLive.shift();
                              }
                              activeReplayQueue = null;
                            }
                            const unprocessedLiveEvents = [
                              ...remainingQueuedLive.splice(0),
                              ...(turnContext?.queuedContinuationEvents.splice(0) ?? []).map(
                                (event) => ({
                                  event,
                                  publishedMetadata: false,
                                }),
                              ),
                            ];
                            // Publish queued live metadata in arrival order before releasing the
                            // permit so newer detached metadata arriving before retry never rolls back.
                            for (const queued of unprocessedLiveEvents) {
                              if (
                                queued.event._tag === "notification" &&
                                !queued.publishedMetadata
                              ) {
                                const notification = queued.event.notification;
                                const update = notification.update;
                                if (
                                  update.sessionUpdate === "state_update" ||
                                  update.sessionUpdate === "usage_update" ||
                                  update.sessionUpdate === "session_info_update" ||
                                  (update.sessionUpdate === "compaction_update" &&
                                    update.status === "completed") ||
                                  (followsAgentWorkState &&
                                    (update.sessionUpdate === "user_message" ||
                                      update.sessionUpdate === "user_message_chunk"))
                                ) {
                                  yield* applyDetachedMetadataNotification(notification);
                                } else {
                                  yield* projectExtractedContextUsage(notification, true);
                                }
                              }
                            }
                            if (!tookWakeBuffer) {
                              if (unprocessedLiveEvents.length > 0) {
                                yield* Ref.update(pendingContinuationLiveEvents, (current) => [
                                  ...current,
                                  ...unprocessedLiveEvents.map((queued) => ({
                                    sessionId: requestedSessionId,
                                    event: queued.event,
                                    publishedMetadata: true,
                                  })),
                                ]);
                              }
                            } else {
                              const restoredBefore = remainingBeforeClose.splice(0);
                              const restoredAfter = remainingAfterClose.splice(0);
                              const restoredWake = [...restoredBefore, ...restoredAfter];
                              if (restoredWake.length > 0) {
                                yield* Ref.update(wakeBuffer, (current) => [
                                  ...restoredWake,
                                  ...current,
                                ]);
                                if (remainingInferredClosed && restoredBefore.length > 0) {
                                  yield* Ref.set(inferredWakeClosed, {
                                    sessionId: requestedSessionId,
                                    bufferLength: restoredBefore.length,
                                  });
                                } else {
                                  yield* Ref.update(inferredWakeClosed, (current) =>
                                    current !== null && current.sessionId === requestedSessionId
                                      ? {
                                          sessionId: current.sessionId,
                                          bufferLength: current.bufferLength + restoredWake.length,
                                        }
                                      : current,
                                  );
                                }
                              }
                              if (unprocessedLiveEvents.length > 0) {
                                yield* Ref.update(pendingContinuationLiveEvents, (current) => [
                                  ...unprocessedLiveEvents.map((queued) => ({
                                    sessionId: requestedSessionId,
                                    event: queued.event,
                                    publishedMetadata: true,
                                  })),
                                  ...current,
                                ]);
                              }
                            }
                            if (turnContext !== null && !continuationReplayCompleted) {
                              // Retain pre-finalize tool metadata for any remaining chunk/update
                              // whose parent tool call already replayed onto the interrupted turn.
                              const remainingToolIds = new Set<string>();
                              const recordRemainingToolNotification = (
                                notification: EffectAcpSchema.SessionNotification,
                              ) => {
                                if (notification.sessionId !== requestedSessionId) return;
                                const update = notification.update;
                                if (
                                  update.sessionUpdate === "tool_call_content_chunk" ||
                                  update.sessionUpdate === "tool_call_update"
                                ) {
                                  remainingToolIds.add(update.toolCallId);
                                }
                              };
                              for (const notification of yield* Ref.get(wakeBuffer)) {
                                recordRemainingToolNotification(notification);
                              }
                              for (const item of yield* Ref.get(pendingContinuationLiveEvents)) {
                                if (item.event._tag === "notification") {
                                  recordRemainingToolNotification(item.event.notification);
                                }
                              }
                              if (remainingToolIds.size > 0) {
                                const seeds =
                                  pendingContinuationToolSeeds.get(requestedSessionId) ?? new Map();
                                const sessionPending = pendingWakeTools.get(requestedSessionId);
                                for (const toolCallId of remainingToolIds) {
                                  const existingTool = turnContext.tools.get(toolCallId);
                                  if (existingTool !== undefined) {
                                    seeds.set(toolCallId, { ...existingTool });
                                    sessionPending?.delete(toolCallId);
                                  }
                                }
                                if (sessionPending !== undefined && sessionPending.size === 0) {
                                  pendingWakeTools.delete(requestedSessionId);
                                }
                                if (seeds.size > 0) {
                                  pendingContinuationToolSeeds.set(requestedSessionId, seeds);
                                }
                              }
                            }
                            if (turnContext !== null && !turnContext.finalized) {
                              const currentWakeGeneration = (yield* Ref.get(bufferedWakeState))
                                .generation;
                              if (turnContext.capturedWakeFailure !== undefined) {
                                const restoredFailure = turnContext.capturedWakeFailure;
                                const restoredTentative = turnContext.capturedWakeFailureTentative;
                                const restoredOwnershipCheck =
                                  turnContext.capturedWakeFailureOwnershipCheck;
                                turnContext.capturedWakeFailure = undefined;
                                turnContext.capturedWakeFailureTentative = false;
                                turnContext.capturedWakeFailureOwnershipCheck = undefined;
                                yield* recordBufferedWakeFailure(
                                  requestedSessionId,
                                  restoredFailure,
                                  restoredTentative || restoredOwnershipCheck !== undefined
                                    ? {
                                        ...(restoredTentative ? { tentative: true } : {}),
                                        ...(restoredOwnershipCheck === undefined
                                          ? {}
                                          : { ownUserInputCheck: restoredOwnershipCheck }),
                                      }
                                    : undefined,
                                );
                              }
                              for (const entry of adoptedPostSettleEntries.splice(0)) {
                                turnContext.pendingUsageOutcomeChecks.delete(entry);
                                entry.attachedTo = null;
                                entry.attachedTurn = null;
                                entry.attachedPromptSequence = null;
                                entry.preserveForContinuation = true;
                                entry.wakeGeneration = currentWakeGeneration;
                                const polled = yield* Deferred.poll(entry.outcome);
                                if (Option.isSome(polled)) {
                                  const resolved = yield* polled.value;
                                  if (
                                    resolved !== undefined &&
                                    resolved !== "completed" &&
                                    resolved !== "inconclusive"
                                  ) {
                                    const nonResumable = stripOutcomeResumeWith(resolved);
                                    const entryPreReplacementOwnership =
                                      entry.check.errorOwnedAfterOwnUserInput === true &&
                                      entry.check.ownUserInputIndex !== undefined &&
                                      entry.observedOwnUserInputIndex === undefined &&
                                      nonResumable.evidenceId !== undefined;
                                    yield* recordBufferedWakeFailure(
                                      requestedSessionId,
                                      nonResumable,
                                      entryPreReplacementOwnership
                                        ? { tentative: true, ownUserInputCheck: entry.check }
                                        : undefined,
                                    );
                                  }
                                } else {
                                  pendingPostSettleOutcomeChecks.add(entry);
                                }
                              }
                            }
                          }
                          if (isContinuationTurn) {
                            yield* continuationPermit.withPermit(
                              Ref.set(continuationRequested, false),
                            );
                          }
                          if (wasAttached && turnContext !== null && !turnContext.finalized) {
                            if (isInterrupted) {
                              turnContext.interrupted = true;
                              yield* finalizeTurn(turnContext, "interrupted");
                            } else {
                              yield* finalizeTurn(
                                turnContext,
                                "failed",
                                makeProviderFailure({
                                  class: "provider_error",
                                  message: "ACP turn startup failed before completing attachment.",
                                }),
                              );
                            }
                          }
                          if (turnContext !== null) {
                            turnContext.awaitingWakeReplay = false;
                            yield* Deferred.succeed(turnContext.wakeReplayCompleted, undefined);
                          }
                          if (!turnAttachedSignaled && turnAttached === turnAttachedAtStart) {
                            const released = turnAttached;
                            turnAttached = yield* Deferred.make<boolean>();
                            yield* Deferred.succeed(released, true);
                          }
                          if (
                            canPreserveContinuation &&
                            (yield* Ref.get(activeSessionId)) === requestedSessionId &&
                            !(yield* Ref.get(stoppedRunQuarantine)) &&
                            !(yield* Ref.get(runtimeRestartRequired)) &&
                            !(yield* Ref.get(continuationClosed))
                          ) {
                            const backgroundIdle =
                              followsAgentWorkState ||
                              (yield* Ref.get(runningBackgroundTaskIds)).size === 0;
                            const currentWake = yield* Ref.get(wakeBuffer);
                            const currentPendingLive = yield* Ref.get(
                              pendingContinuationLiveEvents,
                            );
                            const hasPreservedFailureOrCheck =
                              yield* hasPreservedContinuationWork(requestedSessionId);
                            const hasOfferableWork =
                              (yield* hasBufferedContinuationOffer(requestedSessionId)) ||
                              hasPreservedFailureOrCheck;
                            if (hasOfferableWork && backgroundIdle) {
                              yield* offerContinuationRun(requestedSessionId);
                            } else if (!hasOfferableWork && backgroundIdle) {
                              const sessionWake = currentWake.filter(
                                (notification) => notification.sessionId === requestedSessionId,
                              );
                              const sessionLive = currentPendingLive.filter(
                                (item) => item.sessionId === requestedSessionId,
                              );
                              const completedCompactionIds = new Set<string>();
                              const recordCompletedCompaction = (
                                notification: EffectAcpSchema.SessionNotification,
                              ) => {
                                if (
                                  notification.update.sessionUpdate === "compaction_update" &&
                                  (notification.update.status === "completed" ||
                                    notification.update.status === "failed" ||
                                    notification.update.status === "cancelled")
                                ) {
                                  completedCompactionIds.add(notification.update.compactionId);
                                }
                              };
                              for (const notification of sessionWake) {
                                recordCompletedCompaction(notification);
                              }
                              for (const item of sessionLive) {
                                if (item.event._tag === "notification") {
                                  recordCompletedCompaction(item.event.notification);
                                }
                              }
                              const isCompletedCompactionFrame = (
                                notification: EffectAcpSchema.SessionNotification,
                              ) => {
                                const compactionId = compactionIdOfNotification(notification);
                                return (
                                  compactionId !== undefined &&
                                  completedCompactionIds.has(compactionId)
                                );
                              };
                              const isInertTail = (
                                notification: EffectAcpSchema.SessionNotification,
                              ) =>
                                followsAgentWorkState
                                  ? !notificationOffersContinuation(notification) &&
                                    notification.update.sessionUpdate !== "tool_call_content_chunk"
                                  : (!acpPostSettleWakeEvidence(notification, flavor) ||
                                      isCompletedCompactionFrame(notification)) &&
                                    notification.update.sessionUpdate !== "tool_call_content_chunk";
                              if (sessionWake.length > 0 && sessionWake.every(isInertTail)) {
                                // Buffered wake notifications already published their metadata on arrival.
                                yield* Ref.update(wakeBuffer, (current) =>
                                  current.filter(
                                    (notification) => notification.sessionId !== requestedSessionId,
                                  ),
                                );
                                yield* Ref.update(inferredWakeClosed, (current) =>
                                  current?.sessionId === requestedSessionId ? null : current,
                                );
                              } else if (
                                !followsAgentWorkState &&
                                completedCompactionIds.size > 0
                              ) {
                                yield* Ref.update(wakeBuffer, (current) =>
                                  current.filter(
                                    (notification) =>
                                      notification.sessionId !== requestedSessionId ||
                                      !isCompletedCompactionFrame(notification),
                                  ),
                                );
                              }
                              if (
                                sessionLive.length > 0 &&
                                sessionLive.every(
                                  (item) =>
                                    item.event._tag === "inferredClose" ||
                                    (item.event._tag === "notification" &&
                                      isInertTail(item.event.notification)),
                                )
                              ) {
                                yield* Ref.update(pendingContinuationLiveEvents, (current) =>
                                  current.filter((item) => item.sessionId !== requestedSessionId),
                                );
                                for (const item of sessionLive) {
                                  if (
                                    item.event._tag === "notification" &&
                                    item.publishedMetadata !== true
                                  ) {
                                    yield* applyDetachedMetadataNotification(
                                      item.event.notification,
                                    );
                                  }
                                }
                              } else if (
                                !followsAgentWorkState &&
                                completedCompactionIds.size > 0
                              ) {
                                const droppedCompactionLive = sessionLive.filter(
                                  (item) =>
                                    item.event._tag === "notification" &&
                                    isCompletedCompactionFrame(item.event.notification),
                                );
                                if (droppedCompactionLive.length > 0) {
                                  yield* Ref.update(pendingContinuationLiveEvents, (current) =>
                                    current.filter(
                                      (item) =>
                                        item.sessionId !== requestedSessionId ||
                                        item.event._tag !== "notification" ||
                                        !isCompletedCompactionFrame(item.event.notification),
                                    ),
                                  );
                                  for (const item of droppedCompactionLive) {
                                    if (
                                      item.event._tag === "notification" &&
                                      item.publishedMetadata !== true
                                    ) {
                                      yield* applyDetachedMetadataNotification(
                                        item.event.notification,
                                      );
                                    }
                                  }
                                }
                              }
                            }
                          }
                        }),
                      )
                      .pipe(Effect.ignore),
              ),
            );
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                    // The prompt is sent from a forked fiber, and its failures settle the turn
                    // instead of reaching here, so no prompt was sent when this fails.
                    ...(refusedWithSessionIntact(cause) ? { refusedBeforePrompt: true } : {}),
                  }),
              ),
            ),
        );

        const startTurn = Effect.fn("AcpAdapterV2.startTurn.transition")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
        ) {
          return yield* runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
        });

        const steerWithPrompt = Effect.fn("AcpAdapterV2.steerWithPrompt")(function* (
          turnInput: ProviderAdapter.ProviderAdapterV2SteerInput,
          trackSteer = true,
          steerOptions?: {
            readonly expectedPromptSequence?: number;
            readonly priorFailed?: boolean;
            readonly priorFailureEvidenceId?: number;
            readonly onAdmitted?: Effect.Effect<void>;
          },
        ) {
          const isNativeSlashCommand = turnInput.message.text.trimStart().startsWith("/");
          const text = yield* providerMessageTextWithAttachmentPaths({
            text: turnInput.message.text,
            attachments: turnInput.message.attachments,
            resolveAttachmentPath: host.resolveAttachmentPath,
            resolveExtractedTextPath: host.resolveExtractedTextPath,
          });
          const attachmentBlocks = yield* promptAttachmentBlocks(
            text,
            turnInput.message.attachments,
          );
          // Validate turn ownership before running bounded async preparation outside
          // runtimeTransitionPermit so Stop and concurrent turns are never starved by slow checks.
          let initialContext = yield* Ref.get(activeTurn);
          if (initialContext === null) {
            initialContext = yield* runtimeTransitionPermit.withPermit(Ref.get(activeTurn));
          }
          if (
            initialContext === null ||
            initialContext.finalized ||
            initialContext.interrupted ||
            initialContext.providerTurnId !== turnInput.providerTurnId
          ) {
            if (steerOptions?.expectedPromptSequence !== undefined) {
              return;
            }
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
            });
          }
          if (
            steerOptions?.expectedPromptSequence !== undefined &&
            (initialContext.promptSequence !== steerOptions.expectedPromptSequence ||
              initialContext.pendingUserSteers > 0)
          ) {
            return;
          }
          const context = initialContext;
          const isUserSteer = steerOptions?.expectedPromptSequence === undefined;
          const generation = yield* Ref.get(runtimeCallbackGeneration);
          const dispatched = yield* Deferred.make<void, never>();
          let pendingSteer: PendingPromptSteer | undefined;
          const prepareAndCommitSteer = Effect.gen(function* () {
            const maxSteerPrepareAttempts = 3;
            const steerDeadline =
              (yield* Clock.currentTimeMillis) + Duration.toMillis(PROMPT_OUTCOME_CHECK_TIMEOUT);
            const remainingSteerBudget = Effect.map(Clock.currentTimeMillis, (now) => {
              const remaining = steerDeadline - now;
              return remaining > 0 ? Duration.millis(remaining) : undefined;
            });
            let checkPromptOutcome: AcpPromptOutcomeCheck | undefined = undefined;
            const needsSteerWatchReserve = () =>
              flavor.watchPromptOutcome !== undefined &&
              (checkPromptOutcome === undefined || checkPromptOutcome.baselineUnavailable === true);
            const remainingPreWatchSteerBudget = Effect.map(Clock.currentTimeMillis, (now) => {
              const reserve = needsSteerWatchReserve() ? WATCH_BASELINE_BUDGET_RESERVE_MS : 0;
              const remaining = steerDeadline - reserve - now;
              return remaining > 0 ? Duration.millis(remaining) : undefined;
            });
            let lastPreparedSequence: number | null = null;
            let lastPreparedPriorCheck: AcpPromptOutcomeCheck | undefined = undefined;
            let lastCheckedPriorCheck: AcpPromptOutcomeCheck | undefined = undefined;
            let priorHiddenFailure: AcpPromptOutcomeFailure | undefined = undefined;
            let priorHiddenFailureUnowned = false;
            let priorHiddenFailureOwnershipCheck: AcpPromptOutcomeCheck | undefined = undefined;
            let observedPriorOwnUserInputIndex: number | undefined = undefined;
            let observedCapturedOwnUserInputIndex: number | undefined = undefined;
            let tentativeClearedByProgress = false;
            const awaitedPendingEntries = new Set<{
              readonly check: AcpPromptOutcomeCheck;
              readonly source: "usage" | "finalize";
              readonly outcome: Deferred.Deferred<
                AcpPromptOutcomeFailure | "completed" | "inconclusive" | undefined,
                never
              >;
            }>();
            for (let attempt = 0; attempt < maxSteerPrepareAttempts; attempt += 1) {
              const prepSnapshot = yield* runtimeCallbackPermit.withPermit(
                Effect.sync(() => {
                  if (context.finalized || context.interrupted) return { _tag: "ended" as const };
                  if (
                    steerOptions?.expectedPromptSequence !== undefined &&
                    (context.promptSequence !== steerOptions.expectedPromptSequence ||
                      context.pendingUserSteers > 0)
                  ) {
                    return { _tag: "superseded" as const };
                  }
                  const priorCheck = context.latestOutcomeCheck;
                  const alreadyFailedFailure =
                    context.capturedWakeFailure !== undefined &&
                    !context.capturedWakeFailureTentative
                      ? context.capturedWakeFailure
                      : priorCheck === undefined && context.capturedWakeFailure !== undefined
                        ? context.capturedWakeFailure
                        : priorCheck !== undefined &&
                            context.lastCheckedOutcomeFailure !== undefined &&
                            matchesActiveOutcomeCheck(
                              context,
                              context.lastCheckedOutcomeFailure.check,
                              context.lastCheckedOutcomeFailure.promptSequence,
                              priorCheck,
                            )
                          ? context.lastCheckedOutcomeFailure.failure
                          : undefined;
                  const alreadyFailed =
                    steerOptions?.priorFailed === true || alreadyFailedFailure !== undefined;
                  const unawaitedUsageEntries = trackSteer
                    ? [...context.pendingUsageOutcomeChecks].filter(
                        (entry) =>
                          entry.source === "usage" &&
                          (matchesActiveOutcomeCheck(
                            context,
                            entry.check,
                            entry.promptSequence ?? entry.attachedPromptSequence,
                            priorCheck,
                          ) ||
                            (entry.preserveForContinuation === true &&
                              entry.attachedPromptSequence === context.promptSequence)) &&
                          !awaitedPendingEntries.has(entry),
                      )
                    : [];
                  return {
                    _tag: "ready" as const,
                    promptSequence: context.promptSequence,
                    hasReplacementPrompt: context.hasReplacementPrompt,
                    promptCountBaseline: context.promptCountBaseline,
                    countFromSessionStart: context.countFromSessionStart,
                    sentPromptCount: context.sentPromptCount,
                    unanchoredPromptTexts: [...context.unanchoredPromptTexts],
                    usageUpdateCount: context.usageUpdateCount,
                    priorCheck,
                    turnOutcomeCheck: context.turnOutcomeCheck,
                    alreadyFailed,
                    alreadyFailedFailure,
                    tentativeWakeFailure: context.capturedWakeFailureTentative
                      ? context.capturedWakeFailure
                      : undefined,
                    capturedWakeFailureOwnershipCheck: context.capturedWakeFailureOwnershipCheck,
                    unawaitedUsageEntries,
                  };
                }),
              );
              if (prepSnapshot._tag === "ended") return "ended" as const;
              if (prepSnapshot._tag === "superseded") return "superseded" as const;
              const priorOwnershipCheck = prepSnapshot.hasReplacementPrompt
                ? prepSnapshot.priorCheck
                : prepSnapshot.priorCheck?.errorOwnedAfterOwnUserInput === true
                  ? prepSnapshot.priorCheck
                  : undefined;
              const capturedOwnershipCheck = prepSnapshot.capturedWakeFailureOwnershipCheck;
              const capturedSharesPriorOwnership =
                capturedOwnershipCheck !== undefined &&
                priorOwnershipCheck !== undefined &&
                sameOutcomeCheckIdentity(capturedOwnershipCheck, priorOwnershipCheck);
              const recordPriorLiveOwnUserInput =
                priorOwnershipCheck !== undefined &&
                prepSnapshot.priorCheck !== undefined &&
                sameOutcomeCheckIdentity(prepSnapshot.priorCheck, priorOwnershipCheck);
              const supersededPriorFailure = (
                failure: AcpPromptOutcomeFailure | undefined,
                sourceOwnedAfterUserInput = false,
              ): boolean =>
                (prepSnapshot.hasReplacementPrompt || sourceOwnedAfterUserInput) &&
                observedPriorOwnUserInputIndex !== undefined &&
                failure?.evidenceId !== undefined &&
                failure.evidenceId <= observedPriorOwnUserInputIndex;
              const supersededTentativeWakeFailure = (
                failure: AcpPromptOutcomeFailure | undefined,
              ): boolean => {
                if (failure?.evidenceId === undefined) return false;
                if (
                  prepSnapshot.hasReplacementPrompt &&
                  observedPriorOwnUserInputIndex !== undefined &&
                  failure.evidenceId <= observedPriorOwnUserInputIndex
                ) {
                  return true;
                }
                const capturedIdx = capturedSharesPriorOwnership
                  ? observedPriorOwnUserInputIndex
                  : observedCapturedOwnUserInputIndex;
                return (
                  capturedOwnershipCheck !== undefined &&
                  capturedIdx !== undefined &&
                  failure.evidenceId <= capturedIdx
                );
              };
              const replacementWatchOptions =
                prepSnapshot.promptCountBaseline !== undefined || prepSnapshot.countFromSessionStart
                  ? {
                      priorPromptCount: prepSnapshot.sentPromptCount,
                      ...(prepSnapshot.promptCountBaseline === undefined
                        ? {}
                        : { promptCountBaseline: prepSnapshot.promptCountBaseline }),
                      ...(prepSnapshot.countFromSessionStart
                        ? { countFromSessionStart: true as const }
                        : {}),
                      ...(prepSnapshot.unanchoredPromptTexts.length > 0
                        ? { unanchoredPriorPromptCount: prepSnapshot.unanchoredPromptTexts.length }
                        : {}),
                    }
                  : prepSnapshot.unanchoredPromptTexts.length > 0
                    ? {
                        unanchoredPriorPromptCount: prepSnapshot.unanchoredPromptTexts.length,
                        unanchoredPriorPromptTexts: prepSnapshot.unanchoredPromptTexts,
                      }
                    : undefined;
              if (
                lastPreparedSequence !== null &&
                prepSnapshot.promptSequence !== lastPreparedSequence
              ) {
                checkPromptOutcome = undefined;
                lastCheckedPriorCheck = undefined;
                priorHiddenFailure = undefined;
                priorHiddenFailureUnowned = false;
                priorHiddenFailureOwnershipCheck = undefined;
                observedPriorOwnUserInputIndex = undefined;
                observedCapturedOwnUserInputIndex = undefined;
                tentativeClearedByProgress = false;
              } else if (
                lastPreparedSequence !== null &&
                !sameOutcomeCheckIdentity(lastPreparedPriorCheck, prepSnapshot.priorCheck)
              ) {
                lastCheckedPriorCheck = undefined;
                priorHiddenFailure = undefined;
                priorHiddenFailureUnowned = false;
                priorHiddenFailureOwnershipCheck = undefined;
                observedPriorOwnUserInputIndex = undefined;
                observedCapturedOwnUserInputIndex = undefined;
                tentativeClearedByProgress = false;
              }
              lastPreparedSequence = prepSnapshot.promptSequence;
              lastPreparedPriorCheck = prepSnapshot.priorCheck;
              for (const entry of prepSnapshot.unawaitedUsageEntries) {
                const reservedForWatch = needsSteerWatchReserve();
                const entryBudget = yield* remainingPreWatchSteerBudget;
                if (entryBudget === undefined) break;
                const awaitedOption = yield* Deferred.await(entry.outcome).pipe(
                  Effect.timeoutOption(entryBudget),
                );
                if (Option.isSome(awaitedOption) || !reservedForWatch) {
                  awaitedPendingEntries.add(entry);
                }
                const awaited = Option.getOrUndefined(awaitedOption);
                if (
                  awaited !== undefined &&
                  awaited !== "completed" &&
                  awaited !== "inconclusive"
                ) {
                  const candidateFailure =
                    entry.preserveForContinuation === true
                      ? stripOutcomeResumeWith(awaited)
                      : awaited;
                  const entrySharesPriorOwnership =
                    entry.check.errorOwnedAfterOwnUserInput === true &&
                    entry.observedOwnUserInputIndex === undefined &&
                    sameOutcomeCheckIdentity(entry.check, priorOwnershipCheck);
                  const entryIndependentOwnership =
                    entry.check.errorOwnedAfterOwnUserInput === true &&
                    entry.observedOwnUserInputIndex === undefined &&
                    !entrySharesPriorOwnership;
                  priorHiddenFailure = candidateFailure;
                  priorHiddenFailureOwnershipCheck = entryIndependentOwnership
                    ? entry.check
                    : prepSnapshot.hasReplacementPrompt || entrySharesPriorOwnership
                      ? priorOwnershipCheck
                      : undefined;
                  priorHiddenFailureUnowned =
                    priorHiddenFailureOwnershipCheck?.ownUserInputIndex !== undefined &&
                    (entryIndependentOwnership || observedPriorOwnUserInputIndex === undefined) &&
                    entry.observedOwnUserInputIndex === undefined &&
                    candidateFailure.evidenceId !== undefined;
                }
              }
              if (
                priorHiddenFailureUnowned &&
                priorHiddenFailure?.evidenceId !== undefined &&
                priorHiddenFailureOwnershipCheck?.ownUserInputIndex !== undefined &&
                !sameOutcomeCheckIdentity(priorHiddenFailureOwnershipCheck, priorOwnershipCheck)
              ) {
                const ownInputBudget = yield* remainingPreWatchSteerBudget;
                let entryOwnIdx: number | undefined = undefined;
                if (ownInputBudget !== undefined) {
                  entryOwnIdx = yield* Effect.interruptible(
                    priorHiddenFailureOwnershipCheck
                      .ownUserInputIndex()
                      .pipe(Effect.timeout(ownInputBudget)),
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                }
                if (entryOwnIdx !== undefined && priorHiddenFailure.evidenceId <= entryOwnIdx) {
                  const recheckCheck = priorHiddenFailureOwnershipCheck;
                  priorHiddenFailure = undefined;
                  priorHiddenFailureUnowned = false;
                  priorHiddenFailureOwnershipCheck = undefined;
                  const recheckBudget = yield* remainingPreWatchSteerBudget;
                  if (recheckBudget !== undefined) {
                    const rechecked = yield* checkTurnOutcomeFiltered(
                      context,
                      recheckCheck,
                      { timeout: recheckBudget, reportProgress: true },
                      remainingPreWatchSteerBudget,
                    );
                    if (
                      rechecked !== undefined &&
                      rechecked !== "completed" &&
                      rechecked !== "inconclusive" &&
                      (rechecked.evidenceId === undefined || rechecked.evidenceId > entryOwnIdx)
                    ) {
                      priorHiddenFailure = stripOutcomeResumeWith(rechecked);
                    }
                  }
                }
              }
              if (
                (priorHiddenFailureUnowned ||
                  ((prepSnapshot.hasReplacementPrompt || capturedSharesPriorOwnership) &&
                    prepSnapshot.tentativeWakeFailure?.evidenceId !== undefined)) &&
                observedPriorOwnUserInputIndex === undefined &&
                priorOwnershipCheck?.ownUserInputIndex !== undefined
              ) {
                const ownInputBudget = yield* remainingPreWatchSteerBudget;
                if (ownInputBudget !== undefined) {
                  observedPriorOwnUserInputIndex = yield* Effect.interruptible(
                    priorOwnershipCheck.ownUserInputIndex().pipe(Effect.timeout(ownInputBudget)),
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                }
                if (
                  priorHiddenFailureUnowned &&
                  sameOutcomeCheckIdentity(priorHiddenFailureOwnershipCheck, priorOwnershipCheck) &&
                  supersededPriorFailure(priorHiddenFailure, true)
                ) {
                  priorHiddenFailure = undefined;
                  priorHiddenFailureUnowned = false;
                  priorHiddenFailureOwnershipCheck = undefined;
                }
              }
              if (
                !capturedSharesPriorOwnership &&
                capturedOwnershipCheck?.ownUserInputIndex !== undefined &&
                observedCapturedOwnUserInputIndex === undefined &&
                prepSnapshot.tentativeWakeFailure?.evidenceId !== undefined
              ) {
                const ownInputBudget = yield* remainingPreWatchSteerBudget;
                if (ownInputBudget !== undefined) {
                  observedCapturedOwnUserInputIndex = yield* Effect.interruptible(
                    capturedOwnershipCheck.ownUserInputIndex().pipe(Effect.timeout(ownInputBudget)),
                  ).pipe(Effect.catchCause(() => Effect.undefined));
                }
                if (
                  observedCapturedOwnUserInputIndex !== undefined &&
                  prepSnapshot.tentativeWakeFailure.evidenceId <=
                    observedCapturedOwnUserInputIndex &&
                  priorHiddenFailure === undefined
                ) {
                  const recheckBudget = yield* remainingPreWatchSteerBudget;
                  if (recheckBudget !== undefined) {
                    const rechecked = yield* checkTurnOutcomeFiltered(
                      context,
                      capturedOwnershipCheck,
                      { timeout: recheckBudget, reportProgress: true },
                      remainingPreWatchSteerBudget,
                    );
                    if (
                      rechecked !== undefined &&
                      rechecked !== "completed" &&
                      rechecked !== "inconclusive" &&
                      (rechecked.evidenceId === undefined ||
                        rechecked.evidenceId > observedCapturedOwnUserInputIndex)
                    ) {
                      priorHiddenFailure = stripOutcomeResumeWith(rechecked);
                    }
                  }
                }
              }
              if (
                trackSteer &&
                !prepSnapshot.alreadyFailed &&
                priorHiddenFailure === undefined &&
                prepSnapshot.priorCheck !== undefined &&
                !sameOutcomeCheckIdentity(lastCheckedPriorCheck, prepSnapshot.priorCheck)
              ) {
                const priorBudget = yield* remainingPreWatchSteerBudget;
                if (priorBudget !== undefined) {
                  const priorLiveOutcome = yield* checkTurnOutcomeFiltered(
                    context,
                    prepSnapshot.priorCheck,
                    {
                      timeout: priorBudget,
                      ...(recordPriorLiveOwnUserInput
                        ? {
                            onOwnUserInputIndex: (stepIndex: number) => {
                              observedPriorOwnUserInputIndex = stepIndex;
                            },
                          }
                        : {}),
                      ...(prepSnapshot.tentativeWakeFailure !== undefined
                        ? { reportProgress: true }
                        : {}),
                    },
                    remainingPreWatchSteerBudget,
                  );
                  lastCheckedPriorCheck = prepSnapshot.priorCheck;
                  if (priorLiveOutcome === "completed") {
                    tentativeClearedByProgress = true;
                  } else if (
                    priorLiveOutcome !== undefined &&
                    priorLiveOutcome !== "inconclusive"
                  ) {
                    const liveOwnedAfterUserInput =
                      prepSnapshot.hasReplacementPrompt ||
                      prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true;
                    if (!supersededPriorFailure(priorLiveOutcome, liveOwnedAfterUserInput)) {
                      priorHiddenFailure = priorLiveOutcome;
                      priorHiddenFailureOwnershipCheck = liveOwnedAfterUserInput
                        ? priorOwnershipCheck
                        : undefined;
                      priorHiddenFailureUnowned =
                        liveOwnedAfterUserInput &&
                        priorOwnershipCheck?.ownUserInputIndex !== undefined &&
                        observedPriorOwnUserInputIndex === undefined &&
                        priorLiveOutcome.evidenceId !== undefined;
                    }
                  }
                }
              }
              if (flavor.watchPromptOutcome !== undefined) {
                const watchBudget = yield* remainingSteerBudget;
                if (watchBudget !== undefined) {
                  const candidate = yield* watchPromptOutcomeBounded(
                    context.nativeThreadId,
                    context.turnOutcomeCheck ?? prepSnapshot.turnOutcomeCheck,
                    watchBudget,
                    replacementWatchOptions,
                  );
                  checkPromptOutcome = preferUsableOutcomeCheck(checkPromptOutcome, candidate);
                }
                if (
                  checkPromptOutcome !== undefined &&
                  priorHiddenFailure?.evidenceId !== undefined
                ) {
                  checkPromptOutcome = boundOutcomeCheck(
                    checkPromptOutcome,
                    priorHiddenFailure.evidenceId,
                  );
                }
              }
              // Reconcile the prior prompt watcher after replacement baseline capture so an error
              // written during baseline capture cannot be promoted to final_answer by the steer,
              // and re-check an unowned pre-replacement failure in case ownership committed meanwhile.
              let reconciledAfterBaseline = flavor.watchPromptOutcome === undefined;
              if (
                trackSteer &&
                !prepSnapshot.alreadyFailed &&
                (priorHiddenFailure === undefined || priorHiddenFailureUnowned) &&
                prepSnapshot.priorCheck !== undefined &&
                prepSnapshot.priorCheck.baselineUnavailable !== true
              ) {
                const reconcileBudget = yield* remainingSteerBudget;
                if (reconcileBudget !== undefined) {
                  let reconcileOutcome:
                    | AcpPromptOutcomeFailure
                    | "completed"
                    | "inconclusive"
                    | undefined = yield* checkTurnOutcomeFiltered(
                    context,
                    prepSnapshot.priorCheck,
                    {
                      timeout: reconcileBudget,
                      ...(recordPriorLiveOwnUserInput
                        ? {
                            onOwnUserInputIndex: (stepIndex: number) => {
                              observedPriorOwnUserInputIndex = stepIndex;
                            },
                          }
                        : {}),
                      ...(prepSnapshot.tentativeWakeFailure !== undefined ||
                      priorHiddenFailureUnowned
                        ? { reportProgress: true }
                        : {}),
                    },
                    remainingSteerBudget,
                  );
                  const reconcileIsUnownedCandidate =
                    reconcileOutcome !== undefined &&
                    reconcileOutcome !== "completed" &&
                    reconcileOutcome !== "inconclusive" &&
                    (prepSnapshot.hasReplacementPrompt ||
                      prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true) &&
                    reconcileOutcome.evidenceId !== undefined;
                  if (
                    observedPriorOwnUserInputIndex === undefined &&
                    (priorHiddenFailureUnowned || reconcileIsUnownedCandidate) &&
                    priorOwnershipCheck?.ownUserInputIndex !== undefined
                  ) {
                    const ownInputBudget = yield* remainingSteerBudget;
                    if (ownInputBudget !== undefined) {
                      observedPriorOwnUserInputIndex = yield* Effect.interruptible(
                        priorOwnershipCheck
                          .ownUserInputIndex()
                          .pipe(Effect.timeout(ownInputBudget)),
                      ).pipe(Effect.catchCause(() => Effect.undefined));
                    }
                  }
                  if (
                    reconcileOutcome !== undefined &&
                    reconcileOutcome !== "completed" &&
                    reconcileOutcome !== "inconclusive" &&
                    supersededPriorFailure(
                      reconcileOutcome,
                      prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true,
                    )
                  ) {
                    const recheckBudget = yield* remainingSteerBudget;
                    reconcileOutcome =
                      recheckBudget === undefined
                        ? ("inconclusive" as const)
                        : yield* checkTurnOutcomeFiltered(
                            context,
                            prepSnapshot.priorCheck,
                            {
                              timeout: recheckBudget,
                              ...(recordPriorLiveOwnUserInput
                                ? {
                                    onOwnUserInputIndex: (stepIndex: number) => {
                                      observedPriorOwnUserInputIndex = stepIndex;
                                    },
                                  }
                                : {}),
                              ...(prepSnapshot.tentativeWakeFailure !== undefined ||
                              priorHiddenFailureUnowned
                                ? { reportProgress: true }
                                : {}),
                            },
                            remainingSteerBudget,
                          );
                  }
                  if (
                    priorHiddenFailureUnowned &&
                    supersededPriorFailure(priorHiddenFailure, true)
                  ) {
                    priorHiddenFailure = undefined;
                    priorHiddenFailureUnowned = false;
                    priorHiddenFailureOwnershipCheck = undefined;
                  }
                  if (reconcileOutcome === "completed") {
                    reconciledAfterBaseline = true;
                    tentativeClearedByProgress = true;
                  } else if (reconcileOutcome === undefined) {
                    reconciledAfterBaseline = true;
                  } else if (
                    reconcileOutcome !== "inconclusive" &&
                    !supersededPriorFailure(
                      reconcileOutcome,
                      prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true,
                    )
                  ) {
                    reconciledAfterBaseline = true;
                    priorHiddenFailure = reconcileOutcome;
                    priorHiddenFailureOwnershipCheck =
                      prepSnapshot.hasReplacementPrompt ||
                      prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true
                        ? priorOwnershipCheck
                        : undefined;
                    priorHiddenFailureUnowned =
                      priorHiddenFailureOwnershipCheck?.ownUserInputIndex !== undefined &&
                      observedPriorOwnUserInputIndex === undefined &&
                      reconcileOutcome.evidenceId !== undefined;
                    const refreshBudget = yield* remainingSteerBudget;
                    if (refreshBudget !== undefined) {
                      const refreshed = yield* watchPromptOutcomeBounded(
                        context.nativeThreadId,
                        context.turnOutcomeCheck ?? prepSnapshot.turnOutcomeCheck,
                        refreshBudget,
                        replacementWatchOptions,
                      );
                      checkPromptOutcome = preferUsableOutcomeCheck(checkPromptOutcome, refreshed);
                    }
                    // Ownership may commit while refreshing the baseline; revalidate an unowned
                    // reconcile error before committing so a predecessor error cannot drop final_answer.
                    if (
                      priorHiddenFailureUnowned &&
                      observedPriorOwnUserInputIndex === undefined &&
                      priorOwnershipCheck?.ownUserInputIndex !== undefined
                    ) {
                      const postRefreshOwnBudget = yield* remainingSteerBudget;
                      if (postRefreshOwnBudget !== undefined) {
                        observedPriorOwnUserInputIndex = yield* Effect.interruptible(
                          priorOwnershipCheck
                            .ownUserInputIndex()
                            .pipe(Effect.timeout(postRefreshOwnBudget)),
                        ).pipe(Effect.catchCause(() => Effect.undefined));
                      }
                      if (supersededPriorFailure(priorHiddenFailure, true)) {
                        priorHiddenFailure = undefined;
                        priorHiddenFailureUnowned = false;
                        priorHiddenFailureOwnershipCheck = undefined;
                        const postRefreshRecheckBudget = yield* remainingSteerBudget;
                        if (postRefreshRecheckBudget !== undefined) {
                          const postRefreshOutcome = yield* checkTurnOutcomeFiltered(
                            context,
                            prepSnapshot.priorCheck,
                            {
                              timeout: postRefreshRecheckBudget,
                              ...(recordPriorLiveOwnUserInput
                                ? {
                                    onOwnUserInputIndex: (stepIndex: number) => {
                                      observedPriorOwnUserInputIndex = stepIndex;
                                    },
                                  }
                                : {}),
                              reportProgress: true,
                            },
                            remainingSteerBudget,
                          );
                          if (postRefreshOutcome === "completed") {
                            tentativeClearedByProgress = true;
                          } else if (postRefreshOutcome === "inconclusive") {
                            reconciledAfterBaseline = false;
                          } else if (
                            postRefreshOutcome !== undefined &&
                            !supersededPriorFailure(
                              postRefreshOutcome,
                              prepSnapshot.priorCheck.errorOwnedAfterOwnUserInput === true,
                            )
                          ) {
                            priorHiddenFailure = postRefreshOutcome;
                          }
                        } else {
                          reconciledAfterBaseline = false;
                        }
                      }
                    }
                    if (
                      checkPromptOutcome !== undefined &&
                      priorHiddenFailure?.evidenceId !== undefined
                    ) {
                      checkPromptOutcome = boundOutcomeCheck(
                        checkPromptOutcome,
                        priorHiddenFailure.evidenceId,
                      );
                    }
                  }
                }
              }
              const effectivePriorHiddenFailure =
                priorHiddenFailure ??
                (tentativeClearedByProgress ||
                supersededTentativeWakeFailure(prepSnapshot.tentativeWakeFailure)
                  ? undefined
                  : prepSnapshot.tentativeWakeFailure);
              const canRetryPrepare =
                attempt + 1 < maxSteerPrepareAttempts &&
                (yield* remainingSteerBudget) !== undefined;
              // Wait for any in-flight callback to finish before taking runtimeTransitionPermit so
              // Stop is not blocked behind steer admission if a callback holds runtimeCallbackPermit.
              yield* runtimeCallbackPermit.withPermit(
                Effect.gen(function* () {
                  if (
                    context.finalized ||
                    context.interrupted ||
                    context.pendingAmbiguousPreAttachWake.length === 0
                  ) {
                    return;
                  }
                  const resolveBudget = yield* remainingSteerBudget;
                  if (resolveBudget !== undefined) {
                    yield* resolvePendingAmbiguousPreAttachWake(
                      context,
                      Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                      { remainingBudget: remainingSteerBudget },
                    );
                  }
                }),
              );
              if (context.finalized || context.interrupted) return "ended" as const;
              const commitAttempt = yield* runtimeTransitionPermit.withPermit(
                runRuntimeCallbackAtGeneration(
                  generation,
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(activeTurn)) !== context ||
                      context.finalized ||
                      context.interrupted
                    ) {
                      return { _tag: "done" as const, value: "ended" as const };
                    }
                    if (
                      steerOptions?.expectedPromptSequence !== undefined &&
                      (yield* Ref.get(runtimeRestartRequired))
                    ) {
                      return { _tag: "done" as const, value: "ended" as const };
                    }
                    if (
                      steerOptions?.expectedPromptSequence !== undefined &&
                      (context.promptSequence !== steerOptions.expectedPromptSequence ||
                        context.pendingUserSteers > 0)
                    ) {
                      return { _tag: "done" as const, value: "superseded" as const };
                    }
                    const polledPendingFailures: Array<AcpPromptOutcomeFailure> = [];
                    if (trackSteer) {
                      for (const entry of context.pendingUsageOutcomeChecks) {
                        const belongsToPriorPrompt =
                          matchesActiveOutcomeCheck(
                            context,
                            entry.check,
                            entry.promptSequence ?? entry.attachedPromptSequence,
                          ) ||
                          (entry.preserveForContinuation === true &&
                            entry.attachedPromptSequence === context.promptSequence);
                        if (!belongsToPriorPrompt) continue;
                        const polled = yield* Deferred.poll(entry.outcome);
                        if (Option.isSome(polled)) {
                          const resolved = yield* polled.value;
                          if (
                            resolved !== undefined &&
                            resolved !== "completed" &&
                            resolved !== "inconclusive"
                          ) {
                            const candidateFailure =
                              entry.preserveForContinuation === true
                                ? stripOutcomeResumeWith(resolved)
                                : resolved;
                            const entryOwnedAfterUserInput =
                              entry.check.errorOwnedAfterOwnUserInput === true &&
                              entry.observedOwnUserInputIndex === undefined &&
                              sameOutcomeCheckIdentity(entry.check, priorOwnershipCheck);
                            if (
                              !supersededPriorFailure(candidateFailure, entryOwnedAfterUserInput)
                            ) {
                              polledPendingFailures.push(candidateFailure);
                            }
                          }
                        }
                      }
                    }
                    const polledPendingFailure = polledPendingFailures.length > 0;
                    const priorFailed =
                      steerOptions?.priorFailed === true ||
                      prepSnapshot.alreadyFailed ||
                      effectivePriorHiddenFailure !== undefined ||
                      polledPendingFailure ||
                      (context.capturedWakeFailure !== undefined &&
                        !context.capturedWakeFailureTentative) ||
                      (context.lastCheckedOutcomeFailure !== undefined &&
                        matchesActiveOutcomeCheck(
                          context,
                          context.lastCheckedOutcomeFailure.check,
                          context.lastCheckedOutcomeFailure.promptSequence,
                        ));
                    const hasNewUnawaitedUsageChecks =
                      trackSteer &&
                      [...context.pendingUsageOutcomeChecks].some(
                        (entry) =>
                          entry.source === "usage" &&
                          (matchesActiveOutcomeCheck(
                            context,
                            entry.check,
                            entry.promptSequence ?? entry.attachedPromptSequence,
                          ) ||
                            (entry.preserveForContinuation === true &&
                              entry.attachedPromptSequence === context.promptSequence)) &&
                          !awaitedPendingEntries.has(entry),
                      );
                    if (context.promptSequence !== prepSnapshot.promptSequence) {
                      return canRetryPrepare
                        ? { _tag: "retry" as const }
                        : { _tag: "done" as const, value: "ended" as const };
                    }
                    const usageChanged =
                      trackSteer &&
                      !priorFailed &&
                      (hasNewUnawaitedUsageChecks ||
                        context.usageUpdateCount !== prepSnapshot.usageUpdateCount);
                    if (canRetryPrepare && usageChanged) {
                      return { _tag: "retry" as const };
                    }
                    const priorReplyUnverified =
                      trackSteer &&
                      !priorFailed &&
                      (usageChanged ||
                        (flavor.watchPromptOutcome !== undefined && !reconciledAfterBaseline));
                    if (steerOptions?.onAdmitted !== undefined) {
                      yield* steerOptions.onAdmitted;
                    }
                    const hadPriorText =
                      lastAssistantReply(context) !== null ||
                      context.completedPreSteerReply !== null;
                    if (priorFailed || priorReplyUnverified) {
                      yield* closeTextStreams(context);
                      context.closingAssistantSegments.length = 0;
                      context.completedPreSteerReply = null;
                      if (priorFailed) {
                        context.tentativeFailedReplyClosed = false;
                      }
                    }
                    const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
                      context.nativeThreadId,
                    );
                    const seenAppContext =
                      context.appContextOffered ??
                      (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId);
                    const appContextEntries = unsentAcpAppContext(
                      turnInput.appContext,
                      seenAppContext,
                      isNativeSlashCommand,
                    );
                    const appContextBefore = context.appContextOffered;
                    const appContextOffered =
                      appContextEntries.length === 0
                        ? undefined
                        : mergeAcpAppContext(seenAppContext, appContextEntries);
                    const steerAppContext =
                      appContextOffered === undefined
                        ? undefined
                        : {
                            entries: appContextEntries,
                            offered: appContextOffered,
                            before: appContextBefore,
                            compactionMarker,
                            sequence: ++context.appContextSequence,
                          };
                    if (appContextOffered !== undefined) {
                      context.appContextOffered = appContextOffered;
                    }
                    const steerPrompt: Array<EffectAcpSchema.ContentBlock> = [
                      ...appContextEntries.map((entry) => ({
                        type: "text" as const,
                        text: formatAcpAppContextEntry(entry),
                      })),
                      { type: "text", text },
                      ...attachmentBlocks,
                    ];
                    const previousOutcomeCheck = context.latestOutcomeCheck;
                    let effectiveOutcomeCheck = checkPromptOutcome;
                    let reusedPriorWatcherFallback = false;
                    if (
                      (effectiveOutcomeCheck === undefined ||
                        effectiveOutcomeCheck.baselineUnavailable === true) &&
                      previousOutcomeCheck !== undefined &&
                      previousOutcomeCheck.baselineUnavailable !== true &&
                      context.promptSequence === prepSnapshot.promptSequence &&
                      sameOutcomeCheckIdentity(previousOutcomeCheck, prepSnapshot.priorCheck)
                    ) {
                      const fallbackUserInputOffsetDelta =
                        context.isContinuationTurn &&
                        !context.hasReplacementPrompt &&
                        previousOutcomeCheck.freshPostSettle === true
                          ? 0
                          : 1;
                      if (trackSteer) {
                        if (!priorFailed) {
                          effectiveOutcomeCheck = failureOnlyOutcomeCheck(
                            previousOutcomeCheck,
                            undefined,
                            { userInputOffsetDelta: fallbackUserInputOffsetDelta },
                          );
                          reusedPriorWatcherFallback = true;
                        } else if (steerOptions?.priorFailed !== true) {
                          const knownFailures: Array<AcpPromptOutcomeFailure> = [
                            ...(prepSnapshot.alreadyFailedFailure === undefined
                              ? []
                              : [prepSnapshot.alreadyFailedFailure]),
                            ...(effectivePriorHiddenFailure === undefined
                              ? []
                              : [effectivePriorHiddenFailure]),
                            ...polledPendingFailures,
                            ...(context.capturedWakeFailure !== undefined &&
                            !context.capturedWakeFailureTentative
                              ? [context.capturedWakeFailure]
                              : []),
                            ...(context.lastCheckedOutcomeFailure !== undefined &&
                            matchesActiveOutcomeCheck(
                              context,
                              context.lastCheckedOutcomeFailure.check,
                              context.lastCheckedOutcomeFailure.promptSequence,
                              previousOutcomeCheck,
                            )
                              ? [context.lastCheckedOutcomeFailure.failure]
                              : []),
                          ];
                          if (
                            knownFailures.length > 0 &&
                            knownFailures.every((failure) => failure.evidenceId !== undefined)
                          ) {
                            const maxEvidenceId = Math.max(
                              ...knownFailures.map((failure) => failure.evidenceId!),
                            );
                            effectiveOutcomeCheck = failureOnlyOutcomeCheck(
                              previousOutcomeCheck,
                              maxEvidenceId,
                              { userInputOffsetDelta: fallbackUserInputOffsetDelta },
                            );
                            reusedPriorWatcherFallback = true;
                          }
                        }
                      } else if (steerOptions?.priorFailureEvidenceId !== undefined) {
                        const retryEvidenceIds = [
                          steerOptions.priorFailureEvidenceId,
                          ...(context.capturedWakeFailure !== undefined &&
                          !context.capturedWakeFailureTentative &&
                          context.capturedWakeFailure.evidenceId !== undefined
                            ? [context.capturedWakeFailure.evidenceId]
                            : []),
                          ...(context.lastCheckedOutcomeFailure !== undefined &&
                          matchesActiveOutcomeCheck(
                            context,
                            context.lastCheckedOutcomeFailure.check,
                            context.lastCheckedOutcomeFailure.promptSequence,
                            previousOutcomeCheck,
                          ) &&
                          context.lastCheckedOutcomeFailure.failure.evidenceId !== undefined
                            ? [context.lastCheckedOutcomeFailure.failure.evidenceId]
                            : []),
                        ];
                        effectiveOutcomeCheck = failureOnlyOutcomeCheck(
                          previousOutcomeCheck,
                          Math.max(...retryEvidenceIds),
                          { userInputOffsetDelta: fallbackUserInputOffsetDelta },
                        );
                        reusedPriorWatcherFallback = true;
                      }
                    }
                    const polledEvidenceIds = polledPendingFailures
                      .map((failure) => failure.evidenceId)
                      .filter((evidenceId): evidenceId is number => evidenceId !== undefined);
                    if (effectiveOutcomeCheck !== undefined && polledEvidenceIds.length > 0) {
                      effectiveOutcomeCheck = boundOutcomeCheck(
                        effectiveOutcomeCheck,
                        Math.max(...polledEvidenceIds),
                      );
                    }
                    if (
                      !reusedPriorWatcherFallback &&
                      effectiveOutcomeCheck !== undefined &&
                      effectiveOutcomeCheck.baselineUnavailable !== true
                    ) {
                      effectiveOutcomeCheck =
                        boundOutcomeCheckToOwnUserInput(effectiveOutcomeCheck);
                    }
                    // The steer prompt carries the turn on, also past a prompt that already settled.
                    context.turnOutcomeCheck = turnStartOutcomeCheck(
                      context.turnOutcomeCheck,
                      effectiveOutcomeCheck,
                    );
                    context.latestOutcomeCheck = effectiveOutcomeCheck;
                    context.hasReplacementPrompt = true;
                    if (
                      context.promptCountBaseline !== undefined ||
                      context.countFromSessionStart
                    ) {
                      context.sentPromptCount += 1;
                    } else if (
                      !reusedPriorWatcherFallback &&
                      effectiveOutcomeCheck !== undefined &&
                      effectiveOutcomeCheck.baselineUnavailable !== true
                    ) {
                      const unwrappedCheck = unwrapOutcomeCheck(effectiveOutcomeCheck);
                      context.promptCountBaseline = unwrappedCheck;
                      context.sentPromptCount = 1;
                      const remainingUnanchored =
                        unwrappedCheck?.remainingUnanchoredPriorPromptCount;
                      if (
                        remainingUnanchored !== undefined &&
                        remainingUnanchored < context.unanchoredPromptTexts.length
                      ) {
                        context.unanchoredPromptTexts.splice(
                          0,
                          context.unanchoredPromptTexts.length - remainingUnanchored,
                        );
                      }
                    } else if (
                      reusedPriorWatcherFallback &&
                      previousOutcomeCheck !== undefined &&
                      previousOutcomeCheck.baselineUnavailable !== true &&
                      previousOutcomeCheck.freshPostSettle === true
                    ) {
                      context.promptCountBaseline = unwrapOutcomeCheck(previousOutcomeCheck);
                      context.sentPromptCount = 1;
                    } else if (flavor.watchPromptOutcome !== undefined) {
                      context.unanchoredPromptTexts.push(
                        unanchoredPromptTextNeedle(turnInput.message.text),
                      );
                    }
                    if (isUserSteer) {
                      context.hasSteeredPrompt = true;
                    }
                    context.capturedWakeFailure = undefined;
                    context.capturedWakeFailureTentative = false;
                    context.capturedWakeFailureOwnershipCheck = undefined;
                    context.lastCheckedOutcomeFailure = undefined;
                    // Retire preserved inter-turn wake checks once a steer takes over the turn so
                    // late callbacks from an earlier turn cannot fail the clean steered reply.
                    for (const entry of Array.from(context.pendingUsageOutcomeChecks)) {
                      if (entry.preserveForContinuation === true) {
                        entry.retired = true;
                        entry.preserveForContinuation = false;
                        entry.attachedTurn = null;
                        entry.attachedTo = null;
                        entry.attachedPromptSequence = null;
                        context.pendingUsageOutcomeChecks.delete(entry);
                      }
                    }
                    const released = context.foregroundIdle;
                    context.foregroundIdle = yield* Deferred.make<void>();
                    const wasPromptSettled = context.promptSettled;
                    const wasReplyOpen = context.replyOpen;
                    context.promptSettled = false;
                    context.promptSettledStatus = null;
                    context.backgroundFinalizeGeneration += 1;
                    context.promptSentAt = yield* Clock.currentTimeMillis;
                    const previousPromptSettled = yield* Deferred.isDone(context.promptWireSettled);
                    let steerDeferred = false;
                    if (trackSteer && context.steerBoundary !== undefined) {
                      const existingReply =
                        priorFailed ||
                        priorReplyUnverified ||
                        context.failedPreSteerPrompt !== null ||
                        context.tentativeFailedReplyClosed
                          ? null
                          : lastAssistantReply(context);
                      const decision = context.steerBoundary.onSteerQueued({
                        previousPromptSettled: previousPromptSettled || wasPromptSettled,
                        hasPendingSteers: context.pendingPromptSteers.length > 0,
                        hasAssistantReply:
                          existingReply !== null &&
                          existingReply.finalAnswer !== true &&
                          existingReply.text.trim().length > 0,
                      });
                      if (decision === "finalize_prior_reply" && existingReply !== null) {
                        // Close and mark the finished prior reply before the steer prompt launches
                        // so an immediate steer chunk cannot merge into the previous segment.
                        yield* finalizePreSteerReply(context, existingReply);
                      } else if (decision === "defer") {
                        steerDeferred = true;
                        pendingSteer = {
                          messageId: turnInput.message.messageId,
                          dispatched,
                          attemptDispatched: null,
                          pendingEmitted: false,
                          released: false,
                        };
                        context.pendingPromptSteers.push(pendingSteer);
                      }
                    }
                    const priorReplyAlreadyClosedByUsage =
                      flavor.replyEndsWithUsageUpdate === true && hadPriorText && !wasReplyOpen;
                    if (
                      priorFailed &&
                      ((!previousPromptSettled &&
                        !priorReplyAlreadyClosedByUsage &&
                        context.currentPromptWireSettled !== null) ||
                        (previousPromptSettled &&
                          ((wasReplyOpen && flavor.replyEndsWithUsageUpdate === true) ||
                            steerDeferred)))
                    ) {
                      context.failedPreSteerPrompt = {
                        sequence: context.promptSequence,
                        wireSettled: previousPromptSettled
                          ? null
                          : context.currentPromptWireSettled,
                      };
                    } else if (
                      steerOptions?.priorFailed === true &&
                      previousPromptSettled &&
                      !priorReplyAlreadyClosedByUsage &&
                      flavor.replyEndsWithUsageUpdate === true
                    ) {
                      context.failedPreSteerPrompt = {
                        sequence: context.promptSequence,
                        wireSettled: null,
                        tentative: true,
                      };
                    } else if (previousPromptSettled && !priorFailed) {
                      context.failedPreSteerPrompt = null;
                    }
                    if (previousPromptSettled) {
                      context.replyOpen = false;
                      context.promptWireSettled = yield* Deferred.make<void, never>();
                      context.promptDispatched = yield* Deferred.make<void, never>();
                    }
                    if (promptInactivityTimeoutMillis !== undefined) {
                      context.inactivityOutcomeCheck = effectiveOutcomeCheck;
                      const watchdog = context.inactivityWatchdog;
                      // Replacing an unsettled prompt does not record provider progress.
                      if (watchdog === undefined || previousPromptSettled) {
                        if (watchdog !== undefined) {
                          yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
                        }
                        context.inactivityWatchdog = yield* watchPromptInactivity(
                          context,
                          generation,
                          promptInactivityTimeoutMillis,
                          context.promptDispatched,
                        ).pipe(Effect.forkIn(sessionScope));
                      }
                    }
                    const releasedForSteer = context.foregroundIdle;
                    // Once the open prompt has settled, the steer goes out as a plain prompt.
                    const steerMeta = previousPromptSettled ? undefined : flavor.steerPromptMeta;
                    const trackedSteer = pendingSteer;
                    const runPromptAttempt = Effect.fnUntraced(function* (
                      payload: Omit<EffectAcpSchema.PromptRequest, "sessionId">,
                    ) {
                      if (trackedSteer === undefined) {
                        return yield* runtime.prompt(payload, {
                          dispatched,
                          released: releasedForSteer,
                        });
                      }
                      const attempt = yield* Deferred.make<void, never>();
                      trackedSteer.attemptDispatched = attempt;
                      const forward = yield* Deferred.await(attempt).pipe(
                        Effect.andThen(Deferred.succeed(dispatched, undefined)),
                        Effect.forkIn(sessionScope),
                      );
                      return yield* runtime
                        .prompt(payload, { dispatched: attempt, released: releasedForSteer })
                        .pipe(
                          Effect.ensuring(
                            Deferred.isDone(attempt).pipe(
                              Effect.flatMap((done) =>
                                done ? Deferred.succeed(dispatched, undefined) : Effect.void,
                              ),
                              Effect.andThen(Fiber.interrupt(forward)),
                            ),
                          ),
                        );
                    });
                    const steerOwnWireSettled = yield* Deferred.make<void, never>();
                    yield* followPrompt(
                      context,
                      (superseded) =>
                        sendPromptWhenIdle(
                          context,
                          () =>
                            runPromptAttempt({
                              prompt: steerPrompt,
                              ...(steerMeta === undefined ? {} : { _meta: steerMeta }),
                            }).pipe(
                              // The turn ended before it took the steer, so it starts the next
                              // prompt, unless Stop or a later steer came first.
                              Effect.catchIf(
                                (error) =>
                                  steerMeta !== undefined &&
                                  error._tag === "AcpRequestError" &&
                                  error.code === -32600 &&
                                  !context.interrupted &&
                                  !context.finalized &&
                                  !superseded(),
                                () => runPromptAttempt({ prompt: steerPrompt }),
                              ),
                              Effect.tapError(() =>
                                trackedSteer !== undefined
                                  ? runRuntimeCallbackAtGeneration(
                                      generation,
                                      Effect.gen(function* () {
                                        trackedSteer.attemptDispatched = null;
                                        // Output from an earlier reply may have released this steer
                                        // while its rejected RPC was in flight: revert it to pending
                                        // so a retry or failed settlement still accounts for it.
                                        if (
                                          context.finalized ||
                                          superseded() ||
                                          !trackedSteer.released
                                        )
                                          return;
                                        trackedSteer.released = false;
                                        trackedSteer.pendingEmitted = false;
                                        if (!context.pendingPromptSteers.includes(trackedSteer)) {
                                          context.pendingPromptSteers.push(trackedSteer);
                                        }
                                        yield* emitPendingSteer(context, trackedSteer);
                                      }),
                                    )
                                  : Effect.void,
                              ),
                            ),
                          superseded,
                        ).pipe(
                          Effect.tapError(() =>
                            trackSteer && context.steerBoundary !== undefined && superseded()
                              ? runRuntimeCallbackAtGeneration(
                                  generation,
                                  Effect.gen(function* () {
                                    if (context.finalized) return;
                                    if (trackedSteer !== undefined) {
                                      const idx = context.pendingPromptSteers.indexOf(trackedSteer);
                                      if (idx !== -1) context.pendingPromptSteers.splice(idx, 1);
                                      if (yield* Deferred.isDone(trackedSteer.dispatched)) {
                                        if (trackedSteer.released) {
                                          trackedSteer.released = false;
                                          trackedSteer.pendingEmitted = false;
                                        }
                                        yield* emitPendingSteer(context, trackedSteer);
                                      }
                                    } else if (yield* Deferred.isDone(dispatched)) {
                                      yield* emitSteerStatus(
                                        context,
                                        turnInput.message.messageId,
                                        "pending",
                                      );
                                    }
                                  }),
                                )
                              : Effect.void,
                          ),
                        ),
                      {
                        generation,
                        checkPromptOutcome: effectiveOutcomeCheck,
                        promptParts: null,
                        appContext: steerAppContext,
                        compactSession: undefined,
                        ownWireSettled: steerOwnWireSettled,
                      },
                    ).pipe(Effect.forkIn(sessionScope));
                    if (isUserSteer) {
                      context.outcomeRetryPendingSequence = null;
                      const supersededRetryFiber = context.outcomeRetryFiber;
                      context.outcomeRetryFiber = undefined;
                      if (supersededRetryFiber !== undefined) {
                        yield* Fiber.interrupt(supersededRetryFiber).pipe(
                          Effect.forkDetach,
                          Effect.asVoid,
                        );
                      }
                    }
                    yield* Deferred.succeed(released, undefined);
                    return { _tag: "done" as const, value: "steered" as const };
                  }),
                ),
              );
              if (Option.isNone(commitAttempt)) return "ended" as const;
              if (commitAttempt.value._tag === "done") return commitAttempt.value.value;
            }
            return "ended" as const;
          });
          const committed = isUserSteer
            ? yield* Effect.acquireUseRelease(
                Effect.gen(function* () {
                  if (context.pendingUserSteers === 0) {
                    context.pendingUserSteersDrained = yield* Deferred.make<void>();
                  }
                  context.pendingUserSteers += 1;
                }),
                () => prepareAndCommitSteer,
                () =>
                  Effect.gen(function* () {
                    context.pendingUserSteers = Math.max(0, context.pendingUserSteers - 1);
                    if (context.pendingUserSteers === 0) {
                      const drained = context.pendingUserSteersDrained;
                      context.pendingUserSteersDrained = null;
                      if (drained !== null) {
                        yield* Deferred.succeed(drained, undefined);
                      }
                    }
                  }),
              )
            : yield* prepareAndCommitSteer;
          if (committed === "superseded") return;
          if (committed !== "steered") {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
            });
          }
          const promptDispatched = context.promptDispatched;
          // The provider prompt lives on if its caller stops waiting for dispatch.
          const dispatch = yield* Effect.raceFirst(
            Deferred.await(dispatched).pipe(Effect.as(true)),
            Deferred.await(context.completed).pipe(Effect.andThen(Deferred.isDone(dispatched))),
          ).pipe(
            Effect.tap((accepted) =>
              Effect.gen(function* () {
                if (accepted) yield* Deferred.succeed(promptDispatched, undefined);
                if (pendingSteer === undefined) return;
                const steer = pendingSteer;
                yield* runRuntimeCallbackAtGeneration(
                  generation,
                  Effect.gen(function* () {
                    if (!accepted) {
                      const idx = context.pendingPromptSteers.indexOf(steer);
                      if (idx !== -1) context.pendingPromptSteers.splice(idx, 1);
                      return;
                    }
                    if (!context.finalized && context.pendingPromptSteers.includes(steer)) {
                      yield* emitPendingSteer(context, steer);
                    }
                  }),
                );
              }),
            ),
            Effect.forkIn(sessionScope),
          );
          if (!(yield* Fiber.join(dispatch))) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver,
              detail: `Provider turn ${turnInput.providerTurnId} ended before it could be steered.`,
            });
          }
        });

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.set(continuationClosed, true);
                yield* Ref.update(continuationGeneration, (value) => value + 1);
              }),
            );
            // A session released mid-prompt (worktree handoff) never sees its prompt settle.
            const openTurn = yield* Ref.get(activeTurn);
            if (openTurn !== null && !openTurn.finalized) {
              openTurn.interrupted = true;
              yield* finalizeTurn(openTurn, "interrupted");
            }
            const requests = [...(yield* Ref.get(pendingRuntimeRequests)).values()];
            yield* Effect.forEach(
              requests,
              (request) =>
                request.type === "approval"
                  ? Deferred.succeed(request.decision, "cancel").pipe(Effect.ignore)
                  : Deferred.succeed(request.answers, null).pipe(Effect.ignore),
              { discard: true },
            );
            const closingError = new EffectAcpErrors.AcpTransportError({
              detail: "The ACP session closed before its admitted response reached the transport",
              cause: "ACP session transport closed",
            });
            yield* Effect.forEach(
              requests,
              (request) => Deferred.fail(request.nativeResponseAcknowledgement, closingError),
              { discard: true },
            );
            const transportHadOutstandingResponses = yield* closeNativeTransport;
            const sessionCapabilities =
              started.initializeResult.agentCapabilities?.sessionCapabilities;
            if (sessionCapabilities?.close != null) {
              yield* runtimeTransitionPermit.withPermitsIfAvailable(1)(
                Effect.gen(function* () {
                  const teardownState = yield* Ref.get(runtimeTeardownState);
                  const restartRequired = yield* Ref.get(runtimeRestartRequired);
                  if (
                    teardownState._tag === "Idle" &&
                    !restartRequired &&
                    !transportHadOutstandingResponses
                  ) {
                    // Finalizers can't be interrupted, so an agent that never
                    // answers would keep its process and this scope open.
                    yield* runtime
                      .closeSession()
                      .pipe(Effect.timeoutOption("10 seconds"), Effect.ignore);
                  }
                }),
              );
            }
            if (flavor.assertComplete !== undefined) {
              yield* flavor.assertComplete.pipe(Effect.orDie);
            }
            if (runtimeScope !== undefined) {
              yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
            }
          }),
        );

        // A replacement agent can negotiate capabilities the initial agent did not have.
        const canReportBackgroundWork =
          continuationRequests !== undefined &&
          (flavor.followAgentWorkState === true || Boolean(flavor.enablePostSettleContinuation));
        const sessionHasPendingBackgroundWork = Effect.gen(function* () {
          if (!postSettleContinuationEnabled && !followsAgentWorkState) return false;
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (
            followsAgentWorkState &&
            rootSessionId !== null &&
            hasWorkingDescendant(rootSessionId)
          )
            return true;
          if (
            followsAgentWorkState &&
            (agentWork?.state === "running" ||
              agentWork?.state === "requires_action" ||
              agentRequests.size > 0)
          )
            return true;
          if ((yield* bufferedWakeCount) > 0) return true;
          if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
          if (yield* Ref.get(continuationRequested)) return true;
          if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
          const active = yield* Ref.get(activeTurn);
          if (
            active !== null &&
            [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
          ) {
            return true;
          }
          const carryover = yield* Ref.get(carryoverSubagents);
          if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
            return true;
          }
          return false;
        });
        const sessionRuntime: ProviderAdapter.ProviderAdapterV2SessionRuntime = {
          instanceId: options.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return providerSession;
          },
          canResumeAfterRestart: canLoadSession || canResumeSession,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          ...(flavor.getModelContextWindow === undefined
            ? {}
            : {
                getModelContextWindow: (selection) => {
                  const session = Ref.getUnsafe(activeSessionSetup);
                  return session === null
                    ? undefined
                    : flavor.getModelContextWindow?.(selection, session);
                },
              }),
          ...(canReportBackgroundWork
            ? { hasPendingBackgroundWork: sessionHasPendingBackgroundWork }
            : {}),
          // Root-subscription probe: only T3's own trailing transcript reads. Replacement checks
          // (includeSubagents) keep the session-wide answer they used before this probe existed.
          hasPendingBackgroundWorkForThread: (providerThread, options) =>
            options?.includeSubagents === true
              ? canReportBackgroundWork
                ? sessionHasPendingBackgroundWork
                : Effect.succeed(false)
              : Effect.sync(() =>
                  [...trailingTranscriptDrains].some(
                    (subagent) =>
                      subagent.rootSessionId === providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
          ensureThread: Effect.fn("AcpAdapterV2.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterV2EnsureThreadInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  if (threadInput.forceNewNativeThread) {
                    const currentTurn = yield* Ref.get(activeTurn);
                    const pendingWork = yield* (
                      sessionRuntime.hasPendingBackgroundWork ?? Effect.succeed(false)
                    );
                    if (currentTurn !== null || pendingWork)
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail:
                          "Cannot replace ACP session while a turn or background work is active",
                      });
                    yield* awaitRuntimeTeardown();
                    const previousItemIdentityVersion = itemIdentityVersion;
                    itemIdentityVersion = 2;
                    prepareTerminalEnvironment(yield* readMcpContext(threadInput.threadId));
                    yield* startReplacementAcpRuntime(threadInput.threadId, (candidate) =>
                      commitReplacementSession(threadInput.threadId, candidate),
                    ).pipe(
                      Effect.tapError(() =>
                        Effect.sync(() => {
                          itemIdentityVersion = previousItemIdentityVersion;
                        }),
                      ),
                    );
                  }
                  const now = yield* DateTime.now;
                  const sessionId = yield* Ref.get(activeSessionId);
                  if (sessionId === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP runtime did not produce a session id",
                    });
                  }
                  const created = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: threadInput.threadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: sessionId,
                    ...(itemIdentityVersion === undefined ? {} : { itemIdentityVersion }),
                    now,
                  });
                  const replayedUsage = (yield* Ref.get(contextUsageBySessionId)).get(sessionId);
                  const contextUsage =
                    replayedUsage == null
                      ? null
                      : yield* withModelContextWindow(sessionId, replayedUsage);
                  if (contextUsage !== null) {
                    yield* Ref.update(contextUsageBySessionId, (current) =>
                      new Map(current).set(sessionId, contextUsage),
                    );
                  }
                  const providerThread =
                    threadInput.forceNewNativeThread && threadInput.existingProviderThread
                      ? { ...created, id: threadInput.existingProviderThread.id }
                      : { ...created, contextUsage };
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("AcpAdapterV2.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly modelSelection?: ModelSelection;
              readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
            }) {
              if (threadInput.providerThread.status === "error") {
                // A broken turn left this native history unusable; the caller recovers in a fresh session.
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: "The native session history is unusable.",
                });
              }
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const sessionId = yield* nativeThreadId(driver, threadInput.providerThread);
                  const previousItemIdentityVersion = itemIdentityVersion;
                  useProviderThreadIdentity(threadInput.providerThread);
                  const restorePreviousItemIdentity = Effect.sync(() => {
                    itemIdentityVersion = previousItemIdentityVersion;
                  });
                  const restartAfterInterrupt = yield* restartRuntimeAfterTeardownIfRequired(
                    threadInput.providerThread.appThreadId,
                  ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                  if ((yield* Ref.get(activeSessionId)) !== sessionId || restartAfterInterrupt) {
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const activated = yield* activateSession(
                      sessionId,
                      threadInput.providerThread.appThreadId,
                    ).pipe(Effect.tapError(() => restorePreviousItemIdentity));
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    const nextSelection = threadInput.modelSelection ?? input.modelSelection;
                    const nextRuntimePolicy = threadInput.runtimePolicy ?? input.runtimePolicy;
                    yield* configureSession(activated, nextSelection, nextRuntimePolicy).pipe(
                      Effect.onError(() => Ref.set(activeSessionId, null)),
                    );
                    yield* Ref.set(activeSelection, nextSelection);
                    yield* Ref.set(activeInteractionMode, nextRuntimePolicy.interactionMode);
                  }
                  const now = yield* DateTime.now;
                  return {
                    ...threadInput.providerThread,
                    providerSessionId: input.providerSessionId,
                    status: "idle" as const,
                    updatedAt: now,
                  };
                }),
              );
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          startTurn,
          ...(compactsContext
            ? {
                compactThread: Effect.fn("AcpAdapterV2.compactThread")(function* (
                  turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
                ) {
                  return yield* startTurn({
                    ...turnInput,
                    message: { ...turnInput.message, text: "/compact" },
                  });
                }),
              }
            : {}),
          steerTurn: Effect.fn("AcpAdapterV2.steerTurn")(
            function* (turnInput) {
              if (steersWithPrompt) return yield* steerWithPrompt(turnInput);
              const steering = flavor.steering;
              // A text-only steer leaves attachments to the orchestrator's restart.
              if (
                steering === undefined ||
                (turnInput.message.attachments.length > 0 &&
                  flavor.capabilities.turns.activeSteeringAcceptsAttachments === false)
              ) {
                return yield* new ProviderAdapter.ProviderAdapterSteerRunUnsupportedError({
                  driver,
                  providerThreadId: turnInput.providerThread.id,
                });
              }
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                });
              }
              // An agent that drops an early cancel drops an early steer too.
              const startHold = flavor.cancelAfterPromptStarts;
              if (startHold !== undefined) {
                yield* Deferred.await(context.promptStarted).pipe(
                  Effect.timeoutOption(startHold.bound),
                );
              }
              const text = yield* providerMessageTextWithAttachmentPaths({
                text: turnInput.message.text,
                attachments: turnInput.message.attachments,
                resolveAttachmentPath: host.resolveAttachmentPath,
                resolveExtractedTextPath: host.resolveExtractedTextPath,
              });
              const images = yield* imageAttachmentBlocks(turnInput.message.attachments);
              const isNativeSlashCommand = turnInput.message.text.trimStart().startsWith("/");
              const compactionMarker = (yield* Ref.get(compactionMarkers)).get(
                context.nativeThreadId,
              );
              const seenAppContext =
                context.appContextOffered ??
                (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId);
              const appContextEntries = unsentAcpAppContext(
                turnInput.appContext,
                seenAppContext,
                isNativeSlashCommand,
              );
              const steerText =
                appContextEntries.length === 0
                  ? text
                  : text.length > 0
                    ? `${appContextEntries.map(formatAcpAppContextEntry).join("\n")}\n\n${text}`
                    : appContextEntries.map(formatAcpAppContextEntry).join("\n");
              const appContextSequence =
                appContextEntries.length === 0 ? 0 : ++context.appContextSequence;
              const steerId = yield* steering.send(
                runtime,
                context.nativeThreadId,
                steerText,
                images,
              );
              let steerConfirmed = true;
              if (steerId !== undefined) {
                const injected = steerInjection(steerId);
                // The agent reads a steer at its next step. One that lands after the last
                // step is dropped, and the turn settles right after; the orchestrator then
                // sends it as a follow-up. The bound keeps Stop from queueing behind a tool.
                const outcome = yield* Effect.raceFirst(
                  Deferred.await(injected).pipe(Effect.as("injected" as const)),
                  Deferred.await(context.promptWireSettled).pipe(Effect.as("settled" as const)),
                ).pipe(Effect.timeoutOption(STEER_DELIVERY_BOUND));
                steerInjections.delete(steerId);
                if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
                  });
                }
                // A steer still unread at the bound may yet be dropped, so its notes stay unsent.
                steerConfirmed = yield* Deferred.isDone(injected);
              }
              if (
                steerConfirmed &&
                appContextEntries.length > 0 &&
                !context.interrupted &&
                (yield* Ref.get(compactionMarkers)).get(context.nativeThreadId) === compactionMarker
              ) {
                context.appContextOffered = mergeAcpAppContext(
                  context.appContextOffered ??
                    (yield* Ref.get(deliveredAppContext)).get(context.nativeThreadId),
                  appContextEntries,
                );
                yield* commitAcpAppContext({
                  context,
                  entries: appContextEntries,
                  compactionMarker,
                  sequence: appContextSequence,
                });
              }
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterSteerRunUnsupportedError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterSteerRunError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          // The held turn already waits on these commands; their tool calls carry no task id,
          // so any id matches while one runs on this thread.
          ...(flavor.toolOutlivesPrompt === undefined
            ? {}
            : {
                awaitBackgroundTasks: Effect.fn("AcpAdapterV2.awaitBackgroundTasks")(function* ({
                  providerThread,
                  taskIds,
                  awaited,
                }) {
                  const outlives = flavor.toolOutlivesPrompt;
                  const context = yield* Ref.get(activeTurn);
                  if (
                    outlives === undefined ||
                    !defersFinalizeForBackgroundWork ||
                    context === null ||
                    context.finalized ||
                    context.nativeThreadId !== providerThread.nativeThreadRef?.nativeId
                  ) {
                    return { matched: [] };
                  }
                  const runningOutliving = [...context.tools.values()].filter(
                    (tool) => toolStatus(tool.status) === "running" && outlives(tool),
                  );
                  if (awaited) {
                    if (runningOutliving.length === 0) return { matched: [] };
                    for (const tool of runningOutliving) {
                      context.unawaitedToolCallIds.delete(tool.toolCallId);
                    }
                    return { matched: [...new Set(taskIds)] };
                  }
                  const held = runningOutliving.filter(
                    (tool) => !context.unawaitedToolCallIds.has(tool.toolCallId),
                  );
                  if (held.length === 0) return { matched: [] };
                  for (const tool of held) {
                    context.unawaitedToolCallIds.add(tool.toolCallId);
                    context.adoptedPendingWakeToolIds.delete(tool.toolCallId);
                  }
                  yield* rearmDeferredFinalize(context);
                  return { matched: [...new Set(taskIds)] };
                }),
              }),
          interruptTurn: Effect.fn("AcpAdapterV2.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterV2InterruptInput) {
              return yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* restore(runtimeTransitionPermit.take(1));
                  // Stop's caller times out on this call. The transition runs in its own fiber so
                  // a stalled hard teardown keeps its state and permit without holding the caller.
                  const transitionFiber = yield* Effect.gen(function* () {
                    const transition = yield* Effect.gen(function* () {
                      const interruptContext = yield* Ref.get(activeTurn);
                      if (
                        followsAgentWorkState &&
                        turnInput.requestRuntimeRestart === true &&
                        (interruptContext === null ||
                          interruptContext.providerTurnId === turnInput.providerTurnId)
                      ) {
                        // ACP cancel leaves native children alive; close confirms session-wide Stop.
                        pendingStopCloseTurn = interruptContext;
                        // Interruptible, or neither this timeout nor the caller's could end a hung close.
                        const closed = yield* restore(
                          runtime
                            .closeSession()
                            .pipe(Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS)),
                        ).pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterProtocolError({
                                driver,
                                detail:
                                  "The agent refused to close its session; background work may still run",
                                cause,
                              }),
                          ),
                        );
                        if (Option.isNone(closed)) {
                          return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                            driver,
                            providerThreadId: turnInput.providerThread.id,
                            providerTurnId: turnInput.providerTurnId,
                            timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                          });
                        }
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            // Callbacks can settle the turn while close is awaiting confirmation.
                            const context = yield* Ref.get(activeTurn);
                            const carryover = yield* Ref.get(carryoverSubagents);
                            yield* Ref.set(stoppedRunQuarantine, true);
                            yield* requireRuntimeRestart;
                            agentWork = null;
                            agentRequests.clear();
                            nativeChildren.clear();
                            yield* quarantineStoppedRun();
                            if (context !== null) context.interrupted = true;
                            yield* cancelPendingRuntimeRequests();
                            yield* terminalizeCarryoverSubagents(carryover);
                            if (context !== null) {
                              yield* finalizeTurn(context, "interrupted");
                            }
                          }),
                        );
                        return undefined;
                      }
                      const softSteerCandidate =
                        flavor.preserveRuntimeOnSettledInterrupt === true &&
                        turnInput.requestRuntimeRestart !== true &&
                        interruptContext?.providerTurnId === turnInput.providerTurnId;
                      // Native return can precede its callback; drain responses under the permit and check wire settlement before cancel.
                      let settledSoftInterrupt = false;
                      if (softSteerCandidate && interruptContext !== null) {
                        const promptSettledUnderPermit = yield* runtimeCallbackPermit.withPermit(
                          awaitAdmittedNativeResponses.pipe(
                            Effect.andThen(
                              Effect.sync(() => interruptContext.promptSettled === true),
                            ),
                          ),
                        );
                        const wireSettled = yield* Deferred.isDone(
                          interruptContext.promptWireSettled,
                        );
                        settledSoftInterrupt = promptSettledUnderPermit || wireSettled;
                      }
                      const restartRuntime =
                        !settledSoftInterrupt &&
                        (turnInput.requestRuntimeRestart === true ||
                          flavor.restartRuntimeOnEveryInterrupt === true);
                      const hardRestart =
                        restartRuntime && flavor.terminateRuntimeProcessGroupOnInterrupt === true;
                      if (hardRestart) {
                        const teardownState = yield* Ref.get(runtimeTeardownState);
                        if (teardownState._tag === "Failed") {
                          return yield* teardownState.error;
                        }
                        if (teardownState._tag === "InProgress") {
                          yield* Effect.logInfo(
                            "ACP interrupt awaiting in-progress hard teardown",
                            {
                              driver,
                              providerTurnId: turnInput.providerTurnId,
                            },
                          );
                          yield* Deferred.await(teardownState.completed);
                          return undefined;
                        }
                      }
                      const context = interruptContext;
                      if (context?.providerTurnId !== turnInput.providerTurnId) {
                        // Contain orphan runtimes on Stop; session-wide teardown must not touch another active turn.
                        const containOrphanRuntime =
                          context === null &&
                          hardRestart &&
                          turnInput.requestRuntimeRestart === true;
                        const clearSettledBackgroundWork =
                          context === null &&
                          !hardRestart &&
                          turnInput.requestRuntimeRestart === true &&
                          (yield* sessionHasPendingBackgroundWork);
                        yield* Effect.logWarning(
                          containOrphanRuntime
                            ? "ACP Stop raced a soft interrupt that cleared the turn; containing the orphan runtime"
                            : clearSettledBackgroundWork
                              ? "ACP Stop arrived with settled-turn background work; clearing pending work and restarting runtime"
                              : "ACP interrupt raced transport teardown or a prior Stop; treating as already interrupted",
                          {
                            driver,
                            requestedProviderTurnId: turnInput.providerTurnId,
                            activeProviderTurnId: context?.providerTurnId ?? null,
                            hardRestart,
                            requestRuntimeRestart: turnInput.requestRuntimeRestart === true,
                            teardownState: (yield* Ref.get(runtimeTeardownState))._tag,
                          },
                        );
                        if (containOrphanRuntime) {
                          const teardownBarrier = yield* Deferred.make<
                            void,
                            ProviderAdapter.ProviderAdapterProtocolError
                          >();
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                              yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                              yield* Ref.set(runtimeTeardownState, {
                                _tag: "InProgress",
                                completed: teardownBarrier,
                              });
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                          yield* quarantineStoppedRun();
                          yield* cancelPendingRuntimeRequests();
                          yield* terminalizeCarryoverSubagents(orphanCarryover);
                          if (runtime.terminateProcessGroup === undefined) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          const teardownExit = yield* runtime.terminateProcessGroup.pipe(
                            Effect.exit,
                          );
                          if (Exit.isFailure(teardownExit)) {
                            const error = new ProviderAdapter.ProviderAdapterProtocolError({
                              driver,
                              detail:
                                "ACP orphan runtime process-group teardown failed; the session is poisoned",
                              payload: Cause.squash(teardownExit.cause),
                            });
                            yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                            yield* Deferred.fail(teardownBarrier, error).pipe(Effect.ignore);
                            return yield* error;
                          }
                          yield* requireRuntimeRestart;
                          yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                          yield* Deferred.succeed(teardownBarrier, undefined).pipe(Effect.ignore);
                        } else if (clearSettledBackgroundWork) {
                          // Work that outlived its turn runs in the agent process, so Stop retires it.
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              yield* quarantineNativeTransportAtGeneration(
                                yield* Ref.get(runtimeCallbackGeneration),
                              );
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          yield* requireRuntimeRestart;
                          if (runtimeScope !== undefined) {
                            yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
                          }
                          // Client terminals belong to the session, so the runtime scope leaves them running.
                          if (clientTerminals !== undefined) yield* clientTerminals.disposeAll;
                          yield* endReleasedTools("interrupted");
                          const orphanCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
                          yield* quarantineStoppedRun();
                          yield* cancelPendingRuntimeRequests();
                          yield* terminalizeCarryoverSubagents(orphanCarryover, "interrupted");
                        }
                        return undefined;
                      }
                      const teardownBarrier = hardRestart
                        ? yield* Deferred.make<void, ProviderAdapter.ProviderAdapterProtocolError>()
                        : null;
                      if (teardownBarrier !== null) {
                        yield* runtimeCallbackPermit.withPermit(
                          Effect.gen(function* () {
                            yield* awaitAdmittedNativeResponses;
                            const stoppedGeneration = yield* Ref.get(runtimeCallbackGeneration);
                            yield* quarantineNativeTransportAtGeneration(stoppedGeneration);
                            yield* Ref.set(runtimeTeardownState, {
                              _tag: "InProgress",
                              completed: teardownBarrier,
                            });
                            yield* advanceRuntimeCallbackGeneration;
                          }),
                        );
                      }
                      return {
                        context,
                        restartRuntime,
                        hardRestart,
                        teardownBarrier,
                        settledSoftInterrupt,
                      };
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          pendingStopCloseTurn = null;
                        }),
                      ),
                    );
                    if (transition === undefined) return;
                    const {
                      context,
                      restartRuntime,
                      hardRestart,
                      teardownBarrier,
                      settledSoftInterrupt,
                    } = transition;
                    const poisonTeardown = Effect.fnUntraced(function* (
                      detail: string,
                      payload?: unknown,
                    ) {
                      const error = new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail,
                        ...(payload === undefined ? {} : { payload }),
                      });
                      yield* Ref.set(runtimeTeardownState, { _tag: "Failed", error });
                      yield* Deferred.fail(teardownBarrier!, error).pipe(Effect.ignore);
                      return error;
                    });
                    const runTransition = Effect.gen(function* () {
                      const retryOwnedTurn =
                        context.outcomeRetryPendingSequence === context.promptSequence;
                      context.interrupted = true;
                      if (hardRestart || turnInput.requestRuntimeRestart === true) {
                        yield* quarantineStoppedRun();
                      }
                      // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                      yield* cancelPendingRuntimeRequests({ stopMcpCalls: !settledSoftInterrupt });
                      // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                      if (
                        (hardRestart ||
                          context.promptSettled ||
                          settledSoftInterrupt ||
                          retryOwnedTurn ||
                          context.outcomeRetryPendingSequence === context.promptSequence) &&
                        !context.finalized
                      ) {
                        const interruptBudgetDeadline =
                          (yield* Clock.currentTimeMillis) + SOFT_INTERRUPT_OUTCOME_BUDGET_MS;
                        const remainingInterruptBudget = Effect.map(
                          Clock.currentTimeMillis,
                          (now) => {
                            const remaining = interruptBudgetDeadline - now;
                            return remaining > 0 ? Duration.millis(remaining) : undefined;
                          },
                        );
                        if (!hardRestart) {
                          yield* (
                            options.testHooks?.onInterruptBeforeAmbiguousDrain?.() ?? Effect.void
                          );
                          // Serialize with any in-flight ambiguous recheck drain before finalizing so
                          // finalizeTurn cannot interrupt an active projection loop mid-batch.
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              if (
                                context.finalized ||
                                context.pendingAmbiguousPreAttachWake.length === 0
                              ) {
                                return;
                              }
                              const resolveBudget = yield* remainingInterruptBudget;
                              if (resolveBudget !== undefined) {
                                yield* resolvePendingAmbiguousPreAttachWake(
                                  context,
                                  Duration.millis(Math.min(250, Duration.toMillis(resolveBudget))),
                                  { remainingBudget: remainingInterruptBudget },
                                );
                              } else {
                                yield* flushPendingAmbiguousPreAttachWake(context, "wake", {
                                  remainingBudget: remainingInterruptBudget,
                                });
                              }
                            }),
                          );
                        }
                        if (!context.finalized) {
                          yield* finalizeTurn(context, "interrupted", undefined, {
                            budgetDeadline: interruptBudgetDeadline,
                          });
                        }
                      }
                      if (hardRestart) {
                        if (runtime.terminateProcessGroup === undefined) {
                          return yield* poisonTeardown(
                            "ACP runtime does not expose its required process-group teardown; the session is poisoned",
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        const teardownExit = yield* runtime.terminateProcessGroup!.pipe(
                          Effect.exit,
                        );
                        if (Exit.isFailure(teardownExit)) {
                          return yield* poisonTeardown(
                            "ACP runtime process-group teardown failed; the session is poisoned",
                            Cause.squash(teardownExit.cause),
                          ).pipe(Effect.flatMap(Effect.fail));
                        }
                        yield* requireRuntimeRestart;
                        yield* Ref.set(runtimeTeardownState, { _tag: "Idle" });
                        yield* Deferred.succeed(teardownBarrier!, undefined).pipe(Effect.ignore);
                      } else {
                        // Settled soft interrupts have no prompt to cancel; cancel could kill background subagents.
                        if (!settledSoftInterrupt && (yield* promptStillRunsAfterHold(context))) {
                          yield* runtime.cancel;
                        }
                        if (restartRuntime && flavor.restartRuntimeAfterInterrupt === true) {
                          yield* requireRuntimeRestart;
                        }
                      }
                      const stopped = yield* Deferred.await(context.completed).pipe(
                        Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS),
                      );
                      // The turn stays open: the agent may still be working, and the user
                      // decides whether to Force stop it.
                      if (Option.isNone(stopped)) {
                        return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: turnInput.providerTurnId,
                          timeoutMs: ACP_STOP_CONFIRM_TIMEOUT_MS,
                        });
                      }
                    });
                    if (!hardRestart) {
                      return yield* restore(runTransition);
                    }
                    return yield* runTransition.pipe(
                      Effect.catchCause((cause) =>
                        Effect.gen(function* () {
                          const state = yield* Ref.get(runtimeTeardownState);
                          if (state._tag === "InProgress") {
                            yield* poisonTeardown(
                              "ACP hard teardown failed unexpectedly; the session is poisoned",
                              Cause.squash(cause),
                            );
                          }
                          return yield* Effect.failCause(cause);
                        }),
                      ),
                    );
                  }).pipe(
                    Effect.ensuring(runtimeTransitionPermit.release(1)),
                    Effect.forkIn(sessionScope, { startImmediately: true, uninterruptible: true }),
                  );
                  return yield* restore(Fiber.join(transitionFiber)).pipe(
                    Effect.onInterrupt(() =>
                      Fiber.interrupt(transitionFiber).pipe(Effect.forkDetach, Effect.asVoid),
                    ),
                  );
                }),
              );
            },
            (effect, turnInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  cause._tag === "ProviderAdapterInterruptTimeoutError"
                    ? cause
                    : new ProviderAdapter.ProviderAdapterInterruptError({
                        driver,
                        providerThreadId: turnInput.providerThread.id,
                        providerTurnId: turnInput.providerTurnId,
                        cause,
                      }),
                ),
              ),
          ),
          respondToRuntimeRequest: (requestInput) =>
            Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                yield* restore(runtimeTransitionPermit.take(1));
                return yield* Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  const generation = yield* Ref.get(runtimeCallbackGeneration);
                  const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                    String(requestInput.requestId),
                  );
                  if (pending === undefined || pending.generation !== generation) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `No pending ACP runtime request ${requestInput.requestId}`,
                    });
                  }
                  const settled =
                    pending.type === "user_input"
                      ? yield* Deferred.succeed(pending.answers, requestInput.answers ?? null)
                      : requestInput.decision === undefined
                        ? yield* new ProviderAdapter.ProviderAdapterProtocolError({
                            driver,
                            detail: `ACP approval request ${requestInput.requestId} requires a decision`,
                          })
                        : yield* Deferred.succeed(pending.decision, requestInput.decision);
                  if (!settled) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `ACP runtime request ${requestInput.requestId} was already resolved`,
                    });
                  }
                  yield* awaitNativeResponseAcknowledgements([
                    [pending.transportRequestId, pending.nativeResponseAcknowledgement],
                  ]);
                  yield* Deferred.await(pending.nativeResponseAcknowledgement);
                }).pipe(Effect.ensuring(runtimeTransitionPermit.release(1)));
              }),
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                    driver,
                    requestId: requestInput.requestId,
                    cause,
                  }),
              ),
            ),
          readThreadSnapshot: Effect.fn("AcpAdapterV2.readThreadSnapshot")(
            function* (snapshotInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(snapshotInput.providerThread);
                  yield* restartRuntimeAfterTeardownIfRequired(
                    snapshotInput.providerThread.appThreadId,
                  ).pipe(Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))));
                  const sessionId = yield* nativeThreadId(driver, snapshotInput.providerThread);
                  if ((yield* Ref.get(activeSessionId)) !== sessionId) {
                    if (!capabilities.threads.canReadThreadSnapshot) {
                      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                        driver,
                        detail: "ACP driver does not support session/load snapshots",
                      });
                    }
                    yield* Ref.set(snapshot, emptySnapshotState());
                    const mcpContext = yield* readMcpContext(
                      snapshotInput.providerThread.appThreadId,
                    );
                    prepareTerminalEnvironment(mcpContext, sessionId);
                    yield* Ref.set(loadingSessionId, sessionId);
                    const activated = yield* runtime
                      .loadSession(sessionId, acpMcpActivation(mcpContext))
                      .pipe(Effect.onError(() => Ref.set(loadingSessionId, null)));
                    rememberTerminalEnvironment(
                      activated.sessionId,
                      yield* readMcpContext(snapshotInput.providerThread.appThreadId),
                    );
                    yield* Ref.set(activeSessionId, activated.sessionId);
                    yield* Ref.set(loadingSessionId, null);
                    yield* setActiveSessionSetup(activated);
                    yield* Ref.set(activeSelection, null);
                    yield* Ref.set(activeInteractionMode, null);
                  }
                  const state = yield* Ref.get(snapshot);
                  const messages = state.order.flatMap((key) => {
                    const message = state.messages.get(key);
                    return message === undefined ||
                      (message.text.trim().length === 0 && message.attachments.length === 0)
                      ? []
                      : [message];
                  });
                  const now = yield* DateTime.now;
                  return {
                    providerThread: {
                      ...snapshotInput.providerThread,
                      providerSessionId: input.providerSessionId,
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    // Imports read only the transcript; turns reach orchestration as events.
                    messages,
                    reasoningMessageIds: [...state.reasoningIds],
                    runtimeRequests: [],
                    providerPayload: { protocol: ACP_PROTOCOL, sessionId },
                  };
                }),
              );
            },
            (effect, snapshotInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver,
                      providerThreadId: snapshotInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          rollbackThread: (rollbackInput) =>
            runtimeTransitionPermit
              .withPermit(
                Effect.gen(function* () {
                  const currentTurn = yield* Ref.get(activeTurn);
                  if (currentTurn !== null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: `Cannot roll back ACP provider thread ${rollbackInput.providerThread.id} while turn ${currentTurn.providerTurnId} is active`,
                    });
                  }
                  yield* awaitRuntimeTeardown();
                  itemIdentityVersion = 2;
                  prepareTerminalEnvironment(
                    yield* readMcpContext(rollbackInput.providerThread.appThreadId),
                  );
                  const replacement = yield* startReplacementAcpRuntime(
                    rollbackInput.providerThread.appThreadId,
                    (candidate) =>
                      commitReplacementSession(rollbackInput.providerThread.appThreadId, candidate),
                  ).pipe(Effect.retry({ times: 1 }));
                  const now = yield* DateTime.now;
                  return {
                    providerThread: {
                      ...rollbackInput.providerThread,
                      nativeThreadRef: {
                        driver,
                        nativeId: replacement.sessionId,
                        strength: "strong" as const,
                      },
                      nativeConversationHeadRef: null,
                      nativeMetadata: {
                        ...rollbackInput.providerThread.nativeMetadata,
                        itemIdentityVersion: 2 as const,
                      },
                      status: "idle" as const,
                      updatedAt: now,
                    },
                    messages: [],
                    runtimeRequests: [],
                  };
                }),
              )
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterRollbackThreadError({
                      driver,
                      providerThreadId: rollbackInput.providerThread.id,
                      checkpointId: rollbackInput.target.checkpointId,
                      cause,
                    }),
                ),
              ),
          forkThread: Effect.fn("AcpAdapterV2.forkThread")(
            function* (forkInput) {
              return yield* runtimeTransitionPermit.withPermit(
                Effect.gen(function* () {
                  yield* awaitRuntimeTeardown();
                  useProviderThreadIdentity(forkInput.sourceProviderThread);
                  yield* restartRuntimeAfterTeardownIfRequired(
                    forkInput.sourceProviderThread.appThreadId,
                  ).pipe(Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))));
                  if (!capabilities.threads.canForkThread) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP driver did not negotiate session/fork",
                    });
                  }
                  const forkMeta = forkFromTurnMetaFor({
                    driver,
                    flavor,
                    canForkFromTurn: capabilities.threads.canForkFromTurn,
                    forkInput,
                  });
                  if (forkMeta === null) {
                    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                      driver,
                      detail: "ACP session/fork can only fork the current session head",
                    });
                  }
                  const sourceSessionId = yield* nativeThreadId(
                    driver,
                    forkInput.sourceProviderThread,
                  );
                  const mcpContext = yield* readMcpContext(forkInput.targetThreadId);
                  prepareTerminalEnvironment(mcpContext);
                  const forked = yield* runtime.forkSession(
                    sourceSessionId,
                    acpMcpActivation(mcpContext),
                    forkMeta,
                  );
                  rememberTerminalEnvironment(
                    forked.sessionId,
                    yield* readMcpContext(forkInput.targetThreadId),
                  );
                  yield* Ref.set(activeSessionId, forked.sessionId);
                  yield* Ref.set(freshUnstartedSessionId, null);
                  yield* Ref.set(postSettlePromptCountAnchor, null);
                  yield* setActiveSessionSetup(forked);
                  yield* Ref.set(activeSelection, null);
                  yield* Ref.set(activeInteractionMode, null);
                  itemIdentityVersion = 2;
                  const now = yield* DateTime.now;
                  const providerThread = makeProviderThread({
                    driver,
                    providerInstanceId: options.instanceId,
                    idAllocator,
                    appThreadId: forkInput.targetThreadId,
                    providerSessionId: input.providerSessionId,
                    nativeThreadId: forked.sessionId,
                    itemIdentityVersion: 2,
                    ...(forkInput.ownerNodeId === undefined
                      ? {}
                      : { ownerNodeId: forkInput.ownerNodeId }),
                    forkedFrom: {
                      providerThreadId: forkInput.sourceProviderThread.id,
                      ...(forkInput.providerTurnId === undefined
                        ? {}
                        : { providerTurnId: forkInput.providerTurnId }),
                    },
                    now,
                  });
                  yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                    new Map(current).set(forked.sessionId, providerThread),
                  );
                  return providerThread;
                }),
              );
            },
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };
        return sessionRuntime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver,
                providerSessionId: input.providerSessionId,
                ...(flavor.requiresSignIn?.(cause) === true ? { requiresSignIn: true } : {}),
                cause,
              }),
          ),
        ),
    ),
  });
});
