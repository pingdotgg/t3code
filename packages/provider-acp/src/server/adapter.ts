import { makeVoiceDecoder, hasM4aHeader } from "@t3tools/shared/m4a";
import { encodeSpeechWav } from "@t3tools/shared/speech";
import {
  type ChatAttachment,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2PendingBackgroundTask,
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
import {
  modelSelectionsEqual,
  SLASH_COMMAND_PATTERN,
  trimMessageText,
} from "@t3tools/shared/model";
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
import * as Struct from "effect/Struct";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  commandDescription,
  formatReadToolLabel,
  formatSearchToolLabel,
  searchToolLabelParts,
} from "@t3tools/shared/toolActivity";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
} from "@t3tools/provider-core/server/promptSuggestion";
import { makeAcpMcpOverAcpBridge, type AcpMcpOverAcpBridge } from "./mcpOverAcpBridge.ts";
import { mcpToolPresentation } from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import {
  applyAcpAgentTerminalUpdate,
  MAX_AGENT_TERMINAL_OUTPUT_CHARS,
  acpContentBlockDisplayText,
  boundedContentText,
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
  type AcpPermissionRequest,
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
  mayContainT3PromptInstructions,
  startsWithT3PromptInstructions,
  stripT3PromptInstructions,
  t3RuntimeSuffixStart,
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
  hasWavHeader,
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
  ProviderAdapter.ProviderAdapterTurnInput["appContext"]
>[number];

function formatAcpAppContextEntry(entry: AcpAppContextEntry): string {
  const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
  return `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`;
}

function unsentAcpAppContext(
  appContext: ProviderAdapter.ProviderAdapterTurnInput["appContext"],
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

export interface AcpAdapterRuntimeInput {
  readonly cwd: string;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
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

export type AcpAdapterNativeLogging = Pick<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "requestLogger" | "protocolLogging"
>;

export interface AcpAdapterUserInputRequest {
  readonly nativeItemId: string;
  readonly nativeRequestId: string;
  readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}

export interface AcpAdapterExtensionContext {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  /** The session's working directory, for agent requests that need one. */
  readonly cwd: string;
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
  /**
   * For subagents reported outside tool calls. Between turns it updates a subagent carried over
   * from an earlier turn (`subagentsReportAfterPrompt`); others wait for the next turn.
   */
  readonly emitSubagent: (notice: {
    readonly sessionId: string;
    readonly update: AcpAdapterSubagentUpdate;
  }) => Effect.Effect<void>;
  /** For agents that report a steer's delivery outside `session/update`. */
  readonly reportSteerInjected: (steerId: string) => Effect.Effect<void>;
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
    input: AcpAdapterUserInputRequest,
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
 * Maps one per-turn `PromptResponse.usage` sample directly onto `TurnTokenUsage`:
 * the response's counters already cover exactly this prompt.
 */
export function acpPerTurnPromptUsage(
  usage: EffectAcpSchema.Usage | null | undefined,
  hasSubagents: boolean,
  terminalStatus: OrchestrationV2ProviderTurn["status"],
  geminiUsage = false,
  partial = false,
  inputExcludesCache = false,
): TurnTokenUsage {
  if (usage == null) {
    return { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents };
  }
  const inputTokens =
    usage.inputTokens +
    (geminiUsage || inputExcludesCache ? (usage.cachedReadTokens ?? 0) : 0) +
    (inputExcludesCache ? (usage.cachedWriteTokens ?? 0) : 0);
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
    usageStatus: terminalStatus === "completed" && !partial ? "complete" : "partial",
    hasSubagents,
    inputTokens,
    outputTokens,
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Work the agent runs outside the turn's own tools and subagents. */
export interface AcpPromptBackgroundActivity {
  /** Work is running now, so the deadline waits even when no progress token is new. */
  readonly holdsDeadline: boolean;
  /**
   * One opaque token per item of work, which changes when that item advances. A token missing
   * from the last check extends the deadline; a token that disappears alone does not.
   */
  readonly progressTokens: ReadonlyArray<string>;
}

interface AcpPromptOutcomeFailure {
  readonly failure: OrchestrationV2ProviderFailure;
  readonly threadDisposition: "reusable" | "broken";
  /** The native session can carry on: the turn resends this prompt once before failing. */
  readonly resumeWith?: string;
}

type AcpPromptOutcomeCheck = (
  result: EffectAcpSchema.PromptResponse,
  options?: { readonly retired?: boolean },
) => Effect.Effect<AcpPromptOutcomeFailure | "completed" | undefined>;

export interface AcpApprovalPresentation {
  readonly requestKind?: ProviderRequestKind;
  readonly prompt?: string;
}

export interface AcpAdapterFlavor {
  readonly buildAttachmentPrompt?: (input: {
    readonly text: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly resolveAttachmentPath: (attachment: ChatAttachment) => string | null;
    readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
  }) => Effect.Effect<ReadonlyArray<EffectAcpSchema.ContentBlock>, EffectAcpErrors.AcpError>;
  readonly promptFailure?: (cause: unknown) => OrchestrationV2ProviderFailure | undefined;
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
  ) => Effect.Effect<AcpPromptOutcomeCheck>;
  readonly requiresSignIn?: (cause: unknown) => boolean;
  /**
   * Runs before attachment paths, T3 instructions and native slash-command detection,
   * so a rewrite can turn the user's text into a native command.
   */
  readonly rewriteUserText?: (
    text: string,
    turnInput: ProviderAdapter.ProviderAdapterTurnInput,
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
    options?: { readonly lastCatalogKey?: string | null; readonly supportsAudioInput?: boolean },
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
    input: AcpAdapterRuntimeInput,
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
  /** How long an idle session stays open before T3 releases the agent process. */
  readonly idleTimeoutMs?: number;
  /**
   * Cancel a freshly resumed session before its first restart-continuation prompt when no detached
   * subagents are running, clearing any auto-resume the agent started before `session/resume`
   * attached client MCP servers.
   */
  readonly cancelResumedSessionBeforeRestartContinuation?: boolean;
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
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ) => string | undefined;
  /**
   * Native select-option values to apply for a runtime policy (e.g. Kiro's
   * `autopilot`), set on every session configure. A value the session does
   * not advertise is skipped; an agent rejecting it fails the session.
   */
  readonly sessionConfigForPolicy?: (
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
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
    policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => AcpPermissionDisposition;
  readonly approvalOptions?: (
    request: EffectAcpSchema.RequestPermissionRequest,
  ) => ReadonlyArray<ProviderApprovalOption>;
  /** Overrides card kind or prompt from vendor-specific permission fields without altering policy grants. */
  readonly approvalPresentation?: (
    request: EffectAcpSchema.RequestPermissionRequest,
    parsed: AcpPermissionRequest,
    tracked?: AcpToolCallState,
  ) => AcpApprovalPresentation | undefined;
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
   * Subagents go on after the prompt and the agent reports their changes by itself, so they
   * neither hold the turn nor go idle. Running and idle ones carry over and keep updating the
   * run that started them, and frames under a carried child's session reach its thread.
   */
  readonly subagentsReportAfterPrompt?: boolean;
  /**
   * Subagents that outlive the prompt with no end update; asked when a prompt or reply ends. `atWork`
   * holds the turn open, `parked` are idle but alive and polled (`parkedChildrenOnly`) until they wake
   * or show in `ended`, which needs proof of a kill or stop. Known `parkedTaskIds` wake only by roster.
   */
  readonly subagentsOutlivingPrompt?: (input: {
    readonly sessionId: string;
    readonly nativeTaskIds: ReadonlyArray<string>;
    readonly childSessionIds?: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly parkedChildrenOnly?: boolean;
    readonly parkedTaskIds?: ReadonlyArray<string>;
  }) => Effect.Effect<{
    readonly atWork: ReadonlyArray<string>;
    readonly parked: ReadonlyArray<string>;
    readonly ended: ReadonlyArray<string>;
    readonly workerIds?: ReadonlyMap<string, ReadonlyArray<string>>;
  }>;
  /** Tool calls that can wake, park, or kill an outliving subagent (e.g. Antigravity swarm tools). */
  readonly toolMayChangeOutlivingSubagents?: (toolCall: AcpToolCallState) => boolean;
  /**
   * Outliving subagents of the session the agent reports alive, keyed by launching tool call id.
   * Ones this adapter no longer tracks (a restart or failed run lost them) rejoin the current run,
   * `parked` ones as idle so they are watched for a wake.
   */
  readonly outlivingSubagentsAtWork?: (input: { readonly sessionId: string }) => Effect.Effect<
    ReadonlyArray<{
      readonly nativeTaskId: string;
      readonly childSessionId: string;
      readonly title: string;
      readonly prompt: string;
      readonly parked?: boolean;
    }>
  >;
  /**
   * Polls a local child transcript while active, once with `finalize: true` before idle or exit.
   * Keep the reported `model` ID separate from the child thread's catalog `modelSelection`.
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
    readonly modelSelection?: ModelSelection | undefined;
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
    /** Without it the running agent cannot steer, and a message restarts the turn instead. */
    readonly supported?: (initializeResult: EffectAcpSchema.InitializeResponse) => boolean;
    /** A `send` failure that means no turn can take the message, so it runs as the next turn. */
    readonly declined?: (error: EffectAcpErrors.AcpError) => boolean;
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
    context: AcpAdapterExtensionContext,
  ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly extractSubagentSessionEvent?: (
    notification: EffectAcpSchema.SessionNotification,
  ) => AcpSubagentSessionEvent | undefined;
  readonly extractSubagentUpdate?: (
    toolCall: AcpToolCallState,
  ) => AcpAdapterSubagentUpdate | undefined;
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
   * Set for an agent that reports background tasks by id outside tool calls (jcode). A task
   * `t3_background_wait` marks stays on the settled thread's roster until it ends or `holdLimit`
   * passes (an end report can be lost). It never holds the turn: other tasks' wakes would queue.
   */
  readonly awaitsReportedBackgroundTasks?: { readonly holdLimit: Duration.Input };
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
  /** Antigravity 1.5+ usage: inputTokens leaves out cachedReadTokens, while outputTokens already includes thoughtTokens. */
  readonly geminiPromptUsage?: boolean;
  /** inputTokens leaves out both cache counters; totalTokens is their sum with output (jcode). */
  readonly promptUsageInputExcludesCache?: AcpNegotiatedFlag;
  /**
   * Fails a dispatched prompt after this long with no update for its session while no
   * agent request, tool or subagent is open, and replaces the agent before the next turn.
   */
  readonly promptInactivityTimeout?: Duration.Input;
  /**
   * After `usage_update` closes a reply while `session/prompt` stays silent, verify the native
   * outcome once this grace elapses and complete and recycle the runtime if the turn finished.
   */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  /**
   * Checks provider-managed background activity (such as a native swarm worker running outside
   * this turn's ACP tool/subagent stream) before `promptInactivityTimeout` retires an open prompt.
   * `agentStartedAt` is the clock millis when the current agent process started: work recorded
   * before it cannot be alive. A prompt retired while this still reports work ends as failed.
   */
  readonly readPromptBackgroundActivity?: (
    sessionId: string,
    agentStartedAt: number,
  ) => Effect.Effect<AcpPromptBackgroundActivity | undefined>;
  /** Grok can retain task_already_running until process exit. */
  readonly restartRuntimeAfterInterrupt?: boolean;
  /** `session/cancel` leaves session-owned work (such as subagents) running; Stop also closes the session. */
  readonly closeSessionOnStop?: true;
  /** Prompt failures after which the agent process keeps failing until replaced. */
  readonly restartRuntimeAfterPromptError?: (error: unknown) => boolean;
  readonly restartRuntimeOnEveryInterrupt?: boolean;
  readonly terminateRuntimeProcessGroupOnInterrupt?: boolean;
  readonly preserveRuntimeOnSettledInterrupt?: boolean;
  readonly enablePostSettleContinuation?: AcpNegotiatedFlag;
  /** Background commands live in the agent process and die if idle release closes it. */
  readonly backgroundTasksEndWithProcess?: true;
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

function hasWavAudio(bytes: Buffer): boolean {
  const riffSize = bytes.readUInt32LE(4);
  const end = riffSize === 0xffffffff ? bytes.length : riffSize + 8;
  let blockAlign = 0;
  for (let offset = 12; offset + 8 <= end;) {
    const tag = bytes.toString("latin1", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    offset += 8;
    if (tag === "data") {
      const length = size === 0xffffffff && riffSize === 0xffffffff ? end - offset : size;
      return blockAlign > 0 && length >= blockAlign && offset + length <= end;
    }
    if (offset + size > end) return false;
    if (tag === "fmt ") {
      if (size < 16 || !bytes.readUInt16LE(offset + 2) || !bytes.readUInt32LE(offset + 4))
        return false;
      blockAlign = bytes.readUInt16LE(offset + 12);
    }
    offset += size + (size & 1);
  }
  return false;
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
      /** Omitted leaves the activity unchanged. */
      readonly status?: "running" | "completed" | "failed" | "cancelled";
      readonly result: string | null;
      /** Omitted leaves the title unchanged. */
      readonly title?: string | null;
    }
  | {
      readonly type: "delegation";
      readonly childSessionId: string;
      readonly parentSessionId: string | null;
      readonly delegationId: string;
      readonly prompt: string;
    }
  | {
      /** A session_message this session sent or merely carries; it delegates nothing. */
      readonly type: "message";
      readonly senderSessionId: string | null;
      readonly recipientSessionId: string | null;
    };

export interface AcpAdapterSubagentUpdate {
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
  /** What the subagent is doing now, shown while it runs or waits. */
  readonly progress?: string;
  /** With `idle`: the child is alive and waits to be woken. */
  readonly parked?: boolean;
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

export interface AcpAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly flavor: AcpAdapterFlavor;
  readonly selfInvocation: SelfInvocation;
  readonly clientTerminals?: {
    readonly environment?: NodeJS.ProcessEnv;
    readonly shellCommands?: boolean;
  };
  readonly nativeLogging?: (threadId: ThreadId) => AcpAdapterNativeLogging;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly testHooks?: {
    readonly onDeferredFinalizeScheduled?: (debounce: Duration.Input) => Effect.Effect<void>;
    readonly onPromptInactivityCheck?: (
      outcome: "done" | "rearm" | "retired",
    ) => Effect.Effect<void>;
    /** `cancelAfterPromptStarts`: Stop is holding `session/cancel` until the prompt starts. */
    readonly onCancelHeld?: () => Effect.Effect<void>;
    readonly afterPromptWireSettled?: () => Effect.Effect<void>;
    readonly afterPromptSettledWithBackgroundWork?: () => Effect.Effect<void>;
    readonly afterPromptCallback?: () => Effect.Effect<void>;
    /** The parked-subagent poller entered (`true`) or left (`false`) its sleep between reads. */
    readonly onParkedSubagentPollSleep?: (asleep: boolean) => Effect.Effect<void>;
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

import { AcpProviderCapabilities } from "./capabilities.ts";
export { AcpProviderCapabilities };

function canSwitchModelInSession(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  models: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  return findModelConfigOption(configOptions) !== undefined || models != null;
}

const STEER_DELIVERY_BOUND = "2 seconds";
// How long an agent takes to start its turn for a finished background task.
const ENDED_AWAITED_TASK_GRACE = "30 seconds";

/**
 * `session/fork` `_meta` for a fork from `providerTurnId`: none for the session head,
 * the flavor's meta for a turn the agent named, or `null` when the agent can't fork there.
 */
function forkFromTurnMetaFor(input: {
  readonly driver: ProviderDriverKind;
  readonly flavor: Pick<AcpAdapterFlavor, "forkFromTurn">;
  readonly canForkFromTurn: boolean;
  readonly forkInput: ProviderAdapter.ProviderAdapterForkThreadInput;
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

function isCompactionMessage(message: ProviderAdapter.ProviderAdapterTurnMessage): boolean {
  return message.text.trim() === "/compact" && message.attachments.length === 0;
}

/** `/compact`, optionally followed by preservation instructions that some agents accept. */
function isCompactCommand(message: ProviderAdapter.ProviderAdapterTurnMessage): boolean {
  return /^\/compact(?:\s|$)/.test(message.text.trim()) && message.attachments.length === 0;
}

function negotiatedCapabilities(
  base: OrchestrationV2ProviderCapabilities,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  modelOptionArrivesLate: boolean,
  forksFromTurn: boolean,
  steersWithPrompt: boolean,
  steeringSupported = true,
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
      supportsActiveSteering:
        (base.turns.supportsActiveSteering && steeringSupported) || steersWithPrompt,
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

const writeAcpMcpCallLauncher = Effect.fn("AcpAdapter.writeAcpMcpCallLauncher")(function* (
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

function isGatewayRoutedHttpMcpServer(server: ResolvedMcpServer, endpoint: string): boolean {
  return server.transport.type === "http" && server.transport.url.startsWith(`${endpoint}/up/`);
}

function acpMcpProcessEnvironment(
  session: McpProviderSession.McpProviderSessionConfig,
  self: SelfInvocation,
  callLauncher: string | undefined,
): NodeJS.ProcessEnv {
  return {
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
  };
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
  const sourceServers = session.tools?.servers ?? [];
  const isRouted = (server: ResolvedMcpServer) =>
    isGatewayRoutedHttpMcpServer(server, session.endpoint);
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
    processEnvironment: acpMcpProcessEnvironment(session, self, callLauncher),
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
      const stderr = key === "stdout" ? record.stderr : undefined;
      if (typeof stderr === "string" && stderr.length > 0) {
        return direct.endsWith("\n") ? `${direct}${stderr}` : `${direct}\n${stderr}`;
      }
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

function acpToolCallDiffs(content: unknown) {
  if (!Array.isArray(content)) return [];
  return content.flatMap((entry) => {
    const diff = unknownRecord(entry);
    return diff?.type === "diff" ? [diff] : [];
  });
}

function acpDiffOperation(diff: Record<string, unknown> | undefined, fileName: string) {
  if (
    typeof diff?.path !== "string" ||
    diff.path.trim() !== fileName ||
    typeof diff.newText !== "string" ||
    diff.patch
  )
    return undefined;
  // ACP v1 omits oldText or sends null for a new file. An empty string is an existing file.
  return diff.oldText === null || diff.oldText === undefined ? "create" : "edit";
}

// A snippet has no known location, so keep its recorded text without line numbers.
function acpToolCallSnippetEdit(diff: Record<string, unknown> | undefined) {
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
  const diffs = acpToolCallDiffs(content);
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
    if (structured === undefined || structured.hunks.length === 0) return [];
    const text = formatPatch(structured, FILE_HEADERS_ONLY);
    // ACP v1 marks a new file only by omitting oldText; parsers need Git's mode line to show it.
    return oldText === undefined
      ? [
          {
            text: `diff --git ${JSON.stringify(`a/${diff.path}`)} ${JSON.stringify(`b/${diff.path}`)}\nnew file mode 100644\n${text}`,
          },
        ]
      : [{ text, path: diff.path }];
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
  }) => "mark_reply_complete" | "release_deferred" | "finalize_reply" | "none";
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
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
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
  /** Clock millis just before `session/prompt` was handed to the runtime. */
  promptSentAt: number | null;
  /** Completed when an update after dispatch matches `cancelAfterPromptStarts.isStart`. */
  readonly promptStarted: Deferred.Deferred<void, never>;
  promptUsage: EffectAcpSchema.Usage | undefined;
  promptUsageCount: number;
  backgroundFinalizeGeneration: number;
  unsettledReplyVerifyGeneration: number;
  unsettledReplyVerifyFiber: Fiber.Fiber<void> | undefined;
  /** `replyEndsWithUsageUpdate`: output arrived and its closing `usage_update` has not. */
  replyOpen: boolean;
  /** The agent's own id for this turn's prompt, from `forkFromTurn.nativeTurnId`. */
  nativePromptId: string | undefined;
  /** Clock millis of the prompt's last progress, for `promptInactivityTimeout`. */
  lastProgressAt: number;
  lastBackgroundProgressTokens: ReadonlyArray<string> | undefined;
  inactivityWatchdog: Fiber.Fiber<void> | undefined;
  inactivityOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** The outcome check of the turn's first prompt, which later prompt-steers build on. */
  turnOutcomeCheck: AcpPromptOutcomeCheck | undefined;
  /** Per-turn steer boundary classifier supplied by `flavor.promptSteerBoundary`. */
  readonly steerBoundary: AcpPromptSteerBoundary | undefined;
  /** Prompt-steers deferred until the agent finishes its prior reply and starts answering them. */
  readonly pendingPromptSteers: Array<PendingPromptSteer>;
  /**
   * Step completed by `steerBoundary` while deferred steers are pending, with its assistant reply
   * when it wrote one; a tool-only step has none.
   */
  completedPreSteerStep: { readonly reply: ActiveTextSegment | null } | null;
}

const PROMPT_OUTCOME_CHECK_TIMEOUT = Duration.seconds(5);
/** Bounds `readPromptBackgroundActivity`; send and steer hold runtime permits while it runs. */
const PROMPT_BACKGROUND_ACTIVITY_READ_TIMEOUT = Duration.seconds(5);

type AcpRuntimeTeardownState =
  | { readonly _tag: "Idle" }
  | {
      readonly _tag: "InProgress";
      readonly completed: Deferred.Deferred<void, ProviderAdapter.ProviderAdapterProtocolError>;
    }
  | { readonly _tag: "Failed"; readonly error: ProviderAdapter.ProviderAdapterProtocolError };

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
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundToolMutation"> = {},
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
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundToolMutation" | "normalizeToolCall"> = {},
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
}): boolean {
  return !input.continuationOffered && input.wakeBufferLength === 0;
}

function acpTurnStartShouldPreserveContinuation(input: {
  readonly continuationRequested: boolean;
  readonly isContinuationTurn: boolean;
  readonly wakeBufferLength: number;
}): boolean {
  return !input.isContinuationTurn && input.continuationRequested && input.wakeBufferLength > 0;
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
  flavor: Pick<AcpAdapterFlavor, "extractBackgroundTaskId" | "extractSubagentUpdate">,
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
  /** One swarm launch can share a task across multiple worker sessions. */
  workerIds?: ReadonlyArray<string>;
  wakeTranscript: "pending" | "retry" | undefined;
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
  title: string | null;
  /** Announced without a state; counts as working once it gets work or sends traffic. */
  activityUnset: boolean;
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
const ACP_PARKED_SUBAGENT_POLL_MS = 3_000;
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
  readonly searchedFile: boolean;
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
    searchedFile,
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
          : parseGrepOutput(searchOutput, path, { searchedFile });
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
      const output = textFromUnknown(rawOutput) || textFromUnknown(toolCall.data.content);
      return {
        ...base,
        type: "command_execution",
        input: toolCall.command ?? monitorCommand ?? "",
        ...commandDescription(rawInputRecord),
        ...(output === undefined ? {} : { output }),
        ...(exitCode === undefined ? {} : { exitCode }),
      };
    }
    case "edit":
    case "delete":
    case "move": {
      const diffs = acpToolCallDiffs(toolCall.data.content);
      const diff = diffs.length === 1 ? diffs[0] : undefined;
      const snippet = acpToolCallSnippetEdit(diff);
      const fileName = path ?? nonEmptyText(diff?.path, toolCall.title ?? "File change");
      const singleTarget =
        diffs.length <= 1 &&
        Array.isArray(toolCall.changedPaths) &&
        toolCall.changedPaths.length === 1 &&
        toolCall.changedPaths[0]?.trim() === fileName;
      const operation = !singleTarget
        ? undefined
        : toolCall.kind === "edit"
          ? acpDiffOperation(diff, fileName)
          : toolCall.kind;
      const unpreviewable = acpToolCallDiffUnpreviewable(toolCall.data.content);
      return {
        ...base,
        type: "file_change",
        fileName,
        ...(operation === undefined ? {} : { operation }),
        ...(snippet ?? (unpreviewable || diffText === undefined ? {} : { diffStr: diffText })),
      };
    }
    case "fetch": {
      // Grok rawOutput.Content is unreadable by textFromUnknown; bounded content blocks duplicate it.
      const snippet = textFromUnknown(toolCall.data.content) ?? textFromUnknown(rawOutput);
      return {
        ...base,
        // The search label is a file-search fallback; null lets clients say "Web search".
        title: typeof toolCall.data.title === "string" ? toolCall.data.title : null,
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
        const output = textFromUnknown(rawOutput) || textFromUnknown(toolCall.data.content);
        return {
          ...base,
          type: "command_execution",
          input: toolCall.command ?? monitorCommand ?? "",
          ...commandDescription(rawInputRecord),
          ...(output === undefined ? {} : { output }),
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

/** A running or idle subagent keeps its status line; an ended one drops it. */
function withAcpSubagentProgress(
  task: OrchestrationV2Subagent,
  progress: string | undefined,
): OrchestrationV2Subagent {
  const { progress: _previous, ...rest } = task;
  return progress !== undefined &&
    (task.status === "idle" || !acpSubagentStatusIsTerminal(task.status))
    ? { ...rest, progress }
    : rest;
}

function acpSubagentStatusBlocksTurnSettlement(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "running" || status === "pending";
}

function withSubagentParked(
  task: OrchestrationV2Subagent,
  parked: boolean,
): OrchestrationV2Subagent {
  const unparked = Struct.omit(task, ["parked"]);
  return parked ? { ...unparked, parked: true } : unparked;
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
  /** Uncut text of user messages whose display cut may have split T3's instructions. */
  readonly uncutUserText: Map<string, UncutUserText>;
  loadingRole: "user" | "assistant" | "thought" | null;
  loadingMessageId: string | null;
  loadingIndex: number;
}

/** Each part's shown text is a prefix of its uncut text; `parts` holds both lengths. */
interface UncutUserText {
  readonly text: string;
  readonly parts: ReadonlyArray<readonly [shown: number, uncut: number]>;
}

const shownOffset = (parts: UncutUserText["parts"], uncutOffset: number): number => {
  let shown = 0;
  let uncut = 0;
  for (const [shownLength, uncutLength] of parts) {
    if (uncutOffset <= uncut + uncutLength)
      return shown + Math.min(uncutOffset - uncut, shownLength);
    shown += shownLength;
    uncut += uncutLength;
  }
  return shown;
};

/** Keep the display text's own unwrap when the cut left the envelope intact. */
const unwrapLoadedUserText = (text: string, uncut: UncutUserText | undefined): string => {
  if (uncut === undefined) return stripT3PromptInstructions(text);
  if (!startsWithT3PromptInstructions(uncut.text)) {
    // The cut can clip a quoted block or split a real one: judge on the uncut text, cut only the block.
    const end = t3RuntimeSuffixStart(uncut.text);
    return end === -1 ? text : text.slice(0, shownOffset(uncut.parts, end));
  }
  const shown = stripT3PromptInstructions(text);
  if (shown !== text) return shown;
  const recovered = stripT3PromptInstructions(uncut.text);
  return recovered === uncut.text ? shown : boundedContentText(recovered);
};

const emptySnapshotState = (): SnapshotMessageState => ({
  order: [],
  messages: new Map(),
  reasoningIds: new Set(),
  uncutUserText: new Map(),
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

export const makeAcpAdapter = Effect.fn("makeAcpAdapter")(function* (options: AcpAdapterOptions) {
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  // ripgrep leaves out the filename when it searches one file, so grep output needs to know.
  const isSearchedFile = (toolCall: AcpToolCallState, path: string | undefined, cwd?: string) => {
    if (toolCall.kind !== "search" || path === undefined) return Effect.succeed(false);
    const absolute = /^(?:[/\\]|[A-Za-z]:[/\\])/.test(path);
    if (!absolute && cwd === undefined) return Effect.succeed(false);
    return fileSystem.stat(absolute ? path : `${cwd}/${path}`).pipe(
      Effect.map((info) => info.type === "File"),
      Effect.orElseSucceed(() => false),
    );
  };
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const decodeVoice = yield* makeVoiceDecoder;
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
  // Terminals only need the MCP env, so they skip the executable lookups readMcpContext does.
  const readTerminalEnvironment = (threadId: ThreadId | null) =>
    threadId === null || options.clientTerminals === undefined
      ? Effect.undefined
      : mcpSessions
          .read(threadId)
          .pipe(
            Effect.map((session) =>
              session === undefined
                ? undefined
                : acpMcpProcessEnvironment(session, self, callLauncher),
            ),
          );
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
  const awaitedTaskHold = flavor.awaitsReportedBackgroundTasks;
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

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver,
    checksVersionAtHandshake: flavor.checksVersionAtHandshake === true,
    getCapabilities: Effect.fn("AcpAdapter.getCapabilities")(function* () {
      return yield* readCapabilities;
    }),
    planSelectionTransition: Effect.fn("AcpAdapter.planSelectionTransition")(function (input) {
      return Effect.succeed(acpSelectionTransition(input));
    }),
    openSession: Effect.fn("AcpAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        // The workspace's own variables, such as the GitHub login for its repository, reach every
        // process the session starts: the agent, and the terminals it asks for.
        const workspaceEnvironment = ProviderAdapter.runtimePolicyEnvironment(input.runtimePolicy);
        const readSessionMcpContext = (threadId: ThreadId | null) =>
          Object.keys(workspaceEnvironment).length === 0
            ? readMcpContext(threadId)
            : readMcpContext(threadId).pipe(
                Effect.map((context): AcpMcpContext => ({
                  ...context,
                  processEnvironment: { ...context.processEnvironment, ...workspaceEnvironment },
                })),
              );
        const readSessionTerminalEnvironment = (threadId: ThreadId | null) =>
          Object.keys(workspaceEnvironment).length === 0
            ? readTerminalEnvironment(threadId)
            : readTerminalEnvironment(threadId).pipe(
                Effect.map((environment) =>
                  environment === undefined
                    ? undefined
                    : { ...environment, ...workspaceEnvironment },
                ),
              );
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
          environment: yield* readSessionTerminalEnvironment(input.threadId),
          claimUnknownSession: input.initialNativeThreadId === undefined,
          sessionId: input.initialNativeThreadId ?? null,
        };
        const prepareTerminalEnvironment = (
          environment: NodeJS.ProcessEnv | undefined,
          sessionId?: string,
        ): void => {
          pendingTerminalEnvironment = {
            environment,
            claimUnknownSession: false,
            sessionId: sessionId ?? null,
          };
        };
        const prepareClaimableTerminalEnvironment = (
          environment: NodeJS.ProcessEnv | undefined,
        ): void => {
          pendingTerminalEnvironment = {
            environment,
            claimUnknownSession: true,
            sessionId: null,
          };
        };
        const rememberTerminalEnvironment = (
          sessionId: string,
          environment: NodeJS.ProcessEnv | undefined,
        ): void => {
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
                // On the base, so a native child session's terminals get them too.
                environment:
                  Object.keys(workspaceEnvironment).length === 0
                    ? options.clientTerminals.environment
                    : {
                        ...(options.clientTerminals.environment ??
                          (yield* HostProcess.Environment)),
                        ...workspaceEnvironment,
                      },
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
        let latestRuntimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy = input.runtimePolicy;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const activeTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        // Agents read client capabilities once at initialize, so the setting reaches new sessions.
        const advertisePromptSuggestions =
          input.initialTurnAllowsPromptSuggestions === true && (yield* promptSuggestionsEnabled);
        const lastPromptedTurn = yield* Ref.make<ActiveAcpTurn | null>(null);
        // Foreground completion releases the turn while its prompt RPC can remain open.
        const pendingWirePrompts = new Map<object, ActiveAcpTurn>();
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
        let promptUsageInputExcludesCache = false;
        let agentWork: Extract<
          EffectAcpSchema.SessionUpdate,
          { sessionUpdate: "state_update" }
        > | null = null;
        // The root's last `state_update` background snapshot; null while the agent reports none.
        let agentBackgroundWork: ReadonlyArray<EffectAcpSchema.BackgroundWork> | null = null;
        // The root's last reportForegroundWork state; undefined until the agent reports one.
        let rootForegroundWork: "running" | "idle" | undefined;
        const agentRequests = new Set<object>();
        const nativeChildren = new Map<string, AcpNativeChildSession>();
        const extractSubagentUpdate = (tool: AcpToolCallState) =>
          flavor.isProvisionalSubagentTool !== undefined && !followsAgentWorkState
            ? undefined
            : flavor.extractSubagentUpdate?.(tool);
        let turnAttached = yield* Deferred.make<boolean>();
        const activeSessionId = yield* Ref.make<string | null>(null);
        // Tracks a session reopened via `session/resume` until its first non-continuation prompt.
        const resumedSessionAwaitingFirstPrompt = yield* Ref.make<string | null>(null);
        // Reported through hasPendingBackgroundWorkForThread so the run keeps ingesting their replies.
        const trailingTranscriptDrains = new Set<ActiveAcpSubagent>();
        // Outliving subagents (e.g. swarm workers) that parked at idle and may wake in a later turn.
        const idleOutlivingSubagents = new Map<string, Map<string, ActiveAcpSubagent>>();
        let reconcileOutlivingSubagents: (
          context: ActiveAcpTurn,
          options?: { readonly allowIdle?: boolean; readonly rearmOnClear?: boolean },
        ) => Effect.Effect<void> = () => Effect.void;
        const unreadToolCalls = makeAcpUnreadToolCalls();
        // session/load replays history before activeSessionId names the loaded session.
        const loadingSessionId = yield* Ref.make<string | null>(null);
        const contextUsageBySessionId = yield* Ref.make(
          new Map<string, ThreadTokenUsageSnapshot>(),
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
              const setup = yield* Ref.get(activeSessionSetup);
              if (setup === null) return;
              const nextKey = yield* onSessionConfigurationUpdate(
                configOptions,
                modeState,
                setup.sessionSetupResult.models,
                {
                  lastCatalogKey: key,
                  supportsAudioInput:
                    setup.initializeResult.agentCapabilities?.promptCapabilities?.audio === true,
                },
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
          promptUsageInputExcludesCache = readNegotiatedFlag(
            flavor.promptUsageInputExcludesCache,
            setup.initializeResult,
          );
          agentWork = null;
          agentBackgroundWork = null;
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
          ProviderAdapter.ProviderAdapterRuntimePolicy["runtimeMode"] | null
        >(null);
        const promptInstructionStates = yield* Ref.make(new Map<string, T3AcpInstructionState>());
        const promptRuntimeInstructions = yield* Ref.make(new Map<string, string>());
        const deliveredAppContext = yield* Ref.make(new Map<string, ReadonlyMap<string, string>>());
        // Unique markers keep delayed prompt completions from clearing later compactions.
        const compactionMarkers = yield* Ref.make(new Map<string, symbol>());
        // ACP may patch a completed compaction again; each compaction id marks its session once.
        const completedCompactionIds = yield* Ref.make(new Set<string>());
        // The next prompt in a compacted session resends T3's instructions and runtime notes.
        // Only root sessions get prompts, so a marker on a child session is never read.
        const markSessionCompacted = Effect.fn("AcpAdapter.markSessionCompacted")(function* (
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
        const continuationRequested = yield* Ref.make<false | "worker" | "provider">(false);
        const continuationGeneration = yield* Ref.make(0);
        const continuationPermit = yield* Semaphore.make(1);
        const continuationClosed = yield* Ref.make(false);
        // Quarantine stopped-run events so they cannot wake or attach to later runs.
        const stoppedRunQuarantine = yield* Ref.make(false);
        // Native subagents can outlive interrupts; carry lineage forward to finish their original turn items.
        const carryoverSubagents = yield* Ref.make<AcpCarryoverSubagents | null>(null);
        const handledBackgroundTaskIdsInActiveTurn = yield* Ref.make<ReadonlySet<string>>(
          new Set(),
        );
        const midTurnUnreportedCompletedTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Grok re-prompts on stale monitor notices; suppress output until a genuine terminal or app turn.
        const suppressPostSettleMonitorPrompt = yield* Ref.make(false);
        const runningBackgroundTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Reported tasks the agent waits on through `t3_background_wait`, and every running
        // reported task's label.
        const awaitedBackgroundTaskIds = new Set<string>();
        const reportedBackgroundTaskLabels = new Map<string, string>();
        // Bumped by each wait, so only the latest wait's limit releases its tasks.
        let awaitedHoldGeneration = 0;
        // Background command task id → the completed turn that owns its row. Ended commands stay,
        // bounded, so a later authoritative terminal still corrects the row on its run.
        const detachedBackgroundCommands = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Released outliving tool calls without a background task id → the completed turn that owns their row.
        const detachedUnawaitedTools = yield* Ref.make<ReadonlyMap<string, ActiveAcpTurn>>(
          new Map(),
        );
        // Commands detached when their post-settle hold expired. Their exit may never be reported,
        // so they keep agy from being recycled but do not count as pending background work.
        const holdExpiredCommandIds = new Set<string>();
        // Detached outliving commands that were still awaited when the turn settled post-reply,
        // each with the clock millis of its latest progress.
        const detachedAwaitedToolIds = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
        // Ended detached awaited command ids not yet claimed by an offered continuation wake.
        const unassignedEndedDetachedAwaitedIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // Ended detached awaited command ids owned by the currently offered continuation wake.
        const activeContinuationEndedAwaitedIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isDetachableOpenPromptCommand = (tool: AcpToolCallState) =>
          toolStatus(tool.status) === "running" &&
          flavor.postSettleCommandHold?.isCommand(tool) === true;
        const hasRunningDetachedOutlivingCommands = Effect.fnUntraced(function* (
          sessionId: string | null,
          options?: { readonly excludeHoldExpired?: boolean },
        ) {
          const detached = yield* Ref.get(detachedUnawaitedTools);
          for (const [toolCallId, owner] of detached) {
            if (sessionId !== null && owner.nativeThreadId !== sessionId) continue;
            if (options?.excludeHoldExpired === true && holdExpiredCommandIds.has(toolCallId)) {
              continue;
            }
            const tool = owner.tools.get(toolCallId);
            const status = tool === undefined ? undefined : toolStatus(tool.status);
            if (status === "pending" || status === "running") return true;
          }
          return false;
        });
        const pendingDetachedAwaitedTasks = Effect.fnUntraced(function* (
          nativeThreadId: string,
          activeContext?: ActiveAcpTurn,
        ): Effect.fn.Return<ReadonlyArray<OrchestrationV2PendingBackgroundTask>> {
          const tasks: Array<OrchestrationV2PendingBackgroundTask> = [];
          if (nativeThreadId === (yield* Ref.get(activeSessionId))) {
            for (const taskId of awaitedBackgroundTaskIds) {
              const description = reportedBackgroundTaskLabels.get(taskId);
              tasks.push({
                taskId,
                kind: "command",
                ...(description === undefined ? {} : { description }),
                awaited: true,
              });
            }
          }
          const awaitedIds = yield* Ref.get(detachedAwaitedToolIds);
          if (awaitedIds.size === 0) return tasks;
          const seen = new Set<string>();
          const appendIfRunning = (toolCallId: string, tool: AcpToolCallState | undefined) => {
            if (seen.has(toolCallId) || tool === undefined) return;
            const status = toolStatus(tool.status);
            if (status !== "pending" && status !== "running") return;
            seen.add(toolCallId);
            const description = tool.command?.trim() || tool.title?.trim() || undefined;
            tasks.push({
              taskId: toolCallId,
              kind: "command",
              ...(description === undefined ? {} : { description }),
              awaited: true,
            });
          };
          if (activeContext !== undefined && activeContext.nativeThreadId === nativeThreadId) {
            for (const toolCallId of awaitedIds.keys()) {
              appendIfRunning(toolCallId, activeContext.tools.get(toolCallId));
            }
          }
          const detached = yield* Ref.get(detachedUnawaitedTools);
          for (const toolCallId of awaitedIds.keys()) {
            const owner = detached.get(toolCallId);
            if (owner === undefined || owner.nativeThreadId !== nativeThreadId) continue;
            appendIfRunning(toolCallId, owner.tools.get(toolCallId));
          }
          return tasks;
        });
        // A listed terminal is live until its `terminal_update` reports an exit status.
        const liveAgentBackgroundWork = (sessionId: string) =>
          (agentBackgroundWork ?? []).filter(
            (work) =>
              work.type !== "terminal" ||
              typeof work.terminalId !== "string" ||
              agentTerminalsById.get(sessionScopedId(sessionId, work.terminalId))?.exitStatus ===
                undefined,
          );
        const pendingAgentBackgroundTerminals = (
          sessionId: string,
        ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
          liveAgentBackgroundWork(sessionId).flatMap((work) => {
            if (work.type !== "terminal" || typeof work.terminalId !== "string") return [];
            const taskId = work.terminalId.trim();
            if (taskId === "") return [];
            const description =
              agentTerminalsById
                .get(sessionScopedId(sessionId, work.terminalId))
                ?.command?.trim() || undefined;
            return [
              {
                taskId,
                kind: "command" as const,
                ...(description === undefined ? {} : { description }),
              },
            ];
          });
        // Between turns the root's roster follows the agent's snapshot. The run that settled
        // the turn keeps reading while its roster lists work, so this goes to it rather than
        // session-scoped: a session-scoped write is not ordered with that run's own snapshots.
        const refreshSettledBackgroundRoster = Effect.fnUntraced(function* (sessionId: string) {
          const active = yield* Ref.get(activeTurn);
          if (active !== null && !active.finalized) return;
          if (sessionId !== (yield* Ref.get(activeSessionId))) return;
          const previous = (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
          if (previous === undefined) return;
          const pendingBackgroundTasks = [
            // Awaited tool calls leave the roster on their own schedule.
            ...(previous.pendingBackgroundTasks ?? []).filter((task) => task.awaited === true),
            ...pendingAgentBackgroundTerminals(sessionId),
          ];
          if (Equal.equals(previous.pendingBackgroundTasks ?? [], pendingBackgroundTasks)) return;
          const refreshed: OrchestrationV2ProviderThread = {
            ...previous,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(previous.status === "active" ? { status: "idle" as const } : {}),
            pendingBackgroundTasks,
            updatedAt: yield* DateTime.now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, refreshed),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread: refreshed,
          });
        });
        // Drops specific finished detached awaited commands from a settled thread's roster when
        // no wake turn will run to clear them, preserving still-running or separately-waking work.
        const reconcileSettledDetachedAwaitedTasks = Effect.fnUntraced(function* (
          sessionId: string,
          endedToolCallIds: ReadonlySet<string>,
        ) {
          if (endedToolCallIds.size === 0) return;
          const active = yield* Ref.get(activeTurn);
          if (active !== null && !active.finalized && active.nativeThreadId === sessionId) return;
          if (sessionId !== (yield* Ref.get(activeSessionId))) return;
          const previous = (yield* Ref.get(providerThreadByNativeSessionId)).get(sessionId);
          if (previous === undefined) return;
          const listed = previous.pendingBackgroundTasks ?? [];
          if (!listed.some((task) => task.awaited === true && endedToolCallIds.has(task.taskId))) {
            return;
          }
          const runningAwaitedIds = new Set(
            (yield* pendingDetachedAwaitedTasks(sessionId)).map((task) => task.taskId),
          );
          const pendingBackgroundTasks = listed.filter(
            (task) =>
              task.awaited !== true ||
              !endedToolCallIds.has(task.taskId) ||
              runningAwaitedIds.has(task.taskId),
          );
          if (pendingBackgroundTasks.length === listed.length) return;
          const refreshed: OrchestrationV2ProviderThread = {
            ...previous,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(previous.status === "active" ? { status: "idle" as const } : {}),
            pendingBackgroundTasks,
            updatedAt: yield* DateTime.now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, refreshed),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread: refreshed,
          });
        });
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
        const detachBackgroundCommands = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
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
          if (context.unawaitedToolCallIds.size > 0) {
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
            if (running) return;
            reportedBackgroundTaskLabels.delete(taskId);
            const sessionId = yield* Ref.get(activeSessionId);
            if (awaitedBackgroundTaskIds.delete(taskId) && sessionId !== null) {
              // The wake's own turn drops the task when it starts; this covers a task that
              // wakes nobody, without showing the thread as done in between.
              yield* Effect.sleep(ENDED_AWAITED_TASK_GRACE).pipe(
                Effect.andThen(reconcileSettledDetachedAwaitedTasks(sessionId, new Set([taskId]))),
                Effect.forkIn(sessionScope),
              );
            }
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

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) =>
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
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...knownProviderThread,
            // The settled turn's snapshot is still cached as active; no turn runs now.
            ...(context === null && knownProviderThread.status === "active"
              ? { status: "idle" as const }
              : {}),
            contextUsage:
              (yield* Ref.get(contextUsageBySessionId)).get(sessionId) ??
              knownProviderThread.contextUsage ??
              null,
            nativeMetadata:
              (yield* Ref.get(nativeMetadataBySessionId)).get(sessionId) ??
              knownProviderThread.nativeMetadata ??
              null,
            // The server orders a late report against the turn's closing snapshot by this
            // stamp, and agents can send both within the same millisecond.
            updatedAt:
              context === null
                ? DateTime.max(
                    now,
                    DateTime.add(knownProviderThread.updatedAt, { milliseconds: 1 }),
                  )
                : now,
          };
          yield* Ref.update(providerThreadByNativeSessionId, (current) =>
            new Map(current).set(sessionId, providerThread),
          );
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver,
            providerThread,
            // Agents like Kimi report usage after the prompt settles, when no run receives it.
            ...(context === null ? { sessionScoped: true } : {}),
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
          const previous = (yield* Ref.get(contextUsageBySessionId)).get(notification.sessionId);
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
        let scheduleUnsettledReplyVerification: (
          context: ActiveAcpTurn,
        ) => Effect.Effect<void> = () => Effect.void;
        const cancelUnsettledReplyVerification = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
        ) {
          context.unsettledReplyVerifyGeneration += 1;
          const fiber = context.unsettledReplyVerifyFiber;
          context.unsettledReplyVerifyFiber = undefined;
          if (fiber !== undefined) {
            yield* Fiber.interrupt(fiber).pipe(Effect.forkDetach, Effect.asVoid);
          }
        });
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
        const unsettledReplyVerifyGraceMillis =
          flavor.unsettledReplyVerifyGrace === undefined
            ? undefined
            : Duration.toMillis(flavor.unsettledReplyVerifyGrace);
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
          holdExpiredCommandIds.clear();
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
          pendingWirePrompts.clear();
          yield* endReleasedTools("failed");
          agentRequests.clear();
          yield* cancelPendingRuntimeRequests();
          const previousCarryover = yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              yield* Ref.update(continuationGeneration, (value) => value + 1);
              agentBackgroundWork = null;
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(wakeReports, noWakeReports);
              yield* Ref.set(continuationRequested, false);
              yield* Ref.set(runningBackgroundTaskIds, new Set());
              awaitedBackgroundTaskIds.clear();
              yield* Ref.set(detachedBackgroundCommands, new Map());
              yield* Ref.set(detachedUnawaitedTools, new Map());
              yield* Ref.set(detachedAwaitedToolIds, new Map());
              yield* Ref.set(unassignedEndedDetachedAwaitedIds, new Set());
              yield* Ref.set(activeContinuationEndedAwaitedIds, new Set());
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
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
          const terminatedAt = yield* DateTime.now;
          const threadsWithPending = [...(yield* Ref.get(providerThreadByNativeSessionId))].filter(
            ([, thread]) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
          );
          for (const [nativeSessionId, thread] of threadsWithPending) {
            const cleared: OrchestrationV2ProviderThread = {
              ...thread,
              pendingBackgroundTasks: [],
              updatedAt: terminatedAt,
            };
            yield* Ref.update(providerThreadByNativeSessionId, (current) =>
              new Map(current).set(nativeSessionId, cleared),
            );
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver,
              providerThread: cleared,
            });
          }
        });
        const handleRuntimeTerminationAtGeneration = (runtimeGeneration: number) =>
          runRuntimeCallbackAtGeneration(
            runtimeGeneration,
            Effect.gen(function* () {
              yield* requireRuntimeRestart;
              if (!followsAgentWorkState) {
                // An open prompt fails with its transport. A turn held open after the prompt settled
                // (running tool, pending request, or open reply) has no prompt to fail it.
                const held = yield* Ref.get(activeTurn);
                const failHeldTurn =
                  held !== null &&
                  held.promptSettled &&
                  !held.finalized &&
                  ((held.promptSettledStatus === "cancelled" && !held.interrupted) ||
                    (flavor.toolOutlivesPrompt !== undefined &&
                      (hasDeferredBackgroundWork(held) || held.replyOpen)));
                if (failHeldTurn) {
                  // Releasing the request hold below would let a sleeping deferred finalize
                  // complete this turn before it is failed, so stale that timer first.
                  held.backgroundFinalizeGeneration += 1;
                }
                yield* clearTerminatedBackgroundWork();
                if (!failHeldTurn) return;
                for (const tool of held.tools.values()) {
                  const status = toolStatus(tool.status);
                  if (status === "pending" || status === "running" || status === "waiting") {
                    yield* emitTool(held, tool, "failed");
                  }
                }
                yield* terminalizeOpenSubagents(held, "failed");
                yield* finalizeTurn(
                  held,
                  "failed",
                  makeProviderFailure({ class: "transport_error" }),
                );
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
        const noteUndecodableNotification = Effect.fn("AcpAdapter.noteUndecodableNotification")(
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
          onTermination: AcpAdapterRuntimeInput["onTermination"] = () =>
            handleRuntimeTerminationAtGeneration(runtimeGeneration),
        ): AcpAdapterRuntimeInput => {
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
              ...(advertisePromptSuggestions ? { session: { promptSuggestions: {} } } : {}),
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
        let runtimeStartedAt = 0;
        let runtime!: AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeMcpBridge: AcpMcpOverAcpBridge | undefined;
        // The process environment carries this thread's identity and MCP access.
        let runtimeThreadId: ThreadId | null = null;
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
          context.completedPreSteerStep = null;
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
          const preSteerStep = context.completedPreSteerStep;
          if (preSteerStep === null) return;
          context.completedPreSteerStep = null;
          const ready: Array<PendingPromptSteer> = [];
          const remaining: Array<PendingPromptSteer> = [];
          for (const steer of context.pendingPromptSteers) {
            const inFlight =
              steer.attemptDispatched !== null && (yield* Deferred.isDone(steer.attemptDispatched));
            (inFlight ? ready : remaining).push(steer);
          }
          if (ready.length === 0) return;
          context.pendingPromptSteers.splice(0, context.pendingPromptSteers.length, ...remaining);
          if (preSteerStep.reply === null) {
            yield* closeTextStreams(context);
          } else {
            yield* finalizePreSteerReply(context, preSteerStep.reply);
          }
          for (const steer of ready) {
            yield* emitPendingSteer(context, steer);
            steer.released = true;
            yield* emitSteerStatus(context, steer.messageId, "completed", true);
          }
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
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
            isKnownToolCall,
          });
          if (action === "mark_reply_complete") {
            const reply = lastAssistantReply(context);
            context.completedPreSteerStep = {
              reply: reply !== null && reply.text.trim().length > 0 ? reply : null,
            };
          } else if (action === "release_deferred") {
            yield* releaseDeferredPromptSteers(context);
          } else if (action === "finalize_reply") {
            const reply = lastAssistantReply(context);
            if (reply !== null && reply.text.trim().length > 0) {
              yield* finalizePreSteerReply(context, reply);
            }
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
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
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
            hasCompletedPreSteerReply: context.completedPreSteerStep !== null,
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
              segment !== null &&
              (segment.sourceMessageId !== null || !acpUnnamedTextEndsInsideCode(segment.text))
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
                text: stripT3PromptInstructions(entry.text),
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
                      searchedFile: yield* isSearchedFile(toolCall, path),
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

        const drainSubagentTranscript = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          finalize: boolean,
          stop?: Deferred.Deferred<void>,
        ) {
          const readTranscript = flavor.readSubagentTranscript;
          if (readTranscript === undefined) return false;
          return yield* subagent.transcriptDrainPermit.withPermit(
            Effect.gen(function* () {
              if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
              const nativeTaskId =
                subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
              const siblings = yield* subagentSiblings(subagent);
              const { entries, model, modelSelection } = yield* readTranscript({
                sessionId: subagent.rootSessionId,
                nativeTaskId,
                childSessionId: subagent.childSessionId,
                launch: { title: subagent.task.title, prompt: subagent.task.prompt },
                siblings,
                finalize,
              }).pipe(
                Effect.catchCause(() =>
                  Effect.succeed({ entries: [], model: undefined, modelSelection: undefined }),
                ),
              );
              if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
              const previous = subagent.task.modelSelection;
              const selectionChanged =
                previous && modelSelection
                  ? !modelSelectionsEqual(previous, modelSelection)
                  : previous !== modelSelection;
              if (model !== undefined && (model !== subagent.task.model || selectionChanged)) {
                subagent.task = {
                  ...subagent.task,
                  model,
                  modelSelection,
                  updatedAt: yield* DateTime.now,
                };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                });
              }
              const previousReply = subagent.assistantText;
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
              if (finalize && subagent.transcriptOpenEntries.size > 0) {
                // Settle open entries that scrolled out of the transcript tail cap before finishing.
                for (const [itemId, openEntry] of subagent.transcriptOpenEntries) {
                  if (stop !== undefined && (yield* Deferred.isDone(stop))) return false;
                  if (seenIds.has(itemId)) continue;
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
              }
              if (
                subagent.wakeTranscript === "retry" &&
                subagent.assistantText !== previousReply &&
                subagent.assistantText.length > 0
              ) {
                subagent.task = {
                  ...subagent.task,
                  result: subagent.assistantText,
                  updatedAt: yield* DateTime.now,
                };
                yield* emitProviderEvent({
                  type: "subagent.updated",
                  driver,
                  subagent: subagent.task,
                  sessionScoped: true,
                });
                subagent.wakeTranscript = undefined;
              }
              return changed;
            }),
          );
        });

        const stopSubagentTranscriptFollower = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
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
            yield* subagent.transcriptDrainPermit.withPermit(Effect.void);
          }
        });

        const stopIdleOutlivingSubagents = Effect.fnUntraced(function* () {
          const subagents = new Set<ActiveAcpSubagent>([
            ...[...idleOutlivingSubagents.values()].flatMap((entries) => [...entries.values()]),
            ...trailingTranscriptDrains,
          ]);
          idleOutlivingSubagents.clear();
          for (const subagent of subagents) {
            if (subagent.task.parked) yield* setSubagentParked(subagent, false, true);
          }
          yield* Effect.forEach(subagents, stopSubagentTranscriptFollower, { discard: true });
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
          reported: AcpAdapterSubagentUpdate,
        ) {
          // Providers with cancellation detection already classify their subagent failures.
          const update: AcpAdapterSubagentUpdate =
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
          const parked = update.status === "idle" && update.parked === true;
          if (
            existing !== undefined &&
            existing.task.status === update.status &&
            updateIsTerminal &&
            existing.terminalStatusProjected &&
            (existing.task.parked === true) === parked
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
          const task: OrchestrationV2Subagent = withAcpSubagentProgress(
            withSubagentParked(
              {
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
              },
              parked,
            ),
            update.progress ?? existing?.task.progress,
          );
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
            wakeTranscript: undefined,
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
            yield* stopSubagentTranscriptFollower(subagent);
            yield* drainSubagentTranscript(subagent, true);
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
              ...(subagent.task.progress === undefined ? {} : { progress: subagent.task.progress }),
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
              title: null,
              activityUnset: false,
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
          status: AcpAdapterSubagentUpdate["status"],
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
            // A launch tool keyed by the delegation id claims the child; otherwise the
            // delegation makes the card.
            if (child.subagent === undefined && child.delegationId !== null) {
              const nativeTaskId = child.delegationId;
              const launched = context.subagents.get(nativeTaskId);
              yield* emitSubagent(context, {
                nativeTaskId,
                childSessionId: sessionId,
                prompt: launched?.task.prompt ?? child.prompt,
                title: launched?.task.title ?? child.title,
                model: launched?.task.model ?? null,
                status: "running",
                result: child.result,
              });
              const subagent = context.subagents.get(nativeTaskId);
              if (subagent !== undefined) {
                child.subagent = subagent;
                child.owner = context;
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
                // A settled child unsettles only when its work started after the settle.
                startedAt: acpSubagentStatusIsTerminal(subagent.task.status)
                  ? yield* DateTime.now
                  : subagent.task.startedAt,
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
          const extracted = flavor.extractSubagentSessionEvent(notification);
          // A message delegates only to an announced child, from its announced parent. Agents
          // also publish a child's reply on the parent's session, addressed to the parent.
          const delegated =
            extracted?.type === "delegation"
              ? nativeChildren.get(extracted.childSessionId)
              : undefined;
          const event =
            extracted?.type === "message" ||
            (extracted?.type === "delegation" &&
              (delegated === undefined ||
                (extracted.parentSessionId !== null &&
                  extracted.parentSessionId !== delegated.parentSessionId)))
              ? undefined
              : extracted;
          if (event !== undefined) {
            if (yield* Ref.get(stoppedRunQuarantine)) return true;
            const known = nativeChildren.has(event.childSessionId);
            const child = nativeChild(event.childSessionId);
            if (event.type === "state") {
              // Only the announcement on the parent session sets ownership; a sender does not.
              child.parentSessionId = event.parentSessionId;
              if (event.title !== undefined) child.title = event.title;
              if (event.status !== undefined) {
                child.activityUnset = false;
                yield* setNativeChildState(child, event.status, event.result);
              } else if (!known) {
                child.activityUnset = true;
                child.status = "completed";
              }
            } else {
              child.delegationId = event.delegationId;
              child.prompt = event.prompt;
              if (child.activityUnset) {
                child.activityUnset = false;
                child.status = "running";
              }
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
          ) {
            if (extracted === undefined || extracted.type === "state") return false;
            // Agents mirror a child's delegation and reply onto the parent; its card shows both.
            const [sender, recipient] =
              extracted.type === "message"
                ? [extracted.senderSessionId, extracted.recipientSessionId]
                : [extracted.parentSessionId, extracted.childSessionId];
            const isChildOf = (child: string | null, parent: string | null) =>
              child !== null &&
              parent !== null &&
              nativeChildren.get(child)?.parentSessionId === parent;
            return isChildOf(sender, recipient) || isChildOf(recipient, sender);
          }
          // Children are announced before their traffic; other sessions keep their own routing.
          if (!nativeChildren.has(notification.sessionId)) return false;
          if (yield* Ref.get(stoppedRunQuarantine)) return true;
          const update = notification.update;
          const trafficChild = nativeChild(notification.sessionId);
          if (trafficChild.activityUnset) {
            trafficChild.activityUnset = false;
            trafficChild.status = "running";
          }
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
            (flavor.subagentsIdleOnTurnCompletion === true &&
              flavor.subagentsOutlivingPrompt === undefined) ||
            flavor.subagentsReportAfterPrompt === true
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

        interface OutlivingSubagentCandidate {
          readonly subagent: ActiveAcpSubagent;
          readonly status: OrchestrationV2Subagent["status"];
          readonly epoch: number;
        }
        type OutlivingSubagentCandidates = ReadonlyMap<string, OutlivingSubagentCandidate>;
        type OutlivingSubagentsReport = Effect.Success<
          ReturnType<NonNullable<AcpAdapterFlavor["subagentsOutlivingPrompt"]>>
        >;
        const canIdleOutlivingSubagent = (
          context: ActiveAcpTurn,
          taskId: string,
          subagent: ActiveAcpSubagent,
          allowIdle: boolean,
        ) => {
          if (!allowIdle || subagent.task.status !== "running") return false;
          const launchTool = context.tools.get(taskId);
          return (
            launchTool === undefined ||
            launchTool.status === "completed" ||
            launchTool.status === "failed"
          );
        };
        const setSubagentParked = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          parked: boolean,
          sessionScoped: boolean,
        ) {
          subagent.task = {
            ...withSubagentParked(subagent.task, parked),
            updatedAt: yield* DateTime.now,
          };
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver,
            subagent: subagent.task,
            ...(sessionScoped ? { sessionScoped: true } : {}),
          });
        });

        /** Applies one read of outliving subagents to the open turn: idle, park, unpark, or wake. */
        const applyOutlivingSubagentsReport = Effect.fn("applyOutlivingSubagentsReport")(function* (
          context: ActiveAcpTurn,
          candidates: OutlivingSubagentCandidates,
          reported: OutlivingSubagentsReport,
          allowIdle: boolean,
        ) {
          const isTurnActive = Effect.map(
            Ref.get(activeTurn),
            (current) => !context.finalized && !context.interrupted && current === context,
          );
          const atWork = new Set(reported.atWork);
          const parked = new Set(reported.parked);
          const ended = new Set(reported.ended);
          for (const [taskId, candidate] of candidates) {
            if (!(yield* isTurnActive)) return;
            const { subagent } = candidate;
            if (
              subagent.task.status !== candidate.status ||
              subagent.lifecycleEpoch !== candidate.epoch
            ) {
              continue;
            }
            const workers = reported.workerIds?.get(taskId);
            if (workers !== undefined) subagent.workerIds = workers;
            // A worker can finish and park again before the queued wake starts. No running
            // transcript follower will pick up its reply in that case.
            if (
              subagent.wakeTranscript === "pending" &&
              (parked.has(taskId) || ended.has(taskId))
            ) {
              // Mark the retry before reading. If the turn ends during the read, its
              // final drain waits on the same permit until the reply has been published.
              subagent.wakeTranscript = "retry";
              yield* drainSubagentTranscript(subagent, true);
            }
            if (canIdleOutlivingSubagent(context, taskId, subagent, allowIdle)) {
              if (atWork.has(taskId)) continue;
              yield* emitSubagent(context, {
                nativeTaskId: taskId,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: "idle",
                childSessionId: subagent.childSessionId,
                result: null,
                parked: parked.has(taskId),
              });
              continue;
            }
            // Only a recorded kill or stop unparks; an unreadable roster proves nothing.
            const nextParked =
              parked.has(taskId) || (subagent.task.parked === true && !ended.has(taskId));
            if (
              subagent.task.status === "idle" &&
              !atWork.has(taskId) &&
              (subagent.task.parked === true) !== nextParked
            ) {
              // An earlier run's subagent: that run's subscriber is gone, so persist it directly.
              yield* setSubagentParked(
                subagent,
                nextParked,
                subagent.task.runId !== context.input.runId,
              );
              continue;
            }
            if (subagent.task.status === "idle" && atWork.has(taskId)) {
              yield* stopSubagentTranscriptFollower(subagent);
              if (!(yield* isTurnActive)) return;
              if (
                subagent.task.status !== candidate.status ||
                subagent.lifecycleEpoch !== candidate.epoch
              ) {
                continue;
              }
              subagent.wakeTranscript = undefined;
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
                // A settled child unsettles only when its work started after the settle.
                startedAt: yield* DateTime.now,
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
              yield* emitSubagent(context, {
                nativeTaskId: taskId,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: "running",
                childSessionId: subagent.childSessionId,
                result: null,
              });
            }
          }
        });

        const knownChildSessions = (candidates: OutlivingSubagentCandidates) => {
          const ids = new Map<string, ReadonlyArray<string>>();
          for (const [taskId, { subagent }] of candidates) {
            if (subagent.workerIds !== undefined) ids.set(taskId, subagent.workerIds);
            else if (subagent.childSessionId !== null) ids.set(taskId, [subagent.childSessionId]);
          }
          return ids;
        };

        let parkedSubagentWatcher: object | undefined;
        const parkedSubagentsBySession = () =>
          [...idleOutlivingSubagents].flatMap(([sessionId, entries]) => {
            const parked = [...entries].filter(([, subagent]) => subagent.task.parked === true);
            return parked.length === 0 ? [] : [[sessionId, parked] as const];
          });
        /**
         * Parked subagents can wake or die with no root update. One poller reads off the callback
         * permit and applies the read under it only if the session, turn and subagent are unchanged:
         * a wake rejoins the open turn or offers a continuation, a kill or stop clears the marker.
         */
        const watchParkedSubagents = Effect.suspend(() => {
          const readSubagents = flavor.subagentsOutlivingPrompt;
          if (
            readSubagents === undefined ||
            parkedSubagentWatcher !== undefined ||
            parkedSubagentsBySession().length === 0
          ) {
            return Effect.void;
          }
          const watcher = {};
          parkedSubagentWatcher = watcher;
          return Effect.gen(function* () {
            while (true) {
              const onPollSleep = options.testHooks?.onParkedSubagentPollSleep;
              yield* onPollSleep?.(true) ?? Effect.void;
              yield* Effect.sleep(Duration.millis(ACP_PARKED_SUBAGENT_POLL_MS)).pipe(
                Effect.ensuring(onPollSleep?.(false) ?? Effect.void),
              );
              const sessions = parkedSubagentsBySession();
              if (sessions.length === 0) return;
              for (const [sessionId, parked] of sessions) {
                const generation = yield* Ref.get(continuationGeneration);
                const turn = yield* Ref.get(activeTurn);
                const candidates: OutlivingSubagentCandidates = new Map(
                  parked.map(([taskId, subagent]) => [
                    taskId,
                    { subagent, status: subagent.task.status, epoch: subagent.lifecycleEpoch },
                  ]),
                );
                const childSessionIds = knownChildSessions(candidates);
                const reported = yield* readSubagents({
                  sessionId,
                  nativeTaskIds: [...candidates.keys()],
                  childSessionIds,
                  parkedChildrenOnly: true,
                });
                // A cancelled offer can leave a reply pending after its worker has parked again.
                const pendingReply = (taskId: string) =>
                  candidates.get(taskId)?.subagent.wakeTranscript === "pending";
                if (
                  reported.atWork.length === 0 &&
                  reported.ended.length === 0 &&
                  !reported.parked.some(pendingReply)
                ) {
                  continue;
                }
                yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    if (
                      (yield* Ref.get(stoppedRunQuarantine)) ||
                      (yield* Ref.get(activeSessionId)) !== sessionId ||
                      (yield* Ref.get(continuationGeneration)) !== generation ||
                      (yield* Ref.get(activeTurn)) !== turn
                    ) {
                      return;
                    }
                    const unchanged = new Map(
                      [...candidates].filter(
                        ([taskId, { subagent, status, epoch }]) =>
                          idleOutlivingSubagents.get(sessionId)?.get(taskId) === subagent &&
                          subagent.task.status === status &&
                          subagent.task.parked === true &&
                          subagent.lifecycleEpoch === epoch &&
                          (subagent.workerIds === undefined ||
                            subagent.workerIds === childSessionIds.get(taskId)),
                      ),
                    );
                    if (turn !== null) {
                      if (turn.nativeThreadId === sessionId) {
                        yield* applyOutlivingSubagentsReport(turn, unchanged, reported, false);
                      }
                      return;
                    }
                    let sawWake = false;
                    for (const [taskId, { subagent }] of unchanged) {
                      const ended = reported.ended.includes(taskId);
                      if (pendingReply(taskId) && (ended || reported.parked.includes(taskId))) {
                        // Let the turn subscriber receive the final reply before we stop watching.
                        sawWake = true;
                      } else if (ended) {
                        yield* setSubagentParked(subagent, false, true);
                      } else if (reported.atWork.includes(taskId)) {
                        subagent.wakeTranscript = "pending";
                        sawWake = true;
                      }
                    }
                    if (sawWake) yield* offerContinuationRun(sessionId, "worker");
                  }),
                );
              }
            }
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (parkedSubagentWatcher === watcher) parkedSubagentWatcher = undefined;
              }),
            ),
            Effect.ignoreCause,
            Effect.forkIn(sessionScope),
            Effect.asVoid,
          );
        });

        reconcileOutlivingSubagents = Effect.fn("AcpAdapter.reconcileOutlivingSubagents")(
          function* (
            context: ActiveAcpTurn,
            reconcileOptions?: {
              readonly allowIdle?: boolean;
              readonly rearmOnClear?: boolean;
            },
          ) {
            if (flavor.subagentsOutlivingPrompt === undefined) return;
            const isTurnActive = Effect.map(
              Ref.get(activeTurn),
              (current) => !context.finalized && !context.interrupted && current === context,
            );
            if (!(yield* isTurnActive)) return;
            const allowIdle = reconcileOptions?.allowIdle !== false;
            const hadDeferredWork =
              reconcileOptions?.rearmOnClear === true && hasDeferredBackgroundWork(context);
            const nativeTaskId = (subagent: ActiveAcpSubagent) =>
              subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id);
            if (flavor.outlivingSubagentsAtWork !== undefined) {
              const carryover = yield* Ref.get(carryoverSubagents);
              const tracked = new Set([
                ...context.subagents.keys(),
                ...(idleOutlivingSubagents.get(context.nativeThreadId)?.keys() ?? []),
                ...(carryover?.sessionId === context.nativeThreadId
                  ? carryover.subagents.map(nativeTaskId)
                  : []),
              ]);
              const atWork = yield* flavor.outlivingSubagentsAtWork({
                sessionId: context.nativeThreadId,
              });
              for (const child of atWork) {
                if (
                  tracked.has(child.nativeTaskId) ||
                  context.subagentsBySessionId.has(child.childSessionId)
                ) {
                  continue;
                }
                if (!(yield* isTurnActive)) return;
                yield* emitSubagent(context, {
                  ...child,
                  model: null,
                  status: child.parked === true ? "idle" : "running",
                  result: null,
                });
              }
            }
            const candidates = new Map<string, OutlivingSubagentCandidate>();
            for (const subagent of context.subagents.values()) {
              const taskId = nativeTaskId(subagent);
              if (
                canIdleOutlivingSubagent(context, taskId, subagent, allowIdle) ||
                subagent.task.status === "idle"
              ) {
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
            const reported = yield* flavor.subagentsOutlivingPrompt({
              sessionId: context.nativeThreadId,
              nativeTaskIds: [...candidates.keys()],
              childSessionIds: knownChildSessions(candidates),
              parkedTaskIds: [...candidates]
                .filter(([, { subagent }]) => subagent.task.parked)
                .map(([id]) => id),
            });
            yield* applyOutlivingSubagentsReport(context, candidates, reported, allowIdle);
            yield* watchParkedSubagents;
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
            context.promptSettled && backgroundCommandTaskId !== undefined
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
            );
            if (followsAgentWorkState) yield* syncNativeChildren(context);
            if (subagentUpdate.suppressNormalTool !== false) {
              yield* rearmDeferredFinalize(context);
              return;
            }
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
            turnItem = {
              ...base,
              type: "compaction",
              driver,
              ...(summary === undefined ? {} : { summary }),
              ...(context.contextUsage?.usedTokens === undefined
                ? {}
                : { beforeTokenCount: context.contextUsage.usedTokens }),
            };
            if (status === "completed") {
              context.contextUsage = null;
              yield* Ref.update(contextUsageBySessionId, (current) => {
                const updated = new Map(current);
                updated.delete(context.nativeThreadId);
                return updated;
              });
              // A completion projected at turn end must not swallow the agent's later real one.
              yield* markSessionCompacted(
                context.nativeThreadId,
                projectedStatus === undefined
                  ? toolCall.toolCallId.slice("acp-compaction:".length)
                  : undefined,
              );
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
              searchedFile: yield* isSearchedFile(
                toolCall,
                path,
                context.input.runtimePolicy.cwd ?? process.cwd(),
              ),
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
            yield* reconcileOutlivingSubagents(context);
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

        /**
         * The runtime leaves unbridged http servers out for an agent that does not accept http.
         * Said once per native session, and again when the skipped set changes.
         */
        const noticedSkippedMcpServers = new Map<string, string>();
        const emitSkippedMcpServersNotice = Effect.fnUntraced(function* (context: ActiveAcpTurn) {
          const setup = yield* Ref.get(activeSessionSetup);
          if (
            setup === null ||
            (setup.acceptsHttpMcpServers ??
              AcpSessionRuntime.acceptsHttpMcpServers(setup.initializeResult))
          ) {
            return;
          }
          const session = yield* mcpSessions.read(context.input.threadId);
          const names =
            session === undefined
              ? []
              : (session.tools?.servers ?? [])
                  .filter(
                    (server) =>
                      server.transport.type === "http" &&
                      !isGatewayRoutedHttpMcpServer(server, session.endpoint),
                  )
                  .map((server) => server.name);
          const key = names.join("\n");
          if (key === (noticedSkippedMcpServers.get(context.nativeThreadId) ?? "")) return;
          noticedSkippedMcpServers.set(context.nativeThreadId, key);
          if (names.length === 0) return;
          yield* emitNotice(context, {
            severity: "warning",
            // The row shows one truncated line, so the names come first.
            title: `MCP servers skipped: ${names.join(", ")}`,
            description:
              "This agent does not accept MCP servers that connect over HTTP, so T3 Code left them out of this session. Local command servers and signed-in servers routed through the Labs MCP gateway still work.",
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
            blocks: ReadonlyArray<{ readonly display: string; readonly uncut: string }>,
            replace = false,
          ) {
            const text = blocks.map((block) => block.display).join("\n");
            const uncutText = blocks.map((block) => block.uncut).join("\n");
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
              if (role === "user") {
                const uncutBefore = replace ? undefined : current.uncutUserText.get(key);
                const shownBefore = replace ? "" : (previous?.text ?? "");
                const parts = blocks.flatMap((block, index) => [
                  ...(index === 0 ? [] : [[1, 1] as const]),
                  [block.display.length, block.uncut.length] as const,
                ]);
                const uncut: UncutUserText | undefined =
                  uncutBefore !== undefined || uncutText.length > text.length
                    ? {
                        text: `${uncutBefore?.text ?? shownBefore}${uncutText}`,
                        parts: [
                          ...(uncutBefore?.parts ?? [[shownBefore.length, shownBefore.length]]),
                          ...parts,
                        ],
                      }
                    : undefined;
                if (uncut !== undefined && mayContainT3PromptInstructions(uncut.text)) {
                  current.uncutUserText.set(key, uncut);
                } else {
                  current.uncutUserText.delete(key);
                }
              }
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

        const offerContinuationRun = Effect.fnUntraced(function* (
          sessionId: string,
          source: "worker" | "provider" = "provider",
        ) {
          if (continuationRequests === undefined) {
            return false;
          }
          const pending = yield* continuationPermit.withPermit(
            Effect.gen(function* () {
              if (yield* Ref.get(continuationClosed)) return Option.none();
              if (yield* Ref.get(stoppedRunQuarantine)) return Option.none();
              if (yield* Ref.get(continuationRequested)) {
                // This completion piggybacks on the already-offered wake, so attach its ids to it.
                const unassigned = yield* Ref.getAndSet(
                  unassignedEndedDetachedAwaitedIds,
                  new Set(),
                );
                if (unassigned.size > 0) {
                  yield* Ref.update(
                    activeContinuationEndedAwaitedIds,
                    (current) => new Set([...current, ...unassigned]),
                  );
                }
                return Option.none();
              }
              const route = yield* Ref.get(lastTurnRoute);
              if (route === null) return Option.none();
              const claimed = yield* Ref.getAndSet(unassignedEndedDetachedAwaitedIds, new Set());
              yield* Ref.set(activeContinuationEndedAwaitedIds, claimed);
              yield* Ref.set(continuationRequested, source);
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
          const clearOwner = Effect.gen(function* () {
            if ((yield* Ref.get(continuationGeneration)) !== generation) return;
            yield* Ref.set(continuationRequested, false);
            const ownedEndedIds = yield* Ref.getAndSet(
              activeContinuationEndedAwaitedIds,
              new Set(),
            );
            if (!(yield* Ref.get(stoppedRunQuarantine))) {
              yield* reconcileSettledDetachedAwaitedTasks(sessionId, ownedEndedIds);
            }
          });
          const clearIfCurrent = () => continuationPermit.withPermit(clearOwner);
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver,
            detail: null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent,
            onRunEndedWithoutStarting: clearIfCurrent,
            dispatchIfCurrent: (effect) =>
              continuationPermit.withPermit(
                Effect.gen(function* () {
                  if (yield* Ref.get(stoppedRunQuarantine)) {
                    yield* clearOwner;
                    return Option.none();
                  }
                  if ((yield* Ref.get(continuationGeneration)) !== generation) {
                    return Option.none();
                  }
                  if (!(yield* Ref.get(continuationRequested))) return Option.none();
                  // Retain the dispatch flag until continuation starts so late frames cannot enqueue duplicates.
                  const exit = yield* Effect.exit(effect);
                  if (Exit.isFailure(exit)) {
                    yield* clearOwner;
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
            (yield* Ref.get(wakeBuffer)).some((notification) =>
              acpPostSettleContinuationOfferEvidence(notification, flavor),
            )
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
          if (context === undefined || !context.promptSettled) return;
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
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return false;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return false;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return false;
          const owner = [...(yield* Ref.get(detachedBackgroundCommands)).values()].find(
            (turn) => turn.tools.get(update.toolCallId)?.backgroundCommandTaskId !== undefined,
          );
          if (owner === undefined) return false;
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
          const none = { projected: false, detachedAwaitedEnded: false } as const;
          const update = notification.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return none;
          }
          if (active?.finalized === false && active.tools.has(update.toolCallId)) return none;
          if (yield* Ref.get(stoppedRunQuarantine)) return none;
          if (notification.sessionId !== (yield* Ref.get(activeSessionId))) return none;
          const owner =
            (active?.finalized === true &&
            active.finalizedStatus === "completed" &&
            active.unawaitedToolCallIds.has(update.toolCallId) &&
            active.tools.has(update.toolCallId)
              ? active
              : undefined) ?? (yield* Ref.get(detachedUnawaitedTools)).get(update.toolCallId);
          if (owner === undefined) return none;
          for (const event of parseSessionUpdateEvent(notification).events) {
            if (event._tag === "ToolCallUpdated") yield* emitTool(owner, event.toolCall);
          }
          const updatedTool = owner.tools.get(update.toolCallId);
          const updatedStatus =
            updatedTool === undefined ? undefined : toolStatus(updatedTool.status);
          let detachedAwaitedEnded = false;
          if (updatedStatus === "pending" || updatedStatus === "running") {
            const progressAt = yield* Clock.currentTimeMillis;
            yield* Ref.update(detachedAwaitedToolIds, (current) =>
              current.has(update.toolCallId)
                ? new Map(current).set(update.toolCallId, progressAt)
                : current,
            );
          } else {
            const wasAwaited = (yield* Ref.get(detachedAwaitedToolIds)).has(update.toolCallId);
            if (wasAwaited) {
              detachedAwaitedEnded = true;
              yield* Ref.update(detachedAwaitedToolIds, (current) => {
                if (!current.has(update.toolCallId)) return current;
                const next = new Map(current);
                next.delete(update.toolCallId);
                return next;
              });
              // When continuations are enabled, the wake turn's finalize clears the roster once
              // the agent reacts; clearing early can finalize a delegated child before its reply.
              if (active === null && !postSettleContinuationEnabled) {
                yield* reconcileSettledDetachedAwaitedTasks(
                  owner.nativeThreadId,
                  new Set([update.toolCallId]),
                );
              } else if (active === null && postSettleContinuationEnabled) {
                yield* Ref.update(unassignedEndedDetachedAwaitedIds, (current) =>
                  new Set(current).add(update.toolCallId),
                );
              }
            }
          }
          return { projected: true, detachedAwaitedEnded } as const;
        });

        const bufferPostSettleWake = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          if (!postSettleContinuationEnabled || continuationRequests === undefined) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: false,
              detachedAwaitedEnded: false,
            };
          }
          if (yield* Ref.get(stoppedRunQuarantine)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: true,
              detachedAwaitedEnded: false,
            };
          }
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (rootSessionId === null || notification.sessionId !== rootSessionId) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: false,
              detachedAwaitedEnded: false,
            };
          }
          const { projected: projectedDetachedUnawaitedTool, detachedAwaitedEnded } =
            yield* projectDetachedUnawaitedTool(notification, null);
          if (!acpPostSettleWakeEvidence(notification, flavor)) {
            return {
              buffered: false,
              offerContinuation: false,
              stopProcessing: projectedDetachedUnawaitedTool,
              detachedAwaitedEnded,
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
          }
          const backgroundWorkRunning = (yield* Ref.get(runningBackgroundTaskIds)).size > 0;
          const handledInTurnCount = (yield* Ref.get(handledBackgroundTaskIdsInActiveTurn)).size;
          // Chunks carry no task id: while an unpolled completion awaits its report, keep them.
          const isInTurnHandledAgentChatter =
            handledInTurnCount > 0 &&
            (yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size === 0 &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk");
          // Grok re-prompts for each post-settle monitor event; retaining them would replay the whole burst.
          let buffered = false;
          if (
            !alreadyHandledToolUpdate &&
            !projectedDetachedUnawaitedTool &&
            !isInTurnHandledAgentChatter &&
            acpPostSettleWakeShouldBuffer(notification, backgroundWorkRunning)
          ) {
            yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
            buffered = true;
          }
          if (!acpPostSettleContinuationOfferEvidence(notification, flavor)) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
              detachedAwaitedEnded,
            };
          }
          if (backgroundWorkRunning) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
              detachedAwaitedEnded,
            };
          }
          if (alreadyHandledToolUpdate) {
            if (!(yield* Ref.get(continuationRequested))) {
              yield* Ref.set(wakeBuffer, []);
            }
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
              detachedAwaitedEnded,
            };
          }
          // Preserve wake frames for other tasks until their completion offers.
          if (isInTurnHandledAgentChatter) {
            return {
              buffered,
              offerContinuation: false,
              stopProcessing: true,
              detachedAwaitedEnded,
            };
          }
          return {
            buffered,
            offerContinuation: true,
            stopProcessing: true,
            detachedAwaitedEnded,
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
          if (next.exitStatus !== undefined && agentBackgroundWork !== null) {
            yield* refreshSettledBackgroundRoster(notification.sessionId);
          }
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
          // On ACP v2, idle state_update carries the turn's usage and settles the turn before
          // followPrompt's deferred returns. Clear consumed usage on agentWork so a later turn
          // cannot re-read it.
          if (context.workAccepted && work.usage != null) {
            context.promptUsage = addAcpUsage(context.promptUsage, work.usage);
            agentWork = { ...work, usage: null };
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
                if (yield* Ref.get(stoppedRunQuarantine)) return false;
                if ((yield* Ref.get(activeTurn)) !== null) return null;
                const sessionId = yield* Ref.get(activeSessionId);
                if (sessionId !== null) yield* offerContinuationRun(sessionId);
                return turnAttached;
              }),
            );
            if (Option.isNone(waiting)) return yield* Effect.never;
            if (waiting.value === false) return false;
            if (waiting.value === null) return true;
            if (!(yield* Deferred.await(waiting.value))) return false;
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
                    runRuntimeCallbackAtGeneration(
                      generation,
                      Effect.sync(() => {
                        const token = {};
                        agentRequests.add(token);
                        return token;
                      }),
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
                            // The agent goes on with its reply once the request is answered.
                            if (flavor.replyEndsWithUsageUpdate === true) {
                              context.replyOpen = true;
                              yield* cancelUnsettledReplyVerification(context);
                            }
                            context.steerBoundary?.onReplyResumed?.();
                            yield* rearmDeferredFinalize(context);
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
                [
                  {
                    display: text,
                    uncut: update.content.type === "text" ? update.content.text : text,
                  },
                ],
              );
            }
          } else if (
            update.sessionUpdate === "user_message" ||
            update.sessionUpdate === "agent_message" ||
            update.sessionUpdate === "agent_thought"
          ) {
            if (update.content === undefined) return;
            const blocks = (update.content ?? []).flatMap((content) => {
              const display = acpContentBlockDisplayText(content);
              return display === undefined
                ? []
                : [{ display, uncut: content.type === "text" ? content.text : display }];
            });
            yield* appendLoadedHistory(
              notification,
              update.sessionUpdate === "user_message"
                ? "user"
                : update.sessionUpdate === "agent_thought"
                  ? "thought"
                  : "assistant",
              blocks,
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

        const handleSessionUpdate = Effect.fnUntraced(function* (
          notification: EffectAcpSchema.SessionNotification,
        ) {
          const context = yield* Ref.get(activeTurn);
          const update = notification.update;
          if (
            followsAgentWorkState &&
            flavor.extractSubagentSessionEvent !== undefined &&
            notification.sessionId !== (yield* Ref.get(activeSessionId)) &&
            (yield* Ref.get(stoppedRunQuarantine))
          )
            return;
          yield* projectExtractedContextUsage(notification, true);
          if (yield* projectAgentTerminalUpdate(notification, context)) return;
          if (yield* projectDetachedBackgroundCommand(notification, context)) return;
          if (
            context !== null &&
            (yield* projectDetachedUnawaitedTool(notification, context)).projected
          ) {
            // Mid-finalize, bufferPostSettleWake cannot see this completion; offer its wake here.
            if (
              context.finalized &&
              context.finalizedStatus === "completed" &&
              postSettleContinuationEnabled &&
              (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
              acpPostSettleContinuationOfferEvidence(notification, flavor)
            ) {
              yield* offerContinuationRun(notification.sessionId);
            }
            return;
          }
          if (flavor.replyEndsWithUsageUpdate === true) {
            if (context === null) {
              // A reply can end before its continuation run starts; replay its end with its output.
              if (
                update.sessionUpdate === "usage_update" &&
                (yield* Ref.get(wakeBuffer)).length > 0
              ) {
                yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              }
            } else if (context.nativeThreadId === notification.sessionId) {
              if (update.sessionUpdate === "usage_update") {
                context.replyOpen = false;
                yield* reconcileOutlivingSubagents(context);
                yield* rearmDeferredFinalize(context);
                yield* scheduleUnsettledReplyVerification(context);
              } else if (acpRootSessionUpdateIngestsOutput(notification)) {
                const isRunningCommandProgress =
                  !context.replyOpen &&
                  flavor.postSettleCommandHold !== undefined &&
                  flavor.steersWithPrompt !== undefined &&
                  update.sessionUpdate === "tool_call_update" &&
                  (update.status === undefined || update.status === "in_progress") &&
                  (() => {
                    const existing = context.tools.get(update.toolCallId);
                    return existing !== undefined && isDetachableOpenPromptCommand(existing);
                  })();
                if (!isRunningCommandProgress) {
                  context.replyOpen = true;
                  yield* cancelUnsettledReplyVerification(context);
                }
              }
            }
          }
          if (
            update.sessionUpdate === "usage_update" ||
            update.sessionUpdate === "session_info_update"
          ) {
            if (
              context !== null &&
              !context.finalized &&
              context.nativeThreadId === notification.sessionId
            ) {
              yield* applySteerBoundaryUpdate(context, notification);
            }
            const stateEvent = parseSessionUpdateEvent(notification).events.find(
              (event) => event._tag === "UsageUpdated" || event._tag === "SessionInfoUpdated",
            );
            if (stateEvent === undefined) return;
            if (stateEvent._tag === "UsageUpdated") {
              yield* Ref.update(contextUsageBySessionId, (current) =>
                new Map(current).set(notification.sessionId, stateEvent.usage),
              );
              if (context?.nativeThreadId === notification.sessionId) {
                context.contextUsage = stateEvent.usage;
              }
            } else {
              const metadata = yield* Ref.modify(nativeMetadataBySessionId, (current) => {
                const merged = {
                  ...current.get(notification.sessionId),
                  ...stateEvent.metadata,
                };
                return [merged, new Map(current).set(notification.sessionId, merged)] as const;
              });
              if (context?.nativeThreadId === notification.sessionId) {
                context.nativeMetadata = metadata;
              }
            }
            yield* publishProviderThreadState(notification.sessionId, context);
            return;
          }
          if (yield* followNativeChild(notification, context)) return;
          if (
            followsAgentWorkState &&
            !(yield* Ref.get(stoppedRunQuarantine)) &&
            notification.sessionId === (yield* Ref.get(activeSessionId))
          ) {
            if (update.sessionUpdate === "state_update") {
              agentWork = update;
              agentBackgroundWork = update.background ?? null;
              // An open turn publishes the roster when it completes.
              yield* refreshSettledBackgroundRoster(notification.sessionId);
            }
            if (
              update.sessionUpdate === "user_message" ||
              update.sessionUpdate === "user_message_chunk"
            ) {
              agentWork = { sessionUpdate: "state_update", state: "running" };
              if (context !== null) {
                context.workAccepted = true;
                if (!context.finalized) return;
              }
            }
            if (
              context !== null &&
              update.sessionUpdate === "state_update" &&
              update.state === "idle"
            ) {
              yield* settleIdleWork(context);
            } else if (
              context === null &&
              !(yield* Ref.get(stoppedRunQuarantine)) &&
              (acpRootSessionUpdateIngestsOutput(notification) ||
                update.sessionUpdate === "user_message" ||
                update.sessionUpdate === "user_message_chunk" ||
                (update.sessionUpdate === "state_update" && update.state === "running"))
            ) {
              yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              yield* offerContinuationRun(notification.sessionId);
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
            // A child carried over from an earlier turn, such as a transcript the flavor loaded.
            const carriedChild =
              flavor.subagentsReportAfterPrompt !== true ||
              notification.sessionId === (yield* Ref.get(activeSessionId))
                ? undefined
                : (yield* Ref.get(carryoverSubagents))?.subagents.find(
                    (subagent) => subagent.childSessionId === notification.sessionId,
                  );
            if (carriedChild !== undefined) {
              if (
                update.sessionUpdate !== "tool_call" &&
                update.sessionUpdate !== "tool_call_update"
              ) {
                yield* projectSubagentNotification(carriedChild, notification);
                return;
              }
              for (const event of parseSessionUpdateEvent(notification).events) {
                if (event._tag !== "ToolCallUpdated") continue;
                yield* projectSubagentTool(
                  carriedChild,
                  notification.sessionId,
                  flavor.normalizeToolCall?.(event.toolCall) ?? event.toolCall,
                );
              }
              return;
            }
            const generationBefore = yield* Ref.get(continuationGeneration);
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
            if (bufferOutcome.detachedAwaitedEnded && !continuationOffered) {
              yield* continuationPermit.withPermit(
                Effect.gen(function* () {
                  if (
                    (yield* Ref.get(continuationGeneration)) === generationBefore &&
                    !(yield* Ref.get(continuationRequested)) &&
                    (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
                    !(yield* Ref.get(stoppedRunQuarantine))
                  ) {
                    const unassigned = yield* Ref.getAndSet(
                      unassignedEndedDetachedAwaitedIds,
                      new Set(),
                    );
                    yield* reconcileSettledDetachedAwaitedTasks(notification.sessionId, unassigned);
                  }
                }),
              );
            }
            const wakeOutcome = { ...bufferOutcome, continuationOffered };
            if (carryoverTerminalized && !wakeOutcome.buffered) {
              if (
                acpCarryoverTerminalShouldClearContinuation({
                  continuationOffered: wakeOutcome.continuationOffered,
                  wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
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
          if (context.finalized) return;
          const rootSessionId = yield* Ref.get(activeSessionId);
          if (notification.sessionId !== rootSessionId) {
            if (context.finalized) return;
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
          if (context.finalized) return;
          if (
            context.promptSettled &&
            !acpIsProviderContinuationMessage(context.input.message) &&
            flavor.isProviderWakeNotification?.(notification) === true
          ) {
            if (hasDeferredBackgroundWork(context)) {
              yield* Ref.update(wakeBuffer, (current) => [...current, notification]);
              return;
            }
            yield* finalizeTurn(context, context.promptSettledStatus ?? "completed");
            const wake = yield* bufferPostSettleWake(notification);
            if (wake.offerContinuation) {
              yield* offerContinuationRun(notification.sessionId);
            }
            return;
          }
          if (
            update.sessionUpdate !== "tool_call_update" &&
            update.sessionUpdate !== "plan" &&
            update.sessionUpdate !== "plan_update" &&
            update.sessionUpdate !== "plan_removed" &&
            acpRootSessionUpdateIngestsOutput(notification)
          ) {
            yield* emitProviderRetry(context, "completed");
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
                  if (display === undefined) return [];
                  if (update.sessionUpdate !== "user_message") return [display];
                  // Unwrap before the display cut: the cut can drop the envelope's closing tag.
                  const shown =
                    content.type === "text"
                      ? boundedContentText(stripT3PromptInstructions(content.text))
                      : stripT3PromptInstructions(display);
                  return shown.length === 0 ? [] : [shown];
                })
                .join("\n");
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
              const text =
                update.content.type === "content"
                  ? acpContentBlockDisplayText(update.content.content)
                  : update.content.type === "diff"
                    ? "changes" in update.content
                      ? update.content.patch?.text
                      : update.content.newText
                    : undefined;
              // A diff chunk names files the call changes; the tracked call keeps them for policy.
              const chunkPaths = acpChangedPathsOfToolCall({ content: [update.content] });
              const namesPaths = chunkPaths === "unknown" || chunkPaths.length > 0;
              if (text !== undefined || namesPaths) {
                const stored: AcpToolCallState = context.tools.get(update.toolCallId) ?? {
                  toolCallId: update.toolCallId,
                  status: "inProgress" as const,
                  data: { toolCallId: update.toolCallId },
                };
                const previous = namesPaths
                  ? {
                      ...stored,
                      changedPaths: mergeAcpChangedPaths(stored.changedPaths, chunkPaths),
                    }
                  : stored;
                // Text chunks extend the content list so a later content replacement still shows.
                yield* emitTool(
                  context,
                  text === undefined
                    ? previous
                    : update.content.type === "content" && previous.data.rawOutput === undefined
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
                        : appendToolOutputText(previous, text),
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
                yield* emitTool(context, appendToolOutputText(previous, text));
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
                  yield* emitSubagent(context, {
                    nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? notice.childSessionId,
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
              break;
            }
            default: {
              const parsed = parseSessionUpdateEvent(notification);
              for (const event of parsed.events) {
                if (event._tag === "ToolCallUpdated") {
                  yield* emitTool(context, event.toolCall, undefined, event.rawPayload);
                } else if (event._tag === "PlanUpdated") {
                  yield* emitPlan(context, event.payload, update.sessionUpdate !== "plan");
                } else if (event._tag === "NoticeReceived") {
                  yield* emitNotice(context, event);
                } else if (event._tag === "UnknownUpdate") {
                  yield* emitTool(context, {
                    toolCallId: `${context.nativeTurnId}:unsupported:${event.updateType}`,
                    kind: "other",
                    title: `Unsupported ACP update: ${event.updateType}`,
                    status: "completed",
                    data: { updateType: event.updateType },
                  });
                }
              }
            }
          }
          yield* rearmDeferredFinalize(context);
        });

        const activeContext = Effect.gen(function* () {
          const context = yield* Ref.get(activeTurn);
          if (context === null) {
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
          const tracked =
            params.sessionId === (yield* Ref.get(activeSessionId))
              ? context.tools.get(params.toolCall.toolCallId)
              : undefined;
          const presentation = flavor.approvalPresentation?.(params, parsed, tracked);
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
          const requestKind = presentation?.requestKind ?? providerRequestKind(parsed.kind);
          const prompt = presentation?.prompt ?? parsed.detail;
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
            ...(prompt === undefined ? {} : { prompt }),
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
          makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterUserInputRequest>,
          generation: number,
          transportRequestId: string,
        ) {
          const context = yield* activeContext;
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

        const requestUserInputWithAdmission = Effect.fn("AcpAdapter.requestUserInputWithAdmission")(
          function* (
            generation: number,
            makeRequest: (context: ActiveAcpTurn) => Effect.Effect<AcpAdapterUserInputRequest>,
            transportRequestId: string,
          ) {
            if (!(yield* awaitRequestTurn(generation))) {
              return { answers: null, acknowledgeNativeResponse: Effect.void };
            }
            return yield* runRuntimeCallbackAtGeneration(
              generation,
              beginUserInputRequest(makeRequest, generation, transportRequestId),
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
          subagent.task = withAcpSubagentProgress(
            { ...subagent.task, status, result, completedAt, updatedAt: now },
            subagent.task.progress,
          );
        });

        const projectCarryoverSubagentStatus = Effect.fnUntraced(function* (
          subagent: ActiveAcpSubagent,
          status: OrchestrationV2Subagent["status"],
          resultOverride?: string | null,
        ) {
          if (acpSubagentStatusIsTerminal(status)) {
            yield* stopSubagentTranscriptFollower(subagent);
            yield* drainSubagentTranscript(subagent, true);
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
              ...(subagent.task.progress === undefined ? {} : { progress: subagent.task.progress }),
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
          // A carried idle subagent can still end; it never goes back to running.
          const idleCanEnd =
            flavor.subagentsReportAfterPrompt === true &&
            match.task.status === "idle" &&
            status !== "running" &&
            status !== "pending";
          if (match.task.status !== "running" && match.task.status !== "pending" && !idleCanEnd) {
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
            update: AcpAdapterSubagentUpdate,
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
            );
          }
        });

        const terminalizeCarryoverSubagents = Effect.fnUntraced(function* (
          carryover: AcpCarryoverSubagents | null,
          status: "interrupted" | "failed" = "interrupted",
        ) {
          if (carryover === null) return;
          for (const subagent of carryover.subagents) {
            yield* terminalizeSubagentTools(subagent);
            if (acpSubagentStatusIsTerminal(subagent.task.status)) {
              if (!subagent.terminalStatusProjected) {
                yield* projectCarryoverSubagentStatus(
                  subagent,
                  subagent.task.status,
                  subagent.task.result,
                );
              }
              continue;
            }
            yield* projectCarryoverSubagentStatus(subagent, status);
          }
        });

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
        // The client offers a suggestion only while its run is the thread's latest completed run,
        // so one sent before the prompt response still lands on the right turn.
        const offerPromptSuggestion = Effect.fnUntraced(function* (
          sessionId: string,
          suggestions: ReadonlyArray<{
            readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
          }>,
        ) {
          const turn = yield* Ref.get(lastPromptedTurn);
          if (
            turn === null ||
            turn.nativeThreadId !== sessionId ||
            !advertisePromptSuggestions ||
            !canSuggestPrompt(turn.input) ||
            !(yield* promptSuggestionsEnabled)
          ) {
            return;
          }
          // Accepting inserts plain text, so only text-only suggestions can be offered.
          const textOnly = suggestions.find((suggestion) =>
            suggestion.prompt.every((block) => block.type === "text"),
          );
          // Each update replaces the list, so one with nothing offerable withdraws the last.
          const text =
            textOnly === undefined
              ? null
              : offerablePromptSuggestion(
                  turn.input,
                  textOnly.prompt
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join(""),
                );
          yield* emitProviderEvent({
            type: "prompt_suggestion.updated",
            driver,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            text: text ?? "",
          });
        });
        const projectAcpRuntimeSessionUpdateEffect =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(
            function* (rawNotification: EffectAcpSchema.SessionNotification) {
              if (flavor.ignoreSessionUpdate?.(rawNotification) === true) return;
              if (rawNotification.update.sessionUpdate === "prompt_suggestions_update") {
                if (!sessionUpdateIsReplay(rawNotification)) {
                  yield* offerPromptSuggestion(
                    rawNotification.sessionId,
                    rawNotification.update.suggestions,
                  );
                }
                return;
              }
              // Replayed history feeds snapshots only; it must not drive live turn or wake state.
              if (sessionUpdateIsReplay(rawNotification)) {
                const normalized =
                  flavor.normalizeSessionUpdate?.(rawNotification) ?? rawNotification;
                yield* projectExtractedContextUsage(normalized, false);
                yield* recordLoadedHistory(normalized, false);
                return;
              }
              yield* notePromptProgress(rawNotification);
              const nativePromptId = flavor.forkFromTurn?.nativeTurnId(rawNotification);
              if (nativePromptId !== undefined) {
                const context = yield* Ref.get(activeTurn);
                if (context !== null && context.nativeThreadId === rawNotification.sessionId) {
                  context.nativePromptId ??= nativePromptId;
                }
              }
              const injectedSteerId = flavor.steering?.injectedSteerId?.(rawNotification);
              if (injectedSteerId !== undefined) {
                yield* Deferred.succeed(steerInjection(injectedSteerId), undefined);
              }
              yield* markPromptStarted(rawNotification);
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
              yield* handleSessionUpdate(normalized);
            },
            Effect.mapError(
              (cause) =>
                new EffectAcpErrors.AcpTransportError({
                  detail: "Failed to project an ACP session update",
                  cause,
                }),
            ),
          );
        // Counted before the callback permit, so silent-prompt retirement sees output still queued.
        let promptActivitySeq = 0;
        const projectAcpRuntimeSessionUpdate = (
          handlerGeneration: number,
          rawNotification: EffectAcpSchema.SessionNotification,
        ) =>
          Effect.suspend(() => {
            if (ACP_PROMPT_ACTIVITY_UPDATES.has(rawNotification.update.sessionUpdate)) {
              const currentTurn = Ref.getUnsafe(activeTurn);
              const update = rawNotification.update;
              const isSilentBackgroundCommandProgress =
                currentTurn !== null &&
                !currentTurn.replyOpen &&
                flavor.postSettleCommandHold !== undefined &&
                flavor.steersWithPrompt !== undefined &&
                update.sessionUpdate === "tool_call_update" &&
                (update.status === undefined || update.status === "in_progress") &&
                (() => {
                  const existing = currentTurn.tools.get(update.toolCallId);
                  return existing !== undefined && isDetachableOpenPromptCommand(existing);
                })();
              if (!isSilentBackgroundCommandProgress) {
                promptActivitySeq += 1;
              }
            }
            return runRuntimeCallbackAtGeneration(
              handlerGeneration,
              projectAcpRuntimeSessionUpdateEffect(rawNotification),
            );
          }).pipe(Effect.asVoid);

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
            request: AcpAdapterUserInputRequest,
            requestContext: EffectAcpProtocol.AcpRequestContext,
          ) =>
            requestUserInputWithAdmission(
              handlerGeneration,
              () => Effect.succeed(request),
              requestContext.requestId,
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
                policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
                request: EffectAcpSchema.RequestPermissionRequest,
              ) => (flavor.permissionDisposition ?? acpPermissionDisposition)(policy, request);
              // Kiro leaves the kind off the permission request for a `tool_call` it already
              // sent, so policy takes it and the call's changed paths from that tool. Tool ids
              // are only unique within a session and these are the root session's tools, so
              // callers pass no tool for another session's request.
              const policyRequest = (knownTool: AcpToolCallState | undefined) =>
                withTrackedChangedPaths(
                  params.toolCall.kind == null &&
                    knownTool?.kind !== undefined &&
                    (params.subject?.type !== "command" || knownTool.kind === "execute")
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
                  const disposition = dispositionFor(
                    context?.input.runtimePolicy ?? latestRuntimePolicy,
                    policyRequest(
                      params.sessionId === (yield* Ref.get(activeSessionId))
                        ? context?.tools.get(params.toolCall.toolCallId)
                        : undefined,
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
              cwd: latestRuntimePolicy.cwd ?? process.cwd(),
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
              emitSubagent: ({ sessionId, update }) =>
                runRuntimeCallbackAtGeneration(
                  handlerGeneration,
                  Effect.gen(function* () {
                    if (yield* Ref.get(stoppedRunQuarantine)) return;
                    if ((yield* Ref.get(activeSessionId)) !== sessionId) return;
                    const context = yield* Ref.get(activeTurn);
                    if (context !== null && !context.finalized) {
                      yield* emitSubagent(context, update);
                      yield* rearmDeferredFinalize(context);
                      return;
                    }
                    const key = update.childSessionId ?? update.nativeTaskId;
                    if (
                      update.status === "completed" ||
                      update.status === "failed" ||
                      update.status === "cancelled"
                    ) {
                      yield* finishSubagentFromNotice({
                        childSessionId: key,
                        status: update.status,
                        result: update.result,
                      });
                      return;
                    }
                    const carryover = yield* Ref.get(carryoverSubagents);
                    const carried = carryover?.subagents.find(
                      (subagent) =>
                        subagent.childSessionId === key ||
                        (subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id)) ===
                          update.nativeTaskId,
                    );
                    if (carryover === null || carried === undefined) return;
                    carried.task = withAcpSubagentProgress(
                      carried.task,
                      update.progress ?? carried.task.progress,
                    );
                    yield* updateCarryoverSubagentStatus(key, update.status, update.result, {
                      project:
                        carryover.sessionId === (yield* Ref.get(activeSessionId)) &&
                        carryover.projectsLateUpdates,
                    });
                  }),
                ).pipe(Effect.asVoid),
              reportSteerInjected: (steerId) =>
                Deferred.succeed(steerInjection(steerId), undefined).pipe(Effect.asVoid),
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
                    if (incoming.status === "running" && incoming.report?.label !== undefined) {
                      reportedBackgroundTaskLabels.set(incoming.taskId, incoming.report.label);
                    }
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
          }
          runtimeScope = yield* Scope.make();
          runtimeStartedAt = yield* Clock.currentTimeMillis;
          runtimeThreadId = threadId;
          const mcpContext = yield* readSessionMcpContext(threadId);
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
          const replacementStartedAt = yield* Clock.currentTimeMillis;
          const replacementAgentRequests = new Set<string>();
          type CandidateLifecycle =
            | { readonly _tag: "Starting" }
            | { readonly _tag: "Terminated"; readonly error: EffectAcpErrors.AcpError }
            | { readonly _tag: "Committed" };
          const candidateLifecycle = yield* Ref.make<CandidateLifecycle>({ _tag: "Starting" });
          const handleCandidateTermination: AcpAdapterRuntimeInput["onTermination"] = (error) =>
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
            const mcpContext = yield* readSessionMcpContext(threadId);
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
                  runtimeStartedAt = replacementStartedAt;
                  runtimeThreadId = threadId;
                  runtimeMcpBridge = replacementMcpBridge;
                  openAgentRequests = replacementAgentRequests;
                  yield* Ref.set(runtimeCallbackGeneration, replacementGeneration);
                  prepareTerminalEnvironment(
                    yield* readSessionTerminalEnvironment(threadId),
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
              Effect.onError(() =>
                Ref.get(candidateLifecycle).pipe(
                  Effect.flatMap((lifecycle) =>
                    lifecycle._tag === "Committed"
                      ? Effect.void
                      : Scope.close(replacementScope, Exit.void).pipe(Effect.ignore),
                  ),
                ),
              ),
            );
          return replacementExit.value.started;
        });

        const commitReplacementSession = Effect.fn("AcpAdapter.commitReplacementSession")(
          function* (
            threadId: ThreadId | null,
            candidate: AcpSessionRuntime.AcpSessionRuntimeStartResult,
          ) {
            rememberTerminalEnvironment(
              candidate.sessionId,
              yield* readSessionTerminalEnvironment(threadId),
            );
            yield* Ref.set(runtimeRestartRequired, false);
            yield* reportStartupPhase(undefined);
            yield* Ref.set(activeSessionId, candidate.sessionId);
            yield* Ref.set(resumedSessionAwaitingFirstPrompt, null);
            yield* setActiveSessionSetup(candidate);
            yield* Ref.set(activeSelection, null);
            yield* Ref.set(activeInteractionMode, null);
            yield* Ref.set(promptInstructionStates, new Map());
            yield* Ref.set(promptRuntimeInstructions, new Map());
            yield* Ref.set(deliveredAppContext, new Map());
            yield* Ref.set(compactionMarkers, new Map());
            yield* Ref.set(completedCompactionIds, new Set());
            yield* Ref.set(snapshot, emptySnapshotState());
            yield* endReleasedTools("failed");
            yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                yield* Ref.set(stoppedRunQuarantine, false);
                yield* Ref.set(wakeBuffer, []);
                yield* Ref.set(wakeReports, noWakeReports);
                yield* Ref.set(continuationRequested, false);
                yield* Ref.set(runningBackgroundTaskIds, new Set());
                awaitedBackgroundTaskIds.clear();
                yield* Ref.set(detachedBackgroundCommands, new Map());
                yield* Ref.set(detachedUnawaitedTools, new Map());
                yield* Ref.set(endedBackgroundTaskIds, new Set());
                yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
                yield* Ref.set(handledBackgroundTaskIdsInActiveTurn, new Set());
                const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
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

        // A new process is only needed when this one is gone or belongs to another thread:
        // replacing it ends the agent's terminals, and with them any dev server it started.
        const startFreshSession = Effect.fnUntraced(function* (threadId: ThreadId | null) {
          if (threadId !== runtimeThreadId || (yield* Ref.get(runtimeRestartRequired))) {
            return yield* startReplacementAcpRuntime(threadId, (candidate) =>
              commitReplacementSession(threadId, candidate),
            );
          }
          const started = yield* runtime.newSession(
            acpMcpActivation(yield* readSessionMcpContext(threadId)),
          );
          yield* cancelPendingRuntimeRequests();
          yield* commitReplacementSession(threadId, started);
          return started;
        });

        // Read before the session exists: its own config updates replace what the client showed.
        const unsetOptionDefaults = yield* flavor.unsetOptionDefaults ?? Effect.succeed([]);
        const initialStart = yield* Effect.result(
          startAcpRuntime(input.threadId, input.initialNativeThreadId),
        );
        let started;
        if (Result.isSuccess(initialStart)) {
          started = initialStart.success;
        } else {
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
          prepareClaimableTerminalEnvironment(
            yield* readSessionTerminalEnvironment(input.threadId),
          );
          started = yield* startAcpRuntime(input.threadId);
        }
        yield* Ref.set(activeSessionId, started.sessionId);
        yield* Ref.set(
          resumedSessionAwaitingFirstPrompt,
          Result.isSuccess(initialStart) &&
            input.initialNativeThreadId !== undefined &&
            started.sessionId === input.initialNativeThreadId &&
            started.initializeResult.agentCapabilities?.sessionCapabilities?.resume != null &&
            (flavor.preferResumeSession === true ||
              started.initializeResult.agentCapabilities?.loadSession !== true)
            ? started.sessionId
            : null,
        );
        yield* Ref.set(loadingSessionId, null);
        yield* setActiveSessionSetup(started);
        rememberTerminalEnvironment(
          started.sessionId,
          yield* readSessionTerminalEnvironment(input.threadId),
        );
        yield* runtime.drainEvents;
        const steersWithPrompt = flavor.steersWithPrompt?.(started.initializeResult) === true;
        const capabilities = negotiatedCapabilities(
          yield* readCapabilities,
          started,
          flavor.modelOptionArrivesLate === true,
          flavor.forkFromTurn?.supported(started.initializeResult) === true,
          steersWithPrompt,
          flavor.steering?.supported?.(started.initializeResult) !== false,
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
          const mcpContext = yield* readSessionMcpContext(threadId);
          const activationOptions = acpMcpActivation(mcpContext);
          prepareTerminalEnvironment(mcpContext.processEnvironment, sessionId);
          yield* Ref.set(loadingSessionId, sessionId);
          const activated = yield* Effect.gen(function* () {
            if (!canLoadSession && !canResumeSession) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver,
                detail: `ACP driver cannot load or resume session ${sessionId}`,
              });
            }
            yield* reportStartupPhase("resume");
            const usedResume =
              canResumeSession && (flavor.preferResumeSession === true || !canLoadSession);
            const activatedSession = usedResume
              ? yield* runtime.resumeSession(sessionId, activationOptions)
              : yield* runtime.loadSession(sessionId, activationOptions);
            yield* Ref.set(
              resumedSessionAwaitingFirstPrompt,
              usedResume ? activatedSession.sessionId : null,
            );
            return activatedSession;
          }).pipe(
            Effect.onError(() => Ref.set(loadingSessionId, null)),
            Effect.ensuring(Effect.suspend(() => reportStartupPhase(undefined))),
          );
          rememberTerminalEnvironment(
            activated.sessionId,
            yield* readSessionTerminalEnvironment(threadId),
          );
          return activated;
        });

        const validateModelSelection = Effect.fn("AcpAdapter.validateModelSelection")(function* (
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
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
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
        reportStartupPhase = Effect.fn("AcpAdapter.reportStartupPhase")(function* (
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
                // Records per-turn PromptResponse.usage when the agent reports it;
                // agents that omit usage stay unavailable here.
                turnTokenUsage: acpPerTurnPromptUsage(
                  context.promptUsage,
                  context.subagents.size > 0,
                  status,
                  flavor.geminiPromptUsage,
                  !followsAgentWorkState && context.promptUsageCount < context.promptSequence,
                  promptUsageInputExcludesCache,
                ),
              }),
        });

        const terminalizeOpenSubagents = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "interrupted" | "failed",
        ) {
          for (const subagent of context.subagents.values()) {
            yield* terminalizeSubagentTools(subagent);
            if (subagent.task.status !== "running" && subagent.task.status !== "pending") {
              continue;
            }
            yield* emitSubagent(context, {
              nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
              prompt: subagent.task.prompt,
              title: subagent.task.title,
              model: subagent.task.model,
              status,
              childSessionId: subagent.childSessionId,
              result: subagent.task.result,
              suppressNormalTool: true,
            });
          }
        });

        const terminalizeOpenRunOwnedItems = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          options: { readonly terminalizeSubagents: boolean },
        ) {
          for (const tool of context.tools.values()) {
            const status = toolStatus(tool.status);
            if (status === "pending" || status === "running" || status === "waiting") {
              yield* emitTool(context, tool, "interrupted");
            }
          }
          if (!options.terminalizeSubagents) return;
          yield* terminalizeOpenSubagents(context, "interrupted");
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
              agentBackgroundWork = null;
              holdExpiredCommandIds.clear();
              yield* Ref.set(wakeBuffer, []);
              yield* Ref.set(wakeReports, noWakeReports);
              yield* Ref.set(continuationRequested, false);
              yield* Ref.set(runningBackgroundTaskIds, new Set());
              awaitedBackgroundTaskIds.clear();
              yield* Ref.set(detachedBackgroundCommands, new Map());
              yield* Ref.set(detachedUnawaitedTools, new Map());
              yield* Ref.set(detachedAwaitedToolIds, new Map());
              yield* Ref.set(unassignedEndedDetachedAwaitedIds, new Set());
              yield* Ref.set(activeContinuationEndedAwaitedIds, new Set());
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
              const previousCarryover = yield* Ref.getAndSet(carryoverSubagents, null);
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
        // Likewise a model the agent kept after declining the pick, so it is not proposed again.
        const reportAgentSelectionChanges = Effect.fnUntraced(function* (threadId: ThreadId) {
          const selection = yield* Ref.get(activeSelection);
          if (selection === null) return;
          // Only a model the agent offers was proposed; unadvertised "default"/"auto" stay agent-controlled.
          const modelOption =
            flavor.applyModelSelection === undefined && flavor.resolveModelId === undefined
              ? findModelConfigOption(yield* runtime.getConfigOptions)
              : undefined;
          const modelChange =
            modelOption !== undefined &&
            modelOption.currentValue.length > 0 &&
            modelOption.currentValue !== selection.model &&
            flattenSelectChoices(modelOption.options).some(
              (choice) => choice.value === selection.model,
            )
              ? { from: selection.model, to: modelOption.currentValue }
              : undefined;
          const configured = yield* Ref.get(configuredModes);
          const live = yield* readModes;
          const changes: Array<{ id: string; from: string; to: string }> = [];
          const options = selection.options?.map((option) => {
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
          if (changes.length === 0 && modelChange === undefined) return;
          yield* Ref.set(activeSelection, {
            ...selection,
            ...(modelChange === undefined ? {} : { model: modelChange.to }),
            ...(options === undefined ? {} : { options }),
          });
          yield* Ref.set(configuredModes, live);
          yield* emitProviderEvent({
            type: "thread_model_selection.updated",
            driver,
            threadId,
            instanceId: selection.instanceId,
            ...(modelChange === undefined ? {} : { modelChange }),
            changes,
          });
        });

        const finalizeTurn = Effect.fnUntraced(function* (
          context: ActiveAcpTurn,
          status: "completed" | "interrupted" | "failed" | "cancelled",
          failure?: OrchestrationV2ProviderFailure,
          options?: {
            readonly childTurnsContinue?: boolean;
            readonly threadDisposition?: "reusable" | "broken";
          },
        ): Effect.fn.Return<void> {
          if (context.finalized) return;
          const settledStatus = context.interrupted ? "interrupted" : status;
          const threadDisposition = options?.threadDisposition ?? "reusable";
          context.finalizedStatus = settledStatus;
          context.finalized = true;
          // A stopped or failed turn's waits must not list on the next.
          if (settledStatus !== "completed") awaitedBackgroundTaskIds.clear();
          yield* cancelUnsettledReplyVerification(context);
          const watchdog = context.inactivityWatchdog;
          context.inactivityWatchdog = undefined;
          if (watchdog !== undefined) {
            yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
          }
          const directStopQuarantine = yield* Ref.get(stoppedRunQuarantine);
          if (flavor.subagentsIdleOnTurnCompletion === true) {
            for (const subagent of context.subagents.values()) {
              if (!acpSubagentStatusBlocksTurnSettlement(subagent.task.status)) continue;
              yield* emitSubagent(context, {
                nativeTaskId: subagent.task.nativeTaskRef?.nativeId ?? subagent.task.id,
                prompt: subagent.task.prompt,
                title: subagent.task.title,
                model: subagent.task.model,
                status: settledStatus === "completed" ? "idle" : settledStatus,
                childSessionId: subagent.childSessionId,
                result: null,
              });
            }
          }
          if (settledStatus === "completed") {
            // A quick worker's transcript can lag its roster. Retry once before the turn
            // subscriber leaves, without extending the turn or polling an idle transcript.
            for (const subagent of idleOutlivingSubagents.get(context.nativeThreadId)?.values() ??
              []) {
              if (subagent.wakeTranscript !== "retry") continue;
              yield* drainSubagentTranscript(subagent, true);
              subagent.wakeTranscript = undefined;
            }
            yield* terminalizeOpenForegroundTools(context);
          } else if (settledStatus === "interrupted" || settledStatus === "cancelled") {
            // Nothing owns a cancelled turn's open tools afterwards, not even the agent's exit.
            yield* terminalizeOpenRunOwnedItems(context, {
              terminalizeSubagents: directStopQuarantine,
            });
          }
          if (directStopQuarantine) {
            yield* Effect.forEach(context.subagents.values(), stopSubagentTranscriptFollower, {
              discard: true,
            });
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
            yield* emitProviderRetry(context, settledStatus);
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
            yield* Ref.update(contextUsageBySessionId, (current) => {
              const updated = new Map(current);
              updated.delete(context.nativeThreadId);
              return updated;
            });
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
          yield* reportAgentSelectionChanges(context.input.threadId);
          const executedModel =
            flavor.executedModel === undefined
              ? undefined
              : yield* flavor.executedModel(context.nativeThreadId);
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
                        turnTokenUsage: { ...settledTurn.turnTokenUsage, models: [executedModel] },
                      }),
                };
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver,
            threadId: context.input.threadId,
            providerTurn: turn,
          });
          // A native /goal ends with the prompt that set it.
          const previousProviderThread = (yield* Ref.get(providerThreadByNativeSessionId)).get(
            context.nativeThreadId,
          );
          const goalEnded =
            context.input.providerThread.goal != null || previousProviderThread?.goal != null;
          const pendingBackgroundTasks =
            settledStatus === "completed" && !directStopQuarantine
              ? [
                  ...(yield* pendingDetachedAwaitedTasks(context.nativeThreadId, context)),
                  ...(context.nativeThreadId === (yield* Ref.get(activeSessionId))
                    ? pendingAgentBackgroundTerminals(context.nativeThreadId)
                    : []),
                ]
              : [];
          const hadPendingBackgroundTasks =
            (context.input.providerThread.pendingBackgroundTasks?.length ?? 0) > 0 ||
            (previousProviderThread?.pendingBackgroundTasks?.length ?? 0) > 0;
          const updatedProviderThread: OrchestrationV2ProviderThread = {
            ...context.input.providerThread,
            providerSessionId: input.providerSessionId,
            status: threadDisposition === "broken" ? "error" : "active",
            lastRunOrdinal: context.input.runOrdinal,
            firstRunOrdinal:
              context.input.providerThread.firstRunOrdinal ?? context.input.runOrdinal,
            contextUsage: context.contextUsage,
            nativeMetadata: context.nativeMetadata,
            ...(pendingBackgroundTasks.length > 0 || hadPendingBackgroundTasks
              ? { pendingBackgroundTasks }
              : {}),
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
            (subagent) =>
              acpSubagentHasPendingBackgroundWork(subagent) ||
              (flavor.subagentsReportAfterPrompt === true && subagent.task.status === "idle"),
          );
          if (subagentsRequiringCarryover.length > 0 && !directStopQuarantine) {
            const sessionId = yield* Ref.get(activeSessionId);
            if (sessionId !== null) {
              yield* Ref.set(carryoverSubagents, {
                sessionId,
                projectsLateUpdates: settledStatus === "completed" || childTurnsContinue,
                subagents: subagentsRequiringCarryover,
              });
            }
          }
          yield* Ref.set(activeTurn, null);
          yield* reportRuntimeGone;
          if (settledStatus === "completed" && !directStopQuarantine) {
            yield* detachBackgroundCommands(context);
          }
          steerInjections.clear();
          if (
            postSettleContinuationEnabled &&
            settledStatus === "completed" &&
            !directStopQuarantine &&
            (yield* Ref.get(runningBackgroundTaskIds)).size === 0 &&
            (yield* Ref.get(wakeBuffer)).some((notification) =>
              acpPostSettleContinuationOfferEvidence(notification, flavor),
            )
          ) {
            const sessionId = yield* Ref.get(activeSessionId);
            if (sessionId !== null) {
              yield* offerContinuationRun(sessionId);
            }
          }
          if (settledStatus !== "completed") {
            yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
          }
          yield* Deferred.succeed(context.completed, undefined).pipe(Effect.ignore);
        });

        scheduleDeferredFinalize = Effect.fn("scheduleDeferredFinalize")(function* (context) {
          if (!defersFinalizeForBackgroundWork) return;
          if (!context.promptSettled || context.finalized || context.interrupted) return;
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
              context.backgroundFinalizeGeneration === generation &&
              !hasDeferredBackgroundWork(context);
            if (!stillCurrent()) return;
            const pendingReply =
              !replyOpen && flavor.hasPendingReply !== undefined
                ? yield* flavor.hasPendingReply(context.nativeThreadId)
                : false;
            if (!stillCurrent()) return;
            if (pendingReply) {
              context.replyOpen = true;
              context.steerBoundary?.onReplyResumed?.();
              yield* scheduleDeferredFinalize(context);
              return;
            }
            const status = context.promptSettledStatus ?? "completed";
            yield* finalizeTurn(context, status);
          }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          yield* options.testHooks?.onDeferredFinalizeScheduled?.(debounce) ?? Effect.void;
        });

        const canDetachOpenPromptCommands =
          flavor.postSettleCommandHold !== undefined && steersWithPrompt;
        const ignoreDetachableCommand = canDetachOpenPromptCommands
          ? isDetachableOpenPromptCommand
          : undefined;

        // agy keeps a detached command's stdin open, so one that reads stdin never exits. Stop
        // awaiting it once it has been silent for the post-settle hold; the command keeps running.
        const releaseSilentDetachedAwaitedCommands = Effect.fnUntraced(function* (
          toolCallIds: ReadonlyArray<string>,
        ) {
          const hold = flavor.postSettleCommandHold;
          if (hold === undefined) return;
          const timeoutMillis = Duration.toMillis(hold.timeout);
          while (true) {
            const awaited = yield* Ref.get(detachedAwaitedToolIds);
            const watched = toolCallIds.flatMap((toolCallId) => {
              const progressAt = awaited.get(toolCallId);
              return progressAt === undefined ? [] : [{ toolCallId, progressAt }];
            });
            if (watched.length === 0) return;
            const now = yield* Clock.currentTimeMillis;
            const remaining =
              Math.min(...watched.map(({ progressAt }) => progressAt)) + timeoutMillis - now;
            if (remaining > 0) {
              yield* Effect.sleep(Duration.millis(remaining));
              continue;
            }
            const released = new Set(
              watched
                .filter(({ progressAt }) => progressAt + timeoutMillis <= now)
                .map(({ toolCallId }) => toolCallId),
            );
            yield* Ref.update(detachedAwaitedToolIds, (current) => {
              const next = new Map(current);
              for (const toolCallId of released) next.delete(toolCallId);
              return next;
            });
            yield* Effect.logWarning("orchestration-v2.acp-detached-awaited-command-released", {
              driver,
              toolCallIds: [...released],
            });
            const active = yield* Ref.get(activeTurn);
            const owners = yield* Ref.get(detachedUnawaitedTools);
            const nativeThreadIds = new Set(
              [...released].flatMap((toolCallId) => {
                const owner = owners.get(toolCallId);
                return owner === undefined ? [] : [owner.nativeThreadId];
              }),
            );
            for (const nativeThreadId of nativeThreadIds) {
              // A running turn on this thread lists what is still awaited when it finalizes.
              if (
                active !== null &&
                !active.finalized &&
                active.nativeThreadId === nativeThreadId
              ) {
                continue;
              }
              const previous = (yield* Ref.get(providerThreadByNativeSessionId)).get(
                nativeThreadId,
              );
              const listed = previous?.pendingBackgroundTasks ?? [];
              const pendingBackgroundTasks = listed.filter((task) => !released.has(task.taskId));
              if (previous === undefined || pendingBackgroundTasks.length === listed.length) {
                continue;
              }
              const refreshed: OrchestrationV2ProviderThread = {
                ...previous,
                // The settled turn's snapshot is still cached as active; no turn runs now.
                ...(previous.status === "active" ? { status: "idle" as const } : {}),
                pendingBackgroundTasks,
                updatedAt: yield* DateTime.now,
              };
              yield* Ref.update(providerThreadByNativeSessionId, (current) =>
                new Map(current).set(nativeThreadId, refreshed),
              );
              yield* emitProviderEvent({
                type: "provider_thread.updated",
                driver,
                providerThread: refreshed,
              });
            }
          }
        });

        // agy can answer a steer in one reply, with no step boundary that releases it.
        const pendingPromptSteersSent = (context: ActiveAcpTurn) =>
          context.pendingPromptSteers.every(
            (steer) =>
              steer.attemptDispatched !== null && Deferred.isDoneUnsafe(steer.attemptDispatched),
          );

        const retireFinishedSilentPrompt = Effect.fn("AcpAdapter.retireFinishedSilentPrompt")(
          function* (
            context: ActiveAcpTurn,
            runtimeGeneration: number,
            verifyGeneration: number,
            dispatched: Deferred.Deferred<void, never>,
            activitySeq: number,
            backgroundActivity: AcpPromptBackgroundActivity | undefined,
          ) {
            const retired = yield* runRuntimeCallbackAtGeneration(
              runtimeGeneration,
              Effect.gen(function* () {
                const stillCurrent = () =>
                  !context.finalized &&
                  !context.interrupted &&
                  !context.promptSettled &&
                  !context.replyOpen &&
                  context.unsettledReplyVerifyGeneration === verifyGeneration &&
                  promptActivitySeq === activitySeq &&
                  context.promptDispatched === dispatched &&
                  pendingPromptSteersSent(context);
                if (!stillCurrent()) return "skipped" as const;
                if ((yield* Ref.get(activeTurn)) !== context) return "skipped" as const;
                if (!(yield* Deferred.isDone(context.promptDispatched))) return "skipped" as const;
                if (yield* Deferred.isDone(context.promptWireSettled)) return "skipped" as const;
                const checkPromptOutcome = context.inactivityOutcomeCheck;
                if (checkPromptOutcome === undefined) return "skipped" as const;
                yield* reconcileOutlivingSubagents(context);
                if (!stillCurrent()) return "skipped" as const;
                if (hasDeferredBackgroundWork(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                const recorded = yield* checkPromptOutcome(
                  { stopReason: "end_turn" },
                  { retired: true },
                ).pipe(
                  Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                  Effect.catchCause((cause) =>
                    Effect.logError("failed to check an unsettled ACP prompt's outcome", {
                      driver,
                      cause,
                    }).pipe(Effect.as(undefined)),
                  ),
                );
                if (!stillCurrent() || recorded !== "completed") return "skipped" as const;
                // Bounded: Stop waits on this permit. A slow probe keeps the turn open.
                const pendingReply =
                  flavor.hasPendingReply === undefined
                    ? false
                    : yield* flavor.hasPendingReply(context.nativeThreadId).pipe(
                        Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                        Effect.orElseSucceed(() => true),
                      );
                if (pendingReply) return "skipped" as const;
                // A native response or agent request can land during the reads above.
                if (!stillCurrent() || (yield* Deferred.isDone(context.promptWireSettled))) {
                  return "skipped" as const;
                }
                if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) {
                  return "skipped" as const;
                }
                const detachableCommands = canDetachOpenPromptCommands
                  ? [...context.tools.values()].filter(isDetachableOpenPromptCommand)
                  : [];
                const hasPriorDetachedCommands =
                  canDetachOpenPromptCommands &&
                  (yield* hasRunningDetachedOutlivingCommands(context.nativeThreadId));
                if (detachableCommands.length > 0 || hasPriorDetachedCommands) {
                  context.unsettledReplyVerifyFiber = undefined;
                  if (detachableCommands.length > 0) {
                    const newlyAwaited: Array<string> = [];
                    for (const tool of detachableCommands) {
                      if (!context.unawaitedToolCallIds.has(tool.toolCallId)) {
                        newlyAwaited.push(tool.toolCallId);
                        context.unawaitedToolCallIds.add(tool.toolCallId);
                      }
                    }
                    if (newlyAwaited.length > 0) {
                      const awaitedAt = yield* Clock.currentTimeMillis;
                      yield* Ref.update(detachedAwaitedToolIds, (current) => {
                        const next = new Map(current);
                        for (const toolCallId of newlyAwaited) next.set(toolCallId, awaitedAt);
                        return next;
                      });
                      yield* releaseSilentDetachedAwaitedCommands(newlyAwaited).pipe(
                        Effect.forkIn(sessionScope),
                      );
                    }
                  }
                  // Keep agy and its running commands alive; releasing foregroundIdle lets
                  // queued turns send a new prompt without cancelling background work.
                  yield* Deferred.succeed(context.foregroundIdle, undefined);
                  yield* finalizeTurn(context, "completed");
                  return "detached" as const;
                }
                // Recycling would kill native swarm work; the inactivity watchdog keeps tracking it.
                if (backgroundActivity !== undefined) return "skipped" as const;
                context.unsettledReplyVerifyFiber = undefined;
                openAgentRequests.clear();
                yield* quarantineNativeTransportAtGeneration(runtimeGeneration);
                yield* advanceRuntimeCallbackGeneration;
                yield* requireRuntimeRestart;
                yield* cancelPendingRuntimeRequests();
                yield* finalizeTurn(context, "completed");
                return "recycled" as const;
              }),
            );
            if (Option.contains(retired, "detached")) {
              yield* Effect.logInfo("orchestration-v2.acp-prompt-detached-background-commands", {
                driver,
                providerSessionId: input.providerSessionId,
                providerTurnId: context.providerTurnId,
              });
              return;
            }
            if (!Option.contains(retired, "recycled")) return;
            yield* Effect.logWarning("orchestration-v2.acp-prompt-settled-after-usage", {
              driver,
              providerSessionId: input.providerSessionId,
              providerTurnId: context.providerTurnId,
            });
            if (runtimeScope !== undefined) {
              yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
            }
          },
        );

        scheduleUnsettledReplyVerification = Effect.fn(
          "AcpAdapter.scheduleUnsettledReplyVerification",
        )(function* (context: ActiveAcpTurn) {
          if (unsettledReplyVerifyGraceMillis === undefined) return;
          yield* cancelUnsettledReplyVerification(context);
          if (
            followsAgentWorkState ||
            context.promptSettled ||
            context.finalized ||
            context.interrupted ||
            context.replyOpen ||
            !pendingPromptSteersSent(context) ||
            context.inactivityOutcomeCheck === undefined
          ) {
            return;
          }
          if (yield* Deferred.isDone(context.promptWireSettled)) return;
          if (hasDeferredBackgroundWork(context, ignoreDetachableCommand)) return;
          if (yield* promptInactivityPaused(context, ignoreDetachableCommand)) return;
          const verifyGeneration = context.unsettledReplyVerifyGeneration;
          const runtimeGeneration = yield* Ref.get(runtimeCallbackGeneration);
          const dispatched = context.promptDispatched;
          const activitySeq = promptActivitySeq;
          context.unsettledReplyVerifyFiber = yield* Effect.gen(function* () {
            yield* Effect.sleep(Duration.millis(unsettledReplyVerifyGraceMillis));
            // Read before the permit so Stop and the next turn never wait on it. This check
            // leaves `lastBackgroundProgressTokens` to the inactivity watchdog.
            const backgroundActivity = yield* readPromptBackgroundActivity(context.nativeThreadId);
            yield* runtimeTransitionPermit.withPermit(
              retireFinishedSilentPrompt(
                context,
                runtimeGeneration,
                verifyGeneration,
                dispatched,
                activitySeq,
                backgroundActivity,
              ),
            );
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (context.unsettledReplyVerifyGeneration === verifyGeneration) {
                  context.unsettledReplyVerifyFiber = undefined;
                }
              }),
            ),
            Effect.forkIn(sessionScope),
          );
        });

        const schedulePostSettleHoldExpiry = Effect.fn("AcpAdapter.schedulePostSettleHoldExpiry")(
          function* (context: ActiveAcpTurn) {
            const hold = flavor.postSettleCommandHold;
            if (hold === undefined) return;
            if (!context.promptSettled || context.finalized) return;
            const timeoutMillis = Duration.toMillis(hold.timeout);
            const isRunningCommand = (tool: AcpToolCallState) =>
              toolStatus(tool.status) === "running" && hold.isCommand(tool);
            let quietSince = yield* Clock.currentTimeMillis;
            // Armed even without a command yet: a pending reply can still start one.
            yield* Effect.gen(function* () {
              while (!context.finalized) {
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
                  // No longer waited on, but still running: detach it so its runtime survives.
                  for (const tool of context.tools.values()) {
                    if (!isRunningCommand(tool)) continue;
                    context.unawaitedToolCallIds.add(tool.toolCallId);
                    holdExpiredCommandIds.add(tool.toolCallId);
                  }
                  yield* finalizeTurn(context, context.promptSettledStatus ?? "completed");
                  return;
                }
                // Something else still holds the turn; count silence again once it clears.
                quietSince = now;
              }
            }).pipe(Effect.forkIn(sessionScope), Effect.asVoid);
          },
        );

        const readPromptBackgroundActivity = Effect.fn("AcpAdapter.readPromptBackgroundActivity")(
          function* (sessionId: string) {
            if (flavor.readPromptBackgroundActivity === undefined) return undefined;
            // A failed or hung read reports no background work, so a silent prompt still retires.
            return yield* flavor.readPromptBackgroundActivity(sessionId, runtimeStartedAt).pipe(
              Effect.timeout(PROMPT_BACKGROUND_ACTIVITY_READ_TIMEOUT),
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to read ACP prompt background activity", {
                  driver,
                  reason: Cause.isTimeoutError(Cause.squash(cause)) ? "timeout" : "defect",
                }).pipe(Effect.as(undefined)),
              ),
            );
          },
        );

        const promptInactivityPaused = Effect.fn("AcpAdapter.promptInactivityPaused")(function* (
          context: ActiveAcpTurn,
          ignoreTool?: (tool: AcpToolCallState) => boolean,
        ) {
          if (openAgentRequests.size > 0) return true;
          if ((yield* Ref.get(pendingRuntimeRequests)).size > 0) return true;
          for (const tool of context.tools.values()) {
            if (ignoreTool?.(tool) === true) continue;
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
        const retireInactivePrompt = Effect.fn("AcpAdapter.retireInactivePrompt")(function* (
          context: ActiveAcpTurn,
          generation: number,
          timeoutMillis: number,
          dispatched: Deferred.Deferred<void, never>,
          activity: AcpPromptBackgroundActivity | undefined,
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
              const now = yield* Clock.currentTimeMillis;
              if (context.lastProgressAt + timeoutMillis > now) return "rearm" as const;
              const previousTokens = context.lastBackgroundProgressTokens;
              context.lastBackgroundProgressTokens = activity?.progressTokens;
              const backgroundAdvanced =
                activity !== undefined &&
                (activity.holdsDeadline ||
                  activity.progressTokens.some(
                    (token) => previousTokens?.includes(token) !== true,
                  ));
              if (backgroundAdvanced || (yield* promptInactivityPaused(context))) {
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
              // Bounded: it runs under the transition permit that Stop and the next turn wait on.
              const checkPromptOutcome = context.inactivityOutcomeCheck;
              const recorded =
                checkPromptOutcome === undefined
                  ? undefined
                  : yield* checkPromptOutcome({ stopReason: "end_turn" }, { retired: true }).pipe(
                      Effect.timeout(PROMPT_OUTCOME_CHECK_TIMEOUT),
                      Effect.catchCause((cause) =>
                        Effect.logError("failed to check a silent ACP prompt's outcome", {
                          driver,
                          cause,
                        }).pipe(Effect.as(undefined)),
                      ),
                    );
              // Retirement stops background work the last check still saw, so a finished reply
              // does not make the turn completed.
              const stopsBackgroundWork = context.lastBackgroundProgressTokens !== undefined;
              if (recorded === "completed" && !stopsBackgroundWork) {
                yield* finalizeTurn(context, "completed");
                return "retired" as const;
              }
              const failed = recorded === "completed" ? undefined : recorded;
              const minutes = Math.max(1, Math.round(timeoutMillis / 60_000));
              yield* finalizeTurn(
                context,
                "failed",
                failed?.failure ??
                  makeProviderFailure({
                    class: "provider_error",
                    message: `${flavor.runtimeHarness ?? driver} sent nothing for ${minutes} ${minutes === 1 ? "minute" : "minutes"}, so T3 Code stopped the turn and restarted the agent. Send a message to continue.`,
                  }),
                failed === undefined ? undefined : { threadDisposition: failed.threadDisposition },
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

        const watchPromptInactivity = Effect.fn("AcpAdapter.watchPromptInactivity")(function* (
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
            // Read before the permits so callbacks, Stop and the next turn never wait on it;
            // retirement then revalidates the prompt against anything that arrived meanwhile.
            const activity = yield* readPromptBackgroundActivity(context.nativeThreadId);
            const outcome = yield* runtimeTransitionPermit.withPermit(
              retireInactivePrompt(context, generation, timeoutMillis, dispatched, activity),
            );
            yield* options.testHooks?.onPromptInactivityCheck?.(outcome) ?? Effect.void;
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
          const setup = yield* Ref.get(activeSessionSetup);
          const promptCapabilities = setup?.initializeResult.agentCapabilities?.promptCapabilities;
          if (!flavor.buildAttachmentPrompt) {
            const blocks = supportsImagePrompts ? yield* imageAttachmentBlocks(attachments) : [];
            if (promptCapabilities?.audio !== true) return blocks;
            // Five minutes of 16 kHz mono PCM16 fits in 10 MiB. Larger files stay path-only.
            let remaining = 10 * 1024 * 1024;
            for (const attachment of attachments) {
              const m4a = attachment.name.toLowerCase().endsWith(".m4a");
              if (
                attachment.type !== "file" ||
                ("source" in attachment && attachment.source?._tag === "pasted-text") ||
                (!m4a && !attachment.name.toLowerCase().endsWith(".wav")) ||
                attachment.sizeBytes <= 44 ||
                attachment.sizeBytes > remaining
              )
                continue;
              const path = host.resolveAttachmentPath(attachment);
              if (path === null) continue;
              const bytes = yield* fileSystem
                .stream(path, { bytesToRead: attachment.sizeBytes + 1 })
                .pipe(
                  Stream.takeWhile(
                    (chunk, index) =>
                      index > 0 ||
                      (m4a
                        ? hasM4aHeader(chunk)
                        : hasWavHeader(Buffer.from(chunk.subarray(0, 12)), attachment.sizeBytes)),
                  ),
                  Stream.runCollect,
                  Effect.map((chunks) => Buffer.concat(chunks)),
                  Effect.option,
                );
              if (Option.isNone(bytes) || bytes.value.length !== attachment.sizeBytes) continue;
              let wav = bytes.value;
              if (m4a) {
                const pcm = yield* decodeVoice(wav, remaining - 44);
                if (Option.isNone(pcm)) continue;
                wav = Buffer.from(encodeSpeechWav({ s16le: pcm.value }).buffer);
              } else if (!hasWavAudio(wav)) continue;
              remaining -= wav.length;
              // ACP audio has no filename, and some files in the list may be path-only.
              if (attachments.length > 1)
                blocks.push({ type: "text", text: `[Audio from ${path}]` });
              blocks.push({
                type: "audio",
                data: wav.toString("base64"),
                mimeType: "audio/wav",
              });
            }
            return blocks;
          }
          return yield* flavor
            .buildAttachmentPrompt({
              text: messageText,
              attachments,
              resolveAttachmentPath: host.resolveAttachmentPath,
              promptCapabilities,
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
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          sessionId: string,
        ) {
          const mcpSession = yield* mcpSessions.read(turnInput.threadId);
          const toolExposure = mcpToolExposureMode(flavor.deferMcpTools);
          const instructionState = {
            interactionMode: turnInput.runtimePolicy.interactionMode,
            hasT3Mcp: mcpSession !== undefined,
            hasDeviceTools: mcpSession?.capabilities?.has("device") === true,
            hasBrowserTools: mcpSession?.capabilities?.has("preview") === true,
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
          const isNativeSlashCommand = SLASH_COMMAND_PATTERN.test(userText.trimStart());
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
          const text = isNativeSlashCommand
            ? messageText
            : t3AcpPromptWithInstructions({
                prompt: messageText,
                state: instructionState,
                ...(previousInstructionState === undefined || compactionMarker !== undefined
                  ? {}
                  : { previousState: previousInstructionState }),
              });
          const sessionSetup = yield* Ref.get(activeSessionSetup);
          // The live value includes the agent's default; only the spec's category is named as effort.
          const thoughtLevel = (yield* runtime.getConfigOptions).find(
            (option) => option.type === "select" && option.category === "thought_level",
          );
          const runtimeInstructions = buildRuntimeInstructions({
            agentFeedback: instructionState.hasT3Mcp ? (turnInput.agentFeedback ?? "off") : "off",
            harness: flavor.runtimeHarness ?? driver,
            model: turnInput.modelSelection.model,
            reasoningEffort:
              thoughtLevel?.type === "select" ? thoughtLevel.currentValue : undefined,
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
          yield* Ref.set(resumedSessionAwaitingFirstPrompt, null);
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
            readonly compactSession: AcpAdapterFlavor["compactSession"];
          },
        ): Effect.Effect<void> => {
          const sequence = ++context.promptSequence;
          const superseded = () => context.promptSequence !== sequence;
          const rollbackOfferedAppContext = () => {
            if (
              settle.appContext?.offered !== undefined &&
              context.appContextOffered === settle.appContext.offered
            ) {
              context.appContextOffered = settle.appContext.before;
            }
          };
          return Effect.acquireUseRelease(
            Effect.sync(() => {
              const pending = {};
              pendingWirePrompts.set(pending, context);
              return pending;
            }),
            () => prompt(superseded),
            (pending) =>
              Effect.sync(() => {
                pendingWirePrompts.delete(pending);
              }),
          ).pipe(
            // Settle the wire before the completion callback's permit so a settled-soft
            // Stop sees the native return. Capture usage only before finalize: a late
            // response must not flip a settled turn, and ACP v2 work-state settlement
            // captures usage from `state_update` idle in `settleIdleWork` instead.
            Effect.tap((result) =>
              Effect.suspend(() => {
                if (!context.finalized && !followsAgentWorkState && result.usage != null) {
                  context.promptUsage = addAcpUsage(context.promptUsage, result.usage);
                  context.promptUsageCount += 1;
                }
                return superseded()
                  ? Effect.void
                  : Deferred.succeed(context.promptWireSettled, undefined).pipe(Effect.asVoid);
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
                  if (context.finalized || followsAgentWorkState || superseded()) return;
                  yield* cancelUnsettledReplyVerification(context);
                  // ACP v2 reports a failed prompt through its idle stop reason, not an RPC error.
                  const outcome =
                    settle.checkPromptOutcome === undefined ||
                    context.interrupted ||
                    result.stopReason === "error" ||
                    result.stopReason === "cancelled"
                      ? undefined
                      : yield* settle.checkPromptOutcome(result);
                  const hiddenFailure = outcome === "completed" ? undefined : outcome;
                  const resumeWith = hiddenFailure?.resumeWith;
                  if (
                    hiddenFailure !== undefined &&
                    resumeWith !== undefined &&
                    steersWithPrompt &&
                    !context.outcomeResumed
                  ) {
                    context.outcomeResumed = true;
                    yield* reportProviderRetry({
                      sessionId: context.nativeThreadId,
                      failure: hiddenFailure.failure,
                    });
                    yield* steerWithPrompt(
                      {
                        threadId: context.input.threadId,
                        runId: context.input.runId,
                        providerThread: context.input.providerThread,
                        providerTurnId: context.providerTurnId,
                        message: { ...context.input.message, text: resumeWith, attachments: [] },
                      },
                      false,
                    ).pipe(
                      Effect.catchCause(() =>
                        runRuntimeCallbackAtGeneration(
                          settle.generation,
                          Effect.gen(function* () {
                            if (context.finalized || context.interrupted) return;
                            yield* requireRuntimeRestart;
                            yield* terminalizeOpenForegroundTools(context, "failed");
                            yield* finalizeTurn(context, "failed", hiddenFailure.failure, {
                              childTurnsContinue: hasSurvivingBackgroundWork(context),
                              threadDisposition: hiddenFailure.threadDisposition,
                            });
                          }),
                        ),
                      ),
                      Effect.forkIn(sessionScope),
                    );
                    return;
                  }
                  if (hiddenFailure !== undefined) {
                    yield* requireRuntimeRestart;
                  }
                  const failure =
                    hiddenFailure?.failure ??
                    (context.interrupted
                      ? undefined
                      : stopReasonFailure(result.stopReason, result.error));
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
                      ...(hiddenFailure === undefined
                        ? {}
                        : { threadDisposition: hiddenFailure.threadDisposition }),
                    });
                    return;
                  }
                  yield* reconcileOutlivingSubagents(context);
                  if (context.finalized) return;
                  const deferredBackgroundWork =
                    defersFinalizeForBackgroundWork &&
                    !context.interrupted &&
                    hasDeferredBackgroundWork(context);
                  const pendingReply =
                    !deferredBackgroundWork &&
                    defersFinalizeForBackgroundWork &&
                    status === "completed" &&
                    !context.interrupted &&
                    flavor.hasPendingReply !== undefined
                      ? yield* flavor.hasPendingReply(context.nativeThreadId)
                      : false;
                  const pendingSteerReply =
                    !pendingReply &&
                    deferredBackgroundWork &&
                    status === "completed" &&
                    !context.interrupted &&
                    context.pendingPromptSteers.length > 0 &&
                    flavor.hasPendingReply !== undefined
                      ? yield* flavor.hasPendingReply(context.nativeThreadId)
                      : false;
                  if (context.finalized) return;
                  if (deferredBackgroundWork || pendingReply) {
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
                  yield* finalizeTurn(context, status);
                }),
              ).pipe(
                Effect.andThen(() => options.testHooks?.afterPromptCallback?.() ?? Effect.void),
                Effect.asVoid,
              ),
            ),
            Effect.catchCause((cause) =>
              runRuntimeCallbackAtGeneration(
                settle.generation,
                Effect.gen(function* () {
                  rollbackOfferedAppContext();
                  if (context.finalized || superseded()) return;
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
                      yield* terminalizeOpenSubagents(context, "failed");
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
              ).pipe(Effect.asVoid),
            ),
          );
        };

        const startTurnUnlocked = Effect.fn("AcpAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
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
              flavor.compactViaAdvertisedCommand === true && isCompactionMessage(turnInput.message)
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
            // Continuations consume existing wake traffic without re-prompting ACP.
            const isContinuationTurn =
              (postSettleContinuationEnabled || followsAgentWorkState) &&
              acpIsProviderContinuationMessage(turnInput.message);
            const isAppOwnedWakeTurn = acpIsAppOwnedWakeTurn(turnInput.message);
            if (!isAppOwnedWakeTurn) {
              yield* Ref.set(midTurnUnreportedCompletedTaskIds, new Set());
            }
            const continuationWasRequested = yield* continuationPermit.withPermit(
              Effect.gen(function* () {
                const wasRequested = yield* Ref.get(continuationRequested);
                const preserveBufferedContinuation = acpTurnStartShouldPreserveContinuation({
                  continuationRequested: wasRequested !== false,
                  isContinuationTurn,
                  wakeBufferLength: (yield* Ref.get(wakeBuffer)).length,
                });
                if (!isContinuationTurn && !isAppOwnedWakeTurn && !preserveBufferedContinuation) {
                  yield* Ref.set(wakeBuffer, []);
                  yield* Ref.set(wakeReports, noWakeReports);
                }
                if (preserveBufferedContinuation) return wasRequested;
                yield* Ref.update(continuationGeneration, (value) => value + 1);
                yield* Ref.set(continuationRequested, false);
                yield* Ref.set(unassignedEndedDetachedAwaitedIds, new Set());
                yield* Ref.set(activeContinuationEndedAwaitedIds, new Set());
                return wasRequested;
              }),
            );
            const promptParts = isContinuationTurn
              ? null
              : yield* resolvePromptParts(turnInput, requestedSessionId);
            if (!isContinuationTurn) {
              const freshlyResumed = yield* Ref.modify(
                resumedSessionAwaitingFirstPrompt,
                (sessionId) =>
                  sessionId === requestedSessionId ? [true, null] : [false, sessionId],
              );
              if (
                freshlyResumed &&
                flavor.cancelResumedSessionBeforeRestartContinuation === true &&
                turnInput.restartContinuationOfRunId !== undefined
              ) {
                const detachedSubagents =
                  flavor.outlivingSubagentsAtWork === undefined
                    ? []
                    : yield* flavor.outlivingSubagentsAtWork({ sessionId: requestedSessionId });
                if (detachedSubagents.every((child) => child.parked === true)) {
                  yield* runtime.cancel.pipe(
                    Effect.catchCause((cause) =>
                      Effect.logWarning("orchestration-v2.acp-resume-auto-cancel-failed", {
                        driver,
                        providerSessionId: input.providerSessionId,
                        sessionId: requestedSessionId,
                        cause,
                      }),
                    ),
                  );
                }
              }
            }
            const startedAt = yield* DateTime.now;
            const nativeTurnId = `${requestedSessionId}:turn:${turnInput.providerTurnOrdinal}`;
            const providerTurnId = deriveProviderTurnId(nativeTurnId);
            const completed = yield* Deferred.make<void, never>();
            const promptWireSettled = yield* Deferred.make<void, never>();
            const promptDispatched = yield* Deferred.make<void, never>();
            const promptStarted = yield* Deferred.make<void, never>();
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
              contextUsage: rememberedContextUsage ?? turnInput.providerThread.contextUsage ?? null,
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
              promptSentAt: null,
              promptStarted,
              promptUsage: undefined,
              promptUsageCount: 0,
              backgroundFinalizeGeneration: 0,
              unsettledReplyVerifyGeneration: 0,
              unsettledReplyVerifyFiber: undefined,
              replyOpen: false,
              nativePromptId: undefined,
              lastProgressAt: 0,
              lastBackgroundProgressTokens: undefined,
              inactivityWatchdog: undefined,
              inactivityOutcomeCheck: undefined,
              turnOutcomeCheck: undefined,
              steerBoundary: flavor.promptSteerBoundary?.(),
              pendingPromptSteers: [],
              completedPreSteerStep: null,
            };
            const carryover = yield* Ref.getAndSet(carryoverSubagents, null);
            let rehydratedCarryoverSubagents: ReadonlyArray<ActiveAcpSubagent> = [];
            if (carryover !== null && carryover.sessionId === requestedSessionId) {
              rehydratedCarryoverSubagents = carryover.subagents;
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
              yield* Effect.forEach(carryover.subagents, stopSubagentTranscriptFollower, {
                discard: true,
              });
            }
            yield* Ref.set(activeTurn, context);
            yield* Ref.set(lastPromptedTurn, context);
            yield* Ref.set(stoppedRunQuarantine, false);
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
            const runningAwaitedTaskIds = new Set(
              (yield* pendingDetachedAwaitedTasks(requestedSessionId)).map((task) => task.taskId),
            );
            const knownPendingBackgroundTasks = (
              turnInput.providerThread.pendingBackgroundTasks ??
              (yield* Ref.get(providerThreadByNativeSessionId)).get(requestedSessionId)
                ?.pendingBackgroundTasks
            )?.filter((task) => task.awaited !== true || runningAwaitedTaskIds.has(task.taskId));
            const activeProviderThread: OrchestrationV2ProviderThread = {
              ...turnInput.providerThread,
              providerSessionId: input.providerSessionId,
              status: "active",
              contextUsage: context.contextUsage,
              nativeMetadata: context.nativeMetadata,
              ...(knownPendingBackgroundTasks === undefined
                ? {}
                : { pendingBackgroundTasks: knownPendingBackgroundTasks }),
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
            yield* emitSkippedMcpServersNotice(context);
            if (followsAgentWorkState)
              yield* runtimeCallbackPermit.withPermit(syncNativeChildren(context));
            if (
              flavor.subagentsOutlivingPrompt !== undefined &&
              (idleOutlivingSubagents.get(requestedSessionId)?.size ?? 0) > 0
            ) {
              yield* runtimeCallbackPermit.withPermit(
                reconcileOutlivingSubagents(context, { allowIdle: false }),
              );
            }
            const attached = turnAttached;
            turnAttached = yield* Deferred.make<boolean>();
            yield* Deferred.succeed(attached, true);
            // Every attach ends the deferred-terminal contract, but only the
            // queued provider continuation owns wake traffic. A user turn may
            // start before that continuation and must leave its buffer intact.
            yield* projectDeferredCarryoverTerminals(rehydratedCarryoverSubagents);
            // Retain projected terminals during wake drain so monotonic guards reject replayed spawns.
            if (isContinuationTurn) {
              yield* Ref.set(continuationRequested, false);
              yield* Ref.update(wakeReports, ({ reports, offered }) => ({
                reports: new Map([...reports].filter(([key]) => !offered.has(key))),
                offered: noWakeReports.offered,
              }));
              const takeWakeBuffer = Ref.modify(wakeBuffer, (current) => {
                const next: Array<EffectAcpSchema.SessionNotification> = [];
                return [
                  current.filter((notification) => notification.sessionId === requestedSessionId),
                  next,
                ] as const;
              });
              if (followsAgentWorkState) {
                yield* runtimeCallbackPermit.withPermit(
                  Effect.gen(function* () {
                    const liveWork = agentWork;
                    const liveBackgroundWork = agentBackgroundWork;
                    yield* Effect.forEach(yield* takeWakeBuffer, handleSessionUpdate, {
                      discard: true,
                    });
                    agentWork = liveWork;
                    agentBackgroundWork = liveBackgroundWork;
                    context.workAccepted = true;
                    yield* settleIdleWork(context);
                  }),
                );
                return;
              }
              const drainedWakeCount = yield* takeWakeBuffer.pipe(
                Effect.tap((drained) =>
                  Effect.forEach(drained, handleSessionUpdate, {
                    concurrency: 1,
                    discard: true,
                  }),
                ),
                Effect.map((drained) => drained.length),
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
              context.promptSettled = true;
              context.promptSettledStatus = "completed";
              // The replayed reply ended before the prompt counted as settled.
              yield* runtimeCallbackPermit.withPermit(reconcileOutlivingSubagents(context));
              if (drainedWakeCount === 0) {
                if (continuationWasRequested && defersFinalizeForBackgroundWork) {
                  // A roster wake has no coordinator reply to close with a usage update.
                  if (
                    continuationWasRequested !== "worker" &&
                    flavor.replyEndsWithUsageUpdate === true
                  ) {
                    context.replyOpen = true;
                  }
                  yield* schedulePostSettleHoldExpiry(context);
                  if (hasDeferredBackgroundWork(context)) {
                    yield* rearmDeferredFinalize(context);
                  } else {
                    yield* scheduleDeferredFinalize(context);
                  }
                } else {
                  yield* finalizeTurn(context, "completed");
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
            const checkPromptOutcome =
              flavor.watchPromptOutcome === undefined
                ? undefined
                : yield* flavor.watchPromptOutcome(requestedSessionId);
            context.turnOutcomeCheck = checkPromptOutcome;
            context.inactivityOutcomeCheck = checkPromptOutcome;
            const promptGeneration = yield* Ref.get(runtimeCallbackGeneration);
            const promptOptions = {
              dispatched: context.promptDispatched,
              released: context.foregroundIdle,
            };
            context.promptSentAt = yield* Clock.currentTimeMillis;
            if (promptInactivityTimeoutMillis !== undefined) {
              context.lastBackgroundProgressTokens = (yield* readPromptBackgroundActivity(
                requestedSessionId,
              ))?.progressTokens;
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
              },
            ).pipe(Effect.forkIn(sessionScope));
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

        const startTurn = Effect.fn("AcpAdapter.startTurn.transition")(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          return yield* runtimeTransitionPermit.withPermit(startTurnUnlocked(turnInput));
        });

        const steerWithPrompt = Effect.fn("AcpAdapter.steerWithPrompt")(function* (
          turnInput: ProviderAdapter.ProviderAdapterSteerInput,
          trackSteer = true,
        ) {
          const isNativeSlashCommand = SLASH_COMMAND_PATTERN.test(
            turnInput.message.text.trimStart(),
          );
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
          const dispatch = yield* runtimeTransitionPermit.withPermit(
            Effect.gen(function* () {
              const context = yield* Ref.get(activeTurn);
              if (
                context === null ||
                context.finalized ||
                context.interrupted ||
                context.providerTurnId !== turnInput.providerTurnId
              ) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver,
                  detail: `Provider turn ${turnInput.providerTurnId} is not active and cannot be steered.`,
                });
              }
              const generation = yield* Ref.get(runtimeCallbackGeneration);
              const checkPromptOutcome =
                flavor.watchPromptOutcome === undefined
                  ? undefined
                  : yield* flavor.watchPromptOutcome(
                      context.nativeThreadId,
                      context.turnOutcomeCheck,
                    );
              const dispatched = yield* Deferred.make<void, never>();
              let pendingSteer: PendingPromptSteer | undefined;
              const steered = yield* runRuntimeCallbackAtGeneration(
                generation,
                Effect.gen(function* () {
                  if (context.finalized || context.interrupted) return false;
                  if (
                    trackSteer &&
                    ((yield* Ref.get(pendingRuntimeRequests)).size > 0 || agentRequests.size > 0)
                  ) {
                    return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                      driver,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                    });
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
                  // The steer prompt carries the turn on, also past a prompt that already settled.
                  context.turnOutcomeCheck ??= checkPromptOutcome;
                  const released = context.foregroundIdle;
                  context.foregroundIdle = yield* Deferred.make<void>();
                  const wasPromptSettled = context.promptSettled;
                  context.promptSettled = false;
                  context.promptSettledStatus = null;
                  context.backgroundFinalizeGeneration += 1;
                  yield* cancelUnsettledReplyVerification(context);
                  context.promptSentAt = yield* Clock.currentTimeMillis;
                  const previousPromptSettled = yield* Deferred.isDone(context.promptWireSettled);
                  if (trackSteer && context.steerBoundary !== undefined) {
                    const existingReply = lastAssistantReply(context);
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
                  if (previousPromptSettled) {
                    context.promptWireSettled = yield* Deferred.make<void, never>();
                    context.promptDispatched = yield* Deferred.make<void, never>();
                  }
                  context.inactivityOutcomeCheck = checkPromptOutcome;
                  if (promptInactivityTimeoutMillis !== undefined) {
                    const watchdog = context.inactivityWatchdog;
                    // Replacing an unsettled prompt does not record provider progress.
                    if (watchdog === undefined || previousPromptSettled) {
                      if (watchdog !== undefined) {
                        yield* Fiber.interrupt(watchdog).pipe(Effect.forkDetach, Effect.asVoid);
                      }
                      context.lastBackgroundProgressTokens = (yield* readPromptBackgroundActivity(
                        context.nativeThreadId,
                      ))?.progressTokens;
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
                      checkPromptOutcome,
                      promptParts: null,
                      appContext: steerAppContext,
                      compactSession: undefined,
                    },
                  ).pipe(Effect.forkIn(sessionScope));
                  yield* Deferred.succeed(released, undefined);
                  return true;
                }),
              );
              if (!Option.contains(steered, true)) return undefined;
              const promptDispatched = context.promptDispatched;
              // The provider prompt lives on if its caller stops waiting for dispatch.
              return yield* Effect.raceFirst(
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
            }),
          );
          if (dispatch === undefined || !(yield* Fiber.join(dispatch))) {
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

        const sessionHasPendingBackgroundWork = Effect.gen(function* () {
          const active = yield* Ref.get(activeTurn);
          const activeForegroundTurn = active !== null && !active.finalized;
          // An active non-finalized turn's own prompt is foreground work, not background work;
          // prompts that outlive their turn (or belong to another turn) still hold the session.
          for (const owner of pendingWirePrompts.values()) {
            if (owner !== active || owner.finalized) return true;
          }
          // Releasing the session cancels unanswered approvals and questions.
          if (activeForegroundTurn && (yield* Ref.get(pendingRuntimeRequests)).size > 0)
            return true;
          if (
            active !== null &&
            [...active.subagents.values()].some(acpSubagentHasPendingBackgroundWork)
          ) {
            return true;
          }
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
            ((agentWork?.state === "running" && !activeForegroundTurn) ||
              agentWork?.state === "requires_action" ||
              agentRequests.size > 0)
          )
            return true;
          if ((yield* Ref.get(wakeBuffer)).length > 0) return true;
          if ((yield* Ref.get(midTurnUnreportedCompletedTaskIds)).size > 0) return true;
          if (yield* Ref.get(continuationRequested)) return true;
          if ((yield* Ref.get(runningBackgroundTaskIds)).size > 0) return true;
          if (
            yield* hasRunningDetachedOutlivingCommands(rootSessionId, { excludeHoldExpired: true })
          )
            return true;
          // Any listed work counts, including a kind this client cannot show.
          if (rootSessionId !== null && liveAgentBackgroundWork(rootSessionId).length > 0)
            return true;
          const carryover = yield* Ref.get(carryoverSubagents);
          if (carryover !== null && carryover.subagents.some(acpSubagentHasPendingBackgroundWork)) {
            return true;
          }
          return false;
        });
        const sessionRuntime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: options.instanceId,
          driver,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            return providerSession;
          },
          canResumeAfterRestart: canLoadSession || canResumeSession,
          ...(flavor.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: flavor.idleTimeoutMs }),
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
          hasPendingBackgroundWork: sessionHasPendingBackgroundWork,
          ...(flavor.backgroundTasksEndWithProcess === true
            ? { backgroundTasksEndWithProcess: true as const }
            : {}),
          // Root-subscription probe: only T3's own trailing transcript reads. Replacement checks
          // (includeSubagents) keep the session-wide answer they used before this probe existed.
          hasPendingBackgroundWorkForThread: (providerThread, options) =>
            options?.includeSubagents === true
              ? sessionHasPendingBackgroundWork
              : Effect.sync(() =>
                  [...trailingTranscriptDrains].some(
                    (subagent) =>
                      subagent.rootSessionId === providerThread.nativeThreadRef?.nativeId,
                  ),
                ),
          ensureThread: Effect.fn("AcpAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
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
                    prepareTerminalEnvironment(
                      yield* readSessionTerminalEnvironment(threadInput.threadId),
                    );
                    yield* startFreshSession(threadInput.threadId).pipe(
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
                    replayedUsage === undefined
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
          resumeThread: Effect.fn("AcpAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly modelSelection?: ModelSelection;
              readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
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
                compactThread: Effect.fn("AcpAdapter.compactThread")(function* (
                  turnInput: ProviderAdapter.ProviderAdapterTurnInput,
                ) {
                  return yield* startTurn({
                    ...turnInput,
                    message: { ...turnInput.message, text: "/compact" },
                  });
                }),
              }
            : {}),
          steerTurn: Effect.fn("AcpAdapter.steerTurn")(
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
              const isNativeSlashCommand = SLASH_COMMAND_PATTERN.test(
                turnInput.message.text.trimStart(),
              );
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
              const steerId = yield* steering
                .send(runtime, context.nativeThreadId, steerText, images)
                .pipe(
                  Effect.catchIf(
                    (error) => steering.declined?.(error) === true,
                    () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                          driver,
                          providerThreadId: turnInput.providerThread.id,
                          providerTurnId: turnInput.providerTurnId,
                        }),
                      ),
                  ),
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
                if (Option.contains(outcome, "settled") && !(yield* Deferred.isDone(injected))) {
                  steerInjections.delete(steerId);
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver,
                    detail: `Provider turn ${turnInput.providerTurnId} ended before it read the steering message.`,
                  });
                }
                // A steer still unread at the bound may yet be dropped, so its notes stay unsent.
                steerConfirmed = yield* Deferred.isDone(injected);
                if (steerConfirmed) {
                  steerInjections.delete(steerId);
                } else {
                  // The agent reads it at a later safe point. Until then it shows as unread, and
                  // one the prompt ends without stays pending for the orchestrator to send next.
                  const steerStatus = (status: "pending" | "completed") =>
                    emitProviderEvent({
                      type: "steer.updated",
                      driver,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      messageId: turnInput.message.messageId,
                      status,
                    });
                  yield* steerStatus("pending");
                  yield* Effect.raceFirst(
                    Deferred.await(injected),
                    Deferred.await(context.promptWireSettled),
                  ).pipe(
                    Effect.andThen(Deferred.isDone(injected)),
                    Effect.flatMap((landed) => (landed ? steerStatus("completed") : Effect.void)),
                    Effect.ensuring(Effect.sync(() => steerInjections.delete(steerId))),
                    Effect.forkIn(sessionScope),
                  );
                }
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
                  cause._tag === "ProviderAdapterSteerRunUnsupportedError" ||
                  cause._tag === "ProviderAdapterSteerDeclinedError"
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
            ? awaitedTaskHold !== undefined
              ? {
                  // Like Claude's: ids the agent reported as running are marked, others come
                  // back unmatched. A marked task keeps the settled thread Working until it ends,
                  // the thread stops, or the hold limit passes.
                  awaitBackgroundTasks: Effect.fn("AcpAdapter.awaitReportedBackgroundTasks")(
                    function* ({ providerThread, taskIds, awaited }) {
                      const sessionId = yield* Ref.get(activeSessionId);
                      const context = yield* Ref.get(activeTurn);
                      // Only a live turn's end lists the marked tasks.
                      if (
                        !defersFinalizeForBackgroundWork ||
                        sessionId === null ||
                        sessionId !== providerThread.nativeThreadRef?.nativeId ||
                        context === null ||
                        context.finalized
                      ) {
                        return { matched: [] };
                      }
                      const running = yield* Ref.get(runningBackgroundTaskIds);
                      const matched = [...new Set(taskIds)].filter((taskId) => running.has(taskId));
                      if (matched.length === 0) return { matched };
                      if (!awaited) {
                        for (const taskId of matched) awaitedBackgroundTaskIds.delete(taskId);
                        return { matched };
                      }
                      for (const taskId of matched) awaitedBackgroundTaskIds.add(taskId);
                      const generation = ++awaitedHoldGeneration;
                      yield* Effect.sleep(awaitedTaskHold.holdLimit).pipe(
                        Effect.andThen(
                          Effect.suspend(() => {
                            if (generation !== awaitedHoldGeneration) return Effect.void;
                            // An end report lost on the way (a jcode daemon reload) would
                            // otherwise hold the thread in Working until Stop.
                            const released = new Set(awaitedBackgroundTaskIds);
                            awaitedBackgroundTaskIds.clear();
                            return reconcileSettledDetachedAwaitedTasks(sessionId, released);
                          }),
                        ),
                        Effect.forkIn(sessionScope),
                      );
                      return { matched };
                    },
                  ),
                }
              : {}
            : {
                holdsTurnForBackgroundWait: true as const,
                awaitBackgroundTasks: Effect.fn("AcpAdapter.awaitBackgroundTasks")(function* ({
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
                  }
                  yield* rearmDeferredFinalize(context);
                  yield* scheduleUnsettledReplyVerification(context);
                  return { matched: [...new Set(taskIds)] };
                }),
              }),
          interruptTurn: Effect.fn("AcpAdapter.interruptTurn")(
            function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
              return yield* Effect.uninterruptibleMask((restore) =>
                Effect.gen(function* () {
                  yield* restore(runtimeTransitionPermit.take(1));
                  // Stop's caller times out on this call. The transition runs in its own fiber so
                  // a stalled hard teardown keeps its state and permit without holding the caller.
                  const transitionFiber = yield* Effect.gen(function* () {
                    const transition = yield* Effect.gen(function* () {
                      const interruptContext = yield* Ref.get(activeTurn);
                      const closeIdleSession =
                        (interruptContext === null || interruptContext.finalized) &&
                        !(yield* Ref.get(runtimeRestartRequired)) &&
                        (yield* Ref.get(activeSessionSetup))?.initializeResult.agentCapabilities
                          ?.sessionCapabilities?.close != null;
                      if (
                        (followsAgentWorkState || closeIdleSession) &&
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
                      context.interrupted = true;
                      if (hardRestart || turnInput.requestRuntimeRestart === true) {
                        yield* quarantineStoppedRun();
                      }
                      // A settled soft interrupt keeps background subagents, and with them their MCP calls.
                      yield* cancelPendingRuntimeRequests({ stopMcpCalls: !settledSoftInterrupt });
                      // Finalize before killing so projection catches up and concurrent interrupts see activeTurn cleared.
                      if (
                        (hardRestart || context.promptSettled || settledSoftInterrupt) &&
                        !context.finalized
                      ) {
                        yield* finalizeTurn(context, "interrupted");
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
                      if (!hardRestart && restartRuntime && flavor.closeSessionOnStop === true) {
                        // A closed session takes no prompts; the next turn reopens it in a new process.
                        yield* requireRuntimeRestart;
                        const closed = yield* runtime
                          .closeSession()
                          .pipe(Effect.timeoutOption(ACP_STOP_CONFIRM_TIMEOUT_MS), Effect.exit);
                        if (Exit.isFailure(closed) || Option.isNone(closed.value)) {
                          // The turn already ended as stopped, so end the process its work runs in.
                          yield* Effect.logWarning(
                            "ACP session close on Stop was not confirmed; ending the agent process",
                            { driver, providerTurnId: turnInput.providerTurnId },
                          );
                          yield* runtimeCallbackPermit.withPermit(
                            Effect.gen(function* () {
                              yield* awaitAdmittedNativeResponses;
                              yield* quarantineNativeTransportAtGeneration(
                                yield* Ref.get(runtimeCallbackGeneration),
                              );
                              yield* advanceRuntimeCallbackGeneration;
                            }),
                          );
                          if (runtimeScope !== undefined) {
                            yield* Scope.close(runtimeScope, Exit.void).pipe(Effect.ignore);
                          }
                        }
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
          readThreadSnapshot: Effect.fn("AcpAdapter.readThreadSnapshot")(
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
                    const mcpContext = yield* readSessionMcpContext(
                      snapshotInput.providerThread.appThreadId,
                    );
                    prepareTerminalEnvironment(mcpContext.processEnvironment, sessionId);
                    yield* Ref.set(loadingSessionId, sessionId);
                    const activated = yield* runtime
                      .loadSession(sessionId, acpMcpActivation(mcpContext))
                      .pipe(Effect.onError(() => Ref.set(loadingSessionId, null)));
                    rememberTerminalEnvironment(
                      activated.sessionId,
                      yield* readSessionTerminalEnvironment(
                        snapshotInput.providerThread.appThreadId,
                      ),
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
                    if (message === undefined) return [];
                    const normalized =
                      message.role === "user"
                        ? {
                            ...message,
                            text: unwrapLoadedUserText(message.text, state.uncutUserText.get(key)),
                          }
                        : message;
                    return normalized.text.trim().length === 0 &&
                      normalized.attachments.length === 0
                      ? []
                      : [normalized];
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
                    yield* readSessionTerminalEnvironment(rollbackInput.providerThread.appThreadId),
                  );
                  const replacement = yield* startFreshSession(
                    rollbackInput.providerThread.appThreadId,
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
          forkThread: Effect.fn("AcpAdapter.forkThread")(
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
                  prepareTerminalEnvironment(mcpContext.processEnvironment);
                  const forked = yield* runtime.forkSession(
                    sourceSessionId,
                    acpMcpActivation(mcpContext),
                    forkMeta,
                  );
                  rememberTerminalEnvironment(
                    forked.sessionId,
                    yield* readSessionTerminalEnvironment(forkInput.targetThreadId),
                  );
                  yield* Ref.set(activeSessionId, forked.sessionId);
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
