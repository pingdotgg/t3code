import { LISTENER_OWNER_ENV, listenerOwner } from "@t3tools/provider-core/server/listenerOwner";
import * as Layer from "effect/Layer";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  compactDynamicToolOutput,
  mcpToolResultOutput,
  readToolOutputImage,
  toolOutputImages,
  SEND_TO_USER_TOOL_NAME,
} from "@t3tools/shared/toolOutput";
import { makeProviderTextDeltaCoalescer } from "./ProviderTextDeltaCoalescer.ts";
import {
  canSuggestPrompt,
  offerablePromptSuggestion,
} from "@t3tools/provider-core/server/promptSuggestion";
import { claudeTaskOutputRoot, tailClaudeTaskOutput } from "./ClaudeTaskOutputTail.ts";
import {
  commandDescription,
  dynamicToolTitle,
  formatReadToolLabel,
  formatSearchToolLabel,
} from "@t3tools/shared/toolActivity";
import { field, text } from "../unknownField.ts";
import { shouldPrepareBackgroundCompaction } from "../BackgroundCompaction.ts";
import { isDirectUserMessage } from "../CommandPolicy.ts";
import { mergeWorkflowAgentMetadata, type WorkflowAgentMetadata } from "../workflowAgentAnswers.ts";
import {
  initialWorkflowAgentTranscriptCursor,
  readWorkflowAgentTranscript,
  type WorkflowAgentTranscriptCursor,
} from "../workflowAgentTranscript.ts";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  failedClaudeWorkflowAttempts,
  hasClaudeWorkflowSnapshot,
  mergeClaudeWorkflowProgress,
  parseClaudeWorkflowRunHandles,
} from "./claudeWorkflowProgress.ts";
import {
  claudeAutoMemoryRestores,
  createClaudeAutoMemoryRestoreCollector,
  isUnchangedSinceRemovedWrite,
} from "./claudeAutoMemoryRollback.ts";
import {
  CLAUDE_COMPACTION_TITLE,
  claudeCompactionCutPoint,
  claudeCopyOf,
  claudeCursorInTranscript,
  claudeTranscriptLines,
  claudeTranscriptLinesHold,
  claudeTranscriptReader,
  type ClaudeTranscriptReadOptions,
  claudePreparedCompactionTail,
  detachClaudeCompactionTask,
  isUnusedClaudeCompaction,
} from "./claudePreparedCompaction.ts";

import { imageMimeTypeFromBytes } from "@t3tools/shared/image";
import { viewedImagePreviewPath } from "@t3tools/shared/mediaPreview";
import { pastedUrl } from "@t3tools/shared/oauthCallback";
import {
  addClaudeLedgerUsage,
  claudeLedgerDelta,
  claudeModelLedger,
  claudeReportedContextWindow,
  claudeReportedContextWindows,
  normalizeClaudeTurnTokenUsage,
  type ClaudeLedgerUsage,
  type ClaudeModelLedger,
} from "../../provider/ClaudeTurnTokenUsage.ts";
import {
  mcpElicitationOffersSessionApproval,
  toMcpElicitationResponse,
} from "../../provider/CodexMcpElicitation.ts";
import {
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type EffortLevel,
  type ForkSessionOptions,
  getSubagentMessages,
  type GetSubagentMessagesOptions,
  type HookCallback,
  type McpServerStatus as ClaudeMcpServerStatus,
  query,
  resolveSettings as resolveClaudeSettings,
  type Options as ClaudeQueryOptions,
  type PermissionMode,
  type PermissionResult,
  type PermissionUpdate,
  type Query as ClaudeQuery,
  type Settings as ClaudeSdkSettings,
  type SpawnOptions as ClaudeSpawnOptions,
  type SpawnedProcess as ClaudeSpawnedProcess,
  type SDKAssistantMessage,
  type SDKAPIRetryMessage,
  type SDKMessage,
  type SDKPermissionDeniedMessage,
  type SDKRateLimitInfo,
  type SDKResultMessage,
  type SDKUserMessage,
  type SessionCronSummary,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AskUserQuestionInput,
  WebSearchOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the SDK takes a Node ChildProcess for the CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import { parseCliArgs } from "@t3tools/shared/cliArgs";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  claudeMcpToolName,
  claudeMcpToolNamePart,
  claudeMcpToolPrefix,
  MCP_APP_OUTPUT_KEY,
  mcpAppToolResourceUri,
} from "@t3tools/shared/mcpApp";
import { AgentScope, createScopeStopper } from "@t3tools/shared/AgentScope";
import * as LaunchedChild from "../../process/launchedChild.ts";
import * as ProviderProcesses from "../../process/providerProcesses.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import { applyClaudePromptEffortPrefix, SLASH_COMMAND_PATTERN } from "@t3tools/shared/model";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import {
  CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
  CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
  formatClaudeResumeCompactionQuestion,
} from "@t3tools/shared/claudeCompaction";
import { mcpServerVariableRecord, type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import {
  TrimmedNonEmptyString,
  type MessageId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  type ChatAttachment,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  isCompactionCommandMessage,
  parseGoalCommand,
  OrchestrationV2ProviderGoal,
  TOOL_STOPPED_AWAITING_APPROVAL,
  isDelegatedAppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2PlanStep,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderRetry,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2UserInputQuestion,
  type OrchestrationV2Subagent,
  type OrchestrationV2AppThread,
  type OrchestrationV2SubagentWorkflow,
  type OrchestrationV2WorkflowRunHandles,
  type OrchestrationV2TurnItem,
  type OrchestrationV2WebSearchResult,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderMcpSignInError } from "@t3tools/contracts/provider";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalDecision,
  ProviderApprovalFullAccessOverride,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderRequestKind,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import type { ProviderRuntimeModeLimitReason } from "@t3tools/contracts/server";
import {
  type AgentFeedbackMode,
  ClaudeSettings,
  resolveIdleCompaction,
} from "@t3tools/contracts/settings";

import { FILE_HEADERS_ONLY, formatPatch, structuredPatch } from "diff";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest inside the pure note filter.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Predicate from "effect/Predicate";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import { directoryCandidateNames } from "@t3tools/shared/directoryEntries";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Scope from "effect/Scope";
import * as Schedule from "effect/Schedule";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scheduler from "effect/Scheduler";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import * as McpGateway from "../../mcp/McpGateway.ts";
import { prepareClaudeStdio } from "./ClaudeStdio.ts";
import { snapshotMcpApp } from "../../mcpApps/McpAppSnapshot.ts";
import {
  claudeProgramReader,
  claudeProgramWasReplaced,
  resolveClaudeSdkExecutablePath,
} from "../../provider/Drivers/ClaudeExecutable.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import {
  hasClaudeInChromeExtension,
  readClaudeInChromeDefaultEnabled,
} from "../../provider/Drivers/ClaudeChrome.ts";
import {
  hasClaudeSkillMention,
  planClaudeSkillDispatch,
  steerInvokesClaudeSkill,
  type ClaudeSkillTarget,
} from "../../provider/Drivers/ClaudeSkillDispatch.ts";
import {
  claudeLaunchArgDirectories,
  claudeLaunchArgParseOptions,
  claudeLaunchArgPluginDirectories,
  claudeManagedSettingsPaths,
  claudeSettingSources,
  customClaudeApiEndpointHost,
  discoverClaudeSkills,
  readClaudeLaunchArgSettings,
  readClaudeSettingsEnv,
} from "../../provider/Drivers/ClaudeSkills.ts";
import {
  compileClaudeModelSelection,
  type CompiledClaudeModelSelection,
} from "../../claudeModelOptions.ts";
import * as ServerConfig from "../../config.ts";
import { NativeTelemetryClient } from "../../resourceTelemetry/NativeTelemetryClient.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import {
  claudeProjectSettingsPaths,
  decodeClaudeEnvSettings,
  readClaudeProjectOAuthToken,
  claudeSignedOutMessage,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeHomePath,
  hasClaudeManagedMcpConfig,
} from "../../provider/Drivers/ClaudeHome.ts";
import {
  BUNDLED_CLAUDE_MODEL_CATALOG,
  resolveClaudeCatalogContextWindowTokens,
  type ClaudeModelCatalog,
  getClaudeCatalogModelCapabilities,
  resolveClaudeModelSlug,
  resolveClaudeReportedModelSlug,
  scopeClaudeModelCatalog,
} from "../../provider/ClaudeModelCatalog.ts";
import {
  boundProviderEventForLogging,
  shouldPersistProviderEvent,
} from "../../provider/EventNdjsonLogger.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  claudeRateLimitEventToUpdate,
  type ClaudeScopedLimitNames,
} from "../../provider/claudeUsageLimits.ts";
import type { ProviderUsageLimitsReport } from "@t3tools/provider-core/server/snapshot";
import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  t3CodeOrchestrationInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  extractStreamedToolField,
  mcpToolPresentation,
  normalizeMcpText,
  STREAMED_TOOL_JSON_SCAN_LIMIT,
} from "@t3tools/provider-core/server/mcpToolPresentation";
import * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  makeProviderFailure,
  makeProviderRetryTurnItem,
  PROVIDER_RETRY_BUDGET_MS,
  providerProcessExitGuidance,
} from "@t3tools/provider-core/server/failure";
import { turnScopedSelectionTransition } from "@t3tools/provider-core/server/selectionTransition";
import { providerMessageTextWithAttachmentPaths } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  makeSubagentChildThread,
  makeSubagentConversationArtifacts,
  subagentThreadTitle,
} from "@t3tools/provider-core/server/subagentProjection";

import {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  layerQueryRunner,
  type ClaudeAdapterDriverEnv,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
  type ClaudeAgentSdkThreadIdentity,
  type ClaudeFlagSettings,
  type ClaudePermissionRule,
  type ClaudeQueryRunnerLayerEnv,
} from "./ClaudeAdapterSupport.ts";
import {
  ClaudeBypassSettings,
  claudeSdkBypassSettings,
  resolveClaudeModeAvailability,
  type ClaudeBypassAvailability,
} from "./ClaudeModeAvailability.ts";

export {
  CLAUDE_DEFAULT_INSTANCE_ID,
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
  ClaudeAgentSdkQueryRunner,
  ClaudeAgentSdkQueryRunnerError,
  ClaudeProviderCapabilities,
  layerQueryRunner,
  type ClaudeAdapterDriverEnv,
  type ClaudeAgentSdkQueryOpenInput,
  type ClaudeAgentSdkQueryOptions,
  type ClaudeAgentSdkQueryRunnerShape,
  type ClaudeAgentSdkQuerySession,
  type ClaudeAgentSdkSessionForkInput,
  type ClaudeAgentSdkSubagentLookupInput,
  type ClaudePermissionRule,
};

const CLAUDE_AGENT_SDK_QUERY_PROTOCOL = "claude-agent-sdk.query" as const;

interface ClaudeCacheCreation {
  readonly ephemeral_1h_input_tokens: number;
  readonly ephemeral_5m_input_tokens: number;
}

function claudePromptCacheTtlMs(
  cacheCreation: ClaudeCacheCreation | null | undefined,
): number | undefined {
  if (!cacheCreation) return undefined;
  if (cacheCreation.ephemeral_1h_input_tokens > 0) return 60 * 60_000;
  if (cacheCreation.ephemeral_5m_input_tokens > 0) return 5 * 60_000;
  return undefined;
}

// Claude caps the window at the model's context, so a setting at or above it never applies.
// Below that, the setting is the context window and Claude compacts 33,000 tokens short of it:
// Claude Code 2.1.352's getContextUsage reports a 400,000 setting on a 1M model as a 400,000
// maxTokens and a 367,000 threshold.
const CLAUDE_AUTO_COMPACT_RESERVE_TOKENS = 33_000;

// Copying or compacting a large session can take minutes; either one still running after this is stuck.
const CLAUDE_SESSION_COPY_TIMEOUT = "20 minutes";

// The SDK's forkSession loads the file with readFile, which Node refuses from 2 GiB, and then
// reports the session as not found.
const CLAUDE_FORK_MAX_TRANSCRIPT_BYTES = 2 ** 31 - 1;

// Claude Code's isEnvTruthy.
function isClaudeEnvTruthy(value: string | undefined): boolean {
  return value !== undefined && ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

function claudeContextWindowUsage(
  autoCompactWindow: string,
  modelWindow: number | null,
): { readonly maxTokens: number | null; readonly autoCompactThreshold?: number } {
  const windowTokens = Number(autoCompactWindow);
  if (!(windowTokens > 0 && (modelWindow === null || windowTokens < modelWindow))) {
    return { maxTokens: modelWindow };
  }
  return {
    maxTokens: modelWindow === null ? null : windowTokens,
    autoCompactThreshold: windowTokens - CLAUDE_AUTO_COMPACT_RESERVE_TOKENS,
  };
}

function optionalClaudeUsageTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function claudeMessageInputTokens(usage: {
  readonly input_tokens?: number | null | undefined;
  readonly cache_creation_input_tokens?: number | null | undefined;
  readonly cache_read_input_tokens?: number | null | undefined;
}): number {
  return (
    (optionalClaudeUsageTokenCount(usage.input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_creation_input_tokens) ?? 0) +
    (optionalClaudeUsageTokenCount(usage.cache_read_input_tokens) ?? 0)
  );
}

function claudeProviderTurnTokenUsage(
  usage: {
    readonly iterations?: SDKAssistantMessage["message"]["usage"]["iterations"] | undefined;
    readonly input_tokens?: number | null | undefined;
    readonly cache_creation_input_tokens?: number | null | undefined;
    readonly cache_read_input_tokens?: number | null | undefined;
    readonly cache_creation?: ClaudeCacheCreation | null | undefined;
    readonly output_tokens?: number | null | undefined;
  },
  modelWindow: number | null,
  updatedAt: string,
  autoCompactWindow = "",
  requestedAt?: DateTime.Utc,
) {
  // After an advisor call, the response totals can count the same context twice.
  const sample = usage.iterations?.findLast((iteration) => iteration.type === "message") ?? usage;
  const inputTokens = claudeMessageInputTokens(sample);
  const outputTokens = optionalClaudeUsageTokenCount(sample.output_tokens) ?? 0;
  const cachedInputTokens = optionalClaudeUsageTokenCount(sample.cache_read_input_tokens) ?? 0;
  const promptCacheTtlMs = claudePromptCacheTtlMs(usage.cache_creation);
  // The cache lifetime starts with the request, not when its response ends.
  const promptCacheExpiresAt =
    promptCacheTtlMs === undefined || requestedAt === undefined
      ? undefined
      : DateTime.formatIso(DateTime.add(requestedAt, { milliseconds: promptCacheTtlMs }));
  return {
    usedTokens: inputTokens + outputTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
    ...(promptCacheTtlMs === undefined ? {} : { promptCacheTtlMs }),
    ...claudeContextWindowUsage(autoCompactWindow, modelWindow),
    ...(promptCacheExpiresAt === undefined ? {} : { promptCacheExpiresAt }),
    updatedAt,
  };
}

type ClaudeMessageUsage = Parameters<typeof claudeProviderTurnTokenUsage>[0];

// message_delta usage is per-message cumulative; null or absent fields retain message_start values and zeros replace them.
function mergeClaudeStreamUsage(
  current: ClaudeMessageUsage,
  delta: ClaudeMessageUsage,
): ClaudeMessageUsage {
  return {
    ...current,
    iterations: delta.iterations ?? current.iterations,
    input_tokens:
      optionalClaudeUsageTokenCount(delta.input_tokens) ??
      optionalClaudeUsageTokenCount(current.input_tokens) ??
      0,
    cache_creation_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_creation_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_creation_input_tokens) ??
      null,
    cache_read_input_tokens:
      optionalClaudeUsageTokenCount(delta.cache_read_input_tokens) ??
      optionalClaudeUsageTokenCount(current.cache_read_input_tokens) ??
      null,
    output_tokens:
      optionalClaudeUsageTokenCount(delta.output_tokens) ??
      optionalClaudeUsageTokenCount(current.output_tokens) ??
      0,
  };
}
const CLAUDE_SCRIPT_EXTENSIONS = [".js", ".mjs", ".tsx", ".ts", ".jsx"];
// The SDK has no control-request deadline; the CLI waits up to 30 s per MCP server.
const CLAUDE_MCP_REGISTRATION_TIMEOUT = "90 seconds";
const CLAUDE_BOOT_TIMEOUT = "5 minutes";
// Claude can consume a subagent result before the launching turn ends, leaving
// its notification with no native wake turn to answer the continuation.
const CLAUDE_WAKE_TURN_START_DEADLINE = "2 minutes";
// Claude Code flushes transcript writes every 100 ms, so a workflow member's
// reply can land after the progress frame that settles it. Its transcript
// stays the source of its answer this long after it settles.
const WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS = 500;
// A running subagent's transcript is read this often until its first reply;
// one that never appears is given up after the attempts.
const CLAUDE_SUBAGENT_TRANSCRIPT_POLL = "1 second";
const CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS = 10;
// Claude Code can take about three seconds to register a shell as a movable task.
const STEER_TOOL_GRACE_MS = 3_000;
const STEER_MOVE_RETRY_WINDOW = "15 seconds";
// Calls queued behind others in their batch keep starting this long after a person steers, so a
// few quick edits are not turned away.
const STEER_QUEUED_CALL_GRACE_MS = 3_000;
const STEER_SKIPPED_CALL_REASON =
  "This call did not run: the user sent a message while it waited for the calls before it. Read the message, then make the call again if it still applies.";
// How long a Stop waits for the CLI to exit before the user is offered Force stop.
const CLAUDE_STOP_CONFIRM_TIMEOUT_MS = 10_000;
// A wake turn waits at most this long for the CLI to apply a changed model selection.
const CLAUDE_LIVE_SELECTION_TIMEOUT_MS = 10_000;
// Matches the stderr tail the SDK keeps for a CLI it spawns itself.
const CLAUDE_STDERR_TAIL_LENGTH = 2_048;
// The process group is killed on exit, so its stderr closes promptly.
const CLAUDE_STDERR_DRAIN_TIMEOUT = Duration.seconds(1);
// How often a working CLI's process tree is recorded when no agent scope will stop what it leaves.
const CLAUDE_DESCENDANT_POLL = "1 second";
// Names one CLI in the environment of every process it starts, so a detached job is found by it.
const CLAUDE_CLI_MARKER_ENV = "T3CODE_CLAUDE_CLI";
const CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL = "1 second";
// Claude Code's refusal of bypassPermissions as root, which it explains only on stderr.
const CLAUDE_ROOT_REFUSAL =
  "--dangerously-skip-permissions cannot be used with root/sudo privileges for security reasons";
// Claude Code's answer to a --resume whose session store is gone, as a result error and on stderr.
const CLAUDE_CONVERSATION_NOT_FOUND = "No conversation found with session ID:";
// A launch wrapper that rotates accounts refuses before Claude Code runs, so its stderr is the
// only sign of the limit. Quota wording without a refusal can come from a hook or an MCP server.
const CLAUDE_LAUNCH_QUOTA_REFUSAL =
  /^(?=.*\brefus(?:ed|es|ing) to (?:launch|run|start)\b).*(?:\bno (?:other )?accounts? (?:has|have) room under\b.*\bthreshold\b|\b(?:quota|(?:usage|rate) limits?)\b.*\b(?:exhausted|exceeded|reached)\b)/im;
const CLAUDE_LAUNCH_SIGN_IN_NEEDED =
  /\bre-?login\b|\bno credentials\b|\bnot (?:logged|signed) in\b|\b(?:login|token) expired\b|\bunauthori[sz]ed\b/i;
const CLAUDE_LAUNCH_QUOTA_RESET =
  /\bresets (?:at )?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))/gi;
// Startup failures Claude Code always reports as a result, so they keep being handled as one. It
// reports the others only when CLAUDE_CODE_STARTUP_FAILURE_RESULTS asks, and those stay process exits.
const CLAUDE_UNREQUESTED_STARTUP_RESULTS: ReadonlySet<string> = new Set([
  "config_file_invalid",
  "org_config_refused",
  "org_config_required_unavailable",
  "org_signin_ended",
  "resume_target_not_found",
  "sandbox_required_unavailable",
]);

// fd 4 gates the launch until the server has recorded the process it is about to become.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
// The watcher finds `sleep` in the system directories first: an inherited PATH entry on a hung
// mount would stall its lookup before the KILL, leaving a CLI that ignores TERM alive.
const CLAUDE_GROUP_WATCH_SCRIPT = [
  "read -r _ <&4 || exit 1",
  "exec 4<&-",
  "{ trap '' TERM; PATH=/usr/bin:/bin${PATH:+:$PATH}; read -r _ <&3; kill -TERM 0; sleep 5; kill -KILL 0; } </dev/null >/dev/null 2>&1 &",
  'cd -P -- "$1" || exit 125',
  "shift",
  'exec "$@" 3<&-',
].join("\n");

/**
 * Kill the CLI's group on exit to stop MCP grandchildren; `onExit` stops its agent scope for
 * setsid daemons. The CLI keeps working after its pipes close, so a watcher stops the group on
 * EOF from a pipe only this server holds, including when the server crashes. `register` records
 * the CLI before it may run, so a restarted server can reap it if the watcher did not.
 */
export function spawnClaudeProcessGroup(
  options: ClaudeSpawnOptions,
  onExit?: (sigkill: boolean) => void,
  onStderr: (text: string) => void = () => {},
  onStderrClose: () => void = () => {},
  register?: (pid: number) => () => void,
  spawn: LaunchedChild.Spawn = LaunchedChild.spawnNative,
): ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once"> {
  // Relative to the server's cwd, as a native cwd is; the `./` keeps CDPATH out of it.
  const cwd = options.cwd ?? ".";
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      CLAUDE_GROUP_WATCH_SCRIPT,
      "t3-claude",
      cwd.startsWith("/") ? cwd : `./${cwd}`,
      options.command,
      ...options.args,
    ],
    {
      env: options.env,
      signal: options.signal,
      stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let forget: (() => void) | undefined;
  // Always drained, so a chatty CLI never blocks on a full stderr pipe.
  child.stderr?.setEncoding("utf8").on("data", onStderr).once("close", onStderrClose);
  child.once("exit", (_code, signal) => {
    try {
      signalProcessGroup(child.pid ?? 0, "SIGKILL");
    } catch {}
    try {
      forget?.();
    } catch {}
    onExit?.(signal === "SIGKILL");
  });
  const gate = child.stdio[4];
  const release = (pid: number) => {
    if (gate === null || gate === undefined || !("end" in gate)) return;
    try {
      forget = register?.(pid);
      gate.on("error", () => child.kill("SIGKILL"));
      gate.end("ready\n");
    } catch (cause) {
      child.kill("SIGKILL");
      gate.destroy();
      throw cause;
    }
  };
  if (child.pid !== undefined) release(child.pid);
  else {
    // A launched child has its pid once it has started; until then the gate holds it.
    child.once("spawn", () => {
      try {
        release(child.pid ?? 0);
      } catch {}
    });
  }
  // Node's typings make stdin and stdout nullable once stdio has a fourth entry; both are pipes.
  return child as ClaudeSpawnedProcess & Pick<NodeChildProcess.ChildProcess, "pid" | "once">;
}

interface ClaudeProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly startTimeSeconds: number;
  readonly startTimeMicros?: number;
}

const isClaudeProcessRow = Schema.is(
  Schema.Struct({
    pid: Schema.Int,
    ppid: Schema.Int,
    pgid: Schema.Int,
    startTimeSeconds: Schema.Int,
  }),
);

/** Parses the C-locale, UTC output of `ps -A -o pid=,ppid=,pgid=,lstart=`. */
function parseClaudeProcessTable(table: string): ReadonlyArray<ClaudeProcessRow> {
  return table.split("\n").flatMap((line) => {
    const [pid, ppid, pgid, ...started] = line.trim().split(/\s+/);
    const start = DateTime.make(started.join(" ") + " GMT");
    if (Option.isNone(start)) return [];
    const row = {
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      startTimeSeconds: DateTime.toEpochSeconds(start.value),
    };
    return isClaudeProcessRow(row) ? [row] : [];
  });
}

// A job leading its own group takes the processes it started since with it.
function killClaudeDescendant(row: ClaudeProcessRow) {
  try {
    if (row.pgid === row.pid) signalProcessGroup(row.pid, "SIGKILL");
    else process.kill(row.pid, "SIGKILL");
  } catch {}
}

const MACOS_APP_BUNDLE_EXECUTABLE = /^\/(?:.+\/)?[^/]+\.app\/Contents\/MacOS\/.+/i;

function parseMarkedMacOsPsPids(psEnvOutput: string, marker: string): ReadonlySet<number> {
  return new Set(
    psEnvOutput.split("\n").flatMap((line) => {
      const [pid, ...words] = line.trim().split(/\s+/);
      return words.includes(marker) ? [Number(pid)] : [];
    }),
  );
}

function parsePsExecutablePaths(psCommOutput: string): ReadonlyMap<number, string> {
  const executables = new Map<number, string>();
  for (const line of psCommOutput.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line.trimEnd());
    if (match) executables.set(Number(match[1]), match[2]!);
  }
  return executables;
}

function findProcessRootInTable(
  row: ClaudeProcessRow,
  byPid: ReadonlyMap<number, ClaudeProcessRow>,
): ClaudeProcessRow {
  let current = row;
  const seen = new Set<number>([current.pid]);
  while (current.ppid !== 1) {
    const parent = byPid.get(current.ppid);
    if (parent === undefined || seen.has(parent.pid)) break;
    seen.add(parent.pid);
    current = parent;
  }
  return current;
}

/**
 * Selects macOS processes carrying `marker` in `ps -E` output, except LaunchServices-launched
 * `.app` bundles (`ppid === 1` with an executable under `.app/Contents/MacOS/`) and their
 * descendants in `rows`. A launchd root whose executable is unknown is spared too.
 */
export function selectMarkedMacOsDescendants(
  rows: ReadonlyArray<ClaudeProcessRow>,
  psEnvOutput: string,
  marker: string,
  readExecutables: (pids: ReadonlyArray<number>) => Effect.Effect<string>,
): Effect.Effect<ReadonlyArray<ClaudeProcessRow>> {
  const marked = parseMarkedMacOsPsPids(psEnvOutput, marker);
  const byPid = new Map(rows.map((row) => [row.pid, row] as const));
  const candidates = rows.flatMap((row) =>
    marked.has(row.pid) ? [{ row, root: findProcessRootInTable(row, byPid) }] : [],
  );
  const launchdRoots = new Set(
    candidates.flatMap(({ root }) => (root.ppid === 1 ? [root.pid] : [])),
  );
  if (launchdRoots.size === 0) return Effect.succeed(candidates.map(({ row }) => row));
  // `comm` is the executable path, never argv, so a CLI job passing a `.app` path is still stopped.
  return readExecutables([...launchdRoots]).pipe(
    Effect.map((psCommOutput) => {
      const executables = parsePsExecutablePaths(psCommOutput);
      return candidates.flatMap(({ row, root }) => {
        if (root.ppid !== 1) return [row];
        const executable = executables.get(root.pid);
        return executable === undefined || MACOS_APP_BUNDLE_EXECUTABLE.test(executable)
          ? []
          : [row];
      });
    }),
  );
}

function indexClaudeProcessTable(rows: ReadonlyArray<ClaudeProcessRow>) {
  return {
    byPid: new Map(rows.map((row) => [row.pid, row] as const)),
    children: Map.groupBy(rows, (row) => row.ppid),
  };
}

type ClaudeProcessTable = ReturnType<typeof indexClaudeProcessTable>;

function claudeDescendants(
  { children }: ClaudeProcessTable,
  rootPids: ReadonlyArray<number>,
): ReadonlyArray<ClaudeProcessRow> {
  const found: Array<ClaudeProcessRow> = [];
  const seen = new Set<number>(rootPids);
  const pending = [...rootPids];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    for (const child of children.get(parent) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      found.push(child);
      pending.push(child.pid);
    }
  }
  return found;
}

/** What one CLI started, validated by pid and start time on every successful read. */
function makeClaudeDescendantTracker(cliPid: number) {
  const tracked = new Map<number, ClaudeProcessRow>();
  // Gateway commands are siblings of the CLI. Include their children even if a helper
  // clears its environment and loses the CLI marker.
  const commands = new Set<number>();
  let cliStartSeconds: number | undefined;
  const record = (table: ClaudeProcessTable, cliRunning: boolean) => {
    // An empty table means the read failed. Keep the previous observations for a later read.
    if (table.byPid.size === 0) return;
    if (cliRunning) cliStartSeconds ??= table.byPid.get(cliPid)?.startTimeSeconds;
    const roots = cliRunning ? [cliPid, ...commands] : [...commands];
    for (const [pid, row] of tracked) {
      const current = table.byPid.get(pid);
      if (
        current?.startTimeSeconds === row.startTimeSeconds &&
        (current.startTimeMicros === undefined ||
          row.startTimeMicros === undefined ||
          current.startTimeMicros === row.startTimeMicros)
      ) {
        roots.push(pid);
        // Preserve the finer identity across an intervening ps fallback.
        tracked.set(
          pid,
          current.startTimeMicros === undefined && row.startTimeMicros !== undefined
            ? { ...current, startTimeMicros: row.startTimeMicros }
            : current,
        );
      } else tracked.delete(pid);
    }
    for (const row of claudeDescendants(table, roots)) tracked.set(row.pid, row);
  };
  return {
    tracked: tracked as ReadonlyMap<number, ClaudeProcessRow>,
    commands,
    record,
    /** Processes the table lists that started no earlier than the CLI, other than its tree. */
    startedSince: (table: ClaudeProcessTable) =>
      cliStartSeconds === undefined
        ? []
        : [...table.byPid.values()].filter(
            (row) =>
              row.pid !== cliPid &&
              !tracked.has(row.pid) &&
              row.startTimeSeconds >= cliStartSeconds!,
          ),
  };
}

/**
 * Process table reads for every working CLI. A poll reads the table once for all of them, so the
 * `ps` cost does not grow with open sessions. Jobs start only while a CLI works, so an idle CLI is
 * left out of polls; its turn ends with one last read.
 */
export function makeClaudeDescendantPoll(
  readProcessTable: Effect.Effect<ReadonlyArray<ClaudeProcessRow>>,
) {
  const live = new Set<ReturnType<typeof makeClaudeDescendantTracker>>();
  // Polls, session closes and exits read one at a time, so each table is newer than all recorded,
  // and a pid and start time it no longer lists never run again.
  const reading = Semaphore.makeUnsafe(1);
  const indexedTable = readProcessTable.pipe(Effect.map(indexClaudeProcessTable));
  const read = <A>(apply: (table: ClaudeProcessTable) => A) =>
    reading.withPermits(1)(indexedTable.pipe(Effect.map(apply)));
  return {
    // A table read before a CLI started may list an older process under its pid, so a poll records
    // only into the CLIs working when its read began.
    poll: Effect.suspend(() =>
      live.size === 0
        ? Effect.void
        : reading
            .withPermits(1)(
              Effect.suspend(() => {
                const working = [...live];
                return indexedTable.pipe(
                  Effect.map((rows) => {
                    for (const tracker of working)
                      if (live.has(tracker)) tracker.record(rows, true);
                  }),
                );
              }),
            )
            .pipe(
              Effect.withSpan("ClaudeAgentSdkQueryRunner.trackDescendants", {
                attributes: routineSpan,
              }),
            ),
    ),
    track: (cliPid: number) => {
      const tracker = makeClaudeDescendantTracker(cliPid);
      let exited = false;
      const refresh = read((rows) => void tracker.record(rows, !exited));
      const retire = () => {
        exited = true;
        live.delete(tracker);
      };
      return {
        tracked: tracker.tracked,
        commands: tracker.commands,
        refresh,
        /** Polls this CLI from now until its turn settles. */
        work: () => {
          if (!exited) live.add(tracker);
        },
        settle: Effect.suspend(() => {
          live.delete(tracker);
          return exited ? Effect.void : refresh;
        }),
        /**
         * Reads the table after the CLI exited: what it left that is still the same process, and
         * what else started since the CLI did, which a job that left its tree may be among.
         */
        retire,
        leftovers: Effect.sync(retire).pipe(
          Effect.andThen(
            read((rows) => {
              tracker.record(rows, false);
              return rows.byPid.size === 0
                ? { tracked: [], startedSince: [] }
                : {
                    tracked: [...tracker.tracked.values()],
                    startedSince: tracker.startedSince(rows),
                  };
            }),
          ),
        ),
      };
    },
    hasLive: () => live.size > 0,
  };
}

const CLAUDE_CODE_PRESET_TOOLS = {
  type: "preset",
  preset: "claude_code",
} satisfies NonNullable<ClaudeQueryOptions["tools"]>;

export type ClaudeAgentSdkQueryToolList = ReadonlyArray<string>;
export interface ClaudeAgentSdkQueryPresetTools {
  readonly type: "preset";
  readonly preset: "claude_code";
}
export type ClaudeAgentSdkQueryTools = ClaudeAgentSdkQueryToolList | ClaudeAgentSdkQueryPresetTools;

export const CLAUDE_READ_ONLY_ALLOWED_TOOLS = ["Read", "Glob", "Grep"] as const;

function claudeAgentSdkQueryToolsForSdk(
  tools: ClaudeAgentSdkQueryTools,
): NonNullable<ClaudeQueryOptions["tools"]> {
  if (isClaudeAgentSdkQueryToolList(tools)) {
    return [...tools];
  }
  return { type: tools.type, preset: tools.preset };
}

function isClaudeAgentSdkQueryToolList(
  tools: ClaudeAgentSdkQueryTools,
): tools is ClaudeAgentSdkQueryToolList {
  return Array.isArray(tools);
}

type ClaudeQueryStreamExit = Exit.Exit<void, ClaudeAgentSdkQueryRunnerError>;

export class ClaudeCodeRootRefusalError extends Schema.TaggedError<ClaudeCodeRootRefusalError>()(
  "ClaudeCodeRootRefusalError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Claude Code exited before it started: ${CLAUDE_ROOT_REFUSAL}`;
  }
}

export class ClaudeConversationNotFoundError extends Schema.TaggedError<ClaudeConversationNotFoundError>()(
  "ClaudeConversationNotFoundError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Claude Code could not find this conversation to resume. Send the message again to continue in a new Claude session with this thread's history.";
  }
}

export class ClaudeCodeStartupExitError extends Schema.TaggedError<ClaudeCodeStartupExitError>()(
  "ClaudeCodeStartupExitError",
  {
    status: Schema.String,
    guidance: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `${this.status} before it started. ${this.guidance}`;
  }
}

/** `failure.ts` reads `resetAt` and reports this error as a usage limit. */
export class ClaudeCodeLaunchQuotaError extends Schema.TaggedError<ClaudeCodeLaunchQuotaError>()(
  "ClaudeCodeLaunchQuotaError",
  {
    resetAt: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Claude Code did not start because its launch command reported that no usage is left. Try again after the limit resets.";
  }
}

class ClaudeMcpRegistrationTimeoutError extends Schema.TaggedError<ClaudeMcpRegistrationTimeoutError>()(
  "ClaudeMcpRegistrationTimeoutError",
  { phase: Schema.Literals(["initialize", "setMcpServers"]) },
) {
  override get message(): string {
    return this.phase === "initialize"
      ? "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs."
      : "Claude timed out while registering its MCP tools. Retry the turn; if it keeps failing, check Claude and the server logs.";
  }
}

const CLAUDE_REPLACEMENT_REASONS = {
  model: "this model change",
  reasoning: "this thinking or effort change",
  plan: "switching Plan mode on or off",
  permissions: "a change of permission mode",
  account: "a change of GitHub account",
  connection: "reconnecting Claude to T3 Code's tools",
  tools: "a change to MCP servers or skills",
  restart: "restarting Claude for this message",
};

export class ClaudeBackgroundWorkBlocksQueryReplacementError extends Schema.TaggedError<ClaudeBackgroundWorkBlocksQueryReplacementError>()(
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  {
    reason: Schema.Literals([
      "model",
      "reasoning",
      "plan",
      "permissions",
      "account",
      "connection",
      "tools",
      "restart",
    ]).pipe(Schema.withConstructorDefault(Effect.succeed("restart" as const))),
  },
) {
  override get message(): string {
    return `Claude has background or scheduled work that ${CLAUDE_REPLACEMENT_REASONS[this.reason]} would cancel. Wait for it to finish, or press Stop, then send the message again.`;
  }
}

export class ClaudeAppendSystemPromptFileError extends Schema.TaggedError<ClaudeAppendSystemPromptFileError>()(
  "ClaudeAppendSystemPromptFileError",
  {
    path: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Claude could not read the --append-system-prompt-file launch argument at ${this.path}. Fix the path in the Claude launch arguments, then send the message again.`;
  }
}

export class ClaudeAppendSystemPromptMissingValueError extends Schema.TaggedError<ClaudeAppendSystemPromptMissingValueError>()(
  "ClaudeAppendSystemPromptMissingValueError",
  { flag: Schema.Literals(["--append-system-prompt", "--append-system-prompt-file"]) },
) {
  override get message(): string {
    return `The ${this.flag} launch argument has no ${this.flag === "--append-system-prompt" ? "text" : "file path"}. Add it after the flag in the Claude launch arguments, then send the message again.`;
  }
}

const isClaudeAgentSdkQueryRunnerError = Schema.is(ClaudeAgentSdkQueryRunnerError);

const isClaudeConversationNotFound = (cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>) => {
  const error = Cause.squash(cause);
  return (
    isClaudeAgentSdkQueryRunnerError(error) &&
    Predicate.isTagged(error.cause, "ClaudeConversationNotFoundError")
  );
};
const isClaudeMcpRegistrationTimeoutError = Schema.is(ClaudeMcpRegistrationTimeoutError);
const isProviderAdapterRuntimeRequestResponseError = Schema.is(
  ProviderAdapter.ProviderAdapterRuntimeRequestResponseError,
);
const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterRollbackThreadError = Schema.is(
  ProviderAdapter.ProviderAdapterRollbackThreadError,
);

function queryRunnerError(cause: unknown, method: string): ClaudeAgentSdkQueryRunnerError {
  return isClaudeAgentSdkQueryRunnerError(cause)
    ? cause
    : new ClaudeAgentSdkQueryRunnerError({ cause, method });
}

const CLAUDE_PROCESS_EXIT_ERROR_CLASSES: ReadonlySet<unknown> = new Set([
  "process_killed_by_signal",
  "process_exited_nonzero",
]);

function claudeStartupFailure(message: SDKMessage): string | undefined {
  if (
    message.type !== "result" ||
    message.subtype === "success" ||
    message.startup_failure_reason === undefined ||
    CLAUDE_UNREQUESTED_STARTUP_RESULTS.has(message.startup_failure_reason)
  ) {
    return undefined;
  }
  const reason = resultUserFacingError(message);
  if (!reason) return undefined;
  if (message.startup_failure_reason === "proxy_invalid") {
    // Older Claude Code versions, 2.1.326 among them, quote the proxy value here, password included.
    const setting = /^Invalid proxy URL in (\w+):/.exec(reason)?.[1] ?? "The proxy setting";
    return `${setting} is not a valid proxy URL. Set it to a complete URL, such as http://proxy.example.com:8080, and percent-encode special characters in the user name or password.`;
  }
  return makeProviderFailure({ message: reason }).message;
}

// The SDK's exit Error appends Claude's stderr tail to `message`; `telemetryMessage` omits it.
function claudeProcessExit(
  sdkError: unknown,
): { readonly status: string; readonly code: string } | undefined {
  if (typeof sdkError !== "object" || sdkError === null) return undefined;
  const { errorClass, telemetryMessage } = sdkError as Record<string, unknown>;
  return typeof errorClass === "string" &&
    CLAUDE_PROCESS_EXIT_ERROR_CLASSES.has(errorClass) &&
    typeof telemetryMessage === "string"
    ? { status: telemetryMessage, code: errorClass }
    : undefined;
}

/** The quota refusal in a launch command's stderr, with the soonest reset still ahead of `now`. */
function claudeLaunchQuotaRefusal(
  stderr: string,
  now: DateTime.Utc,
): { readonly resetAt: string | null } | undefined {
  if (!CLAUDE_LAUNCH_QUOTA_REFUSAL.test(stderr)) return undefined;
  const resets = Array.from(stderr.matchAll(CLAUDE_LAUNCH_QUOTA_RESET), ([, reset]) =>
    Date.parse(reset!),
  ).filter((reset) => reset > DateTime.toEpochMillis(now));
  if (resets.length > 0) {
    return { resetAt: DateTime.formatIso(DateTime.makeUnsafe(Math.min(...resets))) };
  }
  // Waiting does not fix a login, so an undated refusal that asks for one stays a process exit.
  return CLAUDE_LAUNCH_SIGN_IN_NEEDED.test(stderr) ? undefined : { resetAt: null };
}

function claudeProcessExitFailure(
  cause: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
): { readonly message: string; readonly code: string } | undefined {
  const error = Cause.squash(cause);
  const exit = claudeProcessExit(isClaudeAgentSdkQueryRunnerError(error) ? error.cause : error);
  return exit === undefined ? undefined : { message: `${exit.status}.`, code: exit.code };
}

function closeClaudeQuery(queryRuntime: ClaudeQuery) {
  return Effect.try({
    try: () => queryRuntime.close(),
    catch: (cause) => queryRunnerError(cause, "close"),
  });
}

// SDK 0.3.316 types `mcp_call` and `list_permission_rules` but has no Query method for them; its own readMcpResource sends control requests this way.
async function sendClaudeControlRequest(
  queryRuntime: ClaudeQuery,
  request: {
    readonly subtype:
      | "cancel_async_message"
      | "mcp_call"
      | "list_permission_rules"
      | "rename_session"
      | "mcp_authenticate"
      | "mcp_oauth_callback_url";
    readonly [key: string]: unknown;
  },
): Promise<unknown> {
  const send: unknown = Reflect.get(queryRuntime, "request");
  if (typeof send !== "function") {
    throw new Error(`This Claude Agent SDK cannot send ${request.subtype}.`);
  }
  const reply: unknown = await Reflect.apply(send, queryRuntime, [request]);
  return Predicate.isObject(reply) ? reply.response : undefined;
}

const decodeClaudeMcpAuthenticateReply = Schema.decodeUnknownEffect(
  Schema.Struct({
    authUrl: Schema.optional(Schema.String),
    requiresUserAction: Schema.optional(Schema.Boolean),
  }),
);

const ClaudePermissionRules = Schema.Struct({
  state: Schema.Struct({
    rules: Schema.Array(
      Schema.Struct({
        behavior: Schema.Literals(["allow", "deny", "ask"]),
        rule: Schema.String,
        notInEffect: Schema.optional(Schema.Boolean),
      }),
    ),
    errors: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
});
const decodeClaudePermissionRules = Schema.decodeUnknownEffect(ClaudePermissionRules);

// Without these, tools carry no `_meta.ui` and a model-shaped result would reach the app.
const CLAUDE_MCP_APP_CAPABILITIES = [
  "mcp_tool_ui_meta_v1",
  "mcp_read_resource_v1",
  "mcp_call_result_not_for_model_v1",
] as const;
// Captured inline, unlike Codex's shared app-server: a slow read delays only this session's stream, and only this long.
const CLAUDE_MCP_APP_CAPTURE_TIMEOUT = "20 seconds";

function claudeSupportsMcpApps(capabilities: ReadonlySet<string>): boolean {
  return CLAUDE_MCP_APP_CAPABILITIES.every((capability) => capabilities.has(capability));
}

// Claude Code routes `mcp__a__b__tool` to server `a` even when `a__b` is connected, so either prefix is ambiguous.
function claudeMcpServerPrefixOverlaps(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
  server: string,
): boolean {
  const prefix = claudeMcpToolPrefix(server);
  return statuses.some((status) => {
    if (status.name === server) return false;
    const other = claudeMcpToolPrefix(status.name);
    return other.startsWith(prefix) || prefix.startsWith(other);
  });
}

function findClaudeMcpTool(
  statuses: ReadonlyArray<ClaudeMcpServerStatus>,
  toolName: string,
):
  | { readonly server: string; readonly tool: NonNullable<ClaudeMcpServerStatus["tools"]>[number] }
  | undefined {
  const matches = statuses.flatMap((status) => {
    if (status.status !== "connected") return [];
    const prefix = claudeMcpToolPrefix(status.name);
    if (!toolName.startsWith(prefix)) return [];
    return (status.tools ?? [])
      .filter((tool) => `${prefix}${claudeMcpToolNamePart(tool.name)}` === toolName)
      .map((tool) => ({ server: status.name, tool }));
  });
  const [match, ...others] = matches;
  return match === undefined ||
    others.length > 0 ||
    claudeMcpServerPrefixOverlaps(statuses, match.server)
    ? undefined
    : match;
}

// Only this adapter writes app references. Claude's normalised tool names cannot tie one in raw MCP output to its server.
function withoutForgedMcpApp(output: ClaudeNativeToolOutput): ClaudeNativeToolOutput {
  const value = claudeNativeToolOutputValue(output);
  return compactDynamicToolOutput(value)?.[MCP_APP_OUTPUT_KEY] === undefined
    ? output
    : { type: "structured_tool_use_result", value: { result: value } };
}

/**
 * Ignores case, as Claude does for `mcp__plugin_*_` rules. Not a regex: a `.*` per `*` backtracks
 * exponentially on a near miss.
 */
function matchesClaudeWildcard(rulePattern: string, name: string): boolean {
  const value = name.toLowerCase();
  const pattern = rulePattern.toLowerCase();
  const [first = "", ...rest] = pattern.split("*");
  const last = rest.pop();
  if (last === undefined) return pattern === value;
  if (!value.startsWith(first)) return false;
  let from = first.length;
  for (const segment of rest) {
    const at = value.indexOf(segment, from);
    if (at === -1) return false;
    from = at + segment.length;
  }
  return value.length - last.length >= from && value.endsWith(last);
}

/**
 * The patterns a tool's `__<tool>` part must match for this rule to cover it on a server whose name is
 * unknown but holds no `__`. A `*` in the rule's server part may also reach into the tool part.
 */
function claudeRuleToolPatterns(
  rule: string,
  otherServers: ReadonlySet<string>,
): ReadonlyArray<string> {
  if (!rule.startsWith("mcp__")) {
    const wildcardAt = rule.indexOf("*");
    return wildcardAt !== -1 && "mcp__".startsWith(rule.slice(0, wildcardAt)) ? ["*"] : [];
  }
  const name = rule.slice("mcp__".length);
  const toolAt = name.indexOf("__");
  const server = toolAt === -1 ? name : name.slice(0, toolAt);
  const wildcardAt = server.lastIndexOf("*");
  if (wildcardAt === -1) {
    if (otherServers.has(server)) return [];
    // Under an alias, Claude also reads `mcp__alias__a` as covering the tool `a__b`.
    return toolAt === -1 ? ["*"] : [name.slice(toolAt), `${name.slice(toolAt)}__*`];
  }
  return [name.slice(wildcardAt), ...(toolAt === -1 ? [] : [name.slice(toolAt)])];
}

/**
 * Whether the rules may cover a tool of this server. Claude matches a tool's full name, then again under
 * server aliases T3 can't list. An alias has no `__` and keeps the tool part, so a rule is ruled out only
 * by its tool part or by naming another listed server. A false match only refuses a card's call, or asks first.
 */
function claudeRulesMayCoverMcpTool(input: {
  readonly rules: ReadonlyArray<ClaudePermissionRule>;
  readonly behaviors: ReadonlyArray<ClaudePermissionRule["behavior"]>;
  readonly statuses: ReadonlyArray<ClaudeMcpServerStatus>;
  readonly server: string;
}): (tool: string) => boolean {
  const prefix = claudeMcpToolPrefix(input.server);
  const config = input.statuses.find((status) => status.name === input.server)?.config;
  // Another server's name can equal an alias: this server's URL host (`mcp_example_com`), or one ending in a hash.
  const hostAlias =
    config !== undefined && "url" in config && URL.canParse(config.url)
      ? claudeMcpToolNamePart(new URL(config.url).hostname.replace(/\.$/, ""))
      : undefined;
  const otherServers = new Set(
    (config === undefined ? [] : input.statuses)
      .filter((status) => status.name !== input.server)
      .map((status) => claudeMcpToolPrefix(status.name).slice("mcp__".length, -"__".length))
      .filter((name) => name !== hostAlias && !/-[0-9a-f]{8,}$/.test(name)),
  );
  const rules = input.rules
    .filter((entry) => input.behaviors.includes(entry.behavior) && entry.notInEffect !== true)
    .map((entry) => entry.rule.split("(", 1)[0] ?? entry.rule)
    .map((name) => ({ name, toolPatterns: claudeRuleToolPatterns(name, otherServers) }));
  return (tool) => {
    const toolPart = `__${claudeMcpToolNamePart(tool)}`;
    const fullName = claudeMcpToolName(input.server, tool);
    return rules.some(
      ({ name, toolPatterns }) =>
        `${name}__` === prefix ||
        matchesClaudeWildcard(name, fullName) ||
        toolPatterns.some((pattern) => matchesClaudeWildcard(pattern, toolPart)),
    );
  };
}

/**
 * Claude reports `annotations` as `readOnly`/`destructive`/`openWorld`; apps expect MCP's `*Hint` names.
 * Card calls skip Claude's permission check, so `readOnlyHint`, which skips T3's prompt, needs readable
 * rules with no ask or deny rule that may cover the tool.
 */
function claudeMcpToolForApps(
  tool: NonNullable<ClaudeMcpServerStatus["tools"]>[number],
  rulesMayCover: (tool: string) => boolean,
) {
  const annotations = tool.annotations ?? {};
  const readOnlyHint =
    annotations.readOnly !== true || !rulesMayCover(tool.name) ? annotations.readOnly : undefined;
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    // The CLI reports no input schemas; apps require one in `hostContext.toolInfo.tool`.
    inputSchema: { type: "object" },
    ...(tool._meta === undefined ? {} : { _meta: tool._meta }),
    annotations: {
      ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
      ...(annotations.destructive === undefined
        ? {}
        : { destructiveHint: annotations.destructive }),
      ...(annotations.openWorld === undefined ? {} : { openWorldHint: annotations.openWorld }),
    },
  };
}

/** Claude reports images as Messages API `source` blocks; MCP apps accept only `{ data, mimeType }`. */
function claudeMcpContentBlock(block: unknown): unknown {
  const image = Predicate.hasProperty(block, "source") ? readToolOutputImage(block) : null;
  return image?.data === undefined ? block : { type: "image", ...image };
}

/** A model-turn MCP `tool_use_result` flattens text `content` to a string; app calls return MCP's raw `CallToolResult`. */
function claudeMcpCallToolResult(value: unknown): ProviderAdapter.ProviderAdapterMcpCallToolResult {
  const record = Predicate.isObject(value) && !Array.isArray(value) ? value : undefined;
  const content = record === undefined ? value : record.content;
  return {
    content:
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? content.map(claudeMcpContentBlock)
          : [],
    ...(record?.structuredContent === undefined
      ? {}
      : { structuredContent: record.structuredContent }),
    ...(record?.isError === true ? { isError: true } : {}),
    ...(record?._meta === undefined ? {} : { _meta: record._meta }),
  };
}

// Iterate Query itself: the raw generator's return() queues behind a pending CLI read and deadlocks interruption.
export function claudeQueryMessages(queryRuntime: ClaudeQuery): AsyncIterable<SDKMessage, void> {
  return { [Symbol.asyncIterator]: () => queryRuntime };
}

export interface ClaudeAgentSdkLoggedQueryOptions {
  readonly model: ClaudeAgentSdkQueryOptions["model"];
  readonly tools: ClaudeAgentSdkQueryOptions["tools"];
  readonly permissionMode: ClaudeAgentSdkQueryOptions["permissionMode"];
  readonly sessionId?: string;
  readonly resume?: string;
  readonly resumeSessionAt?: ClaudeAgentSdkQueryOptions["resumeSessionAt"];
  readonly cwd?: ClaudeAgentSdkQueryOptions["cwd"];
  readonly allowedTools?: ClaudeAgentSdkQueryOptions["allowedTools"];
  readonly disallowedTools?: ClaudeAgentSdkQueryOptions["disallowedTools"];
  readonly settingKeys?: ReadonlyArray<string>;
  readonly effort?: ClaudeAgentSdkQueryOptions["effort"];
  readonly includePartialMessages?: true;
  readonly pathToClaudeCodeExecutable?: ClaudeAgentSdkQueryOptions["pathToClaudeCodeExecutable"];
  readonly hasExtraArgs?: true;
  readonly allowDangerouslySkipPermissions?: true;
  readonly hasCanUseTool?: true;
  readonly hasEnvironment?: true;
  readonly hasMcpServers?: true;
}

export type ClaudeAgentSdkProtocolLogEvent =
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.open";
        readonly options: ClaudeAgentSdkLoggedQueryOptions;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "prompt.offer";
        readonly message: SDKUserMessage;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_model";
        readonly model: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.apply_flag_settings";
        readonly settings: ClaudeFlagSettings;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.set_permission_mode";
        readonly mode: PermissionMode;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.rename_session";
        readonly title: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.stop_task";
        readonly taskId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.background_tasks";
        readonly toolUseId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.interrupt";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "query.close";
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.fork";
        readonly sessionId: string;
        readonly options: ForkSessionOptions;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "session.forked";
        readonly sessionId: string;
      };
    }
  | {
      readonly direction: "outgoing";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.lookup";
        readonly sessionId: string;
        readonly agentId: string;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: {
        readonly type: "subagent.found";
        readonly toolUseId: string | null;
      };
    }
  | {
      readonly direction: "incoming";
      readonly stage: "decoded";
      readonly payload: SDKMessage;
    };

export type ClaudeAgentSdkProtocolLogger = (
  event: ClaudeAgentSdkProtocolLogEvent,
) => Effect.Effect<void>;

export function loggedClaudeQueryOptions(
  options: ClaudeAgentSdkQueryOptions,
): ClaudeAgentSdkLoggedQueryOptions {
  return {
    model: options.model,
    tools: options.tools,
    permissionMode: options.permissionMode,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.resume === undefined ? {} : { resume: options.resume }),
    ...(options.resumeSessionAt === undefined ? {} : { resumeSessionAt: options.resumeSessionAt }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.allowedTools === undefined ? {} : { allowedTools: options.allowedTools }),
    ...(options.disallowedTools === undefined ? {} : { disallowedTools: options.disallowedTools }),
    // Settings can carry the user's --settings values, such as an env block with credentials.
    ...(typeof options.settings === "object" && options.settings !== null
      ? { settingKeys: Object.keys(options.settings) }
      : {}),
    ...(options.effort === undefined ? {} : { effort: options.effort }),
    ...(options.includePartialMessages === true ? { includePartialMessages: true } : {}),
    ...(options.pathToClaudeCodeExecutable === undefined
      ? {}
      : { pathToClaudeCodeExecutable: options.pathToClaudeCodeExecutable }),
    ...(options.extraArgs === undefined ? {} : { hasExtraArgs: true }),
    ...(options.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(options.canUseTool === undefined ? {} : { hasCanUseTool: true }),
    ...(options.env === undefined ? {} : { hasEnvironment: true }),
    ...(options.mcpServers === undefined ? {} : { hasMcpServers: true }),
  };
}

function makeClaudeAgentSdkProtocolLogger(input: {
  readonly nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger | undefined;
  readonly threadId: ThreadId;
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
}): ClaudeAgentSdkProtocolLogger | undefined {
  const { nativeEventLogger } = input;
  if (nativeEventLogger === undefined) {
    return undefined;
  }

  return (event) => {
    if (!shouldPersistProviderEvent("native", event)) return Effect.void;
    return nativeEventLogger
      .write(
        {
          provider: CLAUDE_PROVIDER,
          protocol: CLAUDE_AGENT_SDK_QUERY_PROTOCOL,
          kind: "protocol",
          providerSessionId: input.providerSessionId,
          event: boundProviderEventForLogging(event),
        },
        input.threadId,
      )
      .pipe(Effect.ignore);
  };
}

const encodeClaudeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeClaudeHistoryFork = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ sessionId: Schema.String, headMessageId: Schema.optionalKey(Schema.String) }),
  ),
);

const decodeClaudeHistoryMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        uuid: Schema.String,
        isQueuedCommand: Schema.optional(Schema.Unknown),
        message: Schema.Struct({ content: Schema.Unknown, model: Schema.optional(Schema.Unknown) }),
      }),
    ),
  ),
);

const decodeClaudeSubagentMessages = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        type: Schema.String,
        parent_tool_use_id: Schema.NullOr(Schema.String),
        message: Schema.Unknown,
      }),
    ),
  ),
);

interface ClaudeHistoryMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand?: unknown;
  readonly message: { readonly content: unknown; readonly model?: unknown };
}

// The placeholder reply the CLI records for a failed request.
function claudeHistoryEndsOnFailedRequest(messages: ReadonlyArray<ClaudeHistoryMessage>): boolean {
  const last = messages.at(-1);
  return last?.type === "assistant" && last.message.model === "<synthetic>";
}

// Claude's interactive reply-on-resume removes native abort rows before querying the saved history.
function claudeMessagesBeforeTrailingAborts(messages: ReadonlyArray<ClaudeHistoryMessage>): number {
  let end = messages.length;
  let toolInterrupted = false;
  while (end > 0) {
    const message = messages[end - 1]!;
    const content = message.message.content;
    const blocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
    if (message.type !== "user" || !Array.isArray(blocks) || blocks.length === 0) break;
    const stop = blocks.every(
      (block: unknown) =>
        Predicate.isObject(block) &&
        block.type === "text" &&
        (block.text === "[Request interrupted by user]" ||
          block.text === "[Request interrupted by user for tool use]"),
    );
    if (stop) {
      toolInterrupted ||= blocks.some(
        (block: unknown) =>
          Predicate.isObject(block) && block.text === "[Request interrupted by user for tool use]",
      );
      end--;
      continue;
    }
    if (
      toolInterrupted &&
      blocks.every(
        (block: unknown) =>
          Predicate.isObject(block) &&
          block.type === "tool_result" &&
          block.is_error === true &&
          typeof block.content === "string" &&
          block.content.startsWith("The user doesn't want to proceed with this tool use."),
      )
    ) {
      end--;
      continue;
    }
    break;
  }
  return end;
}

// Claude Code's own resume prompt. An empty one leaves the request ending on the cut reply, which
// models without prefill reject; Claude Code then turns tool search off for the session.
const CLAUDE_RESUME_PROMPT = "Continue from where you left off.";

export function claudeResumeSessionAt(
  messages: ReadonlyArray<ClaudeHistoryMessage>,
): string | undefined {
  let end = claudeMessagesBeforeTrailingAborts(messages);
  if (end === messages.length) return undefined;
  // A steer taken mid-turn is stored only as a queued_command attachment, so the CLI cannot resume at it.
  while (end > 0 && messages[end - 1]!.isQueuedCommand === true) end--;
  return messages[end - 1]?.uuid;
}

// Each folder checked alone costs an event loop turn, and there is one folder per checkout. A hung
// check holds a libuv worker, but these are all in the home Claude has to read to start at all.
const CLAUDE_PROJECT_SCAN_CONCURRENCY = 64;

// Claude usually names a project's folder after its cwd, but hashes long paths and resolves links,
// and a thread that moved left its files elsewhere. So the other folders still need a look.
const claudeProjectFolder = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

function claudeProjectsOwnFirst(projects: ReadonlyArray<string>, cwd: string) {
  const ownProject = claudeProjectFolder(cwd);
  return [
    projects.filter((project) => project === ownProject),
    projects.filter((project) => project !== ownProject),
  ];
}

// A complete emitted message resets the scan, so earlier lines cannot change the answer.
const CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES = 16 * 1024;
// A single transcript line can exceed 100 KB.
const CLAUDE_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
// A long terminal exchange pushes that message out of the tail; one wider read looks for it.
const CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES = 32 * 1024 * 1024;

/** Whether a live process missed messages a terminal `claude --resume` appended to its session.
 * Anchors on the last message the process emitted; Claude flushes the file after streaming, so
 * an emitted message can be missing from it. Lines with no anchor before them prove nothing:
 * they can all predate the process, so the answer is undefined. */
function claudeTranscriptHasUnseenMessages(
  lines: ReadonlyArray<string>,
  emittedUuids: ReadonlySet<string>,
): boolean | undefined {
  let anchored = false;
  let unseen: Array<ClaudeHistoryMessage> = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const uuid = field(entry, "uuid");
    if (typeof uuid !== "string" || !isClaudeTranscriptConversationLine(entry)) continue;
    if (emittedUuids.has(uuid)) {
      anchored = true;
      unseen = [];
      continue;
    }
    if (
      field(entry, "isSidechain") === true ||
      field(entry, "isMeta") === true ||
      field(entry, "isCompactSummary") === true ||
      // Claude writes a background task's notice itself, and streams no message for it.
      field(field(entry, "origin"), "kind") === "task-notification"
    ) {
      continue;
    }
    unseen.push({ type: entry.type, uuid, message: { content: entry.message.content } });
  }
  return anchored ? claudeMessagesBeforeTrailingAborts(unseen) > 0 : undefined;
}

const claudeConfigDirOf = (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
) => path.resolve(environment.CLAUDE_CONFIG_DIR ?? path.join(homeDirectory, ".claude"));

// The SDK reads CLAUDE_CONFIG_DIR from process.env. Read other Claude homes in the history
// worker so concurrent providers keep the server's environment.
const sharesServerClaudeHome = Effect.fnUntraced(function* (
  path: Path.Path,
  environment: NodeJS.ProcessEnv,
) {
  const homeDirectory = yield* HostProcess.HomeDirectory;
  return (
    claudeConfigDirOf(path, environment, homeDirectory) ===
    claudeConfigDirOf(path, yield* HostProcess.Environment, homeDirectory)
  );
});

const runClaudeWorker = Effect.fn("runClaudeWorker")(function* (input: {
  readonly method: "forkSession" | "getSessionMessages" | "getSubagentMessages";
  readonly sessionId: string;
  readonly options?:
    | ForkSessionOptions
    | (GetSubagentMessagesOptions & { readonly agentId: string });
  readonly environment: NodeJS.ProcessEnv;
  readonly timeout?: Duration.Input;
}) {
  const path = yield* Path.Path;
  const fromSource = import.meta.url.endsWith(".ts");
  // A single executable hosts the worker itself; it has no sibling script.
  const workerArguments = (yield* HostProcess.IsExecutable)
    ? ["__claude-history"]
    : [
        ...(fromSource ? ["--experimental-strip-types"] : []),
        yield* path.fromFileUrl(
          new URL(
            fromSource ? "../../claude-history-worker.ts" : "./claude-history-worker.mjs",
            import.meta.url,
          ),
        ),
      ];
  const executablePath = yield* HostProcess.ExecutablePath;
  const result = yield* spawnAndCollect(
    executablePath,
    ChildProcess.make(
      executablePath,
      [...workerArguments, input.method, input.sessionId, encodeClaudeJson(input.options ?? {})],
      {
        env: {
          ...input.environment,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
    ),
    // Complete session histories have no status-probe size limit; stderr stays bounded.
    input.method === "forkSession" ? undefined : { maxStdoutBytes: Number.POSITIVE_INFINITY },
  ).pipe(Effect.timeout(input.timeout ?? "30 seconds"));
  if (result.code !== 0) {
    return yield* new ClaudeAgentSdkQueryRunnerError({
      method: input.method,
      cause: result.stderr.trim() || `Claude history worker exited with code ${result.code}.`,
    });
  }
  return result.stdout;
});

const forkClaudeSessionInWorker = Effect.fn("forkClaudeSessionInWorker")(function* (
  input: ClaudeAgentSdkSessionForkInput,
) {
  return yield* runClaudeWorker({ ...input, method: "forkSession" }).pipe(
    Effect.flatMap(decodeClaudeHistoryFork),
  );
});

const CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING = "CLAUDE_SDK_CAN_USE_TOOL_SHADOWED";

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. T3 installs
// canUseTool in every mode on purpose (AskUserQuestion, ask rules), so it is per-session noise.
function withoutClaudeCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning;
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args;
    if (typeof options === "object" && options.code === CLAUDE_CAN_USE_TOOL_SHADOWED_WARNING) {
      return;
    }
    return Reflect.apply(emitWarning, this, args);
  } as typeof emitWarning;
  try {
    return run();
  } finally {
    process.emitWarning = emitWarning;
  }
}

export interface ClaudeAgentSdkBindings {
  readonly query?: typeof query;
}

export const makeClaudeQueryRunner = (
  sdk: ClaudeAgentSdkBindings = {},
): Effect.Effect<ClaudeAgentSdkQueryRunnerShape, never, ClaudeQueryRunnerLayerEnv> => {
  const sdkQuery = sdk.query ?? query;
  return Effect.gen(function* () {
    const random = yield* SecureRandom.SecureRandom;
    const fileSystem = yield* FileSystem.FileSystem;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const { native: nativeEventLogger } = yield* ProviderEventLoggers.ProviderEventLoggers;
    const gateway = Option.getOrUndefined(yield* Effect.serviceOption(McpGateway.McpGateway));
    const state = Option.getOrUndefined(yield* Effect.serviceOption(ServerConfig.ServerConfig));
    const settings = Option.getOrUndefined(
      yield* Effect.serviceOption(ServerSettings.ServerSettingsService),
    );
    const catalogDirectory = state && path.join(state.stateDir, "mcp-catalogs");
    const agentScope = yield* AgentScope;
    const providerProcesses = yield* ProviderProcesses.ProviderProcesses;
    const platform = yield* HostProcess.Platform;
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    // On Linux the server's spawner is the process launcher, so the CLI never forks the server.
    const launchChild = platform === "linux" ? LaunchedChild.makeLaunch(spawner) : undefined;
    const hostEnvironment = yield* HostProcess.Environment;
    const portDiscovery = yield* PortScanner.PortDiscovery;
    const processRunner = yield* ProcessRunner.make();
    const psProcessTable = processRunner
      .run({
        command: "ps",
        args: ["-A", "-o", "pid=,ppid=,pgid=,lstart="],
        env: { LC_ALL: "C", TZ: "UTC0" },
        timeout: "5 seconds",
      })
      .pipe(
        Effect.map((result) => (result.code === 0 ? parseClaudeProcessTable(result.stdout) : [])),
        Effect.orElseSucceed(() => []),
      );
    const monitor = Option.getOrUndefined(yield* Effect.serviceOption(NativeTelemetryClient));
    const nativeTable = platform === "darwin" ? monitor?.processIdentities : undefined;
    // Both readers use epoch seconds so a sidecar restart preserves tracked orphans.
    const readProcessTable =
      nativeTable === undefined
        ? psProcessTable
        : nativeTable.pipe(
            Effect.flatMap((rows) => {
              const table: ClaudeProcessRow[] = [];
              for (const { pid, ppid, pgid, startTimeMicros } of rows) {
                if (pgid === undefined || startTimeMicros === undefined) return psProcessTable;
                table.push({
                  pid,
                  ppid,
                  pgid,
                  startTimeSeconds: Math.floor(startTimeMicros / 1_000_000),
                  startTimeMicros,
                });
              }
              return table.length === 0 ? psProcessTable : Effect.succeed(table);
            }),
            Effect.catch(() => psProcessTable),
          );
    // Without an agent scope, a job that left the CLI's group escapes the group kill and is
    // re-parented once the CLI exits. So the CLI's tree is recorded while it runs, and what is
    // still the same process (pid and start time) is stopped after it exits.
    const descendantPoll = makeClaudeDescendantPoll(readProcessTable);
    // One poll serves every CLI. The first tracked CLI starts it; it stops once none is left.
    let polling: Fiber.Fiber<unknown> | undefined;
    const startPolling = () => {
      polling ??= runFork(
        descendantPoll.poll.pipe(
          Effect.repeat({
            schedule: Schedule.spaced(CLAUDE_DESCENDANT_POLL),
            // Cleared in the same step that ends the poll, so the next tracked CLI starts a new one.
            while: () => {
              if (descendantPoll.hasLive()) return true;
              polling = undefined;
              return false;
            },
          }),
        ),
      );
    };
    /** Which rows still carry `marker` (`NAME=value`) in their launch environment. */
    const withMarker = (rows: ReadonlyArray<ClaudeProcessRow>, marker: string) => {
      if (rows.length === 0) return Effect.succeed([]);
      if (platform === "linux") {
        return Effect.forEach(
          rows,
          (row) =>
            fileSystem.readFileString(`/proc/${row.pid}/environ`).pipe(
              Effect.map((environ) => (environ.split("\0").includes(marker) ? [row] : [])),
              Effect.orElseSucceed(() => []),
            ),
          { concurrency: 16 },
        ).pipe(Effect.map((marked) => marked.flat()));
      }
      // macOS `ps -E` appends each process's launch environment to its argv with spaces.
      return processRunner
        .run({
          command: "ps",
          args: ["-E", "-ww", "-o", "pid=,command=", "-p", rows.map((row) => row.pid).join(",")],
          timeout: "5 seconds",
          maxOutputBytes: 8 * 1024 * 1024,
        })
        .pipe(
          Effect.flatMap((result) =>
            selectMarkedMacOsDescendants(rows, result.stdout, marker, (pids) =>
              processRunner
                .run({
                  command: "ps",
                  args: ["-ww", "-o", "pid=,comm=", "-p", pids.join(",")],
                  timeout: "5 seconds",
                })
                // `ps -p` exits 1 when any pid has exited but still lists the rest.
                .pipe(
                  Effect.map((comm) => comm.stdout),
                  Effect.orElseSucceed(() => ""),
                ),
            ),
          ),
          Effect.orElseSucceed(() => []),
        );
    };
    // Rootless containers share helpers (conmon, pasta, aardvark-dns) that outlive the command that
    // started them. Each leads its own group in a user namespace mapping subordinate ids. A job left
    // in a shell's group fails this, as does a sandbox, which maps one id. RootlessKit's variable
    // marks what serves a daemon (dockerd) this CLI started, which is stopped with it.
    const killUnlessContainerHelper = (rows: ReadonlyArray<ClaudeProcessRow>) => {
      const readProc = (file: string) =>
        platform === "linux" && rows.length > 0
          ? fileSystem.readFileString(`/proc/${file}`).pipe(Effect.orElseSucceed(() => ""))
          : Effect.succeed("");
      return Effect.flatMap(readProc("self/uid_map"), (own) =>
        Effect.forEach(
          rows,
          (row) =>
            Effect.map(
              Effect.all([readProc(`${row.pgid}/uid_map`), readProc(`${row.pid}/environ`)]),
              ([map, environ]) => {
                if (
                  map === own ||
                  map.trim().split("\n").length < 2 ||
                  environ.split("\0").some((entry) => entry.startsWith("ROOTLESSKIT_STATE_DIR="))
                )
                  killClaudeDescendant(row);
              },
            ),
          { concurrency: 16, discard: true },
        ),
      );
    };
    const trackDescendants = (cliPid: number, marker: string) => {
      const tracker = descendantPoll.track(cliPid);
      const work = () => {
        tracker.work();
        startPolling();
      };
      work();
      // A detached job (`nohup … &`) can leave the tree before a poll sees it and sit in its dead
      // shell's group, so what started since the CLI is also checked for the CLI's marker.
      const stop = tracker.leftovers.pipe(
        Effect.flatMap(({ tracked, startedSince }) =>
          killUnlessContainerHelper(tracked).pipe(Effect.andThen(withMarker(startedSince, marker))),
        ),
        Effect.flatMap(killUnlessContainerHelper),
      );
      return {
        refresh: tracker.refresh,
        work,
        settle: tracker.settle,
        retire: tracker.retire,
        stop,
        commands: tracker.commands,
      };
    };

    /** Closed CLIs by session. Until it has exited, a CLI can still write its transcript. */
    const closing = new Map<string, Promise<void>>();
    const noteClosing = (sessionId: string, exit: Promise<void>) => {
      closing.set(sessionId, exit);
      void exit.then(() => closing.get(sessionId) === exit && closing.delete(sessionId));
    };

    // The open span below is the tracing boundary for both attempts.
    const openQuery = Effect.fnUntraced(function* (input: ClaudeAgentSdkQueryOpenInput) {
      let sessionId = input.options.resume ?? input.options.sessionId ?? "";
      const lastExit = closing.get(sessionId);
      if (lastExit !== undefined) {
        const exit = yield* Effect.promise(() => lastExit).pipe(Effect.timeoutOption("10 seconds"));
        if (Option.isNone(exit)) {
          if (closing.get(sessionId) === lastExit) closing.delete(sessionId);
          yield* Effect.logWarning("orchestration-v2.claude-exit-timeout", { sessionId });
        }
      }
      const protocolLogger = makeClaudeAgentSdkProtocolLogger({
        nativeEventLogger,
        threadId: input.threadId,
        providerSessionId: input.providerSessionId,
      });
      const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
        protocolLogger === undefined ? Effect.void : protocolLogger(event);
      // A failed open shuts down its queue before retrying, so the old CLI cannot take the prompt.
      const promptQueue = yield* Queue.unbounded<SDKUserMessage>();
      const prompt = Stream.fromQueue(promptQueue).pipe(
        Stream.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Stream.empty : Stream.failCause(cause),
        ),
        Stream.toAsyncIterable,
      );
      // Send MCP credentials over stdin to keep them out of SDK argv and inherited command environments.
      const { mcpServers: originalServers, ...sdkOptions } = input.options;
      // Jobs the agent starts inherit the thread, so port discovery can attribute their servers.
      let resumeSessionAt = sdkOptions.resumeSessionAt;
      let endsOnFailedRequest = false;
      if (input.resume && sdkOptions.resume !== undefined) {
        const messages = yield* runClaudeWorker({
          method: "getSessionMessages",
          sessionId: sdkOptions.resume,
          options: sdkOptions.cwd === undefined ? {} : { dir: sdkOptions.cwd },
          environment: sdkOptions.env ?? hostEnvironment,
        }).pipe(
          Effect.flatMap(decodeClaudeHistoryMessages),
          Effect.mapError((cause) => queryRunnerError(cause, "getSessionMessages")),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
        );
        const boundary =
          resumeSessionAt === undefined
            ? messages.length
            : messages.findIndex((message) => message.uuid === resumeSessionAt) + 1;
        const history = messages.slice(0, boundary);
        endsOnFailedRequest = claudeHistoryEndsOnFailedRequest(history);
        resumeSessionAt = claudeResumeSessionAt(history) ?? resumeSessionAt;
      }
      const queryOptions = {
        ...sdkOptions,
        ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
        env: {
          ...(sdkOptions.env ?? hostEnvironment),
          // The CLI would re-run a failed request by itself, then run the resume prompt as a second turn.
          ...(input.resume && !endsOnFailedRequest
            ? {
                CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
                CLAUDE_CODE_RESUME_REASON: "user_resume",
              }
            : {}),
          [PortScanner.AGENT_THREAD_ENV]: input.threadId,
          [LISTENER_OWNER_ENV]: listenerOwner(input.providerSessionId),
          CLAUDE_CODE_STARTUP_FAILURE_RESULTS: "1",
          // Claude keys task lists by session, so /clear would start an empty one.
          CLAUDE_CODE_TASK_LIST_ID: claudeTaskListId(
            sdkOptions.env ?? hostEnvironment,
            input.threadId,
          ),
        },
      };
      // The SDK can prepend a scope wrapper to native binaries; script entries run through node.
      const binaryPath = queryOptions.pathToClaudeCodeExecutable;
      const launch =
        binaryPath === undefined || CLAUDE_SCRIPT_EXTENSIONS.some((ext) => binaryPath.endsWith(ext))
          ? undefined
          : yield* agentScope.wrap({
              command: binaryPath,
              args: [],
              name: "claude",
              threadId: input.untracked ? undefined : input.threadId,
              env: queryOptions.env,
            });
      const options =
        launch === undefined || launch.args.length === 0
          ? queryOptions
          : {
              ...queryOptions,
              pathToClaudeCodeExecutable: launch.command,
              executableArgs: [...launch.args, ...(queryOptions.executableArgs ?? [])],
            };
      const unit = launch?.unit;
      let startedStdio = false;
      const stopper = createScopeStopper(agentScope, unit);
      const stopScope =
        unit === undefined
          ? undefined
          : (sigkill: boolean) => {
              // Let MCP children handle EOF and SIGINT before stopping the whole scope.
              runFork(stopper.stop(sigkill, startedStdio ? "2 seconds" : undefined));
            };
      // Only a CLI that fails before its first message explains itself on
      // stderr. The root and quota refusals become curated failures; any other
      // stderr can hold private text, so it stays out of turn failures.
      let stderrTail = "";
      let stderrClosed: Promise<void> = Promise.resolve();
      let answered = false;
      let conversationMissing = false;
      let startupFailure: string | undefined;
      const appendStderr = (text: string) => {
        if (answered) return;
        stderrTail = (stderrTail + text).slice(-CLAUDE_STDERR_TAIL_LENGTH);
      };
      let descendants: ReturnType<typeof trackDescendants> | undefined;
      const cliId = NodeCrypto.randomUUID();
      const spawnProcess =
        options.spawnClaudeCodeProcess ??
        ((spawnOptions: ClaudeSpawnOptions) => {
          if (platform !== "win32") {
            // Node can report "exit" before it has read the stderr the CLI wrote.
            let stderrDone = () => {};
            stderrClosed = new Promise((resolve) => (stderrDone = resolve));
            const child = spawnClaudeProcessGroup(
              unit === undefined
                ? {
                    ...spawnOptions,
                    env: { ...spawnOptions.env, [CLAUDE_CLI_MARKER_ENV]: cliId },
                  }
                : spawnOptions,
              stopScope,
              appendStderr,
              stderrDone,
              providerProcesses.register,
              launchChild,
            );
            if (unit !== undefined) {
              const hold = (pid: number) => runFork(agentScope.hold(unit, pid));
              if (child.pid !== undefined) hold(child.pid);
              else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
            } else {
              const track = (pid: number) => {
                const unregister = agentScope.processes?.register(
                  pid,
                  "claude",
                  input.untracked ? undefined : input.threadId,
                );
                if (unregister) child.once("exit", unregister);
                const tracker = trackDescendants(pid, `${CLAUDE_CLI_MARKER_ENV}=${cliId}`);
                descendants = tracker;
              };
              if (child.pid !== undefined) track(child.pid);
              else child.once("spawn", () => child.pid !== undefined && track(child.pid));
            }
            return child;
          }
          const child = SpawnWorker.spawnPiped(spawnOptions.command, spawnOptions.args, {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            signal: spawnOptions.signal,
            windowsHide: true,
          });
          if (unit !== undefined && stopScope !== undefined) {
            // The job holds what the CLI starts, including work whose shell has exited.
            const hold = (pid: number) => runFork(agentScope.hold(unit, pid));
            if (child.pid !== undefined) hold(child.pid);
            else child.once("spawn", () => child.pid !== undefined && hold(child.pid));
            child.once("exit", () => stopScope(false));
          }
          child.stderr.setEncoding("utf8").on("data", (chunk: string) => options.stderr?.(chunk));
          return child;
        });
      let spawnedProcess: ClaudeSpawnedProcess | undefined;
      let processExited = false;
      let processExit: Promise<void> | undefined;
      let stopped = false;
      let closed = false;
      const cliPid = () =>
        spawnedProcess && "pid" in spawnedProcess && typeof spawnedProcess.pid === "number"
          ? spawnedProcess.pid
          : undefined;
      const session = input.mcpSession;
      const routes =
        session && gateway && (yield* gateway.stdio(input.threadId, session.providerSessionId));
      const current =
        routes &&
        settings &&
        (yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined)));
      const stdio =
        routes && session && catalogDirectory && current && originalServers
          ? yield* prepareClaudeStdio({
              session,
              options: { ...queryOptions, mcpServers: originalServers },
              cliMarker: platform !== "win32" ? cliId : undefined,
              routes,
              directory: catalogDirectory,
              unit,
              spawn: launchChild,
              track: (pid) => {
                startedStdio = true;
                if (unit && platform === "win32") runFork(agentScope.hold(unit, pid));
                const unregister = agentScope.processes?.register(pid, "claude", input.threadId);
                descendants?.commands.add(pid);
                return () => {
                  descendants?.commands.delete(pid);
                  unregister?.();
                };
              },
              pid: cliPid,
              unscoped: (pid) => {
                const cli = cliPid();
                if (!cli || processExited) return;
                const tracker = (descendants ??= trackDescendants(
                  cli,
                  `${CLAUDE_CLI_MARKER_ENV}=${cliId}`,
                ));
                tracker.commands.add(pid);
                return () => tracker.commands.delete(pid);
              },
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            )
          : undefined;
      const mcpServers = stdio?.servers ?? originalServers;
      // --sdk-url forces even initialize delivery onto argv, including credentials.
      const background =
        input.retryMcpInBackground &&
        !Object.hasOwn(options.extraArgs ?? {}, "sdk-url") &&
        !options.executableArgs?.some((arg) => arg.startsWith("--sdk-url"))
          ? Object.entries(mcpServers ?? {}).filter(
              ([name]) => name !== CLAUDE_T3_MCP_SERVER && input.retryMcpInBackground?.(name),
            )
          : [];
      const closeStdio = Effect.sync(() => stdio?.close());
      const spawnClaudeCodeProcess = (spawnOptions: ClaudeSpawnOptions) => {
        const child = spawnProcess(spawnOptions);
        spawnedProcess = child;
        if (stdio) {
          child.once("error", stdio.close);
        }
        // A spawn that fails emits only "error".
        const releaseAgent = portDiscovery.trackAgent();
        child.on("error", releaseAgent);
        processExited = child.exitCode !== null || child.signalCode != null;
        let resolveProcessExit: (() => void) | undefined;
        processExit = new Promise<void>((resolve) => {
          if (processExited) resolve();
          else resolveProcessExit = resolve;
          // Without a pid it never started. An abort emits "error" too, and "exit" follows.
          child.once("error", () => cliPid() === undefined && resolve());
        });
        // Keep exit cleanup in one listener so the SDK's own exit listeners stay within Node's default limit.
        child.once("exit", () => {
          try {
            if (descendants) {
              // Stop polling the dead CLI's pid immediately, but give MCP helpers time to exit.
              descendants.retire();
              const stop = descendants.stop;
              runFork(startedStdio ? Effect.delay(stop, "2 seconds") : stop);
            }
          } catch {}
          try {
            stdio?.close();
          } catch {}
          try {
            releaseAgent();
          } catch {}
          if (resolveProcessExit) {
            processExited = true;
            resolveProcessExit();
          }
        });
        return child;
      };
      const queryRuntime = yield* Effect.uninterruptibleMask((restore) =>
        Effect.try({
          try: () =>
            withoutClaudeCanUseToolShadowedWarning(() =>
              sdkQuery({
                prompt,
                options: {
                  ...options,
                  ...(background.length > 0 && {
                    mcpServersDelivery: "initialize" as const,
                    mcpServers: Object.fromEntries(background),
                    // Use Claude's five-second startup wait as on resume. A positive
                    // STARTUP_WAIT_MS also delays each live message while a server is pending.
                    env: {
                      MCP_CONNECTION_NONBLOCKING: "0",
                      CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0",
                      ...options.env,
                    },
                  }),
                  spawnClaudeCodeProcess,
                },
              }),
            ),
          catch: (cause) => queryRunnerError(cause, "query"),
        }).pipe(
          Effect.tap((queryRuntime) =>
            restore(
              Effect.gen(function* () {
                if (mcpServers !== undefined) {
                  const timedOut = (phase: ClaudeMcpRegistrationTimeoutError["phase"]) => () =>
                    Effect.logWarning("orchestration-v2.claude-mcp-registration-timeout", {
                      threadId: input.threadId,
                      providerSessionId: input.providerSessionId,
                      phase,
                    }).pipe(
                      Effect.andThen(
                        Effect.fail(
                          queryRunnerError(new ClaudeMcpRegistrationTimeoutError({ phase }), phase),
                        ),
                      ),
                    );
                  // The SDK leaves query() boot unbounded, and it takes about a minute on a host
                  // with CPUs 12x oversubscribed, so it gets its own, longer deadline.
                  const initialized = yield* Effect.promise(() =>
                    queryRuntime.initializationResult().catch(() => undefined),
                  ).pipe(
                    Effect.timeoutOrElse({
                      duration: CLAUDE_BOOT_TIMEOUT,
                      orElse: timedOut("initialize"),
                    }),
                  );
                  const onStartupPhase = input.onStartupPhase ?? (() => Effect.void);
                  yield* onStartupPhase("mcp");
                  const foreground = { ...mcpServers };
                  if (initialized?.mcp_servers_applied) {
                    for (const [name] of background) delete foreground[name];
                  } else if (background.length) {
                    // A wrapper or downgrade can replace the CLI without changing its path.
                    input.forgetMcpTimeouts?.();
                  }
                  // Errors and mcp_status can echo headers; log only server names.
                  const failed = yield* Effect.tryPromise({
                    try: () => queryRuntime.setMcpServers(foreground),
                    catch: (cause) => queryRunnerError(cause, "setMcpServers"),
                  }).pipe(
                    Effect.map((result) => Object.keys(result.errors)),
                    Effect.orElseSucceed(() => Object.keys(foreground)),
                    Effect.timeoutOrElse({
                      duration: CLAUDE_MCP_REGISTRATION_TIMEOUT,
                      orElse: timedOut("setMcpServers"),
                    }),
                    // A timed-out registration reopens the CLI, which boots before it registers again.
                    Effect.ensuring(Effect.suspend(() => onStartupPhase(undefined))),
                  );
                  if (failed.length > 0) {
                    yield* Effect.logWarning("orchestration-v2.claude-mcp-servers-unavailable", {
                      threadId: input.threadId,
                      servers: failed,
                    });
                  }
                }
                yield* logProtocolEvent({
                  direction: "outgoing",
                  stage: "decoded",
                  payload: {
                    type: "query.open",
                    options: loggedClaudeQueryOptions(input.options),
                  },
                });
              }),
            ).pipe(
              Effect.onError(() =>
                Effect.sync(stopper.beginTeardown).pipe(
                  Effect.andThen(Queue.shutdown(promptQueue)),
                  // SDK disposal can return before process exit; await the owned child's exit before retrying.
                  Effect.andThen(
                    Effect.tryPromise({
                      try: async () => {
                        if (spawnedProcess !== undefined && !processExited) {
                          spawnedProcess.kill("SIGKILL");
                        }
                        await processExit;
                      },
                      catch: (cause) => queryRunnerError(cause, "close"),
                    }).pipe(Effect.timeout("10 seconds")),
                  ),
                  Effect.ensuring(
                    Effect.tryPromise({
                      try: () => queryRuntime[Symbol.asyncDispose](),
                      catch: (cause) => queryRunnerError(cause, "close"),
                    }).pipe(Effect.orDie),
                  ),
                  Effect.orDie,
                ),
              ),
            ),
          ),
          Effect.onError(() => closeStdio),
        ),
      );

      const streamMarkers = new WeakMap<object, () => void>();
      const failedStdio = () =>
        Array.from(routes?.values() ?? []).flatMap((route) => (route.failed() ? [route.name] : []));
      return {
        ...(stdio && { failedStdio, lostStdioRoute: stdio.lostStdioRoute }),
        retriedMcpServers: background.map(([name]) => name),
        messages: Stream.fromAsyncIterable(
          claudeQueryMessages(queryRuntime),
          (cause) => cause,
        ).pipe(
          Stream.filter((message) => {
            const caughtUp = streamMarkers.get(message);
            caughtUp?.();
            startupFailure ??= claudeStartupFailure(message);
            return startupFailure === undefined && caughtUp === undefined;
          }),
          Stream.catch((cause) =>
            Stream.fromEffect(
              Effect.gen(function* () {
                if (!answered) {
                  yield* Effect.promise(() => stderrClosed).pipe(
                    Effect.timeoutOption(CLAUDE_STDERR_DRAIN_TIMEOUT),
                  );
                }
                const refusedRoot = !answered && stderrTail.includes(CLAUDE_ROOT_REFUSAL);
                const startupExit =
                  startupFailure !== undefined
                    ? { status: "Claude Code exited" }
                    : answered
                      ? undefined
                      : claudeProcessExit(cause);
                if (startupExit !== undefined) {
                  // The turn failure omits this output, so the log is the only place it is kept.
                  yield* Effect.logWarning("orchestration-v2.claude-startup-exit", {
                    threadId: input.threadId,
                    status: startupExit.status,
                    stderr: stderrTail,
                  });
                }
                const quotaRefusal =
                  startupFailure === undefined &&
                  !answered &&
                  claudeProcessExit(cause)?.code === "process_exited_nonzero"
                    ? claudeLaunchQuotaRefusal(stderrTail, yield* DateTime.now)
                    : undefined;
                return yield* queryRunnerError(
                  refusedRoot
                    ? new ClaudeCodeRootRefusalError({ cause })
                    : conversationMissing ||
                        (!answered && stderrTail.includes(CLAUDE_CONVERSATION_NOT_FOUND))
                      ? new ClaudeConversationNotFoundError({ cause })
                      : quotaRefusal !== undefined
                        ? new ClaudeCodeLaunchQuotaError({ ...quotaRefusal, cause })
                        : startupExit !== undefined
                          ? new ClaudeCodeStartupExitError({
                              status: startupExit.status,
                              guidance: providerProcessExitGuidance(
                                `${stderrTail}\n${startupFailure ?? ""}`,
                                startupFailure,
                              ),
                              cause,
                            })
                          : cause,
                  "fromAsyncIterable",
                );
              }),
            ),
          ),
          Stream.tap((message) =>
            Effect.sync(() => {
              answered = true;
              // `/clear` starts a new session in the same CLI.
              if (message.type === "system" && message.subtype === "init")
                sessionId = message.session_id || sessionId;
              if (isClaudeConversationNotFoundResult(message)) {
                conversationMissing = true;
              }
            }),
          ),
          // The result waits for the turn's last tree read, so a session closed on it keeps that job.
          Stream.tap((message) =>
            descendants === undefined
              ? Effect.void
              : message.type === "result"
                ? descendants.settle
                : message.type === "assistant"
                  ? Effect.sync(descendants.work)
                  : Effect.void,
          ),
          Stream.tap((message) =>
            logProtocolEvent({
              direction: "incoming",
              stage: "decoded",
              payload: message,
            }),
          ),
        ),
        offer: (message, onQueued) =>
          Effect.uninterruptibleMask((restore) =>
            restore(Queue.offer(promptQueue, message)).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  descendants?.work();
                  onQueued?.();
                }),
              ),
            ),
          ).pipe(
            Effect.asVoid,
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "prompt.offer",
                  message,
                },
              }),
            ),
          ),
        setModel: (model) =>
          Effect.tryPromise({
            try: () => queryRuntime.setModel(model),
            catch: (cause) => queryRunnerError(cause, "setModel"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.set_model",
                  model,
                },
              }),
            ),
          ),
        applyFlagSettings: (settings) =>
          Effect.tryPromise({
            try: () => queryRuntime.applyFlagSettings(settings),
            catch: (cause) => queryRunnerError(cause, "applyFlagSettings"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.apply_flag_settings",
                  settings,
                },
              }),
            ),
          ),
        setPermissionMode: (mode) =>
          Effect.tryPromise({
            try: () => queryRuntime.setPermissionMode(mode),
            catch: (cause) => queryRunnerError(cause, "setPermissionMode"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.set_permission_mode",
                  mode,
                },
              }),
            ),
          ),
        renameSession: (title) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "rename_session",
                title,
                source: "host",
              }),
            catch: (cause) => queryRunnerError(cause, "renameSession"),
          }).pipe(
            Effect.asVoid,
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: {
                  type: "query.rename_session",
                  title,
                },
              }),
            ),
          ),
        stopTask: (taskId) =>
          Effect.tryPromise({
            try: () => queryRuntime.stopTask(taskId),
            catch: (cause) => queryRunnerError(cause, "stopTask"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "query.stop_task", taskId },
              }),
            ),
          ),
        backgroundTasks: (toolUseId) =>
          Effect.tryPromise({
            try: () => queryRuntime.backgroundTasks(toolUseId),
            catch: (cause) => queryRunnerError(cause, "backgroundTasks"),
          }).pipe(
            Effect.tap(() =>
              logProtocolEvent({
                direction: "outgoing",
                stage: "decoded",
                payload: { type: "query.background_tasks", toolUseId },
              }),
            ),
          ),
        withdrawPrompt: (uuid) =>
          Effect.tryPromise({
            try: async () => {
              const reply = await sendClaudeControlRequest(queryRuntime, {
                subtype: "cancel_async_message",
                message_uuid: uuid,
              });
              const cancelled = Predicate.isObject(reply) ? reply.cancelled : undefined;
              if (cancelled !== false) return cancelled === true;
              // Claude reports a start before it refuses, but the SDK queues that report and not
              // the reply. A marker in the same queue comes out after it is handled.
              const marker = {};
              const caughtUp = new Promise<void>((done) => streamMarkers.set(marker, done));
              const queue: object = Reflect.get(queryRuntime, "inputStream");
              Reflect.apply(Reflect.get(queue, "enqueue"), queue, [marker]);
              await caughtUp;
              return true;
            },
            catch: (cause) => queryRunnerError(cause, "withdrawPrompt"),
          }),
        hasListeningServer: portDiscovery.hasAgentServerForThreads(new Set([input.threadId])),
        mcpServerStatus: Effect.tryPromise({
          try: async () => {
            const statuses = await queryRuntime.mcpServerStatus();
            // Claude can still reach the HTTP route after the underlying command failed to start.
            if (!stdio) return statuses;
            const failed = failedStdio();
            return statuses.map((status) =>
              failed.includes(status.name) ? { ...status, status: "failed" as const } : status,
            );
          },
          catch: (cause) => queryRunnerError(cause, "mcpServerStatus"),
        }),
        readMcpResource: ({ server, uri }) =>
          Effect.tryPromise({
            try: () => queryRuntime.readMcpResource(server, uri),
            catch: (cause) => queryRunnerError(cause, "readMcpResource"),
          }),
        mcpAuthenticate: (server) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_authenticate",
                serverName: server,
              }),
            catch: (cause) => queryRunnerError(cause, "mcpAuthenticate"),
          }).pipe(
            Effect.flatMap(decodeClaudeMcpAuthenticateReply),
            Effect.map((reply) =>
              reply.requiresUserAction === true && reply.authUrl !== undefined
                ? reply.authUrl
                : null,
            ),
            Effect.mapError((cause) => queryRunnerError(cause, "mcpAuthenticate")),
          ),
        mcpSubmitOAuthCallbackUrl: ({ server, callbackUrl }) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_oauth_callback_url",
                serverName: server,
                callbackUrl,
              }),
            catch: (cause) => queryRunnerError(cause, "mcpSubmitOAuthCallbackUrl"),
          }).pipe(Effect.asVoid),
        reconnectMcpServer: Effect.fn("ClaudeAdapter.reconnectMcpServer")(function* (
          server: string,
        ) {
          for (const route of routes?.values() ?? []) {
            if (route.name === server) yield* route.reconnect;
          }
          return yield* Effect.tryPromise({
            try: () => queryRuntime.reconnectMcpServer(server),
            catch: (cause) => queryRunnerError(cause, "reconnectMcpServer"),
          });
        }),
        callMcpTool: (call) =>
          Effect.tryPromise({
            try: () =>
              sendClaudeControlRequest(queryRuntime, {
                subtype: "mcp_call",
                tool: call.tool,
                arguments: call.arguments,
                result_not_for_model: true,
              }),
            catch: (cause) => queryRunnerError(cause, "callMcpTool"),
          }),
        // Claude reports this once, at startup. A configured API key outranks the token, but the key
        // saved by a Console login does not.
        usesOAuthToken: Effect.tryPromise({
          try: async () => {
            const { tokenSource, apiKeySource } = (await queryRuntime.initializationResult())
              .account;
            return (
              tokenSource === "CLAUDE_CODE_OAUTH_TOKEN" &&
              (!apiKeySource || apiKeySource === "/login managed key")
            );
          },
          catch: (cause) => queryRunnerError(cause, "initializationResult"),
        }).pipe(Effect.orElseSucceed(() => false)),
        // getSettings exists at runtime but is missing from the SDK's Query type. Only let
        // T3 prepare a paid summary after disabling Claude's own precompute for this query.
        claimBackgroundCompaction: yield* Effect.cached(
          Effect.tryPromise({
            try: async () => {
              const { getSettings } = queryRuntime as {
                getSettings?: () => Promise<{ effective: ClaudeSdkSettings }>;
              };
              if (!getSettings) return false;
              const { effective } = await getSettings.call(queryRuntime);
              if (effective.precomputeCompactionEnabled === false) return false;
              await queryRuntime.applyFlagSettings({ precomputeCompactionEnabled: false });
              return (
                (await getSettings.call(queryRuntime)).effective.precomputeCompactionEnabled ===
                false
              );
            },
            catch: (cause) => queryRunnerError(cause, "getSettings"),
          }).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => false),
          ),
        ),
        // The summary answers from the last response and local estimates, without API calls.
        autoCompactThreshold: Effect.tryPromise({
          try: () => queryRuntime.getContextUsage({ detail: "summary" }),
          catch: (cause) => queryRunnerError(cause, "getContextUsage"),
        }).pipe(
          Effect.map((usage) =>
            usage.isAutoCompactEnabled ? usage.autoCompactThreshold : undefined,
          ),
        ),
        listPermissionRules: Effect.tryPromise({
          try: () => sendClaudeControlRequest(queryRuntime, { subtype: "list_permission_rules" }),
          catch: (cause) => queryRunnerError(cause, "listPermissionRules"),
        }).pipe(
          Effect.flatMap(decodeClaudePermissionRules),
          // A settings file Claude couldn't parse was skipped, so its rules are missing from the list.
          Effect.filterOrFail(
            ({ state }) => (state.errors ?? []).length === 0,
            ({ state }) => new Error(`Claude skipped ${state.errors?.length} settings file(s)`),
          ),
          Effect.map(({ state }) => state.rules),
          Effect.mapError((cause) => queryRunnerError(cause, "listPermissionRules")),
        ),
        interrupt: Effect.tryPromise({
          try: () => {
            stopped = true;
            return queryRuntime.interrupt();
          },
          catch: (cause) => queryRunnerError(cause, "interrupt"),
        }).pipe(
          // Rejected, so the CLI goes on and a later close is no Stop.
          Effect.tapError(() => Effect.sync(() => (stopped = false))),
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.interrupt",
              },
            }),
          ),
        ),
        // A job started since the last poll is recorded before the CLI is told to exit.
        close: Effect.suspend(() => {
          stopper.beginTeardown();
          // A Stop waits for its own CLI, and a forced Stop gives it up. The first close decides,
          // because the SDK then rejects every interrupt.
          if (processExit && sessionId && !stopped && !closed) noteClosing(sessionId, processExit);
          closed = true;
          return processExited || descendants === undefined ? Effect.void : descendants.refresh;
        }).pipe(
          Effect.andThen(Queue.shutdown(promptQueue)),
          Effect.andThen(closeStdio),
          Effect.andThen(closeClaudeQuery(queryRuntime)),
          Effect.tap(() =>
            logProtocolEvent({
              direction: "outgoing",
              stage: "decoded",
              payload: {
                type: "query.close",
              },
            }),
          ),
        ),
        exited: Effect.promise(() => processExit ?? Promise.resolve()),
      } satisfies ClaudeAgentSdkQuerySession;
    });

    const readSubagentMessages = Effect.fnUntraced(function* (
      input: ClaudeAgentSdkSubagentLookupInput,
      limit?: number,
    ) {
      const options = {
        ...(input.dir === null ? {} : { dir: input.dir }),
        ...(limit === undefined ? {} : { limit }),
      };
      if (yield* sharesServerClaudeHome(path, input.environment)) {
        return yield* Effect.tryPromise({
          try: () => getSubagentMessages(input.sessionId, input.agentId, options),
          catch: (cause) => queryRunnerError(cause, "getSubagentMessages"),
        });
      }
      return yield* runClaudeWorker({
        method: "getSubagentMessages",
        sessionId: input.sessionId,
        options: { ...options, agentId: input.agentId },
        environment: input.environment,
      }).pipe(
        Effect.flatMap(decodeClaudeSubagentMessages),
        Effect.mapError((cause) => queryRunnerError(cause, "getSubagentMessages")),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Path.Path, path),
      );
    });

    return ClaudeAgentSdkQueryRunner.of({
      allocateSessionId: random.uuidV4(),
      open: Effect.fn("ClaudeAgentSdkQueryRunner.open")(function* (
        input: ClaudeAgentSdkQueryOpenInput,
      ) {
        // A fresh ID may already have a transcript, so a fresh session retries under a new ID;
        // the adapter adopts it from the init message, as it does after /clear.
        const reopen = Effect.fnUntraced(function* (retry: ClaudeAgentSdkQueryOpenInput) {
          const { resume, ...options } = retry.options;
          if (resume !== undefined) return yield* openQuery(retry);
          const sessionId = yield* random.uuidV4();
          return yield* openQuery({ ...retry, options: { ...options, sessionId } });
        });
        const servers = input.options.mcpServers ?? {};
        const userServers = Object.keys(servers).filter((name) => name !== CLAUDE_T3_MCP_SERVER);
        // Claude answers no request while it retries one server's connect, so which server
        // held registration twice is unknown; the last reopen keeps only T3's own server.
        const withoutUserServers = reopen({
          ...input,
          mcpSession: undefined,
          options: {
            ...input.options,
            mcpServers: Object.fromEntries(
              Object.entries(servers).filter(([name]) => name === CLAUDE_T3_MCP_SERVER),
            ),
          },
        }).pipe(
          Effect.map((session): ClaudeAgentSdkQuerySession => ({
            ...session,
            unavailableMcpServers: userServers,
          })),
        );
        return yield* openQuery(input).pipe(
          Effect.catchIf(
            (error) => isClaudeMcpRegistrationTimeoutError(error.cause),
            () =>
              reopen(input).pipe(
                Effect.catchIf(
                  (error) =>
                    userServers.length > 0 &&
                    isClaudeMcpRegistrationTimeoutError(error.cause) &&
                    error.cause.phase === "setMcpServers",
                  () => withoutUserServers,
                ),
              ),
          ),
        );
      }),
      forkSession: Effect.fn("ClaudeAgentSdkQueryRunner.forkSession")(function* (
        input: ClaudeAgentSdkSessionForkInput,
      ) {
        const protocolLogger = makeClaudeAgentSdkProtocolLogger({
          nativeEventLogger,
          threadId: input.threadId,
          providerSessionId: input.providerSessionId,
        });
        const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
          protocolLogger === undefined ? Effect.void : protocolLogger(event);
        yield* logProtocolEvent({
          direction: "outgoing",
          stage: "decoded",
          payload: {
            type: "session.fork",
            sessionId: input.sessionId,
            options: input.options,
          },
        });
        // The SDK reads the whole transcript, hundreds of MB in long sessions, so it runs in
        // the history worker for every Claude home.
        const result = yield* forkClaudeSessionInWorker(input).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Path.Path, path),
          Effect.mapError((cause) => queryRunnerError(cause, "forkSession")),
        );
        yield* logProtocolEvent({
          direction: "incoming",
          stage: "decoded",
          payload: {
            type: "session.forked",
            sessionId: result.sessionId,
          },
        });
        return result;
      }),
      subagentLaunchToolUseId: Effect.fn("ClaudeAgentSdkQueryRunner.subagentLaunchToolUseId")(
        function* (input: ClaudeAgentSdkSubagentLookupInput) {
          const protocolLogger = makeClaudeAgentSdkProtocolLogger({
            nativeEventLogger,
            threadId: input.threadId,
            providerSessionId: input.providerSessionId,
          });
          const logProtocolEvent = (event: ClaudeAgentSdkProtocolLogEvent) =>
            protocolLogger === undefined ? Effect.void : protocolLogger(event);
          yield* logProtocolEvent({
            direction: "outgoing",
            stage: "decoded",
            payload: {
              type: "subagent.lookup",
              sessionId: input.sessionId,
              agentId: input.agentId,
            },
          });
          const messages = yield* readSubagentMessages(input, 1);
          const toolUseId = messages[0]?.parent_tool_use_id ?? null;
          yield* logProtocolEvent({
            direction: "incoming",
            stage: "decoded",
            payload: { type: "subagent.found", toolUseId },
          });
          return toolUseId;
        },
      ),
      subagentModel: Effect.fn("ClaudeAgentSdkQueryRunner.subagentModel")(function* (
        input: ClaudeAgentSdkSubagentLookupInput,
      ) {
        const messages = yield* readSubagentMessages(input);
        return (
          messages
            .toReversed()
            .flatMap((message) =>
              message.type === "assistant" ? [text(field(message.message, "model"))] : [],
            )
            .find((model) => model !== undefined) ?? null
        );
      }),
      assertComplete: Effect.void,
    });
  });
};

export const makeLayerQueryRunner = (sdk: ClaudeAgentSdkBindings = {}) =>
  Layer.effect(ClaudeAgentSdkQueryRunner, makeClaudeQueryRunner(sdk));

/** Thinking requires a new process. Clearing effort also requires one to reload user settings instead of model defaults. */
function canApplyClaudeSelectionLive(
  live: CompiledClaudeModelSelection,
  next: CompiledClaudeModelSelection,
): boolean {
  return (
    live.settings.alwaysThinkingEnabled === next.settings.alwaysThinkingEnabled &&
    (next.effort !== undefined || live.effort === undefined) &&
    live.pinnedAlias === next.pinnedAlias
  );
}

function claudeLiveSelectionFlagSettings(
  selection: CompiledClaudeModelSelection,
): ClaudeFlagSettings {
  return {
    ...(selection.effort === undefined ? {} : { effortLevel: selection.effort as EffortLevel }),
    fastMode: selection.settings.fastMode ?? null,
    ultracode: selection.settings.ultracode ?? null,
  };
}

// A delegated child is its own SDK session, so Claude Code gives it the main-conversation cache
// TTL. When the user sets Claude's subagentPromptCacheTtl, the child follows it like a native
// subagent would. A resumed session's first request otherwise goes out before its MCP servers
// connect, and Claude Code tells the agent they disconnected. Explicit instance values still win.
export function claudeQueryEnvironment(
  environment: NodeJS.ProcessEnv,
  appThread: Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom">,
  subagentPromptCacheTtl: "5m" | "1h" | undefined,
  resume = false,
): NodeJS.ProcessEnv {
  const promptCacheTtl =
    appThread.lineage.relationshipToParent === "subagent" &&
    subagentPromptCacheTtl !== undefined &&
    environment.CLAUDE_CODE_PROMPT_CACHE_TTL === undefined
      ? subagentPromptCacheTtl
      : undefined;
  const blockingMcpConnect = resume && environment.MCP_CONNECTION_NONBLOCKING === undefined;
  // The Artifact tools cost a child about 8k tokens per request, and its parent can publish for it.
  // Windows reads names in any case, so any spelling is the user's choice.
  const withoutArtifacts =
    isDelegatedAppThread(appThread) &&
    !Object.keys(environment).some((name) => name.toUpperCase() === "CLAUDE_CODE_ARTIFACT");
  if (promptCacheTtl === undefined && !blockingMcpConnect && !withoutArtifacts) {
    return environment;
  }
  return {
    ...environment,
    ...(promptCacheTtl === undefined ? {} : { CLAUDE_CODE_PROMPT_CACHE_TTL: promptCacheTtl }),
    ...(blockingMcpConnect ? { MCP_CONNECTION_NONBLOCKING: "0" } : {}),
    ...(withoutArtifacts ? { CLAUDE_CODE_ARTIFACT: "0" } : {}),
  };
}

// Claude Code's auto tool search sends every MCP schema in full while they fit under a share of the
// context window, which T3's tools do on 1M models. auto:0 already means on and auto:100 off.
function claudeToolSearchOverride(value: string | undefined): "true" | undefined {
  if (value === undefined) return undefined;
  if (value === "auto") return "true";
  if (!value.startsWith("auto:")) return undefined;
  const percent = parseClaudeInteger(value.slice("auto:".length));
  // Claude Code treats an unparsable auto:N as auto, and clamps N to 0..100.
  if (Number.isNaN(percent)) return "true";
  const clamped = Math.min(100, Math.max(0, percent));
  return clamped > 0 && clamped < 100 ? "true" : undefined;
}

// Claude Code 2.1.310's integer parsing for auto:N. Scientific notation counts only when it is an
// integer, grouped digits (1_000, 1,000, or 1 000) are joined, and anything else uses parseInt.
const CLAUDE_SCIENTIFIC_INTEGER = /^[+-]?(\d+(\.\d*)?|\.\d+)[eE][+-]?\d+$/;
const CLAUDE_GROUPED_INTEGER = /^[+-]?\d{1,3}([_,\u00A0\u202F ])\d{3}(?:\1\d{3})*$/;
function parseClaudeInteger(text: string): number {
  const value = text.trim();
  if (value.length <= 32 && CLAUDE_SCIENTIFIC_INTEGER.test(value)) {
    const number = Number(value);
    return Number.isInteger(number) ? number : Number.NaN;
  }
  if (value.length <= 32 && CLAUDE_GROUPED_INTEGER.test(value)) {
    return Number.parseInt(value.replace(/[_,\u00A0\u202F ]/g, ""), 10);
  }
  return Number.parseInt(value, 10);
}

const CLAUDE_SLEEP_LITERAL = String.raw`\.?\d[\w.]*`;
const CLAUDE_SLEEP_DURATION = String.raw`(?:${CLAUDE_SLEEP_LITERAL}|\$\(\([\d\s+*/%-]+\)\)|\$\{\w+(?::?[-=]\d[\w.]*)?\}|\$\w+)`;
const CLAUDE_SLEEP_OPERAND = String.raw`(?:${CLAUDE_SLEEP_DURATION}|"${CLAUDE_SLEEP_DURATION}"|'${CLAUDE_SLEEP_LITERAL}')`;
// GNU sleep sums several durations (`sleep 1m 30s`).
const CLAUDE_SLEEP_TIMER_START = new RegExp(
  String.raw`^[ \t\n]*sleep(?:[ \t]+${CLAUDE_SLEEP_OPERAND})+[ \t]*(?:$|;|&&|\n)`,
);
// Bash separates words only with spaces and tabs, so `\s` would read `true\rnpm` as `true`.
const CLAUDE_SLEEP_TIMER_REPORT = /^[ \t]*(?:$|(?:date|echo|printf|true|:)(?:[ \t]|$))/;

// A background command that only sleeps for a finite time, then at most prints the time or a
// note, is a timer the agent set to check back, which Claude wakes it for when it ends. Any other
// step (`sleep 5 && npm run dev`) may never end, so that command is not a timer.
function isClaudeSleepTimer(command: string | undefined): boolean {
  const start = command === undefined ? null : CLAUDE_SLEEP_TIMER_START.exec(command);
  if (command === undefined || start === null) return false;
  const steps = splitClaudeSleepTimerSteps(command.slice(start[0].length));
  return steps !== undefined && steps.every((step) => CLAUDE_SLEEP_TIMER_REPORT.test(step));
}

// Splits at unquoted `;`, `&&` and newlines. Gives up on anything a report never needs that could
// run or hide another command: pipes, `||`, a lone `&`, subshells, heredocs, substitutions, `${…}`,
// `$'…'`, comments, and unbalanced quotes or escapes.
function splitClaudeSleepTimerSteps(tail: string): string[] | undefined {
  const steps: string[] = [];
  let step = "";
  let quote: string | undefined;
  for (let index = 0; index < tail.length; index++) {
    const char = tail[index] ?? "";
    const next = tail[index + 1] ?? "";
    if (quote === "'") {
      if (char === "'") quote = undefined;
      step += char;
      continue;
    }
    if (char === "\\") {
      if (next === "") return undefined;
      step += char + next;
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && "({'\"".includes(next) && next !== "")) return undefined;
    if (quote === '"') {
      if (char === '"') quote = undefined;
      step += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ";" || char === "\n" || (char === "&" && next === "&")) {
      steps.push(step);
      step = "";
      if (char === "&") index++;
      continue;
    } else if (char === "&" ? next !== ">" && tail[index - 1] !== ">" : "|()<#".includes(char)) {
      return undefined;
    }
    step += char;
  }
  if (quote !== undefined) return undefined;
  steps.push(step);
  return steps;
}

const LISTED_BACKGROUND_TASK_IDS_MAX = 256;

// Claude Code defers most MCP tools behind ToolSearch, and the system prompt tells it when
// to reach for t3_background_wait.
const CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS = `
### Waiting

To wait for background work (not dev servers), call \`t3_background_wait\` before your turn ends. If only the user can end it (sign-in), add \`needsUserAction: true\`.
`;

// Claude Code words every `Query.backgroundTasks` move as the user's, and only T3 calls it.
const CLAUDE_BACKGROUND_MOVE_INSTRUCTIONS = `

"Manually backgrounded by user" means T3 Code moved it to deliver a message, not the user.`;

// Claude 5.1+ returns text written before a tool call as a progress update, which the API
// returns only as a summary.
const CLAUDE_SEND_TO_USER_INSTRUCTIONS = `
### Text the user must read mid-turn

Text you write before a tool call may reach the user only as a one-line summary. When the user must read something in full before your turn ends, such as a draft, a code block, or what a question you're about to ask refers to, send it with \`send_to_user\`. Put everything else in your final reply.
`;

// Claude reads a CLAUDE.md that names a missing browser CLI as the user asking for it, and installs it.
const CLAUDE_BROWSER_INSTRUCTIONS = `${T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim()} A browser tool that project docs name but that is not installed is no reason to switch: use preview, and do not install it.`;

// Native subagents start from their task, not this session's system prompt.
const subagentInstructions =
  (additionalContext: string): HookCallback =>
  () =>
    Promise.resolve({
      hookSpecificOutput: {
        hookEventName: "SubagentStart",
        additionalContext,
      },
    });

export function makeClaudeQueryOptions(input: {
  readonly modelSelection: ModelSelection;
  readonly modelCatalog?: ClaudeModelCatalog;
  readonly nativeThreadId: string;
  readonly title?: string;
  readonly resume: boolean;
  readonly resumeSessionAt?: string;
  readonly cwd: string | null;
  /** The thread's other folders: listed in the system prompt and granted as directories. */
  readonly workspace?: ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"];
  readonly attachmentsDir?: string;
  readonly settings?: ClaudeSettings;
  readonly promptSuggestions?: boolean;
  readonly sdkSettings?: string | ClaudeSdkSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly agentFeedback?: AgentFeedbackMode;
  /** The thread's T3 MCP session holds the `preview` capability. */
  readonly browserToolsAvailable?: boolean;
  /** The thread's T3 MCP session holds the `device` capability. */
  readonly deviceToolsAvailable?: boolean;
  readonly homeWidgetsAvailable?: boolean;
  /** A captain only gets T3 Code's tools, and its brief comes with its messages. */
  readonly captain?: boolean;
  /** `hasClaudeManagedMcpConfig`: it already keeps other servers out and forbids the strict flag. */
  readonly managedMcpConfig?: boolean;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly disallowedTools?: ReadonlyArray<string>;
  readonly permissionMode?: PermissionMode;
  readonly canUseTool?: CanUseTool;
  readonly onUserDialog?: ClaudeQueryOptions["onUserDialog"];
  readonly onElicitation?: ClaudeQueryOptions["onElicitation"];
  readonly onStop?: HookCallback;
  readonly onPreToolUse?: HookCallback;
  readonly supportedDialogKinds?: ClaudeQueryOptions["supportedDialogKinds"];
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly appendSystemPromptFileText?: string;
  // Flag settings, because a user's settings.json env beats the process env in Claude Code.
  readonly toolSearchOverride?: "true";
  /**
   * The adapter found Claude in Chrome and no explicit choice, so the process starts with
   * CLAUDE_CODE_ENABLE_CFC=1. Claude Code still lets user and managed settings turn it off.
   */
  readonly claudeInChrome?: boolean;
}): ClaudeAgentSdkQueryOptions {
  const compiledSelection = compileClaudeModelSelection(input.modelSelection, input.modelCatalog);
  const {
    // claudeLaunchArgDirectories reads every --add-dir into additionalDirectories.
    "add-dir": _launchArgAddDir,
    // claudeLaunchArgPluginDirectories reads every --plugin-dir into plugins.
    "plugin-dir": launchArgPluginDir,
    "permission-mode": launchArgPermissionMode,
    "dangerously-skip-permissions": launchArgSkipPermissions,
    "append-system-prompt": launchArgAppendSystemPrompt,
    "append-system-prompt-file": _launchArgAppendSystemPromptFile,
    // The SDK replaces this flag with options.settings, so it arrives read as sdkSettings.
    settings: _launchArgSettings,
    ...extraArgs
  } = input.settings === undefined
    ? {}
    : parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // Claude Code overwrites its CLI append text with the SDK's initialize
  // appendSystemPrompt, so launch-argument text has to travel in that value.
  // The CLI puts file text before inline text and trims one trailing newline.
  const launchAppendSystemPrompt = [
    input.appendSystemPromptFileText?.replace(/\r?\n$/, ""),
    launchArgAppendSystemPrompt,
  ].filter((text): text is string => typeof text === "string" && text.length > 0);
  const requestThinkingSummaries =
    compiledSelection.settings.alwaysThinkingEnabled !== false &&
    extraArgs["thinking-display"] !== "omitted";
  if (requestThinkingSummaries && extraArgs["thinking-display"] === undefined) {
    extraArgs["thinking-display"] = "summarized";
  }
  const pluginDirectories =
    input.settings === undefined || input.captain
      ? []
      : claudeLaunchArgPluginDirectories(input.settings.launchArgs);
  // A bare --plugin-dir still reaches Claude, which reports the missing path.
  if (launchArgPluginDir === null) extraArgs["plugin-dir"] = null;
  // Launch arguments would give a captain back what it goes without.
  if (input.captain) {
    for (const flag of ["tools", "mcp-config", "plugin-dir"]) delete extraArgs[flag];
  }
  const threadIdentity: ClaudeAgentSdkThreadIdentity = input.resume
    ? { resume: input.nativeThreadId }
    : { sessionId: input.nativeThreadId };
  const selectedTools = input.captain ? [] : (input.tools ?? CLAUDE_CODE_PRESET_TOOLS);
  const selectionSettings =
    Object.keys(compiledSelection.settings).length === 0
      ? undefined
      : (compiledSelection.settings as ClaudeSdkSettings);
  const querySettings =
    selectionSettings === undefined
      ? input.sdkSettings
      : typeof input.sdkSettings === "object" && input.sdkSettings !== null
        ? ({ ...input.sdkSettings, ...selectionSettings } as ClaudeSdkSettings)
        : selectionSettings;
  const autoCompactWindow =
    input.settings?.autoCompactWindow === undefined || input.settings.autoCompactWindow.length === 0
      ? undefined
      : input.settings.autoCompactWindow;
  const compactQuerySettings =
    autoCompactWindow === undefined
      ? querySettings
      : ({
          ...(typeof querySettings === "object" && querySettings !== null ? querySettings : {}),
          autoCompactWindow: Number(autoCompactWindow),
        } as ClaudeSdkSettings);
  // Claude Code expands a bare alias to its own model, so a custom model with an alias's name
  // pins the alias to itself.
  const aliasOverrideEnv =
    compiledSelection.pinnedAlias === undefined
      ? undefined
      : {
          [`ANTHROPIC_DEFAULT_${compiledSelection.pinnedAlias.toUpperCase()}_MODEL`]:
            compiledSelection.pinnedAlias,
        };
  // A captain has no ToolSearch tool. Unless the setting is off, Claude tells the fork of a chat
  // that had it that the captain's tools are gone.
  const toolSearchOverride = input.captain ? "false" : input.toolSearchOverride;
  // A settings file path cannot take extra keys, so it goes through unchanged.
  const effectiveQuerySettings =
    (toolSearchOverride === undefined &&
      aliasOverrideEnv === undefined &&
      autoCompactWindow === undefined) ||
    typeof compactQuerySettings === "string"
      ? compactQuerySettings
      : ({
          ...compactQuerySettings,
          env: {
            ...compactQuerySettings?.env,
            ...aliasOverrideEnv,
            // Claude Code ranks this env var above the autoCompactWindow setting.
            ...(autoCompactWindow === undefined
              ? {}
              : { CLAUDE_CODE_AUTO_COMPACT_WINDOW: autoCompactWindow }),
            ...(toolSearchOverride === undefined ? {} : { ENABLE_TOOL_SEARCH: toolSearchOverride }),
          },
        } as ClaudeSdkSettings);
  const browserInstructions =
    input.mcpServers !== undefined && input.browserToolsAvailable === true;
  const deviceInstructions = input.mcpServers !== undefined && input.deviceToolsAvailable === true;
  const environment =
    input.claudeInChrome === true && browserInstructions && input.environment !== undefined
      ? { ...input.environment, CLAUDE_CODE_ENABLE_CFC: "1" }
      : input.captain === true
        ? // Claude finds the account's own servers outside its MCP config.
          { ...input.environment, ENABLE_CLAUDEAI_MCP_SERVERS: "false" }
        : input.environment;
  const agentFeedback = input.mcpServers === undefined ? "off" : (input.agentFeedback ?? "off");
  const options: ClaudeAgentSdkQueryOptions = {
    model: compiledSelection.apiModelId,
    // T3 names threads; a supplied title skips Claude's redundant naming request.
    ...(input.title === undefined ? {} : { title: input.title }),
    tools: claudeAgentSdkQueryToolsForSdk(selectedTools),
    permissionMode:
      (launchArgPermissionMode as PermissionMode | null | undefined) ??
      (launchArgSkipPermissions === null || launchArgSkipPermissions === "true"
        ? "bypassPermissions"
        : (input.permissionMode ?? "default")),
    includePartialMessages: true,
    promptSuggestions: input.promptSuggestions === true,
    ...(compiledSelection.effort === undefined
      ? {}
      : {
          effort: compiledSelection.effort as NonNullable<ClaudeQueryOptions["effort"]>,
        }),
    ...threadIdentity,
    ...(input.resumeSessionAt === undefined ? {} : { resumeSessionAt: input.resumeSessionAt }),
    ...(input.allowedTools === undefined ? {} : { allowedTools: [...input.allowedTools] }),
    ...(input.disallowedTools === undefined ? {} : { disallowedTools: [...input.disallowedTools] }),
    ...(input.canUseTool === undefined ? {} : { canUseTool: input.canUseTool }),
    ...(input.allowDangerouslySkipPermissions === true
      ? { allowDangerouslySkipPermissions: true }
      : {}),
    ...(requestThinkingSummaries
      ? {
          thinking: { type: "adaptive" as const, display: "summarized" as const },
          settings:
            typeof effectiveQuerySettings === "string"
              ? effectiveQuerySettings
              : {
                  ...effectiveQuerySettings,
                  showThinkingSummaries: true,
                },
        }
      : effectiveQuerySettings === undefined
        ? {}
        : { settings: effectiveQuerySettings }),
    ...(input.onUserDialog === undefined ? {} : { onUserDialog: input.onUserDialog }),
    ...(input.onElicitation === undefined ? {} : { onElicitation: input.onElicitation }),
    ...(input.supportedDialogKinds === undefined
      ? {}
      : { supportedDialogKinds: input.supportedDialogKinds }),
    ...(input.settings?.binaryPath
      ? { pathToClaudeCodeExecutable: input.settings.binaryPath }
      : {}),
    ...(environment === undefined ? {} : { env: environment }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
    ...(input.captain && input.managedMcpConfig !== true ? { strictMcpConfig: true } : {}),
    systemPrompt: {
      type: "preset" as const,
      preset: "claude_code" as const,
      append: [
        buildRuntimeInstructions({
          harness: "Claude Code",
          agentFeedback,
          runtimePolicy: { cwd: input.cwd, workspace: input.workspace },
          pullRequestLinking: input.captain !== true,
        }) +
          (input.captain ? "" : CLAUDE_BACKGROUND_MOVE_INSTRUCTIONS) +
          (input.captain || input.mcpServers?.[CLAUDE_T3_MCP_SERVER] === undefined
            ? ""
            : t3CodeOrchestrationInstructions({
                widgetRouting: input.homeWidgetsAvailable === true,
              }) +
              CLAUDE_BACKGROUND_WAIT_INSTRUCTIONS +
              CLAUDE_SEND_TO_USER_INSTRUCTIONS +
              (browserInstructions ? `\n${CLAUDE_BROWSER_INSTRUCTIONS}\n` : "") +
              (deviceInstructions
                ? `\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH}\n`
                : "")),
        ...launchAppendSystemPrompt,
      ].join("\n\n"),
    },
    ...(deviceInstructions ||
    browserInstructions ||
    input.onStop !== undefined ||
    input.onPreToolUse !== undefined
      ? {
          hooks: {
            ...(deviceInstructions || browserInstructions
              ? {
                  SubagentStart: [
                    {
                      hooks: [
                        subagentInstructions(
                          [
                            ...(browserInstructions ? [CLAUDE_BROWSER_INSTRUCTIONS] : []),
                            ...(deviceInstructions
                              ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH]
                              : []),
                          ].join("\n\n"),
                        ),
                      ],
                    },
                  ],
                }
              : {}),
            ...(input.onStop === undefined ? {} : { Stop: [{ hooks: [input.onStop] }] }),
            ...(input.onPreToolUse === undefined
              ? {}
              : { PreToolUse: [{ hooks: [input.onPreToolUse] }] }),
          },
        }
      : {}),
    ...(pluginDirectories.length === 0
      ? {}
      : { plugins: pluginDirectories.map((path) => ({ type: "local" as const, path })) }),
    ...(Object.keys(extraArgs).length === 0 ? {} : { extraArgs }),
  };
  const additionalDirectories = [
    ...(input.cwd === null ? [] : [input.cwd]),
    ...(input.workspace?.extraRoots ?? []),
    ...(input.attachmentsDir === undefined ? [] : [input.attachmentsDir]),
    ...claudeLaunchArgDirectories(input.settings?.launchArgs),
  ];
  const withDirectories =
    additionalDirectories.length === 0 ? options : { ...options, additionalDirectories };
  return input.cwd === null ? withDirectories : { ...withDirectories, cwd: input.cwd };
}

/**
 * Checks the append launch arguments the way the Claude CLI would and reads the
 * file (leading ~ expanded) relative to the thread's cwd. makeClaudeQueryOptions
 * folds these flags out of extraArgs, so a value the CLI would have rejected has
 * to be rejected here or it silently disappears.
 */
const readClaudeAppendSystemPromptFile = Effect.fnUntraced(function* (input: {
  readonly settings: ClaudeSettings | undefined;
  readonly cwd: string | null;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}) {
  if (input.settings === undefined) return undefined;
  const flags = parseCliArgs(input.settings.launchArgs, claudeLaunchArgParseOptions).flags;
  // parseCliArgs gives null for a flag with no following value. An explicit
  // `--append-system-prompt ""` is a value the CLI accepts, so it stays.
  if (flags["append-system-prompt"] === null) {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt",
    });
  }
  const file = flags["append-system-prompt-file"];
  if (file === undefined) return undefined;
  // `--append-system-prompt-file=` is "" and names no file either.
  if (file === null || file === "") {
    return yield* new ClaudeAppendSystemPromptMissingValueError({
      flag: "--append-system-prompt-file",
    });
  }
  const filePath = input.path.resolve(
    input.cwd ?? ".",
    expandHomePath(file, yield* HostProcess.HomeDirectory),
  );
  return yield* input.fileSystem
    .readFileString(filePath)
    .pipe(
      Effect.mapError((cause) => new ClaudeAppendSystemPromptFileError({ path: filePath, cause })),
    );
});

export const CLAUDE_T3_MCP_TOOL_WILDCARD = "mcp__t3-code__*";

const CLAUDE_BACKGROUND_WAIT_TOOL = "mcp__t3-code__t3_background_wait";
const decodeBackgroundWait = Schema.decodeUnknownOption(
  Schema.Struct({ taskIds: Schema.Array(Schema.String), waiting: Schema.optional(Schema.Boolean) }),
);

// The HTTP call carries the task IDs but not Claude's tool_use ID.
function backgroundWaitKey(taskIds: ReadonlyArray<string>) {
  return JSON.stringify([...new Set(taskIds.map((id) => id.trim()))].sort());
}

// Keep in sync with OrchestratorToolkit Tool.Readonly annotations; ClaudeAdapter.test.ts checks this.
export const CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS: ReadonlyArray<string> = [
  "mcp__t3-code__orchestrator_capabilities",
  "mcp__t3-code__list_scheduled_tasks",
  CLAUDE_BACKGROUND_WAIT_TOOL,
  "mcp__t3-code__t3_thread_list",
  "mcp__t3-code__t3_thread_read",
  "mcp__t3-code__t3_thread_wait",
  "mcp__t3-code__t3_worktree_status",
  "mcp__t3-code__t3_worktree_list",
  "mcp__t3-code__t3_project_list",
  "mcp__t3-code__t3_project_read",
  "mcp__t3-code__t3_thread_search",
  "mcp__t3-code__t3_preview_list",
  "mcp__t3-code__t3_environment_read",
  "mcp__t3-code__t3_environment_links",
  "mcp__t3-code__t3_mcp_servers_read",
  "mcp__t3-code__t3_theme_read",
  "mcp__t3-code__t3_widget_list",
  "mcp__t3-code__html_preview",
  "mcp__t3-code__html_render",
  "mcp__t3-code__send_to_user",
  "mcp__t3-code__message_user",
  "mcp__t3-code__user_status_update",
  "mcp__t3-code__t3_submit_output",
];

// The name this adapter registers T3's MCP server under, and so the one Claude gives for it.
const CLAUDE_T3_MCP_SERVER = "t3-code";

// request_secret can wait an hour; exceed Claude's default 60 s timeout.
export const CLAUDE_T3_MCP_TOOL_TIMEOUT_MS = 65 * 60 * 1_000;

// allowedTools pre-approves calls; tools controls availability. Pre-approve T3 tools for headless modes,
// limited to annotated read-only tools in read-only sandboxes.

export function claudeMcpQueryOverrides(input: {
  readonly mcpSession: McpProviderSession.McpProviderSessionConfig | undefined;
  readonly readOnlySandbox: boolean;
  readonly allowedTools?: ReadonlyArray<string>;
}): {
  readonly allowedTools?: ReadonlyArray<string>;
  readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
  readonly sdkSettings?: ClaudeSdkSettings;
} {
  const session = input.mcpSession;
  if (session === undefined) {
    return input.allowedTools === undefined ? {} : { allowedTools: input.allowedTools };
  }
  const tools = session.tools ?? McpProviderSession.EMPTY_MCP_PROVIDER_SESSION_TOOLS;
  const mcpAllowedTools = input.readOnlySandbox
    ? CLAUDE_READ_ONLY_T3_MCP_ALLOWED_TOOLS
    : [CLAUDE_T3_MCP_TOOL_WILDCARD];
  // The user's servers are not pre-approved: full access already skips the
  // prompt, so an allow rule would only bypass the modes that ask to approve.
  return {
    allowedTools: Array.from(new Set([...(input.allowedTools ?? []), ...mcpAllowedTools])),
    mcpServers: {
      ...claudeUserMcpServers(tools.servers),
      [CLAUDE_T3_MCP_SERVER]: {
        type: "http",
        url: session.endpoint,
        headers: {
          Authorization: session.authorizationHeader,
        },
        timeout: CLAUDE_T3_MCP_TOOL_TIMEOUT_MS,
      },
    },
    ...claudeToolSwitchSettings(tools),
  };
}

function claudeToolSwitchSettings(tools: McpProviderSession.McpProviderSessionTools) {
  const serversOff = tools.disabledAgentMcpServers ?? [];
  if (tools.disabledSkills.length === 0 && serversOff.length === 0) return {};
  return {
    sdkSettings: {
      // The flag-settings layer outranks the user's and project's
      // settings files, so an "off" here hides the skill from both the
      // model and the slash menu whatever those files say.
      ...(tools.disabledSkills.length === 0
        ? {}
        : {
            skillOverrides: Object.fromEntries(
              tools.disabledSkills.map((name) => [name, "off" as const]),
            ),
          }),
      // Claude merges this list from every settings source, so a server from `.claude.json`, a
      // repository's `.mcp.json` or a plugin stays out without editing that file.
      ...(serversOff.length === 0
        ? {}
        : { deniedMcpServers: serversOff.map((serverName) => ({ serverName })) }),
    } satisfies ClaudeSdkSettings,
  };
}

function claudeUserMcpServers(
  servers: ReadonlyArray<ResolvedMcpServer>,
): NonNullable<ClaudeQueryOptions["mcpServers"]> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      server.transport.type === "stdio"
        ? {
            type: "stdio" as const,
            command: server.transport.command,
            args: [...server.transport.args],
            env: mcpServerVariableRecord(server.transport.env),
          }
        : claudeHttpMcpServer(server.transport),
    ]),
  );
}

type ClaudeHttpMcpServer = Extract<
  NonNullable<ClaudeQueryOptions["mcpServers"]>[string],
  { type: "http" }
>;

/**
 * The CLI reads a pre-registered OAuth client from `oauth` (`claude mcp add --client-id` writes
 * the same shape), though the SDK's config type does not list it yet.
 */
function claudeHttpMcpServer(transport: Extract<ResolvedMcpServer["transport"], { type: "http" }>) {
  const { oauth } = transport;
  return {
    type: "http" as const,
    url: transport.url,
    headers: mcpServerVariableRecord(transport.headers),
    ...(oauth === undefined
      ? {}
      : {
          oauth: {
            clientId: oauth.clientId,
            ...(oauth.clientSecret?.value ? { clientSecret: oauth.clientSecret.value } : {}),
          },
        }),
  } as ClaudeHttpMcpServer;
}

function providerSession(input: {
  readonly providerSessionId: OrchestrationV2ProviderSession["id"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly cwd: string | null;
  readonly model: string;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderSession {
  return {
    id: input.providerSessionId,
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    status: "ready",
    cwd: input.cwd ?? process.cwd(),
    model: input.model,
    capabilities: ClaudeProviderCapabilities,
    createdAt: input.now,
    updatedAt: input.now,
    lastError: null,
  };
}

function textFromClaudeContent(content: SDKAssistantMessage["message"]["content"]): string {
  return content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

// Claude 5.1+ emits pre-tool text as thinking; treat a second thinking block as text (the first may be empty in default display).
function claudeWritesUpdatesAsThinking(model: string): boolean {
  const match = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  if (match === null) return false;
  const major = Number(match[1]);
  return major > 5 || (major === 5 && Number(match[2] ?? 0) >= 1);
}

// In SDK mode, /goal appears only in transcripts: command output names it and Stop hooks report unmet checks.
const CLAUDE_GOAL_SET_PREFIX = "Goal set: ";
const CLAUDE_GOAL_ACTIVE = /^Goal active: ([\s\S]+?) \((?:not yet evaluated|(\d+) turns?)\)/u;

function nextClaudeGoal(
  current: OrchestrationV2ProviderGoal | null,
  message: SDKMessage,
  now: DateTime.Utc,
): OrchestrationV2ProviderGoal | null | undefined {
  // The CLI drops a goal on a context-limit, auth, or billing failure and reports it only here.
  if (
    message.type === "system" &&
    message.subtype === "informational" &&
    message.content.startsWith("Goal cleared after an unrecoverable error (")
  ) {
    return null;
  }
  if (message.type === "assistant") {
    if (message.parent_tool_use_id !== null || message.message.model !== "<synthetic>") {
      return undefined;
    }
    const text = textFromClaudeContent(message.message.content).trim();
    if (text.startsWith(CLAUDE_GOAL_SET_PREFIX)) {
      const objective = text.slice(CLAUDE_GOAL_SET_PREFIX.length).trim();
      return objective.length === 0
        ? undefined
        : { objective, status: "active", startedAt: DateTime.formatIso(now), checks: 0 };
    }
    if (text.startsWith("Goal cleared: ") || text.startsWith("No goal set")) return null;
    const active = CLAUDE_GOAL_ACTIVE.exec(text);
    if (active?.[1] === undefined) return undefined;
    return {
      ...(current?.objective === active[1] ? current : {}),
      objective: active[1],
      status: "active",
      checks: Number(active[2] ?? 0),
    };
  }
  if (current === null) return undefined;
  const prefix = `[${current.objective}]: `;
  const feedback = claudeStopHookFeedback(message);
  if (feedback === undefined || !feedback.startsWith(prefix)) return undefined;
  return {
    ...current,
    status: "active",
    checks: (current.checks ?? 0) + 1,
    lastCheck: feedback.slice(prefix.length).trim(),
  };
}

/** What a blocking Stop hook told Claude when it continued the root turn, or undefined. */
function claudeStopHookFeedback(message: SDKMessage): string | undefined {
  if (
    message.type !== "user" ||
    message.parent_tool_use_id !== null ||
    message.isSynthetic !== true
  ) {
    return undefined;
  }
  const prefix = "Stop hook feedback:\n";
  const content = message.message.content;
  const text =
    typeof content === "string"
      ? content
      : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  return text.startsWith(prefix) ? text.slice(prefix.length) : undefined;
}

/** The CLI confirms a goal change as a synthetic reply; the goal row shows that change instead. */
function isClaudeGoalAcknowledgement(message: SDKMessage): boolean {
  if (
    message.type !== "assistant" ||
    message.parent_tool_use_id !== null ||
    message.message.model !== "<synthetic>"
  ) {
    return false;
  }
  const text = textFromClaudeContent(message.message.content).trim();
  return text.startsWith(CLAUDE_GOAL_SET_PREFIX) || text.startsWith("Goal cleared: ");
}

const providerGoalsEqual = Schema.toEquivalence(Schema.NullOr(OrchestrationV2ProviderGoal));

function normalizeClaudeResultText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function assistantTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "assistant") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: textFromClaudeContent(message.message.content),
  };
}

function resultTextFromSdkMessage(
  message: SDKMessage,
): { readonly nativeItemId: string; readonly text: string } | null {
  if (message.type !== "result" || message.subtype !== "success") {
    return null;
  }
  return {
    nativeItemId: message.uuid,
    text: message.result,
  };
}

function normalizeClaudeSessionTitle(title: string | null | undefined): string | null {
  if (title === null || title === undefined) return null;
  const trimmed = title.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function makeProviderThread(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly providerInstanceId: ProviderInstanceId;
  readonly appThreadId: OrchestrationV2ProviderThread["appThreadId"];
  readonly ownerNodeId?: OrchestrationV2ProviderThread["ownerNodeId"];
  readonly providerSessionId: OrchestrationV2ProviderThread["providerSessionId"];
  readonly nativeThreadId: string;
  readonly forkedFrom?: NonNullable<OrchestrationV2ProviderThread["forkedFrom"]>;
  readonly nativeMetadata?: NonNullable<OrchestrationV2ProviderThread["nativeMetadata"]>;
  readonly now: DateTime.Utc;
}): OrchestrationV2ProviderThread {
  return {
    id: input.idAllocator.derive.providerThread({
      driver: CLAUDE_PROVIDER,
      nativeThreadId: input.nativeThreadId,
    }),
    driver: CLAUDE_PROVIDER,
    providerInstanceId: input.providerInstanceId,
    providerSessionId: input.providerSessionId,
    appThreadId: input.appThreadId,
    ownerNodeId: input.ownerNodeId ?? null,
    nativeThreadRef: {
      driver: CLAUDE_PROVIDER,
      nativeId: input.nativeThreadId,
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: null,
    lastRunOrdinal: null,
    handoffIds: [],
    forkedFrom: input.forkedFrom ?? null,
    ...(input.nativeMetadata === undefined ? {} : { nativeMetadata: input.nativeMetadata }),
    createdAt: input.now,
    updatedAt: input.now,
  };
}

const decodeClaudeTranscriptLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.String })),
);

const decodeClaudeAbsorbedSteer = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("queue-operation"),
      operation: Schema.Literal("remove"),
      reason: Schema.Literal("absorbed_mid_turn"),
      commandUuid: Schema.String,
    }),
  ),
);

const isClaudeConversationLine = (line: string): boolean =>
  Option.match(decodeClaudeTranscriptLine(line), {
    onNone: () => false,
    onSome: (entry) => entry.type === "user" || entry.type === "assistant",
  });

const getNativeThreadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId === undefined || nativeThreadId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} is missing a native Claude session id.`,
    });
  }
  return nativeThreadId;
});

const isSyntheticClaudeTurnId = (nativeTurnId: string): boolean => nativeTurnId.startsWith("turn:");

const claudeTurnCursor = (turn: OrchestrationV2ProviderTurn): string | null => {
  const ref = turn.nativeTurnRef;
  return ref !== null &&
    ref.driver === CLAUDE_PROVIDER &&
    ref.nativeId !== null &&
    !isSyntheticClaudeTurnId(ref.nativeId)
    ? ref.nativeId
    : null;
};

const STOPPED_PROMPT_SEPARATOR = ":prompt:";
// The prompt of a running turn, which a restart can cut off before Claude stores it.
const SENT_PROMPT_SEPARATOR = ":sent:";

// The prompt of a turn stopped before any reply. Claude reports a prompt as started before its
// UserPromptSubmit hooks run and stores it only after them, so check the transcript before using it.
const claudeStoppedPromptUuid = (
  target: ProviderAdapter.ProviderAdapterRollbackTarget,
): string | undefined => {
  if (target.type === "thread_start") return undefined;
  const { message } = target;
  const ref = target.providerTurn.nativeTurnRef;
  if (ref?.driver !== CLAUDE_PROVIDER || !ref.nativeId || !isSyntheticClaudeTurnId(ref.nativeId)) {
    return undefined;
  }
  const uuid = ref.nativeId.split(STOPPED_PROMPT_SEPARATOR)[1];
  // A stopped /compact rewinds past itself.
  return uuid === undefined || (message !== undefined && isCompactionCommandMessage(message))
    ? undefined
    : uuid;
};

const isTerminalProviderTurn = (turn: OrchestrationV2ProviderTurn): boolean =>
  turn.status === "completed" ||
  turn.status === "interrupted" ||
  turn.status === "failed" ||
  turn.status === "cancelled";

const getNativeConversationHeadId = Effect.fnUntraced(function* (
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeHeadRef = providerThread.nativeConversationHeadRef;
  if (nativeHeadRef === null) {
    return undefined;
  }
  if (nativeHeadRef.driver !== CLAUDE_PROVIDER) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a non-Claude native conversation head reference.`,
    });
  }
  if (nativeHeadRef.nativeId === null) {
    return yield* new ProviderAdapter.ProviderAdapterProtocolError({
      driver: CLAUDE_PROVIDER,
      detail: `Provider thread ${providerThread.id} has a Claude native conversation head reference without a native id.`,
    });
  }
  return nativeHeadRef.nativeId;
});

// A compaction command can be omitted without dropping a retained user prompt.
const claudeCursorBeforeCompaction = (
  turns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  compactionTurn: OrchestrationV2ProviderTurn,
  message: ProviderAdapter.ProviderAdapterForkThreadInput["message"],
): string | null => {
  if (message === undefined || !isCompactionCommandMessage(message)) return null;
  const earlierTurn = turns
    .filter((turn) => turn.ordinal < compactionTurn.ordinal)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .at(-1);
  return earlierTurn === undefined ? null : claudeTurnCursor(earlierTurn);
};

// Only a notice about one subagent or workflow names its thread. A combined one can hide a finished one.
const isClaudeStopNotice = (
  message: ProviderAdapter.ProviderAdapterForkThreadInput["message"],
): boolean => {
  const notice = message?.notification;
  return (
    notice?.outcome === "cancelled" &&
    notice.source.kind === "subagent" &&
    notice.source.childThreadId !== undefined
  );
};

// Only buffered wakes use source "provider". Deliveries that send a prompt use "server".
// If a restart prompt absorbs the wake, it settles without its own result or token counts.
const isEmptyClaudeWake = (
  turn: OrchestrationV2ProviderTurn,
  message: ProviderAdapter.ProviderAdapterForkThreadInput["message"],
): boolean => {
  const usage = turn.turnTokenUsage;
  return (
    turn.nativeTurnRef?.nativeId != null &&
    turn.status === "completed" &&
    message?.createdBy === "agent" &&
    message.creationSource === "provider" &&
    usage !== undefined &&
    (!usage.hasSubagents || isClaudeStopNotice(message)) &&
    usage.models === undefined &&
    !usage.localCommand &&
    (usage.usageStatus === "unavailable" ||
      (usage.usageStatus === "complete" && usage.inputTokens === 0 && usage.outputTokens === 0))
  );
};

const resolveClaudeForkUpToMessageId = Effect.fn("ClaudeAdapter.resolveForkUpToMessageId")(
  function* (input: ProviderAdapter.ProviderAdapterForkThreadInput) {
    if (input.providerTurnId === undefined || input.sourceProviderTurns === undefined) {
      return undefined;
    }

    const sourceTurns = input.sourceProviderTurns
      .filter((turn) => turn.providerThreadId === input.sourceProviderThread.id)
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const boundaryIndex = sourceTurns.findIndex((turn) => turn.id === input.providerTurnId);
    if (boundaryIndex < 0) {
      return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.sourceProviderThread.id,
        cause: `Cannot fork Claude thread from provider turn ${input.providerTurnId}: source turn was not found in provider thread ${input.sourceProviderThread.id}.`,
      });
    }

    const boundary = sourceTurns[boundaryIndex]!;
    const boundaryNativeId = boundary.nativeTurnRef?.nativeId;
    if (
      boundaryNativeId !== undefined &&
      boundaryNativeId !== null &&
      !isSyntheticClaudeTurnId(boundaryNativeId)
    ) {
      return boundaryNativeId;
    }

    // The head only marks this boundary when no later turn, finished or still running, wrote after it.
    if (sourceTurns.length === boundaryIndex + 1) {
      // Rollback pins the head but leaves the rolled-back turns in Claude's transcript.
      return yield* getNativeConversationHeadId(input.sourceProviderThread);
    }

    let turn = boundary;
    let message = input.message;
    let previous = sourceTurns[boundaryIndex - 1];
    let hasReply = input.sourceRunHasAssistantMessage ?? Effect.succeed(true);
    // Work stopped one by one can leave several empty wakes in a row. Only stops are skipped together.
    for (let reads = 0; previous !== undefined; reads += 1) {
      // A result-only reply can have zero usage and no assistant snapshot.
      if (!isEmptyClaudeWake(turn, message) || (yield* hasReply)) break;
      const stopped = isClaudeStopNotice(message);
      if (reads > 0 && !stopped) break;
      const cursor = claudeTurnCursor(previous);
      if (cursor !== null) return cursor;
      if (!stopped || reads === 19 || input.readEarlierTurn === undefined) break;
      const earlier = yield* input.readEarlierTurn(previous);
      turn = previous;
      message = earlier.messages.find(({ role }) => role === "user");
      hasReply = Effect.succeed(earlier.messages.some(({ role }) => role === "assistant"));
      previous = earlier.previous;
    }

    const compactionCursor = claudeCursorBeforeCompaction(sourceTurns, boundary, input.message);
    if (compactionCursor !== null) {
      return compactionCursor;
    }

    return yield* new ProviderAdapter.ProviderAdapterForkThreadError({
      driver: CLAUDE_PROVIDER,
      providerThreadId: input.sourceProviderThread.id,
      cause: `Cannot fork Claude thread from prior provider turn ${input.providerTurnId}: no SDK assistant message cursor was recorded for that turn.`,
    });
  },
);

const resolveClaudeRollbackResumeSessionAt = Effect.fn(
  "ClaudeAdapter.resolveRollbackResumeSessionAt",
)(function* (input: ProviderAdapter.ProviderAdapterRollbackThreadInput) {
  switch (input.target.type) {
    case "thread_start":
      return input.providerThread.nativeMetadata?.forkHeadMessageId ?? null;
    case "provider_turn": {
      const target = input.target;
      if (target.providerTurn.providerThreadId !== input.providerThread.id) {
        return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
          driver: CLAUDE_PROVIDER,
          providerThreadId: input.providerThread.id,
          cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: target turn belongs to provider thread ${target.providerTurn.providerThreadId}.`,
        });
      }

      const cursor = claudeTurnCursor(target.providerTurn);
      if (cursor !== null) {
        return cursor;
      }

      const providerTurnsAfterTarget = input.providerThreadTurns.filter(
        (turn) => turn.ordinal > target.providerTurn.ordinal && isTerminalProviderTurn(turn),
      );
      if (providerTurnsAfterTarget.length === 0) {
        return null;
      }

      const compactionCursor = claudeCursorBeforeCompaction(
        input.providerThreadTurns,
        target.providerTurn,
        target.message,
      );
      if (compactionCursor !== null) {
        return compactionCursor;
      }

      return yield* new ProviderAdapter.ProviderAdapterRollbackThreadError({
        driver: CLAUDE_PROVIDER,
        providerThreadId: input.providerThread.id,
        cause: `Cannot roll back Claude thread ${input.providerThread.id} to provider turn ${target.providerTurn.id}: no SDK assistant message cursor was recorded for that turn.`,
      });
    }
  }
});

type ClaudeUserContent = SDKUserMessage["message"]["content"];
type ClaudeUserContentBlock = Exclude<ClaudeUserContent, string>[number];

const SUPPORTED_CLAUDE_IMAGE_MIME_TYPES = [
  "image/gif",
  "image/jpeg",
  "image/png",
  "image/webp",
] as const;
type SupportedClaudeImageMimeType = (typeof SUPPORTED_CLAUDE_IMAGE_MIME_TYPES)[number];
const supportedClaudeImageMimeTypes = new Set<string>(SUPPORTED_CLAUDE_IMAGE_MIME_TYPES);

function isSupportedClaudeImageMimeType(
  mimeType: string,
): mimeType is SupportedClaudeImageMimeType {
  return supportedClaudeImageMimeTypes.has(mimeType);
}

export function makeClaudeUserMessage(input: {
  readonly text: string;
  readonly priority?: SDKUserMessage["priority"];
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
  readonly uuid?: SDKUserMessage["uuid"];
}): SDKUserMessage {
  // Claude expands a skill only when `/name` starts the last text block.
  // Keep the whole request before that block; see ClaudeSkillDispatch.
  const dispatch =
    input.skills === undefined
      ? undefined
      : planClaudeSkillDispatch(input.text, input.skills, input.skillMentionsFrom);
  // Claude runs `/goal` only when it opens the prompt, so a goal stays one block.
  const isGoalCommand = parseGoalCommand({ text: input.text }) !== null;
  return {
    type: "user",
    message: {
      role: "user",
      content: isGoalCommand
        ? (dispatch?.leadingText ?? input.text)
        : dispatch
          ? [
              ...(dispatch.leadingText === undefined
                ? []
                : [{ type: "text" as const, text: dispatch.leadingText }]),
              { type: "text" as const, text: dispatch.commandText },
            ]
          : input.text,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  };
}

// Never decode streams just to enforce a provider limit. Only accept an explicit,
// uncompressed page tree whose /Count agrees with the visible page objects.
const estimateClaudePdfPages = (bytes: Buffer): number | null => {
  if (bytes.length > 20 * 1024 * 1024 || bytes.subarray(0, 5).toString() !== "%PDF-") return null;
  if (!bytes.subarray(-1024).includes("%%EOF")) return null;
  let pages = 0;
  let count = 0;
  let catalog = false;
  let pageTree = false;
  let previous = "";
  const delimiter = (byte: number) =>
    byte <= 32 || "()<>[]{}/%".includes(String.fromCharCode(byte));
  for (let i = 0; i < bytes.length;) {
    const byte = bytes[i]!;
    if (byte === 37) {
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) i++;
      continue;
    }
    if (byte <= 32) {
      i++;
      continue;
    }
    if (previous === "/Type" && byte !== 47) return null;
    if (previous === "/Kids") {
      if (byte !== 91) return null;
      previous = "";
    }
    if (byte === 40) {
      let depth = 1;
      for (i++; i < bytes.length && depth > 0; i++) {
        if (bytes[i] === 92) i++;
        else if (bytes[i] === 40) depth++;
        else if (bytes[i] === 41) depth--;
      }
      if (depth !== 0) return null;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] !== 60) {
      i = bytes.indexOf(62, i + 1);
      if (i < 0) return null;
      i++;
      previous = "";
      continue;
    }
    if (byte === 60 && bytes[i + 1] === 60) {
      i += 2;
      previous = "";
      continue;
    }
    if (delimiter(byte) && byte !== 47) {
      i++;
      continue;
    }
    const start = i++;
    while (i < bytes.length && !delimiter(bytes[i]!)) i++;
    if (i - start > 64) return null;
    const token = bytes.toString("latin1", start, i);
    if (token.includes("#") || ["/ObjStm", "/XRef", "/Encrypt", "/Prev"].includes(token))
      return null;
    if (token === "stream") {
      i = bytes.indexOf("endstream", i);
      if (i < 0) return null;
      i += 9;
      previous = "";
      continue;
    }
    if (previous === "/Type") {
      if (token === "/Page") pages++;
      if (token === "/Catalog") catalog = true;
      if (token === "/Pages") pageTree = true;
    }
    if (previous === "/Count") {
      if (!/^[1-9]\d{0,8}$/.test(token)) return null;
      let next = i;
      while (next < bytes.length) {
        if (bytes[next]! <= 32) next++;
        else if (bytes[next] === 37) {
          while (next < bytes.length && bytes[next] !== 10 && bytes[next] !== 13) next++;
        } else break;
      }
      // A second scalar is an indirect reference, not a direct page count.
      if (next < bytes.length && !delimiter(bytes[next]!)) return null;
      count = Math.max(count, Number(token));
    }
    previous = token;
  }
  return catalog && pageTree && pages > 0 && count === pages ? pages : null;
};

const NEWLINE = new Uint8Array([0x0a]);

const CLAUDE_ATTACHMENT_MAX_BYTES = 28 * 1024 * 1024;
const CLAUDE_ATTACHMENT_MAX_PAGES = 100;

function claudeRetainedBudget(entries: ReadonlyArray<object>) {
  let bytesUsed = 0;
  let pagesUsed = 0;
  for (const entry of entries) {
    const attachment = field(entry, "attachment");
    const content =
      field(attachment, "type") === "queued_command"
        ? field(attachment, "prompt")
        : field(entry, "type") === "user"
          ? field(field(entry, "message"), "content")
          : undefined;
    if (typeof content === "string") bytesUsed += Buffer.byteLength(encodeClaudeJson(content));
    if (!Array.isArray(content)) continue;
    const blocks = content.filter((block) => field(block, "type") !== "tool_result");
    if (blocks.length === 0) continue;
    bytesUsed += Buffer.byteLength(encodeClaudeJson(blocks));
    for (const block of blocks) {
      if (field(block, "type") !== "document") continue;
      const data = field(field(block, "source"), "data");
      const pages =
        typeof data === "string" ? estimateClaudePdfPages(Buffer.from(data, "base64")) : null;
      pagesUsed += pages ?? CLAUDE_ATTACHMENT_MAX_PAGES;
    }
  }
  return { bytesUsed, pagesUsed };
}

const makeClaudeAttachmentBudget = (used?: { pagesUsed: number; bytesUsed: number }) => ({
  committed: { pages: used?.pagesUsed ?? 0, bytes: used?.bytesUsed ?? 0 },
  pending: { pages: 0, bytes: 0 },
  compacting: null as { pages: number; bytes: number } | null,
  get remainingPages() {
    return CLAUDE_ATTACHMENT_MAX_PAGES - this.committed.pages - this.pending.pages;
  },
  get remainingBytes() {
    return CLAUDE_ATTACHMENT_MAX_BYTES - this.committed.bytes - this.pending.bytes;
  },
});

const joinFallbackText = (earlier: string, current: string) =>
  earlier.length === 0 ? current : current.length === 0 ? earlier : `${earlier}\n\n${current}`;

const reserveClaudePdfBudget = (
  budget: ReturnType<typeof makeClaudeAttachmentBudget>,
  persist: Effect.Effect<void>,
) =>
  Effect.acquireRelease(
    Effect.sync(() => ({
      budget,
      pages: 0,
      bytes: 0,
      delivered: false,
      refunded: false,
      commit() {
        if (this.delivered) return;
        this.delivered = true;
        budget.pending.pages -= this.pages;
        budget.pending.bytes -= this.bytes;
        budget.committed.pages += this.pages;
        budget.committed.bytes += this.bytes;
      },
      // Claude dropped the message unread, so its files never entered the session.
      refund() {
        if (!this.delivered || this.refunded) return;
        this.refunded = true;
        budget.committed.pages -= this.pages;
        budget.committed.bytes -= this.bytes;
      },
    })),
    (reservation) =>
      Effect.sync(() => {
        if (reservation.delivered) return;
        budget.pending.pages -= reservation.pages;
        budget.pending.bytes -= reservation.bytes;
      }).pipe(Effect.andThen(persist)),
  );

type ClaudeAppContext = NonNullable<ProviderAdapter.ProviderAdapterTurnInput["appContext"]>;

// Digests keep the persisted record of delivered notes small; notes can be 16 KiB each.
const claudeAppContextDigests = (appContext: ClaudeAppContext): ReadonlyMap<string, string> =>
  new Map(
    appContext.map((entry) => [
      entry.key,
      NodeCrypto.createHash("sha256").update(entry.text).digest("base64url"),
    ]),
  );

const unseenClaudeAppContext = (
  appContext: ClaudeAppContext,
  seen: ReadonlyMap<string, string> | undefined,
): ClaudeAppContext => {
  const digests = claudeAppContextDigests(appContext);
  return appContext.filter((entry) => seen?.get(entry.key) !== digests.get(entry.key));
};

// MCP app notes are app-written, so they go as quoted user input like Codex's untrusted context.
// A slash command runs only when it opens a plain-text prompt; its note waits for the next turn.
// Returns `message` itself when it adds nothing.
const withClaudeAppContext = (
  message: SDKUserMessage,
  appContext: ClaudeAppContext,
  reservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>,
): SDKUserMessage => {
  const content = message.message.content;
  if (
    appContext.length === 0 ||
    (!message.client_composed && typeof content === "string" && SLASH_COMMAND_PATTERN.test(content))
  ) {
    return message;
  }
  const contextBlocks = appContext.map((entry) => {
    const updatedAt = entry.updatedAt === undefined ? "" : ` updated_at="${entry.updatedAt}"`;
    return {
      type: "text" as const,
      text: `<external_${entry.key}${updatedAt}>${entry.text}</external_${entry.key}>`,
    };
  });
  const bytes = Buffer.byteLength(encodeClaudeJson(contextBlocks));
  reservation.budget.pending.bytes += bytes;
  reservation.bytes += bytes;
  return {
    ...message,
    message: {
      ...message.message,
      content: [
        ...contextBlocks,
        ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
      ],
    },
  };
};

const makeClaudeUserMessageWithAttachments = Effect.fnUntraced(function* (input: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly priority?: SDKUserMessage["priority"];
  readonly uuid?: SDKUserMessage["uuid"];
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
  readonly skills?: ReadonlyMap<string, ClaudeSkillTarget>;
  readonly skillMentionsFrom?: number;
}) {
  if (input.attachments.length === 0) {
    const message = makeClaudeUserMessage({
      text: input.text,
      ...(input.skills === undefined ? {} : { skills: input.skills }),
      ...(input.skillMentionsFrom === undefined
        ? {}
        : { skillMentionsFrom: input.skillMentionsFrom }),
      ...(input.priority === undefined ? {} : { priority: input.priority }),
      ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
    });
    const bytes = Buffer.byteLength(encodeClaudeJson(message.message.content));
    input.pdfReservation.budget.pending.bytes += bytes;
    input.pdfReservation.bytes += bytes;
    return message;
  }

  const textWithAttachmentPaths = yield* providerMessageTextWithAttachmentPaths({
    text: input.text,
    attachments: input.attachments,
    resolveExtractedTextPath: (path) =>
      DocumentText.resolveExtractedTextPath(path).pipe(
        Effect.provideService(FileSystem.FileSystem, input.fileSystem),
      ),
    resolveAttachmentPath: (attachment) =>
      resolveAttachmentPath({ attachmentsDir: input.attachmentsDir, attachment }),
  });

  const dispatch =
    input.skills === undefined
      ? undefined
      : planClaudeSkillDispatch(textWithAttachmentPaths, input.skills, input.skillMentionsFrom);
  const content: Array<ClaudeUserContentBlock> = [];
  // Base64 adds a third to the payload. Leave room below Anthropic's 32 MB
  // request limit for text, instructions, and SDK framing. The SDK does not
  // expose document/context-window capabilities, so use the 100-page limit
  // that also applies to models with less than a 1M-token context window.
  if (dispatch?.leadingText !== undefined) {
    content.push({ type: "text", text: dispatch.leadingText });
  }

  // Reserve all text and actual image bytes before considering any document,
  // including images that follow it in attachment order.
  const images = new Map<number, ClaudeUserContentBlock>();
  const textBytes = Buffer.byteLength(
    encodeClaudeJson(
      dispatch
        ? [
            ...(dispatch.leadingText === undefined
              ? []
              : [{ type: "text", text: dispatch.leadingText }]),
            { type: "text", text: dispatch.commandText },
          ]
        : [{ type: "text", text: textWithAttachmentPaths }],
    ),
  );
  input.pdfReservation.budget.pending.bytes += textBytes;
  input.pdfReservation.bytes += textBytes;
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type !== "image") continue;
    if (!isSupportedClaudeImageMimeType(attachment.mimeType)) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Unsupported Claude image attachment type '${attachment.mimeType}'`,
      });
    }
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: input.attachmentsDir,
      attachment,
    });
    if (attachmentPath === null) {
      return yield* new ProviderAdapter.ProviderAdapterProtocolError({
        driver: CLAUDE_PROVIDER,
        detail: `Invalid attachment id '${attachment.id}'`,
      });
    }
    const bytes = yield* input.fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail: `Failed to read attachment '${attachment.id}'`,
            reason: "attachment_unreadable",
            payload: cause,
          }),
      ),
    );
    const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
    if (retainedBytes > input.pdfReservation.budget.remainingBytes) continue;
    input.pdfReservation.budget.pending.bytes += retainedBytes;
    input.pdfReservation.bytes += retainedBytes;
    const sniffedMimeType = imageMimeTypeFromBytes(bytes);
    const block: ClaudeUserContentBlock = {
      type: "image",
      source: {
        type: "base64",
        media_type:
          sniffedMimeType !== null && isSupportedClaudeImageMimeType(sniffedMimeType)
            ? sniffedMimeType
            : attachment.mimeType,
        data: Buffer.from(bytes).toString("base64"),
      },
    };
    images.set(index, block);
  }
  for (const [index, attachment] of input.attachments.entries()) {
    if (attachment.type === "file") {
      if (
        input.pdfReservation.budget.remainingPages <= 0 ||
        attachment.mimeType.toLowerCase().split(";", 1)[0]?.trim() !== "application/pdf" ||
        ("source" in attachment && attachment.source?._tag === "pasted-text")
      )
        continue;
      const attachmentPath = resolveAttachmentPath({
        attachmentsDir: input.attachmentsDir,
        attachment,
      });
      if (attachmentPath === null) continue;
      const remainingBytes = Math.min(
        PROVIDER_SEND_TURN_MAX_FILE_BYTES,
        20 * 1024 * 1024,
        Math.floor(((input.pdfReservation.budget.remainingBytes - 1024) * 3) / 4),
      );
      const info = yield* input.fileSystem
        .stat(attachmentPath)
        .pipe(Effect.orElseSucceed(() => null));
      if (info?.type !== "File" || Number(info.size) > remainingBytes || remainingBytes <= 0)
        continue;
      const bytes = yield* input.fileSystem
        .stream(attachmentPath, { bytesToRead: remainingBytes + 1 })
        .pipe(
          Stream.runCollect,
          Effect.map((chunks) => Buffer.concat(chunks)),
          Effect.orElseSucceed(() => null),
        );
      if (bytes === null || bytes.length > remainingBytes) continue;
      const pageCount = estimateClaudePdfPages(bytes);
      if (pageCount === null) {
        yield* Effect.logDebug("Claude PDF page count is unknown; keeping attachment path-only.");
        continue;
      }
      const retainedBytes = 4 * Math.ceil(bytes.length / 3) + 128;
      if (
        pageCount <= 0 ||
        pageCount > input.pdfReservation.budget.remainingPages ||
        retainedBytes > input.pdfReservation.budget.remainingBytes
      )
        continue;
      input.pdfReservation.budget.pending.pages += pageCount;
      input.pdfReservation.pages += pageCount;
      const block: ClaudeUserContentBlock = {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: bytes.toString("base64") },
      };
      input.pdfReservation.budget.pending.bytes += retainedBytes;
      input.pdfReservation.bytes += retainedBytes;
      content.push(block);
      continue;
    }
    const image = images.get(index);
    if (image !== undefined) content.push(image);
  }

  // Images must precede the command block for skill expansion.
  if (dispatch) {
    content.push({ type: "text", text: dispatch.commandText });
  } else if (textWithAttachmentPaths.length > 0) {
    content.push({ type: "text", text: textWithAttachmentPaths });
  }

  return {
    type: "user",
    message: {
      role: "user",
      content,
    },
    parent_tool_use_id: null,
    ...(input.priority === undefined ? {} : { priority: input.priority }),
    ...(input.uuid === undefined ? {} : { uuid: input.uuid }),
  } satisfies SDKUserMessage;
});

export function isClaudePromptUuid(value: string): value is NonNullable<SDKUserMessage["uuid"]> {
  return /^[^-]+-[^-]+-[^-]+-[^-]+-[^-]+$/.test(value);
}

/** Derived, so a restarted server can find the steer in Claude's transcript. */
function claudeSteerUuid(steer: {
  readonly providerTurnId: ProviderTurnId;
  readonly messageId: MessageId;
}): NonNullable<SDKUserMessage["uuid"]> {
  const hex = NodeCrypto.createHash("sha256")
    .update(`${steer.providerTurnId}\0${steer.messageId}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type ClaudeAssistantContentBlock = SDKAssistantMessage["message"]["content"][number];
type ClaudeToolUseContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly id: string;
    readonly name: string;
    readonly input: unknown;
  }
>;
type ClaudeAssistantToolResultContentBlock = Extract<
  ClaudeAssistantContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeUserToolResultContentBlock = Extract<
  ClaudeUserContentBlock,
  {
    readonly tool_use_id: string;
  }
>;
type ClaudeToolResultContentBlock =
  | ClaudeAssistantToolResultContentBlock
  | ClaudeUserToolResultContentBlock;
type ClaudeTypedToolResultContentBlock = Exclude<
  ClaudeToolResultContentBlock,
  { readonly type: "mcp_tool_result" | "tool_result" }
>;
type ClaudeTypedToolResultContent = ClaudeTypedToolResultContentBlock["content"];
type ClaudeToolResultOutput =
  | Extract<ClaudeToolResultContentBlock, { readonly type: "tool_result" }>["content"]
  | Extract<ClaudeToolResultContentBlock, { readonly type: "mcp_tool_result" }>["content"]
  | ClaudeTypedToolResultContent;

function assertNever(value: never): never {
  throw new Error(`Unhandled Claude SDK variant: ${jsonStringifyForTool(value)}`);
}

const ClaudeRuntimeSandboxPolicyKind = Schema.Struct({
  type: Schema.Literals(["dangerFullAccess", "externalSandbox", "readOnly", "workspaceWrite"]),
});
type ClaudeRuntimeSandboxPolicy = typeof ClaudeRuntimeSandboxPolicyKind.Type;
type ClaudeRuntimeSandboxPolicyKindName = ClaudeRuntimeSandboxPolicy["type"];
const isClaudeRuntimeSandboxPolicyKind = Schema.is(ClaudeRuntimeSandboxPolicyKind);

const ClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.Struct({
  type: Schema.Literal("readOnly"),
  access: Schema.Struct({
    type: Schema.Literal("fullAccess"),
  }),
});
const isClaudeRuntimeReadOnlyFullAccessSandboxPolicy = Schema.is(
  ClaudeRuntimeReadOnlyFullAccessSandboxPolicy,
);

function sandboxPolicyKindForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): ClaudeRuntimeSandboxPolicyKindName | undefined {
  return runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeSandboxPolicyKind(runtimePolicy.sandboxPolicy)
    ? runtimePolicy.sandboxPolicy.type
    : undefined;
}

function readOnlyPolicyAllowsGlobalReads(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): boolean {
  return (
    runtimePolicy.sandboxPolicy !== undefined &&
    isClaudeRuntimeReadOnlyFullAccessSandboxPolicy(runtimePolicy.sandboxPolicy)
  );
}

function permissionModeForClaudeRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): PermissionMode {
  if (runtimePolicy.interactionMode === "plan") {
    return "plan";
  }
  if (runtimePolicy.approvalPolicy === "never") {
    switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
      case "readOnly":
        return "dontAsk";
      case "dangerFullAccess":
      case "externalSandbox":
        return "bypassPermissions";
      case "workspaceWrite":
      case undefined:
        return runtimePolicy.runtimeMode === "approval-required"
          ? "dontAsk"
          : runtimePolicy.runtimeMode === "auto-accept-edits"
            ? "acceptEdits"
            : "bypassPermissions";
    }
  }
  if (runtimePolicy.approvalPolicy !== undefined && runtimePolicy.approvalPolicy !== "never") {
    return "default";
  }

  switch (sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy)) {
    case "readOnly":
      return "dontAsk";
    case "dangerFullAccess":
      return runtimePolicy.runtimeMode === "approval-required" ? "default" : "bypassPermissions";
    case "externalSandbox":
    case "workspaceWrite":
    case undefined:
      break;
  }

  switch (runtimePolicy.runtimeMode) {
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

export interface ClaudeRuntimeQueryPolicy {
  readonly permissionMode: PermissionMode;
  readonly tools?: ClaudeAgentSdkQueryTools;
  readonly allowedTools?: ReadonlyArray<string>;
  readonly allowDangerouslySkipPermissions?: true;
  readonly installPermissionCallback: boolean;
}

const CLAUDE_BYPASS_FULLY_AVAILABLE: ClaudeBypassAvailability = {
  bypassDisabled: false,
  autoDisabled: false,
};

export function claudeRuntimeQueryPolicyForRuntimePolicy(
  runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  availability: ClaudeBypassAvailability = CLAUDE_BYPASS_FULLY_AVAILABLE,
): ClaudeRuntimeQueryPolicy {
  const requestedMode = permissionModeForClaudeRuntimePolicy(runtimePolicy);
  const downgraded = requestedMode === "bypassPermissions" && availability.bypassDisabled;
  const permissionMode = downgraded
    ? availability.autoDisabled
      ? "default"
      : "auto"
    : requestedMode;
  const readOnlyTools =
    sandboxPolicyKindForClaudeRuntimePolicy(runtimePolicy) === "readOnly"
      ? CLAUDE_READ_ONLY_ALLOWED_TOOLS
      : undefined;
  const allowedTools =
    readOnlyTools !== undefined && readOnlyPolicyAllowsGlobalReads(runtimePolicy)
      ? readOnlyTools
      : undefined;
  // acceptEdits approves edits before the callback; the callback must ask for everything else.
  // Auto sends back what its review leaves open, and every tool where Claude cannot run in Auto.
  const installPermissionCallback =
    downgraded ||
    permissionMode === "auto" ||
    (runtimePolicy.approvalPolicy === undefined
      ? runtimePolicy.runtimeMode === "approval-required" ||
        runtimePolicy.runtimeMode === "auto-accept-edits"
      : runtimePolicy.approvalPolicy !== "never");

  if (permissionMode === "plan") {
    return {
      permissionMode,
      ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
      ...(allowedTools === undefined ? {} : { allowedTools }),
      // Claude routes Plan-mode writes to the callback even in Auto or Full access.
      installPermissionCallback: true,
    };
  }

  return {
    permissionMode,
    ...(readOnlyTools === undefined ? {} : { tools: readOnlyTools }),
    ...(allowedTools === undefined ? {} : { allowedTools }),
    ...(permissionMode === "bypassPermissions" ? { allowDangerouslySkipPermissions: true } : {}),
    installPermissionCallback,
  };
}

// --settings travels to the SDK as options.settings, whose type only allows "disable".
// Shapes the schema rejects keep their current pass-through; resolveBypassAvailability
// already treats them as a bypass failure.
const decodeClaudeLaunchArgBypassSettingsOption = Schema.decodeUnknownOption(ClaudeBypassSettings);
function claudeSdkLaunchArgSettings(settings: ClaudeSdkSettings): ClaudeSdkSettings {
  const decoded = decodeClaudeLaunchArgBypassSettingsOption(settings);
  return Option.isNone(decoded)
    ? settings
    : (claudeSdkBypassSettings(decoded.value) as ClaudeSdkSettings);
}

/** --settings with the thread's skill switches on top: a skill either one turns off stays off. */
function withThreadSkillSettings(
  launch: ClaudeSdkSettings | undefined,
  thread: ClaudeSdkSettings | undefined,
): ClaudeSdkSettings | undefined {
  if (launch === undefined || thread === undefined) return launch ?? thread;
  return {
    ...launch,
    ...thread,
    skillOverrides: { ...launch.skillOverrides, ...thread.skillOverrides },
    ...(launch.deniedMcpServers === undefined && thread.deniedMcpServers === undefined
      ? {}
      : {
          deniedMcpServers: [
            ...(launch.deniedMcpServers ?? []),
            ...(thread.deniedMcpServers ?? []),
          ],
        }),
  };
}

const ClaudePromptCacheTtl = Schema.Literals(["5m", "1h"]);
const decodeClaudePromptCacheTtl = Schema.decodeUnknownOption(ClaudePromptCacheTtl);
// Claude Code's notice when the organization restricts the picked model; the SDK types omit it.
const decodeClaudeModelRestriction = Schema.decodeUnknownOption(
  Schema.Struct({
    model_restriction: Schema.Struct({
      requested_model: Schema.String,
      effective_model: Schema.String,
    }),
  }),
);
// A message from another session that Claude Code parked or let expire; the SDK types omit it.
const ClaudePeerMessageHold = Schema.Struct({
  type: Schema.Literal("system"),
  subtype: Schema.Literal("peer_message_hold"),
  hold_id: Schema.String,
  state: Schema.String,
  cause: Schema.optional(Schema.String),
  outcome: Schema.optional(Schema.String),
  from: Schema.optional(Schema.String),
  from_name: Schema.optional(Schema.String),
});
const decodeClaudePeerMessageHold = Schema.decodeUnknownOption(ClaudePeerMessageHold);

function claudePeerMessageHoldNotice(hold: typeof ClaudePeerMessageHold.Type): string | undefined {
  const sender = hold.from_name?.trim() || hold.from?.trim() || "an unnamed sender";
  if (hold.state === "dropped" && hold.outcome === "expired") {
    return `Cross-session message from ${sender} expired before it was delivered.`;
  }
  // Without a cause the message only waits for room in the queue.
  if (hold.state !== "held" || hold.cause === undefined) return undefined;
  const held = `Cross-session message from ${sender} is held and has not been delivered`;
  switch (hold.cause) {
    case "mode-mismatch":
      return `${held}: the sender runs in a different permission mode.`;
    case "no-mode-asserted":
      return `${held}: the sender did not report its permission mode.`;
    case "explicit-setting":
    case "invalid-setting":
      return `${held}: Claude Code's crossSessionInbound setting holds these messages.`;
    default:
      return `${held}.`;
  }
}

const decodeClaudeSubagentCacheSettings = Schema.decodeUnknownEffect(
  fromLenientJson(
    Schema.StructWithRest(
      Schema.Struct({ subagentPromptCacheTtl: Schema.optionalKey(ClaudePromptCacheTtl) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);
const decodeClaudeCompactSettings = Schema.decodeUnknownOption(
  fromLenientJson(
    Schema.Struct({
      autoCompactEnabled: Schema.optionalKey(Schema.Unknown),
      precomputeCompactionEnabled: Schema.optionalKey(Schema.Unknown),
      autoCompactWindow: Schema.optionalKey(Schema.Unknown),
      modelSettings: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const decodeClaudeCompactWindow = Schema.decodeUnknownOption(Schema.Int);
// Claude Code reads token-count env values like "400k" or "1M": trimmed, optional k/m multiplier.
const parseClaudeEnvTokenCount = (value: string) => {
  const trimmed = value.trim();
  const suffix = trimmed.slice(-1).toLowerCase();
  const multiplier = suffix === "k" ? 1_000 : suffix === "m" ? 1_000_000 : 1;
  return Number(multiplier === 1 ? trimmed : trimmed.slice(0, -1)) * multiplier;
};

/**
 * What a thread shows when it was asked for Auto and Claude is not running in it. The row shows
 * one line, so the consequence and the reason come first.
 */
export function claudeAutoModeUnavailableNotice(
  reason: ProviderRuntimeModeLimitReason | undefined,
): string {
  const switchMode = "Switch this thread to Supervised or Auto-accept edits";
  switch (reason) {
    case "managed-settings":
      return `Asking about each action: your organization's Claude settings turn auto mode off. ${switchMode}.`;
    case "user-settings":
      return `Asking about each action: your Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "project-settings":
      return `Asking about each action: this project's Claude settings turn auto mode off. ${switchMode}, or change the setting.`;
    case "settings":
      return `Asking about each action: Claude's settings turn auto mode off. ${switchMode}, or change the setting.`;
    case undefined:
      return `Asking about each action: Claude's auto mode is unavailable here, and Claude did not say why. Some models have none. ${switchMode}, or try another model.`;
  }
}

const CLAUDE_FAST_MODE_OFF_REASONS: Partial<Record<string, string>> = {
  free: "it needs a paid Claude plan",
  preference: "your organization turned it off",
  extra_usage_disabled: "it needs usage credits, which are off for this account",
  network_error: "Claude Code could not check whether it is available",
  not_first_party: "this API provider does not offer it",
  disabled_by_env: "CLAUDE_CODE_DISABLE_FAST_MODE is set",
  model_not_allowed: "this model cannot use it",
};

function requiresClaudeApproval(context: ActiveClaudeTurnContext): boolean {
  // CLI-forwarded requests need a person's decision even under bypass (ask rules,
  // safety checks, or settings fallback). Do not wait for queued init/status updates.
  const policy = context.queryPolicy;
  return policy.installPermissionCallback || policy.permissionMode === "bypassPermissions";
}

function claudeRuntimeQueryPolicyKey(policy: ClaudeRuntimeQueryPolicy): string {
  return JSON.stringify({
    permissionMode: policy.permissionMode,
    tools: policy.tools,
    allowedTools: policy.allowedTools,
    allowDangerouslySkipPermissions: policy.allowDangerouslySkipPermissions,
    installPermissionCallback: policy.installPermissionCallback,
  });
}

// Live-query reuse must include MCP pre-approvals, which can differ for the same policy key.
export function claudeEffectiveQueryPolicyKey(
  queryPolicy: ClaudeRuntimeQueryPolicy,
  mcpOverrides: {
    readonly allowedTools?: ReadonlyArray<string>;
    readonly mcpServers?: ClaudeQueryOptions["mcpServers"];
    readonly sdkSettings?: ClaudeSdkSettings;
    /** Identifies the workspace variables: a process keeps the ones it started with. */
    readonly environmentKey?: string;
  },
  // Folders are fixed when a query starts, so a changed list needs a new one.
  workspace?: ProviderAdapter.ProviderAdapterRuntimePolicy["workspace"],
): string {
  return JSON.stringify({
    workspace,
    environment: mcpOverrides.environmentKey ?? "[]",
    runtimePolicy: claudeRuntimeQueryPolicyKey({
      ...queryPolicy,
      ...(mcpOverrides.allowedTools === undefined
        ? {}
        : { allowedTools: mcpOverrides.allowedTools }),
    }),
    mcpServers: mcpOverrides.mcpServers,
    // Skill switches load at process start, so a change reopens the query.
    sdkSettings: mcpOverrides.sdkSettings,
  });
}

/** What makes this turn need a new Claude process. Launch settings come first: they force one whatever the model. */
function claudeReplacementReason(
  live: ClaudeLiveQueryContext,
  next: {
    readonly turn: ProviderAdapter.ProviderAdapterTurnInput;
    readonly nativeThreadId: string;
    readonly queryPolicy: ClaudeRuntimeQueryPolicy;
    readonly queryPolicyKey: string;
    readonly mcpOverrides: ReturnType<typeof claudeMcpQueryOverrides>;
    readonly selection: CompiledClaudeModelSelection;
    readonly selectionAppliesLive: boolean;
  },
): ClaudeBackgroundWorkBlocksQueryReplacementError["reason"] {
  if (live.nativeThreadId !== next.nativeThreadId) return "restart";
  if (live.queryPolicyKey !== next.queryPolicyKey) {
    if (
      claudeRuntimeQueryPolicyKey(live.queryPolicy) !==
      claudeRuntimeQueryPolicyKey(next.queryPolicy)
    ) {
      return live.runtimePolicy.interactionMode === next.turn.runtimePolicy.interactionMode
        ? "permissions"
        : "plan";
    }
    if (
      ProviderAdapter.runtimePolicyEnvironmentAccountKey(live.runtimePolicy) !==
      ProviderAdapter.runtimePolicyEnvironmentAccountKey(next.turn.runtimePolicy)
    ) {
      return "account";
    }
    if (
      JSON.stringify(live.mcpOverrides.mcpServers?.[CLAUDE_T3_MCP_SERVER]) !==
      JSON.stringify(next.mcpOverrides.mcpServers?.[CLAUDE_T3_MCP_SERVER])
    ) {
      return "connection";
    }
    if (
      claudeEffectiveQueryPolicyKey(next.queryPolicy, live.mcpOverrides) !==
      claudeEffectiveQueryPolicyKey(next.queryPolicy, next.mcpOverrides)
    ) {
      return "tools";
    }
  }
  const lostRoute = live.query.lostStdioRoute?.() === true;
  // A lost route skips a selection that could apply live. An empty identity means the apply failed.
  if (
    live.selection.queryIdentity === next.selection.queryIdentity ||
    (lostRoute && next.selectionAppliesLive && live.selection.queryIdentity !== "")
  ) {
    return lostRoute ? "tools" : "restart";
  }
  return live.selection.apiModelId !== next.selection.apiModelId ||
    live.selection.pinnedAlias !== next.selection.pinnedAlias
    ? "model"
    : "reasoning";
}

type ClaudeToolItemType = Extract<
  OrchestrationV2TurnItem["type"],
  "command_execution" | "file_change" | "dynamic_tool" | "web_search"
>;

interface ClaudeToolClassification {
  readonly normalizedName: string;
  readonly itemType: ClaudeToolItemType;
  readonly requestKind: ProviderRequestKind;
}

function normalizedClaudeToolName(toolName: string): string {
  return toolName.toLowerCase().replaceAll(/[\s_-]/g, "");
}

const CLAUDE_KNOWN_TOOL_CLASSIFICATIONS: Record<
  string,
  {
    readonly itemType: ClaudeToolItemType;
    readonly requestKind: ProviderRequestKind;
  }
> = {
  agent: { itemType: "dynamic_tool", requestKind: "command" },
  bash: { itemType: "command_execution", requestKind: "command" },
  edit: { itemType: "file_change", requestKind: "file-change" },
  glob: { itemType: "dynamic_tool", requestKind: "file-read" },
  grep: { itemType: "dynamic_tool", requestKind: "file-read" },
  ls: { itemType: "dynamic_tool", requestKind: "file-read" },
  monitor: { itemType: "dynamic_tool", requestKind: "command" },
  multiedit: { itemType: "file_change", requestKind: "file-change" },
  notebookedit: { itemType: "file_change", requestKind: "file-change" },
  powershell: { itemType: "command_execution", requestKind: "command" },
  read: { itemType: "dynamic_tool", requestKind: "file-read" },
  sendmessage: { itemType: "dynamic_tool", requestKind: "command" },
  task: { itemType: "dynamic_tool", requestKind: "command" },
  taskstop: { itemType: "dynamic_tool", requestKind: "command" },
  todowrite: { itemType: "dynamic_tool", requestKind: "command" },
  toolsearch: { itemType: "dynamic_tool", requestKind: "command" },
  webfetch: { itemType: "web_search", requestKind: "command" },
  websearch: { itemType: "web_search", requestKind: "command" },
  write: { itemType: "file_change", requestKind: "file-change" },
};

function classifyClaudeNativeTool(toolName: string): ClaudeToolClassification {
  const normalizedName = normalizedClaudeToolName(toolName);
  const known = CLAUDE_KNOWN_TOOL_CLASSIFICATIONS[normalizedName];
  return known === undefined
    ? {
        normalizedName,
        itemType: "dynamic_tool",
        requestKind: "command",
      }
    : {
        normalizedName,
        ...known,
      };
}

function providerRequestKindFromClaudeTool(toolName: string): ProviderRequestKind {
  return classifyClaudeNativeTool(toolName).requestKind;
}

function isClaudeWebSearchOutput(output: unknown): output is WebSearchOutput {
  return (
    typeof output === "object" &&
    output !== null &&
    typeof Reflect.get(output, "query") === "string" &&
    Array.isArray(Reflect.get(output, "results")) &&
    typeof Reflect.get(output, "durationSeconds") === "number"
  );
}

const ClaudeNativeToolInputRecord = Schema.Record(Schema.String, Schema.Unknown);
type ClaudeNativeToolInputRecord = typeof ClaudeNativeToolInputRecord.Type;
const isClaudeNativeToolInputRecord = Schema.is(ClaudeNativeToolInputRecord);

type ClaudeNativeToolInput =
  | {
      readonly type: "record";
      readonly value: ClaudeNativeToolInputRecord;
    }
  | {
      readonly type: "non_record";
      readonly value: unknown;
    };

const EMPTY_CLAUDE_NATIVE_TOOL_INPUT = {
  type: "record",
  value: {},
} satisfies ClaudeNativeToolInput;

function claudeNativeToolInputFromUnknown(input: unknown): ClaudeNativeToolInput {
  // Some gateways leave `input` out of the first tool frame.
  if (input === undefined) return EMPTY_CLAUDE_NATIVE_TOOL_INPUT;
  return isClaudeNativeToolInputRecord(input)
    ? { type: "record", value: input }
    : { type: "non_record", value: input };
}

function claudeNativeToolInputFromRecord(input: Record<string, unknown>): ClaudeNativeToolInput {
  return { type: "record", value: input };
}

function claudeNativeToolInputValue(input: ClaudeNativeToolInput): unknown {
  return input.value;
}

function inputRecordValue(input: ClaudeNativeToolInput, key: string): unknown {
  return input.type === "record" ? input.value[key] : undefined;
}

function firstStringInputField(
  input: ClaudeNativeToolInput,
  keys: ReadonlyArray<string>,
): string | undefined {
  for (const key of keys) {
    const value = inputRecordValue(input, key);
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function jsonStringifyForTool(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  return JSON.stringify(value) ?? String(value);
}

function commandInputFromClaudeTool(toolName: string, input: ClaudeNativeToolInput): string {
  return (
    firstStringInputField(input, ["command", "cmd", "script"]) ??
    (input.type === "record" && Object.keys(input.value).length === 0
      ? ""
      : `${toolName}: ${jsonStringifyForTool(claudeNativeToolInputValue(input))}`)
  );
}

// background_tasks_changed can include subagents already counted by their lifecycle.
const CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS: ReadonlyMap<
  string,
  Exclude<OrchestrationV2PendingBackgroundTask["kind"], "subagent">
> = new Map([
  ["local_bash", "command"],
  ["mcp_task", "background_task"],
]);

// Claude Code 2.1.292 defers its goal Stop hook for these subagent types.
// local_bash tasks defer it through the opaque-task roster.
const CLAUDE_GOAL_DEFERRING_TASK_TYPES: ReadonlySet<string> = new Set([
  "local_agent",
  "remote_agent",
  "in_process_teammate",
  "local_workflow",
]);

// In the opaque-task roster only an mcp_task is a background_task, and Claude Code 2.1.355 runs its
// goal check while one is still going.
function defersClaudeGoalCheck(task: OrchestrationV2PendingBackgroundTask): boolean {
  return task.kind !== "background_task";
}

function isClaudeOpaqueBackgroundTaskType(taskType: string | null | undefined): boolean {
  return typeof taskType === "string" && CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.has(taskType);
}

function claudePendingBackgroundTask(input: {
  readonly taskId: string;
  readonly taskType: string | null;
  // Only the launching Monitor tool distinguishes a local_bash Monitor from background Bash.
  readonly startedByMonitor: boolean;
  readonly description: string | undefined;
  // Undeclared SDK field: the subagent whose own background work this is.
  readonly parentTaskId: unknown;
  readonly toolUseId: string | undefined;
}): OrchestrationV2PendingBackgroundTask {
  return {
    taskId: input.taskId,
    kind: input.startedByMonitor
      ? "monitor"
      : ((input.taskType === null
          ? undefined
          : CLAUDE_OPAQUE_BACKGROUND_TASK_KINDS.get(input.taskType)) ?? "background_task"),
    ...(input.description !== undefined && input.description.trim().length > 0
      ? { description: input.description }
      : {}),
    ...(typeof input.parentTaskId === "string" && input.parentTaskId.trim().length > 0
      ? { parentTaskId: input.parentTaskId }
      : {}),
    ...(input.toolUseId === undefined ? {} : { nativeItemId: input.toolUseId }),
  };
}

function claudeTaskTypeFromSdkMessage(message: SDKMessage): string | null {
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const taskType = Reflect.get(message, "task_type");
  return typeof taskType === "string" ? taskType : null;
}

function isClaudeNonSubagentTask(message: SDKMessage): boolean {
  return isClaudeOpaqueBackgroundTaskType(claudeTaskTypeFromSdkMessage(message));
}

// A `context: fork` skill's task_started names no tool call; its frames use this parent id instead.
function claudeForkedSkillToolUseId(
  message: Extract<SDKMessage, { readonly type: "system"; readonly subtype: "task_started" }>,
): string | undefined {
  const skill = message.description.trim();
  return message.tool_use_id === undefined &&
    message.task_type === "local_agent" &&
    (message.spawn_depth ?? 1) <= 1 &&
    skill.length > 1 &&
    skill.startsWith("/")
    ? `forked-command-${skill.slice(1)}`
    : undefined;
}

function isClaudeBackgroundTasksChangedMessage(message: SDKMessage): boolean {
  return message.type === "system" && (message.subtype as string) === "background_tasks_changed";
}

function isClaudeTurnStartMessage(message: SDKMessage): boolean {
  return message.type === "system" && message.subtype === "init";
}

function isClaudeRootTurnFrame(message: SDKMessage): boolean {
  return (
    isClaudeTurnStartMessage(message) ||
    ((message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
      message.parent_tool_use_id == null)
  );
}

// One stable id per native thread: a new ScheduleWakeup replaces the pending one.
const CLAUDE_SCHEDULED_WAKEUP_TASK: OrchestrationV2PendingBackgroundTask = {
  taskId: "claude-scheduled-wakeup",
  kind: "background_task",
  description: "Scheduled wakeup",
};

// A command, not a background_task: the job is listed and stoppable without holding the thread
// Working between runs.
const claudeSessionCronTask = (cron: SessionCronSummary): OrchestrationV2PendingBackgroundTask => ({
  taskId: `claude-session-cron:${cron.id}`,
  kind: "command",
  description: `Scheduled job (${cron.schedule})`,
});

// Claude Code jitters one-shot wakeups early but never before the requested time, which is at
// most 60 s before the minute-rounded scheduledFor it reports; the rest is slack.
const CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS = 120_000;

// The CLI answers a control request such as setModel with a replayed local-command user frame.
// It belongs to no turn, so on an idle session it is not the start of a wake.
function isClaudeLocalCommandEcho(message: SDKMessage): boolean {
  if (message.type !== "user" || !("isReplay" in message) || !message.isReplay) return false;
  const content = message.message.content;
  return typeof content === "string" && content.startsWith("<local-command-stdout>");
}

function claudePendingBackgroundTasksFromRoster(
  roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
  awaitedTaskIds: ReadonlySet<string>,
  userActionTaskIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return Array.from(roster.values(), (task) =>
    !awaitedTaskIds.has(task.taskId)
      ? task
      : {
          ...task,
          awaited: true as const,
          ...(userActionTaskIds.has(task.taskId) ? { needsUserAction: true as const } : {}),
        },
  );
}

function parseClaudeBackgroundTaskEntry(
  entry: unknown,
  monitorTasks: ReadonlyMap<string, unknown>,
  toolUseIds: ReadonlyMap<string, string>,
): OrchestrationV2PendingBackgroundTask | null {
  if (entry === null || typeof entry !== "object") {
    return null;
  }
  const taskId = Reflect.get(entry, "task_id");
  if (typeof taskId !== "string" || taskId.length === 0) {
    return null;
  }
  const rawTaskType = Reflect.get(entry, "task_type");
  const taskType = typeof rawTaskType === "string" ? rawTaskType : null;
  if (!isClaudeOpaqueBackgroundTaskType(taskType)) {
    return null;
  }
  const description = Reflect.get(entry, "description");
  return claudePendingBackgroundTask({
    taskId,
    taskType,
    startedByMonitor: monitorTasks.has(taskId),
    description: typeof description === "string" ? description : undefined,
    parentTaskId: Reflect.get(entry, "parent_task_id"),
    toolUseId: toolUseIds.get(taskId),
  });
}

function fileNameFromClaudeTool(
  toolName: string,
  input: ClaudeNativeToolInput,
  status?: OrchestrationV2TurnItem["status"],
): string {
  return (
    firstStringInputField(input, ["file_path", "notebook_path", "path", "filename", "fileName"]) ??
    (status === "running" && input.type === "record" && Object.keys(input.value).length === 0
      ? "file"
      : `${toolName} result`)
  );
}

type ClaudeNativeToolOutput =
  | {
      readonly type: "none";
    }
  | {
      readonly type: "content_block";
      readonly value: ClaudeToolResultOutput;
    }
  | {
      readonly type: "structured_tool_use_result";
      readonly value: unknown;
      readonly fallbackValue?: ClaudeToolResultOutput;
    };

const NO_CLAUDE_NATIVE_TOOL_OUTPUT = { type: "none" } satisfies ClaudeNativeToolOutput;

function claudeNativeToolOutputFromToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeNativeToolOutput {
  const value = outputFromClaudeToolResult(toolResult);
  return value === undefined ? NO_CLAUDE_NATIVE_TOOL_OUTPUT : { type: "content_block", value };
}

function claudeNativeToolOutputFromStructuredResult(input: {
  readonly structuredOutput: unknown;
  readonly fallbackValue?: ClaudeToolResultOutput;
}): ClaudeNativeToolOutput {
  return {
    type: "structured_tool_use_result",
    value: input.structuredOutput,
    ...(input.fallbackValue === undefined ? {} : { fallbackValue: input.fallbackValue }),
  };
}

function claudeNativeToolOutputValue(output: ClaudeNativeToolOutput): unknown | undefined {
  switch (output.type) {
    case "none":
      return undefined;
    case "content_block":
      return output.value;
    case "structured_tool_use_result":
      if (toolOutputImages(output.value).length === 0) {
        return mcpToolResultOutput({
          content: output.fallbackValue,
          structuredContent: output.value,
        });
      }
      return output.value;
    default:
      return assertNever(output);
  }
}

function claudeNativeToolOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  return typeof value === "string" ? value : value === undefined ? "" : jsonStringifyForTool(value);
}

const decodeClaudeFileEditResult = Schema.decodeUnknownOption(
  Schema.Struct({
    type: Schema.optional(Schema.String),
    filePath: Schema.String,
    content: Schema.optional(Schema.String),
    structuredPatch: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          oldStart: Schema.Number,
          oldLines: Schema.Number,
          newStart: Schema.Number,
          newLines: Schema.Number,
          lines: Schema.mutable(Schema.Array(Schema.String)),
        }),
      ),
    ),
  }),
);

function claudeFileOperation(tool: string, output: ClaudeNativeToolOutput) {
  if (tool === "edit" || tool === "multiedit" || tool === "notebookedit") return "edit";
  if (tool !== "write" || output.type !== "structured_tool_use_result") return undefined;
  const type = field(output.value, "type");
  return type === "create" ? "create" : type === "update" ? "edit" : undefined;
}

function claudeFileChangeText(output: ClaudeNativeToolOutput): string {
  const result =
    output.type === "structured_tool_use_result"
      ? Option.getOrUndefined(decodeClaudeFileEditResult(output.value))
      : undefined;
  if (result === undefined) return claudeNativeToolOutputText(output);
  const patch =
    result.structuredPatch.length === 0 && result.type === "create" && result.content !== undefined
      ? structuredPatch("/dev/null", result.filePath, "", result.content)
      : {
          oldFileName: result.filePath,
          newFileName: result.filePath,
          oldHeader: undefined,
          newHeader: undefined,
          hunks: result.structuredPatch,
        };
  // Diff parsers read `new file mode` only after a `diff --git` line.
  const header =
    patch.oldFileName === "/dev/null"
      ? `diff --git ${quoteGitPatchPath(`a/${result.filePath}`)} ${quoteGitPatchPath(`b/${result.filePath}`)}\nnew file mode 100644\n`
      : "";
  return patch.hunks.length === 0
    ? ""
    : header +
        formatPatch(
          {
            ...patch,
            oldFileName: quoteGitPatchPath(patch.oldFileName),
            newFileName: quoteGitPatchPath(patch.newFileName),
          },
          FILE_HEADERS_ONLY,
        );
}

// The prompt is persisted and sent on every snapshot while the card waits.
const MAX_PROPOSED_FILE_CHANGE_LENGTH = 32_768;
// The diff runs synchronously, so bound it instead of blocking the server.
const MAX_PROPOSED_DIFF_EDIT_LENGTH = 2_000;
const MAX_PROPOSED_DIFF_TIME_MS = 100;

const decodeClaudeEditInput = Schema.decodeUnknownOption(
  Schema.Struct({
    file_path: Schema.String,
    old_string: Schema.String,
    new_string: Schema.String,
    replace_all: Schema.optional(Schema.Boolean),
  }),
);
const decodeClaudeWriteInput = Schema.decodeUnknownOption(
  Schema.Struct({ file_path: Schema.String, content: Schema.String }),
);

const countOf = (count: number, unit: string) =>
  `${count.toLocaleString("en-US")} ${unit}${count === 1 ? "" : "s"}`;

// A preview over the cap keeps its start and end, so lines added after a long deletion stay
// visible. Both cuts move to line breaks when each has one within half / 2 characters. `summary` is
// passed only for an Edit, whose text is a diff with + and - prefixes; a Write's is file content.
function boundProposedFileChange(text: string, summary = ""): string {
  if (text.length <= MAX_PROPOSED_FILE_CHANGE_LENGTH) return text;
  const notice = `Preview shortened.${summary}\n`;
  const frame = (hidden: string) => `####\n${hidden} not shown\n####\n`;
  // Room for the frame at the largest count it can show, a line break and a sign.
  const half = Math.floor(
    (MAX_PROPOSED_FILE_CHANGE_LENGTH -
      notice.length -
      frame(`${countOf(text.length, "character")} are`).length -
      2) /
      2,
  );
  const headBreak = text.lastIndexOf("\n", half - 1);
  const tailBreak = text.indexOf("\n", text.length - half);
  const onLines = headBreak > half / 2 && tailBreak >= 0 && tailBreak < text.length - half / 2;
  const head = withoutTrailingHighSurrogate(text.slice(0, onLines ? headBreak + 1 : half));
  const tailStart = onLines ? tailBreak + 1 : text.length - half;
  // A cut inside a diff line drops its + or -, so the rest of the line repeats it.
  const lineStart = text.lastIndexOf("\n", tailStart - 1) + 1;
  const sign = summary !== "" && lineStart < tailStart ? text.charAt(lineStart) : "";
  let tail = text.slice(tailStart);
  // A code-unit slice can split a surrogate pair; drop the lone low half it leaves.
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  const hidden = text.slice(head.length, text.length - tail.length);
  const n = onLines ? hidden.split("\n").length - 1 : hidden.length;
  const count = `${countOf(n, onLines ? "line" : "character")} ${n === 1 ? "is" : "are"}`;
  return `${notice}${head}${onLines ? "" : "\n"}${frame(count)}${sign}${tail}`;
}

// Every line of a Write's body is added, so the patch needs no diff. Storage cuts an oversized
// patch with a marker, for which the Diff panel shows its size-limit banner.
function claudeWritePatch(filePath: string, content: string): string | undefined {
  if (content.length === 0) return undefined;
  const lines = content.split("\n");
  const endsWithNewline = lines.at(-1) === "";
  if (endsWithNewline) lines.pop();
  const body = lines.map((line) => `+${line}\n`).join("");
  return `--- ${filePath}\n+++ ${filePath}\n@@ -0,0 +1,${lines.length} @@\n${body}${
    endsWithNewline ? "" : "\\ No newline at end of file\n"
  }`;
}

/** The change an Edit or Write asks to make, for the approval card (`prompt`) and the Diff panel. */
function claudeProposedFileChange(
  toolName: string,
  input: ClaudeNativeToolInput,
): { readonly prompt: string; readonly diffStr: string | undefined } | undefined {
  if (input.type !== "record") return undefined;
  const { normalizedName } = classifyClaudeNativeTool(toolName);
  if (normalizedName === "write") {
    const write = Option.getOrUndefined(decodeClaudeWriteInput(input.value));
    if (write === undefined) return undefined;
    // Write can replace an existing file, which is not read here, so the card shows the new body.
    return {
      prompt: boundProposedFileChange(
        `Write replaces ${write.file_path} with:\n${write.content || "(empty file)"}`,
      ),
      diffStr: claudeWritePatch(write.file_path, write.content),
    };
  }
  if (normalizedName !== "edit") return undefined;
  const edit = Option.getOrUndefined(decodeClaudeEditInput(input.value));
  if (edit === undefined) return undefined;
  // old_string and new_string are fragments, not whole files. Diff them as if a line break
  // followed each, as it usually does in the file: an unchanged last line stays context, and a
  // line break the edit adds or removes still shows.
  const eol = `${edit.old_string}${edit.new_string}`.includes("\r\n") ? "\r\n" : "\n";
  const lines = (text: string) => (text.length === 0 ? text : `${text}${eol}`);
  const patch = structuredPatch(
    edit.file_path,
    edit.file_path,
    lines(edit.old_string),
    lines(edit.new_string),
    undefined,
    undefined,
    { maxEditLength: MAX_PROPOSED_DIFF_EDIT_LENGTH, timeout: MAX_PROPOSED_DIFF_TIME_MS },
  );
  const scope =
    edit.replace_all === true ? "Every occurrence of the removed text is replaced.\n" : "";
  if (patch === undefined) {
    return {
      prompt: `${scope}Edit changes ${edit.file_path}:\n… preview unavailable because the change is too large to show`,
      diffStr: undefined,
    };
  }
  if (patch.hunks.length === 0) return undefined;
  const diffStr = formatPatch(patch, FILE_HEADERS_ONLY);
  const changed = (sign: string) =>
    patch.hunks.reduce((sum, hunk) => sum + hunk.lines.filter((l) => l.startsWith(sign)).length, 0);
  const summary = ` Whole change: ${countOf(changed("-"), "line")} removed, ${changed("+").toLocaleString("en-US")} added.`;
  // Storage cuts an oversized diff for the Diff panel, with its size-limit banner.
  return { prompt: boundProposedFileChange(`${scope}${diffStr}`, summary), diffStr };
}

const isClaudeCommandResult = Schema.is(
  Schema.Struct({
    stdout: Schema.String,
    persistedOutputSize: Schema.optional(Schema.Int),
    persistedOutputPath: Schema.optional(Schema.String),
  }),
);

function claudeSavedOutput(output: ClaudeNativeToolOutput) {
  if (output.type !== "structured_tool_use_result" || !isClaudeCommandResult(output.value)) {
    return {};
  }
  const { stdout, persistedOutputSize: size, persistedOutputPath: path } = output.value;
  if (size !== undefined && size <= Buffer.byteLength(stdout)) return {};
  if (path?.trim()) return { savedOutputPath: path };
  return size !== undefined ? { savedOutputPath: null } : {};
}

function claudeCommandOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    const stdout = Reflect.get(value, "stdout");
    const stderr = Reflect.get(value, "stderr");
    if (typeof stdout === "string" || typeof stderr === "string") {
      const out = typeof stdout === "string" && stdout.trim().length > 0 ? stdout : "";
      const err = typeof stderr === "string" && stderr.trim().length > 0 ? stderr : "";
      // Claude trims each stream's trailing newline, so stderr may need one to start its line.
      const text =
        out.length > 0 && err.length > 0 && !out.endsWith("\n") ? `${out}\n${err}` : out + err;
      if (text.length > 0) return text;
      return output.type === "structured_tool_use_result" && output.fallbackValue !== undefined
        ? claudeSubagentResultText({ type: "content_block", value: output.fallbackValue })
        : "";
    }
  }
  return claudeNativeToolOutputText(output);
}

// Claude Code reports a failed command's exit code only as the first line of its error text.
const CLAUDE_COMMAND_EXIT_CODE = /^(?:Error: )?Exit code (\d{1,9})(?:\n|$)/;

function claudeCommandExitCode(outputText: string): number | undefined {
  const match = CLAUDE_COMMAND_EXIT_CODE.exec(outputText);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

// WebFetch's structured result carries the fetched summary in `result` beside HTTP metadata.
function claudeWebFetchOutputText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  if (output.type !== "structured_tool_use_result" || typeof value !== "object" || value === null) {
    return claudeNativeToolOutputText(output);
  }
  const result = Reflect.get(value, "result");
  if (typeof result === "string") return result;
  return output.fallbackValue === undefined
    ? claudeNativeToolOutputText(output)
    : claudeSubagentRawResultText({ type: "content_block", value: output.fallbackValue });
}

// Claude Code wraps a foreground Agent result in notes for the parent model, not the report: the
// tools it used, a hand-back frame that indents each report line by two spaces, and a trailer.
const CLAUDE_TOOLS_USED_NOTE =
  /^\s*<tools-used-before-summary>[^<]*<\/tools-used-before-summary>\s*/;
const CLAUDE_HAND_BACK_FRAME =
  /^\[Subagent hand-back\] The text below is the final report of a subagent [^\n]* The report follows:\n/;
const CLAUDE_USAGE_TRAILER = /(?:^|\n)<usage>[^<]*<\/usage>\s*$/;
const CLAUDE_AGENT_ID_TRAILER =
  /(?:^|\n)agentId: ([\w-]+) \(use SendMessage with to: '\1'[^\n]*\)\s*$/;

function claudeSubagentResultText(output: ClaudeNativeToolOutput): string {
  const unwrapped = claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .replace(CLAUDE_USAGE_TRAILER, "")
    .replace(CLAUDE_AGENT_ID_TRAILER, "");
  const report = unwrapped.replace(CLAUDE_HAND_BACK_FRAME, "");
  return report === unwrapped ? report : report.replace(/^ {2}/gm, "");
}

function claudeSubagentRawResultText(output: ClaudeNativeToolOutput): string {
  const value = claudeNativeToolOutputValue(output);
  const content = Array.isArray(value)
    ? value
    : typeof value === "object" && value !== null && "content" in value
      ? value.content
      : undefined;
  if (Array.isArray(content)) {
    const text = content
      .flatMap((part) =>
        typeof part === "object" &&
        part !== null &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string"
          ? [part.text]
          : [],
      )
      .join("\n");
    if (text.length > 0) {
      return text;
    }
  }
  return claudeNativeToolOutputText(output);
}

/**
 * Only calls Claude Code blocked itself send `permission_denied`; a result's `permission_denials`
 * also lists what the user declined.
 */
function claudeBlockedCallNotice(message: SDKPermissionDeniedMessage, agent?: string): string {
  // Without a reason, the message can quote the whole blocked command.
  const reason = withoutTrailingHighSurrogate(
    (message.decision_reason?.trim() || message.message).slice(0, 400),
  );
  return `Claude Code blocked ${message.tool_name}${agent === undefined ? "" : ` in ${agent}`}: ${reason}`;
}

function passClaudeBlockedCalls(turn: ActiveClaudeTurnContext, exceptBatch?: string) {
  for (const call of turn.blockedToolCalls.values()) {
    if (exceptBatch === undefined || call.batch !== exceptBatch) call.stands = false;
  }
}

function isClaudeSubagentAsyncLaunchAck(output: ClaudeNativeToolOutput): boolean {
  const value = claudeNativeToolOutputValue(output);
  if (typeof value === "object" && value !== null) {
    if ("isAsync" in value && value.isAsync === true) {
      return true;
    }
    if (
      "status" in value &&
      (value.status === "async_launched" || value.status === "remote_launched")
    ) {
      return true;
    }
  }
  // A framed foreground report may itself start with this text; only the bare ACK counts.
  return claudeSubagentRawResultText(output)
    .replace(CLAUDE_TOOLS_USED_NOTE, "")
    .startsWith("Async agent launched successfully.");
}

// Background Agent launches ACK immediately and workflow launches return run handles; only task_notification settles those.
function claudeToolResultSettlesSubagent(
  toolResult: ClaudeToolResultContentBlock,
  output: ClaudeNativeToolOutput,
): boolean {
  return (
    isClaudeToolResultError(toolResult) ||
    (parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output)) === undefined &&
      !isClaudeSubagentAsyncLaunchAck(output))
  );
}

function claudeSettledSubagentToolUseIds(messages: ReadonlyArray<SDKMessage>): ReadonlySet<string> {
  return new Set(
    messages.flatMap((entry) =>
      entry.type === "user" && entry.parent_tool_use_id == null
        ? claudeToolResultEntriesFromMessage(entry).flatMap(({ toolResult, output }) =>
            claudeToolResultSettlesSubagent(toolResult, output) ? [toolResult.tool_use_id] : [],
          )
        : [],
    ),
  );
}

function claudeWakeBufferDetail(messages: ReadonlyArray<SDKMessage>): string | null {
  return (
    messages
      .flatMap((entry) =>
        entry.type === "system" &&
        entry.subtype === "task_notification" &&
        typeof entry.summary === "string" &&
        entry.summary.length > 0
          ? [entry.summary]
          : [],
      )
      .at(-1) ?? null
  );
}

const WEB_FETCH_SNIPPET_MAX_CHARS = 8_000;

function webSearchPatternsFromClaudeTool(input: {
  readonly toolInput: ClaudeNativeToolInput;
  readonly output: ClaudeNativeToolOutput;
}): ReadonlyArray<string> {
  const output = claudeNativeToolOutputValue(input.output);
  const pattern =
    firstStringInputField(input.toolInput, ["query", "url", "pattern"]) ??
    (isClaudeWebSearchOutput(output) ? output.query : undefined);
  return pattern === undefined || pattern.trim().length === 0 ? [] : [pattern];
}

function webSearchResultsFromClaudeOutput(
  output: ClaudeNativeToolOutput,
): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const value = claudeNativeToolOutputValue(output);
  if (!isClaudeWebSearchOutput(value)) {
    return [];
  }

  return value.results.flatMap((result) => {
    if (typeof result === "string") {
      return [];
    }
    return result.content.map((content) => ({
      title: content.title,
      url: content.url,
    }));
  });
}

// A code-unit slice can split a surrogate pair; drop the lone high half it leaves.
function withoutTrailingHighSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text;
}

function summarizeClaudeToolRequest(toolName: string, input: ClaudeNativeToolInput): string {
  const command = firstStringInputField(input, ["command", "cmd", "script"]);
  if (command !== undefined) {
    return `${toolName}: ${withoutTrailingHighSurrogate(command.slice(0, 400))}`;
  }
  const path = firstStringInputField(input, ["file_path", "path", "filename", "fileName"]);
  if (path !== undefined) {
    return `${toolName}: ${withoutTrailingHighSurrogate(path.slice(0, 400))}`;
  }
  const serialized = jsonStringifyForTool(claudeNativeToolInputValue(input));
  return serialized.length <= 400
    ? `${toolName}: ${serialized}`
    : `${toolName}: ${withoutTrailingHighSurrogate(serialized.slice(0, 397))}...`;
}

function outputFromClaudeToolResult(
  toolResult: ClaudeToolResultContentBlock,
): ClaudeToolResultOutput | undefined {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.content;
    case "mcp_tool_result":
      return toolResult.content;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return toolResult.content;
    default:
      return assertNever(toolResult);
  }
}

function isClaudeTypedToolResultErrorContent(content: ClaudeTypedToolResultContent): boolean {
  if (Array.isArray(content)) {
    return false;
  }

  switch (content.type) {
    case "advisor_tool_result_error":
    case "bash_code_execution_tool_result_error":
    case "code_execution_tool_result_error":
    case "text_editor_code_execution_tool_result_error":
    case "tool_search_tool_result_error":
    case "web_fetch_tool_result_error":
    case "web_search_tool_result_error":
      return true;
    default:
      return false;
  }
}

function isClaudeToolResultError(toolResult: ClaudeToolResultContentBlock): boolean {
  switch (toolResult.type) {
    case "tool_result":
      return toolResult.is_error === true;
    case "mcp_tool_result":
      return toolResult.is_error;
    case "bash_code_execution_tool_result":
    case "code_execution_tool_result":
    case "advisor_tool_result":
    case "text_editor_code_execution_tool_result":
    case "tool_search_tool_result":
    case "web_fetch_tool_result":
    case "web_search_tool_result":
      return isClaudeTypedToolResultErrorContent(toolResult.content);
    default:
      return assertNever(toolResult);
  }
}

function toolNameFromClaudeToolResult(toolResult: ClaudeToolResultContentBlock): string {
  switch (toolResult.type) {
    case "bash_code_execution_tool_result":
      return "bash_code_execution";
    case "code_execution_tool_result":
      return "code_execution";
    case "advisor_tool_result":
      return "advisor";
    case "mcp_tool_result":
      return "mcp_tool";
    case "text_editor_code_execution_tool_result":
      return "text_editor_code_execution";
    case "tool_result":
      return "tool";
    case "tool_search_tool_result":
      return "claude_tool_search";
    case "web_fetch_tool_result":
      return "web_fetch";
    case "web_search_tool_result":
      return "web_search";
    default:
      return assertNever(toolResult);
  }
}

function isClaudeAssistantToolResultContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeAssistantToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeUserToolResultContentBlock(
  part: ClaudeUserContentBlock,
): part is ClaudeUserToolResultContentBlock {
  return "tool_use_id" in part && typeof part.tool_use_id === "string";
}

function isClaudeToolUseContentBlock(
  part: ClaudeAssistantContentBlock,
): part is ClaudeToolUseContentBlock {
  return (
    "id" in part &&
    typeof part.id === "string" &&
    "name" in part &&
    typeof part.name === "string" &&
    "input" in part
  );
}

function claudeToolUseBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolUseContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeToolUseContentBlock);
}

type ClaudeToolPresentation = ReturnType<typeof mcpToolPresentation>;

const claudeMcpPresentationName = (toolName: string) =>
  toolName.replace(/^mcp__claude_ai_/u, "mcp__");

function claudeToolPresentationsFromAssistantMessage(
  message: SDKMessage,
): ReadonlyMap<string, ClaudeToolPresentation> {
  const presentations = new Map<string, ClaudeToolPresentation>();
  const meta = message.type === "assistant" ? Reflect.get(message, "tool_use_meta") : undefined;
  if (!Array.isArray(meta)) return presentations;
  const toolNames = new Map(
    claudeToolUseBlocksFromAssistantMessage(message).map((tool) => [
      tool.id,
      claudeMcpPresentationName(tool.name),
    ]),
  );
  for (const entry of meta) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = normalizeMcpText(Reflect.get(entry, "id"), 512);
    if (id === undefined) continue;
    presentations.set(
      id,
      mcpToolPresentation({
        toolName: toolNames.get(id),
        title: Reflect.get(entry, "display_name"),
        serverDisplayName: Reflect.get(entry, "server_display_name"),
        iconUrl: Reflect.get(entry, "icon_url"),
      }),
    );
  }
  return presentations;
}

function claudeToolResultBlocksFromAssistantMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "assistant") {
    return [];
  }
  return message.message.content.filter(isClaudeAssistantToolResultContentBlock);
}

function claudeToolResultBlocksFromUserMessage(
  message: SDKMessage,
): ReadonlyArray<ClaudeToolResultContentBlock> {
  if (message.type !== "user" || typeof message.message.content === "string") {
    return [];
  }
  return message.message.content.filter(isClaudeUserToolResultContentBlock);
}

function claudeToolResultEntriesFromMessage(message: SDKMessage): ReadonlyArray<{
  readonly toolResult: ClaudeToolResultContentBlock;
  readonly output: ClaudeNativeToolOutput;
}> {
  const assistantResults = claudeToolResultBlocksFromAssistantMessage(message).map(
    (toolResult) => ({ toolResult, output: claudeNativeToolOutputFromToolResult(toolResult) }),
  );
  const userResults = claudeToolResultBlocksFromUserMessage(message);
  const structuredOutput =
    message.type === "user" && userResults.length === 1 ? message.tool_use_result : undefined;
  return [
    ...assistantResults,
    ...userResults.map((toolResult) => ({
      toolResult,
      output:
        structuredOutput === undefined
          ? claudeNativeToolOutputFromToolResult(toolResult)
          : claudeNativeToolOutputFromStructuredResult({
              structuredOutput,
              fallbackValue: outputFromClaudeToolResult(toolResult),
            }),
    })),
  ];
}

const ClaudeToolResultMetadata = Schema.Struct({
  tool_result_meta: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      non_execution_kind: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
});
const isClaudeToolResultMetadata = Schema.is(ClaudeToolResultMetadata);

function claudeToolNonExecutionKind(message: SDKMessage, toolUseId: string) {
  return isClaudeToolResultMetadata(message)
    ? (message.tool_result_meta.find((meta) => meta.id === toolUseId)?.non_execution_kind ??
        undefined)
    : undefined;
}

function parentToolUseIdFromSdkMessage(message: SDKMessage): string | null {
  return message.type === "assistant" || message.type === "user"
    ? message.parent_tool_use_id
    : null;
}

const CLAUDE_NO_STANDING_GRANT_OPTIONS = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
] satisfies ReadonlyArray<ProviderApprovalOption>;

export function claudeApprovalPresentation(input: {
  readonly permissionMode: PermissionMode;
  readonly prompt: string;
  readonly callbackOptions: Pick<
    Parameters<CanUseTool>[2],
    "decisionReason" | "matchedAskRule" | "suppressAlwaysAllowRule"
  >;
}): {
  readonly reason?: string;
  readonly fullAccessOverride?: ProviderApprovalFullAccessOverride;
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
} {
  // The reason can carry terminal escapes from the CLI's own prompt renderer.
  const reason = NodeUtil.stripVTControlCharacters(
    input.callbackOptions.decisionReason ?? "",
  ).trim();
  // Bypass auto-allows everything it can, so any ask that still reaches the
  // callback is one bypass refused. The SDK drops the CLI's decision_reason_type,
  // leaving the matched ask rule as the only way to tell the two causes apart.
  const fullAccessOverride: ProviderApprovalFullAccessOverride | undefined =
    input.permissionMode !== "bypassPermissions"
      ? undefined
      : input.callbackOptions.matchedAskRule === undefined
        ? "provider_check"
        : "ask_rule";
  return {
    ...(reason === "" || reason === input.prompt ? {} : { reason }),
    ...(fullAccessOverride === undefined ? {} : { fullAccessOverride }),
    ...(input.callbackOptions.suppressAlwaysAllowRule === true
      ? { options: CLAUDE_NO_STANDING_GRANT_OPTIONS }
      : {}),
  };
}

export function permissionResultFromDecision(input: {
  readonly toolName: string;
  readonly decision: ProviderApprovalDecision;
  readonly toolInput: Record<string, unknown>;
  readonly toolUseID: string;
  readonly suggestions?: Parameters<CanUseTool>[2]["suggestions"];
  readonly feedback?: string;
  /** Under an administrator's ceiling, T3 Code's mode is the only one; Claude cannot switch it. */
  readonly managedCeiling?: boolean;
}): PermissionResult {
  if (input.decision === "accept" || input.decision === "acceptForSession") {
    return {
      behavior: "allow",
      updatedInput: input.toolInput,
      toolUseID: input.toolUseID,
      decisionClassification:
        input.decision === "acceptForSession" ? "user_permanent" : "user_temporary",
      ...(input.decision === "acceptForSession"
        ? {
            updatedPermissions: toSessionPermissionUpdates(
              input.toolName,
              input.managedCeiling === true
                ? input.suggestions?.filter((suggestion) => suggestion.type !== "setMode")
                : input.suggestions,
            ),
          }
        : {}),
    };
  }

  const feedback = input.feedback?.trim();
  return {
    behavior: "deny",
    message: feedback
      ? `The user declined this tool call and said:\n${feedback}`
      : input.decision === "cancel"
        ? "User cancelled tool execution."
        : "User declined tool execution.",
    toolUseID: input.toolUseID,
    decisionClassification: "user_reject",
    ...(input.decision === "cancel" ? { interrupt: true } : {}),
  };
}

function toSessionPermissionUpdates(
  toolName: string,
  suggestions: ReadonlyArray<PermissionUpdate> | undefined,
): Array<PermissionUpdate> {
  const updates = (suggestions ?? []).map((suggestion): PermissionUpdate => ({
    ...suggestion,
    destination: "session",
  }));
  if (updates.length > 0) {
    return updates;
  }
  return [
    {
      type: "addRules",
      rules: [{ toolName }],
      behavior: "allow",
      destination: "session",
    },
  ];
}

const awaitAbort = (signal: AbortSignal) =>
  Effect.callback<void>((resume) => {
    const abort = () => resume(Effect.void);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    return Effect.sync(() => signal.removeEventListener("abort", abort));
  });

const awaitClaudeApprovalDecision = Effect.fn("awaitClaudeApprovalDecision")(function* (
  decision: Deferred.Deferred<ClaudeApprovalResponse>,
  signal: AbortSignal,
) {
  return yield* Effect.raceFirst(
    Deferred.await(decision),
    awaitAbort(signal).pipe(Effect.as<ClaudeApprovalResponse>({ decision: "cancel" })),
  );
});

// MCP servers such as Computer Use ask on every call and expect the client to
// remember a session grant, as Codex does. The CLI drops a reply's `_meta.persist`.
const CLAUDE_MCP_ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Always allow this session" },
  { decision: "accept", label: "Approve" },
];

type ClaudeMcpElicitationContent = NonNullable<ElicitationResult["content"]>;

const isClaudeMcpElicitationValue = (
  value: unknown,
): value is ClaudeMcpElicitationContent[string] =>
  typeof value === "string" ||
  typeof value === "number" ||
  typeof value === "boolean" ||
  (Array.isArray(value) && value.every((item) => typeof item === "string"));

const withoutSchemaDefaults = (schema: Record<string, unknown>): Record<string, unknown> => {
  const properties = schema.properties;
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) {
    return schema;
  }
  return {
    ...schema,
    properties: Object.fromEntries(
      Object.entries(properties).map(([key, field]) => [
        key,
        typeof field === "object" && field !== null
          ? Object.fromEntries(Object.entries(field).filter(([name]) => name !== "default"))
          : field,
      ]),
    ),
  };
};

// The card collects consent only; schema defaults must never grant unseen permissions.
export function claudeMcpElicitationAcceptance(
  request: ElicitationRequest,
): ElicitationResult | undefined {
  if (request.mode === "url" || request.requestedSchema === undefined) return undefined;
  const response = toMcpElicitationResponse(
    { mode: "form", requestedSchema: withoutSchemaDefaults(request.requestedSchema) },
    "accept",
  );
  // The helper leaves content out when the schema is not a form it can read.
  const filled = response.content;
  if (
    response.action !== "accept" ||
    typeof filled !== "object" ||
    filled === null ||
    Array.isArray(filled)
  ) {
    return undefined;
  }
  const content: ClaudeMcpElicitationContent = {};
  for (const [key, value] of Object.entries(filled)) {
    if (!isClaudeMcpElicitationValue(value)) return undefined;
    content[key] = value;
  }
  return { action: "accept", content };
}

const awaitClaudeUserInputAnswers = Effect.fn("awaitClaudeUserInputAnswers")(function* (
  answers: Deferred.Deferred<ProviderUserInputAnswers>,
  signal: AbortSignal,
) {
  return yield* Effect.raceFirst(
    Deferred.await(answers),
    awaitAbort(signal).pipe(Effect.as<ProviderUserInputAnswers>({})),
  );
});

/** Exclude CLI-internal "[ede_diagnostic] ..." telemetry from error banners. */
function resultUserFacingError(result: SDKResultMessage): string | undefined {
  const errors = "errors" in result && Array.isArray(result.errors) ? result.errors : [];
  if (result.subtype === "success" && !result.is_error) {
    return undefined;
  }
  return errors.find(
    (error): error is string => typeof error === "string" && !error.startsWith("[ede_diagnostic]"),
  );
}

const CONTEXT_WINDOW_FULL_ERROR =
  "Claude stopped: the prompt exceeds the model's context window. Run /compact or start a new thread.";

function terminalResultError(
  reason: SDKResultMessage["terminal_reason"],
  failureHint?: string,
): string | undefined {
  switch (reason) {
    case "api_error":
      return failureHint ?? "Claude gave up after repeated API errors.";
    case "malformed_tool_use_exhausted":
      return "Claude gave up after repeated malformed tool calls.";
    case "budget_exhausted":
      return "Claude stopped: the turn's token budget was exhausted.";
    case "structured_output_retry_exhausted":
      return "Claude could not produce the requested structured output.";
    case "tool_deferred_unavailable":
      return "Claude could not resume a deferred tool call: the tool is no longer available.";
    case "turn_setup_failed":
      return "Claude could not start the turn.";
    case "blocking_limit":
      // blocking_limit also means context exhaustion; only rate-limit evidence sets the hint.
      return failureHint ?? CONTEXT_WINDOW_FULL_ERROR;
    case "rapid_refill_breaker":
      return "Claude stopped: the context refilled too quickly after compaction.";
    case "prompt_too_long":
      return CONTEXT_WINDOW_FULL_ERROR;
    case "image_error":
      return "Claude stopped: an image in the conversation could not be processed.";
    case "model_error":
      return "Claude stopped: the model returned an error.";
    default:
      return undefined;
  }
}

function isOverloadedResult(result: SDKResultMessage): boolean {
  return result.subtype === "success" && result.api_error_status === 529;
}

function terminalStatusFromResult(
  message: SDKResultMessage,
  failureHint?: string,
): Extract<
  OrchestrationV2ProviderTurn["status"],
  "completed" | "interrupted" | "failed" | "cancelled"
> {
  // Explicit abort reasons override success envelopes with is_error=false.
  if (
    message.terminal_reason === "aborted_tools" ||
    message.terminal_reason === "aborted_streaming"
  ) {
    return "interrupted";
  }
  if (message.subtype === "success") {
    // The SDK can report API failures as subtype "success" with is_error set.
    return isOverloadedResult(message) ||
      message.api_error_status === 429 ||
      terminalResultError(message.terminal_reason, failureHint) !== undefined ||
      (message.is_error && failureHint !== undefined)
      ? "failed"
      : "completed";
  }
  const errorText = message.errors.join("\n").toLowerCase();
  if (errorText.includes("interrupt")) {
    return "interrupted";
  }
  if (errorText.includes("cancel")) {
    return "cancelled";
  }
  return "failed";
}

function isClaudeActiveSteeringAbortResult(message: SDKResultMessage): boolean {
  return (
    message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools"
  );
}

function isClaudeProviderContinuationTurn(
  input: ProviderAdapter.ProviderAdapterTurnInput,
): boolean {
  return input.message.createdBy === "agent" && input.message.creationSource === "provider";
}

function isClaudePromptEchoGatedFrame(message: SDKMessage): boolean {
  switch (message.type) {
    case "assistant":
    case "stream_event":
    case "user":
      return message.parent_tool_use_id === null;
    case "result":
      return true;
    default:
      return false;
  }
}

function claudeFrameToolUseIds(message: SDKMessage): ReadonlyArray<string> {
  const ids: Array<string> = [];
  const parent = Reflect.get(message, "parent_tool_use_id");
  if (typeof parent === "string") {
    ids.push(parent);
  }
  if (message.type === "system") {
    const toolUseId = Reflect.get(message, "tool_use_id");
    if (typeof toolUseId === "string") {
      ids.push(toolUseId);
    }
  }
  return ids;
}

function claudeEchoedPromptUuids(message: SDKMessage): ReadonlyArray<string> {
  const uuids = Reflect.get(message, "user_message_uuids");
  if (Array.isArray(uuids)) {
    return uuids.filter((uuid): uuid is string => typeof uuid === "string");
  }
  const uuid = Reflect.get(message, "user_message_uuid");
  return typeof uuid === "string" ? [uuid] : [];
}

function claudePromptLifecycle(
  message: SDKMessage,
): { readonly uuid: string; readonly state: string } | null {
  const type: unknown = Reflect.get(message, "type");
  if (type !== "command_lifecycle") return null;
  const uuid: unknown = Reflect.get(message, "command_uuid");
  const state: unknown = Reflect.get(message, "state");
  return typeof uuid === "string" && typeof state === "string" ? { uuid, state } : null;
}

// Without an echo, non-human origin proves a foreign turn only on CLIs known to echo prompts.
function isClaudeResultForOtherTurn(input: {
  readonly message: SDKResultMessage;
  readonly promptUuid: string;
  readonly steerUuids: ReadonlySet<string>;
  readonly promptEchoMode: ClaudeLiveQueryContext["promptEchoMode"];
}): boolean {
  const echoed = claudeEchoedPromptUuids(input.message);
  if (echoed.length > 0) {
    return !echoed.some((uuid) => uuid === input.promptUuid || input.steerUuids.has(uuid));
  }
  return (
    input.promptEchoMode !== "unknown" &&
    input.message.origin !== undefined &&
    input.message.origin.kind !== "human"
  );
}

function isClaudeTaskNotificationOriginResult(message: SDKMessage): message is SDKResultMessage & {
  readonly origin: Extract<
    NonNullable<SDKResultMessage["origin"]>,
    { readonly kind: "task-notification" }
  >;
} {
  return message.type === "result" && message.origin?.kind === "task-notification";
}

// Claude Code's --resume failure: the query exits right after it, so it is never a wake.
function isClaudeConversationNotFoundResult(message: SDKMessage): boolean {
  return (
    message.type === "result" &&
    message.subtype !== "success" &&
    message.errors.some((error) => error.startsWith(CLAUDE_CONVERSATION_NOT_FOUND))
  );
}

/** What Claude is doing by its own frames, before T3 holds any back or replays them. */
interface ClaudeReplyProgress {
  inTurn: boolean;
  /** A task's notice that no request has carried yet, or that the open turn started with. */
  notice: "waiting" | "inTurn" | undefined;
}

function trackClaudeReplyProgress(progress: ClaudeReplyProgress, message: SDKMessage) {
  if (isClaudeTurnStartMessage(message)) {
    progress.inTurn = true;
    if (progress.notice === "waiting") progress.notice = "inTurn";
  } else if (message.type === "system" && message.subtype === "task_notification") {
    if (Reflect.get(message, "owned_by_subagent") !== true) progress.notice = "waiting";
  } else if (message.type === "result") {
    progress.inTurn = false;
    // Tasks that report together get an empty result first, then one wake for all of them.
    if (progress.notice === "inTurn") {
      progress.notice = isClaudeEmptyTaskNotificationSuccess(message) ? "waiting" : undefined;
    }
  } else if (
    message.type === "user" &&
    message.parent_tool_use_id == null &&
    claudeToolResultBlocksFromUserMessage(message).length > 0
  ) {
    // The next request carries every notice so far.
    progress.notice = undefined;
  }
}

// A session-task lifecycle result: it can precede a wake's real turn and ends no turn.
function isClaudeEmptyTaskNotificationSuccess(message: SDKMessage): boolean {
  return (
    isClaudeTaskNotificationOriginResult(message) &&
    message.subtype === "success" &&
    !message.is_error &&
    message.num_turns === 0 &&
    message.result.length === 0 &&
    terminalStatusFromResult(message) === "completed"
  );
}

// A gateway passes on the API's own wording, with a retry delay that credits do not depend on.
const CLAUDE_CREDITS_REQUIRED_ERROR =
  /^(?:API Error:\s*)?(?:Usage credits required for 1M context|(?:Request rejected \(429\) · )?Usage credits are required for long context requests)\b/i;

function isClaudeNonResettingRateLimit(info: {
  readonly rateLimitType?: unknown;
  readonly overageDisabledReason?: unknown;
  readonly errorCode?: unknown;
}): boolean {
  return (
    info.errorCode === "credits_required" ||
    (info.rateLimitType === "overage" &&
      typeof info.overageDisabledReason === "string" &&
      /^(?:overage_not_provisioned|no_limits_configured|.*(?:_disabled|_zero_credit_limit))$/.test(
        info.overageDisabledReason,
      ))
  );
}

function isClaudeCreditsRequiredResult(message: SDKResultMessage): boolean {
  return message.subtype === "success"
    ? message.is_error &&
        // The SDK does not declare this tag for a model that only runs on usage credits.
        (("api_error" in message && message.api_error === "model_requires_usage_credits") ||
          CLAUDE_CREDITS_REQUIRED_ERROR.test(message.result.trim()))
    : message.errors.some((error) => CLAUDE_CREDITS_REQUIRED_ERROR.test(error.trim()));
}

// The CLI throttles unchanged rate_limit_event frames, but repeats this
// undeclared payload on each blocked assistant response.
const isClaudeBlockedAssistantRateLimit = Schema.is(
  Schema.Struct({
    api_error_params: Schema.Struct({
      rate_limit_info: Schema.Struct({
        status: Schema.Literal("rejected"),
        rateLimitType: Schema.optionalKey(Schema.Unknown),
        resetsAt: Schema.optionalKey(Schema.Unknown),
        overageStatus: Schema.optionalKey(Schema.String),
        overageDisabledReason: Schema.optionalKey(Schema.Unknown),
        errorCode: Schema.optionalKey(Schema.Unknown),
        isUsingOverage: Schema.optionalKey(Schema.Boolean),
        overageInUse: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  }),
);

function claudeUsageLimitResetAt(resetsAt: unknown): string | null {
  const resetMs = typeof resetsAt === "number" ? resetsAt * 1000 : NaN;
  return Number.isFinite(resetMs) && resetMs > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : null;
}

function gatewayCooldownResetAt(
  cooldown: RegExpExecArray | null,
  completedAt: DateTime.Utc,
): string | undefined {
  if (cooldown === null) return undefined;
  const seconds =
    Number(cooldown[1] ?? 0) * 3_600 + Number(cooldown[2] ?? 0) * 60 + Number(cooldown[3] ?? 0);
  const resetMs = DateTime.toEpochMillis(completedAt) + seconds * 1_000;
  return seconds > 0 && resetMs < 8.64e15
    ? DateTime.formatIso(DateTime.makeUnsafe(resetMs))
    : undefined;
}

const CLAUDE_UNSUPPORTED_VERSION_ERROR =
  /^API Error: 400 Claude Code (\d+\.\d+\.\d+) does not support this model; version (\d+\.\d+\.\d+) or newer is required\./;

// Claude Code restores a resumed session's model ledger from this version on; earlier ones
// restart it at zero per process (the claude_idle_resume recording, 2.1.111).
const CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION = "2.1.280";

function claudeResumeRestoresModelLedger(version: string | undefined): boolean {
  return (
    version !== undefined &&
    compareSemverVersions(version, CLAUDE_RESUME_RESTORES_MODEL_LEDGER_VERSION) >= 0
  );
}

// From here on Claude Code restores recurring session crons on resume, also after a compaction.
const CLAUDE_RESUME_RESTORES_CRONS_VERSION = "2.1.301";

// Earlier versions drop a reply that holds only thinking when loading a session.
const CLAUDE_RESUMES_AT_THINKING_VERSION = "2.1.326";

/** The version a gateway sent in place of the session's own, when the session itself meets the requirement. */
function claudeRewrittenVersion(
  message: SDKResultMessage,
  sessionVersion: string | undefined,
): string | undefined {
  if (message.subtype !== "success" || message.terminal_reason !== "api_error") return undefined;
  const [, reported, required] = CLAUDE_UNSUPPORTED_VERSION_ERROR.exec(message.result.trim()) ?? [];
  if (reported === undefined || required === undefined || sessionVersion === undefined) {
    return undefined;
  }
  return compareSemverVersions(reported, sessionVersion) < 0 &&
    compareSemverVersions(sessionVersion, required) >= 0
    ? reported
    : undefined;
}

/** T3's own wording names Claude already, and so does some of Claude Code's. */
const claudeQuoteSource = (text: string) => (/^\s*Claude\b/.test(text) ? undefined : "Claude Code");

function providerFailureFromResult(
  message: SDKResultMessage,
  receivedAt: DateTime.Utc,
  failureHint?: string,
  usageLimited = false,
): OrchestrationV2ProviderFailure | null {
  const gatewayResetAt =
    failureHint === undefined &&
    message.subtype === "success" &&
    message.is_error &&
    message.terminal_reason === "api_error" &&
    message.api_error_status === 503
      ? gatewayCooldownResetAt(
          /^API Error: 503 \[[^\]\r\n]+\] \[429\]: \{"type":"error","error":\{"type":"rate_limit_error",[^\r\n]*\} \(reset after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
            message.result,
          ),
          receivedAt,
        )
      : undefined;
  if (gatewayResetAt !== undefined) {
    return makeProviderFailure({
      class: "usage_limit",
      message: "Claude API rate limit reached. Try again later.",
      code: "api_error_429",
      retryable: true,
      resetAt: gatewayResetAt,
    });
  }
  const creditsRequired = isClaudeCreditsRequiredResult(message);
  const failureClass =
    !creditsRequired &&
    ((message.subtype === "success" && message.api_error_status === 429) || usageLimited)
      ? "usage_limit"
      : "provider_error";
  const listedError = resultUserFacingError(message);
  const apiErrorMessage =
    message.subtype === "success" &&
    message.terminal_reason === "api_error" &&
    (message.is_error
      ? message.result.trim().length > 0
      : message.result.trim().startsWith("API Error:"))
      ? withoutTrailingHighSurrogate(
          makeProviderFailure({
            message: message.result,
            quotedFrom: claudeQuoteSource(message.result),
          }).message.slice(0, 500),
        )
      : undefined;
  const structuredError = isOverloadedResult(message)
    ? "Claude API is overloaded (529). Try again shortly."
    : !creditsRequired && message.subtype === "success" && message.api_error_status === 429
      ? "Claude API rate limit reached. Try again later."
      : terminalResultError(message.terminal_reason, failureHint ?? apiErrorMessage);
  if (message.subtype !== "success") {
    const text = listedError ?? structuredError ?? message.errors.join("\n");
    return makeProviderFailure({
      message: text,
      quotedFrom: text === structuredError ? undefined : claudeQuoteSource(text),
      code: message.subtype,
      class: failureClass,
    });
  }
  if (!message.is_error && structuredError === undefined) {
    return null;
  }
  const apiErrorStatus = message.api_error_status ?? null;
  // API-key sessions get no rate_limit_info, so a gateway's 429 carries its reset only as text.
  const resetAt =
    !creditsRequired && apiErrorStatus === 429 && message.result.startsWith("API Error:")
      ? gatewayCooldownResetAt(
          // CLIProxyAPI nests upstream errors in its message; only its own cooldown counts.
          message.result.startsWith(
            "API Error: Request rejected (429) · All credentials for model ",
          )
            ? (/^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
                message.result,
              ) ??
                /^API Error: Request rejected \(429\) · All credentials for model [^\s()]+ are cooling down(?: via provider [^\s()]+)? \(last error: [\s\S]*\) \((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)$/.exec(
                  message.result,
                ))
            : /\((?:reset|retry) after (?:(\d+)h ?)?(?:(\d+)m ?)?(?:(\d+)s)?\)/.exec(
                message.result,
              ),
          receivedAt,
        )
      : undefined;
  const text = listedError ?? structuredError ?? failureHint ?? message.result;
  return makeProviderFailure({
    message: text,
    quotedFrom:
      text === listedError || text === message.result ? claudeQuoteSource(text) : undefined,
    code:
      apiErrorStatus === null
        ? message.stop_reason === "refusal"
          ? "refusal"
          : (message.terminal_reason ?? "sdk_result_error")
        : `api_error_${apiErrorStatus}`,
    class: failureClass,
    retryable: !creditsRequired && (apiErrorStatus === 429 || apiErrorStatus === 529) ? true : null,
    resetAt: resetAt ?? null,
  });
}

function providerFailureFromApiRetry(message: SDKAPIRetryMessage): OrchestrationV2ProviderFailure {
  // "unknown" and "server_error" are Claude Code's catch-alls, and a null status means no response arrived.
  const detail =
    message.error !== "unknown" && message.error !== "server_error"
      ? message.error.replaceAll("_", " ")
      : message.error_status === null
        ? "connection error"
        : `${message.error === "unknown" ? "error" : "server error"} (${Math.trunc(message.error_status)})`;
  return makeProviderFailure({
    message: `Claude API ${detail}.`,
    code:
      message.error_status === null
        ? message.error
        : `api_error_${Math.trunc(message.error_status)}`,
    class:
      message.error_status === 429
        ? "usage_limit"
        : message.error_status === null
          ? "transport_error"
          : "provider_error",
    retryable: true,
  });
}

function buildAssistantArtifacts(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly turnInput: ProviderAdapter.ProviderAdapterTurnInput;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly nativeItemId: string;
  readonly text: string;
  readonly ordinal: number;
  readonly status?: "running" | "completed" | "interrupted" | "cancelled";
  readonly startedAt: DateTime.Utc;
  readonly completedAt: DateTime.Utc;
  // A streamed message keeps its first timestamp across updates.
  readonly createdAt?: DateTime.Utc;
  readonly finalAnswer?: boolean;
}): {
  readonly node: OrchestrationV2ExecutionNode;
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const nodeId = input.idAllocator.derive.nodeFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const messageId = input.idAllocator.derive.messageFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const turnItemId = input.idAllocator.derive.turnItemFromProviderItem({
    driver: CLAUDE_PROVIDER,
    nativeItemId: input.nativeItemId,
  });
  const nativeItemRef = {
    driver: CLAUDE_PROVIDER,
    nativeId: input.nativeItemId,
    strength: "strong" as const,
  };
  const status = input.status ?? "completed";
  const streaming = status === "running";
  const completedAt = streaming ? null : input.completedAt;

  return {
    node: {
      id: nodeId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      parentNodeId: input.turnInput.rootNodeId,
      rootNodeId: input.turnInput.rootNodeId,
      kind: "assistant_message",
      status,
      countsForRun: false,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: input.startedAt,
      completedAt,
    },
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: messageId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      role: "assistant",
      text: input.text,
      attachments: [],
      streaming,
      createdAt: input.createdAt ?? input.completedAt,
      updatedAt: input.completedAt,
    },
    turnItem: {
      id: turnItemId,
      threadId: input.turnInput.threadId,
      runId: input.turnInput.runId,
      nodeId,
      providerThreadId: input.turnInput.providerThread.id,
      providerTurnId: input.providerTurnId,
      nativeItemRef,
      parentItemId: null,
      ordinal: input.ordinal,
      status,
      title: null,
      startedAt: input.startedAt,
      completedAt,
      updatedAt: input.completedAt,
      type: "assistant_message",
      ...(input.finalAnswer === true ? { phase: "final_answer" as const } : {}),
      messageId,
      text: input.text,
      streaming,
    },
  };
}

const CLAUDE_USAGE_LIMIT_WINDOWS = {
  five_hour: "5-hour",
  seven_day: "7-day",
  seven_day_opus: "7-day Opus",
  seven_day_sonnet: "7-day Sonnet",
  seven_day_overage_included: "7-day model",
  overage: "overage",
} satisfies Record<NonNullable<SDKRateLimitInfo["rateLimitType"]>, string>;

const CLAUDE_USAGE_LIMIT_MAX_WAIT_MS = 30 * 24 * 60 * 60 * 1000;

function describeClaudeUsageLimit(
  info: SDKRateLimitInfo,
  nowMs: number,
  names: ClaudeScopedLimitNames,
): string {
  const label =
    info.rateLimitType === "seven_day_overage_included" && names.overageIncluded
      ? `7-day ${names.overageIncluded}`
      : info.rateLimitType
        ? CLAUDE_USAGE_LIMIT_WINDOWS[info.rateLimitType]
        : undefined;
  const resetsAtMs = info.resetsAt === undefined ? undefined : info.resetsAt * 1000;
  const waitMs =
    resetsAtMs === undefined || !Number.isFinite(nowMs) ? undefined : resetsAtMs - nowMs;
  const wait =
    waitMs !== undefined && waitMs > 0 && waitMs <= CLAUDE_USAGE_LIMIT_MAX_WAIT_MS
      ? formatClaudeUsageLimitWait(waitMs)
      : undefined;
  return `Claude usage limit reached. This turn is paused until the ${
    label ? `${label} ` : ""
  }limit resets${wait ? ` in ${wait}` : ""}.`;
}

function formatClaudeUsageLimitWait(waitMs: number): string {
  const totalMinutes = Math.ceil(waitMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${totalMinutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

interface ActiveClaudeTurnContext {
  retryBudgetFailure?: OrchestrationV2ProviderFailure;
  // Set when the prompt starts or a request goes out; cleared by the turn's next frame.
  unansweredRequestSince?: DateTime.Utc | undefined;
  // Interrupted once the silence clears, so the session scope stops holding this context.
  unansweredRequestWatch?: Fiber.Fiber<unknown> | undefined;
  // A background subagent reported and no request has carried that yet. Claude wakes up for it.
  owesSubagentWake?: boolean;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  input: ProviderAdapter.ProviderAdapterTurnInput;
  // Loaded at turn start; a catalog refresh applies from the next turn.
  readonly modelCatalog: ClaudeModelCatalog;
  readonly autoCompactWindow: string;
  readonly canPrepareCompaction: Deferred.Deferred<boolean>;
  nativeThreadId: string;
  readonly nativeTurnId: string;
  nativeMessageCursor: string | null;
  // The entry a thinking-only reply follows, for a CLI that cannot resume at such a reply. Null after
  // a result, when a steer may be the next prompt; undefined when unknown, as after a compaction.
  resumableEntryUuid: string | null | undefined;
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly providerTurnOrdinal: number;
  readonly startedAt: DateTime.Utc;
  readonly itemOrdinals: Map<string, number>;
  readonly planIds: Map<string, OrchestrationV2PlanArtifact["id"]>;
  readonly assistant: {
    fallbackText: string;
    // Result-only replies of steered segments that ended before the current one.
    earlierFallbackText: string;
    fallbackNativeItemId: string;
    emittedNativeItemIds: Set<string>;
    // Text blocks stream as `${message.id}:text:${n}`; the block's snapshot has its own uuid.
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly streamItems: Map<
      string,
      {
        readonly startedAt: DateTime.Utc;
        status: "completed" | "interrupted";
        // Set when the block stops; the snapshot only corrects it.
        text: string | null;
      }
    >;
    // The root reply the latest assistant frame carried; a steer's aborted_streaming cuts it off.
    lastReply: {
      readonly nativeItemId: string;
      readonly text: string;
      readonly startedAt: DateTime.Utc;
    } | null;
    // The CLI repeats a notice that ends a prompt as the turn's result text.
    noticeTexts: Set<string>;
    // Stopped messages; text from a later message before any result withdraws their
    // unsnapshotted text blocks.
    readonly abandonedMessageIds: Set<string>;
  };
  readonly reasoning: {
    messageId: string | null;
    readonly streamBlocks: Map<number, string>;
    readonly nextBlockIndex: Map<string, number>;
    readonly snapshotBlockIndex: Map<string, number>;
    readonly snapshots: Set<string>;
    lastThinking: {
      readonly messageId: string;
      readonly itemId: string;
      readonly text: string;
      readonly followsThinking: boolean;
    } | null;
    readonly blocks: Map<
      string,
      { readonly startedAt: DateTime.Utc; readonly ordinal: number; text: string }
    >;
    cutOff?: boolean;
  };
  // Snapshots repeat message_start input, sometimes as zeros, so only fill gaps in streamed usage.
  // Compaction clears usage without forgetting the root request.
  // `requestedAt` starts the request's prompt cache lifetime.
  streamUsage: {
    readonly messageId: string;
    requestedAt?: DateTime.Utc;
    usage: ClaudeMessageUsage | null;
  } | null;
  compactionTokens: number | undefined;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly streamToolBlocks: Map<
    number,
    {
      readonly nativeItemId: string;
      readonly toolName: string;
      partialJson: string;
    }
  >;
  // A successful status can precede the boundary that supplies its token counts.
  compaction: Extract<OrchestrationV2TurnItem, { type: "compaction" }> | null;
  readonly ignoredTaskIds: Set<string>;
  readonly announcedUsageLimits: Set<string>;
  authenticationFailureMessage: string | undefined;
  readonly rejectedRateLimitTypes: Set<string>;
  readonly rateLimitResetTimes: Map<string, string | null>;
  latestAssistantRateLimit: {
    readonly type: string | null;
    readonly resetAt: string | null;
  } | null;
  // Set while this turn's latest compaction status reports a failure, with
  // Claude's error text when it sent one.
  compactionFailure: { readonly message: string | undefined } | null;
  // The title a `session_title_changed` frame reported; a `/rename` result applies it to the thread.
  nativeSessionTitle: string | null;
  // Steers end segments whose usage is excluded from the final result; bill them too, oldest first.
  readonly steeredSegmentUsage: Array<SDKResultMessage["usage"]>;
  // Set as finalization starts: a steer admitted later would stay pending
  // forever, so it fails and the orchestrator follows up instead.
  steersClosed: boolean;
  // Ledger growth of the steered segments; undefined once any segment's growth is unknown.
  steeredLedgerUsage: ClaudeLedgerUsage | undefined;
  readonly rootModels: Set<string>;
  readonly subagentsByTaskId: Map<string, ActiveClaudeSubagent>;
  readonly subagentsByToolUseId: Map<string, ActiveClaudeSubagent>;
  readonly promptUuid: string | null;
  promptEcho: "pending" | "confirmed";
  // MCP app notes this turn's prompt carries, recorded as delivered only if the turn completes.
  appContextOffered?: ReadonlyMap<string, string> | undefined;
  promptStarted: boolean;
  nativeWakeStarted: boolean;
  gatedFramesBeforeEcho: number;
  readonly heldRootFrames: Array<SDKMessage>;
  // Steers Claude has not started or echoed yet, by prompt uuid. Claude holds
  // a steer behind a running foreground tool call without saying so, and Stop
  // drops it unread.
  readonly pendingSteers: Map<
    string,
    {
      readonly messageId: MessageId;
      readonly text: string;
      /** The orchestrator requeues this steer if it stays unread, so nobody is asked to resend it. */
      readonly requeuedIfUnread: boolean;
      readonly direct: boolean;
      /**
       * The batch, by assistant message id, whose waiting calls a direct steer stops, and from when.
       * Only one: a CLI that never reports reading the steer would otherwise stop calls all turn.
       */
      stop?: { readonly batch: string; readonly at: number };
      readonly liveQuery: ClaudeLiveQueryContext;
      readonly pdfReservation: Effect.Success<ReturnType<typeof reserveClaudePdfBudget>>;
      readonly appContextCarried: ReadonlyMap<string, string> | undefined;
    }
  >;
  // Claude may settle a turn with a result that echoes only a steer's uuid.
  readonly steerUuids: Set<string>;
  readonly steerBackgroundMoves: Map<string, Latch.Latch>;
  /** Calls T3 asked Claude to move for a steer, and their batch; the agent was waiting on their results. */
  readonly movedForSteer: Map<string, string | undefined>;
  /** Calls turned away unrun so Claude reads a steer first. */
  readonly skippedForSteer: Set<string>;
  // Top-level tool uses without a result yet, in arrival order, keyed to their assistant message id.
  readonly unresolvedToolUseBatches: Map<string, string>;
  // Calls Claude Code blocked, by notice: a retry shares its row. One stands until Claude gets past
  // it. `batch` is the assistant message id.
  readonly blockedToolCalls: Map<
    string,
    { readonly nativeItemId: string; readonly batch: string | undefined; stands: boolean }
  >;
  // A completed result whose turn stays open while Claude still holds a steer; it settles the
  // turn if Claude drops that steer instead of starting it.
  heldResult: SDKResultMessage | undefined;
  // Claude can run another model than requested, such as when an organization disallows it.
  executedModel: string | undefined;
  // Fast was on when the turn started and has stayed on; turning it on later does not count.
  fastRequested: boolean;
  // Speed of the last reply; null when it named none, undefined before the first one.
  fastModeReplySpeed: "standard" | "fast" | null | undefined;
  // Claude Code keeps reporting Fast as on when the API refuses it, so only this text tells.
  fastModeRefusal: string | undefined;
}

interface ActiveClaudeProviderRetry {
  readonly retry: OrchestrationV2ProviderRetry;
  readonly failure: OrchestrationV2ProviderFailure;
  readonly startedAt: DateTime.Utc;
  readonly lastAttemptAt: DateTime.Utc;
  readonly expiryWatch: Fiber.Fiber<unknown>;
  readonly itemOrdinal: number;
}

interface ActiveClaudeSubagent {
  task: OrchestrationV2Subagent;
  readonly nativeTaskType: string | undefined;
  readonly confirmedOutcome: ProviderAdapter.ProviderAdapterSubagentOutcome | undefined;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly childThreadId: ThreadId;
  childThread: OrchestrationV2AppThread | null;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly turnItemId: OrchestrationV2TurnItem["id"];
  readonly turnItemOrdinal: number;
  // Clients group cards by launching turn; later updates can arrive during another turn.
  readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
  readonly runToolUseId: string | null;
  readonly effort: string | undefined;
  nextChildItemOrdinal: number;
  // Keyed on Claude's per-run id so a resumed run's result never replaces an earlier one.
  resultNativeItemId: string;
  resultItemOrdinal: number | null;
  lastAssistantText: string | null;
  lastAssistantMessageId: string | null;
  receivedStreamedStep: boolean;
  progressStepCount: number;
}

// A fresh CLI writes its session only after init, so exiting before then leaves nothing to resume.
const claudeQueryLeftNoSession = (query: ClaudeLiveQueryContext) =>
  !query.resumed && !query.receivedInit;

interface ClaudeLiveQueryContext {
  // What the process was opened with; a background compaction runs its copy the same way.
  readonly options: ClaudeAgentSdkQueryOptions;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  readonly queryPolicy: ClaudeRuntimeQueryPolicy;
  readonly mcpOverrides: ReturnType<typeof claudeMcpQueryOverrides>;
  nativeThreadId: string;
  readonly settingsCwd: string | null;
  readonly launchArgSettings: ClaudeSdkSettings | undefined;
  readonly query: ClaudeAgentSdkQuerySession;
  readonly queryPolicyKey: string;
  /** Leaves out what may change without ending background work: folders, renewed tokens and tools. */
  readonly backgroundWorkPolicyKey: string;
  selection: CompiledClaudeModelSelection;
  // A model change made during a turn; applied when the turn settles, before a wake can start.
  pendingSelection: CompiledClaudeModelSelection | undefined;
  readonly program: string | undefined;
  readonly startedWithApiModelId: string;
  readonly closed: Deferred.Deferred<void, never>;
  // The process is gone, but handling its exit can still wait for a replay to finish.
  streamEnded: boolean;
  lastTurn: ActiveClaudeTurnContext | null;
  // "early" echoes on the first frame; "acknowledged" confirms uuid acceptance, but resume turns can still precede the prompt.
  promptEchoMode: "unknown" | "acknowledged" | "early" | "result_only";
  // What the CLI was asked for; launch arguments can make it differ from the thread's mode.
  readonly requestedPermissionMode: PermissionMode;
  // The CLI may fall back from the requested mode on its first init frame.
  openedPermissionMode: PermissionMode;
  readonly resumed: boolean;
  receivedInit: boolean;
  // Until this process ends a turn, an init can belong to its report of work that ended before it.
  endedTurn: boolean;
  // Such an init, until a frame shows that Claude started a turn.
  unprovenInit: SDKMessage | undefined;
  readonly replyProgress: ClaudeReplyProgress;
  readonly canRetryMcp: boolean;
  // Init listed a server still connecting or needing a sign-in; a result checks which it was.
  checkMcpStartup: boolean;
  // From system/init; feature-detects control requests such as MCP Apps.
  capabilities: ReadonlySet<string>;
  claudeCodeVersion: string | undefined;
  resumesAtThinking: boolean;
  permissionMode: PermissionMode;
  stopping: boolean;
  // A turn that had not attached when the CLI exited fails its start with this cause.
  exitCause: Cause.Cause<ClaudeAgentSdkQueryRunnerError> | undefined;
  readonly subagentsFromEarlierProcesses: ReadonlySet<ActiveClaudeSubagent>;
  // Subagents this process still ran when a replacement took over; only its exit can end them.
  handedOffSubagents: ReadonlySet<ActiveClaudeSubagent>;
  // The SDK's model ledger at the last result; only a fresh session starts at zero.
  modelLedger: ClaudeModelLedger | undefined;
  // Per process, not per session: a relative temp dir follows the cwd this CLI
  // was launched in, and a later turn's cwd can differ.
  readonly taskOutputRoot: string | undefined;
  // The project folder in it: Claude's name for that cwd, or where a search last found a file.
  readonly taskOutputProjectDir: Ref.Ref<string>;
  readonly fallbackTaskOutputRoots: Effect.Effect<ReadonlyArray<string>>;
  // Root messages this process streamed; what it holds beyond the history it resumed.
  readonly emittedMessageUuids: Set<string>;
  openBackgroundWaits: Map<string, string> | null;
  transcriptPath: string | undefined;
  // Set once this process runs a skill with hooks of its own; they last until it exits.
  hasSkillHooks: boolean;
}

/** Claude runs `/name` only when it starts the message's last text block. */
function claudeCommandName(message: SDKUserMessage): string | undefined {
  const { content } = message.message;
  const last = typeof content === "string" ? content : content.at(-1);
  const text = typeof last === "string" ? last : last?.type === "text" ? last.text : "";
  return /^\/(\S+)/u.exec(text)?.[1];
}

// Once T3 stops the process or its output ends, it takes no further input.
const hasClaudeQueryEnded = (query: ClaudeLiveQueryContext): boolean =>
  query.stopping || query.streamEnded;

interface ActiveClaudeToolCall {
  readonly nativeItemId: string;
  readonly toolName: string;
  readonly classification: ClaudeToolClassification;
  readonly input: ClaudeNativeToolInput;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
  readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly presentation?: ClaudeToolPresentation;
  readonly streamed?: boolean;
  backgrounded?: boolean;
  /** Stop caught the call while its approval was still unanswered, so it never ran. */
  stoppedAwaitingApproval?: boolean;
}

interface ClaudeSubagentProjectionTarget {
  readonly childThreadId: ThreadId;
  readonly childRootNodeId: OrchestrationV2ExecutionNode["id"];
  readonly nextOrdinal: () => number;
  readonly toolCalls: Map<string, ActiveClaudeToolCall>;
  readonly stopRequestedAt?: number | undefined;
}

/** Claude writes blocks separately with stop_reason null until the last.
 * Missing stop_reason keeps the turn open; pre-tool text is not the reply. */
function isClaudeTranscriptTurnEnd(entry: unknown): boolean {
  if (field(entry, "type") !== "assistant") return false;
  const stopReason = field(field(entry, "message"), "stop_reason");
  return typeof stopReason === "string" && stopReason !== "tool_use";
}

function isClaudeTranscriptConversationLine(
  entry: unknown,
): entry is SDKAssistantMessage | SDKUserMessage {
  const type = field(entry, "type");
  const content = field(field(entry, "message"), "content");
  return (
    typeof field(entry, "uuid") === "string" &&
    ((type === "assistant" && Array.isArray(content)) ||
      (type === "user" && (Array.isArray(content) || typeof content === "string")))
  );
}

/** Folds transcript lines into the closing reply: the text of the last message, unless other work follows it. */
function claudeTranscriptReply(
  reply: { readonly messageId: unknown; readonly text: string } | undefined,
  line: unknown,
) {
  if (!isClaudeTranscriptConversationLine(line)) return reply;
  const text = line.type === "assistant" ? textFromClaudeContent(line.message.content) : "";
  if (line.type !== "assistant" || text.length === 0) return undefined;
  const messageId: unknown = line.message.id;
  // Claude writes the blocks of one message as separate lines.
  return {
    messageId,
    text:
      typeof messageId === "string" && messageId === reply?.messageId
        ? `${reply.text}\n${text}`
        : text,
  };
}

interface PendingClaudeSubagentLaunch {
  readonly model?: string;
  readonly effort?: string;
  readonly ownerToolUseId?: string;
}

function canonicalClaudeSubagentModel(catalog: ClaudeModelCatalog, model: string): string {
  return resolveClaudeModelSlug(catalog, model);
}

function claudeSubagentModelSelection(
  catalog: ClaudeModelCatalog,
  instanceId: ModelSelection["instanceId"],
  model: string,
  effort: string | undefined,
): ModelSelection {
  const descriptor = getClaudeCatalogModelCapabilities(catalog, model).optionDescriptors?.find(
    (candidate) => candidate.id === "effort",
  );
  const offered =
    effort !== undefined &&
    descriptor?.type === "select" &&
    descriptor.options.some((option) => option.id === effort);
  return { instanceId, model, ...(offered ? { options: [{ id: "effort", value: effort }] } : {}) };
}

const PENDING_CLAUDE_SUBAGENT_CAP = 64;
const PENDING_CLAUDE_SUBAGENT_FRAME_CAP = 256;

function rememberPendingClaudeSubagentLaunch(
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  launch: PendingClaudeSubagentLaunch,
): void {
  pending.set(toolUseId, { ...pending.get(toolUseId), ...launch });
  if (pending.size <= PENDING_CLAUDE_SUBAGENT_CAP) {
    return;
  }
  const oldest = pending.keys().next();
  if (!oldest.done) {
    pending.delete(oldest.value);
  }
}

function rememberClaudeSubagentLaunch(
  catalog: ClaudeModelCatalog,
  context: ActiveClaudeTurnContext,
  pending: Map<string, PendingClaudeSubagentLaunch>,
  toolUseId: string,
  input: ClaudeNativeToolInput,
  ownerToolUseId: string | null,
): void {
  if (context.subagentsByToolUseId.has(toolUseId)) return;
  const requested = firstStringInputField(input, ["model"]);
  const model =
    requested !== "inherit"
      ? requested && canonicalClaudeSubagentModel(catalog, requested)
      : ownerToolUseId === null
        ? context.input.modelSelection.model
        : undefined;
  const effort = firstStringInputField(input, ["effort"]);
  const launch: PendingClaudeSubagentLaunch = {
    ...(model === undefined || pending.get(toolUseId)?.model !== undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(ownerToolUseId === null ? {} : { ownerToolUseId }),
  };
  if (
    launch.model !== undefined ||
    launch.effort !== undefined ||
    launch.ownerToolUseId !== undefined
  ) {
    rememberPendingClaudeSubagentLaunch(pending, toolUseId, launch);
  }
}

type ClaudeApprovalResponse = {
  readonly decision: ProviderApprovalDecision;
  readonly feedback?: string;
};

type PendingClaudeRuntimeRequest =
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly decision: Deferred.Deferred<ClaudeApprovalResponse, never>;
      readonly toolUseId?: string;
    }
  | {
      readonly type: "user_input";
      readonly answers: Deferred.Deferred<ProviderUserInputAnswers, never>;
    };

function claudeUserInputQuestions(input: unknown): ReadonlyArray<OrchestrationV2UserInputQuestion> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const questions =
    typeof value === "object" && value !== null ? Reflect.get(value, "questions") : undefined;
  if (!Array.isArray(questions)) return [];
  return questions.flatMap((value: unknown, index: number) => {
    if (typeof value !== "object" || value === null) return [];
    const record = value as Record<string, unknown>;
    const question = typeof record.question === "string" ? record.question.trim() : "";
    if (question.length === 0) return [];
    const header =
      typeof record.header === "string" && record.header.trim().length > 0
        ? record.header.trim()
        : `Question ${index + 1}`;
    const options = Array.isArray(record.options)
      ? record.options.flatMap((option) => {
          if (typeof option !== "object" || option === null) return [];
          const optionRecord = option as Record<string, unknown>;
          const label = typeof optionRecord.label === "string" ? optionRecord.label.trim() : "";
          if (label.length === 0) return [];
          const description =
            typeof optionRecord.description === "string" ? optionRecord.description.trim() : "";
          return [
            {
              label,
              description: description || label,
              ...(typeof optionRecord.preview === "string"
                ? { preview: optionRecord.preview }
                : {}),
            },
          ];
        })
      : [];
    return [
      {
        id: question,
        header,
        question,
        options,
        multiSelect: record.multiSelect === true,
      },
    ];
  });
}

function claudeSdkUserInputAnswers(
  answers: ProviderUserInputAnswers,
): NonNullable<AskUserQuestionInput["answers"]> {
  return Object.fromEntries(
    Object.entries(answers).map(([question, answer]) => [
      question,
      Array.isArray(answer)
        ? answer.filter((value): value is string => typeof value === "string").join(", ")
        : typeof answer === "string"
          ? answer
          : String(answer ?? ""),
    ]),
  );
}

function claudeTodoSteps(input: unknown): ReadonlyArray<OrchestrationV2PlanStep> {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const todos =
    typeof value === "object" && value !== null ? Reflect.get(value, "todos") : undefined;
  if (!Array.isArray(todos)) return [];
  return todos.flatMap((todo, index) => {
    if (typeof todo !== "object" || todo === null) return [];
    const text =
      typeof Reflect.get(todo, "content") === "string"
        ? String(Reflect.get(todo, "content")).trim()
        : "";
    if (text.length === 0) return [];
    const nativeStatus = Reflect.get(todo, "status");
    return [
      {
        id: `todo-${index}`,
        text,
        status:
          nativeStatus === "completed"
            ? "completed"
            : nativeStatus === "in_progress"
              ? "running"
              : "pending",
      },
    ];
  });
}

type ClaudeTaskList = ReadonlyMap<string, Omit<OrchestrationV2PlanStep, "id">>;

function claudeTaskField(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function claudeTaskString(value: unknown, key: string): string | undefined {
  const field = claudeTaskField(value, key);
  return typeof field === "string" && field.trim().length > 0 ? field.trim() : undefined;
}

// A Claude Code mod can hold a tool call until the user acts in its terminal
// pane. T3 cannot provide the requested pane interaction.
// Passive panes never request focus and keep working.
function claudeFocusRequestedPanePlugin(message: SDKMessage): string | null {
  if (message.type !== "system" || claudeTaskField(message, "subtype") !== "ui_panes") return null;
  const paneId = claudeTaskString(message, "focus_requested_id");
  if (paneId === undefined) return null;
  const panes = claudeTaskField(message, "panes");
  const pane = Array.isArray(panes)
    ? panes.find((entry) => claudeTaskField(entry, "id") === paneId)
    : undefined;
  return claudeTaskString(pane, "plugin") ?? paneId;
}

function claudeTaskStatus(value: unknown): OrchestrationV2PlanStep["status"] | undefined {
  switch (value) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    default:
      return undefined;
  }
}

function applyClaudeTaskTool(
  tasks: ClaudeTaskList,
  toolName: string,
  input: unknown,
  result: unknown,
): ClaudeTaskList | undefined {
  if (toolName === "TaskList") {
    const listed = claudeTaskField(result, "tasks");
    if (!Array.isArray(listed)) return undefined;
    const next = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    for (const task of listed) {
      const id = claudeTaskString(task, "id");
      const text = claudeTaskString(task, "subject");
      const status = claudeTaskStatus(claudeTaskField(task, "status"));
      if (id !== undefined && text !== undefined && status !== undefined) {
        next.set(id, { text, status });
      }
    }
    return next.size === 0 && tasks.size === 0 ? undefined : next;
  }
  if (toolName === "TaskCreate") {
    const created = claudeTaskField(result, "task");
    const fromText = claudeCreatedTaskFromText(result);
    const id = claudeTaskString(created, "id") ?? fromText?.id;
    const text =
      claudeTaskString(created, "subject") ??
      fromText?.subject ??
      claudeTaskString(input, "subject");
    if (id === undefined || text === undefined) return undefined;
    return new Map(tasks).set(id, { text, status: "pending" });
  }
  if (
    toolName !== "TaskUpdate" ||
    claudeTaskField(result, "success") === false ||
    (typeof result === "string" && !result.startsWith("Updated task #"))
  ) {
    return undefined;
  }
  const id = claudeTaskString(input, "taskId") ?? claudeTaskString(result, "taskId");
  const task = id === undefined ? undefined : tasks.get(id);
  if (id === undefined || task === undefined) return undefined;
  const nativeStatus = claudeTaskField(input, "status");
  if (nativeStatus === "deleted") {
    const next = new Map(tasks);
    next.delete(id);
    return next;
  }
  const text = claudeTaskString(input, "subject") ?? task.text;
  const status = claudeTaskStatus(nativeStatus) ?? task.status;
  if (text === task.text && status === task.status) return undefined;
  return new Map(tasks).set(id, { text, status });
}

// Subagent results carry no structured `tool_use_result`, only the text
// "Task #3 created successfully: <subject>".
function claudeCreatedTaskFromText(
  result: unknown,
): { readonly id: string; readonly subject: string } | undefined {
  const match =
    typeof result === "string" ? /^Task #(\S+) created successfully: (.+)$/s.exec(result) : null;
  return match === null ? undefined : { id: match[1]!, subject: match[2]!.trim() };
}

const CLAUDE_TASK_TOOL_NAMES = new Set(["TaskCreate", "TaskUpdate", "TaskList"]);
/** Calls that only plan or report, so they never show that Claude got past a blocked call. */
const CLAUDE_BOOKKEEPING_TOOL_NAMES = new Set([
  ...CLAUDE_TASK_TOOL_NAMES,
  "TaskGet",
  "TodoWrite",
  "ToolSearch",
  "SendUserMessage",
  `mcp__t3-code__${SEND_TO_USER_TOOL_NAME}`,
]);
// A forked skill's or stopped agent's notification summary only repeats its title.
function claudeNotificationResult(
  summary: string | undefined,
  title: string | null | undefined,
): string | undefined {
  return summary === title ? undefined : summary;
}

// A background fork's Skill result only acknowledges the launch; its notification settles it.
const decodeClaudeForkedSkillResult = Schema.decodeUnknownOption(
  Schema.Struct({
    status: Schema.Literal("forked"),
    background: Schema.optional(Schema.Literal(false)),
    agentId: Schema.String,
    result: Schema.String,
  }),
);
const decodeClaudeTaskFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      subject: TrimmedNonEmptyString,
      status: Schema.Literals(["pending", "in_progress", "completed"]),
      metadata: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);

function claudeTaskListId(environment: NodeJS.ProcessEnv, threadId: ThreadId): string {
  return environment.CLAUDE_CODE_TASK_LIST_ID?.trim() || threadId;
}

const claudeTaskListDirectory = Effect.fnUntraced(function* (
  environment: NodeJS.ProcessEnv,
  cwd: string | null | undefined,
  listId: string,
) {
  const path = yield* Path.Path;
  const configDirOverride = environment.CLAUDE_CONFIG_DIR?.trim();
  const configDir = configDirOverride
    ? path.resolve(cwd ?? ".", configDirOverride)
    : yield* resolveClaudeHomePath({ homePath: "" });
  return path.join(configDir, "tasks", listId.replace(/[^a-zA-Z0-9_-]/g, "-"));
});

// Sessions started before T3 set CLAUDE_CODE_TASK_LIST_ID keep their tasks under the session id.
const adoptClaudeSessionTaskList = Effect.fnUntraced(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
    readonly resumedSessionId: string;
  }) {
    if (input.environment.CLAUDE_CODE_TASK_LIST_ID?.trim()) return;
    const fileSystem = yield* FileSystem.FileSystem;
    const target = yield* claudeTaskListDirectory(input.environment, input.cwd, input.threadId);
    if (yield* fileSystem.exists(target)) return;
    const source = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      input.resumedSessionId,
    );
    if (!(yield* fileSystem.exists(source))) return;
    yield* fileSystem.copy(source, target);
  },
  (effect) => Effect.ignore(effect),
);

const readClaudeTaskList = Effect.fnUntraced(
  function* (input: {
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string | null | undefined;
    readonly threadId: ThreadId;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* claudeTaskListDirectory(
      input.environment,
      input.cwd,
      claudeTaskListId(input.environment, input.threadId),
    );
    const tasks = new Map<string, Omit<OrchestrationV2PlanStep, "id">>();
    const names = (yield* fileSystem.readDirectory(directory))
      .filter((name) => /^\d+\.json$/.test(name))
      .toSorted((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
    for (const name of names) {
      const contents = yield* fileSystem
        .readFileString(path.join(directory, name))
        .pipe(Effect.orElseSucceed(() => ""));
      const task = Option.getOrUndefined(decodeClaudeTaskFile(contents));
      if (task === undefined || task.metadata?._internal) continue;
      tasks.set(task.id, {
        text: task.subject,
        status: task.status === "in_progress" ? "running" : task.status,
      });
    }
    return tasks;
  },
  Effect.orElseSucceed((): ClaudeTaskList | undefined => undefined),
);

function claudeTaskSteps(tasks: ClaudeTaskList): ReadonlyArray<OrchestrationV2PlanStep> {
  return [...tasks].map(([id, task]) => ({ id: `task-${id}`, ...task }));
}

function claudeProposedPlan(input: unknown): string | null {
  const value =
    typeof input === "object" && input !== null && Reflect.get(input, "type") === "record"
      ? Reflect.get(input, "value")
      : input;
  const plan = typeof value === "object" && value !== null ? Reflect.get(value, "plan") : undefined;
  return typeof plan === "string" && plan.trim().length > 0 ? plan.trim() : null;
}

type LoginCheck = (credential?: string | null) => Effect.Effect<boolean>;

export interface ClaudeAdapterOptions {
  readonly instanceId: ProviderInstanceId;
  readonly settings: ClaudeSettings;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly environment: NodeJS.ProcessEnv;
  readonly attachmentsDir: string;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly queryRunner: ClaudeAgentSdkQueryRunnerShape;
  readonly scopedLimitNames?: Ref.Ref<ClaudeScopedLimitNames>;
  readonly onUsageLimits?: (
    update: ProviderUsageLimitsReport,
    cwd: string | null,
    login: LoginCheck,
  ) => Effect.Effect<void>;
  readonly captureUsageLogin?: (launchToken: string | undefined) => Effect.Effect<LoginCheck>;
  /**
   * Called with the requested cwd on a process's first init message, after its synchronous
   * SessionStart hooks have run, so cwd-keyed workspace scans can be refreshed.
   */
  readonly onSessionInit?: (cwd: string) => Effect.Effect<void>;
  /**
   * Applies Claude Code's reported model ids for a turn's cwd, so turns send ids its backend
   * accepts. Defaults to the catalog unchanged.
   */
  readonly routeModelCatalog?: (
    catalog: ClaudeModelCatalog,
    cwd: string | null,
    launchSettings?: ClaudeSdkSettings,
  ) => Effect.Effect<ClaudeModelCatalog>;
  readonly continuationRequests?: {
    readonly offer: (
      request: ProviderContinuationRequests.ProviderContinuationRequest,
    ) => Effect.Effect<void>;
  };
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly resolveSettings?: typeof resolveClaudeSettings;
}

export const makeClaudeAdapter = Effect.fn("makeClaudeAdapter")(function* (
  adapterOptions: ClaudeAdapterOptions,
) {
  // Only keep a digest. Commands, URLs and environment values can contain credentials.
  const stalledMcpServers = new Map<string, number>();
  const startupKey = (
    options: ClaudeAgentSdkQueryOptions,
    program: string | undefined,
    name: string,
  ) =>
    NodeCrypto.hash(
      "sha256",
      encodeClaudeJson([program, options.cwd, name, options.mcpServers?.[name]]),
    );
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const gatewaySignInRequired = (threadId: ThreadId, server: string) =>
    mcpSessions
      .read(threadId)
      .pipe(
        Effect.flatMap((session) =>
          session?.gatewaySignInRequired === undefined
            ? Effect.succeed(false)
            : session.gatewaySignInRequired(server),
        ),
      );
  const currentSettings = Option.isSome(serverSettings)
    ? serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
    : Effect.undefined;
  // `onElicitation` shows T3 Code's own requests and passes on the person's answer to each.
  yield* mcpSessions.showsApprovalRequests(adapterOptions.instanceId);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { attachmentsDir, fileSystem, path, random, idAllocator, queryRunner } = adapterOptions;
  const loadModelCatalog = (
    adapterOptions.modelCatalog ?? Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG)
  ).pipe(
    Effect.map((catalog) => scopeClaudeModelCatalog(catalog, adapterOptions.settings.customModels)),
  );
  // Reloaded at each turn and steer so downloaded manifest updates apply without a release.
  let modelCatalog = yield* loadModelCatalog;
  // Results report the window Claude Code compacts against; outside the catalog it is the only source.
  const reportedContextWindows = new Map<string, number>();
  // A resumed session's result totals include its earlier turns; this anchor outlives idle release.
  const modelLedgers = new Map<string, ClaudeModelLedger>();
  // Idle release closes the runtime, but the resumed Claude session retains the same context.
  const adoptedCompactions = new Map<string, { inputTokens?: number }>();
  const claudeContextWindow = (
    modelSelection: ModelSelection,
    catalog = modelCatalog,
  ): number | null =>
    resolveClaudeCatalogContextWindowTokens(catalog, modelSelection) ??
    claudeReportedContextWindow(
      reportedContextWindows,
      compileClaudeModelSelection(modelSelection, catalog).apiModelId,
    ) ??
    null;
  const continuationRequests = adapterOptions.continuationRequests ?? {
    offer: () => Effect.void,
  };
  const homePath = yield* resolveClaudeHomePath(
    adapterOptions.settings,
    adapterOptions.environment,
  ).pipe(Effect.provideService(Path.Path, path));
  const hostEnvironment = yield* HostProcess.Environment;
  const hostPlatform = yield* HostProcess.Platform;
  const hostHome = yield* HostProcess.HomeDirectory;
  const customHome =
    adapterOptions.settings.homePath.trim().length > 0 ||
    adapterOptions.environment.CLAUDE_CONFIG_DIR !== hostEnvironment.CLAUDE_CONFIG_DIR;
  const announcedBypassDowngrades = new Set<ThreadId>();
  // Native session ids, so a resumed session does not repeat its notice.
  const announcedAutoFallbacks = new Set<string>();
  const announcedFastModeNotices = new Set<string>();
  // Sessions Claude Code reported gone on resume; resumeThread fails them into a fresh session.
  // Adapter-wide because an idle provider session closes before the user resends.
  const missingNativeThreads = new Set<string>();
  const resolveSettings = adapterOptions.resolveSettings ?? resolveClaudeSettings;
  const resolveBypassAvailability = (cwd: string | null) =>
    resolveClaudeModeAvailability({
      settings: adapterOptions.settings,
      homePath,
      customHome,
      cwd,
      fileSystem,
      path,
      resolveSettings,
    });
  const routeModelCatalog = adapterOptions.routeModelCatalog ?? Effect.succeed;

  // Claude Code's own subagent TTL setting, in its precedence order. Unset or unreadable means
  // Anthropic's default applies.
  const resolveSubagentPromptCacheTtl = Effect.fn("ClaudeAdapter.resolveSubagentPromptCacheTtl")(
    function* (cwd: string | null) {
      const fromEnvironment = decodeClaudePromptCacheTtl(
        adapterOptions.environment.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
      );
      if (Option.isSome(fromEnvironment)) return fromEnvironment.value;
      const resolved = yield* Effect.tryPromise({
        try: () =>
          resolveSettings({
            ...(cwd === null ? {} : { cwd }),
            settingSources: customHome ? ["project", "local"] : ["user", "project", "local"],
          }),
        catch: (cause) => queryRunnerError(cause, "resolveSettings"),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const home = customHome
        ? yield* fileSystem.readFileString(path.join(homePath, "settings.json")).pipe(
            Effect.flatMap(decodeClaudeSubagentCacheSettings),
            Effect.orElseSucceed(() => ({ subagentPromptCacheTtl: undefined })),
          )
        : undefined;
      return resolved?.effective.subagentPromptCacheTtl ?? home?.subagentPromptCacheTtl;
    },
  );

  // Read a fresh snapshot per turn; settings can change while the SDK process stays alive.
  // Precedence: --settings > root local > cwd local > project > user > process environment.
  const readSettingsSnapshot = Effect.fn("ClaudeAdapter.readSettingsSnapshot")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const rawFiles = yield* Effect.forEach(
      [
        ...(yield* claudeProjectSettingsPaths(cwd, fileSystem, path)),
        path.join(homePath, "settings.json"),
      ],
      (filePath) => fileSystem.readFileString(filePath).pipe(Effect.orElseSucceed(() => undefined)),
      { concurrency: "unbounded" },
    );
    const contents = rawFiles.filter((raw): raw is string => raw !== undefined);
    const envSources = [
      launchArgSettings?.env,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeEnvSettings(raw))?.env),
      adapterOptions.environment,
    ];
    const readEnv = (name: string) => {
      for (const source of envSources) {
        const value = source?.[name];
        if (typeof value === "string") return value;
      }
      return undefined;
    };
    return { contents, readEnv, envSources };
  });
  const mcpWaitVariables = [
    "MCP_TIMEOUT",
    "MCP_CONNECTION_NONBLOCKING",
    "MCP_CONNECT_TIMEOUT_MS",
    "CLAUDE_CODE_MCP_STARTUP_WAIT_MS",
  ];
  const hasMcpWait = (env: Readonly<Record<string, unknown>> | undefined) =>
    env !== undefined &&
    Object.keys(env).some(
      (name) =>
        env[name] !== undefined &&
        mcpWaitVariables.includes(hostPlatform === "win32" ? name.toUpperCase() : name),
    );
  const resolveStartupSettings = Effect.fn("ClaudeAdapter.resolveStartupSettings")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const { readEnv, envSources } = yield* readSettingsSnapshot(cwd, launchArgSettings);
    return {
      toolSearchOverride: claudeToolSearchOverride(readEnv("ENABLE_TOOL_SEARCH")),
      allowMcpRetry: !envSources.some(hasMcpWait),
    };
  });
  // Claude writes a task's output under one root only, so these need no precedence. It ignores
  // project and local settings for its temp folder.
  const settingsTaskOutputRoots = Effect.fn("ClaudeAdapter.settingsTaskOutputRoots")(function* (
    cwd: string | null,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const files = [path.join(homePath, "settings.json")];
    for (const managed of claudeManagedSettingsPaths(
      path,
      hostPlatform,
      adapterOptions.environment,
    )) {
      const dropIns = path.join(path.dirname(managed), "managed-settings.d");
      const names = yield* fileSystem
        .readDirectory(dropIns)
        .pipe(Effect.orElseSucceed((): string[] => []));
      files.push(
        managed,
        ...names.filter((name) => name.endsWith(".json")).map((name) => path.join(dropIns, name)),
      );
    }
    const contents = yield* Effect.forEach(
      files,
      (file) => fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => undefined)),
      { concurrency: "unbounded" },
    );
    return [
      launchArgSettings?.env,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeEnvSettings(raw))?.env),
    ].flatMap((env) => {
      const settingsEnv = Object.fromEntries(
        Object.entries(env ?? {}).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      );
      const root = claudeTaskOutputRoot(
        { ...adapterOptions.environment, ...settingsEnv },
        path,
        cwd,
        hostPlatform,
      );
      return root === undefined ? [] : [root];
    });
  });
  // Claude Code connects Chrome in SDK sessions only when asked at startup. With browser access on
  // and no explicit choice, offer CLAUDE_CODE_ENABLE_CFC=1 as a process default when the machine
  // running Claude has the extension. User and managed settings env still win over it in Claude.
  const resolveClaudeInChrome = Effect.fn("ClaudeAdapter.resolveClaudeInChrome")(
    function* (browserToolsAvailable: boolean, cwd: string | null) {
      // Windows env names ignore case, so an existing Claude_Code_Enable_Cfc is still a choice.
      // Node's Windows spawn keeps the first case-insensitive match in sorted key order.
      const instanceEnv = (name: string) => {
        const environment = adapterOptions.environment;
        if (hostPlatform !== "win32") return environment[name];
        const key = Object.keys(environment)
          .sort()
          .find((key) => key.toUpperCase() === name);
        return key === undefined ? undefined : environment[key];
      };
      if (!browserToolsAvailable || instanceEnv("CLAUDE_CODE_ENABLE_CFC") !== undefined)
        return false;
      const launchArgs = parseCliArgs(
        adapterOptions.settings.launchArgs,
        claudeLaunchArgParseOptions,
      ).flags;
      if (launchArgs.chrome !== undefined || launchArgs["no-chrome"] !== undefined) return false;
      const host = { platform: hostPlatform, home: hostHome, environment: hostEnvironment };
      if (!(yield* hasClaudeInChromeExtension(host))) return false;
      // Claude resolves a relative CLAUDE_CONFIG_DIR against its own cwd, the server cwd when null.
      const configDir = instanceEnv("CLAUDE_CONFIG_DIR")?.trim();
      const accountConfigPath = configDir
        ? path.resolve(cwd ?? ".", configDir, ".claude.json")
        : path.join(hostHome, ".claude.json");
      return (yield* readClaudeInChromeDefaultEnabled(accountConfigPath)) !== false;
    },
    Effect.timeoutOrElse({ duration: "250 millis", orElse: () => Effect.succeed(false) }),
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(Path.Path, path),
  );

  const resolveAutoCompactWindow = Effect.fn("ClaudeAdapter.resolveAutoCompactWindow")(function* (
    cwd: string | null,
    modelSelection: ModelSelection,
    launchArgSettings: ClaudeSdkSettings | undefined,
  ) {
    const launchEnvString = (name: string) => {
      const value = launchArgSettings?.env?.[name];
      return typeof value === "string" ? value : undefined;
    };
    // Launch flags have highest precedence; return early without touching disk when compaction is off.
    if (
      isClaudeEnvTruthy(launchEnvString("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(launchEnvString("DISABLE_AUTO_COMPACT")) ||
      launchArgSettings?.autoCompactEnabled === false
    ) {
      return "";
    }
    const { contents, readEnv } = yield* readSettingsSnapshot(cwd, launchArgSettings);
    // With auto-compaction off Claude never compacts, so there is no threshold to report.
    if (
      isClaudeEnvTruthy(readEnv("DISABLE_COMPACT")) ||
      isClaudeEnvTruthy(readEnv("DISABLE_AUTO_COMPACT"))
    ) {
      return "";
    }
    const compactSources = [
      launchArgSettings,
      ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
    ];
    const explicitEnabled = compactSources.find(
      (entry) => typeof entry?.autoCompactEnabled === "boolean",
    );
    if (explicitEnabled?.autoCompactEnabled === false) return "";
    if (adapterOptions.settings.autoCompactWindow !== "")
      return adapterOptions.settings.autoCompactWindow;
    const validWindow = (value: unknown) => {
      const selected = Option.getOrUndefined(decodeClaudeCompactWindow(value));
      return typeof selected === "number" && selected >= 100_000 && selected <= 1_000_000
        ? String(selected)
        : undefined;
    };
    // Claude gives CLAUDE_CODE_AUTO_COMPACT_WINDOW precedence over the autoCompactWindow keys.
    const envValue = readEnv("CLAUDE_CODE_AUTO_COMPACT_WINDOW");
    const envWindow =
      envValue === undefined ? undefined : validWindow(parseClaudeEnvTokenCount(envValue));
    if (envWindow !== undefined) return envWindow;
    const model = compileClaudeModelSelection(modelSelection).apiModelId.replace(/\[1m\]$/i, "");
    const windowFrom = (settings: unknown) => {
      if (typeof settings !== "object" || settings === null) return undefined;
      const models = Reflect.get(settings, "modelSettings");
      const modelSetting =
        typeof models === "object" && models !== null ? Reflect.get(models, model) : undefined;
      const modelWindow =
        typeof modelSetting === "object" && modelSetting !== null
          ? Reflect.get(modelSetting, "autoCompactWindow")
          : undefined;
      return modelWindow === "auto"
        ? ""
        : (validWindow(modelWindow) ?? validWindow(Reflect.get(settings, "autoCompactWindow")));
    };
    for (const entry of compactSources) {
      const value = windowFrom(entry);
      if (value !== undefined) return value;
    }
    return "";
  });

  const userInvocableSkills = (cwd: string | null, hookSkills?: Set<string>) =>
    discoverClaudeSkills(
      adapterOptions.settings,
      cwd ?? undefined,
      adapterOptions.environment,
    ).pipe(
      Effect.tap((skills) =>
        Effect.sync(() => {
          hookSkills?.clear();
          for (const skill of skills) if (skill.addsSessionHooks) hookSkills?.add(skill.name);
        }),
      ),
      Effect.map(
        (skills) =>
          new Map(
            skills
              .filter((skill) => skill.enabled && skill.userInvocable !== false)
              .map((skill) => [skill.name, skill]),
          ),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  // The skills each running turn loaded at its start, so promotion can check a message without disk I/O.
  const runningTurnSkills = new Map<
    string,
    { readonly providerTurnId: string; readonly skills: ReadonlyMap<string, ClaudeSkillTarget> }
  >();

  const claudeProjectsDirFor = Effect.fnUntraced(function* (cwd: string | null) {
    const configuredDir = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim() ?? "";
    return path.join(
      configuredDir.length > 0
        ? path.resolve(cwd ?? "", configuredDir)
        : path.join(yield* HostProcess.HomeDirectory, ".claude"),
      "projects",
    );
  });

  const locateClaudeTranscriptFor = Effect.fnUntraced(function* (
    cwd: string | null,
    nativeThreadId: string,
    options?: { readonly skipEmpty?: boolean },
  ) {
    const projectsDir = yield* claudeProjectsDirFor(cwd);
    let newest: { readonly path: string; readonly mtime: number } | undefined;
    const candidates = yield* Effect.forEach(
      directoryCandidateNames(yield* fileSystem.readDirectoryEntries(projectsDir)),
      (project) => {
        const candidate = path.join(projectsDir, project, `${nativeThreadId}.jsonl`);
        return fileSystem.stat(candidate).pipe(
          Effect.option,
          Effect.map((info) => ({ candidate, info })),
        );
      },
      { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
    );
    for (const { candidate, info } of candidates) {
      if (Option.isNone(info) || info.value.type !== "File") continue;
      if (options?.skipEmpty && info.value.size === 0n) continue;
      const mtime = Option.getOrUndefined(info.value.mtime)?.getTime() ?? 0;
      if (newest === undefined || mtime > newest.mtime) newest = { path: candidate, mtime };
    }
    return newest?.path;
  });

  const readTail = (transcriptPath: string, maxBytes: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* fileSystem.open(transcriptPath, { flag: "r" });
        const size = Number((yield* handle.stat).size);
        // Include one byte before a cut so the first split piece is empty when
        // the window starts on a line boundary, or the partial line otherwise.
        const cut = size > maxBytes;
        const start = cut ? size - maxBytes - 1 : 0;
        yield* handle.seek(BigInt(start), "start");
        const bytes = yield* handle.readAlloc(size - start);
        const isShort = Option.getOrUndefined(bytes)?.length !== size - start;
        // A short probe can miss a later emitted message. Let the normal scan decide.
        if (cut && maxBytes === CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES && isShort) {
          return { lines: [], wholeFile: false, isIncomplete: true };
        }
        const lines = (Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "").split(
          "\n",
        );
        // The last piece is empty or a line Claude is still writing.
        const endsMidLine = lines.pop() !== "";
        if (cut) lines.shift();
        return { lines, wholeFile: !cut, isIncomplete: isShort || endsMidLine };
      }),
    );

  // The newest lines of a transcript, for a lookup that reads the whole file when they do not
  // settle it. Empty when they cannot be trusted to be the file's last lines.
  const newestTranscriptLines = (transcriptPath: string) =>
    readTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES).pipe(
      Effect.map((tail) => (tail.isIncomplete ? [] : tail.lines)),
      Effect.orElseSucceed((): Array<string> => []),
    );

  const recordedSteers = Effect.fnUntraced(
    function* (cwd: string | null, nativeThreadId: string) {
      const transcriptPath = yield* locateClaudeTranscriptFor(cwd, nativeThreadId);
      if (transcriptPath === undefined) return [];
      const { lines } = yield* readTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES);
      const recorded: string[] = [];
      for (const line of lines) {
        if (!line.includes("absorbed_mid_turn")) continue;
        const entry = decodeClaudeAbsorbedSteer(line);
        if (Option.isSome(entry)) recorded.push(entry.value.commandUuid);
      }
      return recorded;
    },
    // Opening a file can be uninterruptible. Bound the join, not the I/O cleanup,
    // so a stalled mount cannot hold Stop or the next turn open.
    (lookup) =>
      lookup.pipe(
        Effect.forkDetach,
        Effect.flatMap((read) =>
          Fiber.join(read).pipe(
            Effect.onInterrupt(() => Effect.asVoid(Effect.forkDetach(Fiber.interrupt(read)))),
            Effect.timeout("500 millis"),
          ),
        ),
        Effect.orElseSucceed(() => []),
      ),
  );

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: adapterOptions.instanceId,
    driver: CLAUDE_PROVIDER,
    getCapabilities: Effect.fn("ClaudeAdapter.getCapabilities")(function () {
      return Effect.succeed(ClaudeProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("ClaudeAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
    // so a steer naming one would sit unread until the running turn ends.
    needsOwnTurn: Effect.fn("ClaudeAdapter.needsOwnTurn")(function ({
      text,
      providerThreadId,
    }: {
      readonly text: string;
      readonly providerThreadId: string;
    }) {
      const skills = runningTurnSkills.get(providerThreadId)?.skills;
      return Effect.succeed(skills !== undefined && steerInvokesClaudeSkill(text, skills));
    }),
    readSteers: Effect.fn("ClaudeAdapter.readSteers")(function* ({ cwd, providerThread, steers }) {
      const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
      if (nativeThreadId == null) return [];
      const recorded = new Set(yield* recordedSteers(cwd, nativeThreadId));
      return steers.flatMap((steer) =>
        recorded.has(claudeSteerUuid(steer)) ? [steer.messageId] : [],
      );
    }),
    openSession: Effect.fn("ClaudeAdapter.openSession")(
      function* (input: ProviderAdapter.ProviderAdapterOpenSessionInput) {
        const promptSuggestionsEnabled = input.promptSuggestions ?? Effect.succeed(false);
        const backgroundCompactionEnabled = input.backgroundCompaction ?? Effect.succeed(false);
        const sessionScope = yield* Effect.scope;
        const now = yield* DateTime.now;
        const session = providerSession({
          providerSessionId: input.providerSessionId,
          providerInstanceId: adapterOptions.instanceId,
          cwd: input.runtimePolicy.cwd,
          model: input.modelSelection.model,
          now,
        });
        const readProgram = yield* claudeProgramReader(
          adapterOptions.settings.binaryPath,
          adapterOptions.environment,
        );
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        const activeTurn = yield* Ref.make<ActiveClaudeTurnContext | null>(null);
        // Skills with hooks as of the last turn start; Claude reloads edited skills too.
        const hookSkills = new Set<string>();
        const taskOutputTails = new Map<
          string,
          { readonly fiber: Fiber.Fiber<void>; readonly stop: Deferred.Deferred<void> }
        >();
        // Waits for the tail's last read so its output lands before the call settles.
        const stopTaskOutputTail = (toolUseId: string) =>
          Effect.suspend(() => {
            const tail = taskOutputTails.get(toolUseId);
            if (tail === undefined) return Effect.void;
            taskOutputTails.delete(toolUseId);
            return Deferred.succeed(tail.stop, undefined).pipe(
              Effect.andThen(Fiber.await(tail.fiber)),
              Effect.asVoid,
            );
          });
        const sdkMessageLock = yield* Semaphore.make(1);
        // A settled turn's model change applies in the background; a reader of the live selection
        // waits for it, since `setModel` lands before the selection records it.
        const selectionApplyLock = yield* Semaphore.make(1);
        const awaitSelectionApply = selectionApplyLock.withPermits(1)(Effect.void);
        // Members can finish after the launching turn; retain state to emit each transition once.
        const workflowMemberStates = yield* Ref.make(
          new Map<
            string,
            {
              readonly status: OrchestrationV2Subagent["status"];
              readonly attempt: number;
              readonly transcriptReadAttempts: number;
              readonly finalTranscriptRead: boolean;
              readonly agentId: string | undefined;
              readonly transcriptCursor: WorkflowAgentTranscriptCursor;
              readonly transcriptMetadata: WorkflowAgentMetadata;
              // Kept only while more of the transcript can still be read.
              readonly reusedReply: ReturnType<typeof claudeTranscriptReply>;
              readonly nextItemOrdinal: number;
              readonly toolCalls: Map<string, ActiveClaudeToolCall>;
              readonly textShown: boolean;
              readonly turnEnded: boolean;
              readonly resultShown: boolean;
              readonly result: string | undefined;
              readonly label: string;
              readonly prompt: string;
              readonly model: string;
              readonly createdAt: DateTime.Utc;
              readonly startedAt: DateTime.Utc | null;
              readonly completedAt: DateTime.Utc | null;
            }
          >(),
        );
        const interruptedTurns = yield* Ref.make(new Set<OrchestrationV2ProviderTurn["id"]>());
        const queryContext = yield* Ref.make<ClaudeLiveQueryContext | null>(null);
        // Wake results can be replayed after a replacement query opens under another login.
        const queryLogins = new WeakMap<ClaudeAgentSdkQuerySession, LoginCheck>();
        const eventLogins = new WeakMap<ProviderAdapter.ProviderAdapterEvent, LoginCheck>();
        // Wake buffers replay result frames, so ledger growth is measured once on arrival.
        const resultLedgerUsage = new WeakMap<SDKMessage, ClaudeLedgerUsage>();
        const resultsReportingNewContextWindow = new WeakSet<SDKMessage>();
        // A worktree handoff changes the project settings even within one session.
        let bypassCache: { cwd: string | null; availability: ClaudeBypassAvailability } | null =
          null;
        const queryPolicyForTurn = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        ) {
          if (
            permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) !== "bypassPermissions"
          ) {
            return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy);
          }
          const cwd = turnInput.runtimePolicy.cwd;
          if (bypassCache === null || bypassCache.cwd !== cwd) {
            const resolved = yield* resolveBypassAvailability(cwd).pipe(Effect.option);
            if (Option.isNone(resolved)) {
              return claudeRuntimeQueryPolicyForRuntimePolicy(turnInput.runtimePolicy, {
                bypassDisabled: true,
                autoDisabled: false,
              });
            }
            bypassCache = { cwd, availability: resolved.value };
          }
          return claudeRuntimeQueryPolicyForRuntimePolicy(
            turnInput.runtimePolicy,
            bypassCache.availability,
          );
        });
        // Claude says at init whether it runs in auto mode; settings are only one of its reasons.
        const announceAutoFallback = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          const nativeSessionId = live.nativeThreadId;
          if (
            !live.receivedInit ||
            live.requestedPermissionMode !== "auto" ||
            live.openedPermissionMode === "auto" ||
            turn.nativeThreadId !== live.nativeThreadId ||
            isClaudeProviderContinuationTurn(turn.input) ||
            permissionModeForClaudeRuntimePolicy(turn.input.runtimePolicy) !== "auto" ||
            announcedAutoFallbacks.has(nativeSessionId)
          ) {
            return;
          }
          announcedAutoFallbacks.add(nativeSessionId);
          if (announcedAutoFallbacks.size > 1000) {
            const oldest = announcedAutoFallbacks.values().next().value;
            if (oldest !== undefined) announcedAutoFallbacks.delete(oldest);
          }
          const availability = yield* resolveBypassAvailability(turn.input.runtimePolicy.cwd).pipe(
            Effect.option,
          );
          const notice = claudeAutoModeUnavailableNotice(
            Option.getOrUndefined(availability)?.autoDisabledBy,
          );
          const nativeItemId = `auto-mode-unavailable:${turn.providerTurnId}`;
          yield* emitSystemNotice(turn, nativeItemId, notice);
        });
        const emitSystemNotice = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          nativeItemId: string,
          notice: string,
          options?: {
            readonly level: "info" | "warning";
            readonly sessionScoped?: boolean;
          },
        ) {
          const now = yield* DateTime.now;
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            ...(options?.sessionScoped === true ? { sessionScoped: true } : {}),
            turnItem: {
              id: idAllocator.derive.turnItemFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId,
              }),
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              nodeId: turn.input.rootNodeId,
              providerThreadId: turn.input.providerThread.id,
              providerTurnId: turn.providerTurnId,
              nativeItemRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: nativeItemId,
                strength: "weak",
              },
              parentItemId: null,
              ordinal: yield* resolveItemOrdinal(turn, nativeItemId),
              type: "system_notice",
              ...(options === undefined ? {} : { level: options.level }),
              status: "completed",
              title: notice,
              message: notice,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
          });
        });
        const announceFastMode = Effect.fnUntraced(function* (
          turn: ActiveClaudeTurnContext,
          result: SDKResultMessage,
        ) {
          const live = yield* Ref.get(queryContext);
          const speed = turn.fastModeReplySpeed;
          if (
            !turn.fastRequested ||
            live?.selection.settings.fastMode !== true ||
            speed === undefined ||
            speed === "fast" ||
            result.is_error ||
            // A wake may have run before Fast was turned on.
            isClaudeProviderContinuationTurn(turn.input) ||
            isClaudeTaskNotificationOriginResult(result) ||
            announcedFastModeNotices.has(live.nativeThreadId)
          ) {
            return;
          }
          const state = result.fast_mode_state;
          const offReason = result.fast_mode_disabled_reason ?? "";
          const detail = state === "off" ? CLAUDE_FAST_MODE_OFF_REASONS[offReason] : undefined;
          const cause =
            state === "cooldown"
              ? "Fast mode is cooling down after a rate limit."
              : detail && `Fast mode is off: ${detail}.`;
          const refused = cause === undefined ? turn.fastModeRefusal : undefined;
          const turnedOff = state === "off" && offReason !== "pending";
          if (!cause && !refused && !turnedOff && speed === null) return;
          announcedFastModeNotices.add(live.nativeThreadId);
          if (announcedFastModeNotices.size > 1000) {
            const oldest = announcedFastModeNotices.values().next().value;
            if (oldest !== undefined) announcedFastModeNotices.delete(oldest);
          }
          yield* emitSystemNotice(
            turn,
            `fast-mode:${turn.providerTurnId}`,
            refused ??
              `${cause ?? "Fast mode was not applied."} Claude is answering at standard speed.`,
          );
        });
        const openedNativeThreads = yield* Ref.make(new Set<string>());
        const markOpenedNativeThread = (nativeThreadId: string) =>
          Ref.update(openedNativeThreads, (current) =>
            current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
          );
        const pdfBudgets = new Map<string, ReturnType<typeof makeClaudeAttachmentBudget>>();
        // Digests of MCP app notes already in each native session's history, by key. Cleared when it
        // compacts; persisted in native metadata so a restarted server does not resend them.
        const deliveredAppContext = new Map<string, ReadonlyMap<string, string>>();
        const latestPlanByKind = yield* Ref.make(new Map<string, OrchestrationV2PlanArtifact>());
        // Claude 5 task tools edit one list per native session, across turns.
        const taskListsByNativeThread = yield* Ref.make(
          new Map<string, ClaudeTaskList | undefined>(),
        );
        const providerRetries = yield* Ref.make(
          new Map<OrchestrationV2ProviderTurn["id"], ActiveClaudeProviderRetry>(),
        );
        const pendingRuntimeRequests = yield* Ref.make(
          new Map<string, PendingClaudeRuntimeRequest>(),
        );
        const mcpElicitationSessionGrants = yield* Ref.make(new Set<string>());
        // Background local_bash tasks can trigger wake turns on the query stream with no active provider turn.
        const lastTurnRouteByNativeThread = yield* Ref.make(
          new Map<
            string,
            { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId }
          >(),
        );
        const pendingBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Map<string, OrchestrationV2PendingBackgroundTask>>(),
        );
        // Survives roster REPLACE levels, which rebuild every entry without the agent's mark.
        const awaitedBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Awaited tasks only a person can finish; a subset of the awaited set, cleared with it.
        const userActionBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Wake eligibility is separate from the Waiting roster. It survives empty
        // background_tasks_changed levels (SDK: empty level can precede task_notification) and
        // is consumed when the first idle notification is buffered/offered so duplicates cannot
        // re-buffer.
        const wakeEligibleBackgroundTasksByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        // Claude folds a notice into the running turn only between tool rounds; one that arrives
        // after the last round reaches the model in a wake turn Claude starts after `result`.
        // When that turn ends its tasks become wake-eligible again until a later turn carries them.
        const heldTurnNotificationsByNativeThread = new Map<
          string,
          Map<
            string,
            {
              readonly providerTurnId: OrchestrationV2ProviderTurn["id"];
              readonly task: OrchestrationV2PendingBackgroundTask;
              // The notice's run id, which the wake turn answering it names as its origin.runId.
              readonly runId?: string;
            }
          >
        >();
        const opaqueBackgroundTaskReplayTombstonesByNativeThread = yield* Ref.make(
          new Map<string, Set<string>>(),
        );
        const lastProviderThreadByNativeThread = yield* Ref.make(
          new Map<string, OrchestrationV2ProviderThread>(),
        );
        const goalsByNativeThread = new Map<string, OrchestrationV2ProviderGoal | null>();
        // The title T3 last applied to each native session, so a turn renames it only when the
        // thread title changed. A native `/rename` T3 never applied survives later turns.
        const appliedSessionTitles = new Map<string, string>();
        // Claude's compaction point for sessions with no window configured, read from the live
        // session once per turn. Only background compaction uses it: token usage leaves it out.
        const autoCompactThresholds = new Map<string, number>();
        const autoCompactThresholdReads = new WeakSet<ActiveClaudeTurnContext>();
        const goalCheckedTurns = new Set<string>();
        // Background subagents can finish after root settlement; retain their registry for wake evidence and hydration.
        const sessionSubagentsByTaskId = yield* Ref.make(new Map<string, ActiveClaudeSubagent>());
        // Ended by the exit handler, so a new process's own report of the loss is skipped.
        const crashedSubagentIds = new Set<string>();
        const sessionSubagentTaskIdsByToolUseId = yield* Ref.make(new Map<string, string>());
        const subagentToolCalls = new Map<string, ActiveClaudeToolCall>();
        const subagentProviderThreads = new Map<ThreadId, OrchestrationV2ProviderThread>();
        const subagentAutoCompactWindows = new Map<ThreadId, string>();
        const pendingSubagentLaunchesByToolUseId = new Map<string, PendingClaudeSubagentLaunch>();
        const settledTurnByNativeThread = new Map<string, ActiveClaudeTurnContext>();
        // Runs T3 stopped reading at their turn's end, though Claude can keep working on their agents.
        const runsClosedToAgents = new Set<RunId>();
        const subagentStopOutcomes = new Map<
          string,
          Deferred.Deferred<ProviderAdapter.ProviderAdapterSubagentOutcome>
        >();
        // Older Claude versions report a stopped workflow's members as plain failures; a local Stop is then the only evidence.
        const workflowStops = new Map<
          string,
          {
            readonly requestedAt: number;
            readonly failedBefore: ReadonlySet<string>;
            accepted: boolean;
          }
        >();
        // A rejected Stop ends nothing, so it counts only once Claude took it or the run ended stopped.
        const failedBeforeWorkflowStop = (taskId: string, endedStopped = false) => {
          const stop = workflowStops.get(taskId);
          return stop !== undefined && (stop.accepted || endedStopped)
            ? stop.failedBefore
            : undefined;
        };
        // Buffered idle outcomes must not settle a resumed child again.
        const appliedSubagentOutcomes = new WeakSet<SDKMessage>();
        // A forked skill's frames arrive only after its task_notification; hold that until they are in.
        const forkedSkillToolUseIdsByTaskId = new Map<string, string>();
        const heldForkedSkillNotifications = new Map<string, SDKMessage>();
        // The stream withholds a fork's frames until it ends, so its transcript is shown while it runs.
        // Frames whose uuid the transcript already showed are skipped when they arrive.
        const forkedSkillTranscripts = new Map<
          string,
          {
            readonly fiber: Fiber.Fiber<void>;
            readonly shownUuids: Set<string>;
            readonly finish: Deferred.Deferred<void>;
          }
        >();
        // Subagent frames can precede the task_started that registers their owner.
        const pendingSubagentFramesByToolUseId = yield* Ref.make(
          new Map<string, ReadonlyArray<SDKMessage>>(),
        );
        // A gateway's relative reset counts from the result's arrival, not its replay.
        const bufferedResultArrivals = new WeakMap<SDKMessage, DateTime.Utc>();
        // A continuation can replay a wake on a later query; only the query that wrote it can finish it.
        const bufferedWakeSources = new WeakMap<SDKMessage, ClaudeAgentSdkQuerySession>();
        // A buffered wake replays without its message_start, so its answers keep their request time.
        const answerRequestedAt = new WeakMap<SDKMessage, DateTime.Utc>();
        let latestRequest: { readonly messageId: string; readonly at: DateTime.Utc } | undefined;
        const wakeBuffers = yield* Ref.make(
          new Map<
            string,
            { readonly messages: ReadonlyArray<SDKMessage>; readonly detail: string | null }
          >(),
        );
        // Wake results lack task ids and can follow queued prompts; retain reports for one user turn.
        // Keep report stamps atomic with turn changes.
        const wakeReportsByNativeThread = yield* Ref.make<{
          readonly userTurns: ReadonlyMap<string, number>;
          readonly reports: ReadonlyMap<
            string,
            ReadonlyMap<string, { readonly report: BackgroundWorkReport; readonly turn: number }>
          >;
        }>({ userTurns: new Map(), reports: new Map() });
        const backgroundedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        // By launch: Claude Code stops these subagents' tasks when they end, even after a later move
        // to the background.
        const foregroundLaunchedSubagentTaskIds = new Set<string>();
        // Nested subagent completions notify their owner and never wake the root.
        const nestedSubagentTaskIds = yield* Ref.make<ReadonlySet<string>>(new Set());
        const isNestedSubagentTask = (taskId: string) =>
          Ref.get(nestedSubagentTaskIds).pipe(Effect.map((ids) => ids.has(taskId)));
        const recordWakeReport = (
          nativeThreadId: string,
          taskId: string,
          report: BackgroundWorkReport,
        ) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => ({
            userTurns,
            reports: new Map(reports).set(
              nativeThreadId,
              new Map(reports.get(nativeThreadId)).set(taskId, {
                report,
                turn: userTurns.get(nativeThreadId) ?? 0,
              }),
            ),
          }));
        const startUserTurnForWakeReports = (nativeThreadId: string) =>
          Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = (userTurns.get(nativeThreadId) ?? 0) + 1;
            const updatedTurns = new Map(userTurns).set(nativeThreadId, turn);
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns: updatedTurns, reports };
            const kept = new Map([...threadReports].filter(([, entry]) => entry.turn >= turn - 1));
            const updatedReports = new Map(reports);
            if (kept.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, kept);
            return { userTurns: updatedTurns, reports: updatedReports };
          });
        const takeWakeReports = (nativeThreadId: string) =>
          Ref.modify(wakeReportsByNativeThread, (current) => {
            const taken = current.reports.get(nativeThreadId);
            if (taken === undefined) return [taken, current] as const;
            const reports = new Map(current.reports);
            reports.delete(nativeThreadId);
            return [taken, { userTurns: current.userTurns, reports }] as const;
          });
        const clearWakeReports = (nativeThreadId: string) =>
          takeWakeReports(nativeThreadId).pipe(Effect.asVoid);
        // Empty roster levels can precede notifications; retain tasks for wake attribution.
        const lastKnownOpaqueTasks = yield* Ref.make(
          new Map<string, OrchestrationV2PendingBackgroundTask>(),
        );
        // Outlives the roster entry, so an unmatched wait can tell a late call from a made-up id.
        const listedBackgroundTaskIds = yield* Ref.make(new Set<string>());
        // Roster entries carry only Claude's task id; the timeline item is keyed by the tool call.
        const toolUseIdsByTaskId = yield* Ref.make(new Map<string, string>());
        let backgroundWaitChange = Deferred.makeUnsafe<void>();
        const signalBackgroundWaitChange = Effect.suspend(() => {
          const changed = backgroundWaitChange;
          backgroundWaitChange = Deferred.makeUnsafe<void>();
          return Deferred.succeed(changed, undefined);
        });
        const releaseBackgroundWaits = (query: ClaudeLiveQueryContext) => {
          query.openBackgroundWaits = null;
          return signalBackgroundWaitChange;
        };
        const markQueryStopping = (query: ClaudeLiveQueryContext) => {
          query.stopping = true;
          return releaseBackgroundWaits(query);
        };
        const trackBackgroundWaits = (live: ClaudeLiveQueryContext, message: SDKMessage) => {
          const waits = live.openBackgroundWaits;
          if (waits === null) return false;
          if (message.type === "system" && message.subtype === "permission_denied") {
            waits.delete(message.tool_use_id);
          }
          if (waits.size > 0) {
            for (const result of claudeToolResultBlocksFromUserMessage(message))
              waits.delete(result.tool_use_id);
            for (const result of claudeToolResultBlocksFromAssistantMessage(message))
              waits.delete(result.tool_use_id);
          }
          if (message.type !== "assistant") return false;
          let opened = false;
          for (const tool of claudeToolUseBlocksFromAssistantMessage(message)) {
            if (tool.name !== CLAUDE_BACKGROUND_WAIT_TOOL) continue;
            const input = decodeBackgroundWait(tool.input);
            if (Option.isSome(input) && input.value.waiting !== false) {
              waits.set(tool.id, backgroundWaitKey(input.value.taskIds));
              opened = true;
            }
          }
          return opened;
        };
        const claudeMonitors = yield* Ref.make<{
          readonly calls: ReadonlySet<string>;
          readonly tasks: ReadonlyMap<
            string,
            { readonly toolUseId: string; readonly nativeThreadId: string }
          >;
        }>({ calls: new Set(), tasks: new Map() });
        const trackClaudeMonitorCalls = (message: SDKMessage) => {
          const started = claudeToolUseBlocksFromAssistantMessage(message).flatMap((toolUse) =>
            toolUse.name === "Monitor" ? [toolUse.id] : [],
          );
          const returned = [
            ...claudeToolResultBlocksFromAssistantMessage(message),
            ...claudeToolResultBlocksFromUserMessage(message),
          ].map((toolResult) => toolResult.tool_use_id);
          if (started.length === 0 && returned.length === 0) return Effect.void;
          return Ref.update(claudeMonitors, (current) => {
            const linked = new Set([...current.tasks.values()].map((task) => task.toolUseId));
            const opened = started.filter((id) => !linked.has(id) && !current.calls.has(id));
            const closed = returned.filter((id) => current.calls.has(id));
            if (opened.length === 0 && closed.length === 0) return current;
            const calls = new Set([...current.calls, ...opened]);
            for (const id of closed) calls.delete(id);
            return { ...current, calls };
          });
        };
        // ScheduleWakeup reports no background task: its tool result is the only sign that Claude
        // will start a turn by itself, and Claude keeps one pending wakeup per session. It stays
        // out of pendingBackgroundTasksByNativeThread because a wakeup must not refuse a model or
        // mode change; replacing the process cancels it, and that clears this record too.
        const scheduleWakeupCalls = new Set<string>();
        const scheduledWakeupsByNativeThread = new Map<string, number>();
        // CronCreate and /loop jobs of the Claude process; each turn's Stop hook reports
        // the full list, so the latest one replaces this record.
        const sessionCronsByNativeThread = new Map<string, ReadonlyArray<SessionCronSummary>>();
        // Native threads whose current turn Claude started by itself inside the early-fire margin.
        const possibleEarlyWakeNativeThreads = new Set<string>();
        // Turn starts a due or nearly due ScheduleWakeup may have caused.
        const possibleScheduledWakeStarts = new WeakSet<SDKMessage>();
        // A Monitor event wakes Claude with a bare turn and no task_notification frame, so the
        // only evidence is a turn start while a Monitor runs that no ScheduleWakeup explains.
        const monitorEventWakeStarts = new WeakSet<SDKMessage>();
        const trackClaudeScheduledWakeup = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          if (isClaudeTurnStartMessage(message)) {
            const scheduledFor = scheduledWakeupsByNativeThread.get(nativeThreadId);
            if (scheduledFor === undefined) return;
            const now = DateTime.toEpochMillis(yield* DateTime.now);
            if (now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS) {
              possibleScheduledWakeStarts.add(message);
            }
            if (now >= scheduledFor) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            } else if (
              (yield* Ref.get(activeTurn)) === null &&
              now >= scheduledFor - CLAUDE_SCHEDULED_WAKEUP_EARLY_FIRE_MARGIN_MS
            ) {
              possibleEarlyWakeNativeThreads.add(nativeThreadId);
            }
            return;
          }
          // A task notification also starts a turn by itself, so an early turn is the wake only
          // when its result is not a task notification's.
          if (message.type === "result") {
            if (
              possibleEarlyWakeNativeThreads.delete(nativeThreadId) &&
              !isClaudeTaskNotificationOriginResult(message)
            ) {
              scheduledWakeupsByNativeThread.delete(nativeThreadId);
            }
            return;
          }
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(message)) {
            if (toolUse.name === "ScheduleWakeup") scheduleWakeupCalls.add(toolUse.id);
          }
          if (message.type !== "user") return;
          const returned = claudeToolResultBlocksFromUserMessage(message).filter((toolResult) =>
            scheduleWakeupCalls.delete(toolResult.tool_use_id),
          );
          if (returned.length === 0) return;
          const result = message.tool_use_result;
          const scheduledFor =
            returned.length === 1 && typeof result === "object" && result !== null
              ? Reflect.get(result, "scheduledFor")
              : undefined;
          // stop:true reports scheduledFor 0. A failed call also clears: losing the hold early
          // is recoverable, a hold that outlives its wakeup is not.
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          if (typeof scheduledFor === "number" && scheduledFor > 0) {
            scheduledWakeupsByNativeThread.set(nativeThreadId, scheduledFor);
          } else {
            scheduledWakeupsByNativeThread.delete(nativeThreadId);
          }
        });
        const publishedPendingBackgroundTasks = (
          nativeThreadId: string | null,
          roster: ReadonlyMap<string, OrchestrationV2PendingBackgroundTask>,
          awaitedTaskIds: ReadonlySet<string>,
          userActionTaskIds: ReadonlySet<string>,
        ): ReadonlyArray<OrchestrationV2PendingBackgroundTask> => {
          const tasks = claudePendingBackgroundTasksFromRoster(
            roster,
            awaitedTaskIds,
            userActionTaskIds,
          );
          if (nativeThreadId === null) return tasks;
          return [
            ...tasks,
            ...(scheduledWakeupsByNativeThread.has(nativeThreadId)
              ? [CLAUDE_SCHEDULED_WAKEUP_TASK]
              : []),
            ...(sessionCronsByNativeThread.get(nativeThreadId) ?? []).map(claudeSessionCronTask),
          ];
        };
        const isClaudeMonitorTask = (input: {
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
        }) =>
          Ref.modify(claudeMonitors, (current) => {
            if (current.tasks.has(input.taskId)) return [true, current] as const;
            if (input.toolUseId === undefined || !current.calls.has(input.toolUseId)) {
              return [false, current] as const;
            }
            const calls = new Set(current.calls);
            calls.delete(input.toolUseId);
            const tasks = new Map(current.tasks).set(input.taskId, {
              toolUseId: input.toolUseId,
              nativeThreadId: input.nativeThreadId,
            });
            return [true, { calls, tasks }] as const;
          });
        const endClaudeMonitorTasks = (
          ended: (taskId: string, task: { readonly nativeThreadId: string }) => boolean,
        ) =>
          Ref.modify(claudeMonitors, (current) => {
            const endedIds = [...current.tasks].filter(([taskId, task]) => ended(taskId, task));
            if (endedIds.length === 0) return [current.tasks, current] as const;
            const tasks = new Map(current.tasks);
            for (const [taskId] of endedIds) tasks.delete(taskId);
            return [tasks, { ...current, tasks }] as const;
          });
        const hasRunningClaudeMonitor = (nativeThreadId: string) =>
          Ref.get(claudeMonitors).pipe(
            Effect.map((current) =>
              [...current.tasks.values()].some((task) => task.nativeThreadId === nativeThreadId),
            ),
          );
        // The buffer's first wake is a Monitor event: its result, once known, is a task notification's.
        const isClaudeMonitorEventWake = (messages: ReadonlyArray<SDKMessage>) => {
          const startIndex = messages.findIndex(isClaudeTurnStartMessage);
          const start = messages[startIndex];
          if (start === undefined || !monitorEventWakeStarts.has(start)) return false;
          const result = messages
            .slice(startIndex + 1)
            .find(
              (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
            );
          return result === undefined || isClaudeTaskNotificationOriginResult(result);
        };
        const claudeTaskOutcome = (status: "completed" | "failed" | "stopped") =>
          status === "completed" ? "completed" : status === "stopped" ? "cancelled" : "failed";
        // Reads the roster, so call it before the notification clears the task from it.
        const opaqueTaskWakeReport = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: Extract<SDKMessage, { readonly subtype: "task_notification" }>,
        ): Effect.fn.Return<BackgroundWorkReport> {
          const task =
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).get(message.task_id) ?? (yield* Ref.get(lastKnownOpaqueTasks)).get(message.task_id);
          yield* Ref.update(lastKnownOpaqueTasks, (current) => {
            if (!current.has(message.task_id)) return current;
            const updated = new Map(current);
            updated.delete(message.task_id);
            return updated;
          });
          const outcome = claudeTaskOutcome(message.status);
          const label = task?.description;
          switch (task?.kind) {
            case "subagent":
              return { kind: "subagent", label, outcome, childThreadId: task.childThreadId };
            case "monitor":
            case "background_task":
              return { kind: task.kind, label, outcome };
            case "command":
            case undefined:
              return { kind: "command", label, outcome };
          }
        });
        // `end` is the offered wake's last frame once known: its result, or the last frame a user turn absorbed.
        // A retired latch belongs to a cancelled wake that has not ended; its root frames are dropped until it does.
        // Claude may never open an "unopened" one, so a later task's notification releases it instead.
        const requestedContinuations = yield* Ref.make(
          new Map<
            string,
            {
              readonly token: symbol;
              readonly end: SDKMessage | undefined;
              readonly retired: "unopened" | "opened" | null;
              // Offered as Monitor progress, which starts no delegated follow-up.
              readonly monitorEvent: boolean;
            }
          >(),
        );
        // The last turn whose first event is out. T3 drops a request that comes before that event.
        let announcedTurn: ActiveClaudeTurnContext | null = null;
        // Completes when a turn is announced or a wake is retired; replaced each time.
        let turnChange = Deferred.makeUnsafe<void>();
        const announceTurnChange = Effect.suspend(() => {
          const changed = turnChange;
          turnChange = Deferred.makeUnsafe<void>();
          return Deferred.succeed(changed, undefined);
        });
        const absorbedWakes = yield* Ref.make(new Set<string>());
        const heldProposedPlansByToolUseId = new Map<string, string>();
        const capturedPlanToolUseIds = new Set<string>();
        // /clear or a start-up retry moves a live process to a new native session id; keep the
        // old -> current mapping so stale snapshots and racing calls still resolve to it.
        const clearedNativeSessions = new Map<string, string>();
        const resolveAdoptedNativeThreadId = (nativeThreadId: string): string =>
          clearedNativeSessions.get(nativeThreadId) ?? nativeThreadId;
        const adoptProviderThread = (
          providerThread: OrchestrationV2ProviderThread,
          nativeId: string,
        ): OrchestrationV2ProviderThread => ({
          ...providerThread,
          nativeThreadRef: { driver: CLAUDE_PROVIDER, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
        });
        const moveMapKey = <V>(map: Map<string, V>, fromId: string, toId: string) => {
          if (!map.has(fromId)) return;
          const value = map.get(fromId)!;
          map.delete(fromId);
          map.set(toId, value);
        };
        const moveRefMapKey = <V>(ref: Ref.Ref<Map<string, V>>, fromId: string, toId: string) =>
          Ref.update(ref, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Map(current);
            const value = updated.get(fromId)!;
            updated.delete(fromId);
            updated.set(toId, value);
            return updated;
          });
        // Re-keys live query and per-session state in place under sdkMessageLock when init adopts a new id.
        const adoptNativeSessionId = Effect.fnUntraced(function* (
          context: ClaudeLiveQueryContext,
          toId: string,
        ) {
          if ((yield* Ref.get(queryContext))?.query !== context.query) return;
          const fromId = context.nativeThreadId;
          context.nativeThreadId = toId;
          context.transcriptPath = undefined;
          const active = yield* Ref.get(activeTurn);
          if (active !== null && active.nativeThreadId === fromId) {
            active.nativeThreadId = toId;
            active.input = {
              ...active.input,
              providerThread: adoptProviderThread(active.input.providerThread, toId),
            };
          }
          const settled = settledTurnByNativeThread.get(fromId);
          if (settled !== undefined) {
            settled.nativeThreadId = toId;
            settled.input = {
              ...settled.input,
              providerThread: adoptProviderThread(settled.input.providerThread, toId),
            };
          }
          yield* markOpenedNativeThread(toId);
          for (const [originId, adoptedId] of clearedNativeSessions) {
            if (adoptedId === fromId) clearedNativeSessions.set(originId, toId);
          }
          clearedNativeSessions.set(fromId, toId);
          moveMapKey(pdfBudgets, fromId, toId);
          moveMapKey(deliveredAppContext, fromId, toId);
          moveMapKey(heldTurnNotificationsByNativeThread, fromId, toId);
          moveMapKey(goalsByNativeThread, fromId, toId);
          moveMapKey(appliedSessionTitles, fromId, toId);
          moveMapKey(settledTurnByNativeThread, fromId, toId);
          moveMapKey(scheduledWakeupsByNativeThread, fromId, toId);
          moveMapKey(modelLedgers, fromId, toId);
          moveMapKey(sessionCronsByNativeThread, fromId, toId);
          if (possibleEarlyWakeNativeThreads.delete(fromId)) {
            possibleEarlyWakeNativeThreads.add(toId);
          }
          yield* moveRefMapKey(taskListsByNativeThread, fromId, toId);
          yield* moveRefMapKey(lastTurnRouteByNativeThread, fromId, toId);
          yield* moveRefMapKey(pendingBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(awaitedBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(userActionBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeEligibleBackgroundTasksByNativeThread, fromId, toId);
          yield* moveRefMapKey(opaqueBackgroundTaskReplayTombstonesByNativeThread, fromId, toId);
          yield* moveRefMapKey(wakeBuffers, fromId, toId);
          yield* moveRefMapKey(requestedContinuations, fromId, toId);
          yield* Ref.update(absorbedWakes, (current) => {
            if (!current.has(fromId)) return current;
            const updated = new Set(current);
            updated.delete(fromId);
            updated.add(toId);
            return updated;
          });
          const adoptedThread = yield* Ref.modify(lastProviderThreadByNativeThread, (current) => {
            const existing = current.get(fromId);
            if (existing === undefined) return [undefined, current] as const;
            const moved = adoptProviderThread(existing, toId);
            const updated = new Map(current);
            updated.delete(fromId);
            updated.set(toId, moved);
            return [moved, updated] as const;
          });
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const turn = userTurns.get(fromId);
            const threadReports = reports.get(fromId);
            if (turn === undefined && threadReports === undefined) return { userTurns, reports };
            const nextTurns = new Map(userTurns);
            if (turn !== undefined) {
              nextTurns.delete(fromId);
              nextTurns.set(toId, turn);
            }
            const nextReports = new Map(reports);
            if (threadReports !== undefined) {
              nextReports.delete(fromId);
              nextReports.set(toId, threadReports);
            }
            return { userTurns: nextTurns, reports: nextReports };
          });
          yield* Ref.update(claudeMonitors, (current) => {
            let changed = false;
            const tasks = new Map(current.tasks);
            for (const [taskId, task] of tasks) {
              if (task.nativeThreadId !== fromId) continue;
              tasks.set(taskId, { ...task, nativeThreadId: toId });
              changed = true;
            }
            return changed ? { ...current, tasks } : current;
          });
          if (adoptedThread !== undefined) {
            yield* emitProviderEvent({
              type: "provider_thread.updated",
              driver: CLAUDE_PROVIDER,
              providerThread: {
                ...adoptedThread,
                updatedAt: yield* DateTime.now,
              },
            });
          }
        });
        const runtimeContext = yield* Effect.context<never>();
        const runPromise = Effect.runPromiseWith(runtimeContext);

        // Overlays state the adapter owns per native session onto persisted provider metadata.
        const withAdapterNativeMetadata = (
          providerThread: OrchestrationV2ProviderThread,
          nativeThreadId: string,
        ): OrchestrationV2ProviderThread => {
          const budget = pdfBudgets.get(nativeThreadId);
          const hasAppliedTitle = appliedSessionTitles.has(nativeThreadId);
          const recordedTitle = providerThread.nativeMetadata?.title;
          const delivered = deliveredAppContext.get(nativeThreadId);
          if (
            budget === undefined &&
            !hasAppliedTitle &&
            recordedTitle === undefined &&
            delivered === undefined
          ) {
            return providerThread;
          }
          const { claudeDeliveredAppContext: _recorded, ...nativeMetadata } =
            providerThread.nativeMetadata ?? {};
          return {
            ...providerThread,
            nativeMetadata: {
              ...(delivered === undefined ? providerThread.nativeMetadata : nativeMetadata),
              ...(delivered === undefined || delivered.size === 0
                ? {}
                : { claudeDeliveredAppContext: Object.fromEntries(delivered) }),
              ...(budget === undefined
                ? {}
                : {
                    claudeAttachmentBudget: {
                      bytesUsed: budget.committed.bytes,
                      pagesUsed: budget.committed.pages,
                    },
                  }),
              // A cleared title makes the next turn after a restart retry a rename that failed.
              ...(hasAppliedTitle
                ? { title: normalizeClaudeSessionTitle(appliedSessionTitles.get(nativeThreadId)) }
                : recordedTitle === undefined
                  ? {}
                  : { title: null }),
            },
          };
        };

        const emitProviderEvent = (event: ProviderAdapter.ProviderAdapterEvent) => {
          if (event.type === "provider_thread.updated") {
            const nativeThreadId = event.providerThread.nativeThreadRef?.nativeId ?? "";
            const nativeSessionId = clearedNativeSessions.get(nativeThreadId);
            if (nativeSessionId !== undefined) {
              event = {
                ...event,
                providerThread: {
                  ...event.providerThread,
                  nativeThreadRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: nativeSessionId,
                    strength: "strong",
                  },
                  nativeConversationHeadRef: null,
                },
              };
            }
            event = {
              ...event,
              providerThread: withAdapterNativeMetadata(
                event.providerThread,
                nativeSessionId ?? nativeThreadId,
              ),
            };
          }
          if (event.type === "turn_item.updated" && event.turnItem.type === "error") {
            const query = Ref.getUnsafe(queryContext)?.query;
            const login = query && queryLogins.get(query);
            if (login) eventLogins.set(event, login);
          }
          return Queue.offer(events, event).pipe(Effect.asVoid);
        };

        // `launch` describes the next turn, so an open turn (one being stopped too) never shows it.
        const nextTurnLaunches = () => {
          const live = Ref.getUnsafe(queryContext);
          return Ref.getUnsafe(activeTurn) === null && (live === null || live.stopping);
        };
        let reportedStartupPhase: string | undefined;
        const reportStartupPhase = Effect.fn("ClaudeAdapter.reportStartupPhase")(function* (
          requested: string | undefined,
        ) {
          const phase = requested ?? (nextTurnLaunches() ? "launch" : undefined);
          if (phase === reportedStartupPhase) return;
          reportedStartupPhase = phase;
          yield* emitProviderEvent({
            type: "provider_session.updated",
            driver: CLAUDE_PROVIDER,
            providerSession: {
              ...session,
              ...(phase === undefined ? {} : { startupPhase: phase }),
              updatedAt: yield* DateTime.now,
            },
          });
        });
        // Keeps a step a replacement CLI's open is reporting.
        const reportCliGone = Effect.suspend(() =>
          reportedStartupPhase === undefined ? reportStartupPhase(undefined) : Effect.void,
        );

        const persistAttachmentBudget = Effect.fnUntraced(function* (nativeThreadId: string) {
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            resolvedNativeThreadId,
          );
          if (providerThread === undefined) return;
          const active = yield* Ref.get(activeTurn);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: {
              ...providerThread,
              status:
                active?.nativeThreadId === resolvedNativeThreadId
                  ? "active"
                  : providerThread.status,
              updatedAt: yield* DateTime.now,
            },
          });
        });

        // Usage without input is a placeholder, not a context measurement.
        const emitContextUsage = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          usage: ClaudeMessageUsage | number,
          requestStarted = false,
        ) {
          const now = yield* DateTime.now;
          // Only message_start marks the request start; an assistant snapshot
          // arrives after generation, so it leaves the cache expiry unknown.
          if (requestStarted && context.streamUsage !== null) context.streamUsage.requestedAt = now;
          const modelWindow = claudeContextWindow(
            context.input.modelSelection,
            context.modelCatalog,
          );
          const tokenUsage =
            typeof usage === "number"
              ? {
                  usedTokens: usage,
                  ...claudeContextWindowUsage(context.autoCompactWindow, modelWindow),
                  updatedAt: DateTime.formatIso(now),
                }
              : claudeProviderTurnTokenUsage(
                  usage,
                  modelWindow,
                  DateTime.formatIso(now),
                  context.autoCompactWindow,
                  context.streamUsage?.requestedAt,
                );
          if ("inputTokens" in tokenUsage) {
            if (tokenUsage.inputTokens <= 0) return;
            context.compactionTokens = undefined;
            // The adopted summary and its replayed tail can already exceed the trigger.
            // Count growth against the remaining space, starting at Claude's first measurement.
            const adoptedCompaction = adoptedCompactions.get(context.nativeThreadId);
            if (adoptedCompaction !== undefined) {
              adoptedCompaction.inputTokens ??= tokenUsage.inputTokens;
              if (
                shouldPrepareBackgroundCompaction(
                  tokenUsage,
                  autoCompactThresholds.get(context.nativeThreadId),
                  adoptedCompaction.inputTokens,
                )
              )
                adoptedCompactions.delete(context.nativeThreadId);
            }
          }
          // Marked before any await, so concurrent usage updates start one read.
          if (!("autoCompactThreshold" in tokenUsage) && !autoCompactThresholdReads.has(context)) {
            autoCompactThresholdReads.add(context);
            const live = yield* Ref.get(queryContext);
            const nativeThreadId = context.nativeThreadId;
            if (
              !(yield* backgroundCompactionEnabled) ||
              live?.nativeThreadId !== nativeThreadId ||
              live.query.autoCompactThreshold === undefined
            ) {
              autoCompactThresholdReads.delete(context);
            } else {
              const queryIdentity = live.selection.queryIdentity;
              yield* live.query.autoCompactThreshold.pipe(
                Effect.timeout("15 seconds"),
                Effect.flatMap((threshold) =>
                  Effect.gen(function* () {
                    // Another process or a selection applied meanwhile makes the answer stale.
                    const current = yield* Ref.get(queryContext);
                    if (
                      current?.query !== live.query ||
                      live.selection.queryIdentity !== queryIdentity
                    ) {
                      return yield* Effect.fail("stale");
                    }
                    if (threshold === undefined) autoCompactThresholds.delete(nativeThreadId);
                    else autoCompactThresholds.set(nativeThreadId, threshold);
                  }),
                ),
                // Tried again on the turn's next usage.
                Effect.tapCause(() => Effect.sync(() => autoCompactThresholdReads.delete(context))),
                Effect.ignore,
                Effect.forkIn(sessionScope),
              );
            }
          }
          yield* emitProviderEvent({
            type: "provider_turn.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            // A worktree handoff settles this snapshot, so it carries the message cursor.
            providerTurn: {
              ...providerTurnPayload({ context, status: "running", completedAt: null }),
              tokenUsage,
            },
          });
        });

        // Claude has no recovered frame; the next assistant message proves recovery.
        // Runs on every model output frame and is almost always a no-op; only a pending retry gets a span.
        const completeProviderRetry = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          updatedAt: DateTime.Utc,
        ) {
          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry === undefined) {
            return;
          }
          yield* Fiber.interrupt(providerRetry.expiryWatch);
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: makeProviderRetryTurnItem({
              driver: CLAUDE_PROVIDER,
              threadId: context.input.threadId,
              runId: context.input.runId,
              nodeId: context.input.rootNodeId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              itemOrdinal: providerRetry.itemOrdinal,
              failure: providerRetry.failure,
              retry: providerRetry.retry,
              status: "completed",
              startedAt: providerRetry.startedAt,
              updatedAt,
            }),
          }).pipe(Effect.withSpan("ClaudeAdapter.completeProviderRetry"));
        });

        // A hung request can take many minutes per attempt, so the budget is silence since
        // the latest attempt. The CLI's own max_retries bounds a run of quick failed attempts.
        const failExpiredProviderRetry = Effect.fn("ClaudeAdapter.failExpiredProviderRetry")(
          function* (context: ActiveClaudeTurnContext, attemptAt: DateTime.Utc) {
            const currentRetry = Effect.gen(function* () {
              const retry = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
              return (yield* Ref.get(activeTurn)) === context ? retry : undefined;
            });
            const retry = yield* currentRetry;
            if (retry?.lastAttemptAt !== attemptAt) return;
            // Once the stop is sent, a later attempt in the same window must not skip forced settlement.
            yield* failStalledTurn(
              context,
              { ...retry.failure, retryable: false },
              Effect.map(currentRetry, (current) => current?.startedAt === retry.startedAt),
            );
          },
        );

        // Partial messages are on, so a started prompt or a sent request streams within seconds.
        // A gateway can hold the request open without ever letting the CLI time out and retry.
        const failUnansweredRequest = Effect.fn("ClaudeAdapter.failUnansweredRequest")(function* (
          context: ActiveClaudeTurnContext,
          since: DateTime.Utc,
        ) {
          const isUnanswered = Effect.map(
            Ref.get(activeTurn),
            (active) => active === context && context.unansweredRequestSince === since,
          );
          if (!(yield* isUnanswered)) return;
          yield* failStalledTurn(
            context,
            makeProviderFailure({
              class: "transport_error",
              code: "claude_request_unanswered",
              message: `Claude sent nothing for ${PROVIDER_RETRY_BUDGET_MS / 60_000} minutes. The API or a gateway in front of it is not responding.`,
              retryable: false,
            }),
            // Once the stop is sent, a frame clearing the silence must not skip forced settlement.
            Effect.map(Ref.get(activeTurn), (active) => active === context),
          );
        });

        const clearUnansweredRequestWatch = (context: ActiveClaudeTurnContext) => {
          const watch = context.unansweredRequestWatch;
          context.unansweredRequestWatch = undefined;
          return watch === undefined ? Effect.void : Fiber.interrupt(watch);
        };

        const failStalledTurn = Effect.fn("ClaudeAdapter.failStalledTurn")(function* (
          context: ActiveClaudeTurnContext,
          failure: OrchestrationV2ProviderFailure,
          stillStalled: Effect.Effect<boolean>,
        ) {
          // A user Stop already in flight keeps its interrupted outcome.
          if ((yield* Ref.get(interruptedTurns)).has(context.providerTurnId)) return;
          context.retryBudgetFailure = failure;
          const liveQuery = yield* Ref.get(queryContext);
          yield* interruptTurn({
            providerThread: context.input.providerThread,
            providerTurnId: context.providerTurnId,
          }).pipe(
            Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.claude-retry-budget-stop-failed", { cause }),
            ),
          );
          if (liveQuery === null || !(yield* stillStalled)) return;
          // The CLI did not confirm the stop; settle the turn without it.
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === liveQuery.query ? [true, null] : [false, current],
          );
          if (!ownedLiveQuery) return;
          yield* markQueryStopping(liveQuery);
          yield* liveQuery.query.close.pipe(
            Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            Effect.ignore,
          );
          yield* finalizeActiveTurnAfterQueryExit(liveQuery);
          yield* endSubagentCallsOfClosedQuery(liveQuery.nativeThreadId, "interrupted");
          yield* Deferred.succeed(liveQuery.closed, undefined);
        });

        const rememberProviderThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (providerThread: OrchestrationV2ProviderThread) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId === undefined || nativeThreadId === null) {
              return;
            }
            const enriched = withAdapterNativeMetadata(providerThread, nativeThreadId);
            yield* Ref.update(lastProviderThreadByNativeThread, (current) =>
              new Map(current).set(nativeThreadId, enriched),
            );
          });

        // The caller's roster can list work whose end is still queued behind the last run's events.
        const withOwnRoster = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
          const own =
            nativeThreadId == null
              ? undefined
              : (yield* Ref.get(lastProviderThreadByNativeThread)).get(
                  resolveAdoptedNativeThreadId(nativeThreadId),
                );
          return own === undefined
            ? providerThread
            : { ...providerThread, pendingBackgroundTasks: own.pendingBackgroundTasks };
        });

        // `claude --resume` shows the native title. A failed or timed-out rename forgets the
        // applied title so the next turn, even after a restart, sends it again.
        const applySessionTitle = Effect.fn("ClaudeAdapter.applySessionTitle")(function* (
          query: ClaudeAgentSdkQuerySession,
          nativeThreadId: string,
          title: string,
        ) {
          if (appliedSessionTitles.get(nativeThreadId) === title) return;
          const renamed = yield* query
            .renameSession(title)
            .pipe(Effect.timeout("10 seconds"), Effect.isSuccess);
          const resolvedNativeThreadId = resolveAdoptedNativeThreadId(nativeThreadId);
          if (renamed) {
            appliedSessionTitles.set(resolvedNativeThreadId, title);
          } else {
            appliedSessionTitles.delete(resolvedNativeThreadId);
          }
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            resolvedNativeThreadId,
          );
          if (remembered !== undefined) {
            yield* rememberProviderThread(remembered);
          }
        });

        const rosterForNativeThread = (
          all: ReadonlyMap<string, Map<string, OrchestrationV2PendingBackgroundTask>>,
          nativeThreadId: string,
        ): Map<string, OrchestrationV2PendingBackgroundTask> =>
          all.get(nativeThreadId) ?? new Map<string, OrchestrationV2PendingBackgroundTask>();

        const hasPendingBackgroundTaskOnNativeThread = (nativeThreadId: string, taskId: string) =>
          Ref.get(pendingBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => rosterForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const taskIdSetForNativeThread = (
          all: ReadonlyMap<string, Set<string>>,
          nativeThreadId: string,
        ): Set<string> => all.get(nativeThreadId) ?? new Set<string>();

        const addTaskIdsToNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          Ref.update(ref, (current) => {
            if (taskIds.length === 0) {
              return current;
            }
            const next = new Set(taskIdSetForNativeThread(current, nativeThreadId));
            let changed = false;
            for (const taskId of taskIds) {
              if (!next.has(taskId)) {
                next.add(taskId);
                changed = true;
              }
            }
            return changed ? new Map(current).set(nativeThreadId, next) : current;
          });

        const clearTaskIdFromNativeThreadSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.update(ref, (current) => {
            const existing = taskIdSetForNativeThread(current, nativeThreadId);
            if (!existing.has(taskId)) {
              return current;
            }
            const next = new Set(existing);
            next.delete(taskId);
            const updated = new Map(current);
            if (next.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, next);
            }
            return updated;
          });

        const clearNativeThreadTaskIdSet = (
          ref: Ref.Ref<Map<string, Set<string>>>,
          nativeThreadId: string,
        ) =>
          Ref.update(ref, (current) => {
            if (!current.has(nativeThreadId)) {
              return current;
            }
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const isWakeEligibleOpaqueBackgroundTaskOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(wakeEligibleBackgroundTasksByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread = (
          nativeThreadId: string,
          taskId: string,
        ) =>
          Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread).pipe(
            Effect.map((all) => taskIdSetForNativeThread(all, nativeThreadId).has(taskId)),
          );

        const isKnownOpaqueBackgroundTaskOnNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            if (yield* hasPendingBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            if (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(nativeThreadId, taskId)) {
              return true;
            }
            return yield* hasOpaqueBackgroundTaskReplayTombstoneOnNativeThread(
              nativeThreadId,
              taskId,
            );
          });

        const markWakeEligibleOpaqueBackgroundTasks = (
          nativeThreadId: string,
          taskIds: ReadonlyArray<string>,
        ) =>
          addTaskIdsToNativeThreadSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
            taskIds,
          );

        const consumeWakeEligibilityForBufferedNotification =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string, taskId: string) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              [taskId],
            );
          });

        const clearOpaqueBackgroundTaskReplayTombstone = (nativeThreadId: string, taskId: string) =>
          clearTaskIdFromNativeThreadSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
            taskId,
          );

        const releaseHeldTurnNotifications = Effect.fnUntraced(function* (
          nativeThreadId: string,
          answered?: SDKMessage,
          skipTurnId?: OrchestrationV2ProviderTurn["id"],
        ) {
          const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
          if (held === undefined) return;
          // A task-notification result answers only the held notice of its run; one naming no run
          // (a Monitor event) answers only notices from a CLI that reports no run ids.
          const wake =
            answered !== undefined && isClaudeTaskNotificationOriginResult(answered)
              ? answered.origin
              : undefined;
          const released = [...held.entries()].flatMap(([taskId, entry]) =>
            entry.providerTurnId !== skipTurnId &&
            (wake === undefined || entry.runId === wake.runId)
              ? [taskId]
              : [],
          );
          for (const taskId of released) held.delete(taskId);
          if (held.size === 0) heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          for (const taskId of released) {
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
          }
        });

        // Untraced with roster emission: this runs for each streamed roster update.
        const owedWakeTasksForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const previous = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const tasks: OrchestrationV2PendingBackgroundTask[] = [];
          const held = Array.from(
            heldTurnNotificationsByNativeThread.get(nativeThreadId)?.values() ?? [],
            (entry) => entry.task,
          );
          for (const task of [...held, ...(previous?.pendingBackgroundTasks ?? [])]) {
            if (
              !tasks.some((owed) => owed.taskId === task.taskId) &&
              !roster.has(task.taskId) &&
              (yield* isKnownOpaqueBackgroundTaskOnNativeThread(nativeThreadId, task.taskId))
            ) {
              // The work ended, so only its wake is owed; nobody has to act any more.
              const { needsUserAction: _ended, ...owed } = task;
              tasks.push(owed);
            }
          }
          // A background subagent's notice reaches the agent only through the continuation it
          // requested, so the thread still has work until that continuation starts.
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired === null) {
            const subagents = yield* Ref.get(sessionSubagentsByTaskId);
            for (const entry of (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []) {
              if (entry.type !== "system" || entry.subtype !== "task_notification") continue;
              const registered = subagents.get(entry.task_id);
              if (registered === undefined || tasks.some((owed) => owed.taskId === entry.task_id))
                continue;
              // Not "subagent": the Agent has ended, so it must not count as running.
              tasks.push({
                taskId: entry.task_id,
                kind: "background_task",
                ...(registered.task.title ? { description: registered.task.title } : {}),
              });
            }
          }
          return tasks;
        });

        const emitProviderThreadRoster = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly status?: OrchestrationV2ProviderThread["status"];
        }) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const awaitedTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(awaitedBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const userActionTaskIds = taskIdSetForNativeThread(
            yield* Ref.get(userActionBackgroundTasksByNativeThread),
            input.nativeThreadId,
          );
          const owedWakeTasks = yield* owedWakeTasksForNativeThread(input.nativeThreadId);
          const now = yield* DateTime.now;
          const providerThread: OrchestrationV2ProviderThread = {
            ...input.providerThread,
            providerSessionId: session.id,
            ...(input.status === undefined ? {} : { status: input.status }),
            pendingBackgroundTasks: [
              ...publishedPendingBackgroundTasks(
                input.nativeThreadId,
                roster,
                awaitedTaskIds,
                userActionTaskIds,
              ),
              ...owedWakeTasks,
            ],
            ...(goalsByNativeThread.has(input.nativeThreadId)
              ? { goal: goalsByNativeThread.get(input.nativeThreadId) ?? null }
              : {}),
            updatedAt: now,
          };
          yield* rememberProviderThread(providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread,
            pendingBackgroundWork: owedWakeTasks.length > 0,
          });
        });

        const trackClaudeGoal = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly context: ActiveClaudeTurnContext;
          readonly message: SDKMessage;
        }) {
          const current = goalsByNativeThread.get(input.nativeThreadId) ?? null;
          if (
            current?.status === "active" &&
            input.message.type === "assistant" &&
            input.message.parent_tool_use_id === null &&
            input.message.message.model !== "<synthetic>"
          ) {
            goalCheckedTurns.add(input.context.providerTurnId);
          }
          // Claude Code overrode a blocking Stop hook to end the turn; the goal was not judged met.
          if (
            input.message.type === "system" &&
            input.message.subtype === "notification" &&
            input.message.key === "stop-hook-block-cap"
          ) {
            goalCheckedTurns.delete(input.context.providerTurnId);
          }
          const next = nextClaudeGoal(current, input.message, yield* DateTime.now);
          if (next === undefined || providerGoalsEqual(current, next)) return;
          goalsByNativeThread.set(input.nativeThreadId, next);
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            input.nativeThreadId,
          );
          if (providerThread === undefined) return;
          const updated = { ...providerThread, goal: next, updatedAt: yield* DateTime.now };
          yield* rememberProviderThread(updated);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread: updated,
          });
        });

        const rememberOpaqueTasks = (tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>) =>
          tasks.length === 0
            ? Effect.void
            : Ref.update(lastKnownOpaqueTasks, (current) => {
                const updated = new Map(current);
                for (const task of tasks) updated.set(task.taskId, task);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              }).pipe(
                Effect.andThen(
                  Ref.update(listedBackgroundTaskIds, (current) => {
                    if (tasks.every((task) => current.has(task.taskId))) return current;
                    const updated = new Set(current);
                    for (const task of tasks) updated.add(task.taskId);
                    for (const oldest of updated) {
                      if (updated.size <= LISTED_BACKGROUND_TASK_IDS_MAX) break;
                      updated.delete(oldest);
                    }
                    return updated;
                  }),
                ),
              );

        const replacePendingBackgroundTasks =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
          ) {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              const updated = new Map(current);
              if (tasks.length === 0) {
                updated.delete(nativeThreadId);
              } else {
                updated.set(
                  nativeThreadId,
                  new Map(
                    tasks.map((task) => {
                      const previous = current.get(nativeThreadId)?.get(task.taskId);
                      return [task.taskId, { ...previous, ...task }] as const;
                    }),
                  ),
                );
              }
              return updated;
            });
            yield* rememberOpaqueTasks(tasks);
            if (tasks.length > 0) {
              yield* markWakeEligibleOpaqueBackgroundTasks(
                nativeThreadId,
                tasks.map((task) => task.taskId),
              );
            }
            const listed = new Set(tasks.map((task) => task.taskId));
            const keepListed = (current: Map<string, Set<string>>) => {
              const marked = current.get(nativeThreadId);
              if (marked === undefined) return current;
              const kept = new Set([...marked].filter((taskId) => listed.has(taskId)));
              if (kept.size === marked.size) return current;
              const updated = new Map(current);
              if (kept.size === 0) updated.delete(nativeThreadId);
              else updated.set(nativeThreadId, kept);
              return updated;
            };
            yield* Ref.update(awaitedBackgroundTasksByNativeThread, keepListed);
            yield* Ref.update(userActionBackgroundTasksByNativeThread, keepListed);
          });

        const upsertPendingBackgroundTask =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (
            nativeThreadId: string,
            task: OrchestrationV2PendingBackgroundTask,
          ) {
            const startedWait = yield* Ref.modify(
              pendingBackgroundTasksByNativeThread,
              (current) => {
                const roster = new Map(rosterForNativeThread(current, nativeThreadId));
                const previous = roster.get(task.taskId);
                const startedWait =
                  task.kind === "monitor"
                    ? previous?.kind !== "monitor"
                    : task.kind === "command" &&
                      previous?.command === undefined &&
                      isClaudeSleepTimer(task.command);
                roster.set(task.taskId, task);
                return [startedWait, new Map(current).set(nativeThreadId, roster)] as const;
              },
            );
            if (startedWait) {
              yield* addTaskIdsToNativeThreadSet(
                awaitedBackgroundTasksByNativeThread,
                nativeThreadId,
                [task.taskId],
              );
            }
            yield* rememberOpaqueTasks([task]);
            yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, [task.taskId]);
          });

        const clearPendingBackgroundTask = (nativeThreadId: string, taskId: string) =>
          Ref.modify(pendingBackgroundTasksByNativeThread, (current) => {
            const roster = rosterForNativeThread(current, nativeThreadId);
            if (!roster.has(taskId)) {
              return [false, current] as const;
            }
            const nextRoster = new Map(roster);
            nextRoster.delete(taskId);
            const updated = new Map(current);
            if (nextRoster.size === 0) {
              updated.delete(nativeThreadId);
            } else {
              updated.set(nativeThreadId, nextRoster);
            }
            return [true, updated] as const;
          }).pipe(
            Effect.tap(() =>
              Effect.all([
                clearTaskIdFromNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
                clearTaskIdFromNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  taskId,
                ),
              ]),
            ),
          );

        const clearPendingBackgroundTasksForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* Ref.update(pendingBackgroundTasksByNativeThread, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* clearNativeThreadTaskIdSet(awaitedBackgroundTasksByNativeThread, nativeThreadId);
            yield* clearNativeThreadTaskIdSet(
              userActionBackgroundTasksByNativeThread,
              nativeThreadId,
            );
            yield* endClaudeMonitorTasks((_taskId, task) => task.nativeThreadId === nativeThreadId);
          });

        const forgetAbsorbedWake = (nativeThreadId: string) =>
          Ref.update(absorbedWakes, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Set(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        const clearWakeStateForNativeThread =
          /* Provider events include streaming deltas; avoid a span for each update. */
          Effect.fnUntraced(function* (nativeThreadId: string) {
            yield* clearWakeReports(nativeThreadId);
            yield* Ref.update(wakeBuffers, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* Ref.update(requestedContinuations, (current) => {
              if (!current.has(nativeThreadId)) {
                return current;
              }
              const updated = new Map(current);
              updated.delete(nativeThreadId);
              return updated;
            });
            yield* forgetAbsorbedWake(nativeThreadId);
          });

        const releaseContinuationLatch = (nativeThreadId: string) =>
          Ref.update(requestedContinuations, (current) => {
            if (!current.has(nativeThreadId)) return current;
            const updated = new Map(current);
            updated.delete(nativeThreadId);
            return updated;
          });

        // Claude runs one root turn at a time, so a user turn's result also ends a wake turn it
        // folded in. The continuation replays that wake's buffered frames but gets no result of its own.
        const markAbsorbedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch !== undefined && latch.retired !== null) {
            yield* releaseContinuationLatch(nativeThreadId);
            return;
          }
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          const lastResult = messages.findLastIndex((entry) => entry.type === "result");
          if (!messages.slice(lastResult + 1).some(isClaudeRootTurnFrame)) return;
          yield* Ref.update(absorbedWakes, (current) => new Set(current).add(nativeThreadId));
          if (latch !== undefined && latch.end === undefined) {
            yield* Ref.update(requestedContinuations, (current) =>
              new Map(current).set(nativeThreadId, {
                ...latch,
                end: messages.findLast(isClaudeRootTurnFrame),
              }),
            );
          }
        });

        // The SDK emits no initial roster; reset roster and wake eligibility when opening a live query.
        const resetBackgroundTaskStateForNativeThreadProcess = Effect.fnUntraced(function* (
          nativeThreadId: string,
          options?: {
            readonly status?: OrchestrationV2ProviderThread["status"];
            /** The process exited on its own, taking work whose outcome had not reached the agent. */
            readonly exitedUnexpectedly?: boolean;
            /** Nothing will replay the buffered wakes, so they are reported as lost too. */
            readonly dropWakes?: boolean;
            readonly restoredCrons?: ReadonlyArray<SessionCronSummary>;
          },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            nativeThreadId,
          );
          const hadRoster = roster.size > 0;
          const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          const hadPersistedRoster = (remembered?.pendingBackgroundTasks?.length ?? 0) > 0;
          const priorOpaqueTombstones = taskIdSetForNativeThread(
            yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
            nativeThreadId,
          );
          const bufferedTaskNotificationIds = new Set<string>();
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          if (buffered !== undefined && options?.dropWakes !== true) {
            for (const message of buffered.messages) {
              if (message.type === "system" && message.subtype === "task_notification") {
                bufferedTaskNotificationIds.add(message.task_id);
              }
            }
          }
          const preservedOpaqueTombstones = [...priorOpaqueTombstones].filter((taskId) =>
            bufferedTaskNotificationIds.has(taskId),
          );
          // Idle outcomes reach Claude only through a wake; a requested one still delivers its buffer.
          const wakeRequested = (yield* Ref.get(requestedContinuations)).has(nativeThreadId);
          const lostBackgroundTasks =
            options?.exitedUnexpectedly === true
              ? [
                  ...claudePendingBackgroundTasksFromRoster(
                    roster,
                    taskIdSetForNativeThread(
                      yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                      nativeThreadId,
                    ),
                  ),
                  ...(yield* owedWakeTasksForNativeThread(nativeThreadId)),
                ].filter((task) => !(wakeRequested && bufferedTaskNotificationIds.has(task.taskId)))
              : [];
          if (options?.dropWakes) yield* clearWakeStateForNativeThread(nativeThreadId);
          scheduledWakeupsByNativeThread.delete(nativeThreadId);
          sessionCronsByNativeThread.delete(nativeThreadId);
          if (options?.restoredCrons?.length) {
            sessionCronsByNativeThread.set(nativeThreadId, options.restoredCrons);
          }
          possibleEarlyWakeNativeThreads.delete(nativeThreadId);
          heldTurnNotificationsByNativeThread.delete(nativeThreadId);
          yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
          yield* clearNativeThreadTaskIdSet(
            wakeEligibleBackgroundTasksByNativeThread,
            nativeThreadId,
          );
          yield* clearNativeThreadTaskIdSet(
            opaqueBackgroundTaskReplayTombstonesByNativeThread,
            nativeThreadId,
          );
          if (preservedOpaqueTombstones.length > 0) {
            yield* addTaskIdsToNativeThreadSet(
              opaqueBackgroundTaskReplayTombstonesByNativeThread,
              nativeThreadId,
              preservedOpaqueTombstones,
            );
          }
          if (remembered === undefined) {
            return;
          }
          if (lostBackgroundTasks.length > 0 && remembered.appThreadId !== null) {
            yield* emitProviderEvent({
              type: "background_work.lost",
              driver: CLAUDE_PROVIDER,
              threadId: remembered.appThreadId,
              providerThreadId: remembered.id,
              tasks: lostBackgroundTasks,
            });
          }
          if (!hadRoster && !hadPersistedRoster) {
            return;
          }
          const activeContext = yield* Ref.get(activeTurn);
          const status =
            options?.status ??
            (activeContext === null
              ? ("idle" as const)
              : remembered.status === "idle"
                ? ("active" as const)
                : remembered.status);
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: remembered,
            status,
          });
        });

        const claudeSubagentIds = (context: ActiveClaudeTurnContext, taskId: string) => ({
          nodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}`,
          }),
          childRootNodeId: idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:thread-root`,
          }),
          childThreadId: idAllocator.derive.subagentThread({
            driver: CLAUDE_PROVIDER,
            nativeThreadId: `${context.input.providerThread.id}:${taskId}`,
          }),
          turnItemId: idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: `task:${taskId}:subagent`,
          }),
        });

        const resolveItemOrdinal = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          Effect.sync(() => {
            const existing = context.itemOrdinals.get(nativeItemId);
            if (existing !== undefined) {
              return existing;
            }
            const ordinal = context.input.providerTurnOrdinal * 100 + context.itemOrdinals.size + 1;
            context.itemOrdinals.set(nativeItemId, ordinal);
            return ordinal;
          });

        const providerTurnPayload = (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: OrchestrationV2ProviderTurn["status"];
          readonly completedAt: DateTime.Utc | null;
        }): OrchestrationV2ProviderTurn => ({
          id: input.context.providerTurnId,
          providerThreadId: input.context.input.providerThread.id,
          nodeId: input.context.input.rootNodeId,
          runAttemptId: input.context.input.attemptId,
          nativeTurnRef: {
            driver: CLAUDE_PROVIDER,
            nativeId:
              input.context.nativeMessageCursor ??
              // Claude can store a steered prompt under the steer's uuid.
              (input.status === "interrupted" &&
              input.context.promptStarted &&
              input.context.steerUuids.size === 0
                ? `${input.context.nativeTurnId}${STOPPED_PROMPT_SEPARATOR}${input.context.promptUuid}`
                : input.status === "running" && input.context.promptUuid !== null
                  ? `${input.context.nativeTurnId}${SENT_PROMPT_SEPARATOR}${input.context.promptUuid}`
                  : input.context.nativeTurnId),
            strength: "weak",
          },
          ordinal: input.context.providerTurnOrdinal,
          status: input.status,
          startedAt: input.context.startedAt,
          completedAt: input.completedAt,
          ...(input.context.executedModel === undefined
            ? {}
            : { model: input.context.executedModel }),
        });

        // Set only while an approval card waits, so an edit that never asks costs no diff.
        const proposedDiffsByToolUseId = new Map<string, string>();

        const buildToolCallArtifacts = (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly classification: ClaudeToolClassification;
          readonly toolInput: ClaudeNativeToolInput;
          readonly threadId: ThreadId;
          readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly parentNodeId: OrchestrationV2ExecutionNode["id"];
          readonly ordinal: number;
          readonly output: ClaudeNativeToolOutput;
          readonly backgrounded?: boolean;
          readonly status: Extract<
            OrchestrationV2TurnItem["status"],
            "running" | "completed" | "failed" | "interrupted" | "cancelled"
          >;
          readonly startedAt: DateTime.Utc;
          readonly updatedAt: DateTime.Utc;
          readonly presentation: ClaudeToolPresentation | undefined;
          readonly toolNonExecutionKind?: string;
        }) => {
          // Claude sends display metadata only with the finished message, after the row is showing.
          const presentation =
            input.presentation ??
            mcpToolPresentation({ toolName: claudeMcpPresentationName(input.toolName) });
          const completedAt = input.status === "running" ? null : input.updatedAt;
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const turnItemId = idAllocator.derive.turnItemFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: input.nativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.parentNodeId,
            rootNodeId: input.rootNodeId,
            kind: "tool_call",
            status: input.status,
            countsForRun: false,
            providerThreadId:
              input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
            providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: input.startedAt,
            completedAt,
          };
          const readPath = ["read", "read file"].includes(input.classification.normalizedName)
            ? firstStringInputField(input.toolInput, ["file_path", "path"])?.trim()
            : undefined;
          const nativeToolInput = claudeNativeToolInputValue(input.toolInput);
          const searchTitle = ["grep", "glob", "ls"].includes(input.classification.normalizedName)
            ? formatSearchToolLabel({
                input:
                  nativeToolInput !== null &&
                  typeof nativeToolInput === "object" &&
                  !Array.isArray(nativeToolInput)
                    ? (nativeToolInput as Record<string, unknown>)
                    : undefined,
              })
            : undefined;
          const itemBase = {
            ...(input.toolNonExecutionKind === undefined
              ? {}
              : { toolNonExecutionKind: input.toolNonExecutionKind }),
            id: turnItemId,
            threadId: input.threadId,
            runId: input.runId,
            nodeId,
            providerThreadId:
              input.runId === null ? null : (input.context?.input.providerThread.id ?? null),
            providerTurnId: input.runId === null ? null : (input.context?.providerTurnId ?? null),
            nativeItemRef,
            parentItemId: null,
            ordinal: input.ordinal,
            status: input.status,
            title:
              readPath !== undefined
                ? formatReadToolLabel(readPath)
                : (searchTitle ??
                  dynamicToolTitle(input.toolName, nativeToolInput) ??
                  presentation.title ??
                  null),
            startedAt: input.startedAt,
            completedAt,
            updatedAt: input.updatedAt,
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
          const viewedImagePath = viewedImagePreviewPath(readPath);
          const itemType = input.classification.itemType;
          const webSearchPatterns = webSearchPatternsFromClaudeTool({
            toolInput: input.toolInput,
            output: input.output,
          });
          const webSearchResults = webSearchResultsFromClaudeOutput(input.output);
          const webFetchUrl = firstStringInputField(input.toolInput, ["url"])?.trim();
          const outputValue = claudeNativeToolOutputValue(input.output);
          const outputText =
            itemType === "command_execution"
              ? claudeCommandOutputText(input.output)
              : itemType === "file_change"
                ? claudeFileChangeText(input.output)
                : input.classification.normalizedName === "webfetch"
                  ? claudeWebFetchOutputText(input.output)
                  : claudeNativeToolOutputText(input.output);
          const exitCode =
            itemType === "command_execution" && input.status === "failed"
              ? claudeCommandExitCode(outputText)
              : undefined;
          const fileChangeDiff =
            outputText.length > 0
              ? outputText
              : input.status === "running"
                ? proposedDiffsByToolUseId.get(input.nativeItemId)
                : undefined;
          const turnItem: OrchestrationV2TurnItem =
            itemType === "command_execution"
              ? {
                  ...itemBase,
                  type: "command_execution",
                  input: commandInputFromClaudeTool(input.toolName, input.toolInput),
                  ...commandDescription(nativeToolInput),
                  ...claudeSavedOutput(input.output),
                  // Claude reports success without an exit code. A search can print
                  // errors it found, even in a subagent's text-only result.
                  ...(input.status === "completed" &&
                  !input.backgrounded &&
                  field(outputValue, "interrupted") !== true &&
                  field(outputValue, "backgroundTaskId") === undefined
                    ? { outputIndicatesFailure: false }
                    : {}),
                  ...(outputText.length === 0 ? {} : { output: outputText }),
                  ...(exitCode === undefined ? {} : { exitCode }),
                }
              : itemType === "file_change"
                ? {
                    ...itemBase,
                    type: "file_change",
                    fileName: fileNameFromClaudeTool(input.toolName, input.toolInput, input.status),
                    operation: claudeFileOperation(
                      input.classification.normalizedName,
                      input.output,
                    ),
                    ...(fileChangeDiff === undefined ? {} : { diffStr: fileChangeDiff }),
                  }
                : itemType === "web_search"
                  ? {
                      ...itemBase,
                      type: "web_search",
                      ...(webSearchPatterns.length === 0
                        ? {}
                        : { patterns: [...webSearchPatterns] }),
                      ...(webSearchResults.length > 0
                        ? { results: [...webSearchResults] }
                        : (input.classification.normalizedName === "webfetch" ||
                              input.status === "failed") &&
                            outputText.trim().length > 0
                          ? {
                              results: [
                                {
                                  ...(webFetchUrl === undefined ? {} : { url: webFetchUrl }),
                                  snippet: withoutTrailingHighSurrogate(
                                    outputText.slice(0, WEB_FETCH_SNIPPET_MAX_CHARS),
                                  ),
                                },
                              ],
                            }
                          : {}),
                    }
                  : {
                      ...itemBase,
                      type: "dynamic_tool",
                      ...(presentation.toolIcon === undefined
                        ? {}
                        : { toolIcon: presentation.toolIcon }),
                      ...(presentation.toolSource === undefined
                        ? {}
                        : { toolSource: presentation.toolSource }),
                      toolName: input.toolName,
                      ...(viewedImagePath === undefined ? {} : { viewedImagePath }),
                      input: claudeNativeToolInputValue(input.toolInput),
                      ...(outputValue === undefined ? {} : { output: outputValue }),
                    };
          return { node, turnItem };
        };

        const emitToolCallArtifacts = Effect.fnUntraced(function* (artifacts: {
          readonly node: OrchestrationV2ExecutionNode;
          readonly turnItem: OrchestrationV2TurnItem;
        }) {
          yield* emitProviderEvent({
            type: "node.updated",
            driver: CLAUDE_PROVIDER,
            node: artifacts.node,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        // A `context: fork` skill, or a foreground subagent whose replies were never streamed,
        // leaves no model on any frame; only its transcript records it, written once it finishes.
        const transcriptModel = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nativeThreadId: string,
          taskId: string,
        ) {
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.model !== null ||
            registered.task.status === "running"
          ) {
            return undefined;
          }
          const model = yield* queryRunner
            .subagentModel({
              sessionId: nativeThreadId,
              agentId: taskId,
              dir: context.input.runtimePolicy.cwd,
              environment: adapterOptions.environment,
              threadId: context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-model-lookup-failed", {
                  taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          return model === null || model === "<synthetic>"
            ? undefined
            : canonicalClaudeSubagentModel(modelCatalog, model);
        });

        // Resume frames reference the launch call, but task_started names SendMessage; recover the mapping from CLI storage.
        const recoverResumedClaudeSubagent = Effect.fnUntraced(function* (resume: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeThreadId: string;
          readonly taskId: string;
          readonly toolUseId: string | undefined;
          readonly title: string;
        }) {
          if (
            resume.toolUseId === undefined ||
            findToolCall(resume.context, resume.toolUseId) === undefined ||
            resume.context.subagentsByTaskId.has(resume.taskId) ||
            (yield* Ref.get(sessionSubagentsByTaskId)).has(resume.taskId)
          ) {
            return;
          }
          const launchToolUseId = yield* queryRunner
            .subagentLaunchToolUseId({
              sessionId: resume.nativeThreadId,
              agentId: resume.taskId,
              dir: resume.context.input.runtimePolicy.cwd,
              environment: adapterOptions.environment,
              threadId: resume.context.input.threadId,
              providerSessionId: input.providerSessionId,
            })
            .pipe(
              Effect.catch(() =>
                Effect.logWarning("orchestration-v2.claude-subagent-launch-lookup-failed", {
                  taskId: resume.taskId,
                }).pipe(Effect.as(null)),
              ),
            );
          if (launchToolUseId === null || launchToolUseId === resume.toolUseId) {
            return;
          }
          const ids = claudeSubagentIds(resume.context, resume.taskId);
          const now = yield* DateTime.now;
          const subagent: ActiveClaudeSubagent = {
            nativeTaskType: undefined,
            confirmedOutcome: undefined,
            childThread: null,
            task: {
              id: ids.nodeId,
              threadId: resume.context.input.threadId,
              runId: resume.context.input.runId,
              parentNodeId: resume.context.input.rootNodeId,
              origin: "provider_native",
              createdBy: "agent",
              driver: CLAUDE_PROVIDER,
              providerInstanceId: resume.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId: ids.childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: resume.taskId,
                strength: "strong",
              },
              prompt: "",
              title: resume.title,
              model: null,
              result: null,
              status: "completed",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
            },
            rootNodeId: resume.context.input.rootNodeId,
            childThreadId: ids.childThreadId,
            childRootNodeId: ids.childRootNodeId,
            turnItemId: ids.turnItemId,
            turnItemOrdinal: yield* resolveItemOrdinal(
              resume.context,
              `task:${resume.taskId}:subagent`,
            ),
            providerTurnId: resume.context.providerTurnId,
            runToolUseId: launchToolUseId,
            effort: undefined,
            nextChildItemOrdinal: 100,
            resultNativeItemId: `task:${resume.taskId}:result`,
            resultItemOrdinal: null,
            lastAssistantText: null,
            lastAssistantMessageId: null,
            receivedStreamedStep: false,
            progressStepCount: 0,
          };
          yield* Ref.update(sessionSubagentsByTaskId, (current) =>
            new Map(current).set(resume.taskId, subagent),
          );
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            new Map(current).set(launchToolUseId, resume.taskId),
          );
        });

        const withWorkflowMemberThreadIds = (
          workflow: OrchestrationV2SubagentWorkflow,
          coordinatorChildThreadId: ThreadId,
        ): OrchestrationV2SubagentWorkflow => ({
          ...workflow,
          agents: workflow.agents.map((member) => ({
            ...member,
            childThreadId: idAllocator.derive.subagentThread({
              driver: CLAUDE_PROVIDER,
              nativeThreadId: `${coordinatorChildThreadId}:agent:${member.index}`,
            }),
          })),
        });

        const emitSubagentConversationMessage = Effect.fnUntraced(function* (input: {
          readonly nativeItemId: string;
          readonly threadId: ThreadId;
          readonly senderThreadId?: ThreadId;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly role: "user" | "assistant";
          readonly text: string;
          readonly workflowScript?: boolean;
          readonly ordinal: number;
          readonly now: DateTime.Utc;
        }) {
          const artifacts = makeSubagentConversationArtifacts({
            messageId: idAllocator.derive.messageFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            turnItemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: input.nativeItemId,
            }),
            threadId: input.threadId,
            ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
            rootNodeId: input.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeItemId,
              strength: "strong",
            },
            role: input.role,
            text: input.text,
            ...(input.workflowScript === undefined ? {} : { workflowScript: input.workflowScript }),
            ordinal: input.ordinal,
            now: input.now,
          });
          yield* emitProviderEvent({
            type: "message.updated",
            driver: CLAUDE_PROVIDER,
            message: artifacts.message,
          });
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: artifacts.turnItem,
          });
        });

        const projectClaudeWorkflowMembers = Effect.fnUntraced(function* (input: {
          readonly coordinator: ActiveClaudeSubagent;
          readonly workflow: OrchestrationV2SubagentWorkflow;
          readonly runningMembersOnly?: boolean;
        }) {
          const parentThread = input.coordinator.childThread;
          const taskId = input.coordinator.task.nativeTaskRef?.nativeId;
          if (parentThread === null || taskId === undefined || taskId === null) return;
          const now = yield* DateTime.now;
          const seen = yield* Ref.get(workflowMemberStates);
          const transcriptDir = input.workflow.runHandles?.transcriptDir;
          const membersWithMetadata = input.workflow.agents.slice();

          for (const [memberIndex, member] of input.workflow.agents.entries()) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            const memberKey = `${input.coordinator.childThreadId}:agent:${member.index}`;
            const previous = seen.get(memberKey);
            const stopRequestedAt = workflowStops.get(taskId)?.requestedAt;
            const status =
              (member.state === "queued" || member.state === "running") &&
              input.coordinator.task.status !== "running"
                ? input.coordinator.task.status
                : member.state === "queued"
                  ? "pending"
                  : member.stopped === true
                    ? "cancelled"
                    : member.state;
            const settled = status !== "pending" && status !== "running";
            if (input.runningMembersOnly === true && status !== "running") continue;
            const prompt = member.prompt ?? member.label;
            const model = member.model ?? parentThread.modelSelection.model;
            const attempt = member.attempt ?? previous?.attempt ?? 1;
            const restarted = previous !== undefined && attempt > previous.attempt;
            const createdAt = previous?.createdAt ?? now;
            const startedAt =
              status === "pending"
                ? null
                : member.startedAt !== undefined
                  ? DateTime.makeUnsafe(member.startedAt)
                  : ((restarted ? null : previous?.startedAt) ??
                    (status === "running" ? now : null));
            const completedAt = settled
              ? member.completedAt !== undefined
                ? DateTime.makeUnsafe(member.completedAt)
                : ((restarted ? null : previous?.completedAt) ?? now)
              : null;
            const changed =
              restarted ||
              previous?.status !== status ||
              !Equal.equals(previous?.startedAt, startedAt) ||
              !Equal.equals(previous?.completedAt, completedAt) ||
              previous?.result !== member.result ||
              previous?.label !== member.label ||
              previous?.prompt !== prompt ||
              previous?.model !== model;
            const agentId = member.agentId;
            // A reused answer's transcript is the earlier run's: its lines derive that run's item ids, so only the closing reply is taken.
            const ownsTranscript = member.cached !== true;
            const readTranscript =
              settled &&
              transcriptDir !== undefined &&
              agentId !== undefined &&
              (input.coordinator.task.status === "running"
                ? (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) < 3
                : restarted || previous?.finalTranscriptRead !== true);
            const readLiveTranscript =
              ownsTranscript &&
              status === "running" &&
              transcriptDir !== undefined &&
              agentId !== undefined;
            if (!changed && !readTranscript && !readLiveTranscript) continue;

            const nodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: memberKey,
            });
            const childRootNodeId = idAllocator.derive.nodeFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: `${memberKey}:thread-root`,
            });
            const childThreadId = member.childThreadId;
            if (childThreadId === undefined) continue;

            if (
              previous === undefined ||
              previous.label !== member.label ||
              previous.model !== model
            ) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: makeSubagentChildThread({
                  parentThread,
                  childThreadId,
                  parentNodeId: nodeId,
                  activeProviderThreadId: null,
                  providerInstanceId: parentThread.providerInstanceId,
                  modelSelection: { instanceId: parentThread.providerInstanceId, model },
                  title: member.label,
                  now: createdAt,
                  createdBy: "agent",
                  creationSource: "provider",
                }),
              });
            }
            if (previous === undefined || previous.prompt !== prompt) {
              yield* emitSubagentConversationMessage({
                nativeItemId: `${memberKey}:prompt`,
                threadId: childThreadId,
                rootNodeId: childRootNodeId,
                role: "user",
                text: prompt,
                ordinal: 100,
                now,
              });
            }

            const task = {
              id: nodeId,
              threadId: parentThread.id,
              runId: null,
              parentNodeId: input.coordinator.childRootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: parentThread.providerInstanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: memberKey,
                strength: "strong" as const,
              },
              prompt,
              title: member.label,
              model,
              status,
              result: member.result ?? null,
              startedAt,
              completedAt,
              updatedAt: now,
            } satisfies OrchestrationV2Subagent;

            const nodeBase = {
              runId: null,
              status,
              countsForRun: false,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: task.nativeTaskRef,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt,
              completedAt,
            };
            if (changed) {
              for (const node of [
                {
                  ...nodeBase,
                  id: nodeId,
                  threadId: parentThread.id,
                  parentNodeId: input.coordinator.childRootNodeId,
                  rootNodeId: input.coordinator.childRootNodeId,
                  kind: "subagent" as const,
                },
                {
                  ...nodeBase,
                  id: childRootNodeId,
                  threadId: childThreadId,
                  parentNodeId: null,
                  rootNodeId: childRootNodeId,
                  kind: "root_turn" as const,
                },
              ]) {
                yield* emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node });
              }
              yield* emitProviderEvent({
                type: "subagent.updated",
                driver: CLAUDE_PROVIDER,
                subagent: task,
              });
            }

            const toolCalls = previous?.toolCalls ?? new Map<string, ActiveClaudeToolCall>();
            let nextItemOrdinal = previous?.nextItemOrdinal ?? 100;
            const target: ClaudeSubagentProjectionTarget = {
              childThreadId,
              childRootNodeId,
              nextOrdinal: () => ++nextItemOrdinal,
              toolCalls,
              stopRequestedAt,
            };
            const endOpenToolCalls = Effect.fnUntraced(function* () {
              if (toolCalls.size === 0) return;
              yield* endToolCalls({
                context: null,
                toolCalls: [...toolCalls.values()],
                status: "interrupted",
                completedAt: now,
              });
              toolCalls.clear();
            });
            if (restarted) yield* endOpenToolCalls();
            // Retries can rewrite transcripts past the cursor; rereading from zero repeats only already shown items.
            let transcriptCursor =
              previous === undefined || restarted || previous.agentId !== agentId
                ? initialWorkflowAgentTranscriptCursor
                : previous.transcriptCursor;
            let transcriptMetadata =
              previous === undefined || restarted || previous.agentId !== agentId
                ? {}
                : previous.transcriptMetadata;
            let textShown = !restarted && previous?.textShown === true;
            let resultShown = !restarted && previous?.resultShown === true;
            let turnEnded = !restarted && previous?.turnEnded === true;
            let transcriptRead = false;
            let lastReadAt = now;
            // Pre-tool text is not the reply; wait for turn end.
            const awaitingReply = () => settled && transcriptRead && !turnEnded && !resultShown;
            const flushWindowLeft = (at: DateTime.Utc) =>
              completedAt === null
                ? 0
                : WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS -
                  (DateTime.toEpochMillis(at) - DateTime.toEpochMillis(completedAt));
            // Drain capped reads; settled replies can lie beyond the cap.
            let transcriptDrained = true;
            // The reply folds across reads: Claude can write a message's later blocks after the first was shown.
            const shownReply =
              previous === undefined || restarted || previous.agentId !== agentId
                ? undefined
                : previous.reusedReply;
            let reusedReply = shownReply;
            if (
              (readTranscript || readLiveTranscript) &&
              transcriptDir !== undefined &&
              agentId !== undefined
            ) {
              const readNext = (cursor: WorkflowAgentTranscriptCursor) =>
                readWorkflowAgentTranscript({
                  transcriptDir,
                  agentId,
                  cursor,
                  ...(adapterOptions.environment.CLAUDE_CONFIG_DIR === undefined
                    ? {}
                    : {
                        configDir: path.resolve(
                          session.cwd,
                          adapterOptions.environment.CLAUDE_CONFIG_DIR,
                        ),
                      }),
                }).pipe(Effect.option);
              const drain = Effect.fnUntraced(function* () {
                lastReadAt = yield* DateTime.now;
                transcriptDrained = false;
                while (!transcriptDrained) {
                  const read = yield* readNext(transcriptCursor);
                  if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
                    return false;
                  if (Option.isNone(read)) break;
                  transcriptRead = true;
                  // A replaced or shortened file is read again from zero, so its reply starts over.
                  if (read.value.startOffset < transcriptCursor.offset) reusedReply = undefined;
                  const advanced = read.value.cursor.offset !== transcriptCursor.offset;
                  transcriptCursor = read.value.cursor;
                  transcriptMetadata = mergeWorkflowAgentMetadata(
                    read.value.lines,
                    transcriptMetadata,
                  );
                  for (const line of read.value.lines) {
                    if (!ownsTranscript) reusedReply = claudeTranscriptReply(reusedReply, line);
                    else if (yield* projectSubagentTranscriptLine(target, line)) textShown = true;
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                  // A line longer than the cap can't advance; stop rather than spin.
                  transcriptDrained = !read.value.truncated || !advanced;
                }
                return true;
              });
              if (!(yield* drain())) return;
              // The coordinator sends no more frames; wait out the transcript flush before using the excerpt.
              // A reused reply waits without an excerpt too: only its transcript carries the closing block.
              const waitLeft = flushWindowLeft(lastReadAt);
              if (
                input.coordinator.task.status !== "running" &&
                awaitingReply() &&
                (member.result !== undefined || !ownsTranscript) &&
                waitLeft > 0
              ) {
                yield* Effect.sleep(waitLeft);
                if (!(yield* drain())) return;
              }
            }
            if (
              transcriptRead &&
              (transcriptMetadata.effort !== member.effort ||
                transcriptMetadata.speed !== member.speed)
            ) {
              membersWithMetadata[memberIndex] = {
                ...member,
                effort: transcriptMetadata.effort,
                speed: transcriptMetadata.speed,
              };
            }
            if (settled) {
              // Open calls receive no results after their member settles.
              yield* endOpenToolCalls();
              // A read that adds nothing to the reply leaves the shown message alone.
              const reply = reusedReply?.text === shownReply?.text ? undefined : reusedReply?.text;
              if (
                reply !== undefined ||
                (!textShown &&
                  !resultShown &&
                  member.result !== undefined &&
                  (!transcriptRead || flushWindowLeft(lastReadAt) <= 0))
              ) {
                // This id is the member's own, so a reused reply never takes the earlier thread's message.
                yield* emitSubagentConversationMessage({
                  nativeItemId: `${memberKey}:result:${attempt}`,
                  threadId: childThreadId,
                  rootNodeId: childRootNodeId,
                  role: "assistant",
                  text: reply ?? `Partial answer from workflow progress:\n\n${member.result}`,
                  ordinal: target.nextOrdinal(),
                  now,
                });
                if (reply === undefined) resultShown = true;
                else textShown = true;
              }
            }

            // A reused reply is final only at its turn end, so a block written after this read is still taken.
            const finalTranscriptRead =
              (!restarted && previous?.finalTranscriptRead === true) ||
              (readTranscript &&
                transcriptRead &&
                transcriptDrained &&
                textShown &&
                (ownsTranscript || turnEnded) &&
                input.coordinator.task.status !== "running");
            yield* Ref.update(workflowMemberStates, (current) =>
              new Map(current).set(memberKey, {
                status,
                attempt,
                agentId,
                result: member.result,
                label: member.label,
                prompt,
                model,
                transcriptReadAttempts:
                  (restarted ? 0 : (previous?.transcriptReadAttempts ?? 0)) +
                  (readTranscript ? 1 : 0),
                finalTranscriptRead,
                transcriptCursor,
                transcriptMetadata,
                reusedReply: finalTranscriptRead ? undefined : reusedReply,
                nextItemOrdinal,
                toolCalls,
                textShown,
                turnEnded,
                resultShown,
                createdAt,
                startedAt,
                completedAt,
              }),
            );
          }
          if (
            membersWithMetadata.some((member, index) => member !== input.workflow.agents[index])
          ) {
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId) !== input.coordinator)
              return;
            input.coordinator.task = {
              ...input.coordinator.task,
              workflow: { ...input.workflow, agents: membersWithMetadata },
            };
            yield* emitProviderEvent({
              type: "subagent.updated",
              driver: CLAUDE_PROVIDER,
              subagent: input.coordinator.task,
            });
          }
        });

        // Claude throttles full workflow snapshots, so follow running members' transcripts between them.
        const followingWorkflowMemberTranscripts = new Set<string>();
        const followWorkflowMemberTranscripts = Effect.fnUntraced(function* (taskId: string) {
          if (followingWorkflowMemberTranscripts.has(taskId)) return;
          followingWorkflowMemberTranscripts.add(taskId);
          yield* Effect.gen(function* () {
            while (true) {
              yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              const running = yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  const coordinator = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                  if (
                    coordinator?.task.workflow === undefined ||
                    coordinator.task.status !== "running"
                  )
                    return false;
                  yield* projectClaudeWorkflowMembers({
                    coordinator,
                    workflow: coordinator.task.workflow,
                    runningMembersOnly: true,
                  });
                  return true;
                }),
              );
              if (!running) return;
            }
          }).pipe(
            Effect.ensuring(Effect.sync(() => followingWorkflowMemberTranscripts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const confirmedSubagentOutcome = (task: OrchestrationV2Subagent | undefined) => {
          if (
            task === undefined ||
            task.completedAt === null ||
            (task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled")
          )
            return;
          return { status: task.status, completedAt: task.completedAt, result: task.result };
        };

        const discardBufferedSubagentStarts = (
          nativeThreadId: string,
          taskId: string,
          outcome: SDKMessage,
        ) =>
          Ref.update(wakeBuffers, (current) => {
            const entry = current.get(nativeThreadId);
            if (entry === undefined) return current;
            const outcomeIndex = entry.messages.indexOf(outcome);
            const messages = entry.messages.filter(
              (buffered, index) =>
                !(
                  (outcomeIndex === -1 || index < outcomeIndex) &&
                  buffered.type === "system" &&
                  (buffered.subtype === "task_started" || buffered.subtype === "task_progress") &&
                  buffered.task_id === taskId
                ),
            );
            return messages.length === entry.messages.length
              ? current
              : new Map(current).set(nativeThreadId, { ...entry, messages });
          });

        // Claude Code records the effort a subagent ran at only in its transcript.
        const findSubagentTranscriptDir = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const cwd = context.input.runtimePolicy.cwd;
          if (cwd === null) return undefined;
          const configured = adapterOptions.environment.CLAUDE_CONFIG_DIR?.trim();
          const configDir = configured ? path.resolve(cwd, configured) : undefined;
          const projectsDir = path.join(
            configDir ?? path.join(yield* HostProcess.HomeDirectory, ".claude"),
            "projects",
          );
          const projects = yield* fileSystem.readDirectoryEntries(projectsDir).pipe(
            Effect.map(directoryCandidateNames),
            Effect.orElseSucceed((): ReadonlyArray<string> => []),
          );
          for (const group of claudeProjectsOwnFirst(projects, cwd)) {
            const [transcriptDir] = yield* Effect.filter(
              group.map((project) =>
                path.join(projectsDir, project, context.nativeThreadId, "subagents"),
              ),
              (candidate) =>
                fileSystem
                  .exists(path.join(candidate, `agent-${taskId}.jsonl`))
                  .pipe(Effect.orElseSucceed(() => false)),
              { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
            );
            if (transcriptDir !== undefined) return { transcriptDir, configDir };
          }
          return undefined;
        });

        // Reads on from `from` until the first reply or the end of what is written; undefined when unreadable.
        const readSubagentTranscriptMetadata = Effect.fnUntraced(function* (
          located: { readonly transcriptDir: string; readonly configDir: string | undefined },
          taskId: string,
          from: {
            readonly cursor: WorkflowAgentTranscriptCursor;
            readonly metadata: WorkflowAgentMetadata;
          },
        ) {
          let { cursor, metadata } = from;
          while (metadata.messageId === undefined) {
            const next = yield* readWorkflowAgentTranscript({
              transcriptDir: located.transcriptDir,
              agentId: taskId,
              cursor,
              ...(located.configDir === undefined ? {} : { configDir: located.configDir }),
            }).pipe(Effect.option);
            if (Option.isNone(next)) return undefined;
            metadata = mergeWorkflowAgentMetadata(next.value.lines, metadata);
            const advanced = next.value.cursor.offset !== cursor.offset;
            cursor = next.value.cursor;
            if (!next.value.truncated || !advanced) break;
          }
          return { cursor, metadata };
        });

        const readSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          completed: boolean,
        ) {
          const located = yield* findSubagentTranscriptDir(context, taskId);
          if (located === undefined) return undefined;
          const first = yield* readSubagentTranscriptMetadata(located, taskId, {
            cursor: initialWorkflowAgentTranscriptCursor,
            metadata: {},
          });
          if (first === undefined) return undefined;
          // A completed subagent can settle before its first reply is flushed; wait out the flush once.
          if (!completed || first.metadata.messageId !== undefined) return first.metadata.effort;
          yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
          return (
            (yield* readSubagentTranscriptMetadata(located, taskId, first))?.metadata.effort ??
            first.metadata.effort
          );
        });

        const progressStepItemId = (subagent: ActiveClaudeSubagent) =>
          `${subagent.resultNativeItemId}:progress:${subagent.progressStepCount}`;

        const completeSubagentProgressStep = Effect.fnUntraced(function* (
          subagent: ActiveClaudeSubagent,
          completedAt: DateTime.Utc,
        ) {
          const step = subagentToolCalls.get(progressStepItemId(subagent));
          if (step === undefined) return;
          subagentToolCalls.delete(step.nativeItemId);
          yield* endToolCalls({
            context: null,
            toolCalls: [step],
            status: "completed",
            completedAt,
          });
        });

        const updateClaudeSubagentNode = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly taskId: string;
          readonly toolUseId?: string;
          readonly prompt?: string;
          readonly title?: string;
          readonly model?: string;
          readonly effort?: string;
          readonly owner?: ActiveClaudeSubagent;
          readonly nativeTaskType?: string;
          readonly progress?: string;
          readonly workflowFrame?: unknown;
          readonly workflowName?: string;
          readonly workflowRunHandles?: OrchestrationV2WorkflowRunHandles;
          readonly result?: string | undefined;
          readonly status: Extract<
            OrchestrationV2ExecutionNode["status"],
            "running" | "completed" | "failed" | "cancelled"
          >;
          readonly reopen?: boolean;
          readonly nativeRunId?: string;
          readonly nativeOutcome?: Extract<
            SDKMessage,
            { readonly type: "system"; readonly subtype: "task_notification" }
          >;
          // The process that ran it exited, which confirms the outcome as a native one would.
          readonly processExited?: true;
          readonly onlyIfRunningInRun?: RunId | null;
        }) {
          const registeredSubagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId);
          const existingSubagent =
            input.onlyIfRunningInRun !== undefined
              ? registeredSubagent
              : (input.context.subagentsByTaskId.get(input.taskId) ??
                (input.toolUseId === undefined
                  ? undefined
                  : input.context.subagentsByToolUseId.get(input.toolUseId)) ??
                registeredSubagent);
          if (existingSubagent === undefined && input.status !== "running") {
            return;
          }
          if (
            input.onlyIfRunningInRun !== undefined &&
            (existingSubagent?.task.status !== "running" ||
              existingSubagent.task.runId !== input.onlyIfRunningInRun)
          )
            return;
          // Only task_started may reopen a terminal task id on resume; late task_progress must not.
          const isReopen =
            input.reopen === true &&
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running";
          if (
            existingSubagent !== undefined &&
            existingSubagent.task.status !== "running" &&
            input.status === "running" &&
            !isReopen
          ) {
            return;
          }
          // Resume task_started uses the SendMessage tool_use_id and sent message as its prompt.
          const resumeToolUseId =
            input.reopen === true &&
            existingSubagent !== undefined &&
            input.toolUseId !== undefined &&
            input.toolUseId !== existingSubagent.runToolUseId &&
            input.prompt !== undefined
              ? input.toolUseId
              : null;
          const lifecycleChanged =
            existingSubagent === undefined ||
            existingSubagent.task.status !== input.status ||
            (input.reopen === true && input.status === "running");

          const now = yield* DateTime.now;
          // With no turn open, only the owner's run is sure to still be listening for its agents.
          const launchedBy =
            input.owner !== undefined &&
            settledTurnByNativeThread.get(input.context.nativeThreadId) === input.context
              ? {
                  runId: input.owner.task.runId,
                  rootNodeId: input.owner.rootNodeId,
                  providerTurnId: input.owner.providerTurnId,
                }
              : {
                  runId: input.context.input.runId,
                  rootNodeId: input.context.input.rootNodeId,
                  providerTurnId: input.context.providerTurnId,
                };
          const nativeItemId = `task:${input.taskId}`;
          const derivedIds = claudeSubagentIds(input.context, input.taskId);
          const nodeId = existingSubagent?.task.id ?? derivedIds.nodeId;
          const childRootNodeId = existingSubagent?.childRootNodeId ?? derivedIds.childRootNodeId;
          const childThreadId = existingSubagent?.childThreadId ?? derivedIds.childThreadId;
          const turnItemOrdinal =
            existingSubagent?.turnItemOrdinal ??
            (yield* resolveItemOrdinal(input.context, `${nativeItemId}:subagent`));
          const priorTask =
            existingSubagent === undefined
              ? undefined
              : isReopen
                ? (({ progress: _staleProgress, ...rest }) => ({ ...rest, result: null }))(
                    existingSubagent.task,
                  )
                : existingSubagent.task;
          const workflow = mergeClaudeWorkflowProgress({
            previous: priorTask?.workflow,
            ...(input.workflowName === undefined ? {} : { name: input.workflowName }),
            ...(input.workflowRunHandles === undefined
              ? {}
              : { runHandles: input.workflowRunHandles }),
            // A Stop is evidence only about the lifecycle it was requested in.
            failedBeforeStop: isReopen
              ? undefined
              : failedBeforeWorkflowStop(input.taskId, input.status === "cancelled"),
            message: input.workflowFrame,
          });
          const workflowWithThreads =
            workflow === undefined
              ? undefined
              : withWorkflowMemberThreadIds(workflow, childThreadId);
          // Unstated effort stays unknown until the transcript reports it: a custom agent definition may override the owner's.
          // Read it before the settle: a run stops consuming events once its subagents settle.
          const effort =
            existingSubagent === undefined
              ? input.effort
              : (existingSubagent.effort ??
                input.effort ??
                (lifecycleChanged &&
                input.status !== "running" &&
                existingSubagent.task.modelSelection !== undefined &&
                (input.nativeTaskType ?? existingSubagent.nativeTaskType) !==
                  CLAUDE_WORKFLOW_TASK_TYPE
                  ? yield* readSubagentTranscriptEffort(
                      input.context,
                      input.taskId,
                      input.status === "completed",
                    )
                  : undefined));
          const model = input.model ?? priorTask?.model ?? null;
          const movesToCurrentRun =
            input.reopen === true && input.status === "running" && existingSubagent !== undefined;
          const task = {
            ...(priorTask ?? {
              id: nodeId,
              threadId: input.context.input.threadId,
              runId: launchedBy.runId,
              parentNodeId: input.owner?.task.id ?? input.context.input.rootNodeId,
              origin: "provider_native" as const,
              createdBy: "agent" as const,
              driver: CLAUDE_PROVIDER,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              providerThreadId: null,
              childThreadId,
              nativeTaskRef: {
                driver: CLAUDE_PROVIDER,
                nativeId: input.taskId,
                strength: "strong" as const,
              },
              prompt: input.prompt ?? "",
              title: input.title ?? null,
              model: input.model ?? null,
              result: null,
              startedAt: now,
            }),
            status: input.status,
            ...(movesToCurrentRun ? { runId: launchedBy.runId } : {}),
            ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
            ...(input.title === undefined ? {} : { title: input.title }),
            model,
            ...(existingSubagent === undefined || existingSubagent.task.modelSelection !== undefined
              ? {
                  modelSelection: claudeSubagentModelSelection(
                    modelCatalog,
                    input.context.input.modelSelection.instanceId,
                    model || input.context.input.modelSelection.model,
                    effort,
                  ),
                }
              : {}),
            ...(input.progress === undefined ? {} : { progress: input.progress }),
            ...(workflowWithThreads === undefined ? {} : { workflow: workflowWithThreads }),
            ...(input.result === undefined ? {} : { result: input.result }),
            ...(isReopen ? { startedAt: now } : {}),
            completedAt: input.status === "running" ? null : (priorTask?.completedAt ?? now),
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const subagent = {
            task,
            nativeTaskType: input.nativeTaskType ?? existingSubagent?.nativeTaskType,
            confirmedOutcome:
              input.nativeOutcome !== undefined || input.processExited === true
                ? confirmedSubagentOutcome(task)
                : isReopen
                  ? undefined
                  : existingSubagent?.confirmedOutcome,
            rootNodeId: existingSubagent?.rootNodeId ?? launchedBy.rootNodeId,
            childThreadId,
            childRootNodeId,
            turnItemId: existingSubagent?.turnItemId ?? derivedIds.turnItemId,
            turnItemOrdinal,
            providerTurnId:
              existingSubagent === undefined || movesToCurrentRun
                ? launchedBy.providerTurnId
                : existingSubagent.providerTurnId,
            runToolUseId:
              existingSubagent === undefined
                ? (input.toolUseId ?? null)
                : (resumeToolUseId ?? existingSubagent.runToolUseId),
            childThread: existingSubagent?.childThread ?? null,
            effort,
            nextChildItemOrdinal: existingSubagent?.nextChildItemOrdinal ?? 100,
            resultNativeItemId:
              existingSubagent === undefined
                ? `${nativeItemId}:result`
                : isReopen && input.nativeRunId !== undefined
                  ? `${nativeItemId}:result:${input.nativeRunId}`
                  : existingSubagent.resultNativeItemId,
            resultItemOrdinal: isReopen ? null : (existingSubagent?.resultItemOrdinal ?? null),
            lastAssistantText:
              input.reopen === true ? null : (existingSubagent?.lastAssistantText ?? null),
            lastAssistantMessageId:
              input.reopen === true ? null : (existingSubagent?.lastAssistantMessageId ?? null),
            receivedStreamedStep:
              input.reopen === true ? false : (existingSubagent?.receivedStreamedStep ?? false),
            progressStepCount: existingSubagent?.progressStepCount ?? 0,
          } satisfies ActiveClaudeSubagent;
          // Ingestion can terminalize after lookup; reopen only that generation to preserve newer results.
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const registered = current.get(input.taskId);
            if (
              (input.onlyIfRunningInRun !== undefined &&
                (registered?.task.status !== "running" ||
                  registered.task.runId !== input.onlyIfRunningInRun)) ||
              (registered !== undefined &&
                registered.task.status !== "running" &&
                input.status === "running" &&
                !(isReopen && registered === existingSubagent))
            ) {
              return [false, current] as const;
            }
            return [true, new Map(current).set(input.taskId, subagent)] as const;
          });
          if (!accepted) return;
          if (isReopen) workflowStops.delete(input.taskId);
          if (input.nativeOutcome !== undefined) appliedSubagentOutcomes.add(input.nativeOutcome);
          if (existingSubagent !== undefined && input.status !== "running") {
            if (input.status === "completed") yield* completeSubagentProgressStep(subagent, now);
            const openCalls = [...subagentToolCalls.values()].filter(
              (toolCall) => toolCall.threadId === existingSubagent.childThreadId,
            );
            yield* endToolCalls({
              context: input.context,
              toolCalls: openCalls,
              status: input.status === "cancelled" ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
            });
            for (const toolCall of openCalls) {
              subagentToolCalls.delete(toolCall.nativeItemId);
            }
          }
          input.context.subagentsByTaskId.set(input.taskId, subagent);
          if (input.toolUseId !== undefined) {
            input.context.subagentsByToolUseId.set(input.toolUseId, subagent);
            const toolUseId = input.toolUseId;
            yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
              current.get(toolUseId) === input.taskId
                ? current
                : new Map(current).set(toolUseId, input.taskId),
            );
          }

          if (subagent.childThread === null) {
            const childThread = makeSubagentChildThread({
              parentThread: input.context.input.appThread,
              childThreadId,
              parentNodeId: nodeId,
              activeProviderThreadId: null,
              providerInstanceId: input.context.input.modelSelection.instanceId,
              modelSelection: task.modelSelection ?? input.context.input.modelSelection,
              title: subagentThreadTitle({
                parentTitle: input.context.input.appThread.title,
                prompt: task.prompt,
                title:
                  workflowWithThreads === undefined
                    ? task.title
                    : `Workflow · ${workflowWithThreads.name ?? task.title ?? "Untitled"}`,
                ordinal: input.context.subagentsByTaskId.size,
              }),
              now,
              createdBy: "agent",
              creationSource: "provider",
            });
            // Recovery cannot tell whether the child thread was already persisted.
            yield* emitProviderEvent({
              type: "app_thread.created",
              driver: CLAUDE_PROVIDER,
              appThread: childThread,
              ...(task.runId === null ? {} : { runId: task.runId }),
              ...(existingSubagent === undefined ? {} : { createOnly: true }),
            });
            subagent.childThread = childThread;
          }

          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: nodeId,
                threadId: task.threadId,
                runId: task.runId,
                parentNodeId: task.parentNodeId,
                rootNodeId: subagent.rootNodeId,
                kind: "subagent",
                status: input.status,
                countsForRun: false,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: input.taskId,
                  strength: "strong",
                },
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          // Emit before child records so the resumed run can adopt the child thread.
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          if (lifecycleChanged) {
            yield* emitProviderEvent({
              type: "node.updated",
              driver: CLAUDE_PROVIDER,
              node: {
                id: childRootNodeId,
                threadId: childThreadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: childRootNodeId,
                kind: "root_turn",
                status: input.status,
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: task.nativeTaskRef,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: task.startedAt,
                completedAt: task.completedAt,
              },
            });
          }
          const promptNativeItemId =
            existingSubagent === undefined
              ? `${nativeItemId}:prompt`
              : resumeToolUseId === null
                ? null
                : `${nativeItemId}:prompt:${resumeToolUseId}`;
          if (promptNativeItemId !== null) {
            yield* emitSubagentConversationMessage({
              nativeItemId: promptNativeItemId,
              senderThreadId: input.context.input.threadId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "user",
              text: task.prompt,
              // Workflow prompts are collapsed scripts; clients open with the plan. A brief must not be mistaken for a script.
              ...(existingSubagent === undefined
                ? { workflowScript: task.workflow !== undefined }
                : {}),
              ordinal: existingSubagent === undefined ? 100 : ++subagent.nextChildItemOrdinal,
              now,
            });
          }
          // Claude streams no messages for a nested subagent, only these descriptions.
          if (
            input.progress !== undefined &&
            input.progress !== existingSubagent?.task.progress &&
            workflowWithThreads === undefined &&
            !subagent.receivedStreamedStep &&
            (yield* isNestedSubagentTask(input.taskId))
          ) {
            yield* completeSubagentProgressStep(subagent, now);
            subagent.progressStepCount += 1;
            yield* startSubagentToolCall(subagentProjectionTarget(subagent), {
              nativeItemId: progressStepItemId(subagent),
              // Clients replace the title of tools they know, such as Read, with one built from the input.
              toolName: "TaskProgress",
              toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
              presentation: { title: input.progress },
              startedAt: now,
            });
          }
          if (workflowWithThreads !== undefined) {
            yield* projectClaudeWorkflowMembers({
              coordinator: subagent,
              workflow: workflowWithThreads,
            });
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(input.taskId) !== subagent) return;
            if (task.status === "running") yield* followWorkflowMemberTranscripts(input.taskId);
          }
          yield* emitProviderEvent({
            type: "turn_item.updated",
            driver: CLAUDE_PROVIDER,
            turnItem: {
              id: subagent.turnItemId,
              threadId: task.threadId,
              runId: task.runId,
              nodeId: task.id,
              providerThreadId: input.context.input.providerThread.id,
              providerTurnId: subagent.providerTurnId,
              nativeItemRef: task.nativeTaskRef,
              parentItemId: null,
              ordinal: subagent.turnItemOrdinal,
              status: task.status,
              title: task.title,
              startedAt: task.startedAt,
              completedAt: task.completedAt,
              updatedAt: task.updatedAt,
              type: "subagent",
              subagentId: task.id,
              origin: task.origin,
              driver: task.driver,
              providerInstanceId: task.providerInstanceId,
              childThreadId: task.childThreadId,
              prompt: task.prompt,
              ...(task.progress === undefined ? {} : { progress: task.progress }),
              result: task.result,
            },
          });

          if (input.nativeOutcome !== undefined && subagent.confirmedOutcome !== undefined) {
            const outcome = subagentStopOutcomes.get(input.taskId);
            if (outcome !== undefined) yield* Deferred.succeed(outcome, subagent.confirmedOutcome);
          }

          const resultAlreadyShown =
            input.status === "completed" &&
            input.result !== undefined &&
            normalizeClaudeResultText(subagent.lastAssistantText ?? "") ===
              normalizeClaudeResultText(input.result);
          if (
            input.result !== undefined &&
            input.result.trim().length > 0 &&
            input.status !== "running" &&
            !resultAlreadyShown
          ) {
            const resultItemOrdinal = subagent.resultItemOrdinal ?? ++subagent.nextChildItemOrdinal;
            subagent.resultItemOrdinal = resultItemOrdinal;
            yield* emitSubagentConversationMessage({
              nativeItemId: subagent.resultNativeItemId,
              threadId: childThreadId,
              rootNodeId: childRootNodeId,
              role: "assistant",
              text: input.result,
              ordinal: resultItemOrdinal,
              now,
            });
          }
        });

        // Claude Code writes a subagent's effort with its first reply. When the launch named none,
        // follow the transcript to that reply so a running subagent shows its effort before it settles.
        const followingSubagentEfforts = new Set<string>();
        const followSubagentTranscriptEffort = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
        ) {
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            subagent === undefined ||
            subagent.task.status !== "running" ||
            subagent.effort !== undefined ||
            subagent.task.modelSelection === undefined ||
            subagent.nativeTaskType === CLAUDE_WORKFLOW_TASK_TYPE ||
            followingSubagentEfforts.has(taskId)
          ) {
            return;
          }
          followingSubagentEfforts.add(taskId);
          const follow = Effect.gen(function* () {
            let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
            let read: {
              readonly cursor: WorkflowAgentTranscriptCursor;
              readonly metadata: WorkflowAgentMetadata;
            } = { cursor: initialWorkflowAgentTranscriptCursor, metadata: {} };
            for (let attempt = 0; read.metadata.messageId === undefined; attempt++) {
              if (attempt > 0) yield* Effect.sleep(CLAUDE_SUBAGENT_TRANSCRIPT_POLL);
              // A settle reads the transcript itself.
              const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
              if (
                current?.task.status !== "running" ||
                current.task.runId !== subagent.task.runId
              ) {
                return;
              }
              located ??= yield* findSubagentTranscriptDir(context, taskId);
              if (located === undefined) {
                if (attempt + 1 >= CLAUDE_SUBAGENT_TRANSCRIPT_LOCATE_ATTEMPTS) return;
                continue;
              }
              const next = yield* readSubagentTranscriptMetadata(located, taskId, read);
              if (next === undefined) return;
              read = next;
            }
            const effort = read.metadata.effort;
            if (effort === undefined) return;
            yield* sdkMessageLock.withPermits(1)(
              updateClaudeSubagentNode({
                context,
                taskId,
                effort,
                status: "running",
                onlyIfRunningInRun: subagent.task.runId,
              }),
            );
          });
          yield* follow.pipe(
            Effect.ensuring(Effect.sync(() => followingSubagentEfforts.delete(taskId))),
            Effect.forkIn(sessionScope),
          );
        });

        const emitClaudePlanProjection = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly kind: "todo_list" | "proposed_plan";
          readonly steps?: ReadonlyArray<OrchestrationV2PlanStep>;
          readonly markdown?: string;
        }) {
          const updatedAt = yield* DateTime.now;
          const projectionNativeItemId = `${input.kind}:${input.nativeItemId}`;
          const existingPlanId = input.context.planIds.get(projectionNativeItemId);
          const planId =
            existingPlanId ??
            (yield* idAllocator.allocate.plan({
              threadId: input.context.input.threadId,
              runId: input.context.input.runId,
              driver: CLAUDE_PROVIDER,
            }));
          input.context.planIds.set(projectionNativeItemId, planId);
          const nodeId = idAllocator.derive.nodeFromProviderItem({
            driver: CLAUDE_PROVIDER,
            nativeItemId: projectionNativeItemId,
          });
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeItemId,
            strength: "strong" as const,
          };
          const ordinal = yield* resolveItemOrdinal(input.context, projectionNativeItemId);
          const steps = [...(input.steps ?? [])];
          const todoStatus = steps.every((step) => step.status === "completed")
            ? "completed"
            : "active";
          const plan: OrchestrationV2PlanArtifact =
            input.kind === "todo_list"
              ? {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "todo_list",
                  status: todoStatus,
                  steps,
                }
              : {
                  id: planId,
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId,
                  kind: "proposed_plan",
                  status: "active",
                  markdown: input.markdown ?? "",
                };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            parentNodeId: input.context.input.rootNodeId,
            rootNodeId: input.context.input.rootNodeId,
            kind: input.kind === "todo_list" ? "todo_list" : "plan",
            status: "completed",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
          };
          const common = {
            id: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: projectionNativeItemId,
            }),
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId: input.context.providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "completed" as const,
            title: null,
            startedAt: updatedAt,
            completedAt: updatedAt,
            updatedAt,
          };
          const turnItem: OrchestrationV2TurnItem =
            input.kind === "todo_list"
              ? { ...common, type: "todo_list", planId, steps }
              : {
                  ...common,
                  type: "proposed_plan",
                  planId,
                  markdown: input.markdown ?? "",
                  streaming: false,
                };
          const latestPlanKey = `${input.context.input.threadId}:${input.kind}`;
          const previousPlan = (yield* Ref.get(latestPlanByKind)).get(latestPlanKey);
          yield* Effect.all(
            [
              ...(previousPlan === undefined ||
              previousPlan.id === plan.id ||
              (previousPlan.kind !== "todo_list" && previousPlan.status === "completed")
                ? []
                : [
                    emitProviderEvent({
                      type: "plan.updated" as const,
                      driver: CLAUDE_PROVIDER,
                      plan: { ...previousPlan, status: "superseded" as const },
                    }),
                  ]),
              emitProviderEvent({ type: "node.updated", driver: CLAUDE_PROVIDER, node }),
              emitProviderEvent({ type: "plan.updated", driver: CLAUDE_PROVIDER, plan }),
              emitProviderEvent({ type: "turn_item.updated", driver: CLAUDE_PROVIDER, turnItem }),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(latestPlanByKind, (current) => {
            const updated = new Map(current);
            updated.set(latestPlanKey, plan);
            return updated;
          });
        });

        const resolveSubagentByToolUseId = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          toolUseId: string,
        ) {
          const taskId = (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(toolUseId);
          const registered =
            taskId === undefined
              ? undefined
              : (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          return registered ?? context.subagentsByToolUseId.get(toolUseId);
        });

        const findToolCall = (context: ActiveClaudeTurnContext, nativeItemId: string) =>
          context.toolCalls.get(nativeItemId) ?? subagentToolCalls.get(nativeItemId);
        const toolCallsFor = (context: ActiveClaudeTurnContext, toolCall: ActiveClaudeToolCall) =>
          toolCall.runId === null ? subagentToolCalls : context.toolCalls;

        const ensureToolCallStarted = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly parentToolUseId: string | null;
          readonly presentation?: ClaudeToolPresentation | undefined;
          readonly streamed?: boolean | undefined;
        }) {
          const existing = findToolCall(input.context, input.nativeItemId);
          if (existing !== undefined) {
            const incomingPresentation =
              input.presentation !== undefined && Object.keys(input.presentation).length > 0
                ? input.presentation
                : undefined;
            const nextPresentation = existing.presentation ?? incomingPresentation;
            const addsPresentation =
              incomingPresentation !== undefined && existing.presentation === undefined;
            if (!existing.streamed && !addsPresentation) {
              return existing;
            }
            const presented: ActiveClaudeToolCall = {
              ...existing,
              input: input.toolInput,
              ...(nextPresentation === undefined ? {} : { presentation: nextPresentation }),
              streamed: input.streamed === true && existing.streamed === true,
            };
            toolCallsFor(input.context, presented).set(input.nativeItemId, presented);
            if (
              !addsPresentation &&
              presented.classification.itemType === "file_change" &&
              fileNameFromClaudeTool(existing.toolName, existing.input, "running") ===
                fileNameFromClaudeTool(presented.toolName, presented.input, "running")
            ) {
              return presented;
            }
            const updatedAt = yield* DateTime.now;
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                nativeItemId: presented.nativeItemId,
                toolName: presented.toolName,
                classification: presented.classification,
                toolInput: presented.input,
                threadId: presented.threadId,
                runId: presented.runId,
                rootNodeId: presented.rootNodeId,
                parentNodeId: presented.parentNodeId,
                ordinal: presented.ordinal,
                output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
                status: "running",
                startedAt: presented.startedAt,
                updatedAt,
                presentation: presented.presentation,
              }),
            );
            return presented;
          }
          const subagent =
            input.parentToolUseId === null
              ? undefined
              : yield* resolveSubagentByToolUseId(input.context, input.parentToolUseId);
          const call = {
            nativeItemId: input.nativeItemId,
            toolName: input.toolName,
            toolInput: input.toolInput,
            presentation: input.presentation,
            ...(input.streamed === true ? { streamed: true } : {}),
            startedAt: yield* DateTime.now,
          };
          if (subagent !== undefined) {
            return yield* startSubagentToolCall(subagentProjectionTarget(subagent), call);
          }
          return yield* startToolCall({
            ...call,
            context: input.context,
            threadId: input.context.input.threadId,
            runId: input.context.input.runId,
            rootNodeId: input.context.input.rootNodeId,
            ordinal: yield* resolveItemOrdinal(input.context, input.nativeItemId),
            registry: input.context.toolCalls,
          });
        });

        const startToolCall = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly nativeItemId: string;
          readonly toolName: string;
          readonly toolInput: ClaudeNativeToolInput;
          readonly presentation: ClaudeToolPresentation | undefined;
          readonly streamed?: boolean | undefined;
          readonly threadId: ThreadId;
          readonly runId: ProviderAdapter.ProviderAdapterTurnInput["runId"] | null;
          readonly rootNodeId: OrchestrationV2ExecutionNode["id"];
          readonly ordinal: number;
          readonly startedAt: DateTime.Utc;
          readonly registry: Map<string, ActiveClaudeToolCall>;
        }) {
          const toolCall: ActiveClaudeToolCall = {
            nativeItemId: input.nativeItemId,
            toolName: input.toolName,
            classification: classifyClaudeNativeTool(input.toolName),
            input: input.toolInput,
            threadId: input.threadId,
            runId: input.runId,
            rootNodeId: input.rootNodeId,
            parentNodeId: input.rootNodeId,
            ordinal: input.ordinal,
            startedAt: input.startedAt,
            ...(input.presentation === undefined ? {} : { presentation: input.presentation }),
            ...(input.streamed === true ? { streamed: true } : {}),
          };
          input.registry.set(input.nativeItemId, toolCall);
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context: input.context,
              nativeItemId: toolCall.nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
              status: "running",
              startedAt: toolCall.startedAt,
              updatedAt: toolCall.startedAt,
              presentation: input.presentation,
            }),
          );
          return toolCall;
        });

        const subagentProjectionTarget = (
          subagent: ActiveClaudeSubagent,
        ): ClaudeSubagentProjectionTarget => ({
          childThreadId: subagent.childThreadId,
          childRootNodeId: subagent.childRootNodeId,
          nextOrdinal: () => ++subagent.nextChildItemOrdinal,
          toolCalls: subagentToolCalls,
        });

        /** Gives a running file change row the proposed patch; a row not there yet starts with it. */
        const showProposedDiff = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nativeItemId: string,
          diffStr: string,
        ) {
          proposedDiffsByToolUseId.set(nativeItemId, diffStr);
          const toolCall = findToolCall(context, nativeItemId);
          if (toolCall === undefined) return;
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context,
              nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
              status: "running",
              startedAt: toolCall.startedAt,
              updatedAt: yield* DateTime.now,
              presentation: toolCall.presentation,
            }),
          );
        });

        const startSubagentToolCall = (
          target: ClaudeSubagentProjectionTarget,
          call: {
            readonly nativeItemId: string;
            readonly toolName: string;
            readonly toolInput: ClaudeNativeToolInput;
            readonly presentation: ClaudeToolPresentation | undefined;
            readonly startedAt: DateTime.Utc;
          },
        ) =>
          startToolCall({
            ...call,
            context: null,
            threadId: target.childThreadId,
            runId: null,
            rootNodeId: target.childRootNodeId,
            ordinal: target.nextOrdinal(),
            registry: target.toolCalls,
          });

        const liveQueryForThread = Effect.fn("ClaudeAdapter.liveQueryForThread")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const liveQuery = yield* Ref.get(queryContext);
          const nativeId = providerThread.nativeThreadRef?.nativeId;
          if (
            liveQuery === null ||
            hasClaudeQueryEnded(liveQuery) ||
            nativeId == null ||
            liveQuery.nativeThreadId !== resolveAdoptedNativeThreadId(nativeId)
          ) {
            return yield* new ProviderAdapter.ProviderAdapterSessionStoppedError({
              driver: CLAUDE_PROVIDER,
            });
          }
          return liveQuery;
        });

        // `scope` says the same but is missing from init, so a failure read from it on a CLI
        // without `source` would never be cleared by the next healthy init.
        const isEveryProjectMcpSource = (source: string | undefined) =>
          source === "user" || source === "managed" || source === "enterprise";

        /** Claude reports a server that needs a sign-in only in its status, which settles after start. */
        const reportMcpStartupFailures = Effect.fn("ClaudeAdapter.reportMcpStartupFailures")(
          function* (liveQuery: ClaudeLiveQueryContext, context: ActiveClaudeTurnContext) {
            if (!liveQuery.checkMcpStartup && !liveQuery.query.failedStdio?.().length) return;
            const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
              Effect.timeoutOrElse({
                duration: "2 seconds",
                orElse: () => Effect.succeed<ReadonlyArray<ClaudeMcpServerStatus>>([]),
              }),
              Effect.orElseSucceed((): ReadonlyArray<ClaudeMcpServerStatus> => []),
            );
            liveQuery.checkMcpStartup = statuses.some((status) => status.status === "pending");
            for (const status of statuses) {
              if (status.scope === "claudeai" || status.name === CLAUDE_T3_MCP_SERVER) continue;
              if (liveQuery.options.mcpServers?.[status.name]) {
                const key = startupKey(liveQuery.options, liveQuery.program, status.name);
                const version = liveQuery.claudeCodeVersion;
                // Only Claude's connection timeout counts. Pending, sign-in and immediate
                // failures don't tell us a command stalled. Older CLIs reject stdin setup.
                if (status.status === "connected") stalledMcpServers.delete(key);
                else if (
                  liveQuery.canRetryMcp &&
                  status.status === "failed" &&
                  status.error?.includes("connection timed out") &&
                  version &&
                  parseSemver(version) &&
                  compareSemverVersions(version, "2.1.326") >= 0 &&
                  !liveQuery.query.retriedMcpServers?.includes(status.name) &&
                  !stalledMcpServers.has(key)
                )
                  stalledMcpServers.set(key, (yield* Clock.currentTimeMillis) + 15 * 60_000);
              }
              const everyProject = isEveryProjectMcpSource(status.source);
              if (status.status === "connected")
                yield* mcpSessions.reportStartup(
                  context.input.threadId,
                  adapterOptions.instanceId,
                  status.name,
                  null,
                  { everyProject },
                );
              if (status.status !== "needs-auth" && status.status !== "failed") continue;
              const threadId = context.input.threadId;
              const signIn =
                status.status === "needs-auth" ||
                (yield* gatewaySignInRequired(threadId, status.name));
              yield* mcpSessions.reportStartup(
                threadId,
                adapterOptions.instanceId,
                status.name,
                {
                  canDisable: true,
                  ...(signIn
                    ? { signIn: { threadId, providerThreadId: context.input.providerThread.id } }
                    : {}),
                },
                { settings: yield* currentSettings, everyProject },
              );
            }
          },
        );

        // App requests never start a CLI; they reuse the live process that ran the tool.
        const mcpAppQuery = Effect.fn("ClaudeAdapter.mcpAppQuery")(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const liveQuery = yield* liveQueryForThread(providerThread);
          if (!claudeSupportsMcpApps(liveQuery.capabilities)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "This Claude process does not support MCP Apps.",
            });
          }
          return liveQuery;
        });

        // Servers can connect after capture, and a forged app reference can name a colliding server.
        const mcpAppServerStatuses = Effect.fn("ClaudeAdapter.mcpAppServerStatuses")(function* (
          providerThread: OrchestrationV2ProviderThread,
          server: string,
        ) {
          const liveQuery = yield* mcpAppQuery(providerThread);
          const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Failed to list Claude MCP tools.",
                  cause,
                }),
            ),
          );
          if (claudeMcpServerPrefixOverlaps(statuses, server)) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: "Another MCP server's tool names overlap this app's server.",
            });
          }
          return { liveQuery, statuses };
        });

        /** Reads an app tool's `ui://` document into an attachment; a plain tool row is the fallback. */
        const captureClaudeMcpApp = Effect.fn("ClaudeAdapter.captureMcpApp")(
          function* (input: {
            readonly liveQuery: ClaudeLiveQueryContext;
            readonly toolCall: ActiveClaudeToolCall;
            readonly output: ClaudeNativeToolOutput;
          }) {
            const { liveQuery, toolCall } = input;
            if (
              !toolCall.toolName.startsWith("mcp__") ||
              toolCall.toolName.startsWith("mcp__t3-code__") ||
              !claudeSupportsMcpApps(liveQuery.capabilities)
            ) {
              return undefined;
            }
            const match = findClaudeMcpTool(
              yield* liveQuery.query.mcpServerStatus,
              toolCall.toolName,
            );
            const resourceUri = mcpAppToolResourceUri(match?.tool._meta);
            if (match === undefined || resourceUri === undefined) return undefined;
            const { contents } = yield* liveQuery.query.readMcpResource({
              server: match.server,
              uri: resourceUri,
            });
            const reference = yield* snapshotMcpApp({
              attachmentsDir,
              threadId: toolCall.threadId,
              server: match.server,
              tool: match.tool.name,
              resourceUri,
              contents,
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
            if (reference === undefined) return undefined;
            return {
              type: "structured_tool_use_result",
              value: {
                [MCP_APP_OUTPUT_KEY]: reference,
                result: claudeMcpCallToolResult(claudeNativeToolOutputValue(input.output)),
              },
            } satisfies ClaudeNativeToolOutput;
          },
          Effect.timeout(CLAUDE_MCP_APP_CAPTURE_TIMEOUT),
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to capture an MCP app; showing a plain tool row.", {
                cause,
              }).pipe(Effect.as(undefined)),
          ),
          Effect.orDie,
        );

        const settleToolCall = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly toolCall: ActiveClaudeToolCall;
          readonly registry: Map<string, ActiveClaudeToolCall>;
          readonly message: SDKMessage;
          readonly toolResult: ClaudeToolResultContentBlock;
          readonly output: ClaudeNativeToolOutput;
          readonly completedAt: DateTime.Utc;
          readonly stopped?: boolean;
        }) {
          const { toolCall } = input;
          const toolNonExecutionKind = claudeToolNonExecutionKind(
            input.message,
            input.toolResult.tool_use_id,
          );
          // Stop denial metadata distinguishes cancelled work from a real error
          // that happens to arrive after the turn was interrupted.
          const stopped =
            input.stopped === true ||
            (toolNonExecutionKind === "user-rejected" &&
              input.context !== null &&
              (yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId));
          yield* stopTaskOutputTail(toolCall.nativeItemId);
          yield* emitToolCallArtifacts(
            buildToolCallArtifacts({
              context: input.context,
              nativeItemId: toolCall.nativeItemId,
              toolName: toolCall.toolName,
              classification: toolCall.classification,
              toolInput: toolCall.input,
              threadId: toolCall.threadId,
              runId: toolCall.runId,
              rootNodeId: toolCall.rootNodeId,
              parentNodeId: toolCall.parentNodeId,
              ordinal: toolCall.ordinal,
              output: input.output,
              ...(toolCall.backgrounded && { backgrounded: true }),
              status:
                toolNonExecutionKind === "cancelled" || toolNonExecutionKind === "interrupted"
                  ? toolNonExecutionKind
                  : input.context?.skippedForSteer.has(toolCall.nativeItemId)
                    ? "cancelled"
                    : isClaudeToolResultError(input.toolResult)
                      ? stopped
                        ? "interrupted"
                        : "failed"
                      : "completed",
              ...(stopped && toolCall.stoppedAwaitingApproval === true
                ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                : toolNonExecutionKind === undefined
                  ? {}
                  : { toolNonExecutionKind }),
              startedAt: toolCall.startedAt,
              updatedAt: input.completedAt,
              presentation: toolCall.presentation,
            }),
          );
          input.registry.delete(toolCall.nativeItemId);
        });

        // Claude runs a subagent inside its parent's session, so this record has no session or native
        // ref to resume. It only carries the context size the subagent's thread shows. Snapshots of
        // the thread's latest items include it through its owner node.
        const emitSubagentContextUsage = Effect.fnUntraced(function* (
          { childThreadId, childRootNodeId }: ClaudeSubagentProjectionTarget,
          message: SDKAssistantMessage,
        ) {
          const reportedModel = message.message.model;
          const usage: ClaudeMessageUsage | null | undefined = message.message.usage;
          if (usage == null || !reportedModel || reportedModel === "<synthetic>") return;
          const instanceId = adapterOptions.instanceId;
          const model = canonicalClaudeSubagentModel(modelCatalog, reportedModel);
          // The reported id omits the window, and a subagent on its parent's model shares its window.
          const live = yield* Ref.get(queryContext);
          const parentTurn = live?.lastTurn;
          const parentSelection = parentTurn?.input.modelSelection;
          const sharesParentModel = parentSelection?.model === model;
          const selection = sharesParentModel ? parentSelection : { instanceId, model };
          // Settings can give each model its own window. Read them once per subagent, not per message.
          let autoCompactWindow = sharesParentModel
            ? parentTurn?.autoCompactWindow
            : subagentAutoCompactWindows.get(childThreadId);
          if (autoCompactWindow === undefined && live !== null) {
            autoCompactWindow = yield* resolveAutoCompactWindow(
              live.settingsCwd,
              selection,
              live.launchArgSettings,
            );
            subagentAutoCompactWindows.set(childThreadId, autoCompactWindow);
          }
          const now = yield* DateTime.now;
          const { usedTokens, maxTokens, inputTokens, cachedInputTokens, outputTokens } =
            claudeProviderTurnTokenUsage(
              usage,
              claudeContextWindow(selection),
              DateTime.formatIso(now),
              autoCompactWindow,
            );
          const previous = subagentProviderThreads.get(childThreadId);
          // Claude repeats a message's usage on each of its blocks.
          if (inputTokens <= 0 || previous?.contextUsage?.usedTokens === usedTokens) return;
          const providerThread: OrchestrationV2ProviderThread = {
            ...(previous ?? {
              ...makeProviderThread({
                idAllocator,
                providerInstanceId: instanceId,
                appThreadId: childThreadId,
                ownerNodeId: childRootNodeId,
                providerSessionId: null,
                nativeThreadId: childThreadId,
                now,
              }),
              nativeThreadRef: null,
            }),
            contextUsage: {
              usedTokens,
              ...(maxTokens === null ? {} : { maxTokens }),
              inputTokens,
              cachedInputTokens,
              outputTokens,
            },
            updatedAt: now,
          };
          subagentProviderThreads.set(childThreadId, providerThread);
          yield* emitProviderEvent({
            type: "provider_thread.updated",
            driver: CLAUDE_PROVIDER,
            providerThread,
          });
        });

        const emitSubagentThinking = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          message: SDKAssistantMessage,
          at: DateTime.Utc,
        ) {
          const thinking = message.message.content.flatMap((block) =>
            block.type === "thinking" && block.thinking.trim().length > 0 ? [block.thinking] : [],
          );
          for (const [index, text] of thinking.entries()) {
            const nativeItemId = `${message.uuid}:thinking:${index}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: target.childThreadId,
                runId: null,
                nodeId: target.childRootNodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: target.nextOrdinal(),
                type: "reasoning",
                title: "Thinking",
                text,
                streaming: false,
                status: "completed",
                startedAt: at,
                completedAt: at,
                updatedAt: at,
              },
            });
          }
        });

        const projectSubagentTranscriptLine = Effect.fnUntraced(function* (
          target: ClaudeSubagentProjectionTarget,
          line: unknown,
        ) {
          if (!isClaudeTranscriptConversationLine(line)) return false;
          const at =
            Option.getOrUndefined(DateTime.make(text(field(line, "timestamp")) ?? "")) ??
            (yield* DateTime.now);
          const presentations = claudeToolPresentationsFromAssistantMessage(line);
          for (const toolUse of claudeToolUseBlocksFromAssistantMessage(line)) {
            if (target.toolCalls.has(toolUse.id)) continue;
            yield* startSubagentToolCall(target, {
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: claudeNativeToolInputFromUnknown(toolUse.input),
              presentation: presentations.get(toolUse.id),
              startedAt: at,
            });
          }
          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(line)) {
            const toolCall =
              target.toolCalls.get(toolResult.tool_use_id) ??
              (yield* startSubagentToolCall(target, {
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                presentation: undefined,
                startedAt: at,
              }));
            yield* settleToolCall({
              context: null,
              toolCall,
              registry: target.toolCalls,
              message: line,
              toolResult,
              output,
              completedAt: at,
              // A denial written before Stop (a declined approval) is not the Stop's.
              stopped:
                target.stopRequestedAt !== undefined &&
                field(line, "toolDenialKind") !== undefined &&
                DateTime.toEpochMillis(at) >= target.stopRequestedAt,
            });
          }
          if (line.type !== "assistant") return false;
          yield* emitSubagentContextUsage(target, line);
          yield* emitSubagentThinking(target, line, at);
          const assistantText = textFromClaudeContent(line.message.content);
          if (assistantText.length === 0) return false;
          yield* emitSubagentConversationMessage({
            nativeItemId: line.uuid,
            threadId: target.childThreadId,
            rootNodeId: target.childRootNodeId,
            role: "assistant",
            text: assistantText,
            ordinal: target.nextOrdinal(),
            now: at,
          });
          return true;
        });

        const followForkedSkillTranscript = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          taskId: string,
          shownUuids: Set<string>,
          finish: Deferred.Deferred<void>,
        ) {
          let located: Effect.Success<ReturnType<typeof findSubagentTranscriptDir>>;
          let cursor = initialWorkflowAgentTranscriptCursor;
          let turnEnded = false;
          const drain = Effect.fnUntraced(function* () {
            if (located === undefined) return;
            const { transcriptDir, configDir } = located;
            for (let drained = false; !drained;) {
              const read = yield* readWorkflowAgentTranscript({
                transcriptDir,
                agentId: taskId,
                cursor,
                ...(configDir === undefined ? {} : { configDir }),
              }).pipe(Effect.option);
              if (Option.isNone(read)) break;
              const advanced = read.value.cursor.offset !== cursor.offset;
              cursor = read.value.cursor;
              // Stopping mid-line would leave a shown line unmarked and repeat it from the stream.
              yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  for (const line of read.value.lines) {
                    const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
                    const uuid = text(field(line, "uuid"));
                    if (subagent === undefined || uuid === undefined || shownUuids.has(uuid)) {
                      continue;
                    }
                    if (
                      (yield* projectSubagentTranscriptLine(
                        subagentProjectionTarget(subagent),
                        line,
                      )) &&
                      isClaudeTranscriptConversationLine(line) &&
                      line.type === "assistant"
                    ) {
                      const messageId =
                        typeof line.message.id === "string" ? line.message.id : null;
                      const reply = textFromClaudeContent(line.message.content);
                      subagent.lastAssistantText =
                        messageId !== null && messageId === subagent.lastAssistantMessageId
                          ? `${subagent.lastAssistantText ?? ""}\n${reply}`
                          : reply;
                      subagent.lastAssistantMessageId = messageId;
                    }
                    shownUuids.add(uuid);
                    turnEnded = isClaudeTranscriptTurnEnd(line);
                  }
                }),
              );
              drained = !read.value.truncated || !advanced;
            }
          });
          while (true) {
            const finishing = yield* Deferred.await(finish).pipe(
              Effect.as(true),
              Effect.timeoutOrElse({
                duration: CLAUDE_FORKED_SKILL_TRANSCRIPT_POLL,
                orElse: () => Effect.succeed(false),
              }),
            );
            if ((yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status !== "running") {
              return;
            }
            located ??= yield* findSubagentTranscriptDir(context, taskId);
            yield* drain();
            if (!finishing) continue;
            // The fork's report is only in its transcript (the stream never sends it) and can land
            // just after the task_notification.
            if (located !== undefined && !turnEnded) {
              yield* Effect.sleep(WORKFLOW_MEMBER_TRANSCRIPT_FLUSH_MS);
              yield* drain();
            }
            return;
          }
        });

        const buildApprovalRequestArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          // The background subagent that asks. Its request belongs to the session, not to a turn.
          readonly subagent?: ActiveClaudeSubagent | undefined;
          // Set for an MCP App's tool call, whose request also belongs to the session.
          readonly sessionOwned?: boolean;
          readonly nativeItemId: string;
          readonly nativeRequestId: string;
          readonly parentNodeId?: OrchestrationV2ExecutionNode["id"];
          readonly requestKind: OrchestrationV2RuntimeRequest["kind"];
          readonly prompt?: string;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks | undefined;
          readonly options?: ReadonlyArray<ProviderApprovalOption>;
          readonly presentation?: ReturnType<typeof claudeApprovalPresentation>;

          readonly questions?: ReadonlyArray<OrchestrationV2UserInputQuestion>;
        }) {
          const createdAt = yield* DateTime.now;
          const requestId = yield* idAllocator.allocate.runtimeRequest({
            driver: CLAUDE_PROVIDER,
            providerTurnId: input.context.providerTurnId,
            nativeRequestId: input.nativeRequestId,
          });
          const nodeId = idAllocator.derive.approvalNode({ requestId });
          const { runId, providerTurnId } =
            input.subagent === undefined && input.sessionOwned !== true
              ? { runId: input.context.input.runId, providerTurnId: input.context.providerTurnId }
              : { runId: null, providerTurnId: null };
          const providerSessionId = input.context.input.providerThread.providerSessionId;
          if (providerSessionId === null) {
            return yield* new ProviderAdapter.ProviderAdapterProtocolError({
              driver: CLAUDE_PROVIDER,
              detail: `Provider thread ${input.context.input.providerThread.id} is missing a provider session id.`,
            });
          }
          const ordinal = yield* resolveItemOrdinal(
            input.context,
            `${input.nativeItemId}:approval:${input.nativeRequestId}`,
          );
          const nativeItemRef = {
            driver: CLAUDE_PROVIDER,
            nativeId: input.nativeRequestId,
            strength: "strong" as const,
          };
          const node: OrchestrationV2ExecutionNode = {
            id: nodeId,
            threadId: input.context.input.threadId,
            runId,
            parentNodeId:
              input.parentNodeId ??
              input.subagent?.task.id ??
              idAllocator.derive.nodeFromProviderItem({
                driver: CLAUDE_PROVIDER,
                nativeItemId: input.nativeItemId,
              }),
            rootNodeId: input.subagent?.rootNodeId ?? input.context.input.rootNodeId,
            kind: input.questions === undefined ? "approval_request" : "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId,
            nativeItemRef,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: createdAt,
            completedAt: null,
          };
          const request: OrchestrationV2RuntimeRequest = {
            id: requestId,
            nodeId,
            providerTurnId,
            nativeRequestRef: {
              driver: CLAUDE_PROVIDER,
              nativeId: input.nativeRequestId,
              strength: "strong",
            },
            kind: input.requestKind,
            status: "pending",
            responseCapability: {
              type: "live",
              providerSessionId,
              ...(input.questions === undefined && input.requestKind !== "mcp-elicitation"
                ? { supportsFeedback: true }
                : {}),
            },
            createdAt,
            resolvedAt: null,
          };
          const turnItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.approvalTurnItem({ requestId }),
            threadId: input.context.input.threadId,
            runId,
            nodeId,
            providerThreadId: input.context.input.providerThread.id,
            providerTurnId,
            nativeItemRef,
            parentItemId: null,
            ordinal,
            status: "waiting",
            title: null,
            startedAt: createdAt,
            completedAt: null,
            updatedAt: createdAt,
            ...(input.questions === undefined
              ? {
                  type: "approval_request" as const,
                  requestId,
                  requestKind: input.requestKind as ProviderRequestKind,
                  ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
                  ...(input.appName === undefined ? {} : { appName: input.appName }),
                  ...(input.pushHooks === undefined ? {} : { pushHooks: input.pushHooks }),
                  ...(input.options === undefined ? {} : { options: input.options }),
                  ...input.presentation,
                }
              : {
                  type: "user_input_request" as const,
                  requestId,
                  questions: [...input.questions],
                }),
          };
          return { node, request, turnItem };
        });

        const emitRuntimeRequest = (
          { node }: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>,
          runtimeRequest: OrchestrationV2RuntimeRequest,
        ) =>
          emitProviderEvent({
            type: "runtime_request.updated",
            driver: CLAUDE_PROVIDER,
            // With no provider turn, only this names the thread that stores the request.
            ...(runtimeRequest.providerTurnId === null ? { threadId: node.threadId } : {}),
            runtimeRequest,
          });

        // Claude withdraws a permission request it no longer needs, for example
        // when a PermissionRequest hook answered it. Close the request and its
        // card, which would otherwise wait for an answer nothing reads.
        const cancelWithdrawnRequest = Effect.fnUntraced(function* (
          artifacts: Effect.Success<ReturnType<typeof buildApprovalRequestArtifacts>>,
        ) {
          const now = yield* DateTime.now;
          yield* Effect.all(
            [
              emitRuntimeRequest(artifacts, {
                ...artifacts.request,
                status: "cancelled",
                resolvedAt: now,
              }),
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: { ...artifacts.node, status: "cancelled", completedAt: now },
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  ...artifacts.turnItem,
                  status: "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              }),
            ],
            { concurrency: 1 },
          );
        });

        const ensureReasoningBlock = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          itemId: string,
        ) {
          if (!context.reasoning.blocks.has(itemId)) {
            context.reasoning.blocks.set(itemId, {
              startedAt: yield* DateTime.now,
              ordinal: yield* resolveItemOrdinal(context, itemId),
              text: "",
            });
          }
        });
        const reasoningDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const block = context.reasoning.blocks.get(update.itemId);
              if (block === undefined || update.text.length === 0) return;
              block.text = update.text;
              const now = yield* DateTime.now;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId: update.itemId,
                  }),
                  threadId: context.input.threadId,
                  runId: context.input.runId,
                  nodeId: context.input.rootNodeId,
                  providerThreadId: context.input.providerThread.id,
                  providerTurnId: context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: update.itemId,
                    strength: "strong",
                  },
                  parentItemId: null,
                  ordinal: block.ordinal,
                  type: "reasoning",
                  title: "Thinking",
                  text: update.text,
                  streaming: !update.completed,
                  status: !update.completed
                    ? "running"
                    : context.reasoning.cutOff === true
                      ? "interrupted"
                      : "completed",
                  startedAt: block.startedAt,
                  completedAt: update.completed ? now : null,
                  updatedAt: now,
                },
              });
            }),
        });

        const publishAssistantArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
          readonly status: "running" | "completed" | "interrupted" | "cancelled";
          readonly startedAt: DateTime.Utc;
          readonly completedAt: DateTime.Utc;
          readonly createdAt?: DateTime.Utc;
          readonly finalAnswer?: boolean;
        }) {
          const ordinal = yield* resolveItemOrdinal(input.context, input.nativeItemId);
          const artifacts = buildAssistantArtifacts({
            idAllocator,
            turnInput: input.context.input,
            providerTurnId: input.context.providerTurnId,
            nativeItemId: input.nativeItemId,
            text: input.text,
            ordinal,
            status: input.status,
            startedAt: input.startedAt,
            completedAt: input.completedAt,
            ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
            ...(input.finalAnswer === undefined ? {} : { finalAnswer: input.finalAnswer }),
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitProviderEvent({
                type: "message.updated",
                driver: CLAUDE_PROVIDER,
                message: artifacts.message,
              }),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );
        });

        const assistantDeltas = yield* makeProviderTextDeltaCoalescer({
          flushIntervalMs: 50,
          emit:
            /* Provider events include streaming deltas; avoid a span for each update. */
            Effect.fnUntraced(function* (update) {
              const context = yield* Ref.get(activeTurn);
              if (context === null || context.nativeTurnId !== update.turnId) return;
              const item = context.assistant.streamItems.get(update.itemId);
              if (item === undefined || update.text.length === 0) return;
              context.assistant.emittedNativeItemIds.add(update.itemId);
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: update.itemId,
                text: update.text,
                status: update.completed ? item.status : "running",
                startedAt: item.startedAt,
                createdAt: item.startedAt,
                completedAt: yield* DateTime.now,
              });
            }),
        });

        // Text blocks of an abandoned attempt never get a snapshot; clients hide an empty cancelled reply.
        const withdrawAbandonedText = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          nextMessageId: string,
        ) {
          const assistant = context.assistant;
          const abandoned = [...assistant.abandonedMessageIds].filter((id) => id !== nextMessageId);
          if (abandoned.length === 0) return;
          assistant.abandonedMessageIds.clear();
          for (const messageId of abandoned) {
            const prefix = `${messageId}:text:`;
            const snapshotted = assistant.snapshotBlockIndex.get(messageId) ?? 0;
            for (const [itemId, item] of assistant.streamItems) {
              if (!itemId.startsWith(prefix) || Number(itemId.slice(prefix.length)) < snapshotted) {
                continue;
              }
              assistant.streamItems.delete(itemId);
              // Waits out an in-flight flush and drops the buffer; the deleted item emits nothing.
              yield* assistantDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                emitEmpty: false,
              });
              if (!assistant.emittedNativeItemIds.delete(itemId)) continue;
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: itemId,
                text: "",
                status: "cancelled",
                startedAt: item.startedAt,
                createdAt: item.startedAt,
                completedAt: yield* DateTime.now,
              });
            }
          }
        });

        // Streamed text no snapshot will complete ends where the stream stopped.
        const cutOffStreamedText = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          context.reasoning.cutOff = true;
          yield* reasoningDeltas.flushTurn(context.nativeTurnId);
          context.reasoning.cutOff = false;
          for (const item of context.assistant.streamItems.values()) item.status = "interrupted";
          yield* assistantDeltas.flushTurn(context.nativeTurnId);
        });

        const endToolCalls = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext | null;
          readonly toolCalls: ReadonlyArray<ActiveClaudeToolCall>;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
        }) {
          for (const toolCall of input.toolCalls) {
            yield* stopTaskOutputTail(toolCall.nativeItemId);
            yield* emitToolCallArtifacts(
              buildToolCallArtifacts({
                context: input.context,
                nativeItemId: toolCall.nativeItemId,
                toolName: toolCall.toolName,
                classification: toolCall.classification,
                toolInput: toolCall.input,
                threadId: toolCall.threadId,
                runId: toolCall.runId,
                rootNodeId: toolCall.rootNodeId,
                parentNodeId: toolCall.parentNodeId,
                ordinal: toolCall.ordinal,
                output: NO_CLAUDE_NATIVE_TOOL_OUTPUT,
                status: input.status,
                ...(toolCall.stoppedAwaitingApproval === true && input.status !== "failed"
                  ? { toolNonExecutionKind: TOOL_STOPPED_AWAITING_APPROVAL }
                  : {}),
                startedAt: toolCall.startedAt,
                updatedAt: input.completedAt,
                presentation: toolCall.presentation,
              }),
            );
          }
        });
        const endSubagentCallsOfClosedQuery = Effect.fnUntraced(function* (
          nativeThreadId: string,
          status: "interrupted" | "failed",
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined || subagentToolCalls.size === 0) {
            return;
          }
          yield* endToolCalls({
            context: settled,
            toolCalls: [...subagentToolCalls.values()],
            status,
            completedAt: yield* DateTime.now,
          });
          subagentToolCalls.clear();
        });

        const emitSteerStatus = (
          context: ActiveClaudeTurnContext,
          messageId: MessageId,
          status: "pending" | "completed" | "cancelled",
          atPromptStart = false,
        ) =>
          emitProviderEvent({
            type: "steer.updated",
            driver: CLAUDE_PROVIDER,
            threadId: context.input.threadId,
            runId: context.input.runId,
            messageId,
            status,
            ...(atPromptStart ? { atPromptStart: true } : {}),
          });

        // A held result's usage joins the steered segments once another result settles the turn.
        const absorbHeldResult = (context: ActiveClaudeTurnContext) => {
          if (context.heldResult === undefined) return;
          const { assistant } = context;
          if (assistant.fallbackText.length > 0) {
            assistant.earlierFallbackText = joinFallbackText(
              assistant.earlierFallbackText,
              assistant.fallbackText,
            );
            assistant.fallbackText = "";
          }
          context.steeredSegmentUsage.push(context.heldResult.usage);
          context.steeredLedgerUsage = addClaudeLedgerUsage(
            context.steeredLedgerUsage,
            resultLedgerUsage.get(context.heldResult),
          );
          context.heldResult = undefined;
        };

        // While Claude still writes the reply, turning a call away only makes it write the call again.
        const stopBatchForSteers = Effect.fnUntraced(function* (context: ActiveClaudeTurnContext) {
          const batch = [...context.unresolvedToolUseBatches.values()].at(-1);
          if (context.reasoning.messageId !== null || batch === undefined) return;
          const at = (yield* Clock.currentTimeMillis) + STEER_QUEUED_CALL_GRACE_MS;
          for (const steer of context.pendingSteers.values()) {
            if (steer.direct) steer.stop ??= { batch, at };
          }
        });

        const isCallStopped = (
          context: ActiveClaudeTurnContext,
          toolUseId: string,
          now: number,
        ) => {
          const batch = context.unresolvedToolUseBatches.get(toolUseId);
          if (batch === undefined) return false;
          const waiting = [...context.unresolvedToolUseBatches.keys()];
          for (const [moved, movedBatch] of context.movedForSteer) {
            // A moved call leaves `waiting` once its placeholder result arrives.
            if (movedBatch === batch && waiting.indexOf(moved) < waiting.indexOf(toolUseId)) {
              return true;
            }
          }
          return [...context.pendingSteers.values()].some(
            ({ stop }) => stop?.batch === batch && now >= stop.at,
          );
        };

        // Claude Code starts the next call of a batch as soon as one moves to the background, so a
        // call that later calls in its batch wait on has to finish in the foreground, unless a
        // direct steer stops those later calls.
        const hasLaterCallInBatch = (context: ActiveClaudeTurnContext, toolUseId: string) => {
          const batch = context.unresolvedToolUseBatches.get(toolUseId);
          if (batch === undefined) return false;
          let after = false;
          for (const [id, other] of context.unresolvedToolUseBatches) {
            if (after && other === batch) return true;
            if (id === toolUseId) after = true;
          }
          return false;
        };

        // Share each delayed move across unread steers. A false reply can mean the CLI
        // has shown the tool call but has not registered its background task yet.
        const scheduleSteerBackgroundMoves = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          live: ClaudeLiveQueryContext,
        ) {
          if (context.pendingSteers.size === 0) return;
          const direct = Array.from(context.pendingSteers.values()).some((steer) => steer.direct);
          const schedule = Effect.fnUntraced(function* (
            toolUseId: string,
            startedAt: DateTime.Utc,
            isForeground: () => boolean,
            onMoved: Effect.Effect<void>,
          ) {
            if (!isForeground()) return;
            // A later tool in the same message can still be streaming. Recheck at message_stop.
            const batch = context.unresolvedToolUseBatches.get(toolUseId);
            const streaming = context.reasoning.messageId;
            if (streaming !== null && (batch === undefined || batch === streaming)) return;
            const scheduled = context.steerBackgroundMoves.get(toolUseId);
            if (scheduled) {
              if (direct) yield* scheduled.open;
              return;
            }
            const wake = yield* Latch.make();
            context.steerBackgroundMoves.set(toolUseId, wake);
            const delay =
              DateTime.toEpochMillis(startedAt) +
              STEER_TOOL_GRACE_MS -
              (yield* Clock.currentTimeMillis);
            const move = Effect.gen(function* () {
              if (
                context.pendingSteers.size === 0 ||
                context.steersClosed ||
                live.stopping ||
                (yield* Ref.get(activeTurn)) !== context ||
                (yield* Ref.get(queryContext)) !== live ||
                (yield* Ref.get(interruptedTurns)).has(context.providerTurnId) ||
                !isForeground()
              ) {
                return;
              }
              const batch = context.unresolvedToolUseBatches.get(toolUseId);
              if (
                hasLaterCallInBatch(context, toolUseId) &&
                ![...context.pendingSteers.values()].some(({ stop }) => stop?.batch === batch)
              ) {
                return;
              }
              // Claude can list the moved command or start the next call before it answers this
              // request.
              context.movedForSteer.set(toolUseId, batch);
              const notMoved = Effect.sync(() => context.movedForSteer.delete(toolUseId));
              const moved = yield* live.query
                .backgroundTasks(toolUseId)
                .pipe(Effect.tapError(() => notMoved));
              if (!moved) yield* notMoved;
              if (moved && isForeground()) yield* onMoved;
              return moved;
            });
            const wait =
              direct || delay <= 0 ? Effect.void : wake.await.pipe(Effect.timeoutOption(delay));
            const retryMove = wake.close.pipe(
              Effect.andThen(move),
              // A refusal lasts until Claude lists the task, which wakes this.
              Effect.tap((moved) =>
                moved === false ? wake.await.pipe(Effect.timeoutOption("1 second")) : Effect.void,
              ),
              Effect.repeat({ while: (moved) => moved === false }),
              Effect.timeoutOption(STEER_MOVE_RETRY_WINDOW),
            );
            yield* wait.pipe(
              Effect.andThen(retryMove),
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-steer-background-task-failed", {
                  toolUseId,
                  cause,
                }),
              ),
              Effect.ensuring(Effect.sync(() => context.steerBackgroundMoves.delete(toolUseId))),
              Effect.forkIn(sessionScope),
            );
          });

          for (const [toolUseId, call] of context.toolCalls) {
            if (
              (call.toolName !== "Bash" &&
                call.toolName !== "PowerShell" &&
                call.toolName !== "Task") ||
              inputRecordValue(call.input, "run_in_background") === true
            ) {
              continue;
            }
            yield* schedule(
              toolUseId,
              call.startedAt,
              () => {
                const current = context.toolCalls.get(toolUseId);
                return current !== undefined && !current.backgrounded;
              },
              Effect.sync(() => {
                const current = context.toolCalls.get(toolUseId);
                if (current) current.backgrounded = true;
              }),
            );
          }
          for (const [taskId, subagent] of context.subagentsByTaskId) {
            const toolUseId = subagent.runToolUseId;
            if (
              toolUseId === null ||
              subagent.task.status !== "running" ||
              subagent.task.startedAt === null ||
              subagent.task.parentNodeId !== subagent.rootNodeId ||
              live.subagentsFromEarlierProcesses.has(subagent) ||
              (yield* isNestedSubagentTask(taskId))
            ) {
              continue;
            }
            yield* schedule(
              toolUseId,
              subagent.task.startedAt,
              () => {
                const current = Ref.getUnsafe(sessionSubagentsByTaskId).get(taskId);
                return (
                  current?.task.status === "running" &&
                  current.runToolUseId === toolUseId &&
                  !Ref.getUnsafe(backgroundedSubagentTaskIds).has(taskId)
                );
              },
              Ref.update(backgroundedSubagentTaskIds, (current) => new Set(current).add(taskId)),
            );
          }
        });

        // The steer's item stays pending, so the orchestrator sends it as the next turn once this
        // run ends.
        const dropUnreadSteer = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          uuid: string,
        ) {
          const dropped = context.pendingSteers.get(uuid);
          if (dropped === undefined) return;
          context.pendingSteers.delete(uuid);
          // The follow-up turn sends the same files and notes again.
          if (dropped.appContextCarried !== undefined && context.appContextOffered !== undefined) {
            const carried = dropped.appContextCarried;
            context.appContextOffered = new Map(
              [...context.appContextOffered].filter(([key, digest]) => carried.get(key) !== digest),
            );
          }
          if (dropped.pdfReservation.delivered && !dropped.pdfReservation.refunded) {
            dropped.pdfReservation.refund();
            yield* persistAttachmentBudget(context.nativeThreadId);
          }
        });

        const markSteersAccepted = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
          message: SDKMessage,
        ) {
          // Completed alone is not proof of acceptance: Claude also completes
          // prompts it never started.
          const lifecycle = claudePromptLifecycle(message);
          const accepted =
            lifecycle === null
              ? claudeEchoedPromptUuids(message)
              : lifecycle.state === "started"
                ? [lifecycle.uuid]
                : [];
          for (const uuid of accepted) {
            const steer = context.pendingSteers.get(uuid);
            if (steer === undefined) continue;
            context.pendingSteers.delete(uuid);
            // Claude now answers this steer, and that answer's result ends the turn.
            absorbHeldResult(context);
            // A result echo arrives after the reply, too late to use as its start position.
            yield* emitSteerStatus(
              context,
              steer.messageId,
              "completed",
              message.type !== "result",
            );
          }
          if (
            lifecycle === null ||
            !context.pendingSteers.has(lifecycle.uuid) ||
            (lifecycle.state !== "cancelled" &&
              lifecycle.state !== "discarded" &&
              lifecycle.state !== "refused") ||
            // Stop ends this run and cancels the steer.
            (context.heldResult !== undefined &&
              (yield* Ref.get(interruptedTurns)).has(context.providerTurnId))
          )
            return;
          yield* dropUnreadSteer(context, lifecycle.uuid);
          if (context.pendingSteers.size === 0 && context.heldResult !== undefined) {
            yield* finalizeActiveTurn({
              context,
              status: "completed",
              completedAt: yield* DateTime.now,
              result: context.heldResult,
            });
          }
        });

        const finalizeActiveTurn = Effect.fnUntraced(function* (requested: {
          readonly context: ActiveClaudeTurnContext;
          readonly status: Extract<
            OrchestrationV2ProviderTurn["status"],
            "completed" | "interrupted" | "failed" | "cancelled"
          >;
          readonly completedAt: DateTime.Utc;
          readonly failure?: OrchestrationV2ProviderFailure;
          readonly threadDisposition?: "reusable" | "broken";
          readonly result?: SDKResultMessage;
          readonly resultQuery?: ClaudeAgentSdkQuerySession;
          readonly modelCooldown?: {
            readonly resetAt: string | null;
            readonly windowId?: string | undefined;
            readonly accountResetAt?: string | null | undefined;
          };
          readonly promptDropped?: boolean;
        }) {
          // A turn stopped by the retry budget settles as failed with the retry's error.
          const retryBudgetFailure = requested.context.retryBudgetFailure;
          const input =
            requested.status === "interrupted" && retryBudgetFailure !== undefined
              ? { ...requested, status: "failed" as const, failure: retryBudgetFailure }
              : requested;
          input.context.steersClosed = true;
          // A turn stopped while it waits for a steer still used what its held result reports.
          if (input.result === undefined) absorbHeldResult(input.context);
          if ((yield* Ref.get(activeTurn))?.providerTurnId === input.context.providerTurnId) {
            yield* reportStartupPhase(undefined);
          }
          if (input.status === "completed") {
            yield* reasoningDeltas.flushTurn(input.context.nativeTurnId);
            yield* assistantDeltas.flushTurn(input.context.nativeTurnId);
          } else {
            yield* cutOffStreamedText(input.context);
          }
          if (input.status === "completed" && input.context.appContextOffered !== undefined) {
            deliveredAppContext.set(input.context.nativeThreadId, input.context.appContextOffered);
          }
          // Stop can close the SDK stream after Claude absorbed the steer into the
          // conversation but before its result echoes the uuid. Resume keeps that input.
          if (requested.status === "interrupted" && input.context.pendingSteers.size > 0) {
            const recorded = yield* recordedSteers(session.cwd, input.context.nativeThreadId);
            for (const uuid of recorded) {
              const steer = input.context.pendingSteers.get(uuid);
              if (steer === undefined) continue;
              input.context.pendingSteers.delete(uuid);
              yield* emitSteerStatus(input.context, steer.messageId, "completed");
            }
          }
          // A live Claude still runs a steer queued at a completed result, and Stop drops them unread
          // with a notice below. A steer whose process exited stays pending: nothing can read it now,
          // so the orchestrator sends it as the next turn.
          const droppedSteers = [...input.context.pendingSteers];
          input.context.pendingSteers.clear();
          const currentQuery = yield* Ref.get(queryContext);
          for (const [, { messageId, liveQuery }] of droppedSteers) {
            const exited = liveQuery !== currentQuery || liveQuery.streamEnded;
            if (input.status !== "interrupted" && exited) continue;
            yield* emitSteerStatus(
              input.context,
              messageId,
              input.status === "completed" ? "completed" : "cancelled",
            );
          }
          if (input.context.compaction?.status === "running") {
            const reason = input.result?.subtype === "success" ? input.result.result.trim() : "";
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...input.context.compaction,
                status: input.status === "completed" ? "failed" : input.status,
                title:
                  input.status === "completed" || input.status === "failed"
                    ? "Context compaction failed"
                    : "Context compaction stopped",
                ...(reason === "" ? {} : { summary: reason }),
                completedAt: input.completedAt,
                updatedAt: input.completedAt,
              },
            });
          }
          input.context.compaction = null;
          if (input.status !== "completed") {
            const liveQuery = yield* Ref.get(queryContext);
            for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
              if (
                subagent.task.workflow === undefined ||
                subagent.task.status !== "running" ||
                subagent.task.runId !== input.context.input.runId
              )
                continue;
              if (liveQuery !== null && !liveQuery.stopping) {
                // An unanswered stop must not delay turn settlement.
                yield* liveQuery.query
                  .stopTask(taskId)
                  .pipe(Effect.timeout("15 seconds"), Effect.ignore, Effect.forkIn(sessionScope));
              }
              yield* updateClaudeSubagentNode({
                context: input.context,
                taskId,
                status: input.status === "failed" ? "failed" : "cancelled",
                onlyIfRunningInRun: input.context.input.runId,
              });
            }
          }
          const liveQuery = yield* Ref.get(queryContext);
          // Agents and background tasks outlive a failed turn while the process that ran it stays open.
          const processKeepsTasks =
            input.status === "failed" &&
            liveQuery !== null &&
            !liveQuery.stopping &&
            liveQuery.lastTurn === input.context;
          // Agents do not outlive a stalled turn, whose process T3 is closing, or a replayed failure
          // from a process that has since exited.
          const resultSource = input.result && bufferedWakeSources.get(input.result);
          const agentsContinue =
            processKeepsTasks &&
            requested.status === "failed" &&
            (resultSource === undefined || resultSource === liveQuery.query);
          const runningChildThreadIds = new Set(
            [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].flatMap((subagent) =>
              subagent.task.status === "running" &&
              (input.status === "completed" ||
                agentsContinue ||
                (liveQuery !== null && subagent.task.runId !== input.context.input.runId)) &&
              liveQuery?.subagentsFromEarlierProcesses.has(subagent) !== true
                ? [subagent.childThreadId]
                : [],
            ),
          );
          const endingSubagentCalls = [...subagentToolCalls.values()].filter(
            (toolCall) => !runningChildThreadIds.has(toolCall.threadId),
          );
          yield* endToolCalls({
            context: input.context,
            toolCalls: [...input.context.toolCalls.values(), ...endingSubagentCalls],
            status: input.status === "completed" ? "failed" : input.status,
            completedAt: input.completedAt,
          });
          input.context.toolCalls.clear();
          input.context.streamToolBlocks.clear();
          for (const toolCall of endingSubagentCalls) {
            subagentToolCalls.delete(toolCall.nativeItemId);
          }

          const fallbackText = joinFallbackText(
            input.context.assistant.earlierFallbackText,
            input.context.assistant.fallbackText,
          );
          if (input.context.assistant.emittedNativeItemIds.size === 0 && fallbackText.length > 0) {
            const ordinal = yield* resolveItemOrdinal(
              input.context,
              input.context.assistant.fallbackNativeItemId,
            );
            const artifacts = buildAssistantArtifacts({
              idAllocator,
              turnInput: input.context.input,
              providerTurnId: input.context.providerTurnId,
              nativeItemId: input.context.assistant.fallbackNativeItemId,
              text: fallbackText,
              ordinal,
              startedAt: input.context.startedAt,
              completedAt: input.completedAt,
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "message.updated",
                  driver: CLAUDE_PROVIDER,
                  message: artifacts.message,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
          }

          const providerRetry = yield* Ref.modify(providerRetries, (current) => {
            const retry = current.get(input.context.providerTurnId);
            if (retry === undefined) {
              return [undefined, current] as const;
            }
            const updated = new Map(current);
            updated.delete(input.context.providerTurnId);
            return [retry, updated] as const;
          });
          if (providerRetry !== undefined) yield* Fiber.interrupt(providerRetry.expiryWatch);
          if (providerRetry !== undefined && input.status !== "failed") {
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: input.context.input.threadId,
                runId: input.context.input.runId,
                nodeId: input.context.input.rootNodeId,
                providerThreadId: input.context.input.providerThread.id,
                providerTurnId: input.context.providerTurnId,
                itemOrdinal: providerRetry.itemOrdinal,
                failure: providerRetry.failure,
                retry: providerRetry.retry,
                status: input.status,
                startedAt: providerRetry.startedAt,
                updatedAt: input.completedAt,
              }),
            });
          }

          if (input.status === "interrupted") {
            for (const [uuid, { text, requeuedIfUnread, liveQuery }] of droppedSteers) {
              // Only a CLI proven to echo prompt uuids can leave a steer unconfirmed.
              if (
                requeuedIfUnread ||
                (liveQuery.promptEchoMode !== "early" && liveQuery.promptEchoMode !== "result_only")
              ) {
                continue;
              }
              const nativeItemId = `unread-steer:${uuid}`;
              const notice = `Claude did not confirm reading your steer before Stop. It may not have been delivered. Resend it if needed: "${text}"`;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: {
                  id: idAllocator.derive.turnItemFromProviderItem({
                    driver: CLAUDE_PROVIDER,
                    nativeItemId,
                  }),
                  threadId: input.context.input.threadId,
                  runId: input.context.input.runId,
                  nodeId: input.context.input.rootNodeId,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  nativeItemRef: {
                    driver: CLAUDE_PROVIDER,
                    nativeId: nativeItemId,
                    strength: "weak",
                  },
                  parentItemId: null,
                  ordinal: yield* resolveItemOrdinal(input.context, nativeItemId),
                  type: "system_notice",
                  status: "completed",
                  title: "Steer delivery not confirmed",
                  message: notice,
                  startedAt: input.completedAt,
                  completedAt: input.completedAt,
                  updatedAt: input.completedAt,
                },
              });
            }
          }

          if (input.status === "completed" && input.result !== undefined) {
            yield* announceFastMode(input.context, input.result);
          }

          let permissionDenied = false;
          if (input.status === "completed") {
            for (const [notice, call] of input.context.blockedToolCalls) {
              if (!call.stands) continue;
              permissionDenied = true;
              yield* emitSystemNotice(input.context, call.nativeItemId, notice, {
                level: "warning",
              });
            }
          }

          const threadDisposition = input.threadDisposition ?? "reusable";
          const promptDropped = input.status !== "completed" && input.promptDropped === true;
          const terminalEvent: ProviderAdapter.ProviderAdapterEvent =
            input.status === "failed"
              ? {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  failureItemOrdinal: yield* resolveItemOrdinal(
                    input.context,
                    `terminal-failure:${input.context.providerTurnId}`,
                  ),
                  status: input.status,
                  failure: input.failure ?? makeProviderFailure({ class: "provider_error" }),
                  ...(input.modelCooldown && { modelCooldown: input.modelCooldown }),
                  ...(providerRetry === undefined
                    ? {}
                    : {
                        retry: providerRetry.retry,
                        retryStartedAt: providerRetry.startedAt,
                      }),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  ...(agentsContinue && runningChildThreadIds.size > 0
                    ? { childTurnsContinue: true as const }
                    : {}),
                }
              : {
                  type: "turn.terminal",
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: input.context.input.providerThread.id,
                  providerTurnId: input.context.providerTurnId,
                  runOrdinal: input.context.input.runOrdinal,
                  status: input.status,
                  failure: null,
                  ...(permissionDenied ? { permissionDenied: true as const } : {}),
                  threadDisposition,
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                };
          const reporter = resultSource ?? input.resultQuery ?? liveQuery?.query;
          const login = reporter && queryLogins.get(reporter);
          if (login) eventLogins.set(terminalEvent, login);
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: {
                  ...providerTurnPayload({
                    context: input.context,
                    status: input.status,
                    completedAt: input.completedAt,
                  }),
                  ...(promptDropped ? { promptDropped: true as const } : {}),
                  turnTokenUsage: normalizeClaudeTurnTokenUsage(
                    input.result,
                    input.context.subagentsByTaskId.size > 0 ||
                      input.context.subagentsByToolUseId.size > 0,
                    input.status,
                    input.context.steeredSegmentUsage,
                    {
                      rootModels: input.context.rootModels,
                      ledger:
                        input.result === undefined
                          ? input.context.steeredLedgerUsage
                          : addClaudeLedgerUsage(
                              input.context.steeredLedgerUsage,
                              resultLedgerUsage.get(input.result),
                            ),
                    },
                  ),
                },
              }),
              // Emit the roster before root settlement so writeFinalRunEvents preserves it.
              Effect.gen(function* () {
                const nativeThreadId = input.context.nativeThreadId;
                const liveQuery = yield* Ref.get(queryContext);
                const held = heldTurnNotificationsByNativeThread.get(nativeThreadId);
                if (held !== undefined) {
                  const heldForTurn = [...held.entries()].flatMap(([taskId, entry]) =>
                    entry.providerTurnId === input.context.providerTurnId ? [taskId] : [],
                  );
                  yield* releaseHeldTurnNotifications(
                    nativeThreadId,
                    input.result,
                    input.context.providerTurnId,
                  );
                  if (heldForTurn.length > 0) {
                    yield* markWakeEligibleOpaqueBackgroundTasks(nativeThreadId, heldForTurn);
                  }
                }
                if (input.status !== "completed" && !processKeepsTasks) {
                  heldTurnNotificationsByNativeThread.delete(nativeThreadId);
                  // Stop cancels Claude's wakeup and an exited process loses it; a failed
                  // turn on a live process leaves it pending. Process exits null the query first.
                  if (input.status !== "failed" || liveQuery === null) {
                    scheduledWakeupsByNativeThread.delete(nativeThreadId);
                    sessionCronsByNativeThread.delete(nativeThreadId);
                  }
                  yield* clearPendingBackgroundTasksForNativeThread(nativeThreadId);
                  yield* clearNativeThreadTaskIdSet(
                    wakeEligibleBackgroundTasksByNativeThread,
                    nativeThreadId,
                  );
                  yield* clearNativeThreadTaskIdSet(
                    opaqueBackgroundTaskReplayTombstonesByNativeThread,
                    nativeThreadId,
                  );
                }
                const roster = rosterForNativeThread(
                  yield* Ref.get(pendingBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const awaitedTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(awaitedBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const userActionTaskIds = taskIdSetForNativeThread(
                  yield* Ref.get(userActionBackgroundTasksByNativeThread),
                  nativeThreadId,
                );
                const owedWakeTasks = yield* owedWakeTasksForNativeThread(nativeThreadId);
                // A stopped turn that wrote to the transcript moved past the pinned head.
                const clearConversationHead =
                  (input.status === "completed" || input.context.nativeMessageCursor !== null) &&
                  input.context.input.providerThread.nativeConversationHeadRef !== null;
                const goal = goalsByNativeThread.get(nativeThreadId);
                const goalChecked = goalCheckedTurns.delete(input.context.providerTurnId);
                const terminalReason = input.result?.terminal_reason;
                if (
                  goal?.status === "active" &&
                  goalChecked &&
                  input.status === "completed" &&
                  (terminalReason === undefined || terminalReason === "completed") &&
                  ![...roster.values()].some(defersClaudeGoalCheck) &&
                  !(
                    liveQuery?.nativeThreadId === nativeThreadId &&
                    (yield* liveProcessRunsBackgroundWork(liveQuery, { forGoalCheck: true }))
                  )
                ) {
                  goalsByNativeThread.set(nativeThreadId, {
                    objective: goal.objective,
                    status: "complete",
                    ...(goal.checks === undefined ? {} : { checks: goal.checks }),
                  });
                }
                const providerThread: OrchestrationV2ProviderThread = {
                  ...input.context.input.providerThread,
                  providerSessionId: session.id,
                  ...(clearConversationHead ? { nativeConversationHeadRef: null } : {}),
                  ...(goalsByNativeThread.has(nativeThreadId)
                    ? { goal: goalsByNativeThread.get(nativeThreadId) ?? null }
                    : {}),
                  firstRunOrdinal:
                    input.context.input.providerThread.firstRunOrdinal ??
                    input.context.input.runOrdinal,
                  lastRunOrdinal: input.context.input.runOrdinal,
                  pendingBackgroundTasks: [
                    ...publishedPendingBackgroundTasks(
                      nativeThreadId,
                      roster,
                      awaitedTaskIds,
                      userActionTaskIds,
                    ),
                    ...owedWakeTasks,
                  ],
                  status: input.status === "completed" ? "active" : "idle",
                  updatedAt: input.completedAt,
                };
                yield* rememberProviderThread(providerThread);
                yield* emitProviderEvent({
                  type: "provider_thread.updated" as const,
                  driver: CLAUDE_PROVIDER,
                  providerThread,
                  pendingBackgroundWork: owedWakeTasks.length > 0,
                });
              }),
              emitProviderEvent(terminalEvent),
            ],
            { concurrency: 1 },
          );
          yield* Ref.update(activeTurn, (current) =>
            current?.providerTurnId === input.context.providerTurnId ? null : current,
          );
          yield* Deferred.succeed(input.context.canPrepareCompaction, input.status === "completed");
          const providerThreadId = input.context.input.providerThread.id;
          if (
            runningTurnSkills.get(providerThreadId)?.providerTurnId === input.context.providerTurnId
          ) {
            runningTurnSkills.delete(providerThreadId);
          }
          const live = yield* Ref.get(queryContext);
          const pendingSelection = live?.pendingSelection;
          if (
            live !== null &&
            pendingSelection !== undefined &&
            !live.stopping &&
            live.nativeThreadId === input.context.nativeThreadId
          ) {
            live.pendingSelection = undefined;
            yield* applySelectionBeforeWake(live, pendingSelection).pipe(
              Effect.forkIn(sessionScope),
            );
          }
          yield* reportCliGone;
          yield* clearUnansweredRequestWatch(input.context);
          if (
            terminalEvent.status !== "completed" &&
            !(terminalEvent.status === "failed" && terminalEvent.childTurnsContinue === true)
          ) {
            runsClosedToAgents.add(input.context.input.runId);
          }
          // An API error or a cancelled approval ends the turn, not the process and its agents.
          const processOutlivesTurn =
            live !== null &&
            !hasClaudeQueryEnded(live) &&
            live.lastTurn === input.context &&
            !(yield* Ref.get(interruptedTurns)).has(input.context.providerTurnId);
          if (input.status === "completed" || processOutlivesTurn) {
            settledTurnByNativeThread.set(input.context.nativeThreadId, input.context);
          } else {
            settledTurnByNativeThread.delete(input.context.nativeThreadId);
          }
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(input.context.providerTurnId);
            return next;
          });
        });

        const emitAssistantTextArtifacts = Effect.fnUntraced(function* (input: {
          readonly context: ActiveClaudeTurnContext;
          readonly nativeItemId: string;
          readonly text: string;
        }) {
          if (input.context.assistant.emittedNativeItemIds.has(input.nativeItemId)) {
            return undefined;
          }
          input.context.assistant.emittedNativeItemIds.add(input.nativeItemId);
          const now = yield* DateTime.now;
          yield* publishAssistantArtifacts({
            ...input,
            status: "completed",
            startedAt: now,
            completedAt: now,
          });
          return now;
        });

        const endSubagentsOfClosedQuery = Effect.fnUntraced(function* (input: {
          readonly closedQuery: ClaudeLiveQueryContext;
          readonly context: ActiveClaudeTurnContext;
          readonly subagents: Iterable<readonly [string, ActiveClaudeSubagent]>;
          readonly buffered: ReadonlyArray<SDKMessage> | undefined;
          readonly interrupted: boolean;
        }) {
          for (const [taskId, subagent] of input.subagents) {
            if (
              subagent.task.status !== "running" ||
              input.closedQuery.subagentsFromEarlierProcesses.has(subagent)
            )
              continue;
            const latestLifecycle = input.buffered?.findLast(
              (
                message,
              ): message is Extract<
                SDKMessage,
                { readonly subtype: "task_started" | "task_notification" }
              > =>
                message.type === "system" &&
                (message.subtype === "task_started" || message.subtype === "task_notification") &&
                message.task_id === taskId,
            );
            const completion =
              latestLifecycle?.subtype === "task_notification" ? latestLifecycle : undefined;
            yield* updateClaudeSubagentNode({
              context: input.context,
              taskId,
              status: completion
                ? claudeTaskOutcome(completion.status)
                : input.interrupted
                  ? "cancelled"
                  : "failed",
              ...(completion === undefined
                ? {}
                : {
                    workflowFrame: completion,
                    result: claudeNotificationResult(completion.summary, subagent.task.title),
                  }),
              processExited: true,
              onlyIfRunningInRun: subagent.task.runId,
            });
          }
        });

        // A query opened while this one was closing inherited the subagents it ran, so
        // nothing else ends them. Leave the live query's own turn, roster and subagents alone.
        const endSubagentsOfReplacedQuery = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
        ) {
          const context = closedQuery.lastTurn;
          if (context === null) return;
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents: [...(yield* Ref.get(sessionSubagentsByTaskId))].filter(([, subagent]) =>
              closedQuery.handedOffSubagents.has(subagent),
            ),
            buffered: (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages,
            interrupted:
              closedQuery.stopping ||
              (yield* Ref.get(interruptedTurns)).has(context.providerTurnId),
          });
        });

        const finalizeActiveTurnAfterQueryExit = Effect.fnUntraced(function* (
          closedQuery: ClaudeLiveQueryContext,
          cause?: Cause.Cause<ClaudeAgentSdkQueryRunnerError>,
        ) {
          yield* reportCliGone;
          const current = yield* Ref.get(activeTurn);
          // A replacement query can reuse the native thread id; only this query's turn is ours.
          const context = closedQuery.lastTurn;
          if (context === null) return;
          const interrupted =
            closedQuery.stopping || (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
          // Finalization can yield to a replacement process; capture ownership and outcomes first.
          const subagents = yield* Ref.get(sessionSubagentsByTaskId);
          const buffered = (yield* Ref.get(wakeBuffers)).get(closedQuery.nativeThreadId)?.messages;
          if (current === context) {
            yield* finalizeActiveTurn({
              context,
              status: interrupted ? "interrupted" : "failed",
              completedAt: yield* DateTime.now,
              resultQuery: closedQuery.query,
              ...(claudeQueryLeftNoSession(closedQuery) ? { promptDropped: true as const } : {}),
              ...(interrupted
                ? {}
                : {
                    failure: makeProviderFailure({
                      cause: cause === undefined ? undefined : Cause.squash(cause),
                      ...(cause === undefined ? {} : claudeProcessExitFailure(cause)),
                      class: "transport_error",
                    }),
                  }),
            });
          } else {
            yield* resetBackgroundTaskStateForNativeThreadProcess(closedQuery.nativeThreadId, {
              exitedUnexpectedly: !interrupted,
            });
          }
          // Preserve buffered outcomes before Stop clears the wake buffer.
          yield* endSubagentsOfClosedQuery({
            closedQuery,
            context,
            subagents,
            buffered,
            interrupted,
          });
          yield* Ref.update(interruptedTurns, (current) => {
            const next = new Set(current);
            next.delete(context.providerTurnId);
            return next;
          });
          if (cause !== undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-query-stream-failed", {
              providerSessionId: input.providerSessionId,
              providerThreadId: context.input.providerThread.id,
              providerTurnId: context.providerTurnId,
              cause,
            });
          }
        });

        const applyWorkflowProgressWithoutTurn = Effect.fnUntraced(function* (message: SDKMessage) {
          if (message.type !== "system" || message.subtype !== "task_progress") return;
          if (!hasClaudeWorkflowSnapshot(message)) return;
          const taskId = message.task_id;
          const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (
            registered === undefined ||
            registered.task.workflow === undefined ||
            registered.task.status !== "running"
          )
            return;
          const workflow = mergeClaudeWorkflowProgress({
            previous: registered.task.workflow,
            failedBeforeStop: failedBeforeWorkflowStop(taskId),
            message,
          });
          if (workflow === undefined) return;
          const now = yield* DateTime.now;
          const progress = text(message.description);
          const workflowWithThreads = withWorkflowMemberThreadIds(
            workflow,
            registered.childThreadId,
          );
          const task = {
            ...registered.task,
            ...(progress === undefined ? {} : { progress }),
            workflow: workflowWithThreads,
            updatedAt: now,
          } satisfies OrchestrationV2Subagent;
          const coordinator = { ...registered, task };
          const accepted = yield* Ref.modify(sessionSubagentsByTaskId, (current) => {
            const latest = current.get(taskId);
            if (latest !== registered || latest.task.status !== "running") {
              return [false, current] as const;
            }
            return [true, new Map(current).set(taskId, coordinator)] as const;
          });
          if (!accepted) return;
          yield* emitProviderEvent({
            type: "subagent.updated",
            driver: CLAUDE_PROVIDER,
            subagent: task,
          });
          yield* projectClaudeWorkflowMembers({
            coordinator,
            workflow: workflowWithThreads,
          });
        });

        const bufferWakeMessage = Effect.fnUntraced(function* (wakeInput: {
          readonly nativeThreadId: string;
          readonly source: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = wakeInput.message;
          // A notice whose wake ends in this lifecycle result gets no model turn of its own.
          if (isClaudeEmptyTaskNotificationSuccess(message)) {
            yield* releaseHeldTurnNotifications(
              wakeInput.nativeThreadId,
              message,
              (yield* Ref.get(activeTurn))?.providerTurnId,
            );
          }
          const isNotification =
            message.type === "system" && message.subtype === "task_notification";
          // Claude delivers a subagent-owned task's notice to that subagent, so no root turn replays it.
          const isPendingTaskNotification =
            isNotification &&
            Reflect.get(message, "owned_by_subagent") !== true &&
            (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
              wakeInput.nativeThreadId,
              message.task_id,
            ));
          const bufferedMessages =
            (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId)?.messages ?? [];
          const isNestedSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            (yield* isNestedSubagentTask(message.task_id));
          const isPendingSubagentNotification =
            isNotification &&
            !isPendingTaskNotification &&
            !isNestedSubagentNotification &&
            ((yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.status ===
              "running" ||
              bufferedMessages.some(
                (entry) =>
                  entry.type === "system" &&
                  entry.subtype === "task_started" &&
                  entry.task_id === message.task_id,
              ));
          // Idle-wake task_started must reach the continuation drain before child frames can find their owner.
          const isNewSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message);
          const isKnownSubagentTaskStarted =
            message.type === "system" &&
            message.subtype === "task_started" &&
            (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
          // A completed subagent that Claude resumes on its own (under its launch
          // call, unlike SendMessage) has no live run left to show it while the
          // root is idle; only a continuation does.
          let isResumedSubagentTaskStarted = false;
          if (
            isKnownSubagentTaskStarted &&
            message.type === "system" &&
            message.subtype === "task_started"
          ) {
            const now = yield* DateTime.now;
            const reopenedTerminalSubagent = yield* Ref.modify(
              sessionSubagentsByTaskId,
              (current) => {
                const registered = current.get(message.task_id);
                if (registered === undefined || registered.task.status === "running") {
                  return [undefined, current] as const;
                }
                const { progress: _staleProgress, ...priorTask } = registered.task;
                return [
                  registered,
                  new Map(current).set(message.task_id, {
                    ...registered,
                    confirmedOutcome: undefined,
                    ...(message.run_id === undefined
                      ? {}
                      : { resultNativeItemId: `task:${message.task_id}:result:${message.run_id}` }),
                    resultItemOrdinal: null,
                    task: {
                      ...priorTask,
                      status: "running",
                      result: null,
                      startedAt: now,
                      completedAt: null,
                      updatedAt: now,
                    },
                  }),
                ] as const;
              },
            );
            if (reopenedTerminalSubagent !== undefined) {
              // The replayed task_started finds the task running, so the old lifecycle's Stop goes here.
              workflowStops.delete(message.task_id);
              isResumedSubagentTaskStarted =
                reopenedTerminalSubagent.runToolUseId === message.tool_use_id;
            }
          }
          const isWakeTurnStart = isClaudeTurnStartMessage(message);
          const isBlockedCall =
            message.type === "system" && message.subtype === "permission_denied";
          // A plugin can run /compact between turns.
          const isCompactBoundary =
            message.type === "system" && message.subtype === "compact_boundary";
          const isWakeEvidence =
            isPendingTaskNotification ||
            isPendingSubagentNotification ||
            isNestedSubagentNotification ||
            isKnownSubagentTaskStarted ||
            isNewSubagentTaskStarted ||
            isWakeTurnStart ||
            message.type === "assistant" ||
            message.type === "user" ||
            message.type === "result" ||
            message.type === "rate_limit_event" ||
            isCompactBoundary ||
            isBlockedCall;
          if (!isWakeEvidence) {
            return;
          }
          const retired = (yield* Ref.get(requestedContinuations)).get(
            wakeInput.nativeThreadId,
          )?.retired;
          if (
            retired === "unopened" &&
            (isPendingTaskNotification || isPendingSubagentNotification)
          ) {
            yield* releaseContinuationLatch(wakeInput.nativeThreadId);
          } else if (
            retired != null &&
            (isClaudeRootTurnFrame(message) ||
              message.type === "result" ||
              message.type === "rate_limit_event" ||
              isCompactBoundary ||
              isBlockedCall)
          ) {
            if (isClaudeEmptyTaskNotificationSuccess(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "unopened");
            } else if (message.type === "result") {
              yield* releaseContinuationLatch(wakeInput.nativeThreadId);
              yield* offerBufferedWake(wakeInput.nativeThreadId);
            } else if (isClaudeRootTurnFrame(message)) {
              yield* setRetiredLatch(wakeInput.nativeThreadId, "opened");
              yield* dropSettledSubagents(
                wakeInput.nativeThreadId,
                claudeSettledSubagentToolUseIds([message]),
              );
            }
            return;
          }
          const notificationSummary =
            isNotification && typeof message.summary === "string" && message.summary.length > 0
              ? message.summary
              : null;
          if (isPendingTaskNotification) {
            yield* recordWakeReport(
              wakeInput.nativeThreadId,
              message.task_id,
              yield* opaqueTaskWakeReport(wakeInput.nativeThreadId, message),
            );
          } else if (isPendingSubagentNotification) {
            const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
            const started = bufferedMessages.find(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                entry.task_id === message.task_id,
            );
            yield* recordWakeReport(wakeInput.nativeThreadId, message.task_id, {
              kind: "subagent",
              label:
                registered?.task.title ??
                (started?.type === "system" && started.subtype === "task_started"
                  ? started.description
                  : undefined),
              outcome: claudeTaskOutcome(message.status),
              childThreadId: registered?.childThreadId,
            });
          }
          if (message.type === "result") {
            bufferedResultArrivals.set(message, yield* DateTime.now);
          }
          bufferedWakeSources.set(message, wakeInput.source);
          if (isClaudeRootTurnFrame(message)) {
            yield* forgetAbsorbedWake(wakeInput.nativeThreadId);
          }
          if (
            isWakeTurnStart &&
            !possibleScheduledWakeStarts.has(message) &&
            (yield* hasRunningClaudeMonitor(wakeInput.nativeThreadId))
          ) {
            monitorEventWakeStarts.add(message);
          }
          yield* Ref.update(wakeBuffers, (current) => {
            const existing = current.get(wakeInput.nativeThreadId);
            const updated = new Map(current);
            updated.set(wakeInput.nativeThreadId, {
              messages: [...(existing?.messages ?? []), message],
              detail: notificationSummary ?? existing?.detail ?? null,
            });
            return updated;
          });
          if (isPendingTaskNotification) {
            yield* consumeWakeEligibilityForBufferedNotification(
              wakeInput.nativeThreadId,
              message.task_id,
            );
          }
          if (message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message)) {
            yield* Ref.update(requestedContinuations, (current) => {
              const latch = current.get(wakeInput.nativeThreadId);
              if (latch === undefined || latch.end !== undefined) return current;
              return new Map(current).set(wakeInput.nativeThreadId, { ...latch, end: message });
            });
          }
          // Open continuations only after root init, user, assistant, or result frames prove a wake began.
          // Background child frames can stream while the root is idle.
          const buffered = (yield* Ref.get(wakeBuffers)).get(wakeInput.nativeThreadId);
          const hasBufferedNotification =
            buffered?.messages.some(
              (entry) => entry.type === "system" && entry.subtype === "task_notification",
            ) ?? false;
          const isNativeOpaqueWakeFrame =
            hasBufferedNotification &&
            (message.type === "assistant" || message.type === "user") &&
            parentToolUseIdFromSdkMessage(message) === null;
          if (
            !isPendingSubagentNotification &&
            !isResumedSubagentTaskStarted &&
            !isNativeOpaqueWakeFrame &&
            !isWakeTurnStart &&
            message.type !== "result"
          ) {
            return;
          }
          yield* offerWakeContinuation(wakeInput.nativeThreadId);
          // Before the subagent's outcome, so a delegated task waits for the continuation's run.
          if (isPendingSubagentNotification && (yield* Ref.get(activeTurn)) === null) {
            yield* emitRosterUpdate(wakeInput.nativeThreadId, null);
          }
        });

        const offerWakeContinuation = Effect.fnUntraced(function* (nativeThreadId: string) {
          const route = (yield* Ref.get(lastTurnRouteByNativeThread)).get(nativeThreadId);
          if (route === undefined) {
            yield* Effect.logWarning("orchestration-v2.claude-wake-turn-unroutable", {
              providerSessionId: input.providerSessionId,
              nativeThreadId,
            });
            return;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId);
          const token = Symbol(nativeThreadId);
          // A recorded report names finished work, which outranks Monitor progress.
          const monitorEvent =
            ((yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId)?.size ?? 0) ===
              0 && isClaudeMonitorEventWake(buffered?.messages ?? []);
          const shouldOffer = yield* Ref.modify(requestedContinuations, (current) => {
            if (current.has(nativeThreadId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.set(nativeThreadId, {
              token,
              end: buffered?.messages.find(
                (entry) => entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
              ),
              retired: null,
              monitorEvent,
            });
            return [true, updated] as const;
          });
          if (!shouldOffer) {
            return;
          }
          const reports = yield* takeWakeReports(nativeThreadId);
          const notification = backgroundWorkNotification(
            monitorEvent
              ? [{ kind: "monitor", outcome: "updated" }]
              : [...(reports?.values() ?? [])].map((entry) => entry.report),
          );
          yield* Effect.logInfo("orchestration-v2.claude-wake-turn-detected", {
            providerSessionId: input.providerSessionId,
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
          });
          // A process reset can clear and re-latch this thread; a stale request must not retire the newer wake.
          const retire = (): Effect.Effect<void> =>
            sdkMessageLock.withPermits(1)(
              retireOfferedWake(nativeThreadId, token).pipe(Effect.andThen(announceTurnChange)),
            );
          yield* continuationRequests.offer({
            threadId: route.threadId,
            providerThreadId: route.providerThreadId,
            driver: CLAUDE_PROVIDER,
            detail: buffered?.detail ?? null,
            ...(notification === null ? {} : { notification }),
            clearIfCurrent: retire,
            onRunEndedWithoutStarting: retire,
          });
        });

        // Drops what the unstarted continuation would have shown. Starts of subagents still running stay
        // because later child frames and notifications resolve their owner from them.
        const retireOfferedWake = Effect.fnUntraced(function* (
          requestedNativeThreadId: string,
          token: symbol,
        ) {
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
          if (latch?.token !== token) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const endIndex =
            latch.end === undefined ? messages.length - 1 : messages.indexOf(latch.end);
          const retired = messages.slice(0, endIndex + 1);
          const later = messages.slice(endIndex + 1);
          const retiredTaskIds = new Set(
            retired.flatMap((entry) =>
              entry.type === "system" && entry.subtype === "task_notification"
                ? [entry.task_id]
                : [],
            ),
          );
          const settledToolUseIds = claudeSettledSubagentToolUseIds(retired);
          const kept = [
            ...retired.filter(
              (entry) =>
                entry.type === "system" &&
                entry.subtype === "task_started" &&
                !retiredTaskIds.has(entry.task_id) &&
                (entry.tool_use_id === undefined || !settledToolUseIds.has(entry.tool_use_id)),
            ),
            ...later,
          ];
          if (!(yield* replaceWakeBuffer(nativeThreadId, buffered, kept, retiredTaskIds))) return;
          for (const taskId of retiredTaskIds) {
            yield* clearPendingBackgroundTask(nativeThreadId, taskId);
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              nativeThreadId,
              taskId,
            );
            yield* clearOpaqueBackgroundTaskReplayTombstone(nativeThreadId, taskId);
          }
          yield* releaseHeldTurnNotifications(
            nativeThreadId,
            undefined,
            (yield* Ref.get(activeTurn))?.providerTurnId,
          );
          yield* endClaudeMonitorTasks((taskId) => retiredTaskIds.has(taskId));
          const providerThread = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
            nativeThreadId,
          );
          if (providerThread !== undefined)
            yield* emitProviderThreadRoster({ nativeThreadId, providerThread });
          if (latch.end === undefined) {
            // A lifecycle result closes the root frames before it without opening the wake's turn.
            const sinceLifecycleResult = retired.slice(
              retired.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1,
            );
            yield* setRetiredLatch(
              nativeThreadId,
              sinceLifecycleResult.some(isClaudeRootTurnFrame) ? "opened" : "unopened",
            );
            return;
          }
          yield* releaseContinuationLatch(nativeThreadId);
          yield* forgetAbsorbedWake(nativeThreadId);
          yield* offerBufferedWake(nativeThreadId);
        });

        const setRetiredLatch = (nativeThreadId: string, retired: "unopened" | "opened") =>
          Ref.update(requestedContinuations, (current) => {
            const latch = current.get(nativeThreadId);
            return latch === undefined || latch.retired === retired
              ? current
              : new Map(current).set(nativeThreadId, { ...latch, retired });
          });

        // Compare-and-set: a process reset clears the buffer without the SDK message lock, and must not be undone.
        const replaceWakeBuffer = Effect.fnUntraced(function* (
          nativeThreadId: string,
          expected: ReadonlyArray<SDKMessage> | undefined,
          messages: ReadonlyArray<SDKMessage>,
          droppedTaskIds: ReadonlySet<string>,
        ) {
          const replaced = yield* Ref.modify(wakeBuffers, (current) => {
            if (current.get(nativeThreadId)?.messages !== expected)
              return [false, current] as const;
            const updated = new Map(current);
            if (messages.length === 0) updated.delete(nativeThreadId);
            else
              updated.set(nativeThreadId, { messages, detail: claudeWakeBufferDetail(messages) });
            return [true, updated] as const;
          });
          if (!replaced) return false;
          yield* Ref.update(wakeReportsByNativeThread, ({ userTurns, reports }) => {
            const threadReports = reports.get(nativeThreadId);
            if (threadReports === undefined) return { userTurns, reports };
            const remaining = new Map(
              [...threadReports].filter(([taskId]) => !droppedTaskIds.has(taskId)),
            );
            const updatedReports = new Map(reports);
            if (remaining.size === 0) updatedReports.delete(nativeThreadId);
            else updatedReports.set(nativeThreadId, remaining);
            return { userTurns, reports: updatedReports };
          });
          return true;
        });

        // A retired wake's dropped tool results still settle the subagents it kept for later frames.
        const dropSettledSubagents = Effect.fnUntraced(function* (
          nativeThreadId: string,
          settledToolUseIds: ReadonlySet<string>,
        ) {
          if (settledToolUseIds.size === 0) return;
          const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages;
          const messages = buffered ?? [];
          const settledTaskIds = new Set(
            messages.flatMap((entry) =>
              entry.type === "system" &&
              entry.subtype === "task_started" &&
              entry.tool_use_id !== undefined &&
              settledToolUseIds.has(entry.tool_use_id)
                ? [entry.task_id]
                : [],
            ),
          );
          const kept = messages.filter((entry) => {
            const parentToolUseId = parentToolUseIdFromSdkMessage(entry);
            return (
              (parentToolUseId === null || !settledToolUseIds.has(parentToolUseId)) &&
              !(entry.type === "system" && "task_id" in entry && settledTaskIds.has(entry.task_id))
            );
          });
          if (kept.length === messages.length) return;
          yield* replaceWakeBuffer(nativeThreadId, buffered, kept, settledTaskIds);
        });

        // After a retired wake releases its latch, a wake buffered behind it has had no offer of its own.
        const offerBufferedWake = Effect.fnUntraced(function* (nativeThreadId: string) {
          const messages = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
          if (yield* holdsBufferedWake(nativeThreadId, messages))
            yield* offerWakeContinuation(nativeThreadId);
        });

        const holdsBufferedWake = Effect.fnUntraced(function* (
          nativeThreadId: string,
          messages: ReadonlyArray<SDKMessage>,
        ) {
          const reports = (yield* Ref.get(wakeReportsByNativeThread)).reports.get(nativeThreadId);
          // A lifecycle result ends no turn, and closes the root frames before it.
          return (
            messages
              .slice(messages.findLastIndex(isClaudeEmptyTaskNotificationSuccess) + 1)
              .some(isClaudeRootTurnFrame) ||
            messages.some(
              (entry) =>
                (entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry)) ||
                (entry.type === "system" &&
                  entry.subtype === "task_notification" &&
                  reports?.get(entry.task_id)?.report.kind === "subagent"),
            )
          );
        });

        // Untraced like the roster message handling: it runs for every streamed roster change.
        const emitRosterUpdate = Effect.fnUntraced(function* (
          nativeThreadId: string,
          activeContext: ActiveClaudeTurnContext | null,
        ) {
          const baseThread =
            activeContext?.input.providerThread ??
            (yield* Ref.get(lastProviderThreadByNativeThread)).get(nativeThreadId);
          if (baseThread === undefined) {
            return;
          }
          const status =
            activeContext === null
              ? ("idle" as const)
              : baseThread.status === "idle"
                ? ("active" as const)
                : baseThread.status;
          yield* emitProviderThreadRoster({
            nativeThreadId,
            providerThread: baseThread,
            status,
          });
        });

        // Persisted before the turn ends: after a mid-turn server restart, a stale pin would drop
        // this turn's work or name a message a compaction made unreachable. Untraced because it
        // runs per message.
        const clearPinnedConversationHead = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          if (context.input.providerThread.nativeConversationHeadRef === null) return;
          context.input = {
            ...context.input,
            providerThread: {
              ...context.input.providerThread,
              nativeConversationHeadRef: null,
            },
          };
          yield* emitRosterUpdate(context.nativeThreadId, context);
        });

        const findWorkflowMemberToolCall = Effect.fnUntraced(function* (toolUseId: string) {
          for (const member of (yield* Ref.get(workflowMemberStates)).values()) {
            const toolCall = member.toolCalls.get(toolUseId);
            if (toolCall !== undefined) return toolCall;
          }
          return undefined;
        });

        const backgroundTaskLaunch = Effect.fnUntraced(function* (
          activeContext: ActiveClaudeTurnContext | null,
          toolUseId: string | undefined,
        ) {
          // A background subagent keeps launching shells after the root turn settles.
          const launch =
            toolUseId === undefined
              ? undefined
              : (activeContext?.toolCalls.get(toolUseId) ??
                subagentToolCalls.get(toolUseId) ??
                (yield* findWorkflowMemberToolCall(toolUseId)));
          const command =
            launch?.classification.itemType === "command_execution" ||
            launch?.toolName === "Monitor"
              ? firstStringInputField(launch.input, ["command"])
              : undefined;
          if (launch === undefined || command === undefined) return {};
          return {
            command,
            itemId: idAllocator.derive.turnItemFromProviderItem({
              driver: CLAUDE_PROVIDER,
              nativeItemId: launch.nativeItemId,
            }),
            sourceThreadId: launch.threadId,
          };
        });

        const applyBackgroundTaskRosterMessage = Effect.fnUntraced(function* (input: {
          readonly nativeThreadId: string;
          readonly message: SDKMessage;
          readonly activeContext: ActiveClaudeTurnContext | null;
        }) {
          const message = input.message;
          let rosterChanged = false;

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            const roster = Reflect.get(message, "tasks");
            if (!Array.isArray(roster)) {
              return false;
            }
            const nextTasks: OrchestrationV2PendingBackgroundTask[] = [];
            const listedTaskIds = new Set(
              roster.flatMap((entry) => {
                const taskId =
                  entry !== null && typeof entry === "object"
                    ? Reflect.get(entry, "task_id")
                    : undefined;
                return typeof taskId === "string" ? [taskId] : [];
              }),
            );
            const monitorTasks = yield* endClaudeMonitorTasks(
              (taskId, task) =>
                task.nativeThreadId === input.nativeThreadId && !listedTaskIds.has(taskId),
            );
            const toolUseIds = new Map(yield* Ref.get(toolUseIdsByTaskId));
            // A live task keeps its tool call after the bounded map evicts it.
            const current = rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              input.nativeThreadId,
            );
            for (const [taskId, task] of current) {
              if (task.nativeItemId !== undefined && !toolUseIds.has(taskId)) {
                toolUseIds.set(taskId, task.nativeItemId);
              }
            }
            for (const entry of roster) {
              const task = parseClaudeBackgroundTaskEntry(entry, monitorTasks, toolUseIds);
              if (task !== null) {
                // A foreground command Claude moved to the background first appears here.
                nextTasks.push({
                  ...(yield* backgroundTaskLaunch(input.activeContext, task.nativeItemId)),
                  ...task,
                });
              }
            }
            yield* replacePendingBackgroundTasks(input.nativeThreadId, nextTasks);
            const movedForSteer = input.activeContext?.movedForSteer;
            yield* addTaskIdsToNativeThreadSet(
              awaitedBackgroundTasksByNativeThread,
              input.nativeThreadId,
              nextTasks.flatMap((task) =>
                task.nativeItemId !== undefined &&
                movedForSteer?.has(task.nativeItemId) === true &&
                !current.has(task.taskId)
                  ? [task.taskId]
                  : [],
              ),
            );
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_started") {
            if (!isClaudeNonSubagentTask(message)) {
              return false;
            }
            const toolUseId = message.tool_use_id?.trim() || undefined;
            if (toolUseId !== undefined) {
              // A foreground command can move to the background later, so remember every one.
              yield* Ref.update(toolUseIdsByTaskId, (current) => {
                const updated = new Map(current).set(message.task_id, toolUseId);
                for (const oldest of updated.keys()) {
                  if (updated.size <= 64) break;
                  updated.delete(oldest);
                }
                return updated;
              });
            }
            if (message.is_backgrounded === false) {
              return false;
            }
            yield* upsertPendingBackgroundTask(input.nativeThreadId, {
              ...(yield* backgroundTaskLaunch(input.activeContext, message.tool_use_id)),
              ...claudePendingBackgroundTask({
                taskId: message.task_id,
                taskType: claudeTaskTypeFromSdkMessage(message),
                startedByMonitor: yield* isClaudeMonitorTask({
                  nativeThreadId: input.nativeThreadId,
                  taskId: message.task_id,
                  toolUseId: message.tool_use_id,
                }),
                description:
                  typeof message.description === "string" ? message.description : undefined,
                parentTaskId: Reflect.get(message, "parent_task_id"),
                toolUseId,
              }),
            });
            rosterChanged = true;
          } else if (message.type === "system" && message.subtype === "task_notification") {
            yield* endClaudeMonitorTasks((taskId) => taskId === message.task_id);
            yield* Ref.update(toolUseIdsByTaskId, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Map(current);
              updated.delete(message.task_id);
              return updated;
            });
            const turn = input.activeContext;
            const notifiedTask =
              turn !== null &&
              turn === (yield* Ref.get(activeTurn)) &&
              // Claude never wakes for a notice that went to a subagent, so nothing would release it.
              Reflect.get(message, "owned_by_subagent") !== true &&
              (yield* isWakeEligibleOpaqueBackgroundTaskOnNativeThread(
                input.nativeThreadId,
                message.task_id,
              ))
                ? (rosterForNativeThread(
                    yield* Ref.get(pendingBackgroundTasksByNativeThread),
                    input.nativeThreadId,
                  ).get(message.task_id) ??
                  (yield* Ref.get(lastProviderThreadByNativeThread))
                    .get(input.nativeThreadId)
                    ?.pendingBackgroundTasks?.find((task) => task.taskId === message.task_id))
                : undefined;
            const removed = yield* clearPendingBackgroundTask(
              input.nativeThreadId,
              message.task_id,
            );
            yield* clearTaskIdFromNativeThreadSet(
              wakeEligibleBackgroundTasksByNativeThread,
              input.nativeThreadId,
              message.task_id,
            );
            if (turn !== null && notifiedTask !== undefined) {
              let held = heldTurnNotificationsByNativeThread.get(input.nativeThreadId);
              if (held === undefined) {
                held = new Map();
                heldTurnNotificationsByNativeThread.set(input.nativeThreadId, held);
              }
              held.set(notifiedTask.taskId, {
                providerTurnId: turn.providerTurnId,
                // Claude wakes for work that ended by itself, so the thread stays open until then. It
                // does not wake for a stopped task.
                task:
                  message.status === "stopped" ? notifiedTask : { ...notifiedTask, awaited: true },
                ...(message.run_id === undefined ? {} : { runId: message.run_id }),
              });
            }
            rosterChanged = removed;
          }

          if (!rosterChanged) {
            return false;
          }

          yield* signalBackgroundWaitChange;
          yield* emitRosterUpdate(input.nativeThreadId, input.activeContext);
          return true;
        });

        const settledTurnForSubagentFrame = Effect.fnUntraced(function* (
          nativeThreadId: string,
          message: SDKMessage,
        ) {
          const settled = settledTurnByNativeThread.get(nativeThreadId);
          if (settled === undefined) {
            return null;
          }
          const userResults = claudeToolResultBlocksFromUserMessage(message);
          if (
            message.type === "user" &&
            userResults.length > 0 &&
            userResults.length === message.message.content.length &&
            userResults.every(
              (toolResult) => findToolCall(settled, toolResult.tool_use_id) !== undefined,
            )
          ) {
            return settled;
          }
          const bufferedStarts = (
            (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? []
          ).flatMap((entry) =>
            entry.type === "system" &&
            entry.subtype === "task_started" &&
            !isClaudeNonSubagentTask(entry)
              ? [entry]
              : [],
          );
          // A nested agent's task_started names only its own launch call; route it by its owner.
          const parentToolUseId =
            message.type === "system" &&
            message.subtype === "task_started" &&
            message.tool_use_id !== undefined
              ? (pendingSubagentLaunchesByToolUseId.get(message.tool_use_id)?.ownerToolUseId ??
                null)
              : parentToolUseIdFromSdkMessage(message);
          const taskId =
            message.type === "system" && message.subtype === "task_progress"
              ? message.task_id
              : parentToolUseId === null
                ? undefined
                : (yield* Ref.get(sessionSubagentTaskIdsByToolUseId)).get(parentToolUseId);
          const returnedToolUseIds = new Set(
            [...claudeToolResultBlocksFromAssistantMessage(message), ...userResults].map(
              (toolResult) => toolResult.tool_use_id,
            ),
          );
          if (
            bufferedStarts.some(
              (start) =>
                start.task_id === taskId ||
                (start.tool_use_id !== undefined &&
                  (start.tool_use_id === parentToolUseId ||
                    returnedToolUseIds.has(start.tool_use_id))),
            )
          ) {
            return null;
          }
          if (taskId === undefined) {
            return parentToolUseId === null ? null : settled;
          }
          if (
            returnedToolUseIds.size > 0 &&
            bufferedStarts.some((start) => start.tool_use_id === undefined)
          ) {
            return null;
          }
          const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
          if (subagent?.task.status !== "running") return null;
          // The owner's run would drop its new agent; the next wake's run shows it.
          const ownerRunClosed =
            subagent.task.runId !== null && runsClosedToAgents.has(subagent.task.runId);
          return ownerRunClosed && message.type === "system" && message.subtype === "task_started"
            ? null
            : settled;
        });

        const handleSdkMessageFrame = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
          readonly replayed?: boolean;
        }) {
          const liveQuery = yield* Ref.get(queryContext);
          if (liveQuery?.query !== input.query) {
            return;
          }

          const message = input.message;
          if (message.type === "prompt_suggestion") {
            // Arrives after `result`; offer it only while the completed turn is still the latest.
            // A continuation can settle from buffered frames first, so its suggestion may be a user turn's.
            const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
            if (
              settled === undefined ||
              !liveQuery.options.promptSuggestions ||
              !canSuggestPrompt(settled.input) ||
              !(yield* promptSuggestionsEnabled) ||
              (yield* Ref.get(activeTurn)) !== null
            ) {
              return;
            }
            const text = offerablePromptSuggestion(settled.input, message.suggestion);
            if (text !== null) {
              yield* emitProviderEvent({
                type: "prompt_suggestion.updated",
                driver: CLAUDE_PROVIDER,
                threadId: settled.input.threadId,
                runId: settled.input.runId,
                text,
              });
            }
            return;
          }
          const peerMessageHold =
            message.type === "system" ? decodeClaudePeerMessageHold(message) : Option.none();
          if (Option.isSome(peerMessageHold)) {
            const hold = peerMessageHold.value;
            const notice = claudePeerMessageHoldNotice(hold);
            const active = yield* Ref.get(activeTurn);
            const context = active ?? liveQuery.lastTurn;
            if (notice === undefined || context === null) return;
            const nativeItemId = `peer-message-hold:${hold.hold_id}:${hold.state}`;
            const now = yield* DateTime.now;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              // The receiver is usually idle, with no run left to store the notice.
              ...(active === null ? { sessionScoped: true } : {}),
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: notice,
                message: notice,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }
          // Track before routing: idle-wake Monitors report tasks before replaying their tool calls.
          if (!input.replayed && trackBackgroundWaits(liveQuery, message))
            yield* signalBackgroundWaitChange;
          yield* trackClaudeMonitorCalls(message);
          yield* trackClaudeScheduledWakeup(liveQuery.nativeThreadId, message);
          // Update before routing because the idle wake gate reads this.
          if (
            message.type === "system" &&
            message.subtype === "task_started" &&
            !isClaudeNonSubagentTask(message) &&
            (message.spawn_depth ?? 1) > 1
          ) {
            yield* Ref.update(nestedSubagentTaskIds, (current) =>
              current.has(message.task_id) ? current : new Set(current).add(message.task_id),
            );
          }
          if (message.type === "rate_limit_event") {
            const rateLimitInfo = message.rate_limit_info;
            if (!rateLimitInfo) return;
            const names = adapterOptions.scopedLimitNames
              ? yield* Ref.get(adapterOptions.scopedLimitNames)
              : { overageIncluded: undefined };
            const update = claudeRateLimitEventToUpdate(rateLimitInfo, names);
            const now = yield* DateTime.now;
            // The live frame already reported its usage. Replay only reconstructs the turn.
            const login = queryLogins.get(input.query);
            if (
              update &&
              login &&
              adapterOptions.onUsageLimits &&
              !bufferedWakeSources.has(message)
            ) {
              yield* adapterOptions.onUsageLimits(
                {
                  ...update,
                  checkedAt: DateTime.formatIso(now),
                },
                liveQuery.settingsCwd,
                login,
              );
            }
            const context = yield* Ref.get(activeTurn);
            if (context === null) {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              return;
            }
            const overageAllowed =
              rateLimitInfo.overageStatus === "allowed" ||
              rateLimitInfo.overageStatus === "allowed_warning" ||
              rateLimitInfo.isUsingOverage === true ||
              rateLimitInfo.overageInUse === true;
            const blocked =
              rateLimitInfo.status === "rejected" &&
              !overageAllowed &&
              !isClaudeNonResettingRateLimit(rateLimitInfo);
            const limitType = rateLimitInfo.rateLimitType ?? "unknown";
            if (blocked) {
              context.rejectedRateLimitTypes.add(limitType);
              context.rateLimitResetTimes.set(
                limitType,
                claudeUsageLimitResetAt(rateLimitInfo.resetsAt),
              );
            } else if (
              rateLimitInfo.status === "allowed" ||
              rateLimitInfo.status === "allowed_warning" ||
              overageAllowed
            ) {
              context.rejectedRateLimitTypes.delete(limitType);
              context.rateLimitResetTimes.delete(limitType);
            }
            // Claude Code names the window or overage state of a plan limit. Without either, its next
            // message can be a credits error or a brief API limit, and neither pauses the turn.
            const planLimit =
              rateLimitInfo.rateLimitType !== undefined ||
              rateLimitInfo.overageStatus !== undefined;
            if (blocked && planLimit) {
              const limitKey = `${limitType}:${rateLimitInfo.resetsAt ?? "unknown"}`;
              if (!context.announcedUsageLimits.has(limitKey)) {
                context.announcedUsageLimits.add(limitKey);
                const nativeItemId = `usage-limit:${context.providerTurnId}:${limitKey}`;
                const notice = describeClaudeUsageLimit(
                  rateLimitInfo,
                  DateTime.toEpochMillis(now),
                  names,
                );
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: context.input.threadId,
                    runId: context.input.runId,
                    nodeId: context.input.rootNodeId,
                    providerThreadId: context.input.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                  },
                });
              }
            }
            return;
          }
          if (
            message.type === "system" &&
            message.subtype === "permission_denied" &&
            message.agent_id !== undefined
          ) {
            const active = yield* Ref.get(activeTurn);
            const turn = active ?? liveQuery.lastTurn;
            if (turn === null) return;
            const agent = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.agent_id)?.task;
            const notice = claudeBlockedCallNotice(
              message,
              agent?.title ? `subagent "${agent.title}"` : "a subagent",
            );
            yield* emitSystemNotice(
              turn,
              // A retry in the same turn shares its row.
              `permission-denied:${turn.providerTurnId}:${message.agent_id}:${NodeCrypto.hash("sha256", notice)}`,
              notice,
              // A background agent can be blocked with no run left to store the notice.
              { level: "info", sessionScoped: active === null },
            );
            return;
          }
          const context =
            (yield* Ref.get(activeTurn)) ??
            (yield* settledTurnForSubagentFrame(liveQuery.nativeThreadId, message));
          if (context === null) {
            if (isClaudeLocalCommandEcho(message) || isClaudeConversationNotFoundResult(message)) {
              return;
            }
            // As it resumes, Claude reports background work that ended with the last process. Those
            // notices go with the next prompt: their init and empty result are no turn to show.
            // Neither are rate limits, or what a stopped agent of the last process still sent.
            const startsReport = isClaudeTurnStartMessage(message);
            if (
              !liveQuery.endedTurn &&
              (startsReport || isClaudeEmptyTaskNotificationSuccess(message)) &&
              !(yield* Ref.get(requestedContinuations)).has(liveQuery.nativeThreadId)
            ) {
              const buffered = (yield* Ref.get(wakeBuffers)).get(
                liveQuery.nativeThreadId,
              )?.messages;
              const taskIds = yield* Ref.get(sessionSubagentTaskIdsByToolUseId);
              const subagents = yield* Ref.get(sessionSubagentsByTaskId);
              const hasMore = buffered?.some((entry) => {
                if (entry.type === "rate_limit_event") return false;
                const toolUseId = entry.type === "user" ? entry.parent_tool_use_id : null;
                const taskId = toolUseId === null ? undefined : taskIds.get(toolUseId);
                return taskId === undefined || subagents.get(taskId)?.task.status !== "cancelled";
              });
              if (hasMore !== true) {
                liveQuery.unprovenInit = startsReport ? message : undefined;
                if (buffered !== undefined) {
                  yield* replaceWakeBuffer(
                    liveQuery.nativeThreadId,
                    buffered,
                    // A turn that follows the init still needs its limits.
                    startsReport
                      ? buffered.filter((entry) => entry.type === "rate_limit_event")
                      : [],
                    new Set(),
                  );
                }
                return;
              }
            }
            const init = liveQuery.unprovenInit;
            if (
              init !== undefined &&
              (isClaudeRootTurnFrame(message) || message.type === "result")
            ) {
              liveQuery.unprovenInit = undefined;
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message: init,
              });
            }
            yield* applyWorkflowProgressWithoutTurn(message);
            // Buffer wake evidence before clearing the task from the roster.
            if (message.type === "system" && message.subtype === "task_notification") {
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const settled = settledTurnByNativeThread.get(liveQuery.nativeThreadId);
              const hasBufferedStart =
                (yield* Ref.get(wakeBuffers))
                  .get(liveQuery.nativeThreadId)
                  ?.messages.some(
                    (entry) =>
                      entry.type === "system" &&
                      entry.subtype === "task_started" &&
                      entry.task_id === message.task_id,
                  ) ?? false;
              const canApplyOutcome =
                subagentStopOutcomes.has(message.task_id) ||
                (!hasBufferedStart && registered?.task.workflow === undefined);
              if (registered !== undefined && settled !== undefined && canApplyOutcome) {
                yield* discardBufferedSubagentStarts(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  message,
                );
                yield* updateClaudeSubagentNode({
                  context: settled,
                  taskId: message.task_id,
                  ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                  workflowFrame: message,
                  nativeOutcome: message,
                  result: claudeNotificationResult(message.summary, registered.task.title),
                  status: claudeTaskOutcome(message.status),
                  onlyIfRunningInRun: registered.task.runId,
                });
              }
            } else {
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: null,
              });
              yield* bufferWakeMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                source: liveQuery.query,
                message,
              });
            }
            return;
          }
          if (message.type === "stream_event") {
            if (
              !message.parent_tool_use_id &&
              (context.unansweredRequestWatch !== undefined ||
                context.unansweredRequestSince !== undefined ||
                reportedStartupPhase !== undefined) &&
              context === (yield* Ref.get(activeTurn))
            ) {
              context.unansweredRequestSince = undefined;
              if (context.unansweredRequestWatch !== undefined) {
                yield* clearUnansweredRequestWatch(context);
              }
              if (reportedStartupPhase !== undefined) yield* reportStartupPhase(undefined);
            }
          } else if (context === (yield* Ref.get(activeTurn))) {
            // The next tool round's request carries every notice held so far.
            if (
              message.type === "user" &&
              message.parent_tool_use_id == null &&
              claudeToolResultBlocksFromUserMessage(message).length > 0
            ) {
              context.owesSubagentWake = false;
              if (message.uuid !== undefined && input.replayed !== true) {
                context.resumableEntryUuid = message.uuid;
              }
              const held = heldTurnNotificationsByNativeThread.get(liveQuery.nativeThreadId);
              if (held !== undefined) {
                for (const [taskId, entry] of held) {
                  if (entry.providerTurnId === context.providerTurnId) held.delete(taskId);
                }
                if (held.size === 0)
                  heldTurnNotificationsByNativeThread.delete(liveQuery.nativeThreadId);
              }
            }
            // A wake's tool call can start before this turn's prompt reaches Claude and end after.
            // Its result or block joins the buffered call, or the wake's run would replay the call
            // as failed and this turn would take the block.
            const endedCallIds =
              message.type === "system" && message.subtype === "permission_denied"
                ? [message.tool_use_id]
                : message.type === "user" && message.parent_tool_use_id == null
                  ? claudeToolResultBlocksFromUserMessage(message).map((block) => block.tool_use_id)
                  : [];
            if (endedCallIds.length > 0 && !bufferedWakeSources.has(message)) {
              const buffered = (yield* Ref.get(wakeBuffers)).get(liveQuery.nativeThreadId);
              if (
                buffered?.messages.some((entry) =>
                  claudeToolUseBlocksFromAssistantMessage(entry).some((toolUse) =>
                    endedCallIds.includes(toolUse.id),
                  ),
                )
              ) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  source: liveQuery.query,
                  message,
                });
                return;
              }
            }
            const lifecycle = claudePromptLifecycle(message);
            if (
              (message.type === "system" &&
                message.subtype === "status" &&
                message.status === "requesting") ||
              (lifecycle?.state === "started" && lifecycle.uuid === context.promptUuid)
            ) {
              // The first request can take seconds after startup. Show normal turn activity while it runs.
              if (reportedStartupPhase !== undefined) yield* reportStartupPhase(undefined);
              const since = yield* DateTime.now;
              context.unansweredRequestSince = since;
              const previousWatch = context.unansweredRequestWatch;
              // Only the wait is interruptible: a fired failure runs on its own fiber.
              context.unansweredRequestWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
                Effect.andThen(
                  failUnansweredRequest(context, since).pipe(Effect.forkIn(sessionScope)),
                ),
                Effect.forkIn(sessionScope),
              );
              if (previousWatch !== undefined) yield* Fiber.interrupt(previousWatch);
              // A turn that settled meanwhile already cleared its watch, so drop the new one too.
              if ((yield* Ref.get(activeTurn)) !== context) {
                yield* clearUnansweredRequestWatch(context);
              }
            } else if (
              // Background tasks from earlier turns keep streaming while the root request hangs.
              // Only the root starts depth-1 tasks, so such a start (a forked skill) is this turn's.
              Reflect.get(message, "parent_tool_use_id") == null &&
              !(
                message.type === "system" &&
                message.subtype.startsWith("task_") &&
                !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
              )
            ) {
              context.unansweredRequestSince = undefined;
              if (context.unansweredRequestWatch !== undefined) {
                yield* clearUnansweredRequestWatch(context);
              }
              if (reportedStartupPhase !== undefined) yield* reportStartupPhase(undefined);
            }
          }
          const focusedPlugin =
            message.type === "system" ? claudeFocusRequestedPanePlugin(message) : null;
          if (focusedPlugin !== null && context === (yield* Ref.get(activeTurn))) {
            yield* Effect.logWarning("orchestration-v2.claude-mod-pane-focus-unsupported", {
              providerTurnId: context.providerTurnId,
              plugin: focusedPlugin,
            });
            yield* markQueryStopping(liveQuery);
            yield* finalizeActiveTurn({
              context,
              status: "failed",
              completedAt: yield* DateTime.now,
              failure: makeProviderFailure({
                class: "provider_error",
                code: "claude_mod_ui_unsupported",
                message: `The Claude Code mod "${focusedPlugin}" is waiting for input in its terminal pane, which T3 Code cannot show. Disable the mod for sessions run from T3 Code, or run the task in the Claude Code terminal.`,
              }),
            });
            // Closing ends the CLI process and abandons the held tool call
            // without answering it. Not interrupt: the held CLI may never ack it.
            yield* liveQuery.query.close.pipe(Effect.ignore);
            return;
          }
          const stopHookFeedback =
            message.type === "user" ? claudeStopHookFeedback(message) : undefined;
          if (
            message.type === "user" &&
            stopHookFeedback !== undefined &&
            nextClaudeGoal(
              goalsByNativeThread.get(liveQuery.nativeThreadId) ?? null,
              message,
              yield* DateTime.now,
            ) === undefined
          ) {
            const now = yield* DateTime.now;
            // Claude ended its native turn on this reply; the run continues only for the hook.
            const answer = context.assistant.lastReply;
            if (answer !== null) {
              yield* publishAssistantArtifacts({
                context,
                ...answer,
                createdAt: answer.startedAt,
                status: "completed",
                completedAt: now,
                finalAnswer: true,
              });
            }
            const nativeItemId =
              message.uuid ?? `stop-hook:${context.providerTurnId}:${context.itemOrdinals.size}`;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: message.uuid === undefined ? "weak" : "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "notification",
                status: "completed",
                title: "Stop hook asked Claude to continue",
                source: { kind: "system" },
                outcome: "updated",
                summary: "Stop hook asked Claude to continue",
                detail: stopHookFeedback.trim(),
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
          }
          if (message.type !== "stream_event") {
            yield* trackClaudeGoal({ nativeThreadId: liveQuery.nativeThreadId, context, message });
            if (
              message.type === "system" &&
              message.subtype === "notification" &&
              message.key === "fast-mode-overage-rejected" &&
              message.text
            ) {
              context.fastModeRefusal = message.text;
            }
          }

          if (message.type === "stream_event" && !message.parent_tool_use_id) {
            const event = message.event;
            const reasoning = context.reasoning;
            if (event.type === "message_start") {
              if (input.replayed !== true) {
                yield* clearPinnedConversationHead(context);
              }
              reasoning.messageId = event.message.id;
              reasoning.streamBlocks.clear();
              context.assistant.streamBlocks.clear();
              context.streamToolBlocks.clear();
              const abandoned = [...context.toolCalls.values()].filter((c) => c.streamed);
              if (abandoned.length > 0) {
                yield* endToolCalls({
                  context,
                  toolCalls: abandoned,
                  status: "failed",
                  completedAt: yield* DateTime.now,
                });
                for (const c of abandoned) context.toolCalls.delete(c.nativeItemId);
              }
              const usage: ClaudeMessageUsage = event.message.usage ?? {};
              context.streamUsage = { messageId: event.message.id, usage };
              yield* emitContextUsage(context, usage, true);
            } else if (event.type === "message_stop") {
              if (reasoning.messageId !== null) {
                context.assistant.abandonedMessageIds.add(reasoning.messageId);
                reasoning.messageId = null;
                yield* stopBatchForSteers(context);
                yield* scheduleSteerBackgroundMoves(context, liveQuery);
              }
            } else if (event.type === "message_delta") {
              const usage: typeof event.usage | null | undefined = event.usage;
              const stream = context.streamUsage;
              if (stream?.usage && usage != null) {
                stream.usage = mergeClaudeStreamUsage(stream.usage, usage);
                yield* emitContextUsage(context, stream.usage);
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "thinking" &&
              reasoning.messageId !== null
            ) {
              const index = reasoning.nextBlockIndex.get(reasoning.messageId) ?? 0;
              reasoning.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:thinking:${index}`;
              reasoning.streamBlocks.set(event.index, itemId);
              yield* ensureReasoningBlock(context, itemId);
              yield* reasoningDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.thinking,
              });
            } else if (
              event.type === "content_block_delta" &&
              event.delta.type === "thinking_delta"
            ) {
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* reasoningDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.thinking,
                });
              }
            } else if (
              event.type === "content_block_start" &&
              event.content_block.type === "text" &&
              reasoning.messageId !== null
            ) {
              const assistant = context.assistant;
              const index = assistant.nextBlockIndex.get(reasoning.messageId) ?? 0;
              assistant.nextBlockIndex.set(reasoning.messageId, index + 1);
              const itemId = `${reasoning.messageId}:text:${index}`;
              assistant.streamBlocks.set(event.index, itemId);
              assistant.lastReply = null;
              assistant.streamItems.set(itemId, {
                startedAt: yield* DateTime.now,
                status: "completed",
                text: null,
              });
              yield* resolveItemOrdinal(context, itemId);
              yield* assistantDeltas.append({
                turnId: context.nativeTurnId,
                itemId,
                delta: event.content_block.text,
              });
            } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
              const itemId = context.assistant.streamBlocks.get(event.index);
              // The retry replaces the abandoned text only once it shows its own.
              if (
                context.assistant.abandonedMessageIds.size > 0 &&
                reasoning.messageId !== null &&
                event.delta.text.trim().length > 0
              ) {
                yield* withdrawAbandonedText(context, reasoning.messageId);
              }
              if (itemId !== undefined) {
                yield* assistantDeltas.append({
                  turnId: context.nativeTurnId,
                  itemId,
                  delta: event.delta.text,
                  onlyFirstSnapshot: context.input.responseStreamingMode === "turn",
                });
              }
            } else if (
              event.type === "content_block_start" &&
              (event.content_block.type === "tool_use" ||
                event.content_block.type === "server_tool_use" ||
                event.content_block.type === "mcp_tool_use")
            ) {
              const toolName = event.content_block.name;
              if (toolName !== "Agent" && toolName !== "TodoWrite") {
                context.streamToolBlocks.set(event.index, {
                  nativeItemId: event.content_block.id,
                  toolName,
                  partialJson: "",
                });
                yield* ensureToolCallStarted({
                  context,
                  nativeItemId: event.content_block.id,
                  toolName,
                  toolInput: claudeNativeToolInputFromUnknown(event.content_block.input),
                  parentToolUseId: null,
                  streamed: true,
                });
              }
            } else if (
              event.type === "content_block_delta" &&
              event.delta.type === "input_json_delta"
            ) {
              const block = context.streamToolBlocks.get(event.index);
              if (block !== undefined) {
                const chunk = event.delta.partial_json;
                block.partialJson += chunk;
                const fields = chunk.includes('"')
                  ? extractStreamedToolField(block.partialJson)
                  : null;
                if (fields !== null) {
                  context.streamToolBlocks.delete(event.index);
                  yield* ensureToolCallStarted({
                    context,
                    nativeItemId: block.nativeItemId,
                    toolName: block.toolName,
                    toolInput: claudeNativeToolInputFromRecord(fields),
                    parentToolUseId: null,
                    streamed: true,
                  });
                } else if (block.partialJson.length >= STREAMED_TOOL_JSON_SCAN_LIMIT) {
                  context.streamToolBlocks.delete(event.index);
                }
              }
            } else if (event.type === "content_block_stop") {
              context.streamToolBlocks.delete(event.index);
              const itemId = reasoning.streamBlocks.get(event.index);
              if (itemId !== undefined) {
                yield* reasoningDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId,
                  emitEmpty: false,
                });
                reasoning.streamBlocks.delete(event.index);
              }
              const textItemId = context.assistant.streamBlocks.get(event.index);
              const textItem =
                textItemId === undefined
                  ? undefined
                  : context.assistant.streamItems.get(textItemId);
              if (textItemId !== undefined && textItem !== undefined) {
                textItem.text = yield* assistantDeltas.complete({
                  turnId: context.nativeTurnId,
                  itemId: textItemId,
                  emitEmpty: false,
                });
                context.assistant.streamBlocks.delete(event.index);
              }
            }
            return;
          }
          // A steer's aborted_streaming result keeps its cut-off text; only a retry inside one request is abandoned.
          if (message.type === "result") context.assistant.abandonedMessageIds.clear();
          // Snapshot text the stream did not deliver, once any of it streamed.
          const unstreamedSnapshotText: Array<string> = [];
          let streamedSnapshotReply: NonNullable<
            ActiveClaudeTurnContext["assistant"]["lastReply"]
          > | null = null;
          if (
            message.type === "assistant" &&
            !message.parent_tool_use_id &&
            !context.reasoning.snapshots.has(message.uuid)
          ) {
            context.reasoning.snapshots.add(message.uuid);
            // Claude's non-streaming fallback answers with no stream events after the last attempt;
            // only a snapshot with text replaces the abandoned text, not a thinking or tool block.
            if (
              message.message.model !== "<synthetic>" &&
              message.message.content.some(
                (block) => block.type === "text" && block.text.trim() !== "",
              )
            ) {
              yield* withdrawAbandonedText(context, message.message.id);
            }
            // The SDK snapshots each completed block; count thinking blocks separately to preserve streamed ids.
            for (const block of message.message.content) {
              if (block.type === "text") {
                const assistant = context.assistant;
                const index = assistant.snapshotBlockIndex.get(message.message.id) ?? 0;
                assistant.snapshotBlockIndex.set(message.message.id, index + 1);
                const itemId = `${message.message.id}:text:${index}`;
                const streamed = assistant.streamItems.get(itemId);
                if (streamed === undefined) {
                  unstreamedSnapshotText.push(block.text);
                } else {
                  const text =
                    streamed.text !== null && (!block.text || block.text === streamed.text)
                      ? streamed.text
                      : yield* assistantDeltas.complete({
                          turnId: context.nativeTurnId,
                          itemId,
                          ...(block.text ? { finalText: block.text } : {}),
                          emitEmpty: false,
                        });
                  streamed.text = text;
                  if (text.length > 0) {
                    streamedSnapshotReply = {
                      nativeItemId: itemId,
                      text,
                      startedAt: streamed.startedAt,
                    };
                  }
                }
              }
              if (block.type !== "thinking") {
                const update = context.reasoning.lastThinking;
                context.reasoning.lastThinking = null;
                if (
                  block.type === "tool_use" &&
                  update !== null &&
                  update.text.trim() !== "" &&
                  update.messageId === message.message.id &&
                  update.followsThinking &&
                  claudeWritesUpdatesAsThinking(message.message.model)
                ) {
                  yield* emitAssistantTextArtifacts({
                    context,
                    nativeItemId: update.itemId,
                    text: update.text,
                  });
                }
                continue;
              }
              const index = context.reasoning.snapshotBlockIndex.get(message.message.id) ?? 0;
              context.reasoning.snapshotBlockIndex.set(message.message.id, index + 1);
              const itemId = `${message.message.id}:thinking:${index}`;
              yield* ensureReasoningBlock(context, itemId);
              const finalText = block.thinking || context.reasoning.blocks.get(itemId)?.text;
              const completedText = yield* reasoningDeltas.complete({
                turnId: context.nativeTurnId,
                itemId,
                ...(finalText ? { finalText } : {}),
                emitEmpty: false,
              });
              const previous = context.reasoning.lastThinking;
              // Empty thinking from default display still precedes a pre-tool update.
              context.reasoning.lastThinking = {
                messageId: message.message.id,
                itemId,
                text: completedText,
                followsThinking: previous !== null && previous.messageId === message.message.id,
              };
            }
            // A repeated snapshot frame must not re-emit streamed text under its uuid.
            if (streamedSnapshotReply !== null && unstreamedSnapshotText.join("").length === 0) {
              context.assistant.emittedNativeItemIds.add(message.uuid);
            }
          }

          if (message.type === "result") {
            context.resumableEntryUuid = null;
          } else if (
            message.type === "conversation_reset" ||
            (message.type === "system" && message.subtype === "compact_boundary")
          ) {
            context.resumableEntryUuid = undefined;
          } else if (
            context.resumableEntryUuid === undefined &&
            input.replayed !== true &&
            message.uuid !== undefined &&
            isClaudeLocalCommandEcho(message) &&
            field(field(message, "local_command_run"), "command") === "compact"
          ) {
            // A finished /compact ends on its echoed output, not an assistant message. Resuming there
            // keeps the summary and the messages Claude preserved.
            context.nativeMessageCursor = message.uuid;
            context.resumableEntryUuid = message.uuid;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.parent_tool_use_id === null) {
              // CLI notices and API errors arrive as assistant messages from "<synthetic>".
              if (message.message.model && message.message.model !== "<synthetic>") {
                context.rootModels.add(message.message.model);
                context.fastModeReplySpeed = message.message.usage?.speed ?? null;
                if (context.fastModeReplySpeed === "fast") {
                  context.fastModeRefusal = undefined;
                  announcedFastModeNotices.delete(liveQuery.nativeThreadId);
                }
                context.executedModel = resolveClaudeReportedModelSlug(
                  modelCatalog,
                  message.message.model,
                );
              }
              // Subagent uuids exist only in the sidechain transcript, so resume and fork cannot target them.
              if (
                !liveQuery.resumesAtThinking &&
                message.message.content.length > 0 &&
                message.message.content.every(
                  (block) => block.type === "thinking" || block.type === "redacted_thinking",
                )
              ) {
                // Claude stores steers it answers together under the last uuid. A steer read before
                // the result is an attachment, which Claude cannot resume at.
                if (context.resumableEntryUuid === null) {
                  context.resumableEntryUuid = claudeEchoedPromptUuids(message)
                    .filter((uuid) => context.steerUuids.has(uuid))
                    .at(-1);
                }
                context.nativeMessageCursor = context.resumableEntryUuid ?? message.uuid;
              } else {
                context.nativeMessageCursor = message.uuid;
                context.resumableEntryUuid = message.uuid;
              }
              yield* clearPinnedConversationHead(context);
              context.latestAssistantRateLimit =
                message.error === "rate_limit" ? { type: null, resetAt: null } : null;
              if (message.error === "rate_limit" && isClaudeBlockedAssistantRateLimit(message)) {
                const info = message.api_error_params.rate_limit_info;
                const overageAllowed =
                  info.overageStatus === "allowed" ||
                  info.overageStatus === "allowed_warning" ||
                  info.isUsingOverage === true ||
                  info.overageInUse === true;
                if (isClaudeNonResettingRateLimit(info)) context.latestAssistantRateLimit = null;
                else if (!overageAllowed) {
                  context.latestAssistantRateLimit = {
                    type: typeof info.rateLimitType === "string" ? info.rateLimitType : "unknown",
                    resetAt: claudeUsageLimitResetAt(info.resetsAt),
                  };
                }
              }
              if (message.error === "authentication_failed") {
                const usesOAuthToken = yield* (
                  liveQuery.query.usesOAuthToken ?? Effect.succeed(false)
                );
                context.authenticationFailureMessage = usesOAuthToken
                  ? "Claude could not authenticate with `CLAUDE_CODE_OAUTH_TOKEN`, and signing in won't replace it. Update or remove it where you set it (provider environment, `settings.json` or `--settings`), then start a new thread. For managed settings, contact your administrator."
                  : claudeSignedOutMessage({
                      configDir: adapterOptions.environment.CLAUDE_CONFIG_DIR,
                      cwd: path.resolve(context.input.runtimePolicy.cwd ?? "."),
                    });
              }
            }
          }

          if (
            message.type === "system" &&
            message.subtype === "status" &&
            (message.compact_result !== undefined ||
              (message.status === null && message.permissionMode === undefined))
          ) {
            // The CLI reports a compaction it aborted for our interrupt as failed.
            const failed =
              message.compact_result === "failed" &&
              !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            if (message.compact_result !== undefined) {
              context.compactionFailure = failed ? { message: message.compact_error } : null;
            }
            if (context.compaction?.status === "running") {
              const now = yield* DateTime.now;
              context.compaction = {
                ...context.compaction,
                status:
                  message.compact_result === "success"
                    ? "completed"
                    : failed
                      ? "failed"
                      : "interrupted",
                title:
                  message.compact_result === "success"
                    ? "Context compacted"
                    : failed
                      ? "Context compaction failed"
                      : "Context compaction stopped",
                ...(failed && message.compact_error ? { summary: message.compact_error } : {}),
                completedAt: now,
                updatedAt: now,
              };
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: context.compaction,
              });
              if (message.compact_result !== "success") {
                context.compaction = null;
                const budget = pdfBudgets.get(context.nativeThreadId);
                if (budget !== undefined) budget.compacting = null;
              }
            }
          }

          // Every trigger discards the conversation, so reset whatever the trigger is.
          if (message.type === "conversation_reset") {
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            context.compactionTokens = 0;
            yield* emitContextUsage(context, 0);
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "compact_boundary" ||
              (message.subtype === "status" && message.status === "compacting"))
          ) {
            if (message.subtype === "status" && context.compaction?.status === "running") return;
            // Native compaction owns this turn, even if it finishes before the watcher catches up.
            yield* Deferred.succeed(context.canPrepareCompaction, false);
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            const compaction =
              (message.subtype === "compact_boundary" ? context.compaction : null) ??
              ({
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "compaction",
                driver: CLAUDE_PROVIDER,
                status: "running",
                title: "Compacting context",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              } satisfies OrchestrationV2TurnItem);
            if (message.subtype === "status") {
              const budget = pdfBudgets.get(context.nativeThreadId);
              // Offers made while compaction runs are outside the history it
              // removes. Pending reservations must survive its boundary too.
              if (budget !== undefined) budget.compacting = { ...budget.committed };
              context.compaction = compaction;
              yield* emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: compaction,
              });
              return;
            }
            // A failed or interrupted attempt leaves the retained context in place.
            adoptedCompactions.delete(context.nativeThreadId);
            const budget = pdfBudgets.get(context.nativeThreadId);
            if (budget !== undefined) {
              // Aggregate persisted usage cannot identify attachments in a
              // preserved segment. Retain it conservatively on partial compacts.
              if (
                message.compact_metadata.preserved_segment === undefined &&
                message.compact_metadata.preserved_messages === undefined
              ) {
                const compacted = budget.compacting ?? { ...budget.committed };
                budget.committed.pages -= compacted.pages;
                budget.committed.bytes -= compacted.bytes;
              }
              budget.compacting = null;
              yield* persistAttachmentBudget(context.nativeThreadId);
            }
            deliveredAppContext.set(context.nativeThreadId, new Map());
            context.appContextOffered = undefined;
            if (input.replayed !== true) yield* clearPinnedConversationHead(context);
            if (context.streamUsage !== null) context.streamUsage.usage = null;
            const postTokens = message.compact_metadata.post_tokens;
            const afterTokenCount =
              typeof postTokens === "number" && Number.isFinite(postTokens) && postTokens > 0
                ? Math.round(postTokens)
                : undefined;
            context.compactionTokens = afterTokenCount;
            if (afterTokenCount !== undefined) yield* emitContextUsage(context, afterTokenCount);
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...compaction,
                status: "completed",
                title: "Context compacted",
                completedAt: compaction.completedAt ?? now,
                updatedAt: now,
                ...(message.compact_metadata.pre_tokens === undefined
                  ? {}
                  : { beforeTokenCount: message.compact_metadata.pre_tokens }),
                ...(afterTokenCount === undefined ? {} : { afterTokenCount }),
              },
            });
            context.compaction = null;
            return;
          }

          if (message.type === "system" && message.subtype === "permission_denied") {
            const notice = claudeBlockedCallNotice(message);
            const nativeItemId =
              context.blockedToolCalls.get(notice)?.nativeItemId ??
              `permission-denied:${message.tool_use_id}`;
            context.blockedToolCalls.set(notice, {
              nativeItemId,
              batch: context.unresolvedToolUseBatches.get(message.tool_use_id),
              stands: true,
            });
            // Quiet until the turn ends on it.
            yield* emitSystemNotice(context, nativeItemId, notice, { level: "info" });
            return;
          }

          if (
            message.type === "system" &&
            (message.subtype === "model_refusal_fallback" ||
              (message.subtype === "informational" && message.level !== "info"))
          ) {
            const switched =
              input.replayed === true
                ? undefined
                : message.subtype === "model_refusal_fallback"
                  ? message.scope === "local"
                    ? undefined
                    : { from: message.original_model, to: message.fallback_model }
                  : Option.match(decodeClaudeModelRestriction(message), {
                      onNone: () => undefined,
                      onSome: ({ model_restriction: restriction }) => ({
                        from: restriction.requested_model,
                        to: restriction.effective_model,
                      }),
                    });
            if (switched !== undefined) {
              const slug = (id: string) =>
                resolveClaudeReportedModelSlug(modelCatalog, id.trim().replace(/\[1m\]$/i, ""));
              const from = slug(switched.from);
              const to = slug(switched.to);
              const selection = context.input.modelSelection;
              if (from && to && from !== to && from === slug(liveQuery.selection.apiModelId)) {
                // The CLI switched but kept its effort and settings: the next turn applies the thread's.
                liveQuery.selection = {
                  ...compileClaudeModelSelection(
                    { ...selection, model: to },
                    yield* routedCatalogFor(liveQuery),
                  ),
                  queryIdentity: "",
                };
                autoCompactThresholds.delete(liveQuery.nativeThreadId);
                autoCompactThresholdReads.delete(context);
                yield* emitProviderEvent({
                  type: "thread_model_selection.updated",
                  driver: CLAUDE_PROVIDER,
                  threadId: context.input.threadId,
                  instanceId: selection.instanceId,
                  modelChange: { from, to },
                  changes: [],
                });
              }
            }
            context.assistant.noticeTexts.add(message.content);
            // A Stop hook's systemMessage arrives as a passive notice after every turn.
            // Warnings and notices that prevent continuation explain a blocked turn.
            if (
              message.subtype === "informational" &&
              message.level === "notice" &&
              message.content.startsWith("Stop says: ") &&
              message.prevent_continuation !== true
            ) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeItemId = message.uuid;
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                id: idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId,
                }),
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                nativeItemRef: {
                  driver: CLAUDE_PROVIDER,
                  nativeId: nativeItemId,
                  strength: "strong",
                },
                parentItemId: null,
                ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                type: "system_notice",
                status: "completed",
                title: message.content,
                message: message.content,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            });
            return;
          }

          if (message.type === "system" && message.subtype === "api_retry") {
            const updatedAt = yield* DateTime.now;
            const previous = (yield* Ref.get(providerRetries)).get(context.providerTurnId);
            const retry: OrchestrationV2ProviderRetry = {
              attempt: Math.max(1, Math.trunc(message.attempt)),
              maxAttempts: Math.max(1, Math.trunc(message.max_retries)),
              retryDelayMs: Math.max(0, Math.trunc(message.retry_delay_ms)),
            };
            const failure = providerFailureFromApiRetry(message);
            const itemOrdinal =
              previous?.itemOrdinal ??
              (yield* resolveItemOrdinal(context, `terminal-failure:${context.providerTurnId}`));
            // Only the wait is interruptible: a fired failure runs on its own fiber.
            const expiryWatch = yield* Effect.sleep(PROVIDER_RETRY_BUDGET_MS).pipe(
              Effect.andThen(
                failExpiredProviderRetry(context, updatedAt).pipe(Effect.forkIn(sessionScope)),
              ),
              Effect.forkIn(sessionScope),
            );
            if (previous !== undefined) yield* Fiber.interrupt(previous.expiryWatch);
            const state: ActiveClaudeProviderRetry = {
              retry,
              failure,
              startedAt: previous?.startedAt ?? updatedAt,
              lastAttemptAt: updatedAt,
              expiryWatch,
              itemOrdinal,
            };
            yield* Ref.update(providerRetries, (current) => {
              const updated = new Map(current);
              updated.set(context.providerTurnId, state);
              return updated;
            });
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: makeProviderRetryTurnItem({
                driver: CLAUDE_PROVIDER,
                threadId: context.input.threadId,
                runId: context.input.runId,
                nodeId: context.input.rootNodeId,
                providerThreadId: context.input.providerThread.id,
                providerTurnId: context.providerTurnId,
                itemOrdinal,
                failure,
                retry,
                status: "running",
                startedAt: state.startedAt,
                updatedAt,
              }),
            });
            return;
          }

          if (message.type === "assistant" && input.replayed !== true) {
            if (message.message.model !== "<synthetic>") {
              const now = yield* DateTime.now;
              yield* completeProviderRetry(context, now);
            }
            // CLI-generated <synthetic> frames report zero usage, not context usage.
            if (
              message.parent_tool_use_id === null &&
              message.message.usage != null &&
              message.message.model !== "<synthetic>"
            ) {
              const snapshotUsage = message.message.usage;
              const stream = context.streamUsage;
              if (stream === null || stream.messageId !== message.message.id) {
                const requestedAt = answerRequestedAt.get(message);
                context.streamUsage = {
                  messageId: message.message.id,
                  usage: snapshotUsage,
                  ...(requestedAt === undefined ? {} : { requestedAt }),
                };
                yield* emitContextUsage(context, snapshotUsage);
              } else if (
                stream.usage !== null &&
                claudeMessageInputTokens(stream.usage) <= 0 &&
                claudeMessageInputTokens(snapshotUsage) > 0
              ) {
                stream.usage = {
                  ...snapshotUsage,
                  output_tokens: Math.max(
                    optionalClaudeUsageTokenCount(snapshotUsage.output_tokens) ?? 0,
                    optionalClaudeUsageTokenCount(stream.usage.output_tokens) ?? 0,
                  ),
                };
                yield* emitContextUsage(context, stream.usage);
              }
            }
            const parentToolUseId = message.parent_tool_use_id;
            const snapshotModel =
              typeof message.message.model === "string" ? message.message.model.trim() : "";
            // "<synthetic>" identifies CLI notices, not the subagent model.
            const model =
              snapshotModel.length === 0 || snapshotModel === "<synthetic>"
                ? undefined
                : canonicalClaudeSubagentModel(modelCatalog, snapshotModel);
            if (parentToolUseId !== null && model !== undefined) {
              const subagent = yield* resolveSubagentByToolUseId(context, parentToolUseId);
              if (subagent === undefined) {
                rememberPendingClaudeSubagentLaunch(
                  pendingSubagentLaunchesByToolUseId,
                  parentToolUseId,
                  { model },
                );
              } else if (subagent.task.status === "running" && subagent.task.model !== model) {
                yield* updateClaudeSubagentNode({
                  context,
                  taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                  toolUseId: parentToolUseId,
                  model,
                  status: subagent.task.status,
                });
              }
            }
          }

          const frameParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (
            frameParentToolUseId !== null &&
            (yield* resolveSubagentByToolUseId(context, frameParentToolUseId)) === undefined
          ) {
            const droppedToolUseId = yield* Ref.modify(
              pendingSubagentFramesByToolUseId,
              (current) => {
                const frames = current.get(frameParentToolUseId) ?? [];
                if (frames.length >= PENDING_CLAUDE_SUBAGENT_FRAME_CAP) {
                  return [frameParentToolUseId, current] as const;
                }
                const next = new Map(current).set(frameParentToolUseId, [...frames, message]);
                const oldest = next.keys().next();
                if (next.size > PENDING_CLAUDE_SUBAGENT_CAP && !oldest.done) {
                  next.delete(oldest.value);
                  return [oldest.value, next] as const;
                }
                return [null, next] as const;
              },
            );
            if (droppedToolUseId !== null) {
              yield* Effect.logWarning("orchestration-v2.claude-subagent-frames-dropped", {
                providerTurnId: context.providerTurnId,
                parentToolUseId: droppedToolUseId,
              });
            }
            return;
          }

          if (isClaudeBackgroundTasksChangedMessage(message)) {
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            return;
          }

          if (message.type === "system" && message.subtype === "task_started") {
            if (isClaudeNonSubagentTask(message)) {
              const tailedCall =
                message.tool_use_id === undefined
                  ? undefined
                  : findToolCall(context, message.tool_use_id);
              if (tailedCall !== undefined && message.is_backgrounded === true) {
                tailedCall.backgrounded = true;
              }
              if (
                liveQuery.taskOutputRoot !== undefined &&
                message.task_type === "local_bash" &&
                // Older Claude Code builds omit the flag on foreground calls.
                message.is_backgrounded !== true &&
                tailedCall?.classification.itemType === "command_execution" &&
                !taskOutputTails.has(tailedCall.nativeItemId)
              ) {
                const itemId = idAllocator.derive.turnItemFromProviderItem({
                  driver: CLAUDE_PROVIDER,
                  nativeItemId: tailedCall.nativeItemId,
                });
                const stop = yield* Deferred.make<void>();
                const fiber = yield* tailClaudeTaskOutput({
                  root: liveQuery.taskOutputRoot,
                  projectDir: liveQuery.taskOutputProjectDir,
                  fallbackRoots: liveQuery.fallbackTaskOutputRoots,
                  sessionId: message.session_id,
                  taskId: message.task_id,
                  stop,
                  onChunk: (chunk) =>
                    emitProviderEvent({
                      type: "command_output.delta",
                      driver: CLAUDE_PROVIDER,
                      threadId: tailedCall.threadId,
                      itemId,
                      chunk,
                    }),
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.forkIn(sessionScope),
                );
                taskOutputTails.set(tailedCall.nativeItemId, { fiber, stop });
              }
              context.ignoredTaskIds.add(message.task_id);
              yield* applyBackgroundTaskRosterMessage({
                nativeThreadId: liveQuery.nativeThreadId,
                message,
                activeContext: context,
              });
            } else {
              const launch =
                message.tool_use_id === undefined
                  ? undefined
                  : pendingSubagentLaunchesByToolUseId.get(message.tool_use_id);
              if (message.tool_use_id !== undefined) {
                pendingSubagentLaunchesByToolUseId.delete(message.tool_use_id);
              }
              const owner =
                launch?.ownerToolUseId === undefined
                  ? undefined
                  : yield* resolveSubagentByToolUseId(context, launch.ownerToolUseId);
              // Nested subagents default to their owner's model.
              const model = launch?.model ?? owner?.task.model ?? undefined;
              if (
                message.is_backgrounded === true &&
                !(yield* isNestedSubagentTask(message.task_id))
              ) {
                yield* Ref.update(backgroundedSubagentTaskIds, (current) =>
                  new Set(current).add(message.task_id),
                );
              } else if (message.is_backgrounded === false) {
                // A task that ended with no turn open is still listed when it resumes.
                yield* Ref.update(
                  backgroundedSubagentTaskIds,
                  (current) => new Set([...current].filter((id) => id !== message.task_id)),
                );
              }
              yield* recoverResumedClaudeSubagent({
                context,
                nativeThreadId: liveQuery.nativeThreadId,
                taskId: message.task_id,
                toolUseId: message.tool_use_id,
                title: message.description,
              });
              const isWorkflow =
                claudeTaskTypeFromSdkMessage(message) === CLAUDE_WORKFLOW_TASK_TYPE;
              const workflowName = isWorkflow ? text(field(message, "workflow_name")) : undefined;

              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.task_type === undefined ? {} : { nativeTaskType: message.task_type }),
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(message.prompt === undefined ? {} : { prompt: message.prompt }),
                ...(model === undefined ? {} : { model }),
                ...(launch?.effort === undefined ? {} : { effort: launch.effort }),
                ...(owner === undefined ? {} : { owner }),
                ...(isWorkflow
                  ? {
                      workflowFrame: message,
                      ...(workflowName === undefined ? {} : { workflowName }),
                    }
                  : {}),

                title: message.description,
                status: "running",
                reopen: true,
                ...(message.run_id === undefined ? {} : { nativeRunId: message.run_id }),
              });
              const forkedSkillToolUseId = claudeForkedSkillToolUseId(message);
              if (forkedSkillToolUseId !== undefined) {
                forkedSkillToolUseIdsByTaskId.set(message.task_id, forkedSkillToolUseId);
                yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
                  new Map(current).set(forkedSkillToolUseId, message.task_id),
                );
                const previous = forkedSkillTranscripts.get(forkedSkillToolUseId);
                if (previous !== undefined) yield* Fiber.interrupt(previous.fiber);
                const shownUuids = new Set<string>();
                const finish = yield* Deferred.make<void>();
                const fiber = yield* followForkedSkillTranscript(
                  context,
                  message.task_id,
                  shownUuids,
                  finish,
                ).pipe(Effect.forkIn(sessionScope));
                forkedSkillTranscripts.set(forkedSkillToolUseId, { fiber, shownUuids, finish });
              }
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (entry === undefined) return current;
                const replayIndex = entry.messages.indexOf(message);
                const messages = entry.messages.filter(
                  (buffered, index) =>
                    !(
                      (replayIndex === -1 || index < replayIndex) &&
                      buffered.type === "system" &&
                      (buffered.subtype === "task_started" ||
                        buffered.subtype === "task_notification") &&
                      buffered.task_id === message.task_id
                    ),
                );
                return messages.length === entry.messages.length
                  ? current
                  : new Map(current).set(liveQuery.nativeThreadId, { ...entry, messages });
              });
              yield* followSubagentTranscriptEffort(context, message.task_id);
            }
          }

          if (
            message.type === "system" &&
            (message.subtype as string) === "session_title_changed" &&
            "title" in message &&
            typeof message.title === "string"
          ) {
            context.nativeSessionTitle = normalizeClaudeSessionTitle(message.title);
          }

          if (
            message.type === "result" &&
            message.subtype === "success" &&
            !message.is_error &&
            message.local_command === "rename" &&
            context.nativeSessionTitle !== null
          ) {
            const title = context.nativeSessionTitle;
            context.nativeSessionTitle = null;
            // The native session already has this title; the next turn must not send it back.
            appliedSessionTitles.set(liveQuery.nativeThreadId, title);
            if (title !== context.input.appThread.title) {
              yield* emitProviderEvent({
                type: "app_thread.created",
                driver: CLAUDE_PROVIDER,
                appThread: { ...context.input.appThread, title },
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_progress") {
            const progress = message.description.trim();
            const isBackgroundTask = yield* hasPendingBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            const carriesWorkflowTelemetry = hasClaudeWorkflowSnapshot(message);
            const isWorkflowCoordinator =
              (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id)?.task.workflow !==
              undefined;
            if (
              (carriesWorkflowTelemetry || (progress.length > 0 && !isWorkflowCoordinator)) &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !isBackgroundTask
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                ...(progress.length === 0 ? {} : { progress }),
                workflowFrame: message,
                status: "running",
              });
            }
          }

          if (message.type === "system" && message.subtype === "task_notification") {
            const isRegistered = (yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id);
            // A task whose start is still held for the next wake drain has no
            // node to finish yet; hold its outcome behind that start, or the
            // drain replays the start alone and the task stays running.
            if (!isRegistered) {
              yield* Ref.update(wakeBuffers, (current) => {
                const entry = current.get(liveQuery.nativeThreadId);
                if (
                  entry === undefined ||
                  entry.messages.includes(message) ||
                  !entry.messages.some(
                    (buffered) =>
                      buffered.type === "system" &&
                      buffered.subtype === "task_started" &&
                      buffered.task_id === message.task_id,
                  )
                ) {
                  return current;
                }
                return new Map(current).set(liveQuery.nativeThreadId, {
                  ...entry,
                  messages: [...entry.messages, message],
                });
              });
            }
            if (!appliedSubagentOutcomes.has(message) && isRegistered) {
              yield* discardBufferedSubagentStarts(
                liveQuery.nativeThreadId,
                message.task_id,
                message,
              );
            }
            const wasBackgroundTask = yield* isKnownOpaqueBackgroundTaskOnNativeThread(
              liveQuery.nativeThreadId,
              message.task_id,
            );
            if (!isClaudeProviderContinuationTurn(context.input)) {
              if (wasBackgroundTask) {
                yield* recordWakeReport(
                  liveQuery.nativeThreadId,
                  message.task_id,
                  yield* opaqueTaskWakeReport(liveQuery.nativeThreadId, message),
                );
              } else if (
                !wasBackgroundTask &&
                (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
              ) {
                const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
                yield* recordWakeReport(liveQuery.nativeThreadId, message.task_id, {
                  kind: "subagent",
                  label: registered?.task.title ?? undefined,
                  outcome: claudeTaskOutcome(message.status),
                  childThreadId: registered?.childThreadId,
                });
              }
            }
            // A wake replays the notice that it answers.
            if (
              !bufferedWakeSources.has(message) &&
              (yield* Ref.get(backgroundedSubagentTaskIds)).has(message.task_id)
            )
              context.owesSubagentWake = true;
            yield* Ref.update(backgroundedSubagentTaskIds, (current) => {
              if (!current.has(message.task_id)) return current;
              const updated = new Set(current);
              updated.delete(message.task_id);
              return updated;
            });
            yield* applyBackgroundTaskRosterMessage({
              nativeThreadId: liveQuery.nativeThreadId,
              message,
              activeContext: context,
            });
            if (
              !wasBackgroundTask &&
              !context.ignoredTaskIds.has(message.task_id) &&
              !appliedSubagentOutcomes.has(message)
            ) {
              // A forked skill's summary is only its name; its last reply is the report.
              const registered = (yield* Ref.get(sessionSubagentsByTaskId)).get(message.task_id);
              const result = forkedSkillToolUseIdsByTaskId.delete(message.task_id)
                ? (registered?.lastAssistantText ?? undefined)
                : claudeNotificationResult(message.summary, registered?.task.title);
              yield* updateClaudeSubagentNode({
                context,
                taskId: message.task_id,
                ...(message.tool_use_id === undefined ? {} : { toolUseId: message.tool_use_id }),
                workflowFrame: message,
                nativeOutcome: message,
                ...(result === undefined ? {} : { result }),
                status:
                  message.status === "completed"
                    ? "completed"
                    : message.status === "stopped"
                      ? "cancelled"
                      : "failed",
              });
            }
            if (wasBackgroundTask) {
              yield* clearOpaqueBackgroundTaskReplayTombstone(
                liveQuery.nativeThreadId,
                message.task_id,
              );
            }
          }

          const toolPresentations = claudeToolPresentationsFromAssistantMessage(message);
          const toolUses = claudeToolUseBlocksFromAssistantMessage(message);
          for (const toolUse of toolUses) {
            if (message.type === "assistant" && parentToolUseIdFromSdkMessage(message) === null) {
              context.unresolvedToolUseBatches.set(toolUse.id, message.message.id);
            }
            const nativeToolInput = claudeNativeToolInputFromUnknown(toolUse.input);
            if (toolUse.name === "Agent") {
              rememberClaudeSubagentLaunch(
                modelCatalog,
                context,
                pendingSubagentLaunchesByToolUseId,
                toolUse.id,
                nativeToolInput,
                parentToolUseIdFromSdkMessage(message),
              );
              continue;
            }
            if (toolUse.name === "TodoWrite" && parentToolUseIdFromSdkMessage(message) === null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "todo_list",
                steps: claudeTodoSteps(nativeToolInput),
              }).pipe(Effect.orDie);
            }
            yield* ensureToolCallStarted({
              context,
              nativeItemId: toolUse.id,
              toolName: toolUse.name,
              toolInput: nativeToolInput,
              parentToolUseId: parentToolUseIdFromSdkMessage(message),
              presentation: toolPresentations.get(toolUse.id),
            });
            const heldPlan = heldProposedPlansByToolUseId.get(toolUse.id);
            if (heldPlan !== undefined) {
              heldProposedPlansByToolUseId.delete(toolUse.id);
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: toolUse.id,
                kind: "proposed_plan",
                markdown: heldPlan,
              }).pipe(Effect.orDie);
            }
          }

          if (
            context.pendingSteers.size > 0 &&
            (toolUses.length > 0 ||
              (message.type === "system" && message.subtype === "task_started"))
          ) {
            // A reply that was not streamed has no message_stop.
            yield* stopBatchForSteers(context);
            yield* scheduleSteerBackgroundMoves(context, liveQuery);
          }

          for (const { toolResult, output } of claudeToolResultEntriesFromMessage(message)) {
            // A foreground fork's stream opens with a placeholder result for its own launch call.
            if (parentToolUseIdFromSdkMessage(message) === toolResult.tool_use_id) continue;
            // A later call that worked means Claude carried on. A sibling from the blocked call's
            // own message was already sent when the block arrived.
            const batch = context.unresolvedToolUseBatches.get(toolResult.tool_use_id);
            const toolName = findToolCall(context, toolResult.tool_use_id)?.toolName ?? "";
            if (
              batch !== undefined &&
              // T3 declines a plan it captured to end the turn, but the plan is what the turn was for.
              (capturedPlanToolUseIds.delete(toolResult.tool_use_id) ||
                !isClaudeToolResultError(toolResult)) &&
              !CLAUDE_BOOKKEEPING_TOOL_NAMES.has(toolName)
            ) {
              passClaudeBlockedCalls(context, batch);
            }
            context.unresolvedToolUseBatches.delete(toolResult.tool_use_id);
            const subagent = yield* resolveSubagentByToolUseId(context, toolResult.tool_use_id);
            const runHandles = parseClaudeWorkflowRunHandles(claudeNativeToolOutputValue(output));
            if (subagent !== undefined && runHandles !== undefined) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                workflowRunHandles: runHandles,
                status: "running",
              });
            }
            // Resume tool results only acknowledge delivery; only Agent launch results may settle subagents.
            // Agent tool_uses project as subagent rows and never enter toolCalls.
            if (
              subagent !== undefined &&
              findToolCall(context, toolResult.tool_use_id) === undefined
            ) {
              if (!claudeToolResultSettlesSubagent(toolResult, output)) continue;
              const result = claudeSubagentResultText(output);
              yield* updateClaudeSubagentNode({
                context,
                taskId: subagent.task.nativeTaskRef?.nativeId ?? String(subagent.task.id),
                toolUseId: toolResult.tool_use_id,
                ...(result.length === 0 ? {} : { result }),
                status: context.skippedForSteer.has(toolResult.tool_use_id)
                  ? "cancelled"
                  : isClaudeToolResultError(toolResult)
                    ? "failed"
                    : "completed",
              });
              continue;
            }
            const forkedSkill =
              subagent !== undefined && output.type === "structured_tool_use_result"
                ? decodeClaudeForkedSkillResult(output.value)
                : Option.none();
            if (
              subagent !== undefined &&
              Option.isSome(forkedSkill) &&
              forkedSkill.value.agentId === subagent.task.nativeTaskRef?.nativeId
            ) {
              yield* updateClaudeSubagentNode({
                context,
                taskId: forkedSkill.value.agentId,
                toolUseId: toolResult.tool_use_id,
                result: forkedSkill.value.result,
                // The notification, when it came first, already settled the outcome.
                status:
                  subagent.task.status === "failed" || subagent.task.status === "cancelled"
                    ? subagent.task.status
                    : "completed",
              });
            }
            const parentToolUseId = parentToolUseIdFromSdkMessage(message);
            const toolCall =
              findToolCall(context, toolResult.tool_use_id) ??
              (yield* ensureToolCallStarted({
                context,
                nativeItemId: toolResult.tool_use_id,
                toolName: toolNameFromClaudeToolResult(toolResult),
                toolInput: EMPTY_CLAUDE_NATIVE_TOOL_INPUT,
                parentToolUseId,
              }));
            const appOutput =
              parentToolUseId === null &&
              toolCall.runId !== null &&
              !isClaudeToolResultError(toolResult)
                ? yield* captureClaudeMcpApp({ liveQuery, toolCall, output })
                : undefined;
            yield* settleToolCall({
              context,
              toolCall,
              registry: toolCallsFor(context, toolCall),
              message,
              toolResult,
              output:
                appOutput ??
                (toolCall.toolName.startsWith("mcp__") ? withoutForgedMcpApp(output) : output),
              completedAt: yield* DateTime.now,
            });
            if (
              toolCall.toolName === "Skill" &&
              parentToolUseId === null &&
              !isClaudeToolResultError(toolResult)
            ) {
              const skill = inputRecordValue(toolCall.input, "skill");
              if (typeof skill === "string" && hookSkills.has(skill.replace(/^\//u, "")))
                liveQuery.hasSkillHooks = true;
            }
            // Brief mode answers through this tool; the turn's closing text only refers to it.
            const sentMessage =
              toolCall.toolName === "SendUserMessage" &&
              parentToolUseId === null &&
              claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
              !isClaudeToolResultError(toolResult)
                ? inputRecordValue(toolCall.input, "message")
                : undefined;
            if (typeof sentMessage === "string" && sentMessage.trim() !== "") {
              const now = yield* DateTime.now;
              yield* publishAssistantArtifacts({
                context,
                nativeItemId: `${toolResult.tool_use_id}:message`,
                text: sentMessage,
                status: "completed",
                startedAt: now,
                completedAt: now,
                finalAnswer: true,
              });
            }
            // Subagents write to the session's shared task store, so their
            // task tools update the parent turn's list. Failed or never-run
            // calls changed nothing.
            if (
              claudeToolNonExecutionKind(message, toolResult.tool_use_id) === undefined &&
              !isClaudeToolResultError(toolResult) &&
              CLAUDE_TASK_TOOL_NAMES.has(toolCall.toolName)
            ) {
              const taskLists = yield* Ref.get(taskListsByNativeThread);
              const knownTaskList = taskLists.get(liveQuery.nativeThreadId);
              const outputValue = claudeNativeToolOutputValue(output);
              // A structured TaskList already supplies a snapshot. Anything else, including
              // a subagent's text-only TaskList, needs Claude's persisted list once;
              // afterward the cache also records an unavailable store.
              const storedTaskList =
                !taskLists.has(liveQuery.nativeThreadId) &&
                !(
                  toolCall.toolName === "TaskList" &&
                  Array.isArray(claudeTaskField(outputValue, "tasks"))
                )
                  ? yield* readClaudeTaskList({
                      environment: adapterOptions.environment,
                      cwd: context.input.runtimePolicy.cwd,
                      threadId: context.input.threadId,
                    }).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )
                  : undefined;
              const taskList =
                applyClaudeTaskTool(
                  knownTaskList ?? storedTaskList ?? new Map(),
                  toolCall.toolName,
                  claudeNativeToolInputValue(toolCall.input),
                  outputValue,
                ) ?? storedTaskList;
              yield* Ref.set(
                taskListsByNativeThread,
                new Map(taskLists).set(liveQuery.nativeThreadId, taskList ?? knownTaskList),
              );
              if (taskList !== undefined) {
                yield* emitClaudePlanProjection({
                  context,
                  nativeItemId: `claude-tasks:${context.providerTurnId}`,
                  kind: "todo_list",
                  steps: claudeTaskSteps(taskList),
                }).pipe(Effect.orDie);
              }
            }
          }

          const assistantParentToolUseId = parentToolUseIdFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId !== null) {
            const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent !== undefined) {
              const now = yield* DateTime.now;
              subagent.receivedStreamedStep = true;
              yield* completeSubagentProgressStep(subagent, now);
              const target = subagentProjectionTarget(subagent);
              yield* emitSubagentContextUsage(target, message);
              yield* emitSubagentThinking(target, message, now);
            }
          }
          const assistantText = assistantTextFromSdkMessage(message);
          if (message.type === "assistant" && assistantParentToolUseId === null) {
            context.assistant.lastReply = streamedSnapshotReply;
          }
          if (
            assistantText !== null &&
            assistantText.text.length > 0 &&
            assistantParentToolUseId !== null
          ) {
            const subagent = yield* resolveSubagentByToolUseId(context, assistantParentToolUseId);
            if (subagent === undefined) {
              return;
            }
            const now = yield* DateTime.now;
            const nativeMessageId =
              message.type === "assistant" && typeof message.message.id === "string"
                ? message.message.id
                : null;
            subagent.lastAssistantText =
              nativeMessageId !== null && nativeMessageId === subagent.lastAssistantMessageId
                ? `${subagent.lastAssistantText ?? ""}\n${assistantText.text}`
                : assistantText.text;
            subagent.lastAssistantMessageId = nativeMessageId;
            yield* emitSubagentConversationMessage({
              nativeItemId: assistantText.nativeItemId,
              threadId: subagent.childThreadId,
              rootNodeId: subagent.childRootNodeId,
              role: "assistant",
              text: assistantText.text,
              ordinal: ++subagent.nextChildItemOrdinal,
              now,
            });
            return;
          }
          if (isClaudeGoalAcknowledgement(message)) {
            // The CLI repeats a local command's output as the turn's result text.
            if (assistantText !== null) {
              context.assistant.noticeTexts.add(normalizeClaudeResultText(assistantText.text));
            }
            return;
          }
          // Claude Code echoes /compact's stdout ("Not enough messages to compact.") as a
          // synthetic assistant message. The compaction item reports that outcome; it is not a
          // reply.
          if (
            message.type === "assistant" &&
            "local_command_source" in message &&
            isCompactionCommandMessage({ role: "user", ...context.input.message })
          ) {
            return;
          }
          if (assistantText !== null && assistantText.text.length > 0) {
            const text =
              streamedSnapshotReply === null ? assistantText.text : unstreamedSnapshotText.join("");
            if (text.length === 0) return;
            const startedAt = yield* emitAssistantTextArtifacts({
              context,
              nativeItemId: assistantText.nativeItemId,
              text,
            });
            if (startedAt !== undefined) {
              context.assistant.lastReply = {
                nativeItemId: assistantText.nativeItemId,
                text,
                startedAt,
              };
            }
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input) &&
            message.num_turns === 0
          ) {
            yield* Effect.logDebug("orchestration-v2.claude-task-notification-result-dropped", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
            return;
          }

          if (
            isClaudeTaskNotificationOriginResult(message) &&
            !isClaudeProviderContinuationTurn(context.input)
          ) {
            yield* clearWakeReports(liveQuery.nativeThreadId);
            yield* Effect.logInfo("orchestration-v2.claude-task-notification-result-accepted", {
              providerTurnId: context.providerTurnId,
              num_turns: message.num_turns,
              stop_reason: message.stop_reason,
              terminal_reason: message.terminal_reason,
              uuid: message.uuid,
              session_id: message.session_id,
              createdBy: context.input.message.createdBy,
              creationSource: context.input.message.creationSource,
            });
          }

          const resultText =
            message.type === "result" &&
            ((message.subtype === "success" && message.is_error) ||
              terminalStatusFromResult(message) === "failed")
              ? null
              : resultTextFromSdkMessage(message);
          if (
            // A /compact's result text reports the compaction ("Not enough messages to
            // compact."), which its compaction item already carries; it is not a reply.
            !(
              message.type === "result" &&
              message.subtype === "success" &&
              message.local_command === "compact"
            ) &&
            context.assistant.emittedNativeItemIds.size === 0 &&
            context.assistant.fallbackText.length === 0 &&
            resultText !== null &&
            resultText.text.length > 0 &&
            !context.assistant.noticeTexts.has(resultText.text) &&
            !context.assistant.noticeTexts.has(normalizeClaudeResultText(resultText.text))
          ) {
            context.assistant.fallbackText = resultText.text;
            context.assistant.fallbackNativeItemId = resultText.nativeItemId;
          }

          if (message.type === "result") {
            if (context === (yield* Ref.get(activeTurn))) {
              yield* reportMcpStartupFailures(liveQuery, context);
            }
            const contextUsage = context.streamUsage?.usage ?? context.compactionTokens;
            if (resultsReportingNewContextWindow.has(message) && contextUsage !== undefined) {
              yield* emitContextUsage(context, contextUsage);
            }
            const completedAt = yield* DateTime.now;
            const interrupted = (yield* Ref.get(interruptedTurns)).has(context.providerTurnId);
            // After an aborted result Claude only goes on with this turn for a steer
            // it has not read yet.
            const steerUnread = context.pendingSteers.size > 0;
            absorbHeldResult(context);
            if (!interrupted && steerUnread && isClaudeActiveSteeringAbortResult(message)) {
              const cutOffReply = context.assistant.lastReply;
              context.assistant.lastReply = null;
              if (message.terminal_reason === "aborted_streaming") {
                yield* cutOffStreamedText(context);
              }
              if (message.terminal_reason === "aborted_streaming" && cutOffReply !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...cutOffReply,
                  status: "interrupted",
                  completedAt,
                });
              }
              context.steeredSegmentUsage.push(message.usage);
              context.steeredLedgerUsage = addClaudeLedgerUsage(
                context.steeredLedgerUsage,
                resultLedgerUsage.get(message),
              );
              return;
            }
            for (const taskId of context.subagentsByTaskId.keys()) {
              const model = yield* transcriptModel(context, liveQuery.nativeThreadId, taskId);
              const status = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId)?.task.status;
              if (
                model !== undefined &&
                (status === "completed" || status === "failed" || status === "cancelled")
              ) {
                yield* updateClaudeSubagentNode({ context, taskId, model, status });
              }
            }
            if (!isClaudeProviderContinuationTurn(context.input)) {
              yield* markAbsorbedWake(liveQuery.nativeThreadId);
            }
            const creditsRequired = isClaudeCreditsRequiredResult(message);
            const usageLimited =
              !creditsRequired &&
              context.authenticationFailureMessage === undefined &&
              (context.rejectedRateLimitTypes.size > 0 ||
                context.latestAssistantRateLimit !== null) &&
              (message.subtype !== "success" ||
                message.api_error_status == null ||
                message.api_error_status === 429) &&
              (message.terminal_reason == null ||
                message.terminal_reason === "api_error" ||
                message.terminal_reason === "blocking_limit");
            // The CLI also labels 403 authentication_failed; show its text because login cannot grant access.
            const showResultText =
              message.subtype === "success" &&
              (message.api_error_status === 403 || creditsRequired);
            const rewrittenVersion = claudeRewrittenVersion(message, liveQuery.claudeCodeVersion);
            const endpointHost =
              rewrittenVersion === undefined
                ? undefined
                : customClaudeApiEndpointHost(
                    (yield* readClaudeSettingsEnv(
                      adapterOptions.settings,
                      context.input.runtimePolicy.cwd ?? undefined,
                      adapterOptions.environment,
                    ).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )).ANTHROPIC_BASE_URL ?? adapterOptions.environment.ANTHROPIC_BASE_URL,
                  );
            const rewrittenVersionError =
              endpointHost === undefined
                ? undefined
                : `The custom API endpoint ${endpointHost} reported Claude Code ${rewrittenVersion}, but this session runs Claude Code ${liveQuery.claudeCodeVersion}. Running claude update will not fix this; the endpoint or a proxy behind it rewrote the version.`;
            const failureHint = showResultText
              ? message.result
              : (context.authenticationFailureMessage ??
                (usageLimited
                  ? "Claude usage limit reached. Send the message again once the limit resets."
                  : rewrittenVersionError));
            // Usage-limited /compact reports success; fail it so queued messages wait for the limit to clear.
            const limitedCompaction =
              usageLimited && message.subtype === "success" && message.local_command === "compact"
                ? context.compactionFailure
                : null;
            const resultFailure = interrupted
              ? null
              : limitedCompaction !== null
                ? makeProviderFailure({
                    class: "usage_limit",
                    message: limitedCompaction.message ?? failureHint,
                    code: "compaction_failed",
                  })
                : providerFailureFromResult(
                    message,
                    bufferedResultArrivals.get(message) ?? completedAt,
                    failureHint,
                    usageLimited,
                  );
            const resultResetAt =
              resultFailure?.class === "usage_limit" ? resultFailure.resetAt : null;
            // An untyped rejection without a reset is the gateway's own 429; its text names the reset.
            const limits = Array.from(context.rateLimitResetTimes).filter(
              ([type, time]) => !(type === "unknown" && time === null && resultResetAt != null),
            );
            const assistantLimit = context.latestAssistantRateLimit;
            if (
              assistantLimit?.type != null &&
              !context.rateLimitResetTimes.has(assistantLimit.type)
            ) {
              limits.push([assistantLimit.type, assistantLimit.resetAt]);
            }
            if (resultResetAt != null) {
              const scoped =
                message.subtype === "success" &&
                message.result.startsWith(
                  "API Error: Request rejected (429) · All credentials for model ",
                );
              limits.push([scoped ? "model" : "unknown", resultResetAt]);
            }
            // Keep the turn's latest reset for resumption, but don't park other
            // models behind a gateway or model-specific weekly cooldown.
            let modelResetAt: string | null = null;
            let windowId: string | undefined;
            let accountResetAt: string | null | undefined;
            for (const [type, time] of limits) {
              if (type === "model" || type.startsWith("seven_day_")) {
                if (time && (!modelResetAt || time > modelResetAt)) {
                  modelResetAt = time;
                  windowId =
                    type === "seven_day_opus" || type === "seven_day_sonnet" ? type : undefined;
                }
              } else if (!accountResetAt || (time && time > accountResetAt)) accountResetAt = time;
            }
            const resetAt = limits.some(([, time]) => time === null)
              ? null
              : modelResetAt && (!accountResetAt || modelResetAt > accountResetAt)
                ? modelResetAt
                : (accountResetAt ?? null);
            const terminalFailure =
              resultFailure?.class === "usage_limit"
                ? { ...resultFailure, resetAt }
                : resultFailure;
            const status = interrupted
              ? "interrupted"
              : limitedCompaction !== null
                ? "failed"
                : terminalStatusFromResult(message, failureHint);
            // Claude answers a steer it has not read yet as the next native turn, which echoes
            // the steer. A result without echoes cannot prove that turn will come, unless Claude
            // started the turn itself: that one has no prompt to echo.
            if (
              status === "completed" &&
              terminalFailure === null &&
              context.pendingSteers.size > 0 &&
              !liveQuery.streamEnded &&
              (claudeEchoedPromptUuids(message).length > 0 ||
                (liveQuery.promptEchoMode !== "unknown" &&
                  message.origin !== undefined &&
                  message.origin.kind !== "human"))
            ) {
              context.heldResult = message;
              // Claude ended its native turn on this reply; the run continues only for the steer.
              const answer = context.assistant.lastReply;
              if (answer !== null) {
                yield* publishAssistantArtifacts({
                  context,
                  ...answer,
                  createdAt: answer.startedAt,
                  status: "completed",
                  completedAt,
                  finalAnswer: true,
                });
              }
              // Claude can drop a steer without a word. A turn it opens meanwhile, for the steer or
              // for other work, ends with a result of its own.
              const waiting = Effect.gen(function* () {
                return (
                  (yield* Ref.get(activeTurn)) === context &&
                  context.heldResult === message &&
                  !liveQuery.replyProgress.inTurn &&
                  !liveQuery.stopping &&
                  !(yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                );
              });
              yield* Effect.gen(function* () {
                while (yield* waiting) {
                  const waited = new Set(context.pendingSteers.keys());
                  yield* Effect.sleep(CLAUDE_WAKE_TURN_START_DEADLINE);
                  if ([...context.pendingSteers.keys()].some((uuid) => !waited.has(uuid))) continue;
                  if (!(yield* waiting)) return;
                  // Without an answer Claude may still run the steer, so it is not sent again.
                  const withdrawn = yield* Effect.filter(waited, (uuid) =>
                    (liveQuery.query.withdrawPrompt?.(uuid) ?? Effect.succeed(false)).pipe(
                      Effect.timeout("10 seconds"),
                      Effect.orElseSucceed(() => false),
                    ),
                  );
                  yield* sdkMessageLock.withPermits(1)(
                    Effect.gen(function* () {
                      if (!(yield* waiting)) return;
                      yield* Effect.logWarning("orchestration-v2.claude-steer-turn-never-opened", {
                        providerTurnId: context.providerTurnId,
                        nativeThreadId: context.nativeThreadId,
                      });
                      for (const uuid of withdrawn) yield* dropUnreadSteer(context, uuid);
                      if ([...context.pendingSteers.keys()].some((uuid) => !waited.has(uuid)))
                        return;
                      yield* finalizeActiveTurn({
                        context,
                        status: "completed",
                        completedAt: yield* DateTime.now,
                        result: message,
                        resultQuery: input.query,
                      });
                    }),
                  );
                }
              }).pipe(Effect.forkIn(sessionScope));
              return;
            }
            const preInitFailure =
              status === "failed" && message.num_turns === 0 && claudeQueryLeftNoSession(liveQuery);
            if (preInitFailure) {
              yield* markQueryStopping(liveQuery);
              yield* Ref.update(queryContext, (current) =>
                current?.query === liveQuery.query ? null : current,
              );
              yield* liveQuery.query.close.pipe(Effect.ignore);
            }
            yield* finalizeActiveTurn({
              context,
              status,
              completedAt,
              result: message,
              resultQuery: input.query,
              ...(terminalFailure === null ? {} : { failure: terminalFailure }),
              ...(terminalFailure?.class === "usage_limit" &&
                (modelResetAt || (accountResetAt && !resetAt)) && {
                  modelCooldown: { resetAt: modelResetAt, windowId, accountResetAt },
                }),
              ...(preInitFailure ? { promptDropped: true as const } : {}),
            });
          }
        });

        const takeReleasableSubagentFrames = Effect.fnUntraced(function* (message: SDKMessage) {
          if (
            message.type !== "system" ||
            (message.subtype !== "task_started" &&
              message.subtype !== "task_progress" &&
              message.subtype !== "task_notification") ||
            message.tool_use_id === undefined ||
            !(yield* Ref.get(sessionSubagentsByTaskId)).has(message.task_id)
          ) {
            return [];
          }
          const toolUseId = message.tool_use_id;
          const taskId = message.task_id;
          yield* Ref.update(sessionSubagentTaskIdsByToolUseId, (current) =>
            current.get(toolUseId) === taskId ? current : new Map(current).set(toolUseId, taskId),
          );
          return yield* Ref.modify(pendingSubagentFramesByToolUseId, (current) => {
            const frames = current.get(toolUseId);
            if (frames === undefined) {
              return [[] as ReadonlyArray<SDKMessage>, current] as const;
            }
            const next = new Map(current);
            next.delete(toolUseId);
            return [frames, next] as const;
          });
        });

        const routeSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          if (input.message.type !== "system" || input.message.subtype !== "task_started") {
            for (const message of yield* takeReleasableSubagentFrames(input.message)) {
              yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
            }
          }
          yield* handleSdkMessageFrame(input);
          for (const message of yield* takeReleasableSubagentFrames(input.message)) {
            yield* handleSdkMessageFrame({ query: input.query, message, replayed: true });
          }
        });

        const handleRoutedSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const parentToolUseId = Reflect.get(input.message, "parent_tool_use_id");
          // The fork's frames end where the root turn resumes; a system frame (init) can come between.
          const forkFramesDone =
            input.message.type === "result" ||
            (input.message.type !== "system" && isClaudeRootTurnFrame(input.message));
          for (const [toolUseId, notification] of heldForkedSkillNotifications) {
            if (!forkFramesDone) break;
            heldForkedSkillNotifications.delete(toolUseId);
            forkedSkillTranscripts.delete(toolUseId);
            yield* routeSdkMessage({ query: input.query, message: notification });
          }
          if (input.message.type === "system" && input.message.subtype === "task_notification") {
            const forkedSkillToolUseId = forkedSkillToolUseIdsByTaskId.get(input.message.task_id);
            if (
              forkedSkillToolUseId !== undefined &&
              !heldForkedSkillNotifications.has(forkedSkillToolUseId)
            ) {
              // Read the rest of the transcript, including the report, before the fork can settle.
              const transcript = forkedSkillTranscripts.get(forkedSkillToolUseId);
              if (transcript !== undefined) {
                yield* Deferred.succeed(transcript.finish, undefined);
                yield* Fiber.join(transcript.fiber);
              }
              heldForkedSkillNotifications.set(forkedSkillToolUseId, input.message);
              return;
            }
          }
          const uuid = text(field(input.message, "uuid"));
          if (
            typeof parentToolUseId === "string" &&
            uuid !== undefined &&
            forkedSkillTranscripts.get(parentToolUseId)?.shownUuids.has(uuid) === true
          ) {
            return;
          }
          yield* routeSdkMessage(input);
        });

        const heldToolUseIds = (context: ActiveClaudeTurnContext): ReadonlySet<string> =>
          new Set(
            context.heldRootFrames.flatMap((frame) =>
              parentToolUseIdFromSdkMessage(frame) === null
                ? claudeToolUseBlocksFromAssistantMessage(frame).map((toolUse) => toolUse.id)
                : [],
            ),
          );

        const releaseHeldRootFrames = Effect.fnUntraced(function* (
          context: ActiveClaudeTurnContext,
        ) {
          context.promptEcho = "confirmed";
          const liveQuery = yield* Ref.get(queryContext);
          const held = context.heldRootFrames.splice(0);
          if (liveQuery === null) {
            return;
          }
          for (const message of held) {
            yield* handleRoutedSdkMessage({ query: liveQuery.query, message });
          }
        });

        const handleSdkMessage = Effect.fnUntraced(function* (input: {
          readonly query: ClaudeAgentSdkQuerySession;
          readonly message: SDKMessage;
        }) {
          const message = input.message;
          if (
            message.type === "stream_event" &&
            message.parent_tool_use_id === null &&
            message.event.type === "message_start"
          ) {
            latestRequest = { messageId: message.event.message.id, at: yield* DateTime.now };
          } else if (
            message.type === "assistant" &&
            latestRequest?.messageId === message.message.id
          ) {
            answerRequestedAt.set(message, latestRequest.at);
          }
          const context = yield* Ref.get(activeTurn);
          const liveQuery = yield* Ref.get(queryContext);
          // The API answering again is recovery; a long text or tool input block emits nothing
          // else. Judged here, in arrival order: held and buffered frames are handled later.
          if (
            context !== null &&
            liveQuery?.query === input.query &&
            message.type === "stream_event" &&
            message.event.type === "message_start"
          ) {
            yield* completeProviderRetry(context, yield* DateTime.now);
          }
          if (
            context !== null &&
            context.pendingSteers.size > 0 &&
            liveQuery?.query === input.query
          ) {
            yield* markSteersAccepted(context, message);
          }
          if (
            context?.promptUuid === null &&
            liveQuery?.query === input.query &&
            isClaudeRootTurnFrame(message)
          ) {
            context.nativeWakeStarted = true;
          }
          if (
            context === null ||
            context.promptUuid === null ||
            context.promptEcho === "confirmed" ||
            liveQuery?.query !== input.query
          ) {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (claudeEchoedPromptUuids(message).includes(context.promptUuid)) {
            if (
              liveQuery.promptEchoMode === "unknown" ||
              liveQuery.promptEchoMode === "acknowledged"
            ) {
              liveQuery.promptEchoMode =
                message.type !== "result" && context.gatedFramesBeforeEcho === 0
                  ? "early"
                  : "result_only";
            }
            yield* releaseHeldRootFrames(context);
            yield* handleRoutedSdkMessage(input);
            return;
          }
          const lifecycle = claudePromptLifecycle(message);
          if (lifecycle?.uuid === context.promptUuid) {
            if (liveQuery.promptEchoMode === "unknown") {
              liveQuery.promptEchoMode = "acknowledged";
            }
            if (lifecycle.state === "started") {
              context.promptStarted = true;
            }
            // Previously recorded prompt uuids complete without starting a turn.
            if (lifecycle.state === "completed" && !context.promptStarted) {
              yield* Effect.logWarning("orchestration-v2.claude-prompt-completed-without-turn", {
                providerTurnId: context.providerTurnId,
                promptUuid: context.promptUuid,
              });
              yield* finalizeActiveTurn({
                context,
                status: "failed",
                completedAt: yield* DateTime.now,
                failure: makeProviderFailure({
                  class: "provider_error",
                  message: "Claude acknowledged the message but never started a turn for it.",
                }),
              });
              return;
            }
          }
          if (!isClaudePromptEchoGatedFrame(message)) {
            if (
              context.heldRootFrames.length > 0 &&
              claudeFrameToolUseIds(message).some((id) => heldToolUseIds(context).has(id))
            ) {
              context.heldRootFrames.push(message);
              return;
            }
            yield* handleRoutedSdkMessage(input);
            return;
          }
          context.gatedFramesBeforeEcho += 1;
          if (
            message.type === "result" &&
            isClaudeResultForOtherTurn({
              message,
              promptUuid: context.promptUuid,
              steerUuids: context.steerUuids,
              promptEchoMode: liveQuery.promptEchoMode,
            })
          ) {
            const held = context.heldRootFrames.splice(0);
            context.gatedFramesBeforeEcho = 0;
            if (message.num_turns === 0) {
              context.heldRootFrames.push(...held);
              yield* Effect.logDebug("orchestration-v2.claude-result-for-other-turn-dropped", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                uuid: message.uuid,
              });
              return;
            }
            // What was not held of the other turn has already reached this one.
            context.fastModeReplySpeed = undefined;
            context.fastModeRefusal = undefined;
            context.blockedToolCalls.clear();
            if (liveQuery.promptEchoMode === "early") {
              yield* Effect.logInfo("orchestration-v2.claude-wake-turn-before-prompt", {
                providerTurnId: context.providerTurnId,
                origin: message.origin?.kind,
                heldFrames: held.length,
              });
              for (const frame of [...held, message]) {
                yield* bufferWakeMessage({
                  nativeThreadId: liveQuery.nativeThreadId,
                  source: liveQuery.query,
                  message: frame,
                });
              }
              return;
            }
            // Foreign output already streamed; exclude its result so only the prompt's own echoing result settles the turn.
            if (isClaudeTaskNotificationOriginResult(message)) {
              yield* clearWakeReports(liveQuery.nativeThreadId);
            }
            yield* Effect.logInfo("orchestration-v2.claude-result-for-other-turn", {
              providerTurnId: context.providerTurnId,
              origin: message.origin?.kind,
              num_turns: message.num_turns,
              uuid: message.uuid,
            });
            return;
          }
          if (liveQuery.promptEchoMode !== "early") {
            yield* handleRoutedSdkMessage(input);
            return;
          }
          if (message.type !== "result") {
            context.heldRootFrames.push(message);
            return;
          }
          yield* releaseHeldRootFrames(context);
          yield* handleRoutedSdkMessage(input);
        });

        // A background agent works on after the turn that launched it, so that turn cannot hold its
        // approvals and no other turn owns them. It runs under the policy its process opened with; a
        // later wake turn can carry another. Undefined leaves the request to the active turn.
        const backgroundAgentAsking = Effect.fnUntraced(function* (agentId: string | undefined) {
          const live = yield* Ref.get(queryContext);
          if (agentId === undefined || live === null || live.stopping || live.lastTurn === null) {
            return undefined;
          }
          const { queryPolicy, runtimePolicy, lastTurn } = live;
          const context = {
            ...lastTurn,
            queryPolicy,
            input: { ...lastTurn.input, runtimePolicy },
          };
          const agents = yield* Ref.get(sessionSubagentsByTaskId);
          const isRunning = (agent: ActiveClaudeSubagent) =>
            agent.task.status === "running" && !live.subagentsFromEarlierProcesses.has(agent);
          const subagent = agents.get(agentId);
          if (
            subagent !== undefined &&
            isRunning(subagent) &&
            subagent.nativeTaskType !== CLAUDE_WORKFLOW_TASK_TYPE
          ) {
            const isForeground =
              (yield* Ref.get(activeTurn))?.providerTurnId === subagent.providerTurnId &&
              !(yield* Ref.get(backgroundedSubagentTaskIds)).has(agentId) &&
              !(yield* isNestedSubagentTask(agentId));
            return isForeground
              ? undefined
              : { context, subagent, name: subagent.task.title ?? undefined };
          }
          // Workflows run in the background, and only their snapshot lists their agents.
          for (const workflow of agents.values()) {
            const member = workflow.task.workflow?.agents.find((each) => each.agentId === agentId);
            if (member !== undefined && isRunning(workflow)) {
              return { context, subagent: workflow, name: member.label };
            }
          }
          return undefined;
        });

        // Claude can start a turn on its own and ask before T3 opens the run that shows it. Asking in
        // that run keeps its card, answer, plan and stop where every other turn has them.
        const askerOf = Effect.fnUntraced(
          function* (agentId: string | undefined, holder: "agent" | "turn", _signal: AbortSignal) {
            let unoffered = false;
            while (true) {
              const changed = turnChange;
              const background =
                holder === "turn" ? undefined : yield* backgroundAgentAsking(agentId);
              if (background !== undefined) return background;
              const turn = yield* Ref.get(activeTurn);
              if (turn !== null && turn === announcedTurn) {
                return { context: turn, subagent: undefined, name: undefined };
              }
              if (turn === null) {
                const live = yield* Ref.get(queryContext);
                if (live === null || live.stopping) return undefined;
                if (agentId !== undefined) {
                  for (const [taskId, agent] of yield* Ref.get(sessionSubagentsByTaskId)) {
                    if (
                      live.subagentsFromEarlierProcesses.has(agent) &&
                      (taskId === agentId ||
                        agent.task.workflow?.agents.some((member) => member.agentId === agentId))
                    ) {
                      return undefined;
                    }
                  }
                }
                const wake = (yield* Ref.get(requestedContinuations)).get(live.nativeThreadId);
                // Claude's own request proves a wake, but T3 may not have read that wake's start.
                // A cancelled wake never gets a run.
                if (
                  wake === undefined ? agentId !== undefined || unoffered : wake.retired !== null
                ) {
                  return undefined;
                }
                unoffered = wake === undefined;
              }
              yield* Deferred.await(changed).pipe(
                Effect.timeoutOption(unoffered ? "5 seconds" : CLAUDE_WAKE_TURN_START_DEADLINE),
              );
              // The turn first replays what Claude sent before it, such as the start of this agent.
              yield* sdkMessageLock.withPermits(1)(Effect.void);
            }
          },
          (effect, _agentId, _holder, signal) =>
            effect.pipe(
              Effect.raceFirst(awaitAbort(signal).pipe(Effect.as(undefined))),
              Effect.timeoutOption(CLAUDE_WAKE_TURN_START_DEADLINE),
              Effect.map(Option.getOrUndefined),
            ),
        );

        const canUseToolEffect = Effect.fn("ClaudeAdapter.canUseTool")(function* (
          toolName: Parameters<CanUseTool>[0],
          toolInput: Parameters<CanUseTool>[1],
          callbackOptions: Parameters<CanUseTool>[2],
          options?: { readonly startToolCall?: boolean },
        ) {
          const asker = yield* askerOf(
            callbackOptions.agentID,
            toolName === "AskUserQuestion" || toolName === "ExitPlanMode" ? "turn" : "agent",
            callbackOptions.signal,
          );
          if (asker === undefined) {
            return {
              behavior: "deny",
              message: "Claude V2 adapter has no active turn for this tool request.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }
          const { context, subagent: background, name } = asker;

          const nativeRequestId = callbackOptions.toolUseID;
          const nativeToolInput = claudeNativeToolInputFromRecord(toolInput);
          // The subagent's own frames show its tool calls, and it holds up no turn's prompt.
          const heldForEcho = background === undefined && context.heldRootFrames.length > 0;
          const startToolCall =
            background === undefined && toolName !== "Agent" && options?.startToolCall !== false;
          if (toolName === "Agent" && background === undefined) {
            rememberClaudeSubagentLaunch(
              modelCatalog,
              context,
              pendingSubagentLaunchesByToolUseId,
              nativeRequestId,
              nativeToolInput,
              null,
            );
          } else if (startToolCall && !heldForEcho) {
            yield* ensureToolCallStarted({
              context,
              nativeItemId: nativeRequestId,
              toolName,
              toolInput: nativeToolInput,
              parentToolUseId: null,
            });
          }

          if (
            heldForEcho &&
            toolName !== "ExitPlanMode" &&
            (toolName === "AskUserQuestion" || requiresClaudeApproval(context))
          ) {
            // The SDK blocks prompt echoes on permission answers; release held output except for ExitPlanMode.
            yield* releaseHeldRootFrames(context);
            if (startToolCall) {
              yield* ensureToolCallStarted({
                context,
                nativeItemId: nativeRequestId,
                toolName,
                toolInput: nativeToolInput,
                parentToolUseId: null,
              });
            }
          }

          if (toolName === "AskUserQuestion") {
            const questions = claudeUserInputQuestions(nativeToolInput);
            const artifacts = yield* buildApprovalRequestArtifacts({
              context,
              nativeItemId: nativeRequestId,
              nativeRequestId,
              // No tool node exists for a control request to hang under.
              ...(options?.startToolCall === false
                ? { parentNodeId: context.input.rootNodeId }
                : {}),
              requestKind: "user_input",
              questions,
            });
            const answers = yield* Deferred.make<ProviderUserInputAnswers, never>();
            yield* Ref.update(pendingRuntimeRequests, (current) => {
              const updated = new Map(current);
              updated.set(String(artifacts.request.id), {
                type: "user_input",
                answers,
              });
              return updated;
            });
            yield* Effect.all(
              [
                emitProviderEvent({
                  type: "node.updated",
                  driver: CLAUDE_PROVIDER,
                  node: artifacts.node,
                }),
                emitProviderEvent({
                  type: "runtime_request.updated",
                  driver: CLAUDE_PROVIDER,
                  runtimeRequest: artifacts.request,
                }),
                emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: artifacts.turnItem,
                }),
              ],
              { concurrency: 1 },
            );
            const resolvedAnswers = yield* awaitClaudeUserInputAnswers(
              answers,
              callbackOptions.signal,
            ).pipe(
              Effect.ensuring(
                Ref.update(pendingRuntimeRequests, (current) => {
                  const updated = new Map(current);
                  updated.delete(String(artifacts.request.id));
                  return updated;
                }),
              ),
            );
            if (!(yield* Deferred.isDone(answers))) yield* cancelWithdrawnRequest(artifacts);
            return callbackOptions.signal.aborted
              ? ({
                  behavior: "deny",
                  message: "User cancelled tool execution.",
                } satisfies PermissionResult)
              : ({
                  behavior: "allow",
                  updatedInput: {
                    questions: toolInput.questions,
                    answers: claudeSdkUserInputAnswers(resolvedAnswers),
                  },
                  toolUseID: callbackOptions.toolUseID,
                } satisfies PermissionResult);
          }

          if (toolName === "ExitPlanMode") {
            const markdown = claudeProposedPlan(nativeToolInput);
            if (markdown !== null) capturedPlanToolUseIds.add(nativeRequestId);
            if (markdown !== null && heldToolUseIds(context).has(nativeRequestId)) {
              heldProposedPlansByToolUseId.set(nativeRequestId, markdown);
            } else if (markdown !== null) {
              yield* emitClaudePlanProjection({
                context,
                nativeItemId: nativeRequestId,
                kind: "proposed_plan",
                markdown,
              });
            }
            return {
              behavior: "deny",
              message:
                "The client captured your proposed plan. Stop here and wait for the user's feedback or implementation request in a later turn.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (
            context.input.runtimePolicy.interactionMode === "plan" &&
            context.input.runtimePolicy.approvalPolicy === "never"
          ) {
            return {
              behavior: "deny",
              message:
                "This tool requires approval in Plan mode, but approvals are disabled for this thread.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          if (!requiresClaudeApproval(context)) {
            return {
              behavior: "allow",
              updatedInput: toolInput,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const activePermissionMode =
            (yield* Ref.get(queryContext))?.permissionMode ?? context.queryPolicy.permissionMode;
          const safetyReason = NodeUtil.stripVTControlCharacters(
            callbackOptions.decisionReason ?? "",
          ).trim();
          // The SDK omits the CLI's dangerousRemoval discriminator, so match its removal warnings.
          if (
            toolName === "Bash" &&
            activePermissionMode === "bypassPermissions" &&
            callbackOptions.matchedAskRule === undefined &&
            (/^Dangerous rm(?:dir)?\b/i.test(safetyReason) ||
              /\bdangerous removal\b/i.test(safetyReason) ||
              safetyReason === "This shell -c script runs rm and could not be checked" ||
              safetyReason === "A permission rule denies a command in this shell -c script")
          ) {
            return {
              behavior: "deny",
              message: `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${safetyReason}`,
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          // Claude Code stops at these words, even in a string, and sends the ask without its reason.
          if (
            toolName === "PowerShell" &&
            activePermissionMode === "bypassPermissions" &&
            callbackOptions.matchedAskRule === undefined &&
            callbackOptions.suppressAlwaysAllowRule === true &&
            (safetyReason === "" ||
              safetyReason.includes("could not fully check your permission rules")) &&
            typeof toolInput.command === "string" &&
            /#requires|\busing\s+(?:module|assembly)\b|\bImport-DscResource\b/i.test(
              toolInput.command,
            )
          ) {
            return {
              behavior: "deny",
              message:
                "Claude Code's PowerShell safety check denied this command; the user did not reject it. The command did not run. PowerShell can load code while reading `using module`, `using assembly`, `#requires` or `Import-DscResource`, so Claude Code could not fully check the permission rules. The words may be harmless, such as text in a string. If so, reword the command without them, for example '\\x23requires' in a regex pattern, and let the same check evaluate it. Do not reword it to get around a permission rule. If the command needs one of them, continue the rest of the task without it and tell the user what you needed to run and why.",
              toolUseID: callbackOptions.toolUseID,
            } satisfies PermissionResult;
          }

          const requestKind = providerRequestKindFromClaudeTool(toolName);
          const proposedChange = claudeProposedFileChange(toolName, nativeToolInput);
          // The user approves the change itself; Claude's title and description only summarize it.
          const command = inputRecordValue(nativeToolInput, "command");
          const summaryPrompt =
            callbackOptions.title ??
            callbackOptions.description ??
            callbackOptions.decisionReason ??
            summarizeClaudeToolRequest(toolName, nativeToolInput);
          const prompt =
            (typeof command === "string" && command.trim() !== "" ? command : undefined) ??
            proposedChange?.prompt ??
            summaryPrompt;
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            subagent: background,
            ...(name === undefined ? {} : { appName: name }),
            nativeItemId: nativeRequestId,
            nativeRequestId,
            requestKind,
            prompt,
            presentation: claudeApprovalPresentation({
              permissionMode: context.queryPolicy.permissionMode,
              prompt,
              callbackOptions,
            }),
          });
          const decision = yield* Deferred.make<ClaudeApprovalResponse, never>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "approval",
              requestKind,
              decision,
              toolUseId: nativeRequestId,
            });
            return updated;
          });
          if (proposedChange?.diffStr !== undefined) {
            yield* showProposedDiff(context, nativeRequestId, proposedChange.diffStr);
          }
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitRuntimeRequest(artifacts, artifacts.request),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          const resolvedDecision = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
            Effect.ensuring(Effect.sync(() => proposedDiffsByToolUseId.delete(nativeRequestId))),
          );
          // An answered card keeps only the summary: the change itself stays on the file change row.
          // Cards the server closes without the adapter (restart recovery, session release, turn
          // end, archive) keep the full preview until it moves out of `prompt` into its own field.
          const answered =
            proposedChange !== undefined && artifacts.turnItem.type === "approval_request"
              ? { ...artifacts, turnItem: { ...artifacts.turnItem, prompt: summaryPrompt } }
              : undefined;
          if (!(yield* Deferred.isDone(decision))) {
            yield* cancelWithdrawnRequest(answered ?? artifacts);
          } else if (answered !== undefined) {
            const now = yield* DateTime.now;
            // Arrives after the orchestrator stored the answered card, so this version is kept.
            yield* emitProviderEvent({
              type: "turn_item.updated",
              driver: CLAUDE_PROVIDER,
              turnItem: {
                ...answered.turnItem,
                status:
                  resolvedDecision.decision === "decline" || resolvedDecision.decision === "cancel"
                    ? "cancelled"
                    : "completed",
                completedAt: now,
                updatedAt: now,
              },
            });
          }

          return permissionResultFromDecision({
            toolName,
            ...resolvedDecision,
            toolInput,
            toolUseID: callbackOptions.toolUseID,
            managedCeiling: context.input.runtimePolicy.maxRuntimeMode !== undefined,
            ...(callbackOptions.suggestions === undefined
              ? {}
              : { suggestions: callbackOptions.suggestions }),
          });
        });

        const canUseTool: CanUseTool = (toolName, toolInput, callbackOptions) =>
          runPromise(canUseToolEffect(toolName, toolInput, callbackOptions));

        // A call counts from its first check, and has a server once Claude runs its tool.
        const openAppToolCalls = new Set<{ server?: string }>();

        const onElicitationEffect = Effect.fn("ClaudeAdapter.onElicitation")(function* (
          request: ElicitationRequest,
          callbackOptions: Parameters<NonNullable<ClaudeQueryOptions["onElicitation"]>>[1],
        ) {
          if (callbackOptions.signal.aborted)
            return { action: "cancel" } satisfies ElicitationResult;
          const acceptance = claudeMcpElicitationAcceptance(request);
          const live = yield* Ref.get(queryContext);
          // A click in an MCP App starts no turn, and a turn that happens to run can end before the
          // answer, so no turn can hold its card.
          const appCallTurn =
            live?.stopping === false &&
            Array.from(openAppToolCalls).some((call) => call.server === request.serverName)
              ? live.lastTurn
              : null;
          const asker =
            acceptance === undefined
              ? undefined
              : appCallTurn !== null
                ? { context: appCallTurn }
                : yield* askerOf(undefined, "turn", callbackOptions.signal);
          if (acceptance === undefined || asker === undefined) {
            yield* Effect.logWarning(
              "Cancelled an MCP elicitation the approval card cannot answer.",
              {
                serverName: request.serverName,
                mode: request.mode,
                activeTurn: (yield* Ref.get(activeTurn)) !== null,
              },
            );
            // No card was shown, so the user made no choice. MCP reserves
            // "decline" for an explicit no; "cancel" tells the server the
            // request was dismissed and may be asked another way.
            return { action: "cancel" } satisfies ElicitationResult;
          }
          const { context } = asker;
          // T3's own tools leave what they ask with the thread's MCP session while they wait.
          // A request is T3's when it is one of those, whatever a server calls itself.
          const ownRequest =
            request.serverName === CLAUDE_T3_MCP_SERVER
              ? yield* mcpSessions.findApprovalRequest(context.input.threadId, request.message)
              : undefined;
          const grantKey = `${request.serverName}\u0000${request.message}`;
          const sessionGrantOffered =
            ownRequest === undefined &&
            mcpElicitationOffersSessionApproval({
              mode: request.mode ?? "form",
              requestedSchema: request.requestedSchema,
            });
          // Only forms that advertise a session choice can reuse or store a session grant;
          // T3 Code's own requests never do either.
          if (sessionGrantOffered && (yield* Ref.get(mcpElicitationSessionGrants)).has(grantKey)) {
            return acceptance;
          }
          // The CLI waits on this answer, so a turn held for its prompt echo
          // must show its output now, as canUseTool does.
          if (context.heldRootFrames.length > 0) {
            yield* releaseHeldRootFrames(context);
          }

          // The SDK's requestId names this control request; T3 allocates its own
          // runtime request id from it.
          const nativeRequestId = `mcp-elicitation:${callbackOptions.requestId}`;
          const artifacts = yield* buildApprovalRequestArtifacts({
            context,
            sessionOwned: appCallTurn !== null,
            nativeItemId: nativeRequestId,
            nativeRequestId,
            requestKind: "mcp-elicitation",
            prompt: request.message,
            // T3 Code asking is the app itself, so there is no other app to name.
            ...(ownRequest === undefined
              ? { appName: request.displayName ?? request.title ?? request.serverName }
              : { pushHooks: ownRequest.pushHooks }),
            options: sessionGrantOffered
              ? CLAUDE_MCP_ELICITATION_OPTIONS
              : CLAUDE_MCP_ELICITATION_OPTIONS.filter(
                  (option) => option.decision !== "acceptForSession",
                ),
          });
          const decision = yield* Deferred.make<ClaudeApprovalResponse>();
          yield* Ref.update(pendingRuntimeRequests, (current) => {
            const updated = new Map(current);
            updated.set(String(artifacts.request.id), {
              type: "approval",
              requestKind: "mcp-elicitation",
              decision,
            });
            return updated;
          });
          yield* Effect.all(
            [
              emitProviderEvent({
                type: "node.updated",
                driver: CLAUDE_PROVIDER,
                node: artifacts.node,
              }),
              emitRuntimeRequest(artifacts, artifacts.request),
              emitProviderEvent({
                type: "turn_item.updated",
                driver: CLAUDE_PROVIDER,
                turnItem: artifacts.turnItem,
              }),
            ],
            { concurrency: 1 },
          );

          // Closing the query aborts the signal, so a stopped session settles
          // this as cancel and a late response finds no pending request.
          const { decision: resolved } = yield* awaitClaudeApprovalDecision(
            decision,
            callbackOptions.signal,
          ).pipe(
            Effect.ensuring(
              Ref.update(pendingRuntimeRequests, (current) => {
                const updated = new Map(current);
                updated.delete(String(artifacts.request.id));
                return updated;
              }),
            ),
          );
          if (resolved === "cancel" && callbackOptions.signal.aborted) {
            yield* cancelWithdrawnRequest(artifacts);
          }
          // The person's answer in the app is what T3 Code's own request goes by, so it is
          // left with the request before the CLI carries a reply back.
          if (ownRequest !== undefined) {
            yield* mcpSessions.answerApprovalRequests(
              context.input.threadId,
              request.message,
              resolved === "accept" || resolved === "acceptForSession",
            );
          }
          if (resolved === "acceptForSession") {
            // The runtime doesn't check decisions against the card, so guard the grant here.
            if (sessionGrantOffered) {
              yield* Ref.update(mcpElicitationSessionGrants, (current) =>
                new Set(current).add(grantKey),
              );
            }
            return acceptance;
          }
          // Never null: the SDK reads null as answered out of band and leaves
          // the server waiting.
          return resolved === "accept"
            ? acceptance
            : ({
                action: resolved === "cancel" ? "cancel" : "decline",
              } satisfies ElicitationResult);
        });

        const onElicitation: NonNullable<ClaudeQueryOptions["onElicitation"]> = (
          request,
          callbackOptions,
        ) => runPromise(onElicitationEffect(request, callbackOptions));

        const onUserDialog: NonNullable<ClaudeQueryOptions["onUserDialog"]> = (
          request,
          callbackOptions,
        ) =>
          runPromise(
            Effect.gen(function* () {
              if (request.dialogKind !== "resume_return") {
                return { behavior: "cancelled" as const };
              }
              const idleCompaction = Option.isSome(serverSettings)
                ? yield* serverSettings.value.getSettings.pipe(
                    Effect.map((settings) =>
                      resolveIdleCompaction(settings, adapterOptions.instanceId),
                    ),
                    Effect.orElseSucceed(() => adapterOptions.settings.idleCompaction),
                  )
                : adapterOptions.settings.idleCompaction;
              if (idleCompaction === "off") {
                return { behavior: "completed" as const, result: "continue" as const };
              }
              const ageMinutes =
                typeof request.payload.sessionAgeMinutes === "number" &&
                Number.isFinite(request.payload.sessionAgeMinutes)
                  ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
                  : 0;
              const estimatedTokens =
                typeof request.payload.estimatedTokens === "number" &&
                Number.isFinite(request.payload.estimatedTokens)
                  ? Math.max(0, Math.floor(request.payload.estimatedTokens))
                  : 0;
              const question = formatClaudeResumeCompactionQuestion({
                ageMinutes,
                estimatedTokens,
              });
              const result = yield* canUseToolEffect(
                "AskUserQuestion",
                {
                  questions: [
                    {
                      header: "Resume session",
                      question,
                      options: [
                        {
                          label: CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER,
                          description: "Resume with a summary and use fewer tokens.",
                        },
                        {
                          label: "Keep full history",
                          description: "Resume without changing the conversation.",
                        },
                        {
                          label: CLAUDE_RESUME_COMPACTION_NEVER_ANSWER,
                          description: "Keep full history and skip future resume prompts.",
                        },
                      ],
                      multiSelect: false,
                    },
                  ],
                },
                {
                  signal: callbackOptions.signal,
                  requestId: callbackOptions.requestId,
                  toolUseID: request.toolUseID ?? callbackOptions.requestId,
                },
                // The dialog is a control request, not a tool call, so no
                // tool_result would ever settle a tool row started for it.
                { startToolCall: false },
              );
              if (result.behavior !== "allow") return { behavior: "cancelled" as const };
              const answers =
                result.updatedInput === undefined
                  ? undefined
                  : Reflect.get(result.updatedInput, "answers");
              const selection =
                typeof answers === "object" && answers !== null
                  ? Reflect.get(answers, question)
                  : undefined;
              return {
                behavior: "completed" as const,
                result:
                  selection === CLAUDE_RESUME_COMPACTION_COMPACT_ANSWER
                    ? ("compact" as const)
                    : selection === CLAUDE_RESUME_COMPACTION_NEVER_ANSWER
                      ? ("never" as const)
                      : ("continue" as const),
              };
            }),
          );

        const liveProcessRunsBackgroundWork = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          options?: { readonly forGoalCheck?: boolean },
        ) {
          const roster = rosterForNativeThread(
            yield* Ref.get(pendingBackgroundTasksByNativeThread),
            live.nativeThreadId,
          );
          if (
            options?.forGoalCheck === true
              ? [...roster.values()].some(defersClaudeGoalCheck)
              : roster.size > 0
          ) {
            return true;
          }
          const buffered = (yield* Ref.get(wakeBuffers)).get(live.nativeThreadId)?.messages ?? [];
          for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
            if (
              subagent.task.status === "running" &&
              !live.subagentsFromEarlierProcesses.has(subagent) &&
              (options?.forGoalCheck !== true ||
                subagent.nativeTaskType === undefined ||
                CLAUDE_GOAL_DEFERRING_TASK_TYPES.has(subagent.nativeTaskType)) &&
              !buffered.some(
                (message) =>
                  message.type === "system" &&
                  message.subtype === "task_notification" &&
                  message.task_id === taskId,
              )
            ) {
              return true;
            }
          }
          return false;
        });

        const claudeProjectsDir = claudeProjectsDirFor(session.cwd);
        const locateClaudeTranscript = (
          nativeThreadId: string,
          options?: { readonly skipEmpty?: boolean },
        ) => locateClaudeTranscriptFor(session.cwd, nativeThreadId, options);

        // Auto-memory lives outside the workspace and is read by every later session, so the
        // notes removed turns wrote would outlive the rewind; undo the ones nobody changed since.
        const undoRemovedAutoMemoryWrites = Effect.fn("ClaudeAdapter.undoRemovedAutoMemoryWrites")(
          function* (input: {
            readonly nativeThreadId: string;
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly cursorUuid: string | null;
          }) {
            const transcriptPath = yield* locateClaudeTranscript(input.nativeThreadId);
            if (transcriptPath === undefined) return;
            const projectsDir = yield* claudeProjectsDir;
            const isMemoryPath = (filePath: string) => {
              const relative = path.relative(projectsDir, path.resolve(filePath));
              const [project, folder, ...rest] = relative.split(path.sep);
              return (
                !path.isAbsolute(relative) &&
                project !== ".." &&
                folder === "memory" &&
                rest.length > 0
              );
            };
            const range = {
              headUuid: yield* getNativeConversationHeadId(input.providerThread),
              cursorUuid: input.cursorUuid,
            };
            // A walk that reaches the cursor within the newest lines is the walk of the whole file.
            let restores =
              range.cursorUuid === null
                ? undefined
                : claudeAutoMemoryRestores({
                    ...range,
                    transcriptLines: yield* newestTranscriptLines(transcriptPath),
                    isMemoryPath,
                  });
            if (restores === undefined) {
              const collector = createClaudeAutoMemoryRestoreCollector(isMemoryPath);
              yield* fileSystem.stream(transcriptPath).pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.runForEach((line) => Effect.sync(() => collector.push(line))),
              );
              restores = collector.resolve(range) ?? [];
            }
            for (const restore of restores) {
              const current = yield* fileSystem
                .readFileString(restore.filePath)
                .pipe(Effect.orElseSucceed(() => undefined));
              if (!isUnchangedSinceRemovedWrite(current, restore)) continue;
              yield* restore.restore === null
                ? fileSystem.remove(restore.filePath)
                : fileSystem.writeFileString(restore.filePath, restore.restore);
            }
          },
          (effect) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-auto-memory-rollback-failed", {
                  cause,
                }),
              ),
            ),
        );

        // Undefined when the file cannot be read or holds no known message: it proves nothing.
        const transcriptGoesPast = Effect.fn("ClaudeAdapter.transcriptGoesPast")(
          function* (live: ClaudeLiveQueryContext, known: ReadonlySet<string>) {
            if (known.size === 0) return undefined;
            live.transcriptPath ??= yield* locateClaudeTranscript(live.nativeThreadId);
            const transcriptPath = live.transcriptPath;
            if (transcriptPath === undefined) return undefined;
            for (const maxBytes of [
              CLAUDE_TRANSCRIPT_SMALL_TAIL_BYTES,
              CLAUDE_TRANSCRIPT_TAIL_BYTES,
              CLAUDE_TRANSCRIPT_WIDE_TAIL_BYTES,
            ]) {
              const tail = yield* readTail(transcriptPath, maxBytes);
              const missed = claudeTranscriptHasUnseenMessages(tail.lines, known);
              // What was not read, or is still being written, can be a later message.
              if (missed === false && tail.isIncomplete) return undefined;
              if (missed !== undefined) return missed;
              if (tail.wholeFile) break;
            }
            return undefined;
          },
          Effect.orElseSucceed(() => undefined),
        );

        /** Work that is not in the task roster and ends with the process all the same. */
        const holdsScheduledWork = Effect.fnUntraced(function* (nativeThreadId: string) {
          return (
            scheduledWakeupsByNativeThread.has(nativeThreadId) ||
            sessionCronsByNativeThread.has(nativeThreadId) ||
            heldTurnNotificationsByNativeThread.has(nativeThreadId) ||
            (yield* owedWakeTasksForNativeThread(nativeThreadId)).length > 0
          );
        });

        const routedCatalogFor = (live: ClaudeLiveQueryContext) =>
          routeModelCatalog(modelCatalog, live.settingsCwd, live.launchArgSettings);

        const applySelectionLiveUnlocked = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) {
          live.pendingSelection = undefined;
          if (selection.settings.fastMode !== true) {
            // Claude can answer at standard speed before it acknowledges the change.
            const running = yield* Ref.get(activeTurn);
            if (running !== null) running.fastRequested = false;
          }
          // Preserve launcher-selected models unless the model changed or a failed update left it unknown.
          yield* (
            live.selection.queryIdentity === "" ||
            live.selection.apiModelId !== selection.apiModelId
              ? live.query.setModel(selection.apiModelId)
              : Effect.void
          ).pipe(
            Effect.andThen(
              live.query.applyFlagSettings(claudeLiveSelectionFlagSettings(selection)),
            ),
            Effect.tapError(() =>
              Effect.sync(() => {
                live.selection = { ...live.selection, queryIdentity: "" };
                autoCompactThresholds.delete(live.nativeThreadId);
              }),
            ),
          );
          live.selection = selection;
          autoCompactThresholds.delete(live.nativeThreadId);
          // The running turn reads the new model's point on its next usage.
          const turn = yield* Ref.get(activeTurn);
          if (turn !== null) autoCompactThresholdReads.delete(turn);
        });
        const applySelectionLive = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) => selectionApplyLock.withPermits(1)(applySelectionLiveUnlocked(live, selection));

        // Runs while a wake may be in flight; a failed or unanswered apply must not cost it.
        // The cleared identity makes the next turn retry.
        const applySelectionBeforeWake = (
          live: ClaudeLiveQueryContext,
          selection: CompiledClaudeModelSelection,
        ) =>
          applySelectionLive(live, selection).pipe(
            Effect.timeoutOrElse({
              duration: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
              orElse: () =>
                Effect.sync(() => {
                  live.selection = { ...live.selection, queryIdentity: "" };
                  autoCompactThresholds.delete(live.nativeThreadId);
                }).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.claude-live-selection-timeout", {
                      nativeThreadId: live.nativeThreadId,
                      timeoutMs: CLAUDE_LIVE_SELECTION_TIMEOUT_MS,
                    }),
                  ),
                ),
            }),
            Effect.catch((cause) =>
              Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
            ),
          );

        const openQuery = Effect.fnUntraced(function* (
          turnInput: ProviderAdapter.ProviderAdapterTurnInput,
          nativeThreadId: string,
          queryPolicy: Effect.Success<ReturnType<typeof queryPolicyForTurn>>,
        ) {
          const live = yield* Ref.get(queryContext);
          // Continuations keep the live process regardless of selection; one the process can
          // run live still applies, so a thread that only wakes follows its model change.
          if (
            live !== null &&
            live.nativeThreadId === nativeThreadId &&
            !hasClaudeQueryEnded(live) &&
            isClaudeProviderContinuationTurn(turnInput)
          ) {
            const continuationSelection = compileClaudeModelSelection(
              turnInput.modelSelection,
              yield* routedCatalogFor(live),
            );
            yield* awaitSelectionApply;
            if (
              live.selection.queryIdentity !== continuationSelection.queryIdentity &&
              canApplyClaudeSelectionLive(live.selection, continuationSelection) &&
              (live.selection.apiModelId === continuationSelection.apiModelId ||
                live.openedPermissionMode === queryPolicy.permissionMode)
            ) {
              // The wake is already in flight on the process's model; this applies to later wakes.
              yield* applySelectionBeforeWake(live, continuationSelection);
            }
            return live;
          }
          let mcpSession = yield* mcpSessions.read(turnInput.threadId);
          if (mcpSession?.refreshGatewayTools) {
            mcpSession = yield* mcpSession.refreshGatewayTools(turnInput.appThread);
          }
          // Claude Code defers its goal Stop hook only for its own background tasks, so a goal
          // re-prompts in a loop while T3 work that will wake this thread is still running.
          const onStop: HookCallback = (hookInput) =>
            runPromise(
              Effect.gen(function* () {
                const activeNativeThreadId =
                  (yield* Ref.get(queryContext))?.nativeThreadId ?? nativeThreadId;
                if (hookInput.hook_event_name === "Stop" && hookInput.session_crons !== undefined) {
                  if (hookInput.session_crons.length > 0) {
                    sessionCronsByNativeThread.set(activeNativeThreadId, hookInput.session_crons);
                  } else {
                    sessionCronsByNativeThread.delete(activeNativeThreadId);
                  }
                }
                if (goalsByNativeThread.get(activeNativeThreadId)?.status !== "active") return {};
                const pendingWake = (yield* mcpSessions.read(turnInput.threadId))?.hasPendingWake;
                return pendingWake !== undefined && (yield* pendingWake) ? { continue: false } : {};
              }),
            );
          const onPreToolUse: HookCallback = (hookInput) =>
            runPromise(
              Effect.gen(function* () {
                if (
                  hookInput.hook_event_name !== "PreToolUse" ||
                  // Claude reads the steer between its own calls, not a subagent's.
                  hookInput.agent_id !== undefined
                ) {
                  return {};
                }
                const context = yield* Ref.get(activeTurn);
                if (context === null) return {};
                const now = yield* Clock.currentTimeMillis;
                if (!isCallStopped(context, hookInput.tool_use_id, now)) return {};
                context.skippedForSteer.add(hookInput.tool_use_id);
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse" as const,
                    permissionDecision: "deny" as const,
                    permissionDecisionReason: STEER_SKIPPED_CALL_REASON,
                  },
                };
              }),
            );
          const mcpOverrides = claudeMcpQueryOverrides({
            mcpSession,
            readOnlySandbox:
              sandboxPolicyKindForClaudeRuntimePolicy(turnInput.runtimePolicy) === "readOnly",
            ...(queryPolicy.allowedTools === undefined
              ? {}
              : { allowedTools: queryPolicy.allowedTools }),
          });
          const environmentKey = ProviderAdapter.runtimePolicyEnvironmentKey(
            turnInput.runtimePolicy,
          );
          const openedQueryPolicyKey = claudeEffectiveQueryPolicyKey(
            queryPolicy,
            { ...mcpOverrides, environmentKey },
            turnInput.runtimePolicy.workspace,
          );
          const t3McpServer = mcpOverrides.mcpServers?.[CLAUDE_T3_MCP_SERVER];
          const backgroundWorkPolicyKey = claudeEffectiveQueryPolicyKey(queryPolicy, {
            ...(mcpOverrides.allowedTools && { allowedTools: mcpOverrides.allowedTools }),
            // The process needs T3's current credential; the user's servers and skills can wait.
            ...(t3McpServer && { mcpServers: { [CLAUDE_T3_MCP_SERVER]: t3McpServer } }),
            environmentKey: ProviderAdapter.runtimePolicyEnvironmentAccountKey(
              turnInput.runtimePolicy,
            ),
          });
          const resumeSessionAt = yield* getNativeConversationHeadId(turnInput.providerThread);
          const existing = yield* Ref.get(queryContext);
          // A resumed session restores recurring crons, which can last weeks, except on older
          // CLIs or when created before a /clear.
          const restoredCrons = (live: ClaudeLiveQueryContext) => {
            const version = live.claudeCodeVersion;
            return live.nativeThreadId !== nativeThreadId ||
              resumeSessionAt !== undefined ||
              (live.options.sessionId ?? live.options.resume) !== live.nativeThreadId ||
              version === undefined ||
              !parseSemver(version) ||
              compareSemverVersions(version, CLAUDE_RESUME_RESTORES_CRONS_VERSION) < 0
              ? []
              : (sessionCronsByNativeThread.get(nativeThreadId) ?? []).filter(
                  (cron) => cron.recurring,
                );
          };
          const losesScheduleOnRestart = (live: ClaudeLiveQueryContext) =>
            scheduledWakeupsByNativeThread.has(live.nativeThreadId) ||
            (sessionCronsByNativeThread.get(live.nativeThreadId)?.length ?? 0) >
              restoredCrons(live).length;
          // Only a tool change waits for scheduled work. Anything else that needs a new process
          // replaces it, as it does when no tools changed.
          const defersToolsForSchedule = (live: ClaudeLiveQueryContext) =>
            losesScheduleOnRestart(live) &&
            claudeEffectiveQueryPolicyKey(
              queryPolicy,
              {
                ...mcpOverrides,
                environmentKey: ProviderAdapter.runtimePolicyEnvironmentKey(live.runtimePolicy),
              },
              live.runtimePolicy.workspace,
            ) === openedQueryPolicyKey;
          const holdsBackgroundWork = Effect.fnUntraced(function* (live: ClaudeLiveQueryContext) {
            return (
              (yield* liveProcessRunsBackgroundWork(live)) ||
              (yield* owedWakeTasksForNativeThread(live.nativeThreadId)).length > 0 ||
              defersToolsForSchedule(live)
            );
          });
          // A changed folder list, renewed token, MCP server or skill switch alone must not end
          // background work, including a finished task whose notification has not arrived yet; a
          // later process picks them up.
          const queryPolicyKey =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            !hasClaudeQueryEnded(existing) &&
            existing.queryPolicyKey !== openedQueryPolicyKey &&
            existing.backgroundWorkPolicyKey === backgroundWorkPolicyKey &&
            ((yield* holdsBackgroundWork(existing)) || openAppToolCalls.size > 0)
              ? existing.queryPolicyKey
              : openedQueryPolicyKey;
          // A lost command server only stops its own tools, so background and scheduled work
          // outrank it. Read at each check: the work can end while this turn is still being prepared.
          const needsStdioRoute = Effect.fnUntraced(function* (live: ClaudeLiveQueryContext) {
            return live.query.lostStdioRoute?.() === true && !(yield* holdsBackgroundWork(live));
          });
          const promptSuggestionsSetting = yield* promptSuggestionsEnabled;
          const promptSuggestions = canSuggestPrompt(turnInput) && promptSuggestionsSetting;
          let replaceIdleProcess = false;
          if (
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            // A pinned head already decides where a fresh process resumes.
            resumeSessionAt === undefined
          ) {
            // Decided before the transcript read: with no pending wakeup then, none can fire during it.
            const keepsWork =
              (yield* liveProcessRunsBackgroundWork(existing)) ||
              openAppToolCalls.size > 0 ||
              scheduledWakeupsByNativeThread.has(nativeThreadId) ||
              (yield* holdsBufferedWake(
                nativeThreadId,
                (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [],
              ));
            // The SDK fixes suggestions at launch. Resume with the new option only when no work
            // would be lost, and keep a warm query enabled across automated wakes while the setting is on.
            if (
              existing.options.promptSuggestions !== promptSuggestions &&
              (promptSuggestions || !promptSuggestionsSetting) &&
              !keepsWork &&
              !heldTurnNotificationsByNativeThread.has(nativeThreadId) &&
              !sessionCronsByNativeThread.has(nativeThreadId) &&
              goalsByNativeThread.get(nativeThreadId)?.status !== "active" &&
              (yield* owedWakeTasksForNativeThread(nativeThreadId)).length === 0 &&
              !(yield* existing.query.hasListeningServer)
            ) {
              replaceIdleProcess = true;
            } else if (yield* transcriptGoesPast(existing, existing.emittedMessageUuids)) {
              if (keepsWork) {
                yield* Effect.logWarning(
                  "orchestration-v2.claude-stale-process-kept-for-background-work",
                  { threadId: turnInput.threadId, nativeThreadId },
                );
              } else {
                replaceIdleProcess = true;
              }
            }
          }
          const reuseLaunchSettings =
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing);
          const readLaunchSettings = readClaudeLaunchArgSettings({
            settings: adapterOptions.settings,
            cwd: turnInput.runtimePolicy.cwd,
            fileSystem,
            path,
          });
          let launchArgSettings = reuseLaunchSettings
            ? existing.launchArgSettings
            : yield* readLaunchSettings;
          let catalog = yield* routeModelCatalog(
            modelCatalog,
            turnInput.runtimePolicy.cwd,
            launchArgSettings,
          );
          let compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          yield* awaitSelectionApply;
          // Once an update replaces the running CLI, a model other than the one
          // it started with moves to the new CLI unless background work is active.
          const startsUpdatedProgram =
            !turnInput.resume &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            existing.startedWithApiModelId !== compiledSelection.apiModelId &&
            claudeProgramWasReplaced(existing.program, yield* readProgram) &&
            !(yield* liveProcessRunsBackgroundWork(existing)) &&
            !(yield* existing.query.hasListeningServer);
          const canReuse =
            !startsUpdatedProgram &&
            existing !== null &&
            existing.nativeThreadId === nativeThreadId &&
            existing.queryPolicyKey === queryPolicyKey &&
            !hasClaudeQueryEnded(existing) &&
            // A resume opens a new process, unless that would end background work.
            (!turnInput.resume || (yield* liveProcessRunsBackgroundWork(existing))) &&
            !replaceIdleProcess &&
            (existing.selection.queryIdentity === compiledSelection.queryIdentity ||
              (canApplyClaudeSelectionLive(existing.selection, compiledSelection) &&
                (existing.selection.apiModelId === compiledSelection.apiModelId ||
                  existing.openedPermissionMode === queryPolicy.permissionMode)));
          // Switching off the gateway revokes the CLI's URLs without changing the configured commands.
          if (
            canReuse &&
            existing.selection.queryIdentity !== compiledSelection.queryIdentity &&
            !(yield* needsStdioRoute(existing))
          ) {
            // Claude Code refuses some switches, such as to a model the organization restricts.
            // The replacement process starts on the pick, and Claude Code settles the model there.
            yield* applySelectionLive(existing, compiledSelection).pipe(
              Effect.catchTags({
                ClaudeAgentSdkQueryRunnerError: (cause) =>
                  Effect.logWarning("orchestration-v2.claude-live-selection-refused", { cause }),
              }),
            );
          }
          if (
            canReuse &&
            !hasClaudeQueryEnded(existing) &&
            !(yield* needsStdioRoute(existing)) &&
            existing.selection.queryIdentity === compiledSelection.queryIdentity
          ) {
            // A denied ExitPlanMode leaves Claude in plan mode. Restore only from plan:
            // Auto/default may reflect a policy restriction that forbids restoring bypass.
            if (existing.permissionMode === "plan" && existing.openedPermissionMode !== "plan") {
              existing.permissionMode = yield* existing.query
                .setPermissionMode(existing.openedPermissionMode)
                .pipe(
                  Effect.as(existing.openedPermissionMode),
                  Effect.catchTags({
                    ClaudeAgentSdkQueryRunnerError: (error) =>
                      existing.openedPermissionMode === "bypassPermissions"
                        ? existing.query
                            .setPermissionMode("default")
                            .pipe(Effect.as("default" as const))
                        : Effect.fail(error),
                  }),
                );
            }
            if (
              (yield* Ref.get(queryContext)) === existing &&
              !hasClaudeQueryEnded(existing) &&
              !(yield* needsStdioRoute(existing))
            ) {
              return existing;
            }
          }

          // Replacing this thread's process kills its background work, even with a new native identity.
          if (
            existing !== null &&
            (yield* Ref.get(queryContext)) === existing &&
            (existing.nativeThreadId === nativeThreadId ||
              existing.lastTurn?.input.threadId === turnInput.threadId) &&
            !hasClaudeQueryEnded(existing) &&
            (yield* liveProcessRunsBackgroundWork(existing))
          ) {
            return yield* new ClaudeBackgroundWorkBlocksQueryReplacementError({
              reason: claudeReplacementReason(existing, {
                turn: turnInput,
                nativeThreadId,
                queryPolicy,
                queryPolicyKey,
                mcpOverrides,
                selection: compiledSelection,
                selectionAppliesLive: canReuse,
              }),
            });
          }

          if (reuseLaunchSettings) {
            launchArgSettings = yield* readLaunchSettings;
            catalog = yield* routeModelCatalog(
              modelCatalog,
              turnInput.runtimePolicy.cwd,
              launchArgSettings,
            );
            compiledSelection = compileClaudeModelSelection(turnInput.modelSelection, catalog);
          }

          // Read before closing the live process so a bad path leaves it running.
          const [appendSystemPromptFileText, startupEnvSettings, claudeInChrome] =
            yield* Effect.all(
              [
                readClaudeAppendSystemPromptFile({
                  settings: adapterOptions.settings,
                  cwd: turnInput.runtimePolicy.cwd,
                  fileSystem,
                  path,
                }),
                resolveStartupSettings(turnInput.runtimePolicy.cwd, launchArgSettings),
                resolveClaudeInChrome(
                  mcpSession?.capabilities?.has("preview") === true,
                  turnInput.runtimePolicy.cwd,
                ),
              ],
              { concurrency: "unbounded" },
            );
          const { toolSearchOverride, allowMcpRetry } = startupEnvSettings;
          const closingExisting =
            existing !== null && (yield* Ref.get(queryContext)) === existing ? existing : null;
          const closedExistingNativeThreadId =
            closingExisting !== null ? closingExisting.nativeThreadId : null;
          // While its exit waits to be handled, the work it lost has to be reported from here.
          const hasUnhandledExit = Effect.suspend(() =>
            closingExisting === null || !closingExisting.streamEnded || closingExisting.stopping
              ? Effect.succeed(false)
              : Effect.map(Deferred.isDone(closingExisting.closed), (handled) => !handled),
          );
          for (const [originId, adoptedId] of clearedNativeSessions) {
            if (
              originId === nativeThreadId ||
              adoptedId === nativeThreadId ||
              (closedExistingNativeThreadId !== null &&
                (originId === closedExistingNativeThreadId ||
                  adoptedId === closedExistingNativeThreadId))
            ) {
              clearedNativeSessions.delete(originId);
            }
          }
          // Claude reports its crons only when a turn completes, and this one may fail.
          const carriedCrons =
            closingExisting !== null && !hasClaudeQueryEnded(closingExisting)
              ? restoredCrons(closingExisting)
              : [];
          if (closingExisting !== null) {
            // A process that already exited was not stopped, so its subagents end as failed.
            if (!closingExisting.streamEnded) yield* markQueryStopping(closingExisting);
            yield* closingExisting.query.close.pipe(Effect.ignore);
            if (closingExisting.nativeThreadId !== nativeThreadId) {
              yield* resetBackgroundTaskStateForNativeThreadProcess(
                closingExisting.nativeThreadId,
                {
                  status: "idle",
                  exitedUnexpectedly: yield* hasUnhandledExit,
                  dropWakes: true,
                },
              );
            }
          }

          const openedWithResume = (yield* Ref.get(openedNativeThreads)).has(nativeThreadId);
          // Idle release loses openedNativeThreads; persisted turns still require resume to avoid "already in use".
          const hasPersistedProviderTurn =
            turnInput.nativeThreadHasTurns ?? turnInput.providerTurnOrdinal > 1;
          const shouldResume =
            resumeSessionAt !== undefined || openedWithResume || hasPersistedProviderTurn;
          const sdkSettings = withThreadSkillSettings(
            launchArgSettings === undefined
              ? undefined
              : claudeSdkLaunchArgSettings(launchArgSettings),
            mcpOverrides.sdkSettings,
          );
          const captain = McpProviderSession.isCaptainSession(mcpSession);
          const queryOptions = makeClaudeQueryOptions({
            agentFeedback: turnInput.agentFeedback ?? "off",
            modelSelection: turnInput.modelSelection,
            modelCatalog: catalog,
            nativeThreadId,
            title: turnInput.appThread.title,
            resume: shouldResume,
            ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            cwd: turnInput.runtimePolicy.cwd,
            ...(turnInput.runtimePolicy.workspace === undefined
              ? {}
              : { workspace: turnInput.runtimePolicy.workspace }),
            attachmentsDir,
            settings: adapterOptions.settings,
            promptSuggestions,
            ...(sdkSettings === undefined ? {} : { sdkSettings }),
            environment: claudeQueryEnvironment(
              {
                ...adapterOptions.environment,
                ...ProviderAdapter.runtimePolicyEnvironment(turnInput.runtimePolicy),
              },
              turnInput.appThread,
              turnInput.appThread.lineage.relationshipToParent === "subagent"
                ? yield* resolveSubagentPromptCacheTtl(turnInput.runtimePolicy.cwd)
                : undefined,
              shouldResume,
            ),
            captain,
            managedMcpConfig:
              captain &&
              (yield* hasClaudeManagedMcpConfig().pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              )),
            tools: queryPolicy.tools ?? CLAUDE_CODE_PRESET_TOOLS,
            ...(mcpOverrides.allowedTools === undefined
              ? {}
              : { allowedTools: mcpOverrides.allowedTools }),
            ...(mcpOverrides.mcpServers === undefined
              ? {}
              : { mcpServers: mcpOverrides.mcpServers }),
            browserToolsAvailable: mcpSession?.capabilities?.has("preview") === true,
            deviceToolsAvailable: mcpSession?.capabilities?.has("device") === true,
            homeWidgetsAvailable: Option.exists(
              yield* Effect.serviceOption(FeatureFlags.FeatureFlags),
              (flags) => flags.homeWidgets,
            ),
            permissionMode: queryPolicy.permissionMode,
            ...(queryPolicy.allowDangerouslySkipPermissions === undefined
              ? {}
              : {
                  allowDangerouslySkipPermissions: queryPolicy.allowDangerouslySkipPermissions,
                }),
            canUseTool,
            onUserDialog,
            onElicitation,
            onStop,
            onPreToolUse,
            supportedDialogKinds: ["resume_return"],
            ...(appendSystemPromptFileText === undefined ? {} : { appendSystemPromptFileText }),
            ...(toolSearchOverride === undefined ? {} : { toolSearchOverride }),
            claudeInChrome,
          });
          if (shouldResume) {
            yield* adoptClaudeSessionTaskList({
              environment: adapterOptions.environment,
              cwd: turnInput.runtimePolicy.cwd,
              threadId: turnInput.threadId,
              resumedSessionId: nativeThreadId,
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
            );
          }
          const resolvedTurnCwd = yield* fileSystem
            .realPath(turnInput.runtimePolicy.cwd ?? ".")
            .pipe(Effect.orElseSucceed(() => turnInput.runtimePolicy.cwd));
          const now = yield* Clock.currentTimeMillis;
          for (const [key, until] of stalledMcpServers)
            if (until <= now) stalledMcpServers.delete(key);
          const canRetryMcp = allowMcpRetry && !hasMcpWait(turnInput.runtimePolicy.environment);
          // After MCP setup, restore the launch or resume label until Claude's first message.
          const openPhase = shouldResume ? "resume" : "launch";
          const launchToken = launchArgSettings?.env?.CLAUDE_CODE_OAUTH_TOKEN;
          // Read the program and login after waiting for an installation to finish.
          const openQueryRuntime = reportStartupPhase(openPhase).pipe(
            Effect.andThen(readProgram),
            Effect.bindTo("program"),
            Effect.bind("loginCurrent", () =>
              Effect.gen(function* () {
                if (!adapterOptions.captureUsageLogin) return undefined;
                const token =
                  typeof launchToken === "string"
                    ? launchToken
                    : yield* readClaudeProjectOAuthToken(
                        turnInput.runtimePolicy.cwd,
                        fileSystem,
                        path,
                        claudeSettingSources(adapterOptions.settings.launchArgs),
                      );
                return yield* adapterOptions.captureUsageLogin(token);
              }),
            ),
            Effect.flatMap(({ program, loginCurrent }) =>
              queryRunner
                .open({
                  threadId: turnInput.threadId,
                  providerSessionId: input.providerSessionId,
                  options: queryOptions,
                  mcpSession,
                  ...(canRetryMcp &&
                    stalledMcpServers.size > 0 && {
                      forgetMcpTimeouts: () => stalledMcpServers.clear(),
                      retryMcpInBackground: (name) =>
                        stalledMcpServers.has(startupKey(queryOptions, program, name)),
                    }),
                  ...(turnInput.resume ? { resume: true } : {}),
                  onStartupPhase: (phase) => reportStartupPhase(phase ?? openPhase),
                })
                .pipe(
                  Effect.map((querySession) => ({ program, querySession, loginCurrent })),
                  Effect.ensuring(Effect.suspend(() => reportStartupPhase(openPhase))),
                ),
            ),
          );
          // The SDK spawns the CLI when a query opens, so only the open waits for a provider update.
          const { program, querySession, loginCurrent } = yield* (
            adapterOptions.installationGate === undefined
              ? openQueryRuntime
              : adapterOptions.installationGate.execute(adapterOptions.instanceId, openQueryRuntime)
          ).pipe(
            Effect.onError(() =>
              closedExistingNativeThreadId === nativeThreadId
                ? Effect.gen(function* () {
                    yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                      status: "idle",
                      exitedUnexpectedly: yield* hasUnhandledExit,
                      dropWakes: true,
                    });
                  })
                : Effect.void,
            ),
          );
          if (loginCurrent) queryLogins.set(querySession, loginCurrent);
          // A new session's spawn applied this turn's title. A resume keeps the session's stored
          // title, so the last applied one stays authoritative until a turn compares again.
          if (!shouldResume) {
            appliedSessionTitles.set(nativeThreadId, turnInput.appThread.title);
          }
          for (const server of querySession.unavailableMcpServers ?? []) {
            yield* mcpSessions.reportStartup(
              turnInput.threadId,
              adapterOptions.instanceId,
              server,
              {
                canDisable: true,
              },
              { settings: yield* currentSettings },
            );
          }
          yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
            status: "active",
            restoredCrons: carriedCrons,
            exitedUnexpectedly:
              closedExistingNativeThreadId === nativeThreadId && (yield* hasUnhandledExit),
          });
          const closed = yield* Deferred.make<void, never>();
          // A new process reads its own compaction point; the old one's is not carried over.
          autoCompactThresholds.delete(nativeThreadId);
          const taskOutputRoot = claudeTaskOutputRoot(
            adapterOptions.environment,
            path,
            resolvedTurnCwd,
            hostPlatform,
          );
          const context: ClaudeLiveQueryContext = {
            options: queryOptions,
            runtimePolicy: turnInput.runtimePolicy,
            queryPolicy,
            mcpOverrides,
            nativeThreadId,
            settingsCwd: turnInput.runtimePolicy.cwd,
            launchArgSettings,
            query: querySession,
            queryPolicyKey: openedQueryPolicyKey,
            backgroundWorkPolicyKey,
            selection: compiledSelection,
            pendingSelection: undefined,
            program,
            startedWithApiModelId: compiledSelection.apiModelId,
            closed,
            lastTurn: null,
            promptEchoMode: "unknown",
            requestedPermissionMode: queryOptions.permissionMode,
            openedPermissionMode: queryOptions.permissionMode,
            resumed: shouldResume,
            receivedInit: false,
            endedTurn: false,
            unprovenInit: undefined,
            replyProgress: { inTurn: false, notice: undefined },
            canRetryMcp,
            checkMcpStartup: false,
            capabilities: new Set(),
            claudeCodeVersion: undefined,
            resumesAtThinking: false,
            permissionMode: queryOptions.permissionMode,
            stopping: false,
            exitCause: undefined,
            streamEnded: false,
            handedOffSubagents: new Set(),
            subagentsFromEarlierProcesses: new Set(
              [...(yield* Ref.get(sessionSubagentsByTaskId)).values()].filter(
                (subagent) => subagent.task.status === "running",
              ),
            ),
            modelLedger: shouldResume ? modelLedgers.get(nativeThreadId) : new Map(),
            taskOutputRoot,
            taskOutputProjectDir: yield* Ref.make(
              path.join(taskOutputRoot ?? "", claudeProjectFolder(resolvedTurnCwd ?? "")),
            ),
            fallbackTaskOutputRoots: yield* Effect.cached(
              settingsTaskOutputRoots(resolvedTurnCwd, launchArgSettings),
            ),
            emittedMessageUuids: new Set(),
            openBackgroundWaits: new Map(),
            transcriptPath: undefined,
            hasSkillHooks: false,
          };
          // One step, so the replaced process cannot exit between the install and the handoff.
          yield* Ref.update(queryContext, (replaced) => {
            if (replaced !== null) {
              replaced.handedOffSubagents = new Set(
                [...context.subagentsFromEarlierProcesses].filter(
                  (subagent) => !replaced.subagentsFromEarlierProcesses.has(subagent),
                ),
              );
            }
            return context;
          });
          yield* signalBackgroundWaitChange;
          if (shouldResume) {
            yield* markOpenedNativeThread(nativeThreadId);
          }
          const newestTaskRuns = new Map<string, string>();
          yield* querySession.messages.pipe(
            Stream.runForEach((message) =>
              sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if (
                    message.type === "system" &&
                    (message.subtype === "task_started" ||
                      message.subtype === "task_progress" ||
                      message.subtype === "task_notification") &&
                    message.run_id !== undefined
                  ) {
                    // Run ids of one task sort in the order its runs opened, so an older one is late.
                    if (message.run_id < (newestTaskRuns.get(message.task_id) ?? "")) return;
                    newestTaskRuns.set(message.task_id, message.run_id);
                  }
                  let firstInit = false;
                  if (
                    (message.type === "assistant" || message.type === "user") &&
                    message.parent_tool_use_id === null &&
                    message.uuid !== undefined
                  ) {
                    context.emittedMessageUuids.add(message.uuid);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    message.session_id.length > 0 &&
                    message.session_id !== context.nativeThreadId
                  ) {
                    yield* adoptNativeSessionId(context, message.session_id);
                  }
                  if (
                    !context.stopping &&
                    message.type === "system" &&
                    message.subtype === "init" &&
                    !context.receivedInit
                  ) {
                    firstInit = true;
                    context.openedPermissionMode =
                      message.permissionMode ?? context.openedPermissionMode;
                    context.receivedInit = true;
                    context.capabilities = new Set(message.capabilities ?? []);
                    context.claudeCodeVersion = message.claude_code_version;
                    context.resumesAtThinking =
                      message.claude_code_version !== undefined &&
                      compareSemverVersions(
                        message.claude_code_version,
                        CLAUDE_RESUMES_AT_THINKING_VERSION,
                      ) >= 0;
                    if (
                      shouldResume &&
                      !claudeResumeRestoresModelLedger(message.claude_code_version)
                    ) {
                      context.modelLedger = new Map();
                    }
                  }
                  if (message.type === "system" && message.subtype === "init") {
                    for (const server of message.mcp_servers ?? []) {
                      if (server.status === "connected") {
                        if (stalledMcpServers.size && queryOptions.mcpServers?.[server.name])
                          stalledMcpServers.delete(startupKey(queryOptions, program, server.name));
                        yield* mcpSessions.reportStartup(
                          turnInput.threadId,
                          adapterOptions.instanceId,
                          server.name,
                          null,
                          { everyProject: isEveryProjectMcpSource(server.source) },
                        );
                      }
                    }
                    // Recorded frames from older CLIs can omit the list.
                    context.checkMcpStartup = (message.mcp_servers ?? []).some(
                      (server) =>
                        (server.status === "pending" ||
                          server.status === "needs-auth" ||
                          // A server T3 relays fails when T3 must sign it in again.
                          server.status === "failed") &&
                        // claude.ai connectors the user never connected need a sign-in too.
                        !server.name.startsWith("claude.ai "),
                    );
                  }
                  if (
                    message.type === "system" &&
                    (message.subtype === "init" || message.subtype === "status") &&
                    message.permissionMode !== undefined
                  ) {
                    context.permissionMode = message.permissionMode;
                  }
                  if (message.type === "result") {
                    const ledger = claudeModelLedger(message.modelUsage);
                    const growth = claudeLedgerDelta(context.modelLedger, ledger);
                    if (growth !== undefined) resultLedgerUsage.set(message, growth);
                    // A ledger that went backwards cannot anchor the next turn's growth.
                    context.modelLedger =
                      growth === undefined && context.modelLedger !== undefined
                        ? undefined
                        : ledger;
                    // A stopping process's late result must not replace its successor's anchor.
                    if (!context.stopping) {
                      if (context.modelLedger === undefined)
                        modelLedgers.delete(context.nativeThreadId);
                      else modelLedgers.set(context.nativeThreadId, context.modelLedger);
                    }
                    for (const [model, window] of claudeReportedContextWindows(
                      message.modelUsage,
                    )) {
                      if (reportedContextWindows.get(model) === window) continue;
                      reportedContextWindows.set(model, window);
                      resultsReportingNewContextWindow.add(message);
                    }
                  }
                  const isInit = message.type === "system" && message.subtype === "init";
                  const reportedCwd = turnInput.runtimePolicy.cwd;
                  if (firstInit) {
                    const live =
                      !context.stopping && (yield* Ref.get(queryContext))?.query === querySession;
                    if (live) {
                      yield* markOpenedNativeThread(context.nativeThreadId);
                      if (reportedCwd !== null && adapterOptions.onSessionInit) {
                        yield* adapterOptions.onSessionInit(reportedCwd);
                      }
                    }
                  }
                  // A new process reports subagents lost in a crash as stopped, as if T3 had asked.
                  if (
                    message.type === "system" &&
                    (message.subtype === "task_started" ||
                      message.subtype === "task_notification") &&
                    crashedSubagentIds.delete(message.task_id) &&
                    message.subtype === "task_notification" &&
                    message.status === "stopped"
                  ) {
                    return;
                  }
                  // Tracked as frames arrive: handling can hold a start back, or replay an old one.
                  if (message.type === "system" && message.subtype === "task_started") {
                    if (message.is_backgrounded === false && !isClaudeNonSubagentTask(message)) {
                      foregroundLaunchedSubagentTaskIds.add(message.task_id);
                    } else {
                      foregroundLaunchedSubagentTaskIds.delete(message.task_id);
                    }
                  } else if (message.type === "system" && message.subtype === "task_notification") {
                    foregroundLaunchedSubagentTaskIds.delete(message.task_id);
                  }
                  if (
                    message.type !== "system" ||
                    message.subtype !== "task_notification" ||
                    !(yield* isNestedSubagentTask(message.task_id))
                  ) {
                    trackClaudeReplyProgress(context.replyProgress, message);
                  }
                  const endsTurn =
                    message.type === "result" && !isClaudeEmptyTaskNotificationSuccess(message);
                  // Settling the turn can start a queued one, which reads this to use a summary.
                  if (endsTurn) context.endedTurn = true;
                  yield* handleSdkMessage({ query: querySession, message });
                  if (endsTurn) context.unprovenInit = undefined;
                  if (isInit) {
                    const turn = yield* Ref.get(activeTurn);
                    if (turn !== null) yield* announceAutoFallback(turn, context);
                  }
                }),
              ),
            ),
            // Before the exit waits for the lock or a transcript, a new process can already report them.
            Effect.ensuring(
              Effect.sync(() => {
                if (context.stopping) return;
                for (const [taskId, { task }] of Ref.getUnsafe(sessionSubagentsByTaskId)) {
                  if (task.status === "running") crashedSubagentIds.add(taskId);
                }
              }),
            ),
            Effect.exit,
            Effect.tap(() => {
              context.streamEnded = true;
              return releaseBackgroundWaits(context);
            }),
            Effect.flatMap(
              Effect.fnUntraced(function* (exit: ClaudeQueryStreamExit) {
                if (exit._tag === "Failure") {
                  context.exitCause = exit.cause;
                  if (isClaudeConversationNotFound(exit.cause)) {
                    missingNativeThreads.add(context.nativeThreadId);
                  }
                }
                const heldContext = yield* Ref.get(activeTurn);
                if (
                  (yield* Ref.get(queryContext))?.query === querySession &&
                  heldContext !== null &&
                  heldContext.heldRootFrames.length > 0
                ) {
                  yield* releaseHeldRootFrames(heldContext);
                }
                const ownsLiveQuery = yield* Ref.modify(queryContext, (current) =>
                  current?.query === querySession ? [true, null] : [false, current],
                );
                if (ownsLiveQuery) {
                  yield* finalizeActiveTurnAfterQueryExit(
                    context,
                    exit._tag === "Failure" ? exit.cause : undefined,
                  );
                  yield* endSubagentCallsOfClosedQuery(
                    context.nativeThreadId,
                    context.stopping ? "interrupted" : "failed",
                  );
                } else {
                  yield* endSubagentsOfReplacedQuery(context);
                }
                // A continuation can still be replaying buffered frames, which may include its result.
              }, sdkMessageLock.withPermits(1)),
            ),
            Effect.ensuring(Deferred.succeed(closed, undefined)),
            Effect.forkIn(sessionScope),
          );
          return context;
        });

        const startTurn = Effect.fn("ClaudeAdapter.startTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterTurnInput) {
            const turnCatalog = yield* loadModelCatalog;
            modelCatalog = turnCatalog;
            const startedAt = yield* DateTime.now;
            const nativeThreadId = yield* getNativeThreadId(turnInput.providerThread);
            const nativeTurnId = `turn:${turnInput.attemptId}`;
            // Use fresh uuids: native sessions can outlive this database, and Claude skips previously recorded prompts.
            const promptUuid = isClaudeProviderContinuationTurn(turnInput)
              ? null
              : yield* random.uuidV4().pipe(
                  Effect.filterOrFail(isClaudePromptUuid),
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Failed to allocate a Claude prompt uuid.",
                        payload: cause,
                      }),
                  ),
                );
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: CLAUDE_PROVIDER,
              nativeTurnId,
            });
            const providerTurnOrdinal = turnInput.providerTurnOrdinal;
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn !== null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${currentTurn.providerTurnId} is still active.`,
                reason: "previous_turn_active",
              });
            }
            const previousQuery = yield* Ref.get(queryContext);
            if (previousQuery?.streamEnded) {
              // Handling the exit can wait on sdkMessageLock; if that is stuck, go on without it.
              yield* Deferred.await(previousQuery.closed).pipe(Effect.timeoutOption("10 seconds"));
            }
            yield* Ref.update(lastTurnRouteByNativeThread, (current) => {
              const updated = new Map(current);
              updated.set(nativeThreadId, {
                threadId: turnInput.threadId,
                providerThreadId: turnInput.providerThread.id,
              });
              return updated;
            });
            const ownThread = yield* withOwnRoster(turnInput.providerThread);
            const ownTasks = ownThread.pendingBackgroundTasks ?? [];
            // A queued turn's snapshot can predate another task's exit.
            const owedWakeTasks = (yield* owedWakeTasksForNativeThread(nativeThreadId)).filter(
              (task) => !ownTasks.some((current) => current.taskId === task.taskId),
            );
            yield* rememberProviderThread(
              owedWakeTasks.length === 0
                ? ownThread
                : { ...ownThread, pendingBackgroundTasks: [...ownTasks, ...owedWakeTasks] },
            );
            if (!goalsByNativeThread.has(nativeThreadId)) {
              goalsByNativeThread.set(nativeThreadId, turnInput.providerThread.goal ?? null);
            }
            if (!pdfBudgets.has(nativeThreadId)) {
              // Older sessions did not record retained attachments. Keep their
              // existing native-image allowance rather than disabling images.
              const used = turnInput.providerThread.nativeMetadata?.claudeAttachmentBudget;
              pdfBudgets.set(nativeThreadId, makeClaudeAttachmentBudget(used));
            }
            if (!deliveredAppContext.has(nativeThreadId)) {
              const recorded = turnInput.providerThread.nativeMetadata?.claudeDeliveredAppContext;
              if (recorded !== undefined) {
                deliveredAppContext.set(nativeThreadId, new Map(Object.entries(recorded)));
              }
            }
            if (!appliedSessionTitles.has(nativeThreadId)) {
              const recordedTitle = turnInput.providerThread.nativeMetadata?.title;
              if (recordedTitle !== undefined && recordedTitle !== null) {
                appliedSessionTitles.set(nativeThreadId, recordedTitle);
              }
            }
            // Plain prompts can launch Claude while skill discovery runs; promotion still needs the
            // installed names cached before the turn begins accepting steers.
            const loadTurnSkills = userInvocableSkills(
              turnInput.runtimePolicy.cwd,
              hookSkills,
            ).pipe(
              Effect.tap((loaded) =>
                Effect.sync(() => {
                  runningTurnSkills.set(turnInput.providerThread.id, {
                    providerTurnId,
                    skills: loaded,
                  });
                }),
              ),
            );
            const needsSkillsBeforeMessage =
              promptUuid !== null &&
              !turnInput.resume &&
              (turnInput.message.attachments.length > 0 ||
                hasClaudeSkillMention(turnInput.message.text.slice(turnInput.inlineContextLength)));
            const [skills, queryPolicy] = yield* Effect.all(
              [
                needsSkillsBeforeMessage ? loadTurnSkills : Effect.undefined,
                queryPolicyForTurn(turnInput),
              ],
              { concurrency: "unbounded" },
            );
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(nativeThreadId)!,
              persistAttachmentBudget(nativeThreadId),
            );
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              compileClaudeModelSelection(turnInput.modelSelection, turnCatalog).promptEffort,
            );
            const appContext = turnInput.appContext ?? [];
            const delivered = deliveredAppContext.get(nativeThreadId);
            let appContextSent = false;
            const userMessage =
              promptUuid === null
                ? null
                : turnInput.resume
                  ? {
                      type: "user" as const,
                      message: {
                        role: "user" as const,
                        content: [{ type: "text" as const, text: CLAUDE_RESUME_PROMPT }],
                      },
                      parent_tool_use_id: null,
                      uuid: promptUuid,
                    }
                  : yield* makeClaudeUserMessageWithAttachments({
                      text: promptText,
                      // Mentions in inline handoff history are history, not this turn's skill.
                      ...(turnInput.inlineContextLength === undefined
                        ? {}
                        : {
                            skillMentionsFrom:
                              promptText.length -
                              turnInput.message.text.slice(turnInput.inlineContextLength).trimEnd()
                                .length,
                          }),
                      attachments: turnInput.message.attachments,
                      attachmentsDir,
                      fileSystem,
                      pdfReservation,
                      ...(skills === undefined ? {} : { skills }),
                      uuid: promptUuid,
                    }).pipe(
                      Effect.map((message) => {
                        const withContext = withClaudeAppContext(
                          message,
                          unseenClaudeAppContext(appContext, delivered),
                          pdfReservation,
                        );
                        appContextSent = withContext !== message;
                        return withContext;
                      }),
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.provideService(Path.Path, path),
                    );
            const [querySession] = yield* Effect.all(
              [
                openQuery(turnInput, nativeThreadId, queryPolicy),
                promptUuid !== null && !needsSkillsBeforeMessage ? loadTurnSkills : Effect.void,
              ],
              { concurrency: "unbounded" },
            );
            // A process kept for its background work takes the resume prompt like any other message.
            const opensResume = turnInput.resume && querySession !== previousQuery;
            yield* applySessionTitle(
              querySession.query,
              querySession.nativeThreadId,
              turnInput.appThread.title,
            );
            const autoCompactWindow = yield* resolveAutoCompactWindow(
              querySession.settingsCwd,
              turnInput.modelSelection,
              querySession.launchArgSettings,
            );
            const context: ActiveClaudeTurnContext = {
              input:
                querySession.nativeThreadId === nativeThreadId
                  ? turnInput
                  : {
                      ...turnInput,
                      providerThread: adoptProviderThread(
                        turnInput.providerThread,
                        querySession.nativeThreadId,
                      ),
                    },
              modelCatalog: turnCatalog,
              autoCompactWindow,
              canPrepareCompaction: yield* Deferred.make<boolean>(),
              queryPolicy: querySession.queryPolicy,
              nativeThreadId: querySession.nativeThreadId,
              nativeTurnId,
              nativeMessageCursor: null,
              resumableEntryUuid: promptUuid ?? undefined,
              providerTurnId,
              providerTurnOrdinal,
              startedAt,
              itemOrdinals: new Map(),
              planIds: new Map(),
              assistant: {
                fallbackText: "",
                earlierFallbackText: "",
                fallbackNativeItemId: `assistant:${turnInput.runId}`,
                emittedNativeItemIds: new Set(),
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                streamItems: new Map(),
                lastReply: null,
                noticeTexts: new Set(),
                abandonedMessageIds: new Set(),
              },
              reasoning: {
                messageId: null,
                streamBlocks: new Map(),
                nextBlockIndex: new Map(),
                snapshotBlockIndex: new Map(),
                lastThinking: null,
                snapshots: new Set(),
                blocks: new Map(),
              },
              streamUsage: null,
              compactionTokens: undefined,
              toolCalls: new Map(),
              streamToolBlocks: new Map(),
              compaction: null,
              ignoredTaskIds: new Set(),
              announcedUsageLimits: new Set(),
              authenticationFailureMessage: undefined,
              rejectedRateLimitTypes: new Set(),
              rateLimitResetTimes: new Map(),
              latestAssistantRateLimit: null,
              compactionFailure: null,
              nativeSessionTitle: null,
              steeredSegmentUsage: [],
              steersClosed: false,
              steeredLedgerUsage: { inputTokens: 0, outputTokens: 0 },
              rootModels: new Set(),
              subagentsByTaskId: new Map(),
              subagentsByToolUseId: new Map(),
              promptUuid,
              promptEcho:
                isClaudeProviderContinuationTurn(turnInput) || opensResume
                  ? "confirmed"
                  : "pending",
              promptStarted: false,
              nativeWakeStarted: false,
              gatedFramesBeforeEcho: 0,
              heldRootFrames: [],
              pendingSteers: new Map(),
              steerUuids: new Set(),
              steerBackgroundMoves: new Map(),
              movedForSteer: new Map(),
              skippedForSteer: new Set(),
              unresolvedToolUseBatches: new Map(),
              blockedToolCalls: new Map(),
              heldResult: undefined,
              executedModel: undefined,
              fastRequested: querySession.selection.settings.fastMode === true,
              fastModeReplySpeed: undefined,
              fastModeRefusal: undefined,
            };
            if (!context.fastRequested) {
              announcedFastModeNotices.delete(querySession.nativeThreadId);
            }
            if (
              !(yield* backgroundCompactionEnabled) ||
              (querySession.query.claimBackgroundCompaction !== undefined &&
                !(yield* querySession.query.claimBackgroundCompaction))
            ) {
              yield* Deferred.succeed(context.canPrepareCompaction, false);
            }
            const attachTurn = Effect.gen(function* () {
              // Set before claiming: a query that exits after the claim finalizes this turn; one that exits before it fails the start.
              yield* Ref.set(activeTurn, context);
              const attached = yield* Ref.modify(queryContext, (current) => {
                if (
                  current?.query !== querySession.query ||
                  // A continuation sends nothing, so it can still replay what an ended process left.
                  (promptUuid === null ? querySession.stopping : hasClaudeQueryEnded(querySession))
                ) {
                  return [false, current];
                }
                if (context.nativeThreadId !== querySession.nativeThreadId) {
                  context.nativeThreadId = querySession.nativeThreadId;
                  context.input = {
                    ...context.input,
                    providerThread: adoptProviderThread(
                      context.input.providerThread,
                      querySession.nativeThreadId,
                    ),
                  };
                }
                querySession.lastTurn = context;
                // A continuation takes over the turn its process may have started.
                if (promptUuid === null && querySession.unprovenInit !== undefined) {
                  context.nativeWakeStarted = true;
                }
                querySession.unprovenInit = undefined;
                return [true, current];
              });
              if (!attached) {
                yield* Ref.update(activeTurn, (current) => (current === context ? null : current));
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
                  ...(querySession.exitCause === undefined
                    ? {}
                    : { cause: querySession.exitCause }),
                });
              }
              if (
                !isClaudeProviderContinuationTurn(turnInput) &&
                permissionModeForClaudeRuntimePolicy(turnInput.runtimePolicy) ===
                  "bypassPermissions" &&
                context.queryPolicy.permissionMode !== "bypassPermissions" &&
                !announcedBypassDowngrades.has(turnInput.threadId)
              ) {
                announcedBypassDowngrades.add(turnInput.threadId);
                if (announcedBypassDowngrades.size > 1000) {
                  const oldest = announcedBypassDowngrades.values().next().value;
                  if (oldest !== undefined) announcedBypassDowngrades.delete(oldest);
                }
                const nativeItemId = `bypass-policy-downgrade:${context.providerTurnId}`;
                const notice =
                  "T3 could not confirm Claude bypass permissions here, so Full access is running with approval checks.";
                yield* emitProviderEvent({
                  type: "turn_item.updated",
                  driver: CLAUDE_PROVIDER,
                  turnItem: {
                    id: idAllocator.derive.turnItemFromProviderItem({
                      driver: CLAUDE_PROVIDER,
                      nativeItemId,
                    }),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId: context.providerTurnId,
                    nativeItemRef: {
                      driver: CLAUDE_PROVIDER,
                      nativeId: nativeItemId,
                      strength: "weak",
                    },
                    parentItemId: null,
                    ordinal: yield* resolveItemOrdinal(context, nativeItemId),
                    type: "system_notice",
                    status: "completed",
                    title: notice,
                    message: notice,
                    startedAt,
                    completedAt: startedAt,
                    updatedAt: startedAt,
                  },
                });
              }
              // An init that arrived before this turn attached, as on a reused session.
              yield* announceAutoFallback(context, querySession);
              yield* emitProviderEvent({
                type: "provider_turn.updated",
                driver: CLAUDE_PROVIDER,
                providerTurn: providerTurnPayload({
                  context,
                  status: "running",
                  completedAt: null,
                }),
              });
              announcedTurn = context;
              yield* announceTurnChange;
            });
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              if (appContextSent) {
                context.appContextOffered = claudeAppContextDigests(appContext);
              }
            };
            const offerUserMessage =
              userMessage === null
                ? Effect.void
                : Effect.suspend(() => startUserTurnForWakeReports(context.nativeThreadId)).pipe(
                    Effect.andThen(
                      Effect.uninterruptibleMask((restore) =>
                        restore(querySession.query.offer(userMessage, commitOffer)).pipe(
                          Effect.tap(() => Effect.sync(commitOffer)),
                        ),
                      ),
                    ),
                  );
            if (userMessage !== null && !opensResume) {
              yield* turnInput.onPromptOffer ?? Effect.void;
              yield* attachTurn;
              const command = claudeCommandName(userMessage);
              if (command !== undefined && hookSkills.has(command))
                querySession.hasSkillHooks = true;
              yield* offerUserMessage;
              return;
            }
            // Transcript reads suspend replay; hold SDK frames until the buffer is applied to preserve order.
            yield* sdkMessageLock.withPermits(1)(
              Effect.gen(function* () {
                yield* attachTurn;
                const nativeThreadId = context.nativeThreadId;
                const buffered = (yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages ?? [];
                const latch = (yield* Ref.get(requestedContinuations)).get(nativeThreadId);
                // This run carries the Monitor tag, which starts no delegated follow-up, so a wake
                // buffered behind the Monitor event is left for a continuation of its own.
                const ownEndIndex =
                  latch?.monitorEvent === true && latch.end !== undefined
                    ? buffered.indexOf(latch.end)
                    : -1;
                const leavesLaterWake =
                  ownEndIndex !== -1 &&
                  (yield* holdsBufferedWake(nativeThreadId, buffered.slice(ownEndIndex + 1)));
                const drained = leavesLaterWake ? buffered.slice(0, ownEndIndex + 1) : buffered;
                yield* Ref.update(requestedContinuations, (current) => {
                  const updated = new Map(current);
                  updated.delete(nativeThreadId);
                  return updated;
                });
                // The subagent wakes this continuation owed are now its run's work.
                const subagents = yield* Ref.get(sessionSubagentsByTaskId);
                if (
                  (yield* Ref.get(lastProviderThreadByNativeThread))
                    .get(nativeThreadId)
                    ?.pendingBackgroundTasks?.some((task) => subagents.has(task.taskId))
                ) {
                  yield* emitRosterUpdate(nativeThreadId, context);
                }
                // A root frame clears the absorbed marker, so behind a split it is the later wake's
                // and stays; the split wake was absorbed when its end is not a result.
                const wakeAbsorbed = leavesLaterWake
                  ? latch?.end?.type !== "result"
                  : (yield* Ref.get(absorbedWakes)).has(nativeThreadId);
                if (!leavesLaterWake) yield* forgetAbsorbedWake(nativeThreadId);
                if (drained.length === 0) {
                  if (turnInput.resume || context.nativeWakeStarted) return;
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  return;
                }
                // Replay the settling result last to avoid rebuffering later frames. A completed turn's result must not settle a newer running turn.
                const lastResultIndex = drained.findLastIndex((entry) => entry.type === "result");
                const tailResult = drained[lastResultIndex];
                const newerTurnRunning =
                  tailResult?.type === "result" &&
                  !tailResult.is_error &&
                  terminalStatusFromResult(tailResult) === "completed" &&
                  drained
                    .slice(lastResultIndex + 1)
                    .some((entry) => isClaudeTurnStartMessage(entry));
                // The CLI can append empty task successes after a failure. Filter
                // those for replay without changing the raw-tail successor guard.
                const replayResultIndex = drained.findLastIndex(
                  (entry) =>
                    entry.type === "result" && !isClaudeEmptyTaskNotificationSuccess(entry),
                );
                const settlingResult = newerTurnRunning
                  ? undefined
                  : drained[replayResultIndex === -1 ? lastResultIndex : replayResultIndex];
                const opaqueReplayTombstones = taskIdSetForNativeThread(
                  yield* Ref.get(opaqueBackgroundTaskReplayTombstonesByNativeThread),
                  nativeThreadId,
                );
                const hasOpaqueTaskNotification = drained.some(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    opaqueReplayTombstones.has(entry.task_id),
                );
                for (const entry of drained) {
                  if (
                    !(yield* Ref.get(wakeBuffers)).get(nativeThreadId)?.messages.includes(entry)
                  ) {
                    continue;
                  }
                  if (entry.type !== "result") {
                    yield* handleSdkMessage({ query: querySession.query, message: entry });
                  } else if (entry !== settlingResult) {
                    // Its turn is part of this run: keep its usage and release the notice it answered.
                    context.heldResult = entry;
                    absorbHeldResult(context);
                    yield* releaseHeldTurnNotifications(
                      nativeThreadId,
                      entry,
                      context.providerTurnId,
                    );
                  }
                  yield* Ref.update(wakeBuffers, (current) => {
                    const buffered = current.get(nativeThreadId);
                    if (buffered === undefined) return current;
                    const index = buffered.messages.indexOf(entry);
                    if (index === -1) return current;
                    const messages = [
                      ...buffered.messages.slice(0, index),
                      ...buffered.messages.slice(index + 1),
                    ];
                    const next = new Map(current);
                    if (messages.length === 0) next.delete(nativeThreadId);
                    else next.set(nativeThreadId, { ...buffered, messages });
                    return next;
                  });
                }
                if (settlingResult !== undefined) {
                  yield* handleSdkMessage({ query: querySession.query, message: settlingResult });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                  return;
                }
                const wakeStart = drained.findLast((entry) => isClaudeRootTurnFrame(entry));
                const wakeSource =
                  wakeStart === undefined ? undefined : bufferedWakeSources.get(wakeStart);
                // Claude starts no turn for a workflow the user stopped, unlike for a stopped agent.
                const onlyStoppedWorkflows = drained.every(
                  (entry) =>
                    entry.type === "system" &&
                    entry.subtype === "task_notification" &&
                    entry.status === "stopped" &&
                    workflowStops.has(entry.task_id),
                );
                if (
                  wakeAbsorbed ||
                  (!context.nativeWakeStarted &&
                    (hasOpaqueTaskNotification ||
                      ((onlyStoppedWorkflows || querySession.streamEnded) && !turnInput.resume)))
                ) {
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (
                  context.nativeWakeStarted &&
                  !turnInput.resume &&
                  wakeSource !== undefined &&
                  wakeSource !== querySession.query
                ) {
                  // The query that wrote this partial reply is gone and never sends its result.
                  // Settle replayed subagents here so finalize sends no stopTask to this query.
                  for (const [taskId, subagent] of yield* Ref.get(sessionSubagentsByTaskId)) {
                    if (
                      subagent.task.status !== "running" ||
                      subagent.task.runId !== context.input.runId
                    ) {
                      continue;
                    }
                    yield* updateClaudeSubagentNode({
                      context,
                      taskId,
                      status: "cancelled",
                      processExited: true,
                      onlyIfRunningInRun: context.input.runId,
                    });
                  }
                  const completedAt = yield* DateTime.now;
                  yield* finalizeActiveTurn({ context, status: "interrupted", completedAt });
                  if (leavesLaterWake) yield* offerBufferedWake(nativeThreadId);
                } else if (!context.nativeWakeStarted && !turnInput.resume) {
                  // The process that reported this work is gone. Its replacement can only report the
                  // loss, which it does as it starts.
                  const reporterIsGone = drained.every((entry) => {
                    const source = bufferedWakeSources.get(entry);
                    return source !== undefined && source !== querySession.query;
                  });
                  yield* Effect.sleep(
                    reporterIsGone ? "10 seconds" : CLAUDE_WAKE_TURN_START_DEADLINE,
                  ).pipe(
                    Effect.andThen(
                      sdkMessageLock.withPermits(1)(
                        Effect.gen(function* () {
                          if (
                            (yield* Ref.get(activeTurn)) !== context ||
                            (yield* Ref.get(queryContext)) !== querySession ||
                            querySession.stopping ||
                            context.nativeWakeStarted ||
                            (yield* Ref.get(interruptedTurns)).has(context.providerTurnId)
                          )
                            return;
                          yield* Effect.logWarning(
                            "orchestration-v2.claude-wake-turn-never-opened",
                            {
                              providerTurnId: context.providerTurnId,
                              nativeThreadId: context.nativeThreadId,
                            },
                          );
                          const completedAt = yield* DateTime.now;
                          yield* finalizeActiveTurn({ context, status: "completed", completedAt });
                        }),
                      ),
                    ),
                    Effect.forkIn(sessionScope),
                  );
                }
              }),
            );
            if (userMessage !== null) {
              yield* sdkMessageLock.withPermits(1)(
                Effect.gen(function* () {
                  if ((yield* Ref.get(activeTurn)) === context) yield* offerUserMessage;
                }),
              );
            }
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.onError(() =>
                Ref.get(activeTurn).pipe(
                  Effect.flatMap((turn) =>
                    turn === null ? reportStartupPhase(undefined) : Effect.void,
                  ),
                ),
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: CLAUDE_PROVIDER,
                    threadId: turnInput.threadId,
                    providerThreadId: turnInput.providerThread.id,
                    runId: turnInput.runId,
                    cause,
                  }),
              ),
            ),
        );

        const interruptTurn = Effect.fn("ClaudeAdapter.interruptTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterInterruptInput) {
            const existing = yield* Ref.get(queryContext);
            const currentTurn = yield* Ref.get(activeTurn);
            const requestedNativeThreadId =
              turnInput.providerThread.nativeThreadRef?.nativeId ?? null;
            const nativeThreadId =
              requestedNativeThreadId === null
                ? null
                : resolveAdoptedNativeThreadId(requestedNativeThreadId);
            if (currentTurn === null && turnInput.requestRuntimeRestart === true) {
              if (nativeThreadId === null) return;
              if (existing === null || existing.nativeThreadId !== nativeThreadId) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
                return;
              }
              yield* closeLiveQueryForNativeThread(nativeThreadId);
              const current = yield* Ref.get(queryContext);
              if (current === null || current.query === existing.query) {
                yield* clearWakeStateForNativeThread(nativeThreadId);
                yield* resetBackgroundTaskStateForNativeThreadProcess(nativeThreadId, {
                  status: "idle",
                });
              }
              return;
            }
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            yield* Ref.update(interruptedTurns, (current) => {
              const next = new Set(current);
              next.add(turnInput.providerTurnId);
              return next;
            });
            // Claude reports these like a command stopped while running, so note them before
            // the interrupt withdraws the requests.
            for (const pending of (yield* Ref.get(pendingRuntimeRequests)).values()) {
              if (pending.type !== "approval" || pending.toolUseId === undefined) continue;
              const toolCall = findToolCall(currentTurn, pending.toolUseId);
              if (toolCall !== undefined) toolCall.stoppedAwaitingApproval = true;
            }
            const isClosed = Deferred.isDone(existing.closed).pipe(
              Effect.map((closed) => closed || existing.streamEnded),
            );
            if (!(yield* isClosed)) {
              yield* existing.query.interrupt.pipe(
                Effect.timeoutOption("10 seconds"),
                // Teardown can close the CLI between the check and the write.
                Effect.catch((error) =>
                  isClosed.pipe(
                    Effect.flatMap((closed) => (closed ? Effect.void : Effect.fail(error))),
                  ),
                ),
              );
              // Stop can leave the stream open until the user decides whether to Force stop.
              yield* releaseBackgroundWaits(existing);
              yield* existing.query.close.pipe(Effect.ignore);
            }
            const closed = yield* Deferred.await(existing.closed).pipe(
              Effect.timeoutOption(CLAUDE_STOP_CONFIRM_TIMEOUT_MS),
            );
            if (Option.isSome(closed)) {
              return;
            }
            // The turn stays open: the CLI may still be working, and the user decides
            // whether to Force stop it.
            yield* Effect.logWarning("orchestration-v2.claude-query-interrupt-timeout", {
              providerSessionId: input.providerSessionId,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
            });
            return yield* new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
              driver: CLAUDE_PROVIDER,
              providerThreadId: turnInput.providerThread.id,
              providerTurnId: turnInput.providerTurnId,
              timeoutMs: CLAUDE_STOP_CONFIRM_TIMEOUT_MS,
            });
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterInterruptTimeoutError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterInterruptError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const steerTurn = Effect.fn("ClaudeAdapter.steerTurn")(
          function* (turnInput: ProviderAdapter.ProviderAdapterSteerInput) {
            modelCatalog = yield* loadModelCatalog;
            const existing = yield* Ref.get(queryContext);
            if (existing === null) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider thread ${turnInput.providerThread.id} has no live query.`,
              });
            }
            const currentTurn = yield* Ref.get(activeTurn);
            if (currentTurn?.providerTurnId !== turnInput.providerTurnId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: `Claude provider turn ${turnInput.providerTurnId} is not the active turn.`,
              });
            }
            // A skill expands only from a `/name` block, which Claude Code holds for a turn of its own,
            // so a steer naming one would sit unread until this turn ends. Declining runs it next.
            if (hasClaudeSkillMention(turnInput.message.text)) {
              const skills = yield* userInvocableSkills(currentTurn.input.runtimePolicy.cwd);
              if (steerInvokesClaudeSkill(turnInput.message.text, skills)) {
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
            }
            // Claude echoes this uuid once it accepts the steer.
            const steerUuid = claudeSteerUuid({
              providerTurnId: turnInput.providerTurnId,
              messageId: turnInput.message.messageId,
            });
            const pdfReservation = yield* reserveClaudePdfBudget(
              pdfBudgets.get(existing.nativeThreadId) ??
                makeClaudeAttachmentBudget({
                  pagesUsed: CLAUDE_ATTACHMENT_MAX_PAGES,
                  bytesUsed: CLAUDE_ATTACHMENT_MAX_BYTES,
                }),
              persistAttachmentBudget(existing.nativeThreadId),
            );
            yield* awaitSelectionApply;
            // A selection sent with the steer applies to the running turn when the live process can switch to it.
            const steerSelection =
              turnInput.modelSelection === undefined
                ? undefined
                : compileClaudeModelSelection(
                    turnInput.modelSelection,
                    yield* routedCatalogFor(existing),
                  );
            const liveSteerSelection =
              steerSelection !== undefined &&
              existing.selection.queryIdentity !== steerSelection.queryIdentity &&
              canApplyClaudeSelectionLive(existing.selection, steerSelection) &&
              (existing.selection.apiModelId === steerSelection.apiModelId ||
                existing.openedPermissionMode === currentTurn.queryPolicy.permissionMode)
                ? steerSelection
                : undefined;
            const promptText = applyClaudePromptEffortPrefix(
              turnInput.message.text,
              (
                liveSteerSelection ??
                compileClaudeModelSelection(
                  currentTurn.input.modelSelection,
                  currentTurn.modelCatalog,
                )
              ).promptEffort,
            );
            const prompt = yield* makeClaudeUserMessageWithAttachments({
              text: promptText,
              attachments: turnInput.message.attachments,
              // "now" can interrupt a reply or a tool that cannot move to the background.
              priority: "next",
              uuid: steerUuid,
              attachmentsDir,
              fileSystem,
              pdfReservation,
            }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Path.Path, path),
            );
            // Claude holds slash-prefixed prompts for a separate turn even at "next" priority.
            // Pasted paths and block comments are literal text, not slash commands.
            const steerMessage: SDKUserMessage =
              promptText.startsWith("/*") || /^\/[^\s/]*\//u.test(promptText)
                ? { ...prompt, client_composed: true }
                : prompt;
            // Notes this turn's prompt or an earlier steer already carried are not sent again.
            const appContext = turnInput.appContext ?? [];
            const seenAppContext =
              currentTurn.appContextOffered ?? deliveredAppContext.get(existing.nativeThreadId);
            const unseenAppContext = unseenClaudeAppContext(appContext, seenAppContext);
            const userMessage = withClaudeAppContext(
              steerMessage,
              unseenAppContext,
              pdfReservation,
            );
            const direct = isDirectUserMessage(turnInput.message);
            // `offer` may call this twice; a second call must not restore notes compaction cleared.
            let offerCommitted = false;
            const appContextCarried =
              userMessage === steerMessage ? undefined : claudeAppContextDigests(unseenAppContext);
            const commitOffer = () => {
              if (offerCommitted) return;
              offerCommitted = true;
              pdfReservation.commit();
              if (appContextCarried !== undefined) {
                currentTurn.appContextOffered = claudeAppContextDigests(appContext);
              }
              // The user has spoken since those calls were blocked. A later block still counts.
              if (direct) passClaudeBlockedCalls(currentTurn);
            };
            if (liveSteerSelection !== undefined) {
              yield* applySelectionLive(existing, liveSteerSelection);
            }
            const messageId = turnInput.message.messageId;
            const requeuedIfUnread = turnInput.requeuedIfUnread === true;
            // The turn can end while the message is prepared or the selection changes, and Claude
            // would run a steer sent after that as a turn nobody asked for. Check, register and send
            // in one scheduler step, so an ending turn never settles a steer Claude did not get.
            const send = Effect.gen(function* () {
              if (
                (yield* Ref.get(activeTurn))?.providerTurnId !== turnInput.providerTurnId ||
                (yield* Ref.get(queryContext)) !== existing ||
                existing.streamEnded ||
                currentTurn.steersClosed
              ) {
                // Its item is still pending, so it becomes the next turn even after a restart.
                return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                  driver: CLAUDE_PROVIDER,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId: turnInput.providerTurnId,
                });
              }
              // Register before offering: Claude can start the steer and end the turn before offer returns.
              currentTurn.steerUuids.add(steerUuid);
              currentTurn.pendingSteers.set(steerUuid, {
                messageId,
                text: turnInput.message.text,
                requeuedIfUnread,
                direct,
                liveQuery: existing,
                pdfReservation,
                appContextCarried,
              });
              yield* stopBatchForSteers(currentTurn);
              yield* emitSteerStatus(currentTurn, messageId, "pending");
              const command = claudeCommandName(userMessage);
              if (command !== undefined && hookSkills.has(command)) existing.hasSkillHooks = true;
              yield* existing.query.offer(userMessage, commitOffer);
            }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY));
            yield* Effect.uninterruptibleMask((restore) =>
              restore(send).pipe(Effect.tap(() => Effect.sync(commitOffer))),
            ).pipe(
              Effect.onError(() =>
                currentTurn.pendingSteers.delete(steerUuid)
                  ? // A steer Claude did not take was not read; a person's steer shows the failure.
                    emitSteerStatus(
                      currentTurn,
                      messageId,
                      requeuedIfUnread ? "cancelled" : "completed",
                    )
                  : Effect.void,
              ),
            );
            yield* scheduleSteerBackgroundMoves(currentTurn, existing);
          },
          (effect, turnInput) =>
            effect.pipe(
              Effect.scoped,
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId: turnInput.providerTurnId,
                      cause,
                    }),
              ),
            ),
        );

        const closeSession = Effect.fnUntraced(function* () {
          const existing = yield* Ref.get(queryContext);
          if (existing !== null) {
            // Marked first so a concurrent Stop skips or tolerates writes to the closing CLI;
            // the scope interrupts the stream fiber, so it may never mark its query closed.
            yield* Deferred.succeed(existing.closed, undefined);
            yield* markQueryStopping(existing);
            yield* existing.query.close.pipe(Effect.ignore);
          }
          yield* Effect.yieldNow;
          yield* queryRunner.assertComplete.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.claude-query-runner-incomplete", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        });

        const closeLiveQueryForNativeThread = Effect.fnUntraced(function* (nativeThreadId: string) {
          const existing = yield* Ref.get(queryContext);
          if (
            existing === null ||
            existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId)
          ) {
            return;
          }

          yield* markQueryStopping(existing);
          yield* existing.query.close.pipe(Effect.ignore);
          const closed = yield* Deferred.await(existing.closed).pipe(
            Effect.timeoutOption("10 seconds"),
          );
          if (Option.isSome(closed)) {
            return;
          }

          yield* Effect.logWarning("orchestration-v2.claude-query-close-timeout-before-fork", {
            providerSessionId: input.providerSessionId,
            nativeThreadId,
          });
          const ownedLiveQuery = yield* Ref.modify(queryContext, (current) =>
            current?.query === existing.query ? [true, null] : [false, current],
          );
          if (ownedLiveQuery) {
            yield* finalizeActiveTurnAfterQueryExit(existing);
            yield* endSubagentCallsOfClosedQuery(existing.nativeThreadId, "interrupted");
          } else {
            yield* endSubagentsOfReplacedQuery(existing);
          }
          yield* Deferred.succeed(existing.closed, undefined);
        });
        yield* Effect.addFinalizer(() => closeSession());

        // Metadata-only transcripts cannot be resumed or recreated; fail resumeThread to trigger a fresh session and handoff.
        const claudeTranscriptState = Effect.fn("ClaudeAdapter.claudeTranscriptState")(function* (
          nativeThreadId: string,
        ) {
          const projectsDir = yield* claudeProjectsDir;
          // Any message in any transcript copy means Claude may still resume it.
          let found = false;
          let unreadable = false;
          const projects = directoryCandidateNames(
            yield* fileSystem.readDirectoryEntries(projectsDir).pipe(
              Effect.catchIf(
                (error) => error.reason._tag === "NotFound",
                () => Effect.succeed([]),
              ),
            ),
          );
          for (const group of claudeProjectsOwnFirst(projects, session.cwd)) {
            const transcripts = yield* Effect.filter(
              group.map((project) => path.join(projectsDir, project, `${nativeThreadId}.jsonl`)),
              (transcript) => fileSystem.exists(transcript).pipe(Effect.orElseSucceed(() => false)),
              { concurrency: CLAUDE_PROJECT_SCAN_CONCURRENCY },
            );
            for (const transcriptPath of transcripts) {
              const conversationLine = yield* fileSystem
                .stream(transcriptPath)
                .pipe(
                  Stream.decodeText,
                  Stream.splitLines,
                  Stream.filter(isClaudeConversationLine),
                  Stream.runHead,
                  Effect.option,
                );
              if (Option.isNone(conversationLine)) {
                unreadable = true;
                continue;
              }
              if (Option.isSome(conversationLine.value)) {
                return "conversation" as const;
              }
              found = true;
            }
          }
          return unreadable
            ? ("unreadable" as const)
            : found
              ? ("empty" as const)
              : ("missing" as const);
        });

        // Untraced: the run's event stream calls this once per provider event.
        const hasPendingBackgroundWorkForThread = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
          options?: { readonly includeSubagents?: boolean },
        ) {
          const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
          if (requestedNativeThreadId === undefined || requestedNativeThreadId === null) {
            return false;
          }
          const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
          if (options?.includeSubagents) {
            const live = yield* Ref.get(queryContext);
            if (
              live?.nativeThreadId === nativeThreadId &&
              !live.stopping &&
              (yield* liveProcessRunsBackgroundWork(live))
            )
              return true;
          }
          if (heldTurnNotificationsByNativeThread.has(nativeThreadId)) return true;
          return (
            rosterForNativeThread(
              yield* Ref.get(pendingBackgroundTasksByNativeThread),
              nativeThreadId,
            ).size > 0
          );
        });

        // Long sessions reach hundreds of MB, so a transcript is streamed and never held whole.
        const readTranscript = Effect.fn("ClaudeAdapter.readTranscript")(function* (
          nativeThreadId: string,
          options?: ClaudeTranscriptReadOptions & {
            readonly maxBytes?: number;
            readonly path?: string | undefined;
          },
        ) {
          const transcriptPath = options?.path ?? (yield* locateClaudeTranscript(nativeThreadId));
          if (transcriptPath === undefined) return undefined;
          if (
            options?.maxBytes !== undefined &&
            (yield* fileSystem.stat(transcriptPath)).size > options.maxBytes
          ) {
            return undefined;
          }
          const reader = claudeTranscriptReader(options);
          yield* fileSystem
            .stream(transcriptPath)
            .pipe(Stream.runForEach((chunk) => Effect.sync(() => reader.push(chunk))));
          return { path: transcriptPath, ...reader.end() };
        });

        // Rewrites the copy through a sibling file, so a failure leaves the copy as it was.
        const detachCopyTasks = Effect.fn("ClaudeAdapter.detachCopyTasks")(function* (
          copyPath: string,
          sourceSessionId: string,
        ) {
          const nextPath = `${copyPath}.${yield* random.uuidV4()}.tmp`;
          let changed = false;
          let output: Array<Uint8Array> = [];
          const detach = (bytes: Uint8Array) => {
            const line = new TextDecoder().decode(bytes);
            const detached = detachClaudeCompactionTask(line, sourceSessionId);
            if (detached === line) return bytes;
            changed = true;
            return Buffer.from(detached);
          };
          const lines = claudeTranscriptLines((bytes) => output.push(detach(bytes), NEWLINE));
          const write = (file: FileSystem.File) =>
            Effect.suspend(() => {
              const bytes = Buffer.concat(output);
              output = [];
              return file.writeAll(bytes);
            });
          const { mode } = yield* fileSystem.stat(copyPath);
          yield* Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const file = yield* fileSystem.open(nextPath, { flag: "wx", mode: mode & 0o777 });
                yield* fileSystem.stream(copyPath).pipe(
                  Stream.runForEach((chunk) => {
                    lines.push(chunk);
                    return write(file);
                  }),
                );
                output.push(detach(lines.end()));
                yield* write(file);
              }),
            );
            if (changed) yield* fileSystem.rename(nextPath, copyPath);
          }).pipe(
            Effect.ensuring(fileSystem.remove(nextPath, { force: true }).pipe(Effect.ignore)),
          );
        });

        const transcriptDigest = (transcriptPath: string) =>
          fileSystem.stream(transcriptPath).pipe(
            Stream.runFold(
              () => NodeCrypto.createHash("sha256"),
              (hash, chunk) => hash.update(chunk),
            ),
            Effect.map((hash) => hash.digest("hex")),
          );

        // A background compaction moves the thread to a copy whose entries have new ids, so a
        // cursor recorded before it names the source's entry; find the copy of it.
        const resolveCopiedCursor: (
          nativeThreadId: string,
          cursor: string,
          visited?: ReadonlySet<string>,
          transcriptPath?: string,
        ) => Effect.Effect<string | undefined> = Effect.fn("ClaudeAdapter.resolveCopiedCursor")(
          function* (
            nativeThreadId: string,
            cursor: string,
            visited = new Set<string>(),
            transcriptPath?: string,
          ) {
            if (visited.has(nativeThreadId)) return undefined;
            const seen = new Set(visited).add(nativeThreadId);
            const sourcePath = transcriptPath ?? (yield* locateClaudeTranscript(nativeThreadId));
            if (sourcePath === undefined) return undefined;
            const newest = yield* newestTranscriptLines(sourcePath);
            if (claudeTranscriptLinesHold(newest, cursor)) return cursor;
            const transcript = yield* readTranscript(nativeThreadId, { path: sourcePath });
            if (transcript === undefined) return undefined;
            const found = claudeCursorInTranscript(transcript.entries, cursor);
            if (found.uuid !== undefined) return found.uuid;
            for (const source of found.sources) {
              const sourceCursor = yield* resolveCopiedCursor(source, cursor, seen);
              const copy =
                sourceCursor === undefined
                  ? undefined
                  : claudeCopyOf(transcript.entries, source, sourceCursor);
              if (copy !== undefined) return copy;
            }
            return undefined;
          },
          Effect.orElseSucceed(() => undefined),
        );

        const discardPreparedCompaction = Effect.fn("ClaudeAdapter.discardPreparedCompaction")(
          function* (prepared: ProviderAdapter.ProviderAdapterPreparedCompaction) {
            if (prepared.nativeThreadId === prepared.sourceNativeThreadId) return;
            const copy = yield* readTranscript(prepared.nativeThreadId);
            if (!copy || !isUnusedClaudeCompaction(copy.entries, prepared.cutPoint)) return;
            yield* fileSystem.remove(copy.path);
            yield* fileSystem.remove(copy.path.replace(/\.jsonl$/, ""), {
              recursive: true,
              force: true,
            });
          },
          (effect, prepared) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.claude-prepared-compaction-discard-failed", {
                  nativeThreadId: prepared.nativeThreadId,
                  cause,
                }),
              ),
            ),
        );

        const backgroundCompactionError = (detail: string, cause?: unknown) =>
          new ProviderAdapter.ProviderAdapterProtocolError({
            driver: CLAUDE_PROVIDER,
            detail,
            ...(cause === undefined ? {} : { cause }),
          });

        // A child of the session's scope, so closing the session also ends a copy's process.
        const scopedInSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Scope.fork(sessionScope), (scope) => effect.pipe(Scope.use(scope)));

        // The SDK reports a copy's id only once it is written, too late for a worker that is
        // stopped. In a Claude home of its own, whatever the worker wrote can be found. The home
        // goes with the scope; `keep` puts the finished copy next to its source.
        const forkInOwnHome = Effect.fn("ClaudeAdapter.forkInOwnHome")(function* (
          sourcePath: string,
          fork: Pick<ClaudeAgentSdkSessionForkInput, "sessionId" | "options" | "threadId">,
        ) {
          const projectDir = path.dirname(sourcePath);
          // Windows refuses makeTempDirectory in a long project folder.
          const home = path.join(projectDir, `t3-copy-${yield* random.uuidV4()}`);
          yield* Effect.acquireRelease(fileSystem.makeDirectory(home, { mode: 0o700 }), () =>
            fileSystem.remove(home, { recursive: true, force: true }).pipe(
              // Windows refuses while another program holds a file.
              Effect.retry({ times: 1, schedule: Schedule.spaced("1 second") }),
              Effect.ignore({ log: "Warn" }),
            ),
          );
          const copyDir = path.join(home, "projects", "c");
          yield* fileSystem.makeDirectory(copyDir, { recursive: true });
          const linkedSource = path.join(copyDir, path.basename(sourcePath));
          // Windows allows symbolic links only to some users.
          yield* Effect.firstSuccessOf([
            fileSystem.symlink(sourcePath, linkedSource),
            fileSystem.link(sourcePath, linkedSource),
            // Some file systems have neither. An interrupted copy would keep writing into the
            // removed home.
            Effect.suspend(() => fileSystem.copyFile(sourcePath, linkedSource)).pipe(
              Effect.uninterruptible,
            ),
          ]);
          const forked = yield* queryRunner
            .forkSession({
              ...fork,
              environment: { ...adapterOptions.environment, CLAUDE_CONFIG_DIR: home },
              timeout: CLAUDE_SESSION_COPY_TIMEOUT,
              providerSessionId: input.providerSessionId,
            })
            .pipe(Effect.forkScoped, Effect.flatMap(Fiber.join), scopedInSession);
          const copy = path.join(copyDir, `${forked.sessionId}.jsonl`);
          const kept = path.join(projectDir, `${forked.sessionId}.jsonl`);
          return {
            ...forked,
            // Run uninterrupted. It never replaces a file that is already there: only a new file is
            // the caller's to discard. Some file systems have no links, so there an empty file
            // claims the name before the rename.
            keep: fileSystem.link(copy, kept).pipe(
              Effect.catchIf(
                (error) => error.reason._tag !== "AlreadyExists",
                () =>
                  fileSystem
                    .writeFileString(kept, "", { flag: "wx", mode: 0o600 })
                    .pipe(
                      Effect.andThen(
                        fileSystem
                          .rename(copy, kept)
                          .pipe(
                            Effect.onError(() =>
                              fileSystem.remove(kept, { force: true }).pipe(Effect.ignore),
                            ),
                          ),
                      ),
                    ),
              ),
              Effect.as(kept),
            ),
          };
        });

        // Runs /compact on a fork in its own process, opened like the live one.
        const compactCopy = Effect.fnUntraced(function* (
          live: ClaudeLiveQueryContext,
          threadId: ThreadId,
          copyNativeThreadId: string,
        ) {
          const {
            sessionId: _sessionId,
            resume: _resume,
            resumeSessionAt: _resumeSessionAt,
            canUseTool: _canUseTool,
            onUserDialog: _onUserDialog,
            supportedDialogKinds: _supportedDialogKinds,
            onElicitation: _onElicitation,
            hooks: _hooks,
            effort: _effort,
            ...shared
          } = live.options;
          const query = yield* Effect.acquireRelease(
            queryRunner.open({
              threadId,
              providerSessionId: input.providerSessionId,
              untracked: true,
              options: {
                ...shared,
                settings: {
                  ...(typeof shared.settings === "object" ? shared.settings : {}),
                  precomputeCompactionEnabled: false,
                },
                model: live.selection.apiModelId,
                ...(live.selection.effort === undefined
                  ? {}
                  : { effort: live.selection.effort as NonNullable<ClaudeQueryOptions["effort"]> }),
                promptSuggestions: false,
                resume: copyNativeThreadId,
              },
            }),
            (opened) => opened.close.pipe(Effect.ignore),
          );
          yield* query.offer(makeClaudeUserMessage({ text: "/compact" }));
          const initial = {
            compacted: false,
            afterTokenCount: undefined as number | undefined,
            tokensAtCut: undefined as number | undefined,
            boundary: false,
            notified: false,
            settled: false,
          };
          const result = yield* query.messages.pipe(
            Stream.scan(
              () => initial,
              (state, message) => {
                if (message.type === "result") {
                  const compacted = message.subtype === "success" && !message.is_error;
                  // A copy that inherits a background job first answers its task notification
                  // in a turn of its own; /compact runs only after that turn's result.
                  const notificationTurn = state.notified && !state.boundary && compacted;
                  return { ...state, compacted, notified: false, settled: !notificationTurn };
                }
                if (message.type === "system" && message.subtype === "task_notification") {
                  return { ...state, notified: true };
                }
                if (message.type === "system" && message.subtype === "compact_boundary") {
                  const count = (tokens: unknown) =>
                    typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0
                      ? Math.round(tokens)
                      : undefined;
                  return {
                    ...state,
                    compacted: false,
                    boundary: true,
                    afterTokenCount: count(message.compact_metadata.post_tokens),
                    // The copy before /compact is the source at the cut.
                    tokensAtCut: count(message.compact_metadata.pre_tokens),
                  };
                }
                return state;
              },
            ),
            Stream.takeUntil((state) => state.settled),
            Stream.runLast,
          );
          const { compacted, afterTokenCount, tokensAtCut } = Option.getOrElse(
            result,
            () => initial,
          );
          return { compacted, afterTokenCount, tokensAtCut, exited: query.exited };
        }, scopedInSession);

        const prepareCompaction = Effect.fn("ClaudeAdapter.prepareCompaction")(
          function* (prepareInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly modelSelection: ModelSelection;
          }) {
            const { providerThread } = prepareInput;
            const sourceNativeThreadId = yield* getNativeThreadId(providerThread);
            const live = yield* Ref.get(queryContext);
            const threadId = providerThread.appThreadId;
            if (
              threadId === null ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(sourceNativeThreadId) !== sourceNativeThreadId ||
              live === null ||
              live.stopping ||
              live.nativeThreadId !== sourceNativeThreadId
            ) {
              return yield* backgroundCompactionError(
                "Claude is not running this session, so it cannot compact a copy of it",
              );
            }
            // The SDK cannot adopt a fork during a tool loop. Reserve early, but run /compact
            // only once the turn settles without compacting, using Claude's latest complete cut.
            const turn = live.lastTurn;
            if (
              turn === null ||
              // A closing session can drop its turn without ending it.
              !(yield* Effect.raceFirst(
                Deferred.await(turn.canPrepareCompaction),
                Deferred.await(live.closed).pipe(Effect.as(false)),
              )) ||
              adoptedCompactions.has(sourceNativeThreadId) ||
              // The copy could not be applied while these last, so do not pay for the summary.
              live.hasSkillHooks ||
              (yield* live.query.hasListeningServer) ||
              live.lastTurn !== turn ||
              live.stopping ||
              (yield* Ref.get(queryContext)) !== live
            ) {
              return null;
            }
            // The CLI can stay open across edits. Recheck the original settings before forking.
            const { contents } = yield* readSettingsSnapshot(
              live.settingsCwd,
              live.launchArgSettings,
            );
            const preference = [
              live.launchArgSettings,
              ...contents.map((raw) => Option.getOrUndefined(decodeClaudeCompactSettings(raw))),
            ].find((entry) => typeof entry?.precomputeCompactionEnabled === "boolean");
            if (preference?.precomputeCompactionEnabled === false) return null;
            const selection = compileClaudeModelSelection(
              prepareInput.modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.pendingSelection !== undefined ||
              live.selection.queryIdentity !== selection.queryIdentity
            ) {
              return yield* backgroundCompactionError(
                "Claude runs this session with another model selection than the thread's",
              );
            }
            const source = yield* readTranscript(sourceNativeThreadId, {
              live: true,
              maxBytes: CLAUDE_FORK_MAX_TRANSCRIPT_BYTES,
            });
            if (source === undefined) return null;
            const cutPoint = claudeCompactionCutPoint(source.entries);
            if (cutPoint === undefined) return null;
            const scope = yield* Effect.scope;
            const prepared = yield* Effect.gen(function* () {
              const { sessionId, keep } = yield* forkInOwnHome(source.path, {
                sessionId: sourceNativeThreadId,
                options: {
                  upToMessageId: cutPoint,
                  title: CLAUDE_COMPACTION_TITLE,
                  readHead: false,
                },
                threadId,
              });
              return yield* Effect.acquireRelease(
                keep.pipe(Effect.as({ nativeThreadId: sessionId, sourceNativeThreadId, cutPoint })),
                (copy, exit) =>
                  Exit.isFailure(exit) ? discardPreparedCompaction(copy) : Effect.void,
              ).pipe(Scope.provide(scope));
            }).pipe(Effect.scoped);
            if (source.backgroundTasks) {
              const copy = yield* readTranscript(prepared.nativeThreadId);
              if (!copy || !isUnusedClaudeCompaction(copy.entries)) {
                return yield* backgroundCompactionError(
                  "Claude could not detach background tasks from the copy",
                );
              }
              yield* detachCopyTasks(copy.path, sourceNativeThreadId);
            }
            const compaction = yield* compactCopy(live, threadId, prepared.nativeThreadId).pipe(
              Effect.timeout(CLAUDE_SESSION_COPY_TIMEOUT),
            );
            if (!compaction.compacted) {
              return yield* backgroundCompactionError("Claude did not compact the copy");
            }
            // Closing the SDK stream can return while the CLI is still writing the summary.
            if (compaction.exited !== undefined)
              yield* compaction.exited.pipe(Effect.timeout("10 seconds"));
            // Without its size the copy cannot be shown to fit once the tail is added.
            if (compaction.afterTokenCount === undefined || compaction.tokensAtCut === undefined) {
              return yield* backgroundCompactionError("Claude did not report the copy's size");
            }
            return {
              ...prepared,
              afterTokenCount: compaction.afterTokenCount,
              tokensAtCut: compaction.tokensAtCut,
            };
          },
          (effect) =>
            effect.pipe(
              Effect.mapError((cause) =>
                isProviderAdapterProtocolError(cause)
                  ? cause
                  : backgroundCompactionError(
                      "Claude could not compact a copy of the session",
                      cause,
                    ),
              ),
            ),
        );

        // Closing the source drops what its process still owes the agent, such as an idle
        // task outcome waiting for its wake turn.
        const sourceBusy = Effect.fnUntraced(function* (
          source: string,
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const live = yield* Ref.get(queryContext);
          return (
            (yield* Ref.get(activeTurn)) !== null ||
            // After a Stop or crash, Claude learns which work ended in the resumed source's first turn.
            live?.nativeThreadId !== source ||
            hasClaudeQueryEnded(live) ||
            !live.endedTurn ||
            // Hooks a skill added end with the process; Claude's own compaction keeps them.
            live.hasSkillHooks ||
            live.replyProgress.inTurn ||
            live.replyProgress.notice !== undefined ||
            scheduledWakeupsByNativeThread.has(source) ||
            sessionCronsByNativeThread.has(source) ||
            openAppToolCalls.size > 0 ||
            // An idle rate limit report starts no wake, so it would stay buffered and block for good.
            ((yield* Ref.get(wakeBuffers)).get(source)?.messages ?? []).some(
              (message) => message.type !== "rate_limit_event",
            ) ||
            (yield* owedWakeTasksForNativeThread(source)).length > 0 ||
            (yield* hasPendingBackgroundWorkForThread(providerThread, { includeSubagents: true }))
          );
        });

        const preparedCompactionBlocked = Effect.fnUntraced(function* (
          providerThread: OrchestrationV2ProviderThread,
        ) {
          const source = providerThread.nativeThreadRef?.nativeId;
          if (source == null) return false;
          if (yield* sourceBusy(source, providerThread)) return true;
          const live = yield* Ref.get(queryContext);
          // Work can arrive, or the process can end, while the ports are scanned.
          return (
            live === null ||
            (yield* live.query.hasListeningServer) ||
            (yield* sourceBusy(source, providerThread))
          );
        });

        const applyPreparedCompaction = Effect.fn("ClaudeAdapter.applyPreparedCompaction")(
          function* (applyInput: {
            readonly providerThread: OrchestrationV2ProviderThread;
            readonly prepared: ProviderAdapter.ProviderAdapterPreparedCompaction;
          }) {
            const { providerThread, prepared } = applyInput;
            const sourceRef = providerThread.nativeThreadRef;
            const source = sourceRef?.nativeId;
            if (
              sourceRef === null ||
              source == null ||
              source !== prepared.sourceNativeThreadId ||
              providerThread.nativeConversationHeadRef !== null ||
              resolveAdoptedNativeThreadId(source) !== source
            ) {
              return null;
            }
            if (yield* sourceBusy(source, providerThread)) return providerThread;
            const copyTranscript = yield* readTranscript(prepared.nativeThreadId, { digest: true });
            const copyEntries = copyTranscript?.entries;
            if (
              copyTranscript === undefined ||
              copyEntries === undefined ||
              !isUnusedClaudeCompaction(copyEntries)
            )
              return null;
            const readSource = (live: boolean) =>
              readTranscript(source, { live, keepAfter: prepared.cutPoint });
            const planTail = (
              sourceEntries: ReadonlyArray<object> | undefined,
              sourceLive = false,
            ) =>
              claudePreparedCompactionTail({
                source: sourceEntries,
                settledCursor: sourceLive
                  ? null
                  : settledTurnByNativeThread.get(source)?.nativeMessageCursor,
                copy: copyEntries,
                sourceSessionId: source,
                copySessionId: prepared.nativeThreadId,
                cutPoint: prepared.cutPoint,
              });
            const openSource = yield* readSource(true);
            if (openSource === undefined || planTail(openSource.entries, true) === undefined) {
              return null;
            }
            // Claude can still be writing the turn's last entries; only an exited process is done.
            const sourceProcess = yield* Ref.get(queryContext);
            if (yield* preparedCompactionBlocked(providerThread)) return providerThread;
            yield* closeLiveQueryForNativeThread(source);
            if (
              sourceProcess?.nativeThreadId === source &&
              sourceProcess.query.exited !== undefined &&
              Option.isNone(
                yield* sourceProcess.query.exited.pipe(Effect.timeoutOption("10 seconds")),
              )
            ) {
              return null;
            }
            const sourceTranscript = yield* readSource(false);
            if (sourceTranscript === undefined) return null;
            const tail = planTail(sourceTranscript.entries);
            if (tail === undefined) return null;
            const uuids = yield* Effect.forEach(Array.from({ length: tail.size }), () =>
              random.uuidV4(),
            );
            let nextUuid = 0;
            const lines = tail.lines(() => uuids[nextUuid++]!);
            if ((yield* transcriptDigest(copyTranscript.path)) !== copyTranscript.digest)
              return null;
            if (lines.length > 0) {
              yield* fileSystem.writeFileString(
                copyTranscript.path,
                `${copyTranscript.endsWithNewline ? "" : "\n"}${lines.join("\n")}\n`,
                { flag: "a" },
              );
            }
            yield* Ref.update(openedNativeThreads, (current) =>
              new Set(current).add(prepared.nativeThreadId),
            );
            deliveredAppContext.set(prepared.nativeThreadId, new Map());
            adoptedCompactions.set(prepared.nativeThreadId, {});
            // The next turn must rename the fork to the thread title.
            const {
              claudeDeliveredAppContext: _delivered,
              title: _title,
              ...nativeMetadata
            } = providerThread.nativeMetadata ?? {};
            return {
              ...providerThread,
              nativeThreadRef: { ...sourceRef, nativeId: prepared.nativeThreadId },
              nativeMetadata:
                tail.retained !== undefined
                  ? {
                      ...nativeMetadata,
                      claudeAttachmentBudget: claudeRetainedBudget(tail.retained),
                    }
                  : providerThread.nativeMetadata === null
                    ? null
                    : nativeMetadata,
              updatedAt: yield* DateTime.now,
            } satisfies OrchestrationV2ProviderThread;
          },
          (effect, applyInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Could not move Claude provider thread ${applyInput.providerThread.id} to its compacted copy`,
                    cause,
                  }),
              ),
            ),
        );

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: adapterOptions.instanceId,
          driver: CLAUDE_PROVIDER,
          providerSessionId: input.providerSessionId,
          get providerSession() {
            const phase = reportedStartupPhase ?? (nextTurnLaunches() ? "launch" : undefined);
            return phase === undefined ? session : { ...session, startupPhase: phase };
          },
          usageLoginForEvent: (event) => eventLogins.get(event),
          getModelContextWindow: (selection) => claudeContextWindow(selection) ?? undefined,
          events: Stream.fromEffectRepeat(Queue.take(events)),
          backgroundTasksEndWithProcess: true,
          nativeTurnKept: Effect.fn("ClaudeAdapter.nativeTurnKept")(
            function* (kept: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly nativeTurnId: string;
            }) {
              const promptUuid = kept.nativeTurnId.split(SENT_PROMPT_SEPARATOR)[1];
              if (promptUuid === undefined) return true;
              const transcriptPath = yield* locateClaudeTranscript(
                yield* getNativeThreadId(kept.providerThread),
                { skipEmpty: true },
              );
              if (transcriptPath === undefined) return false;
              const newest = yield* readTail(transcriptPath, CLAUDE_TRANSCRIPT_TAIL_BYTES);
              if (claudeTranscriptLinesHold(newest.lines, promptUuid)) return true;
              if (newest.wholeFile && !newest.isIncomplete) return false;
              const stored = yield* fileSystem.stream(transcriptPath).pipe(
                Stream.decodeText(),
                Stream.splitLines,
                Stream.filter((line) => claudeTranscriptLinesHold([line], promptUuid)),
                Stream.runHead,
              );
              return Option.isSome(stored);
            },
            (effect, kept) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: kept.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          // Finished background work owes Claude a wake. From waking up to its first answer, only the
          // turn it asked for shows that Claude works.
          releaseOnNetworkChange: Effect.gen(function* () {
            const live = yield* Ref.get(queryContext);
            if (live?.lastTurn?.owesSubagentWake) return false;
            if (live && (yield* owedWakeTasksForNativeThread(live.nativeThreadId)).length > 0)
              return false;
            const requested = yield* Ref.get(requestedContinuations);
            return Array.from(requested.values()).every(({ retired }) => retired !== null);
          }),
          hasPendingBackgroundWork: Effect.gen(function* () {
            // A wakeup can be up to an hour out, past the idle timeout, and dies with the process.
            if (
              scheduledWakeupsByNativeThread.size > 0 ||
              sessionCronsByNativeThread.size > 0 ||
              heldTurnNotificationsByNativeThread.size > 0 ||
              openAppToolCalls.size > 0
            ) {
              return true;
            }
            for (const roster of (yield* Ref.get(pendingBackgroundTasksByNativeThread)).values()) {
              if (roster.size > 0) {
                return true;
              }
            }
            for (const subagent of (yield* Ref.get(sessionSubagentsByTaskId)).values()) {
              if (subagent.task.status === "running") {
                return true;
              }
            }
            const buffers = yield* Ref.get(wakeBuffers);
            for (const entry of buffers.values()) {
              if (
                entry.messages.some(
                  (message) =>
                    message.type === "user" ||
                    message.type === "assistant" ||
                    message.type === "result",
                )
              ) {
                return true;
              }
            }
            return false;
          }),
          holdsSkillHooks: Ref.get(queryContext).pipe(
            Effect.map((live) => live !== null && !hasClaudeQueryEnded(live) && live.hasSkillHooks),
          ),
          hasPendingBackgroundWorkForThread,
          owesBackgroundWake: Effect.fnUntraced(function* (providerThread) {
            const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (nativeThreadId == null) return false;
            const owed = yield* owedWakeTasksForNativeThread(
              resolveAdoptedNativeThreadId(nativeThreadId),
            );
            return owed.length > 0;
          }),
          ensureThread: Effect.fn("ClaudeAdapter.ensureThread")(
            function* (threadInput: ProviderAdapter.ProviderAdapterEnsureThreadInput) {
              const createdAt = yield* DateTime.now;
              const nativeThreadId = yield* queryRunner.allocateSessionId;
              if (threadInput.title !== undefined) {
                appliedSessionTitles.set(nativeThreadId, threadInput.title);
              }
              const providerThread = makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: threadInput.threadId,
                providerSessionId: input.providerSessionId,
                nativeThreadId,
                ...(threadInput.title !== undefined
                  ? { nativeMetadata: { title: normalizeClaudeSessionTitle(threadInput.title) } }
                  : {}),
                now: createdAt,
              });
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver: CLAUDE_PROVIDER,
                      threadId: threadInput.threadId,
                      cause,
                    }),
                ),
              ),
          ),
          resumeThread: Effect.fn("ClaudeAdapter.resumeThread")(
            function* (threadInput: {
              readonly providerThread: OrchestrationV2ProviderThread;
              readonly importedNativeSession?: boolean;
            }) {
              const nativeThreadId = threadInput.providerThread.nativeThreadRef?.nativeId;
              if (nativeThreadId !== undefined && nativeThreadId !== null) {
                const recordedTitle = threadInput.providerThread.nativeMetadata?.title;
                if (recordedTitle !== undefined && recordedTitle !== null) {
                  appliedSessionTitles.set(nativeThreadId, recordedTitle);
                }
              }
              if (
                nativeThreadId !== undefined &&
                nativeThreadId !== null &&
                // A live process holds the conversation even before saving it.
                (yield* Ref.get(queryContext))?.nativeThreadId !== nativeThreadId
              ) {
                if (missingNativeThreads.has(nativeThreadId)) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude Code has no conversation ${nativeThreadId} to resume.`,
                  });
                }
                // An unreadable transcript leaves the resume to the CLI.
                const transcript = yield* claudeTranscriptState(nativeThreadId).pipe(
                  Effect.orElseSucceed(() => "unreadable" as const),
                );
                // This home (CLAUDE_CONFIG_DIR) has no such conversation, e.g. after a move to
                // another instance; failing hands the thread's history to a fresh session.
                if (
                  transcript === "empty" ||
                  transcript === "missing" ||
                  (transcript === "unreadable" && threadInput.importedNativeSession === true)
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude session ${nativeThreadId} has no conversation to resume.`,
                  });
                }
                // A session imported from the terminal has history but no T3
                // provider turns; opening it with sessionId fails "already in use".
                if (transcript === "conversation") {
                  yield* Ref.update(openedNativeThreads, (current) =>
                    current.has(nativeThreadId) ? current : new Set(current).add(nativeThreadId),
                  );
                }
              }
              const updatedAt = yield* DateTime.now;
              const appliedTitle =
                nativeThreadId !== undefined && nativeThreadId !== null
                  ? appliedSessionTitles.get(nativeThreadId)
                  : undefined;
              const providerThread: OrchestrationV2ProviderThread = {
                ...(yield* withOwnRoster(threadInput.providerThread)),
                providerSessionId: input.providerSessionId,
                status: "idle" as const,
                ...(appliedTitle !== undefined
                  ? {
                      nativeMetadata: {
                        ...threadInput.providerThread.nativeMetadata,
                        title: normalizeClaudeSessionTitle(appliedTitle),
                      },
                    }
                  : {}),
                updatedAt,
              };
              yield* rememberProviderThread(providerThread);
              return providerThread;
            },
            (effect, threadInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterResumeThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerSessionId: input.providerSessionId,
                      providerThreadId: threadInput.providerThread.id,
                      cause,
                    }),
                ),
              ),
          ),
          resumeTurn: (input) => startTurn(ProviderAdapter.resumeTurnInput(input)),
          startTurn,
          compactThread: (turnInput) =>
            startTurn({
              ...turnInput,
              message: { ...turnInput.message, text: "/compact" },
            }),
          compactionRequiresUnpinnedHead: true,
          prepareCompaction,
          preparedCompactionBlocked,
          applyPreparedCompaction,
          discardPreparedCompaction,
          compactionThreshold: (nativeThreadId: string) =>
            backgroundCompactionEnabled.pipe(
              Effect.map((enabled) =>
                enabled ? autoCompactThresholds.get(nativeThreadId) : undefined,
              ),
            ),
          reportsSteerAcceptance: true,
          steerTurn,
          mcpApps: {
            listTools: Effect.fn("ClaudeAdapter.listMcpTools")(function* ({
              providerThread,
              server,
            }) {
              const { liveQuery, statuses } = yield* mcpAppServerStatuses(providerThread, server);
              const status = statuses.find((candidate) => candidate.name === server);
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.orElseSucceed(() => null),
              );
              const rulesMayCover =
                rules === null
                  ? () => true
                  : claudeRulesMayCoverMcpTool({
                      rules,
                      behaviors: ["ask", "deny"],
                      statuses,
                      server,
                    });
              return (status?.tools ?? []).map((tool) => claudeMcpToolForApps(tool, rulesMayCover));
            }),
            callTool: Effect.fn("ClaudeAdapter.callMcpTool")(function* (call) {
              const openCall: { server?: string } = {};
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => openAppToolCalls.delete(openCall)),
              );
              openAppToolCalls.add(openCall);
              const { liveQuery, statuses } = yield* mcpAppServerStatuses(
                call.providerThread,
                call.server,
              );
              const tool = claudeMcpToolName(call.server, call.tool);
              const sameName = (
                statuses.find((status) => status.name === call.server)?.tools ?? []
              ).filter((candidate) => claudeMcpToolName(call.server, candidate.name) === tool);
              // `refresh.weather` and `refresh_weather` reach Claude as one name, so the checked tool may not be the one run.
              if (sameName.length > 1) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: "Another tool on this MCP server has the same Claude tool name.",
                });
              }
              // mcp_call skips Claude's permission check, so its deny rules are applied here.
              const rules = yield* liveQuery.query.listPermissionRules.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterProtocolError({
                      driver: CLAUDE_PROVIDER,
                      detail: `Claude's permission rules could not be read, so ${tool} was not called.`,
                      cause,
                    }),
                ),
              );
              const denied = claudeRulesMayCoverMcpTool({
                rules,
                behaviors: ["deny"],
                statuses,
                server: call.server,
              });
              if (denied(call.tool)) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `A Claude deny rule may cover ${tool}, so it was not called.`,
                });
              }
              openCall.server = call.server;
              return claudeMcpCallToolResult(
                yield* liveQuery.query
                  .callMcpTool({
                    tool,
                    arguments: call.arguments,
                  })
                  .pipe(
                    Effect.mapError(
                      (cause) =>
                        new ProviderAdapter.ProviderAdapterProtocolError({
                          driver: CLAUDE_PROVIDER,
                          detail: "Claude MCP tool call failed.",
                          cause,
                        }),
                    ),
                  ),
              );
            }, Effect.scoped),
            readResource: Effect.fn("ClaudeAdapter.readMcpResource")(function* (read) {
              const { liveQuery } = yield* mcpAppServerStatuses(read.providerThread, read.server);
              return yield* liveQuery.query
                .readMcpResource({ server: read.server, uri: read.uri })
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderAdapter.ProviderAdapterProtocolError({
                        driver: CLAUDE_PROVIDER,
                        detail: "Claude MCP resource read failed.",
                        cause,
                      }),
                  ),
                );
            }),
          },
          applyModelSelection: Effect.fn("ClaudeAdapter.applyModelSelection")(function* ({
            providerThread,
            modelSelection,
          }) {
            yield* awaitSelectionApply;
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            const selection = compileClaudeModelSelection(
              modelSelection,
              yield* routedCatalogFor(live),
            );
            if (
              live.selection.queryIdentity === selection.queryIdentity ||
              !canApplyClaudeSelectionLive(live.selection, selection)
            ) {
              live.pendingSelection = undefined;
              return;
            }
            // A model change waits for the running turn to settle, so its run keeps one model.
            if (live.selection.apiModelId !== selection.apiModelId) {
              live.pendingSelection =
                live.openedPermissionMode === live.queryPolicy.permissionMode
                  ? selection
                  : undefined;
              return;
            }
            // A failed update clears the live identity, so the next turn applies the selection again.
            yield* applySelectionLive(live, selection).pipe(
              Effect.catch((cause) =>
                Effect.logWarning("orchestration-v2.claude-live-selection-failed", { cause }),
              ),
            );
          }),
          applyThreadTitle: Effect.fn("ClaudeAdapter.applyThreadTitle")(function* ({
            providerThread,
            title,
          }) {
            const live = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            if (live === undefined) return;
            yield* applySessionTitle(live.query, live.nativeThreadId, title);
          }),
          mcpSignIn: {
            start: Effect.fn("ClaudeAdapter.mcpSignIn.start")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* liveQueryForThread(providerThread);
              const authorizationUrl = yield* liveQuery.query.mcpAuthenticate(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Claude couldn't start the sign-in to ${server}.`,
                    }),
                ),
              );
              return { authorizationUrl };
            }),
            reconnect: Effect.fn("ClaudeAdapter.mcpSignIn.reconnect")(function* ({
              providerThread,
              server,
            }) {
              const liveQuery = yield* liveQueryForThread(providerThread);
              yield* liveQuery.query.reconnectMcpServer(server).pipe(
                Effect.mapError(
                  () =>
                    // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; clients show only this detail
                    new ProviderMcpSignInError({
                      server,
                      detail: `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    }),
                ),
              );
            }),
            complete: Effect.fn("ClaudeAdapter.mcpSignIn.complete")(function* ({
              providerThread,
              server,
              callbackUrl,
            }) {
              const fail = (detail: string) => new ProviderMcpSignInError({ server, detail });
              const liveQuery = yield* liveQueryForThread(providerThread);
              const statuses = yield* liveQuery.query.mcpServerStatus.pipe(
                Effect.mapError(() => fail(`Claude couldn't finish the sign-in to ${server}.`)),
              );
              // A browser on this machine may already have finished it on Claude's own page.
              if (statuses.find((status) => status.name === server)?.status === "connected") {
                stalledMcpServers.delete(startupKey(liveQuery.options, liveQuery.program, server));
                return;
              }
              const pasted = yield* Effect.try({
                try: () => pastedUrl(callbackUrl).toString(),
                catch: () =>
                  fail("That isn't an address. Paste the whole address from your browser."),
              });
              yield* liveQuery.query
                .mcpSubmitOAuthCallbackUrl({ server, callbackUrl: pasted })
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      "Claude didn't accept that address. Paste the address your browser went to after you approved, or start again.",
                    ),
                  ),
                );
              // The CLI reconnects after its own callback page, but not after a pasted address.
              yield* liveQuery.query
                .reconnectMcpServer(server)
                .pipe(
                  Effect.mapError(() =>
                    fail(
                      `Signed in, but ${server} didn't reconnect. Restart the agent session to use it.`,
                    ),
                  ),
                );
            }),
          },
          stopTask: Effect.fn("ClaudeAdapter.stopTask")(function* ({ providerThread, taskId }) {
            const liveQuery = Option.getOrUndefined(
              yield* liveQueryForThread(providerThread).pipe(Effect.option),
            );
            const task = (yield* Ref.get(sessionSubagentsByTaskId)).get(taskId);
            if (
              liveQuery === undefined ||
              task === undefined ||
              task.task.threadId !== providerThread.appThreadId ||
              task.task.workflow === undefined ||
              task.task.status !== "running" ||
              liveQuery.subagentsFromEarlierProcesses.has(task)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "No running workflow task belongs to this provider thread",
              });
            }
            const stop = workflowStops.get(taskId) ?? {
              requestedAt: DateTime.toEpochMillis(yield* DateTime.now),
              failedBefore: failedClaudeWorkflowAttempts(task.task.workflow),
              accepted: false,
            };
            workflowStops.set(taskId, stop);
            yield* liveQuery.query.stopTask(taskId).pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Workflow stop request failed",
                    cause,
                  }),
              ),
              Effect.onError(() =>
                Effect.sync(() => {
                  // A reopened task may hold a later Stop by now; this rejection is not about that one.
                  if (!stop.accepted && workflowStops.get(taskId) === stop) {
                    workflowStops.delete(taskId);
                  }
                }),
              ),
            );
            stop.accepted = true;
          }),
          // Claude's stream can trail the HTTP wait by 18 seconds on a busy session.
          backgroundWaitTimeoutMs: 45_000,
          awaitBackgroundTasks: Effect.fn("ClaudeAdapter.awaitBackgroundTasks")(function* ({
            providerThread,
            taskIds,
            awaited,
            needsUserAction,
          }) {
            const requestedNativeThreadId = providerThread.nativeThreadRef?.nativeId;
            if (requestedNativeThreadId == null) return { matched: [] };
            const requested = [...new Set(taskIds)];
            const readTasks = Effect.gen(function* () {
              const nativeThreadId = resolveAdoptedNativeThreadId(requestedNativeThreadId);
              const roster = rosterForNativeThread(
                yield* Ref.get(pendingBackgroundTasksByNativeThread),
                nativeThreadId,
              );
              const matched = requested.filter((taskId) => roster.has(taskId));
              return { nativeThreadId, roster, matched };
            });
            const known = yield* readTasks;
            const allKnown = known.matched.length === requested.length;
            const query = awaited && !allKnown ? yield* Ref.get(queryContext) : null;
            const key = query === null ? undefined : backgroundWaitKey(taskIds);
            const markTasks = Effect.gen(function* () {
              const changed = backgroundWaitChange;
              const tasks = yield* readTasks;
              const { nativeThreadId, matched } = tasks;
              if (query !== null) {
                if (
                  query !== (yield* Ref.get(queryContext)) ||
                  query.openBackgroundWaits === null
                ) {
                  return { ...tasks, matched: [] };
                }
                // HTTP can beat the launch frame. By the time Claude's wait appears on the
                // same stream, the launch that gave it the task ID has already been handled.
                if (query.nativeThreadId === nativeThreadId && matched.length < requested.length) {
                  const call = [...query.openBackgroundWaits].find(([, value]) => value === key);
                  if (!call) return { changed };
                  query.openBackgroundWaits.delete(call[0]);
                }
              }
              if (matched.length === 0) return tasks;
              if (awaited) {
                yield* addTaskIdsToNativeThreadSet(
                  awaitedBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    awaitedBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              if (awaited && needsUserAction === true) {
                yield* addTaskIdsToNativeThreadSet(
                  userActionBackgroundTasksByNativeThread,
                  nativeThreadId,
                  matched,
                );
              } else {
                for (const taskId of matched) {
                  yield* clearTaskIdFromNativeThreadSet(
                    userActionBackgroundTasksByNativeThread,
                    nativeThreadId,
                    taskId,
                  );
                }
              }
              const active = yield* Ref.get(activeTurn);
              yield* emitRosterUpdate(
                nativeThreadId,
                active?.nativeThreadId === nativeThreadId ? active : null,
              );
              return tasks;
            }).pipe(sdkMessageLock.withPermits(1));

            // A busy session holds the lock past the caller's timeout. Tasks already on the roster need
            // no answer from it: their mark is queued now, ahead of the message that ends this turn.
            if (allKnown) {
              yield* markTasks.pipe(Effect.forkIn(sessionScope, { startImmediately: true }));
            }
            let answer = allKnown ? known : yield* markTasks;
            while ("changed" in answer) {
              yield* Deferred.await(answer.changed);
              answer = yield* markTasks;
            }
            const { roster, matched } = answer;
            if (matched.length === 0) {
              const listed = yield* Ref.get(listedBackgroundTaskIds);
              if (taskIds.some((taskId) => listed.has(taskId))) {
                return { matched, unmatchedKind: "finished" as const };
              }
              // A full history has dropped ids, so an absent one may still have been listed.
              return listed.size < LISTED_BACKGROUND_TASK_IDS_MAX
                ? { matched, unmatchedKind: "never_listed" as const }
                : { matched };
            }
            if (!awaited) return { matched };
            // Marked above like any other, so a wait that needs the user shows once the main run ends.
            // But these tasks stop when their subagent ends its turn, so they cannot wake it.
            const wakes = matched.filter((taskId) => {
              const owner = roster.get(taskId)?.parentTaskId;
              return owner === undefined || !foregroundLaunchedSubagentTaskIds.has(owner);
            });
            return wakes.length > 0
              ? { matched: wakes }
              : { matched: wakes, unmatchedKind: "foreground_subagent" as const };
          }),
          interruptTurn,
          stopSubagent: Effect.fn("ClaudeAdapter.stopSubagent")(function* (input) {
            const existing = yield* Ref.get(queryContext);
            const nativeThreadId = input.providerThread.nativeThreadRef?.nativeId;
            const subagent = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (subagent?.task.threadId !== input.providerThread.appThreadId) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no known owning task to confirm its outcome.",
              });
            }
            if (
              input.requestedAt !== undefined &&
              subagent.task.startedAt !== null &&
              DateTime.toEpochMillis(subagent.task.startedAt) >
                DateTime.toEpochMillis(input.requestedAt)
            )
              return;
            const confirmed = subagent.confirmedOutcome;
            if (confirmed !== undefined) return confirmed;
            if (
              existing === null ||
              nativeThreadId == null ||
              existing.nativeThreadId !== resolveAdoptedNativeThreadId(nativeThreadId) ||
              existing.subagentsFromEarlierProcesses.has(subagent)
            ) {
              return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                driver: CLAUDE_PROVIDER,
                detail: "Claude subagent has no live owning query with task stopping support.",
              });
            }
            const outcome =
              subagentStopOutcomes.get(input.nativeTaskId) ??
              (yield* Deferred.make<ProviderAdapter.ProviderAdapterSubagentOutcome>());
            subagentStopOutcomes.set(input.nativeTaskId, outcome);
            const recorded = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            if (
              recorded?.task.startedAt === subagent.task.startedAt &&
              recorded.confirmedOutcome !== undefined
            ) {
              if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                subagentStopOutcomes.delete(input.nativeTaskId);
              return recorded.confirmedOutcome;
            }
            const confirmedOutcome = yield* existing.query.stopTask(input.nativeTaskId).pipe(
              Effect.andThen(Deferred.await(outcome)),
              Effect.timeout("2 seconds"),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: "Claude subagent Stop was not confirmed by a native outcome.",
                    cause,
                  }),
              ),
              Effect.ensuring(
                Effect.sync(() => {
                  if (subagentStopOutcomes.get(input.nativeTaskId) === outcome)
                    subagentStopOutcomes.delete(input.nativeTaskId);
                }),
              ),
            );
            const current = (yield* Ref.get(sessionSubagentsByTaskId)).get(input.nativeTaskId);
            return current?.task.startedAt === subagent.task.startedAt
              ? confirmedOutcome
              : undefined;
          }),
          respondToRuntimeRequest: Effect.fn("ClaudeAdapter.respondToRuntimeRequest")(
            function* (requestInput) {
              const pending = (yield* Ref.get(pendingRuntimeRequests)).get(
                String(requestInput.requestId),
              );
              if (pending === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `No pending Claude runtime request ${requestInput.requestId}.`,
                  }),
                });
              }
              if (pending.type === "user_input") {
                yield* Deferred.succeed(pending.answers, requestInput.answers ?? {});
                return;
              }
              if (requestInput.decision === undefined) {
                return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                  driver: CLAUDE_PROVIDER,
                  requestId: requestInput.requestId,
                  cause: new ProviderAdapter.ProviderAdapterProtocolError({
                    driver: CLAUDE_PROVIDER,
                    detail: `Claude ${pending.requestKind} request ${requestInput.requestId} requires an approval decision.`,
                  }),
                });
              }
              yield* Deferred.succeed(pending.decision, {
                decision: requestInput.decision,
                ...(requestInput.feedback === undefined ? {} : { feedback: requestInput.feedback }),
              });
            },
            (effect, requestInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRuntimeRequestResponseError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                        driver: CLAUDE_PROVIDER,
                        requestId: requestInput.requestId,
                        cause,
                      }),
                ),
              ),
          ),
          readThreadSnapshot: (snapshotInput) =>
            Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: CLAUDE_PROVIDER,
                providerThreadId: snapshotInput.providerThread.id,
                cause: "Claude V2 adapter does not implement snapshots.",
              }),
            ),
          rollbackThread: Effect.fn("ClaudeAdapter.rollbackThread")(
            function* (rollbackInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot roll back Claude provider thread ${rollbackInput.providerThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const nativeThreadId = yield* getNativeThreadId(rollbackInput.providerThread);
              const { target } = rollbackInput;
              const live = yield* Ref.get(queryContext);
              const remembered = (yield* Ref.get(lastProviderThreadByNativeThread)).get(
                resolveAdoptedNativeThreadId(nativeThreadId),
              );
              if (
                rollbackInput.restoreFiles === false &&
                target.type === "provider_turn" &&
                live?.nativeThreadId === resolveAdoptedNativeThreadId(nativeThreadId) &&
                !hasClaudeQueryEnded(live) &&
                live.lastTurn?.providerTurnId === target.providerTurn.id
              ) {
                const cursor = claudeTurnCursor(target.providerTurn);
                // Claude never got a message that was refused before it was sent. With nothing to
                // rewind, closing the process would only end its background and scheduled work.
                if (
                  cursor !== null &&
                  ((yield* liveProcessRunsBackgroundWork(live)) ||
                    (yield* holdsScheduledWork(live.nativeThreadId))) &&
                  (yield* transcriptGoesPast(live, new Set([cursor]))) === false
                ) {
                  // Background updates resend this row, which still names the refused run.
                  if (remembered !== undefined) {
                    yield* rememberProviderThread({
                      ...remembered,
                      lastRunOrdinal: target.appRunOrdinal,
                      rollbackKeptBackgroundWork: true,
                    });
                  }
                  return {
                    providerThread: {
                      ...rollbackInput.providerThread,
                      status: "idle" as const,
                      lastRunOrdinal: target.appRunOrdinal,
                      rollbackKeptBackgroundWork: true as const,
                      // Work can start or end after the caller read its row.
                      ...(remembered?.pendingBackgroundTasks === undefined
                        ? {}
                        : { pendingBackgroundTasks: remembered.pendingBackgroundTasks }),
                    },
                    messages: [],
                    runtimeRequests: [],
                  };
                }
              }

              yield* closeLiveQueryForNativeThread(nativeThreadId);
              if (remembered?.rollbackKeptBackgroundWork === true) {
                const { rollbackKeptBackgroundWork: _ended, ...row } = remembered;
                yield* rememberProviderThread(row);
              }
              // The rewound history may no longer hold the turns that carried app notes.
              deliveredAppContext.set(resolveAdoptedNativeThreadId(nativeThreadId), new Map());
              const now = yield* DateTime.now;
              const stoppedPrompt = claudeStoppedPromptUuid(target);
              const recordedCursor =
                (stoppedPrompt === undefined
                  ? undefined
                  : yield* resolveCopiedCursor(nativeThreadId, stoppedPrompt)) ??
                (yield* resolveClaudeRollbackResumeSessionAt(rollbackInput));
              const resumeSessionAt =
                recordedCursor === null
                  ? null
                  : ((yield* resolveCopiedCursor(nativeThreadId, recordedCursor)) ??
                    recordedCursor);
              // A turn rollback without a cursor has nothing native to remove.
              if (rollbackInput.target.type === "thread_start" || resumeSessionAt !== null) {
                yield* undoRemovedAutoMemoryWrites({
                  nativeThreadId,
                  providerThread: rollbackInput.providerThread,
                  cursorUuid: resumeSessionAt,
                });
              }

              if (rollbackInput.target.type === "thread_start" && resumeSessionAt === null) {
                const resetNativeThreadId = yield* queryRunner.allocateSessionId;
                return {
                  providerThread: {
                    ...makeProviderThread({
                      idAllocator,
                      providerInstanceId: adapterOptions.instanceId,
                      appThreadId: rollbackInput.providerThread.appThreadId,
                      ...(rollbackInput.providerThread.ownerNodeId === null
                        ? {}
                        : { ownerNodeId: rollbackInput.providerThread.ownerNodeId }),
                      providerSessionId: input.providerSessionId,
                      nativeThreadId: resetNativeThreadId,
                      ...(rollbackInput.providerThread.forkedFrom === null
                        ? {}
                        : { forkedFrom: rollbackInput.providerThread.forkedFrom }),
                      now,
                    }),
                    handoffIds: rollbackInput.providerThread.handoffIds,
                  },
                  messages: [],
                  runtimeRequests: [],
                };
              }

              const { rollbackKeptBackgroundWork: _ended, ...providerThread } =
                rollbackInput.providerThread;
              const { claudeDeliveredAppContext: _delivered, ...nativeMetadata } =
                providerThread.nativeMetadata ?? {};
              return {
                providerThread: {
                  ...providerThread,
                  ...(rollbackInput.providerThread.nativeMetadata === null
                    ? {}
                    : { nativeMetadata }),
                  providerSessionId: input.providerSessionId,
                  nativeConversationHeadRef:
                    resumeSessionAt === null
                      ? null
                      : {
                          driver: CLAUDE_PROVIDER,
                          nativeId: resumeSessionAt,
                          strength: "weak" as const,
                        },
                  status: "idle" as const,
                  lastRunOrdinal: rollbackInput.target.appRunOrdinal,
                  updatedAt: now,
                },
                messages: [],
                runtimeRequests: [],
              };
            },
            (effect, rollbackInput) =>
              effect.pipe(
                Effect.mapError((cause) =>
                  isProviderAdapterRollbackThreadError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterRollbackThreadError({
                        driver: CLAUDE_PROVIDER,
                        providerThreadId: rollbackInput.providerThread.id,
                        cause,
                      }),
                ),
              ),
          ),
          forkThread: Effect.fn("ClaudeAdapter.forkThread")(
            function* (forkInput) {
              const currentTurn = yield* Ref.get(activeTurn);
              if (currentTurn !== null) {
                return yield* new ProviderAdapter.ProviderAdapterProtocolError({
                  driver: CLAUDE_PROVIDER,
                  detail: `Cannot fork Claude provider thread ${forkInput.sourceProviderThread.id} while provider turn ${currentTurn.providerTurnId} is active.`,
                });
              }

              const sourceNativeThreadId = yield* getNativeThreadId(forkInput.sourceProviderThread);
              yield* closeLiveQueryForNativeThread(sourceNativeThreadId);
              const recordedCursor = yield* resolveClaudeForkUpToMessageId(forkInput);
              // A moved project still has its transcript under the original cwd, so find it by ID
              // within this Claude home. Like the SDK, pass over an empty file.
              const sourcePath = yield* locateClaudeTranscript(sourceNativeThreadId, {
                skipEmpty: true,
              }).pipe(Effect.orElseSucceed(() => undefined));
              const upToMessageId =
                recordedCursor === undefined
                  ? undefined
                  : ((yield* resolveCopiedCursor(
                      sourceNativeThreadId,
                      recordedCursor,
                      undefined,
                      sourcePath,
                    )) ?? recordedCursor);
              const forkOptions: ForkSessionOptions =
                upToMessageId === undefined ? {} : { upToMessageId };
              const fork = {
                sessionId: sourceNativeThreadId,
                options: forkOptions,
                threadId: forkInput.targetThreadId,
              };
              // The caller can still cancel while the inner scope removes the temporary home.
              const scope = yield* Effect.scope;
              const forked =
                sourcePath === undefined
                  ? // Nothing to copy; the SDK reports the missing session.
                    yield* queryRunner.forkSession({
                      ...fork,
                      environment: adapterOptions.environment,
                      providerSessionId: input.providerSessionId,
                    })
                  : yield* forkInOwnHome(sourcePath, fork).pipe(
                      Effect.tap(({ keep }) =>
                        Effect.acquireRelease(keep, (kept, exit) =>
                          Exit.isFailure(exit)
                            ? fileSystem
                                .remove(kept, { force: true })
                                .pipe(Effect.ignore({ log: "Warn" }))
                            : Effect.void,
                        ).pipe(Scope.provide(scope)),
                      ),
                      Effect.scoped,
                    );
              yield* Ref.update(openedNativeThreads, (current) => {
                const updated = new Set(current);
                updated.add(forked.sessionId);
                return updated;
              });
              const now = yield* DateTime.now;
              // Native forks retain document/image history. Inherit full current
              // usage even at an earlier fork point; this is conservative.
              const claudeAttachmentBudget =
                forkInput.sourceProviderThread.nativeMetadata?.claudeAttachmentBudget;
              return makeProviderThread({
                idAllocator,
                providerInstanceId: adapterOptions.instanceId,
                appThreadId: forkInput.targetThreadId,
                ownerNodeId: forkInput.ownerNodeId ?? null,
                providerSessionId: input.providerSessionId,
                nativeThreadId: forked.sessionId,
                forkedFrom: {
                  providerThreadId: forkInput.sourceProviderThread.id,
                  ...(forkInput.providerTurnId === undefined
                    ? {}
                    : { providerTurnId: forkInput.providerTurnId }),
                },
                ...(forked.headMessageId === undefined && claudeAttachmentBudget === undefined
                  ? {}
                  : {
                      nativeMetadata: {
                        ...(forked.headMessageId === undefined
                          ? {}
                          : { forkHeadMessageId: forked.headMessageId }),
                        ...(claudeAttachmentBudget === undefined ? {} : { claudeAttachmentBudget }),
                      },
                    }),
                now,
              });
            },
            Effect.scoped,
            (effect, forkInput) =>
              effect.pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterForkThreadError({
                      driver: CLAUDE_PROVIDER,
                      providerThreadId: forkInput.sourceProviderThread.id,
                      cause,
                    }),
                ),
              ),
          ),
        };

        return runtime;
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CLAUDE_PROVIDER,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        ),
    ),
  });
});

export const createClaudeAdapter = Effect.fn("ClaudeAdapterDriver.create")(
  function* (
    input: ProviderAdapterDriverCreateInput<ClaudeSettings>,
    hooks: Pick<
      ClaudeAdapterOptions,
      | "scopedLimitNames"
      | "onUsageLimits"
      | "captureUsageLogin"
      | "onSessionInit"
      | "modelCatalog"
      | "routeModelCatalog"
    > = {},
  ) {
    const { instanceId, environment, enabled, config } = input;
    const fileSystem = yield* FileSystem.FileSystem;
    const hostEnvironment = yield* HostProcess.Environment;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const queryRunner = yield* ClaudeAgentSdkQueryRunner;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
    const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const baseEnvironment = yield* mergeClaudeProcessEnvironment(
      { ...config, enabled },
      environment,
      hostEnvironment,
    );
    const claudeEnvironment = yield* makeClaudeEnvironment(config, baseEnvironment);
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const binaryPath = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      claudeEnvironment,
    );
    return yield* makeClaudeAdapter({
      instanceId,
      settings: { ...config, enabled, binaryPath },
      environment: claudeEnvironment,
      attachmentsDir: serverConfig.attachmentsDir,
      fileSystem,
      path,
      random,
      idAllocator,
      queryRunner,
      continuationRequests,
      installationGate,
      ...hooks,
    });
  },
  (effect, input, _hooks) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderAdapterDriverCreateError({
            driver: CLAUDE_PROVIDER,
            instanceId: input.instanceId,
            detail: "Failed to create Claude Agent SDK adapter.",
            cause,
          }),
      ),
    ),
);
